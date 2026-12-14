//! Animated export: GIF, APNG and sprite sheet PNG+JSON.
//!
//! Input frames are already composited, scaled RGBA8 buffers. Keeping the
//! renderer out of this module makes the encoders deterministic and testable
//! with hand-built frames. GIF has a 1-bit alpha and 256-colour limit; callers
//! should tell the user when a semi-transparent/complex image is flattened.

use std::fmt::Display;

use apng::{BlendOp, DisposeOp, Encoder as ApngEncoder, Frame as ApngFrame, PNGImage};
use pixel_core::{Color, Error, Result};
use serde_json::{json, Value};

use crate::{encode_png, SCALES};

/// One composited frame for a GIF/APNG/sprite sheet.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AnimationFrame {
    /// Tightly packed RGBA8 pixels, `width * height * 4` bytes.
    pub rgba: Vec<u8>,
    /// Display duration in milliseconds.
    pub delay_ms: u32,
}

/// Tag metadata carried into the sprite-sheet JSON.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpriteTag {
    pub name: String,
    pub from: u32,
    pub to: u32,
    pub direction: String,
    pub color: Color,
}

/// Sprite-sheet PNG+JSON output.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpriteSheetOutput {
    pub png: Vec<u8>,
    pub json: String,
}

/// Sprite-sheet layout. `columns` is clamped to `1..=frames.len`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SpriteSheetOptions {
    pub columns: u32,
    pub spacing: u32,
    pub margin: u32,
}

impl Default for SpriteSheetOptions {
    fn default() -> Self {
        Self {
            columns: 1,
            spacing: 0,
            margin: 0,
        }
    }
}

fn animation_err(error: impl Display) -> Error {
    Error::IO(format!("animation export: {error}"))
}

fn validate_frames(width: u32, height: u32, frames: &[AnimationFrame]) -> Result<usize> {
    if width == 0 || height == 0 {
        return Err(Error::InvalidArgument(
            "animation frame size must be non-zero".to_string(),
        ));
    }
    if frames.is_empty() {
        return Err(Error::InvalidArgument(
            "animation needs at least one frame".to_string(),
        ));
    }
    let expected = (width as usize)
        .checked_mul(height as usize)
        .and_then(|v| v.checked_mul(4))
        .ok_or_else(|| {
            Error::InvalidArgument(format!("frame {width}x{height} overflows byte length"))
        })?;
    for (index, frame) in frames.iter().enumerate() {
        if frame.rgba.len() != expected {
            return Err(Error::InvalidArgument(format!(
                "frame {index} has {} bytes, expected {expected}",
                frame.rgba.len()
            )));
        }
    }
    Ok(expected)
}

/// GIF delay units are 10 ms; round to the nearest unit, never zero.
fn gif_delay(delay_ms: u32) -> u16 {
    (u32::from(u16::MAX).min((delay_ms + 5) / 10)).max(1) as u16
}

/// Encode an animated GIF. Any non-zero alpha becomes opaque (GIF's 1-bit
/// transparency limitation); callers should report that downgrade.
pub fn encode_gif(
    width: u32,
    height: u32,
    frames: &[AnimationFrame],
    loop_play: bool,
) -> Result<Vec<u8>> {
    validate_frames(width, height, frames)?;
    if width > u16::MAX as u32 || height > u16::MAX as u32 {
        return Err(Error::InvalidArgument(
            "GIF dimensions exceed 65535".to_string(),
        ));
    }
    let mut out = Vec::new();
    {
        let mut encoder =
            gif::Encoder::new(&mut out, width as u16, height as u16, &[]).map_err(animation_err)?;
        encoder
            .set_repeat(if loop_play {
                gif::Repeat::Infinite
            } else {
                gif::Repeat::Finite(1)
            })
            .map_err(animation_err)?;
        for frame in frames {
            let mut rgba = frame.rgba.clone();
            let mut encoded =
                gif::Frame::from_rgba_speed(width as u16, height as u16, &mut rgba, 10);
            encoded.delay = gif_delay(frame.delay_ms);
            encoded.dispose = gif::DisposalMethod::Background;
            encoder.write_frame(&encoded).map_err(animation_err)?;
        }
    }
    Ok(out)
}

