//! Deterministic CPU compositor and PNG output for the Pixel Editor.
//!
//! compositing only; GPU display belongs to `external shells`.
//!
//! [`render_frame`] composites a document's visible layers (bottom-to-top)
//! into an RGBA8 buffer with the layer/group blend modes, rendering groups into
//! rect-sized buffers first , then applies nearest-neighbor upscaling
//! (1×/2×/4×). [`encode_png`] turns that buffer into a deterministic PNG and
//! returns its pixel hash. `render_frame` never includes a checkerboard or
//! document background; shells compose `composite_background` for PNG export.

#![deny(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

mod animation;

pub use animation::{
    encode_apng, encode_gif, encode_sprite_sheet, supports_scale, AnimationFrame,
    SpriteSheetFormat, SpriteSheetOptions, SpriteSheetOutput, SpriteTag,
};

use std::io::Cursor;

use pixel_core::{
    grown_to_cover, BlendMode, Color, Document, Error, IRect, IVec2, Image, Layer, Result,
    SelectionMask, Size2, MAX_CEL_DIM, MAX_CEL_PIXELS,
};
use pixel_ops::{composite_buffer, composite_image_region, composite_pixel, CompositeBudget};
use sha2::{Digest, Sha256};

/// Supported nearest-neighbor scale factors.
pub const SCALES: [u32; 4] = [1, 2, 4, 8];

/// Decoder-side allocation budget: twice the largest cel buffer (1024² RGBA),
/// which covers PNG filter and deflate overhead.
const PNG_DECODE_BUDGET_BYTES: usize = MAX_CEL_PIXELS as usize * 8;

/// Composite a transparent render over the document background.
///
/// `background.a == 0` keeps the buffer untouched. Alpha is straight (not
/// premultiplied); the result is what the canvas/PNG export should show.
pub fn composite_background(base: &[u8], background: Color) -> Vec<u8> {
    if background.a == 0 {
        return base.to_vec();
    }
    let mut out = Vec::with_capacity(base.len());
    let ba = u64::from(background.a);
    for index in (0..base.len()).step_by(4) {
        let pixel = &base[index..index + 4];
        let sa = u64::from(pixel[3]);
        let inv = 255 - sa;
        let alpha = sa + (ba * inv + 127) / 255;
        if alpha == 0 {
            out.extend_from_slice(&[0, 0, 0, 0]);
            continue;
        }
        let blend = |src: u8, bg: u8| -> u8 {
            ((u64::from(src) * sa + u64::from(bg) * ba * inv / 255 + alpha / 2) / alpha) as u8
        };
        out.extend_from_slice(&[
            blend(pixel[0], background.r),
            blend(pixel[1], background.g),
            blend(pixel[2], background.b),
            alpha as u8,
        ]);
    }
    out
}

/// A deterministic PNG encoding plus the SHA-256 hash of the source pixels.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PngOutput {
    /// Encoded PNG bytes.
    pub bytes: Vec<u8>,
    /// Lowercase hex SHA-256 of the RGBA8 pixel buffer.
    pub pixel_hash: String,
}

/// Composite `frame` (0-based document order) into a tightly-packed RGBA8
/// buffer, optionally including hidden layers, then nearest-neighbor scale by
/// `scale` (1/2/4).
///
/// - `frame` out of range → [`Error::InvalidArgument`].
/// - `scale` other than 1/2/4 → [`Error::InvalidArgument`].
/// - `include_hidden = true` includes `visible = false` layers (debug path);
///   the export path always passes `false`.
///
/// The returned buffer has dimensions `canvas * scale` and `len == w*h*4`.
pub fn render_frame(
    document: &Document,
    frame: usize,
    include_hidden: bool,
    scale: u32,
) -> Result<Vec<u8>> {
    render_frame_with_preview(document, frame, include_hidden, scale, None)
}

