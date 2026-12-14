//! Deterministic RGBA8 PNG encode/decode for `.pxproj` cel images.
//!
//! Cel images are always canvas-sized 8-bit RGBA. Encoding is deterministic
//! (fixed input yields fixed bytes); decoding rejects any non-8-bit-RGBA PNG
//! with [`PxprojError::InvalidArgument`] and any undecodable PNG data with
//! [`PxprojError::IO`].
//!
//! Decoding is bounded before the output buffer is allocated: the compressed
//! input, the declared width/height, and the pixel count are checked against
//! [`crate::limits`] first, so a header declaring a giant image cannot make
//! this crate allocate or decode more than one cel image.

use std::io::Cursor;

use crate::error::{PxprojError, Result};
use crate::limits::{MAX_PNG_DIM, MAX_PNG_INPUT_BYTES, MAX_PNG_PIXELS};

/// Encode a tightly-packed RGBA8 buffer (`width * height * 4` bytes) as PNG.
pub fn encode_rgba8(width: u32, height: u32, rgba: &[u8]) -> Result<Vec<u8>> {
    let expected = expected_len(width, height)?;
    if rgba.len() != expected {
        return Err(PxprojError::invalid_argument(format!(
            "rgba buffer length {} != expected {} ({}x{}x4)",
            rgba.len(),
            expected,
            width,
            height
        )));
    }

    let mut out = Vec::new();
    let mut encoder = png::Encoder::new(&mut out, width, height);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    let mut writer = encoder
        .write_header()
        .map_err(|e| PxprojError::io(format!("png header: {e}")))?;
    writer
        .write_image_data(rgba)
        .map_err(|e| PxprojError::io(format!("png data: {e}")))?;
    writer
        .finish()
        .map_err(|e| PxprojError::io(format!("png finish: {e}")))?;
    Ok(out)
}

/// Decode a PNG into `(width, height, tightly-packed RGBA8 bytes)`.
///
/// Non-8-bit-RGBA PNGs (RGB, indexed, grayscale, 16-bit, …) are rejected with
/// [`PxprojError::InvalidArgument`]; corrupt/undecodable data is rejected with
/// [`PxprojError::IO`].
pub fn decode_rgba8(data: &[u8]) -> Result<(u32, u32, Vec<u8>)> {
    if data.len() as u64 > MAX_PNG_INPUT_BYTES {
        return Err(PxprojError::invalid_argument(format!(
            "cel PNG is {} bytes, over the {MAX_PNG_INPUT_BYTES}-byte limit",
            data.len()
        )));
    }
    // Cel PNGs carry no text or ICC payload, so ignore those chunks: the ICC
    // chunk in particular is inflated eagerly, which a small file can turn
    // into large work. The input cap above bounds everything else the decoder
    // may retain; the dimension check below bounds row buffers and the output.
    let mut decoder = png::Decoder::new(Cursor::new(data));
    decoder.set_ignore_text_chunk(true);
    decoder.set_ignore_iccp_chunk(true);
    let mut reader = decoder.read_info().map_err(map_decode_error)?;
    let info = reader.info();
    if info.color_type != png::ColorType::Rgba || info.bit_depth != png::BitDepth::Eight {
        return Err(PxprojError::invalid_argument(format!(
            "cel PNG must be 8-bit RGBA, got color_type={:?} bit_depth={:?}",
            info.color_type, info.bit_depth
        )));
    }
    let width = info.width;
    let height = info.height;
    validate_dimensions(width, height)?;
    let len = expected_len(width, height)?;
    let mut buf = vec![0u8; len];
    reader.next_frame(&mut buf).map_err(map_decode_error)?;
    Ok((width, height, buf))
}

/// Map a decoder failure: exceeding the decoder's limits is an input-size
/// violation (reachable on 32-bit targets where the output size overflows),
/// everything else stays an IO error.
fn map_decode_error(e: png::DecodingError) -> PxprojError {
    match e {
        png::DecodingError::LimitsExceeded => {
            PxprojError::invalid_argument("PNG image data exceeds the decoder's size limits")
        }
        other => PxprojError::io(format!("png decode: {other}")),
    }
}

