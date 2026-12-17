//! Read-only `.aseprite` binary parser.
//!
//! Parses the 128-byte header, frame table, chunk table, UTF-8 strings and
//! bounded zlib-compressed cel data. It does not use uncompressed file fields
//! to allocate without checking the actual input length: every count and
//! length is bounded by the containing frame/chunk and by the `.aseprite`
//! limits in [`crate::limits`].
//!
//! Document mapping and loss reporting live in [`crate::aseprite_import`];
//! this module only turns bytes into typed structures or a typed
//! [`AsepriteError`].

use std::fmt;
use std::io::Read;

use flate2::read::ZlibDecoder;

use crate::limits::{
    MAX_ARCHIVE_BYTES, MAX_ASEPRITE_CELS, MAX_ASEPRITE_CHUNKS_PER_FRAME, MAX_ASEPRITE_GROUP_DEPTH,
    MAX_ASEPRITE_LAYERS, MAX_ASEPRITE_PALETTE_ENTRIES, MAX_ASEPRITE_TOTAL_CHUNKS,
    MAX_TOTAL_DECODED_BYTES,
};

/// Fixed `.aseprite` header size.
pub const HEADER_SIZE: usize = 128;
/// Fixed `.aseprite` frame header size.
pub const FRAME_HEADER_SIZE: usize = 16;
/// Header magic (`0xA5E0`).
pub const HEADER_MAGIC: u16 = 0xa5e0;
/// Frame magic (`0xF1FA`).
pub const FRAME_MAGIC: u16 = 0xf1fa;

const CHUNK_OLD_PALETTE: u16 = 0x0004;
const CHUNK_OLD_PALETTE_6BIT: u16 = 0x0011;
/// Legacy 6-bit palette chunk emitted by very old Aseprite builds. It uses
/// the same packet layout as `0x0011` (the real `old-test.aseprite` sample
/// carries 256 entries in this chunk and no other palette chunk).
const CHUNK_OLD_PALETTE_VGA_LEGACY: u16 = 0x000b;
const CHUNK_LAYER: u16 = 0x2004;
const CHUNK_CEL: u16 = 0x2005;
const CHUNK_COLOR_PROFILE: u16 = 0x2007;
const CHUNK_TAGS: u16 = 0x2018;
const CHUNK_PALETTE: u16 = 0x2019;
const CHUNK_USER_DATA: u16 = 0x2020;

/// Typed error returned by the `.aseprite` reader.
///
/// `code()` is a stable machine-readable slug (the fixture manifest's
/// `expectedError` field). `Display` carries the human-readable detail.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AsepriteError {
    code: &'static str,
    message: String,
}

impl AsepriteError {
    pub(crate) fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    /// Stable error code shared with fixture manifests and UI diagnostics.
    pub fn code(&self) -> &'static str {
        self.code
    }

    /// Human-readable details.
    pub fn message(&self) -> &str {
        &self.message
    }
}

impl fmt::Display for AsepriteError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "aseprite error ({}): {}", self.code, self.message)
    }
}

impl std::error::Error for AsepriteError {}

/// Color depth encoded in the `.aseprite` header.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AsepriteDepth {
    /// 8-bit indexed color.
    Indexed8,
    /// 16-bit grayscale (gray + alpha).
    Grayscale16,
    /// 32-bit RGBA.
    Rgba32,
}

impl AsepriteDepth {
    /// Bits per pixel as stored in the header.
    pub fn bits(self) -> u16 {
        match self {
            AsepriteDepth::Indexed8 => 8,
            AsepriteDepth::Grayscale16 => 16,
            AsepriteDepth::Rgba32 => 32,
        }
    }

    /// Bytes per pixel (1, 2, or 4).
    pub fn bytes_per_pixel(self) -> usize {
        match self {
            AsepriteDepth::Indexed8 => 1,
            AsepriteDepth::Grayscale16 => 2,
            AsepriteDepth::Rgba32 => 4,
        }
    }
}

/// Parsed `.aseprite` header.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AsepriteHeader {
    /// File size field from the header (reference only; actual bytes win).
    pub file_size: u32,
    /// Number of frames declared by the header.
    pub frames: u16,
    /// Canvas width in pixels.
    pub width: u16,
    /// Canvas height in pixels.
    pub height: u16,
    /// Color depth.
    pub depth: AsepriteDepth,
    /// Header flags (bit 0 = layer opacity is valid).
    pub flags: u32,
    /// Deprecated default frame duration in ms.
    pub speed_ms: u16,
    /// Index treated as transparent for indexed sprites.
    pub transparent_index: u8,
    /// Number of colors in the palette field (reference only).
    pub color_count: u16,
    /// Pixel aspect ratio width.
    pub pixel_width: u8,
    /// Pixel aspect ratio height.
    pub pixel_height: u8,
    /// Grid X origin.
    pub grid_x: i16,
    /// Grid Y origin.
    pub grid_y: i16,
    /// Grid cell width.
    pub grid_width: u16,
    /// Grid cell height.
    pub grid_height: u16,
}