/// [`render_frame`] plus an optional in-progress edit.
pub fn render_frame_with_preview(
    document: &Document,
    frame: usize,
    include_hidden: bool,
    scale: u32,
    preview: Option<Preview<'_>>,
) -> Result<Vec<u8>> {
    render_frame_with_previews(document, frame, include_hidden, scale, preview, None)
}

/// An uncommitted edit shown on top of one layer.
///
/// `points` are **canvas** pixels. The composer applies them to that layer's
/// pixels (translated by the cel offset) before the layer is blended, so the
/// preview obeys layer order, layer visibility, and layer opacity — and an
/// eraser (alpha 0) shows the layer below rather than punching a hole.
#[derive(Debug, Clone, Copy)]
pub struct Preview<'a> {
    /// Layer the pending edit targets.
    pub layer_id: &'a str,
    /// Canvas pixels touched by the pending edit.
    pub points: &'a [(i32, i32)],
    /// Colour written at each point (alpha 0 clears).
    pub color: Color,
    /// Erase strength; when set, reduce the destination alpha instead of
    /// replacing it with `color` .
    pub erase_strength: Option<u8>,
}

/// An in-progress selection move on one layer.
///
/// `rect` is in canvas pixels; `dx`/`dy` are the pending translation. The
/// composer snapshots the rect, clears it, and writes it back at the offset,
/// mirroring [`pixel_core::Edit::CelMoveSelection`] without committing it.
#[derive(Debug, Clone, Copy)]
pub struct MovePreview<'a> {
    /// Layer being moved.
    pub layer_id: &'a str,
    /// Selected rectangle in canvas pixels.
    pub rect: IRect,
    /// Limit the move to mask pixels; `None` moves the whole rect.
    pub selection: Option<&'a SelectionMask>,
    /// Horizontal translation.
    pub dx: i32,
    /// Vertical translation.
    pub dy: i32,
}

/// [`render_frame_with_previews`] plus optional onion-skin ghosts.
/// Ghost frames drawn under the current frame. `alpha` scales the source
/// alpha (0–255); the tint replaces RGB. Session-only; never exported.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OnionStyle {
    /// Number of frames before the current one, `0..=3`.
    pub before: u8,
    /// Number of frames after the current one, `0..=3`.
    pub after: u8,
    pub previous: Color,
    pub next: Color,
    pub alpha: u8,
    /// Render only this layer's cel (active-layer onion); `None` = all layers.
    pub layer_index: Option<usize>,
    /// Wrap around the first/last frame.
    pub wrap: bool,
}

impl Default for OnionStyle {
    fn default() -> Self {
        OnionStyle {
            before: 1,
            after: 1,
            previous: Color::rgba(255, 80, 80, 255),
            next: Color::rgba(80, 160, 255, 255),
            alpha: 96,
            layer_index: None,
            wrap: false,
        }
    }
}

/// Ghost frame indices/tints in draw order: far previous, near previous,
/// near next, far next. Duplicates and the current frame are skipped.
fn onion_ghosts(document: &Document, index: usize, onion: &OnionStyle) -> Vec<(usize, Color)> {
    let count = document.frames().len();
    let mut out: Vec<(usize, Color)> = Vec::new();
    let mut push = |idx: usize, color: Color| {
        if idx != index && !out.iter().any(|(seen, _)| *seen == idx) {
            out.push((idx, color));
        }
    };
    for step in (1..=usize::from(onion.before)).rev() {
        let idx = if onion.wrap {
            (index + count - (step % count.max(1))) % count.max(1)
        } else {
            match index.checked_sub(step) {
                Some(idx) => idx,
                None => continue,
            }
        };
        push(idx, onion.previous);
    }
    for step in 1..=usize::from(onion.after) {
        let idx = if onion.wrap {
            (index + step) % count.max(1)
        } else {
            let idx = index + step;
            if idx >= count {
                continue;
            }
            idx
        };
        push(idx, onion.next);
    }
    out
}