/// Decode any PNG (RGB/RGBA/gray/palette, 1–16 bit) into 8-bit RGBA.
///
/// This is the permissive path for PNG **import**; cel PNGs inside `.pxproj`
/// stay on [`decode_rgba8`], which enforces the format contract (8-bit RGBA
/// only). The same input/尺寸/像素 budgets apply before anything is allocated.
pub fn decode_png_any_to_rgba8(data: &[u8]) -> Result<(u32, u32, Vec<u8>)> {
    if data.len() as u64 > MAX_PNG_INPUT_BYTES {
        return Err(PxprojError::invalid_argument(format!(
            "PNG is {} bytes, over the {MAX_PNG_INPUT_BYTES}-byte limit",
            data.len()
        )));
    }
    // Same decoder budget as the cel path: text/ICC are not needed and a
    // small file must not inflate a large profile.
    let limits = png::Limits {
        bytes: MAX_PNG_INPUT_BYTES as usize,
    };
    let mut decoder = png::Decoder::new_with_limits(Cursor::new(data), limits);
    decoder.set_ignore_text_chunk(true);
    decoder.set_ignore_iccp_chunk(true);
    decoder.set_transformations(png::Transformations::normalize_to_color8());
    let mut reader = decoder.read_info().map_err(map_decode_error)?;
    let info = reader.info();
    let width = info.width;
    let height = info.height;
    validate_dimensions(width, height)?;

    let (color, depth) = reader.output_color_type();
    if depth != png::BitDepth::Eight {
        return Err(PxprojError::invalid_argument(format!(
            "PNG normalized to {depth:?}, expected 8-bit"
        )));
    }
    let size = reader
        .output_buffer_size()
        .ok_or_else(|| PxprojError::invalid_argument("PNG output buffer size overflowed"))?;
    let mut raw = vec![0u8; size];
    let out = reader.next_frame(&mut raw).map_err(map_decode_error)?;
    let pixels = &raw[..out.buffer_size()];
    let rgba = expand_to_rgba(pixels, color, width as usize, height as usize)?;
    Ok((width, height, rgba))
}

fn expand_to_rgba(
    pixels: &[u8],
    color: png::ColorType,
    width: usize,
    height: usize,
) -> Result<Vec<u8>> {
    let count = width
        .checked_mul(height)
        .ok_or_else(|| PxprojError::invalid_argument("PNG dimensions overflow"))?;
    let mut out = Vec::with_capacity(count * 4);
    match color {
        png::ColorType::Rgba => {
            if pixels.len() != count * 4 {
                return Err(PxprojError::invalid_argument(
                    "PNG RGBA buffer length mismatch",
                ));
            }
            out.extend_from_slice(pixels);
        }
        png::ColorType::Rgb => {
            if pixels.len() != count * 3 {
                return Err(PxprojError::invalid_argument(
                    "PNG RGB buffer length mismatch",
                ));
            }
            for chunk in pixels.as_chunks::<3>().0 {
                out.extend_from_slice(&[chunk[0], chunk[1], chunk[2], 255]);
            }
        }
        png::ColorType::GrayscaleAlpha => {
            if pixels.len() != count * 2 {
                return Err(PxprojError::invalid_argument(
                    "PNG grayscale+alpha buffer length mismatch",
                ));
            }
            for chunk in pixels.as_chunks::<2>().0 {
                out.extend_from_slice(&[chunk[0], chunk[0], chunk[0], chunk[1]]);
            }
        }
        png::ColorType::Grayscale => {
            if pixels.len() != count {
                return Err(PxprojError::invalid_argument(
                    "PNG grayscale buffer length mismatch",
                ));
            }
            for &value in pixels {
                out.extend_from_slice(&[value, value, value, 255]);
            }
        }
        png::ColorType::Indexed => {
            return Err(PxprojError::invalid_argument(
                "PNG indexed output was not expanded",
            ));
        }
    }
    Ok(out)
}

/// Reject a declared image size that exceeds the cel budget, before the RGBA
/// output buffer is allocated.
fn validate_dimensions(width: u32, height: u32) -> Result<()> {
    // Pixel count first: with the current core constants the dimension check
    // implies it, but the two budgets must not drift apart if they change.
    if u64::from(width) * u64::from(height) > MAX_PNG_PIXELS {
        return Err(PxprojError::invalid_argument(format!(
            "cel PNG {width}x{height} exceeds the {MAX_PNG_PIXELS}px limit"
        )));
    }
    if width > MAX_PNG_DIM || height > MAX_PNG_DIM {
        return Err(PxprojError::invalid_argument(format!(
            "cel PNG {width}x{height} exceeds the {MAX_PNG_DIM}px limit"
        )));
    }
    Ok(())
}

fn expected_len(width: u32, height: u32) -> Result<usize> {
    (width as usize)
        .checked_mul(height as usize)
        .and_then(|v| v.checked_mul(4))
        .ok_or_else(|| {
            PxprojError::invalid_argument(format!(
                "image dimensions {}x{} overflow byte length",
                width, height
            ))
        })
}