/// A layer chunk (0x2004).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AsepriteLayer {
    /// Raw layer flags (visible=1, editable=2, lock move=4, background=8,
    /// prefer linked=16, group collapsed=32, reference=64).
    pub flags: u16,
    /// 0 = normal, 1 = group, 2 = tilemap.
    pub layer_type: u16,
    /// Parent group nesting level (0 = top level).
    pub child_level: u16,
    /// Raw Aseprite blend mode index.
    pub blend_mode: u16,
    /// Layer opacity 0..=255.
    pub opacity: u8,
    /// UTF-8 layer name.
    pub name: String,
    /// Tileset index for tilemap layers.
    pub tilemap_tileset: Option<u32>,
    /// Optional layer UUID bytes.
    pub uuid: Option<[u8; 16]>,
}

/// Cel payload variants.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AsepriteCelData {
    /// Uncompressed pixels (`width * height * bytes_per_pixel`).
    Raw {
        /// Cel image width.
        width: u16,
        /// Cel image height.
        height: u16,
        /// Row-major pixel bytes.
        pixels: Vec<u8>,
    },
    /// Zlib-compressed pixels, already decompressed and length-checked.
    Compressed {
        /// Cel image width.
        width: u16,
        /// Cel image height.
        height: u16,
        /// Row-major decompressed pixel bytes.
        pixels: Vec<u8>,
    },
    /// Linked cel pointing at a frame position.
    Linked {
        /// Frame position whose cel is reused.
        frame_position: u16,
    },
    /// Tilemap cel (kept only as metadata; pixel data is not decoded).
    Tilemap {
        /// Width in tiles.
        width: u16,
        /// Height in tiles.
        height: u16,
        /// Bits per tile (16 or 32 in Aseprite).
        bits_per_tile: u16,
    },
}

/// A cel chunk (0x2005).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AsepriteCel {
    /// Index into the frame's layer list.
    pub layer_index: u16,
    /// X offset relative to the canvas.
    pub x: i16,
    /// Y offset relative to the canvas.
    pub y: i16,
    /// Cel opacity 0..=255.
    pub opacity: u8,
    /// Z-index adjustment.
    pub z_index: i16,
    /// Pixel or link payload.
    pub data: AsepriteCelData,
}

/// One palette entry from a new palette chunk.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AsepritePaletteEntry {
    /// Red channel.
    pub r: u8,
    /// Green channel.
    pub g: u8,
    /// Blue channel.
    pub b: u8,
    /// Alpha channel.
    pub a: u8,
    /// Optional entry name.
    pub name: Option<String>,
}

/// New palette chunk (0x2019).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AsepritePalette {
    /// First palette index declared by the chunk.
    pub first_index: u32,
    /// Last palette index declared by the chunk.
    pub last_index: u32,
    /// Parsed entries.
    pub entries: Vec<AsepritePaletteEntry>,
}

/// Old palette chunk (0x0004 / 0x0011, plus legacy 0x000b).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AsepriteOldPalette {
    /// True for 0x0011 (6-bit channels), false for 0x0004 (8-bit channels).
    pub six_bit: bool,
    /// True when the chunk used the legacy 0x000b VGA palette id.
    pub legacy_vga: bool,
    /// Raw RGB triplets in file order.
    pub entries: Vec<[u8; 3]>,
    /// Absolute palette index for each entry in `entries` (packet skips applied).
    pub indices: Vec<u32>,
}

/// A frame tag.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AsepriteTag {
    /// First frame (0-based).
    pub from_frame: u16,
    /// Last frame (0-based).
    pub to_frame: u16,
    /// Raw direction byte (0 forward, 1 reverse, 2 ping-pong, 3 ping-pong reverse).
    pub direction: u8,
    /// Repeat count (0 = infinite).
    pub repeat: u16,
    /// Legacy 3-byte tag color.
    pub color: [u8; 3],
    /// UTF-8 tag name.
    pub name: String,
}

/// User data chunk (0x2020), parsed only for text/color; property maps are
/// skipped inside the chunk bounds.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AsepriteUserData {
    /// Raw flags (1 = text, 2 = color, 4 = properties).
    pub flags: u32,
    /// Optional UTF-8 text.
    pub text: Option<String>,
    /// Optional RGBA color.
    pub color: Option<[u8; 4]>,
}

/// Color profile chunk (0x2007).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AsepriteColorProfile {
    /// 0 = none, 1 = sRGB, 2 = embedded ICC.
    pub profile_type: u16,
    /// True when an embedded ICC payload is present.
    pub has_icc: bool,
}