/// [`render_frame_with_previews`] plus optional onion-skin ghosts of the
/// previous and next frames, composited *before* the current frame's layers.
pub fn render_frame_with_onion(
    document: &Document,
    frame: usize,
    include_hidden: bool,
    scale: u32,
    preview: Option<Preview<'_>>,
    move_preview: Option<MovePreview<'_>>,
    onion: Option<OnionStyle>,
) -> Result<Vec<u8>> {
    validate_scale(scale)?;
    let frame = document
        .frames()
        .get(frame)
        .ok_or_else(|| Error::InvalidArgument(format!("frame index {frame} out of range")))?;

    let width = document.canvas().width as usize;
    let height = document.canvas().height as usize;
    let mut buf = vec![0u8; width * height * 4];

    if let Some(onion) = onion {
        let index = document
            .frames()
            .iter()
            .position(|candidate| candidate.id() == frame.id())
            .unwrap_or(0);
        for (ghost, tint) in onion_ghosts(document, index, &onion) {
            composite_onion_frame(
                &mut buf,
                document,
                ghost,
                include_hidden,
                tint,
                onion.alpha,
                onion.layer_index,
            );
        }
    }

    render_current_layers(
        &mut buf,
        document,
        frame.id(),
        include_hidden,
        preview,
        move_preview,
    )?;

    if scale == 1 {
        Ok(buf)
    } else {
        Ok(nearest_neighbor_scale(&buf, width, height, scale as usize))
    }
}

/// [`render_frame_with_previews`] without onion skins.
pub fn render_frame_with_previews(
    document: &Document,
    frame: usize,
    include_hidden: bool,
    scale: u32,
    preview: Option<Preview<'_>>,
    move_preview: Option<MovePreview<'_>>,
) -> Result<Vec<u8>> {
    render_frame_with_onion(
        document,
        frame,
        include_hidden,
        scale,
        preview,
        move_preview,
        None,
    )
}

fn render_current_layers(
    buf: &mut [u8],
    document: &Document,
    frame_id: &str,
    include_hidden: bool,
    preview: Option<Preview<'_>>,
    move_preview: Option<MovePreview<'_>>,
) -> Result<()> {
    let canvas = document.canvas();
    let rect = IRect::new(0, 0, canvas.width, canvas.height);
    if preview.is_none() && move_preview.is_none() {
        let mut budget = CompositeBudget::default();
        return pixel_ops::composite_scope(
            buf,
            document,
            rect,
            frame_id,
            None,
            include_hidden,
            &mut budget,
        );
    }
    composite_scope(
        buf,
        document,
        rect,
        frame_id,
        None,
        include_hidden,
        preview,
        move_preview,
    )
}