/// Encode an APNG with full alpha. `delay_num / 1000` carries the duration.
pub fn encode_apng(
    width: u32,
    height: u32,
    frames: &[AnimationFrame],
    loop_play: bool,
) -> Result<Vec<u8>> {
    validate_frames(width, height, frames)?;
    let images: Vec<PNGImage> = frames
        .iter()
        .map(|frame| PNGImage {
            width,
            height,
            data: frame.rgba.clone(),
            color_type: apng::image_png::ColorType::Rgba,
            bit_depth: apng::image_png::BitDepth::Eight,
        })
        .collect();
    let plays = if loop_play { 0 } else { 1 };
    let config = apng::create_config(&images, Some(plays)).map_err(animation_err)?;
    let mut out = Vec::new();
    {
        let mut encoder = ApngEncoder::new(&mut out, config).map_err(animation_err)?;
        for (frame, image) in frames.iter().zip(images.iter()) {
            let control = ApngFrame {
                delay_num: Some(frame.delay_ms.clamp(1, u16::MAX as u32) as u16),
                delay_den: Some(1000),
                dispose_op: Some(DisposeOp::ApngDisposeOpNone),
                blend_op: Some(BlendOp::ApngBlendOpSource),
                ..ApngFrame::default()
            };
            encoder.write_frame(image, control).map_err(animation_err)?;
        }
        encoder.finish_encode().map_err(animation_err)?;
    }
    Ok(out)
}

fn color_hex(color: Color) -> String {
    format!(
        "#{:02x}{:02x}{:02x}{:02x}",
        color.r, color.g, color.b, color.a
    )
}

fn checked_sheet_dim(value: u64, label: &str) -> Result<u32> {
    u32::try_from(value).map_err(|_| Error::InvalidArgument(format!("{label} is too large")))
}

/// Build a sprite sheet PNG and its JSON manifest.
///
/// Frames are laid out left-to-right, top-to-bottom. The JSON contains one
/// entry per frame (`index`, `x`, `y`, `w`, `h`, `duration`) and optional tag
/// ranges (`name`, `from`, `to`, `direction`, `color`).
pub fn encode_sprite_sheet(
    width: u32,
    height: u32,
    frames: &[AnimationFrame],
    options: SpriteSheetOptions,
    tags: &[SpriteTag],
) -> Result<SpriteSheetOutput> {
    validate_frames(width, height, frames)?;
    let count = frames.len() as u32;
    let columns = options.columns.clamp(1, count);
    let rows = count.div_ceil(columns);
    let sheet_width = u64::from(options.margin)
        .checked_mul(2)
        .and_then(|v| v.checked_add(u64::from(columns) * u64::from(width)))
        .and_then(|v| {
            v.checked_add(u64::from(columns.saturating_sub(1)) * u64::from(options.spacing))
        })
        .ok_or_else(|| Error::InvalidArgument("sprite sheet width overflow".to_string()))?;
    let sheet_height = u64::from(options.margin)
        .checked_mul(2)
        .and_then(|v| v.checked_add(u64::from(rows) * u64::from(height)))
        .and_then(|v| v.checked_add(u64::from(rows.saturating_sub(1)) * u64::from(options.spacing)))
        .ok_or_else(|| Error::InvalidArgument("sprite sheet height overflow".to_string()))?;
    let sheet_width = checked_sheet_dim(sheet_width, "sprite sheet width")?;
    let sheet_height = checked_sheet_dim(sheet_height, "sprite sheet height")?;
    let stride = sheet_width as usize * 4;
    let mut sheet = vec![0u8; stride * sheet_height as usize];
    let frame_width = width as usize;

    let mut frame_meta = Vec::with_capacity(frames.len());
    for (index, frame) in frames.iter().enumerate() {
        let index = index as u32;
        let col = index % columns;
        let row = index / columns;
        let x = options.margin + col * (width + options.spacing);
        let y = options.margin + row * (height + options.spacing);
        for line in 0..height as usize {
            let src = line * frame_width * 4;
            let dst = (y as usize + line) * stride + x as usize * 4;
            sheet[dst..dst + frame_width * 4]
                .copy_from_slice(&frame.rgba[src..src + frame_width * 4]);
        }
        frame_meta.push(json!({
            "index": index,
            "x": x,
            "y": y,
            "w": width,
            "h": height,
            "duration": frame.delay_ms,
        }));
    }

    let tag_meta: Vec<Value> = tags
        .iter()
        .filter(|tag| tag.from < count && tag.to < count)
        .map(|tag| {
            json!({
                "name": tag.name,
                "from": tag.from,
                "to": tag.to,
                "direction": tag.direction,
                "color": color_hex(tag.color),
            })
        })
        .collect();
    let png = encode_png(sheet_width, sheet_height, &sheet)?;
    let manifest = json!({
        "format": "dotweave-spritesheet",
        "size": { "w": sheet_width, "h": sheet_height },
        "frameSize": { "w": width, "h": height },
        "columns": columns,
        "spacing": options.spacing,
        "margin": options.margin,
        "frames": frame_meta,
        "tags": tag_meta,
    });
    Ok(SpriteSheetOutput {
        png: png.bytes,
        json: manifest.to_string(),
    })
}