/// Typed chunk.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AsepriteChunk {
    /// Layer definition.
    Layer(AsepriteLayer),
    /// Cel pixels or link.
    Cel(AsepriteCel),
    /// New palette.
    Palette(AsepritePalette),
    /// Old palette.
    OldPalette(AsepriteOldPalette),
    /// Frame tags.
    Tags(Vec<AsepriteTag>),
    /// User data.
    UserData(AsepriteUserData),
    /// Color profile.
    ColorProfile(AsepriteColorProfile),
    /// Safely skipped chunk (slice, tileset, mask, external files, cel extra,
    /// unknown kind, ...). Only the kind is retained.
    Other {
        /// Raw chunk type.
        kind: u16,
    },
}

impl AsepriteChunk {
    /// Raw chunk type identifier.
    pub fn kind(&self) -> u16 {
        match self {
            AsepriteChunk::Layer(_) => CHUNK_LAYER,
            AsepriteChunk::Cel(_) => CHUNK_CEL,
            AsepriteChunk::Palette(_) => CHUNK_PALETTE,
            AsepriteChunk::OldPalette(p) => {
                if p.legacy_vga {
                    CHUNK_OLD_PALETTE_VGA_LEGACY
                } else if p.six_bit {
                    CHUNK_OLD_PALETTE_6BIT
                } else {
                    CHUNK_OLD_PALETTE
                }
            }
            AsepriteChunk::Tags(_) => CHUNK_TAGS,
            AsepriteChunk::UserData(_) => CHUNK_USER_DATA,
            AsepriteChunk::ColorProfile(_) => CHUNK_COLOR_PROFILE,
            AsepriteChunk::Other { kind } => *kind,
        }
    }
}

/// One frame header plus its chunks.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AsepriteFrame {
    /// Frame duration in milliseconds (0 = fall back to header speed).
    pub duration_ms: u16,
    /// Parsed chunks in file order.
    pub chunks: Vec<AsepriteChunk>,
}

/// Parsed `.aseprite` file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AsepriteFile {
    /// Parsed header.
    pub header: AsepriteHeader,
    /// Parsed frames.
    pub frames: Vec<AsepriteFrame>,
}

impl AsepriteFile {
    /// Canvas width in pixels.
    pub fn width(&self) -> u16 {
        self.header.width
    }

    /// Canvas height in pixels.
    pub fn height(&self) -> u16 {
        self.header.height
    }

    /// Number of frames.
    pub fn frame_count(&self) -> usize {
        self.frames.len()
    }
}