/// Composite the direct children of `parent` into a rect-local buffer.
/// Groups get their own rect-sized buffer first, so group opacity and blend
/// apply once to the composed group .
#[allow(clippy::too_many_arguments)]
fn composite_scope(
    target: &mut [u8],
    document: &Document,
    rect: IRect,
    frame_id: &str,
    parent: Option<&str>,
    include_hidden: bool,
    preview: Option<Preview<'_>>,
    move_preview: Option<MovePreview<'_>>,
) -> Result<()> {
    for layer in document.layers() {
        if layer.group().map(String::as_str) != parent {
            continue;
        }
        if !layer.visible() && !include_hidden {
            continue;
        }
        if layer.is_group() {
            if layer.opacity() == 0
                || !document
                    .layers()
                    .iter()
                    .any(|child| child.group().is_some_and(|group| group == layer.id()))
            {
                continue;
            }
            let mut group_buf = vec![0u8; rect.width as usize * rect.height as usize * 4];
            composite_scope(
                &mut group_buf,
                document,
                rect,
                frame_id,
                Some(layer.id()),
                include_hidden,
                preview,
                move_preview,
            )?;
            composite_buffer(target, layer.opacity(), layer.blend(), &group_buf)?;
            continue;
        }

        let cel = document.cel(layer.id(), frame_id);
        if let Some(m) = move_preview.filter(|m| m.layer_id == layer.id()) {
            if let Some(cel) = cel {
                let mut image = document
                    .cel_image(layer.id(), frame_id)
                    .ok_or_else(|| Error::Internal("linked cel image missing".to_string()))?
                    .clone();
                let mut offset = cel.offset();
                let dest = IRect::new(
                    m.rect.x + m.dx,
                    m.rect.y + m.dy,
                    m.rect.width,
                    m.rect.height,
                );
                let needed = union_rect(m.rect, dest);
                match grown_to_cover(&image, offset, needed) {
                    Ok(Some((next, next_offset))) => {
                        image = next;
                        offset = next_offset;
                        apply_move_preview(&mut image, offset, m.rect, m.selection, m.dx, m.dy)?;
                    }
                    Ok(None) => {
                        apply_move_preview(&mut image, offset, m.rect, m.selection, m.dx, m.dy)?
                    }
                    Err(_) => {}
                }
                composite_image_region(
                    target,
                    rect,
                    layer.opacity(),
                    layer.blend(),
                    &image,
                    offset,
                )?;
            }
            continue;
        }
        let pending = preview.filter(|p| p.layer_id == layer.id());
        match (cel, pending) {
            (Some(cel), Some(p)) => {
                let mut image = document
                    .cel_image(layer.id(), frame_id)
                    .ok_or_else(|| Error::Internal("linked cel image missing".to_string()))?
                    .clone();
                let mut offset = cel.offset();
                if let Some(need) = points_bbox(p.points) {
                    if let Some((grown, grown_offset)) = grown_to_cover(&image, offset, need)? {
                        image = grown;
                        offset = grown_offset;
                    }
                }
                apply_preview(&mut image, offset, p.points, p.color, p.erase_strength);
                composite_image_region(
                    target,
                    rect,
                    layer.opacity(),
                    layer.blend(),
                    &image,
                    offset,
                )?;
            }
            (None, Some(p)) => {
                let mut image = Image::transparent(1, 1)?;
                let mut offset = IVec2::ZERO;
                if let Some(need) = points_bbox(p.points) {
                    if let Some((grown, grown_offset)) = grown_to_cover(&image, offset, need)? {
                        image = grown;
                        offset = grown_offset;
                    }
                }
                apply_preview(&mut image, offset, p.points, p.color, p.erase_strength);
                composite_image_region(
                    target,
                    rect,
                    layer.opacity(),
                    layer.blend(),
                    &image,
                    offset,
                )?;
            }
            (Some(cel), None) => {
                let image = document
                    .cel_image(layer.id(), frame_id)
                    .ok_or_else(|| Error::Internal("linked cel image missing".to_string()))?;
                composite_image_region(
                    target,
                    rect,
                    layer.opacity(),
                    layer.blend(),
                    image,
                    cel.offset(),
                )?;
            }
            (None, None) => {}
        }
    }
    Ok(())
}

/// Encode a tightly-packed RGBA8 buffer as a deterministic PNG, returning the
/// bytes and the pixel hash.
pub fn encode_png(width: u32, height: u32, rgba: &[u8]) -> Result<PngOutput> {
    let expected = (width as usize)
        .checked_mul(height as usize)
        .and_then(|v| v.checked_mul(4))
        .ok_or_else(|| {
            Error::InvalidArgument(format!("image {}x{} overflows byte length", width, height))
        })?;
    if rgba.len() != expected {
        return Err(Error::InvalidArgument(format!(
            "rgba buffer length {} != expected {}",
            rgba.len(),
            expected
        )));
    }

    let mut bytes = Vec::new();
    let mut encoder = png::Encoder::new(&mut bytes, width, height);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    let mut writer = encoder
        .write_header()
        .map_err(|e| Error::IO(format!("png header: {e}")))?;
    writer
        .write_image_data(rgba)
        .map_err(|e| Error::IO(format!("png data: {e}")))?;
    writer
        .finish()
        .map_err(|e| Error::IO(format!("png finish: {e}")))?;

    Ok(PngOutput {
        bytes,
        pixel_hash: sha256_hex(rgba),
    })
}