/// Insert UTF-8 `iTXt` chunks after `IHDR`.
///
/// Used for export metadata (Author/Copyright/License/Software/Source). The
/// image bytes are not touched; callers pass a freshly encoded PNG/APNG.
pub fn insert_png_text(data: &[u8], pairs: &[(String, String)]) -> Result<Vec<u8>> {
    if pairs.is_empty() {
        return Ok(data.to_vec());
    }
    const SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
    if data.len() < 8 || data[..8] != SIGNATURE {
        return Err(PxprojError::invalid_argument("not a PNG stream"));
    }
    let mut at = 8usize;
    let mut insert_at = None;
    while at + 12 <= data.len() {
        let len = u32::from_be_bytes([data[at], data[at + 1], data[at + 2], data[at + 3]]) as usize;
        let end = at
            .checked_add(12)
            .and_then(|v| v.checked_add(len))
            .ok_or_else(|| PxprojError::invalid_argument("PNG chunk length overflow"))?;
        if end > data.len() {
            return Err(PxprojError::invalid_argument("truncated PNG chunk"));
        }
        let kind = &data[at + 4..at + 8];
        if kind == b"IHDR" {
            insert_at = Some(end);
            break;
        }
        at = end;
    }
    let insert_at = insert_at.ok_or_else(|| PxprojError::invalid_argument("PNG has no IHDR"))?;
    let mut extra = Vec::new();
    for (keyword, text) in pairs {
        if keyword.is_empty() || keyword.len() > 79 || !keyword.is_ascii() {
            return Err(PxprojError::invalid_argument("invalid PNG text keyword"));
        }
        let mut body = Vec::with_capacity(keyword.len() + text.len() + 5);
        body.extend_from_slice(keyword.as_bytes());
        body.extend_from_slice(&[0, 0, 0, 0, 0]);
        body.extend_from_slice(text.as_bytes());
        let len = u32::try_from(body.len())
            .map_err(|_| PxprojError::invalid_argument("PNG text chunk too large"))?;
        extra.extend_from_slice(&len.to_be_bytes());
        extra.extend_from_slice(b"iTXt");
        extra.extend_from_slice(&body);
        let mut crc = crc32fast::Hasher::new();
        crc.update(b"iTXt");
        crc.update(&body);
        extra.extend_from_slice(&crc.finalize().to_be_bytes());
    }
    let mut out = Vec::with_capacity(data.len() + extra.len());
    out.extend_from_slice(&data[..insert_at]);
    out.extend_from_slice(&extra);
    out.extend_from_slice(&data[insert_at..]);
    Ok(out)
}

/// Insert a GIF Comment Extension after the global colour table (if any) and
/// before the first image. The payload is UTF-8; readers that only expect
/// 7-bit ASCII still see a valid extension.
pub fn add_gif_comment(data: &[u8], comment: &str) -> Result<Vec<u8>> {
    if comment.is_empty() {
        return Ok(data.to_vec());
    }
    if data.len() < 13 || (data[..6] != *b"GIF89a" && data[..6] != *b"GIF87a") {
        return Err(PxprojError::invalid_argument("not a GIF stream"));
    }
    let rewrite_89a = data[..6] == *b"GIF87a";
    let packed = data[10];
    let mut at = 13usize;
    if packed & 0x80 != 0 {
        let size = 3usize * (1usize << (usize::from(packed & 0x07) + 1));
        at = at
            .checked_add(size)
            .ok_or_else(|| PxprojError::invalid_argument("GIF colour table overflow"))?;
        if at > data.len() {
            return Err(PxprojError::invalid_argument("truncated GIF colour table"));
        }
    }
    let bytes = comment.as_bytes();
    let mut extension = Vec::with_capacity(bytes.len() + 5 + bytes.len() / 255);
    extension.extend_from_slice(&[0x21, 0xFE]);
    for chunk in bytes.chunks(255) {
        extension.push(chunk.len() as u8);
        extension.extend_from_slice(chunk);
    }
    extension.push(0);
    let mut out = Vec::with_capacity(data.len() + extension.len());
    out.extend_from_slice(&data[..at]);
    out.extend_from_slice(&extension);
    out.extend_from_slice(&data[at..]);
    if rewrite_89a {
        out[4] = b'9';
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use super::*;

    #[test]
    fn png_text_is_inserted_after_ihdr() {
        let png = encode_rgba8(1, 1, &[1, 2, 3, 255]).expect("png");
        let out = insert_png_text(
            &png,
            &[
                ("Author".to_string(), "Ada".to_string()),
                ("License".to_string(), "CC0".to_string()),
            ],
        )
        .expect("text");
        assert!(out.len() > png.len());
        let ihdr = 8usize;
        let ihdr_len =
            u32::from_be_bytes([out[ihdr], out[ihdr + 1], out[ihdr + 2], out[ihdr + 3]]) as usize;
        let first = 8 + 12 + ihdr_len;
        assert_eq!(&out[first + 4..first + 8], b"iTXt");
        assert!(out.windows(3).any(|w| w == b"Ada"));
    }

    #[test]
    fn gif_comment_is_inserted_after_colour_table() {
        let gif = b"GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff\x00\x00\x00\x3b";
        let out = add_gif_comment(gif, "Ada").expect("comment");
        assert!(out.windows(6).any(|w| w == b"\x21\xfe\x03Ada"));
        assert!(out.windows(1).any(|w| w == b"\xfe"));
    }
}