/// Small bounds-checked reader over a byte slice.
struct Reader<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }

    fn remaining(&self) -> usize {
        self.data.len().saturating_sub(self.pos)
    }

    fn take(&mut self, len: usize, code: &'static str) -> Result<&'a [u8], AsepriteError> {
        let end = self.pos.checked_add(len).ok_or_else(|| {
            AsepriteError::new(
                code,
                format!("length {len} overflows at offset {}", self.pos),
            )
        })?;
        if end > self.data.len() {
            return Err(AsepriteError::new(
                code,
                format!(
                    "needs {len} bytes at offset {}, only {} remain",
                    self.pos,
                    self.remaining()
                ),
            ));
        }
        let out = &self.data[self.pos..end];
        self.pos = end;
        Ok(out)
    }

    fn skip(&mut self, len: usize, code: &'static str) -> Result<(), AsepriteError> {
        self.take(len, code).map(|_| ())
    }

    fn u8(&mut self, code: &'static str) -> Result<u8, AsepriteError> {
        let bytes = self.take(1, code)?;
        Ok(bytes[0])
    }

    fn u16(&mut self, code: &'static str) -> Result<u16, AsepriteError> {
        let bytes = self.take(2, code)?;
        Ok(u16::from_le_bytes([bytes[0], bytes[1]]))
    }

    fn i16(&mut self, code: &'static str) -> Result<i16, AsepriteError> {
        let bytes = self.take(2, code)?;
        Ok(i16::from_le_bytes([bytes[0], bytes[1]]))
    }

    fn u32(&mut self, code: &'static str) -> Result<u32, AsepriteError> {
        let bytes = self.take(4, code)?;
        Ok(u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
    }

    fn string(&mut self) -> Result<String, AsepriteError> {
        let len = self.u16("invalid-string")? as usize;
        let bytes = self.take(len, "invalid-string")?;
        std::str::from_utf8(bytes)
            .map(str::to_owned)
            .map_err(|_| AsepriteError::new("invalid-string", "string is not valid UTF-8"))
    }
}

/// Parse a `.aseprite` file into typed chunks without mapping to `Document`.
///
/// Rejects malformed, truncated or over-limit input with a typed
/// [`AsepriteError`] and never panics on arbitrary bytes.
pub fn parse(bytes: &[u8]) -> Result<AsepriteFile, AsepriteError> {
    if bytes.len() as u64 > MAX_ARCHIVE_BYTES {
        return Err(AsepriteError::new(
            "input-too-large",
            format!(
                "file is {} bytes, over the {MAX_ARCHIVE_BYTES}-byte limit",
                bytes.len()
            ),
        ));
    }
    if bytes.len() < HEADER_SIZE {
        return Err(AsepriteError::new(
            "truncated-header",
            format!(
                "file is {} bytes, shorter than the {HEADER_SIZE}-byte header",
                bytes.len()
            ),
        ));
    }

    let header = parse_header(&bytes[..HEADER_SIZE])?;

    let mut offset = HEADER_SIZE;
    let frame_count = usize::from(header.frames);
    let mut frames: Vec<AsepriteFrame> = Vec::with_capacity(frame_count);
    let mut total_chunks: usize = 0;
    let mut total_layers: usize = 0;
    let mut total_cels: usize = 0;
    let mut decoded_bytes: u64 = 0;

    for frame_index in 0..frame_count {
        let frame_header_end = offset.checked_add(FRAME_HEADER_SIZE).ok_or_else(|| {
            AsepriteError::new(
                "truncated-frame",
                format!("frame {frame_index} offset overflow"),
            )
        })?;
        let frame_header = bytes.get(offset..frame_header_end).ok_or_else(|| {
            AsepriteError::new(
                "truncated-frame",
                format!("frame {frame_index} header is past the end of the file"),
            )
        })?;
        let mut fh = Reader::new(frame_header);
        let frame_size = fh.u32("truncated-frame")? as usize;
        let magic = fh.u16("truncated-frame")?;
        let old_count = fh.u16("truncated-frame")?;
        let duration_ms = fh.u16("truncated-frame")?;
        fh.skip(2, "truncated-frame")?;
        let new_count = fh.u32("truncated-frame")?;

        if magic != FRAME_MAGIC {
            return Err(AsepriteError::new(
                "invalid-frame-magic",
                format!("frame {frame_index} magic is 0x{magic:04X}, expected 0x{FRAME_MAGIC:04X}"),
            ));
        }
        if frame_size < FRAME_HEADER_SIZE {
            return Err(AsepriteError::new(
                "invalid-frame-size",
                format!(
                    "frame {frame_index} size {frame_size} is smaller than {FRAME_HEADER_SIZE}"
                ),
            ));
        }
        let frame_end = offset.checked_add(frame_size).ok_or_else(|| {
            AsepriteError::new(
                "chunk-out-of-bounds",
                format!("frame {frame_index} size overflow"),
            )
        })?;
        if frame_end > bytes.len() {
            let code = if (header.file_size as usize) > bytes.len() {
                "truncated-frame"
            } else {
                "chunk-out-of-bounds"
            };
            return Err(AsepriteError::new(
                code,
                format!(
                    "frame {frame_index} ends at {frame_end}, past the {}-byte file",
                    bytes.len()
                ),
            ));
        }

        let chunk_count = if old_count == 0xffff || new_count != 0 {
            new_count
        } else {
            u32::from(old_count)
        };
        let chunk_count = usize::try_from(chunk_count).map_err(|_| {
            AsepriteError::new("too-many-chunks", "frame chunk count does not fit usize")
        })?;
        if chunk_count > MAX_ASEPRITE_CHUNKS_PER_FRAME {
            return Err(AsepriteError::new(
                "too-many-chunks",
                format!(
                    "frame {frame_index} declares {chunk_count} chunks, max {MAX_ASEPRITE_CHUNKS_PER_FRAME}"
                ),
            ));
        }
        total_chunks = total_chunks
            .checked_add(chunk_count)
            .ok_or_else(|| AsepriteError::new("too-many-chunks", "total chunk count overflow"))?;
        if total_chunks > MAX_ASEPRITE_TOTAL_CHUNKS {
            return Err(AsepriteError::new(
                "too-many-chunks",
                format!("file exceeds the {MAX_ASEPRITE_TOTAL_CHUNKS}-chunk total limit"),
            ));
        }

        let chunks_bytes = bytes
            .get(offset + FRAME_HEADER_SIZE..frame_end)
            .ok_or_else(|| {
                AsepriteError::new("chunk-out-of-bounds", "frame chunk area is out of bounds")
            })?;
        let mut cursor = Reader::new(chunks_bytes);
        let mut chunks = Vec::with_capacity(chunk_count);
        for chunk_index in 0..chunk_count {
            let chunk_size = cursor.u32("chunk-out-of-bounds")? as usize;
            let kind = cursor.u16("chunk-out-of-bounds")?;
            if chunk_size < 6 {
                return Err(AsepriteError::new(
                    "chunk-out-of-bounds",
                    format!("frame {frame_index} chunk {chunk_index} size {chunk_size} is below 6"),
                ));
            }
            let payload = cursor.take(chunk_size - 6, "chunk-out-of-bounds")?;
            let chunk = parse_chunk(
                kind,
                payload,
                header.depth,
                &mut total_layers,
                &mut total_cels,
                &mut decoded_bytes,
            )?;
            chunks.push(chunk);
        }
        if cursor.remaining() != 0 {
            return Err(AsepriteError::new(
                "frame-size-mismatch",
                format!(
                    "frame {frame_index} has {} trailing bytes after its chunk table",
                    cursor.remaining()
                ),
            ));
        }
        frames.push(AsepriteFrame {
            duration_ms,
            chunks,
        });
        offset = frame_end;
    }

    if offset != bytes.len() {
        return Err(AsepriteError::new(
            "trailing-bytes",
            format!(
                "{} trailing bytes after the last frame",
                bytes.len().saturating_sub(offset)
            ),
        ));
    }

    Ok(AsepriteFile { header, frames })
}

fn parse_header(bytes: &[u8]) -> Result<AsepriteHeader, AsepriteError> {
    let mut c = Reader::new(bytes);
    let code = "truncated-header";
    let file_size = c.u32(code)?;
    let magic = c.u16(code)?;
    if magic != HEADER_MAGIC {
        return Err(AsepriteError::new(
            "invalid-magic",
            format!("header magic is 0x{magic:04X}, expected 0x{HEADER_MAGIC:04X}"),
        ));
    }
    let frames = c.u16(code)?;
    let width = c.u16(code)?;
    let height = c.u16(code)?;
    let depth_bits = c.u16(code)?;
    let flags = c.u32(code)?;
    let speed_ms = c.u16(code)?;
    c.skip(8, code)?;
    let transparent_index = c.u8(code)?;
    c.skip(3, code)?;
    let color_count = c.u16(code)?;
    let pixel_width = c.u8(code)?;
    let pixel_height = c.u8(code)?;
    let grid_x = c.i16(code)?;
    let grid_y = c.i16(code)?;
    let grid_width = c.u16(code)?;
    let grid_height = c.u16(code)?;

    if width == 0 || height == 0 {
        return Err(AsepriteError::new(
            "invalid-canvas",
            format!("canvas {width}x{height} must be at least 1x1"),
        ));
    }
    if width as u32 > pixel_core::document::MAX_CANVAS
        || height as u32 > pixel_core::document::MAX_CANVAS
    {
        return Err(AsepriteError::new(
            "canvas-too-large",
            format!(
                "canvas {width}x{height} exceeds {}x{}",
                pixel_core::document::MAX_CANVAS,
                pixel_core::document::MAX_CANVAS
            ),
        ));
    }
    let depth = match depth_bits {
        8 => AsepriteDepth::Indexed8,
        16 => AsepriteDepth::Grayscale16,
        32 => AsepriteDepth::Rgba32,
        other => {
            return Err(AsepriteError::new(
                "unsupported-depth",
                format!("unsupported color depth {other} (expected 8, 16, or 32)"),
            ))
        }
    };
    if frames == 0 {
        return Err(AsepriteError::new(
            "no-frames",
            "header declares zero frames",
        ));
    }
    if usize::from(frames) > crate::limits::MAX_ASEPRITE_FRAMES {
        return Err(AsepriteError::new(
            "too-many-frames",
            format!(
                "file declares {frames} frames, max {}",
                crate::limits::MAX_ASEPRITE_FRAMES
            ),
        ));
    }

    Ok(AsepriteHeader {
        file_size,
        frames,
        width,
        height,
        depth,
        flags,
        speed_ms,
        transparent_index,
        color_count,
        pixel_width,
        pixel_height,
        grid_x,
        grid_y,
        grid_width,
        grid_height,
    })
}

fn parse_chunk(
    kind: u16,
    payload: &[u8],
    depth: AsepriteDepth,
    total_layers: &mut usize,
    total_cels: &mut usize,
    decoded_bytes: &mut u64,
) -> Result<AsepriteChunk, AsepriteError> {
    match kind {
        CHUNK_LAYER => {
            *total_layers = total_layers
                .checked_add(1)
                .ok_or_else(|| AsepriteError::new("too-many-layers", "layer count overflow"))?;
            if *total_layers > MAX_ASEPRITE_LAYERS {
                return Err(AsepriteError::new(
                    "too-many-layers",
                    format!("file exceeds the {MAX_ASEPRITE_LAYERS}-layer limit"),
                ));
            }
            parse_layer(payload).map(AsepriteChunk::Layer)
        }
        CHUNK_CEL => {
            *total_cels = total_cels
                .checked_add(1)
                .ok_or_else(|| AsepriteError::new("too-many-cels", "cel count overflow"))?;
            if *total_cels > MAX_ASEPRITE_CELS {
                return Err(AsepriteError::new(
                    "too-many-cels",
                    format!("file exceeds the {MAX_ASEPRITE_CELS}-cel limit"),
                ));
            }
            parse_cel(payload, depth, decoded_bytes).map(AsepriteChunk::Cel)
        }
        CHUNK_PALETTE => parse_palette(payload).map(AsepriteChunk::Palette),
        CHUNK_OLD_PALETTE => {
            parse_old_palette(payload, false, false).map(AsepriteChunk::OldPalette)
        }
        CHUNK_OLD_PALETTE_6BIT => {
            parse_old_palette(payload, true, false).map(AsepriteChunk::OldPalette)
        }
        CHUNK_OLD_PALETTE_VGA_LEGACY => {
            parse_old_palette(payload, true, true).map(AsepriteChunk::OldPalette)
        }
        CHUNK_TAGS => parse_tags(payload).map(AsepriteChunk::Tags),
        CHUNK_USER_DATA => parse_user_data(payload).map(AsepriteChunk::UserData),
        CHUNK_COLOR_PROFILE => parse_color_profile(payload).map(AsepriteChunk::ColorProfile),
        other => Ok(AsepriteChunk::Other { kind: other }),
    }
}

fn parse_layer(payload: &[u8]) -> Result<AsepriteLayer, AsepriteError> {
    let code = "truncated-chunk";
    let mut c = Reader::new(payload);
    let flags = c.u16(code)?;
    let layer_type = c.u16(code)?;
    let child_level = c.u16(code)?;
    c.skip(4, code)?; // default width/height (legacy)
    let blend_mode = c.u16(code)?;
    let opacity = c.u8(code)?;
    c.skip(3, code)?;
    let name = c.string()?;

    if child_level as usize > MAX_ASEPRITE_GROUP_DEPTH {
        return Err(AsepriteError::new(
            "group-depth-exceeded",
            format!("layer {name:?} has child level {child_level}, max {MAX_ASEPRITE_GROUP_DEPTH}"),
        ));
    }

    let tilemap_tileset = if layer_type == 2 {
        Some(c.u32(code)?)
    } else {
        None
    };
    let uuid = if c.remaining() >= 16 {
        let bytes = c.take(16, code)?;
        let mut uuid = [0u8; 16];
        uuid.copy_from_slice(bytes);
        Some(uuid)
    } else {
        None
    };

    Ok(AsepriteLayer {
        flags,
        layer_type,
        child_level,
        blend_mode,
        opacity,
        name,
        tilemap_tileset,
        uuid,
    })
}

fn parse_cel(
    payload: &[u8],
    depth: AsepriteDepth,
    decoded_bytes: &mut u64,
) -> Result<AsepriteCel, AsepriteError> {
    let code = "truncated-chunk";
    let mut c = Reader::new(payload);
    let layer_index = c.u16(code)?;
    let x = c.i16(code)?;
    let y = c.i16(code)?;
    let opacity = c.u8(code)?;
    let cel_type = c.u16(code)?;
    let z_index = c.i16(code)?;
    c.skip(5, code)?;

    let data = match cel_type {
        0 => {
            let width = c.u16(code)?;
            let height = c.u16(code)?;
            let expected = cel_byte_len(width, height, depth)?;
            if c.remaining() != expected {
                return Err(AsepriteError::new(
                    "invalid-cel",
                    format!(
                        "raw cel {width}x{height} has {} payload bytes, expected {expected}",
                        c.remaining()
                    ),
                ));
            }
            charge_decoded(decoded_bytes, width, height)?;
            let pixels = c.take(expected, "invalid-cel")?.to_vec();
            AsepriteCelData::Raw {
                width,
                height,
                pixels,
            }
        }
        1 => {
            if c.remaining() != 2 {
                return Err(AsepriteError::new(
                    "invalid-cel",
                    format!("linked cel has {} payload bytes, expected 2", c.remaining()),
                ));
            }
            let frame_position = c.u16("invalid-cel")?;
            AsepriteCelData::Linked { frame_position }
        }
        2 => {
            let width = c.u16(code)?;
            let height = c.u16(code)?;
            let expected = cel_byte_len(width, height, depth)?;
            charge_decoded(decoded_bytes, width, height)?;
            let compressed = c.take(c.remaining(), "invalid-cel")?;
            let pixels = inflate_exact(compressed, expected)?;
            AsepriteCelData::Compressed {
                width,
                height,
                pixels,
            }
        }
        3 => {
            if c.remaining() < 32 {
                return Err(AsepriteError::new(
                    "invalid-cel",
                    "tilemap cel header is truncated",
                ));
            }
            let width = c.u16("invalid-cel")?;
            let height = c.u16("invalid-cel")?;
            let bits_per_tile = c.u16("invalid-cel")?;
            c.skip(16, "invalid-cel")?; // bitmask
            c.skip(10, "invalid-cel")?; // reserved
            if bits_per_tile != 16 && bits_per_tile != 32 {
                return Err(AsepriteError::new(
                    "invalid-cel",
                    format!("tilemap cel has unsupported {bits_per_tile} bits per tile"),
                ));
            }
            if width == 0 || height == 0 {
                return Err(AsepriteError::new(
                    "invalid-cel",
                    format!("tilemap cel {width}x{height} has a zero dimension"),
                ));
            }
            if width > 1024 || height > 1024 {
                return Err(AsepriteError::new(
                    "cel-too-large",
                    format!("tilemap cel {width}x{height} exceeds 1024x1024"),
                ));
            }
            AsepriteCelData::Tilemap {
                width,
                height,
                bits_per_tile,
            }
        }
        other => {
            return Err(AsepriteError::new(
                "invalid-cel",
                format!("unsupported cel type {other}"),
            ))
        }
    };

    Ok(AsepriteCel {
        layer_index,
        x,
        y,
        opacity,
        z_index,
        data,
    })
}

fn cel_byte_len(width: u16, height: u16, depth: AsepriteDepth) -> Result<usize, AsepriteError> {
    if width == 0 || height == 0 {
        return Err(AsepriteError::new(
            "invalid-cel",
            format!("cel {width}x{height} has a zero dimension"),
        ));
    }
    if width > 1024 || height > 1024 {
        return Err(AsepriteError::new(
            "cel-too-large",
            format!("cel {width}x{height} exceeds 1024x1024"),
        ));
    }
    let pixels = u64::from(width) * u64::from(height);
    if pixels > u64::from(pixel_core::MAX_CEL_PIXELS) {
        return Err(AsepriteError::new(
            "cel-too-large",
            format!(
                "cel {width}x{height} exceeds {} pixels",
                pixel_core::MAX_CEL_PIXELS
            ),
        ));
    }
    let bytes = pixels * depth.bytes_per_pixel() as u64;
    usize::try_from(bytes)
        .map_err(|_| AsepriteError::new("cel-too-large", "cel byte length overflow"))
}

/// Charge the RGBA8 size of one cel (`pixels * 4`) against the decoded
/// budget. Every source depth becomes RGBA8 on import, so indexed/grayscale
/// cels must charge the same 4 bytes per pixel as RGBA cels.
fn charge_decoded(total: &mut u64, width: u16, height: u16) -> Result<(), AsepriteError> {
    let pixels = u64::from(width) * u64::from(height);
    let rgba_bytes = pixels * 4;
    let next = total
        .checked_add(rgba_bytes)
        .ok_or_else(|| AsepriteError::new("decoded-pixels-too-large", "decoded total overflow"))?;
    if next > MAX_TOTAL_DECODED_BYTES {
        return Err(AsepriteError::new(
            "decoded-pixels-too-large",
            format!(
                "decoded cel pixels exceed the {}-byte limit",
                MAX_TOTAL_DECODED_BYTES
            ),
        ));
    }
    *total = next;
    Ok(())
}

fn inflate_exact(data: &[u8], expected: usize) -> Result<Vec<u8>, AsepriteError> {
    let decoder = ZlibDecoder::new(data);
    let mut limited = decoder.take(expected as u64 + 1);
    let mut out = Vec::new();
    limited.read_to_end(&mut out).map_err(|error| {
        AsepriteError::new(
            "invalid-zlib",
            format!("compressed cel is not valid zlib: {error}"),
        )
    })?;
    if out.len() != expected {
        return Err(AsepriteError::new(
            "decompressed-size-mismatch",
            format!(
                "compressed cel decompressed to {} bytes, expected {expected}",
                out.len()
            ),
        ));
    }
    Ok(out)
}

fn parse_palette(payload: &[u8]) -> Result<AsepritePalette, AsepriteError> {
    let code = "invalid-palette";
    let mut c = Reader::new(payload);
    let count = c.u32(code)? as usize;
    let first_index = c.u32(code)?;
    let last_index = c.u32(code)?;
    c.skip(8, code)?;
    if count > MAX_ASEPRITE_PALETTE_ENTRIES {
        return Err(AsepriteError::new(
            "palette-too-large",
            format!("palette declares {count} entries, max {MAX_ASEPRITE_PALETTE_ENTRIES}"),
        ));
    }
    if count as u64 * 6 > c.remaining() as u64 {
        return Err(AsepriteError::new(
            code,
            format!(
                "palette declares {count} entries but only {} payload bytes remain",
                c.remaining()
            ),
        ));
    }
    let mut entries = Vec::with_capacity(count);
    for _ in 0..count {
        let flags = c.u16(code)?;
        let r = c.u8(code)?;
        let g = c.u8(code)?;
        let b = c.u8(code)?;
        let a = c.u8(code)?;
        let name = if flags & 1 != 0 {
            Some(c.string()?)
        } else {
            None
        };
        entries.push(AsepritePaletteEntry { r, g, b, a, name });
    }
    Ok(AsepritePalette {
        first_index,
        last_index,
        entries,
    })
}

fn parse_old_palette(
    payload: &[u8],
    six_bit: bool,
    legacy_vga: bool,
) -> Result<AsepriteOldPalette, AsepriteError> {
    let code = "invalid-palette";
    let mut c = Reader::new(payload);
    let packets = c.u16(code)?;
    let mut entries: Vec<[u8; 3]> = Vec::new();
    let mut indices: Vec<u32> = Vec::new();
    let mut next_index = 0u32;
    for _ in 0..packets {
        let skip = c.u8(code)?;
        let raw_count = c.u8(code)?;
        let count = if raw_count == 0 {
            256
        } else {
            raw_count as usize
        };
        if entries.len() + count > MAX_ASEPRITE_PALETTE_ENTRIES {
            return Err(AsepriteError::new(
                "palette-too-large",
                format!("old palette exceeds {MAX_ASEPRITE_PALETTE_ENTRIES} entries"),
            ));
        }
        if c.remaining() < count.saturating_mul(3) {
            return Err(AsepriteError::new(
                code,
                format!(
                    "old palette packet needs {} color bytes, only {} remain",
                    count.saturating_mul(3),
                    c.remaining()
                ),
            ));
        }
        next_index = next_index.saturating_add(u32::from(skip));
        for _ in 0..count {
            let bytes = c.take(3, code)?;
            entries.push([bytes[0], bytes[1], bytes[2]]);
            indices.push(next_index);
            next_index = next_index.saturating_add(1);
        }
    }
    Ok(AsepriteOldPalette {
        six_bit,
        legacy_vga,
        entries,
        indices,
    })
}

fn parse_tags(payload: &[u8]) -> Result<Vec<AsepriteTag>, AsepriteError> {
    let code = "invalid-tags";
    let mut c = Reader::new(payload);
    let count = c.u16(code)? as usize;
    c.skip(8, code)?;
    if count.saturating_mul(19) > c.remaining() {
        return Err(AsepriteError::new(
            code,
            format!(
                "tags declare {count} entries but only {} payload bytes remain",
                c.remaining()
            ),
        ));
    }
    let mut tags = Vec::with_capacity(count);
    for _ in 0..count {
        let from_frame = c.u16(code)?;
        let to_frame = c.u16(code)?;
        let direction = c.u8(code)?;
        let repeat = c.u16(code)?;
        c.skip(6, code)?;
        let color_bytes = c.take(3, code)?;
        let color = [color_bytes[0], color_bytes[1], color_bytes[2]];
        c.skip(1, code)?; // extra byte
        let name = c.string()?;
        if direction > 3 {
            return Err(AsepriteError::new(
                code,
                format!("tag {name:?} has unsupported direction {direction}"),
            ));
        }
        tags.push(AsepriteTag {
            from_frame,
            to_frame,
            direction,
            repeat,
            color,
            name,
        });
    }
    Ok(tags)
}

fn parse_user_data(payload: &[u8]) -> Result<AsepriteUserData, AsepriteError> {
    let code = "truncated-chunk";
    let mut c = Reader::new(payload);
    let flags = c.u32(code)?;
    let text = if flags & 1 != 0 {
        Some(c.string()?)
    } else {
        None
    };
    let color = if flags & 2 != 0 {
        let bytes = c.take(4, code)?;
        Some([bytes[0], bytes[1], bytes[2], bytes[3]])
    } else {
        None
    };
    // Property maps (flag 4) are ignored here; the chunk bounds already keep
    // the remaining bytes safe and the caller only needs text/color.
    Ok(AsepriteUserData { flags, text, color })
}

fn parse_color_profile(payload: &[u8]) -> Result<AsepriteColorProfile, AsepriteError> {
    let code = "truncated-chunk";
    let mut c = Reader::new(payload);
    let profile_type = c.u16(code)?;
    if payload.len() < 16 {
        return Err(AsepriteError::new(
            code,
            format!(
                "color profile payload is {} bytes, expected at least 16",
                payload.len()
            ),
        ));
    }
    let has_icc = profile_type == 2 && payload.len() > 20;
    Ok(AsepriteColorProfile {
        profile_type,
        has_icc,
    })
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use super::*;

    #[test]
    fn decoded_budget_charges_rgba_bytes_for_all_depths() {
        let mut total = 0u64;
        for _ in 0..72 {
            assert!(charge_decoded(&mut total, 1024, 1024).is_ok());
        }
        assert_eq!(total, 72 * 4 * 1024 * 1024);
        let error = charge_decoded(&mut total, 1024, 1024).unwrap_err();
        assert_eq!(error.code(), "decoded-pixels-too-large");
    }
}