/// Decode a PNG into `(width, height, tightly-packed RGBA8 bytes)`. Rejects
/// non-8-bit-RGBA input with [`Error::InvalidArgument`] and corrupt data with
/// [`Error::IO`]. Declared dimensions are checked against the cel budget
/// before the output buffer is allocated.
pub fn decode_rgba8(data: &[u8]) -> Result<(u32, u32, Vec<u8>)> {
    let limits = png::Limits {
        bytes: PNG_DECODE_BUDGET_BYTES,
    };
    let mut decoder = png::Decoder::new_with_limits(Cursor::new(data), limits);
    // Cel-sized images carry no text or ICC payload; ignoring those chunks
    // also avoids eagerly inflating an ICC profile (a small file can declare
    // a huge one).
    decoder.set_ignore_text_chunk(true);
    decoder.set_ignore_iccp_chunk(true);
    let mut reader = decoder.read_info().map_err(map_decode_error)?;
    let info = reader.info();
    if info.color_type != png::ColorType::Rgba || info.bit_depth != png::BitDepth::Eight {
        return Err(Error::InvalidArgument(format!(
            "PNG must be 8-bit RGBA, got color_type={:?} bit_depth={:?}",
            info.color_type, info.bit_depth
        )));
    }
    let width = info.width;
    let height = info.height;
    if u64::from(width) * u64::from(height) > u64::from(MAX_CEL_PIXELS) {
        return Err(Error::InvalidArgument(format!(
            "PNG {width}x{height} exceeds the {MAX_CEL_PIXELS}px pixel limit"
        )));
    }
    if width > MAX_CEL_DIM || height > MAX_CEL_DIM {
        return Err(Error::InvalidArgument(format!(
            "PNG {width}x{height} exceeds the {MAX_CEL_DIM}px dimension limit"
        )));
    }
    let len = (width as usize)
        .checked_mul(height as usize)
        .and_then(|v| v.checked_mul(4))
        .ok_or_else(|| {
            Error::InvalidArgument(format!("image {}x{} overflows byte length", width, height))
        })?;
    let mut buf = vec![0u8; len];
    reader.next_frame(&mut buf).map_err(map_decode_error)?;
    Ok((width, height, buf))
}

/// Map a decoder failure: exceeding the decoder's limits is an input-size
/// violation (reachable on 32-bit targets where the output size overflows),
/// everything else stays an IO error.
fn map_decode_error(e: png::DecodingError) -> Error {
    match e {
        png::DecodingError::LimitsExceeded => {
            Error::InvalidArgument("PNG image data exceeds the decoder's size limits".to_string())
        }
        other => Error::IO(format!("png decode: {other}")),
    }
}

fn validate_scale(scale: u32) -> Result<()> {
    if !SCALES.contains(&scale) {
        return Err(Error::InvalidArgument(format!(
            "scale {scale} not supported (allowed: 1/2/4)"
        )));
    }
    Ok(())
}

fn effective_props(document: &Document, layer: &Layer) -> (bool, u8) {
    document
        .layer_effective(layer.id())
        .unwrap_or((layer.visible(), layer.opacity()))
}