/// Return true when `scale` is one of the supported animation multipliers.
pub fn supports_scale(scale: u32) -> bool {
    SCALES.contains(&scale)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use std::io::Cursor;

    use super::*;

    fn frame(color: Color, delay_ms: u32) -> AnimationFrame {
        AnimationFrame {
            rgba: vec![
                color.r, color.g, color.b, color.a, color.r, color.g, color.b, color.a,
            ],
            delay_ms,
        }
    }

    #[test]
    fn gif_keeps_frame_order_delays_and_loop() {
        let frames = [
            frame(Color::rgba(255, 0, 0, 255), 100),
            frame(Color::rgba(0, 255, 0, 255), 250),
        ];
        let bytes = encode_gif(2, 1, &frames, true).unwrap();
        let mut decoder = gif::DecodeOptions::new();
        decoder.set_color_output(gif::ColorOutput::RGBA);
        let mut reader = decoder.read_info(Cursor::new(bytes)).unwrap();
        assert_eq!(reader.repeat(), gif::Repeat::Infinite);
        let first = reader.read_next_frame().unwrap().unwrap();
        assert_eq!(first.delay, 10);
        let first_pixel = [
            first.buffer[0],
            first.buffer[1],
            first.buffer[2],
            first.buffer[3],
        ];
        assert_eq!(first_pixel[0], 255);
        let second = reader.read_next_frame().unwrap().unwrap();
        assert_eq!(second.delay, 25);
        let second_pixel = [
            second.buffer[0],
            second.buffer[1],
            second.buffer[2],
            second.buffer[3],
        ];
        assert_eq!(second_pixel[1], 255);
        assert!(reader.read_next_frame().unwrap().is_none());
    }

    #[test]
    fn apng_contains_frame_controls_and_delays() {
        let frames = [
            frame(Color::rgba(255, 0, 0, 255), 100),
            frame(Color::rgba(0, 255, 0, 128), 250),
        ];
        let bytes = encode_apng(2, 1, &frames, false).unwrap();
        assert_eq!(&bytes[..8], b"\x89PNG\r\n\x1a\n");
        let mut offset = 8;
        let mut controls = Vec::new();
        let mut plays = None;
        while offset + 8 <= bytes.len() {
            let len = u32::from_be_bytes(bytes[offset..offset + 4].try_into().unwrap()) as usize;
            let kind = &bytes[offset + 4..offset + 8];
            let data = &bytes[offset + 8..offset + 8 + len];
            match kind {
                b"acTL" => {
                    plays = Some(u32::from_be_bytes(data[4..8].try_into().unwrap()));
                }
                b"fcTL" => {
                    controls.push((
                        u16::from_be_bytes(data[20..22].try_into().unwrap()),
                        u16::from_be_bytes(data[22..24].try_into().unwrap()),
                    ));
                }
                _ => {}
            }
            offset += 12 + len;
        }
        assert_eq!(plays, Some(1));
        assert_eq!(controls, vec![(100, 1000), (250, 1000)]);
    }

    #[test]
    fn sprite_sheet_layout_and_tags_round_trip() {
        let frames = [
            frame(Color::rgba(255, 0, 0, 255), 100),
            frame(Color::rgba(0, 255, 0, 255), 200),
            frame(Color::rgba(0, 0, 255, 255), 300),
        ];
        let tags = [SpriteTag {
            name: "walk".to_string(),
            from: 0,
            to: 1,
            direction: "forward".to_string(),
            color: Color::rgba(255, 200, 0, 255),
        }];
        let out = encode_sprite_sheet(
            2,
            1,
            &frames,
            SpriteSheetOptions {
                columns: 2,
                spacing: 1,
                margin: 1,
            },
            &tags,
        )
        .unwrap();
        let (w, h, rgba) = crate::decode_rgba8(&out.png).unwrap();
        assert_eq!((w, h), (7, 5));
        let at = |x: usize, y: usize| {
            let i = (y * w as usize + x) * 4;
            [rgba[i], rgba[i + 1], rgba[i + 2], rgba[i + 3]]
        };
        assert_eq!(at(0, 0), [0, 0, 0, 0]);
        assert_eq!(at(1, 1), [255, 0, 0, 255]);
        assert_eq!(at(2, 1), [255, 0, 0, 255]);
        assert_eq!(at(4, 1), [0, 255, 0, 255]);
        let json: Value = serde_json::from_str(&out.json).unwrap();
        assert_eq!(json["frames"][2]["duration"], 300);
        assert_eq!(json["tags"][0]["name"], "walk");
        assert_eq!(json["size"]["w"], 7);
    }
}
