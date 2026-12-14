//! Invisible trace IDs for exported PNG/APNG/sprite sheets .
//!
//! Payload is fixed-size: `PXW1` + 16 hex characters = 20 bytes / 160 bits.
//! Bits are carried in transparent pixels' RGB LSBs (3 bits/pixel; RGB is
//! invisible when alpha is 0) and, when present, semi-transparent alpha LSBs
//! (alpha 2..=253 so flipping the LSB never changes the opacity class).
//! The payload repeats over the available capacity so a few damaged pixels do
//! not destroy it. Scaling, palette quantization and lossy re-encoding are
//! explicitly outside the guarantee.

use std::io::Cursor;

use crate::error::{PxprojError, Result};

pub const TRACE_MAGIC: &[u8; 4] = b"PXW1";
pub const TRACE_ID_LEN: usize = 16;
const PAYLOAD_BYTES: usize = 4 + TRACE_ID_LEN;
pub const TRACE_BITS: usize = PAYLOAD_BYTES * 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Slot {
    Transparent,
    Alpha,
}

fn normalize_id(id: &str) -> Result<Vec<u8>> {
    let bytes = id.as_bytes();
    if bytes.len() != TRACE_ID_LEN || !bytes.iter().all(u8::is_ascii_hexdigit) {
        return Err(PxprojError::invalid_argument(
            "trace id must be 16 hexadecimal characters",
        ));
    }
    Ok(bytes.iter().map(|b| b.to_ascii_lowercase()).collect())
}

fn payload(id: &str) -> Result<[u8; PAYLOAD_BYTES]> {
    let id = normalize_id(id)?;
    let mut out = [0u8; PAYLOAD_BYTES];
    out[..4].copy_from_slice(TRACE_MAGIC);
    out[4..].copy_from_slice(&id);
    Ok(out)
}

fn slots(rgba: &[u8]) -> impl Iterator<Item = (usize, Slot)> + '_ {
    rgba.as_chunks::<4>()
        .0
        .iter()
        .enumerate()
        .flat_map(|(index, px)| {
            let base = index * 4;
            let alpha = px[3];
            if alpha == 0 {
                // (offset, slot) for R/G/B LSBs
                [
                    Some((base, Slot::Transparent)),
                    Some((base + 1, Slot::Transparent)),
                    Some((base + 2, Slot::Transparent)),
                ]
                .into_iter()
                .flatten()
            } else if (2..=253).contains(&alpha) {
                [Some((base + 3, Slot::Alpha)), None, None]
                    .into_iter()
                    .flatten()
            } else {
                [None, None, None].into_iter().flatten()
            }
        })
}

pub fn validate_trace_id(id: &str) -> Result<()> {
    normalize_id(id).map(|_| ())
}

pub fn capacity_bits(rgba: &[u8]) -> usize {
    slots(rgba).count()
}

fn payload_bit(payload: &[u8; PAYLOAD_BYTES], index: usize) -> u8 {
    (payload[index / 8] >> (7 - (index % 8))) & 1
}

/// Embed `id` into a tightly packed RGBA8 buffer.
pub fn embed_trace(rgba: &mut [u8], width: u32, height: u32, id: &str) -> Result<()> {
    if rgba.len() != (width as usize) * (height as usize) * 4 {
        return Err(PxprojError::invalid_argument(
            "trace RGBA buffer length does not match dimensions",
        ));
    }
    let payload = payload(id)?;
    let targets: Vec<usize> = slots(rgba).map(|(offset, _slot)| offset).collect();
    if targets.len() < TRACE_BITS {
        return Err(PxprojError::invalid_argument(format!(
            "not enough transparent pixels for a trace id ({} bits, need {TRACE_BITS}); use a transparent background or a larger canvas",
            targets.len()
        )));
    }
    for (position, target) in targets.into_iter().enumerate() {
        let bit = payload_bit(&payload, position % TRACE_BITS);
        rgba[target] = (rgba[target] & 0xFE) | bit;
    }
    Ok(())
}