/// Composite one ghost frame in a flat tint under the current frame.
fn composite_onion_frame(
    buf: &mut [u8],
    document: &Document,
    frame_index: usize,
    include_hidden: bool,
    tint: Color,
    alpha: u8,
    layer_index: Option<usize>,
) {
    let Some(frame) = document.frames().get(frame_index) else {
        return;
    };
    let layers: Vec<&Layer> = match layer_index {
        Some(index) => document.layers().get(index).into_iter().collect(),
        None => document.layers().iter().collect(),
    };
    for layer in layers {
        let (visible, opacity) = effective_props(document, layer);
        if !visible && !include_hidden {
            continue;
        }
        if layer.is_group() {
            continue;
        }
        if let Some(cel) = document.cel(layer.id(), frame.id()) {
            let image = match document.cel_image(layer.id(), frame.id()) {
                Some(image) => image,
                None => continue,
            };
            composite_image_tinted(
                buf,
                document.canvas(),
                opacity,
                image,
                cel.offset(),
                tint,
                alpha,
            );
        }
    }
}

fn composite_image_tinted(
    buf: &mut [u8],
    canvas: Size2,
    layer_opacity: u8,
    image: &Image,
    offset: IVec2,
    tint: Color,
    alpha: u8,
) {
    let opacity = ((layer_opacity as u32 * alpha as u32) / 255) as u8;
    if opacity == 0 {
        return;
    }
    let data = image.data();
    for y in 0..image.height() {
        let dst_y = offset.y + y as i32;
        if dst_y < 0 || dst_y >= canvas.height as i32 {
            continue;
        }
        for x in 0..image.width() {
            let dst_x = offset.x + x as i32;
            if dst_x < 0 || dst_x >= canvas.width as i32 {
                continue;
            }
            let src = ((y as usize * image.width() as usize) + x as usize) * 4;
            let a = data[src + 3];
            if a == 0 {
                continue;
            }
            let dst = ((dst_y as usize * canvas.width as usize) + dst_x as usize) * 4;
            composite_pixel(
                buf,
                dst,
                Color::rgba(tint.r, tint.g, tint.b, a),
                opacity,
                BlendMode::Normal,
            );
        }
    }
}

/// Bounding box of canvas-space points, or `None` when empty.
fn points_bbox(points: &[(i32, i32)]) -> Option<IRect> {
    if points.is_empty() {
        return None;
    }
    let (mut min_x, mut min_y) = (i64::MAX, i64::MAX);
    let (mut max_x, mut max_y) = (i64::MIN, i64::MIN);
    for &(x, y) in points {
        min_x = min_x.min(x as i64);
        min_y = min_y.min(y as i64);
        max_x = max_x.max(x as i64);
        max_y = max_y.max(y as i64);
    }
    Some(IRect::new(
        i32::try_from(min_x).ok()?,
        i32::try_from(min_y).ok()?,
        u32::try_from(max_x - min_x + 1).ok()?,
        u32::try_from(max_y - min_y + 1).ok()?,
    ))
}

/// Write pending canvas pixels into a layer image (translated by `offset`).
/// Out-of-image points are dropped; alpha 0 clears the pixel.
fn apply_preview(
    image: &mut Image,
    offset: IVec2,
    points: &[(i32, i32)],
    color: Color,
    erase_strength: Option<u8>,
) {
    for &(x, y) in points {
        let ix = x - offset.x;
        let iy = y - offset.y;
        if ix < 0 || iy < 0 {
            continue;
        }
        let pixel = match erase_strength {
            Some(strength) => {
                let old = image
                    .get_pixel(ix as u32, iy as u32)
                    .unwrap_or(Color::TRANSPARENT);
                let alpha = ((u16::from(old.a) * u16::from(255 - strength) + 127) / 255) as u8;
                Color::rgba(old.r, old.g, old.b, alpha)
            }
            None => color,
        };
        let _ = image.set_pixel(ix as u32, iy as u32, pixel);
    }
}

fn union_rect(a: IRect, b: IRect) -> IRect {
    let x = a.x.min(b.x);
    let y = a.y.min(b.y);
    let right = (a.x + a.width as i32).max(b.x + b.width as i32);
    let bottom = (a.y + a.height as i32).max(b.y + b.height as i32);
    IRect::new(x, y, (right - x).max(0) as u32, (bottom - y).max(0) as u32)
}

/// Snapshot the rect, clear it, then write it back translated. Mirrors the
/// commit path so the preview cannot smear on overlapping moves.
fn apply_move_preview(
    image: &mut Image,
    offset: IVec2,
    rect: IRect,
    selection: Option<&SelectionMask>,
    dx: i32,
    dy: i32,
) -> Result<()> {
    let mut moving = Vec::with_capacity((rect.width as usize) * (rect.height as usize));
    for y in rect.y..rect.y + rect.height as i32 {
        for x in rect.x..rect.x + rect.width as i32 {
            if selection.is_some_and(|mask| !mask.contains(x, y)) {
                continue;
            }
            let ix = x - offset.x;
            let iy = y - offset.y;
            let color = if ix >= 0 && iy >= 0 {
                image
                    .get_pixel(ix as u32, iy as u32)
                    .unwrap_or(Color::TRANSPARENT)
            } else {
                Color::TRANSPARENT
            };
            moving.push((x, y, x + dx, y + dy, color));
        }
    }
    for &(x, y, _, _, _) in &moving {
        let ix = x - offset.x;
        let iy = y - offset.y;
        if ix >= 0 && iy >= 0 {
            image.set_pixel(ix as u32, iy as u32, Color::TRANSPARENT)?;
        }
    }
    for &(_, _, tx, ty, color) in &moving {
        let ix = tx - offset.x;
        let iy = ty - offset.y;
        if ix >= 0 && iy >= 0 {
            image.set_pixel(ix as u32, iy as u32, color)?;
        }
    }
    Ok(())
}

/// Composite only `rect` (canvas coordinates) of `frame`, for incremental
/// redraws. The returned buffer is `rect.width * rect.height * 4`; the rect is
/// clipped to the canvas first (an empty rect returns an empty buffer).
///
/// Uncommitted previews are not supported here: the session falls back to a
/// full render while a gesture or selection move is in progress.
pub fn render_rect(
    document: &Document,
    frame: usize,
    rect: IRect,
    include_hidden: bool,
) -> Result<Vec<u8>> {
    render_rect_with_preview(document, frame, rect, include_hidden, None, None)
}

/// [`render_rect`] plus the same optional previews as
/// [`render_frame_with_previews`]. Used to refresh only the area covered by an
/// in-progress stroke or selection move.
pub fn render_rect_with_onion(
    document: &Document,
    frame: usize,
    rect: IRect,
    include_hidden: bool,
    preview: Option<Preview<'_>>,
    move_preview: Option<MovePreview<'_>>,
    onion: Option<OnionStyle>,
) -> Result<Vec<u8>> {
    let frame = document
        .frames()
        .get(frame)
        .ok_or_else(|| Error::InvalidArgument(format!("frame index {frame} out of range")))?;
    let rect = clip_to_canvas(rect, document.canvas());
    if rect.width == 0 || rect.height == 0 {
        return Ok(Vec::new());
    }
    let mut buf = vec![0u8; (rect.width as usize) * (rect.height as usize) * 4];

    if let Some(onion) = onion {
        let index = document
            .frames()
            .iter()
            .position(|candidate| candidate.id() == frame.id())
            .unwrap_or(0);
        for (ghost, tint) in onion_ghosts(document, index, &onion) {
            composite_onion_frame_region(
                &mut buf,
                document,
                ghost,
                rect,
                include_hidden,
                tint,
                onion.alpha,
                onion.layer_index,
            );
        }
    }

    composite_scope(
        &mut buf,
        document,
        rect,
        frame.id(),
        None,
        include_hidden,
        preview,
        move_preview,
    )?;
    Ok(buf)
}