/// Extract the trace ID from a tightly packed RGBA8 buffer, if valid.
pub fn extract_trace(rgba: &[u8], width: u32, height: u32) -> Option<String> {
    if width == 0 || height == 0 || rgba.len() != (width as usize) * (height as usize) * 4 {
        return None;
    }
    if !rgba.len().is_multiple_of(4) {
        return None;
    }
    let capacity = capacity_bits(rgba);
    if capacity < TRACE_BITS {
        return None;
    }
    let mut ones = [0u32; TRACE_BITS];
    let mut counts = [0u32; TRACE_BITS];
    for (position, (offset, _slot)) in slots(rgba).enumerate() {
        let index = position % TRACE_BITS;
        counts[index] += 1;
        if rgba[offset] & 1 == 1 {
            ones[index] += 1;
        }
    }
    let mut bits = [0u8; TRACE_BITS];
    for index in 0..TRACE_BITS {
        if counts[index] == 0 {
            return None;
        }
        bits[index] = u8::from(ones[index] * 2 >= counts[index]);
    }
    let mut bytes = [0u8; PAYLOAD_BYTES];
    for (byte_index, byte) in bytes.iter_mut().enumerate() {
        let mut value = 0u8;
        for bit in 0..8 {
            value = (value << 1) | bits[byte_index * 8 + bit];
        }
        *byte = value;
    }
    if &bytes[..4] != TRACE_MAGIC {
        return None;
    }
    let id = std::str::from_utf8(&bytes[4..]).ok()?;
    if id.len() != TRACE_ID_LEN || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    Some(id.to_string())
}

fn decode_apng_first_frame(data: &[u8]) -> Option<(u32, u32, Vec<u8>)> {
    let mut decoder = png::Decoder::new(Cursor::new(data));
    decoder.set_transformations(png::Transformations::normalize_to_color8());
    decoder.set_ignore_text_chunk(true);
    decoder.set_ignore_iccp_chunk(true);
    let mut reader = decoder.read_info().ok()?;
    reader.info().animation_control()?;
    reader.next_frame_info().ok()?;
    let mut buf = vec![0u8; reader.output_buffer_size()?];
    let info = reader.next_frame(&mut buf).ok()?;
    if info.color_type != png::ColorType::Rgba || info.bit_depth != png::BitDepth::Eight {
        return None;
    }
    let len = (info.width as usize) * (info.height as usize) * 4;
    if buf.len() < len {
        return None;
    }
    buf.truncate(len);
    Some((info.width, info.height, buf))
}

/// Decode a PNG (or the first frame of an APNG) and extract its trace ID.
pub fn verify_png_trace(data: &[u8]) -> Result<Option<String>> {
    let (width, height, rgba) = crate::decode_png_any_to_rgba8(data)?;
    if let Some(id) = extract_trace(&rgba, width, height) {
        return Ok(Some(id));
    }
    if let Some((width, height, rgba)) = decode_apng_first_frame(data) {
        return Ok(extract_trace(&rgba, width, height));
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use super::*;

    #[test]
    fn transparent_rgb_lsb_round_trips() {
        let mut rgba = vec![0u8; 8 * 8 * 4];
        embed_trace(&mut rgba, 8, 8, "0123456789abcdef").unwrap();
        assert_eq!(
            extract_trace(&rgba, 8, 8).as_deref(),
            Some("0123456789abcdef")
        );
        // Visible alpha and transparent alpha are untouched.
        assert!(rgba.as_chunks::<4>().0.iter().all(|px| px[3] == 0));
    }

    #[test]
    fn semi_transparent_alpha_lsb_contributes_capacity() {
        // 4x4 with alpha 128 has only 16 alpha bits, not enough; 8x8 gives 64,
        // still below 160. Use 16x8 semi pixels (128 bits) plus transparent
        // pixels to cross the threshold.
        let mut rgba = vec![0u8; 16 * 8 * 4];
        for (index, px) in rgba.as_chunks_mut::<4>().0.iter_mut().enumerate() {
            if index % 2 == 0 {
                px[3] = 128;
            }
        }
        embed_trace(&mut rgba, 16, 8, "abcdef0123456789").unwrap();
        assert_eq!(
            extract_trace(&rgba, 16, 8).as_deref(),
            Some("abcdef0123456789")
        );
        assert!(rgba
            .as_chunks::<4>()
            .0
            .iter()
            .any(|px| px[3] == 128 || px[3] == 129));
    }

    #[test]
    fn small_or_opaque_canvas_reports_capacity_error() {
        let mut rgba = vec![0u8; 4 * 4 * 4];
        assert!(embed_trace(&mut rgba, 4, 4, "0123456789abcdef").is_err());
        let mut opaque = vec![255u8; 16 * 16 * 4];
        assert!(embed_trace(&mut opaque, 16, 16, "0123456789abcdef").is_err());
    }

    #[test]
    fn invalid_ids_are_rejected() {
        let mut rgba = vec![0u8; 16 * 16 * 4];
        assert!(embed_trace(&mut rgba, 16, 16, "short").is_err());
        assert!(embed_trace(&mut rgba, 16, 16, "zzzzzzzzzzzzzzzz").is_err());
    }
}