/// [`render_rect_with_onion`] without onion skins.
pub fn render_rect_with_preview(
    document: &Document,
    frame: usize,
    rect: IRect,
    include_hidden: bool,
    preview: Option<Preview<'_>>,
    move_preview: Option<MovePreview<'_>>,
) -> Result<Vec<u8>> {
    render_rect_with_onion(
        document,
        frame,
        rect,
        include_hidden,
        preview,
        move_preview,
        None,
    )
}

fn clip_to_canvas(rect: IRect, canvas: Size2) -> IRect {
    let x0 = i64::from(rect.x).max(0);
    let y0 = i64::from(rect.y).max(0);
    let x1 = (i64::from(rect.x) + i64::from(rect.width)).min(i64::from(canvas.width));
    let y1 = (i64::from(rect.y) + i64::from(rect.height)).min(i64::from(canvas.height));
    if x1 <= x0 || y1 <= y0 {
        return IRect::new(0, 0, 0, 0);
    }
    IRect::new(x0 as i32, y0 as i32, (x1 - x0) as u32, (y1 - y0) as u32)
}

/// Composite one ghost frame in a flat tint into a region buffer.
#[allow(clippy::too_many_arguments)]
fn composite_onion_frame_region(
    buf: &mut [u8],
    document: &Document,
    frame_index: usize,
    rect: IRect,
    include_hidden: bool,
    tint: Color,
    alpha: u8,
    layer_index: Option<usize>,
) {
    let Some(frame) = document.frames().get(frame_index) else {
        return;
    };
    let layers: Vec<&Layer> = match layer_index {
        Some(index) => document.layers().get(index).into_iter().collect(),
        None => document.layers().iter().collect(),
    };
    for layer in layers {
        let (visible, opacity) = effective_props(document, layer);
        if !visible && !include_hidden {
            continue;
        }
        if layer.is_group() {
            continue;
        }
        if let Some(cel) = document.cel(layer.id(), frame.id()) {
            let image = match document.cel_image(layer.id(), frame.id()) {
                Some(image) => image,
                None => continue,
            };
            composite_image_region_tinted(buf, rect, opacity, image, cel.offset(), tint, alpha);
        }
    }
}

fn composite_image_region_tinted(
    buf: &mut [u8],
    rect: IRect,
    layer_opacity: u8,
    image: &Image,
    offset: IVec2,
    tint: Color,
    alpha: u8,
) {
    let opacity = ((layer_opacity as u32 * alpha as u32) / 255) as u8;
    if opacity == 0 {
        return;
    }
    let data = image.data();
    let right = rect.x + rect.width as i32;
    let bottom = rect.y + rect.height as i32;

    for y in 0..image.height() {
        let dst_y = offset.y + y as i32;
        if dst_y < rect.y || dst_y >= bottom {
            continue;
        }
        for x in 0..image.width() {
            let dst_x = offset.x + x as i32;
            if dst_x < rect.x || dst_x >= right {
                continue;
            }
            let src = ((y as usize * image.width() as usize) + x as usize) * 4;
            let a = data[src + 3];
            if a == 0 {
                continue;
            }
            let dst =
                (((dst_y - rect.y) as usize * rect.width as usize) + (dst_x - rect.x) as usize) * 4;
            composite_pixel(
                buf,
                dst,
                Color::rgba(tint.r, tint.g, tint.b, a),
                opacity,
                BlendMode::Normal,
            );
        }
    }
}

fn nearest_neighbor_scale(src: &[u8], width: usize, height: usize, scale: usize) -> Vec<u8> {
    let out_width = width * scale;
    let out_height = height * scale;
    let mut out = vec![0u8; out_width * out_height * 4];
    for y in 0..out_height {
        let sy = y / scale;
        for x in 0..out_width {
            let sx = x / scale;
            let s = (sy * width + sx) * 4;
            let d = (y * out_width + x) * 4;
            out[d..d + 4].copy_from_slice(&src[s..s + 4]);
        }
    }
    out
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for b in digest {
        out.push_str(&format!("{b:02x}"));
    }
    out
}
