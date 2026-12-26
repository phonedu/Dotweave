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

/// Sprite-sheet JSON dialect. `Generic` keeps the original Pixweft manifest;
/// the Aseprite variants follow the json-hash / json-array sprite-sheet format.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SpriteSheetFormat {
    Generic,
    AsepriteHash,
    AsepriteArray,
}

/// Sprite-sheet layout. `columns` is clamped to `1..=frames.len`.
/// `padding` adds transparent pixels around each frame; `extrude` repeats the
/// frame's edge pixels outward into that padding to avoid texture bleeding and
/// must not exceed `padding`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpriteSheetOptions {
    pub columns: u32,
    pub spacing: u32,
    pub margin: u32,
    pub padding: u32,
    pub extrude: u32,
    pub format: SpriteSheetFormat,
    pub name: String,
    pub image: String,
    pub template: String,
}

impl Default for SpriteSheetOptions {
    fn default() -> Self {
        Self {
            columns: 1,
            spacing: 0,
            margin: 0,
            padding: 0,
            extrude: 0,
            format: SpriteSheetFormat::Generic,
            name: "sprite".to_string(),
            image: String::new(),
            template: String::new(),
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

fn sheet_frame_name(template: &str, base: &str, index: u32) -> String {
    template
        .replace("{name}", base)
        .replace("{index1}", &(index + 1).to_string())
        .replace("{index}", &index.to_string())
}

fn aseprite_direction(direction: &str) -> &str {
    match direction {
        "ping_pong" | "pingpong" => "pingpong",
        "ping_pong_reverse" | "pingpong_reverse" => "pingpong_reverse",
        other => other,
    }
}

/// Build a sprite sheet PNG and its JSON manifest.
///
/// Frames are laid out left-to-right, top-to-bottom. `Generic` keeps the
/// original Pixweft manifest shape (`index`, `x`, `y`, `w`, `h`, `duration`,
/// `name`). `AsepriteHash` / `AsepriteArray` emit Aseprite-compatible JSON:
/// `frame`, `rotated`, `trimmed`, `spriteSourceSize`, `sourceSize`, `duration`
/// and `meta` with `image`, `size`, `scale`, `frameTags` and empty `layers` /
/// `slices`. `padding` wraps every frame in transparent pixels and `extrude`
/// repeats the frame's edge pixels outward into that padding.
pub fn encode_sprite_sheet(
    width: u32,
    height: u32,
    frames: &[AnimationFrame],
    options: SpriteSheetOptions,
    tags: &[SpriteTag],
) -> Result<SpriteSheetOutput> {
    validate_frames(width, height, frames)?;
    if options.extrude > options.padding {
        return Err(Error::InvalidArgument(
            "sprite sheet extrude must not exceed padding".to_string(),
        ));
    }
    let name = if options.name.trim().is_empty() {
        "sprite"
    } else {
        options.name.trim()
    };
    let image = if options.image.trim().is_empty() {
        format!("{name}.png")
    } else {
        options.image.trim().to_string()
    };
    let template = if options.template.trim().is_empty() {
        "{name}_{index}"
    } else {
        options.template.trim()
    };
    if frames.len() > 1 && !template.contains("{index}") && !template.contains("{index1}") {
        return Err(Error::InvalidArgument(
            "sprite sheet frame template must contain {index} or {index1}".to_string(),
        ));
    }

    let count = frames.len() as u32;
    let columns = options.columns.clamp(1, count);
    let rows = count.div_ceil(columns);
    let padding = u64::from(options.padding);
    let cell_width = u64::from(width) + padding * 2;
    let cell_height = u64::from(height) + padding * 2;
    let sheet_width = u64::from(options.margin)
        .checked_mul(2)
        .and_then(|v| v.checked_add(u64::from(columns) * cell_width))
        .and_then(|v| {
            v.checked_add(u64::from(columns.saturating_sub(1)) * u64::from(options.spacing))
        })
        .ok_or_else(|| Error::InvalidArgument("sprite sheet width overflow".to_string()))?;
    let sheet_height = u64::from(options.margin)
        .checked_mul(2)
        .and_then(|v| v.checked_add(u64::from(rows) * cell_height))
        .and_then(|v| v.checked_add(u64::from(rows.saturating_sub(1)) * u64::from(options.spacing)))
        .ok_or_else(|| Error::InvalidArgument("sprite sheet height overflow".to_string()))?;
    let sheet_width = checked_sheet_dim(sheet_width, "sprite sheet width")?;
    let sheet_height = checked_sheet_dim(sheet_height, "sprite sheet height")?;
    let stride = (sheet_width as usize)
        .checked_mul(4)
        .ok_or_else(|| Error::InvalidArgument("sprite sheet stride overflow".to_string()))?;
    let bytes = stride
        .checked_mul(sheet_height as usize)
        .ok_or_else(|| Error::InvalidArgument("sprite sheet is too large".to_string()))?;
    let frame_width = width as usize;
    let mut sheet = vec![0u8; bytes];

    let mut generic_frames = Vec::with_capacity(frames.len());
    let mut aseprite_entries = Vec::with_capacity(frames.len());
    let mut frame_names = Vec::with_capacity(frames.len());
    for (index, frame) in frames.iter().enumerate() {
        let index_u32 = index as u32;
        let col = index_u32 % columns;
        let row = index_u32 / columns;
        let x = options.margin + col * (cell_width as u32 + options.spacing) + options.padding;
        let y = options.margin + row * (cell_height as u32 + options.spacing) + options.padding;
        let extrude = options.extrude as i32;
        for dy in -extrude..(height as i32 + extrude) {
            let sy = dy.clamp(0, height as i32 - 1) as usize;
            for dx in -extrude..(width as i32 + extrude) {
                let sx = dx.clamp(0, width as i32 - 1) as usize;
                let dst_x = (x as i32 + dx) as usize;
                let dst_y = (y as i32 + dy) as usize;
                let src = (sy * frame_width + sx) * 4;
                let dst = dst_y * stride + dst_x * 4;
                sheet[dst..dst + 4].copy_from_slice(&frame.rgba[src..src + 4]);
            }
        }
        let frame_name = sheet_frame_name(template, name, index_u32);
        frame_names.push(frame_name.clone());
        generic_frames.push(json!({
            "index": index_u32,
            "name": frame_name,
            "x": x,
            "y": y,
            "w": width,
            "h": height,
            "duration": frame.delay_ms,
        }));
        aseprite_entries.push(json!({
            "frame": { "x": x, "y": y, "w": width, "h": height },
            "rotated": false,
            "trimmed": false,
            "spriteSourceSize": { "x": 0, "y": 0, "w": width, "h": height },
            "sourceSize": { "w": width, "h": height },
            "duration": frame.delay_ms,
        }));
    }

    let tag_meta: Vec<Value> = tags
        .iter()
        .filter(|tag| tag.from < count && tag.to < count)
        .map(|tag| {
            let direction = match options.format {
                SpriteSheetFormat::Generic => tag.direction.clone(),
                SpriteSheetFormat::AsepriteHash | SpriteSheetFormat::AsepriteArray => {
                    aseprite_direction(&tag.direction).to_string()
                }
            };
            json!({
                "name": tag.name,
                "from": tag.from,
                "to": tag.to,
                "direction": direction,
                "color": color_hex(tag.color),
            })
        })
        .collect();
    let png = encode_png(sheet_width, sheet_height, &sheet)?;
    let manifest = match options.format {
        SpriteSheetFormat::Generic => json!({
            "format": "pixweft-spritesheet",
            "size": { "w": sheet_width, "h": sheet_height },
            "frameSize": { "w": width, "h": height },
            "columns": columns,
            "spacing": options.spacing,
            "margin": options.margin,
            "padding": options.padding,
            "extrude": options.extrude,
            "frames": generic_frames,
            "tags": tag_meta,
        }),
        SpriteSheetFormat::AsepriteHash => {
            let mut map = serde_json::Map::new();
            for (frame_name, entry) in frame_names.iter().zip(aseprite_entries.iter()) {
                map.insert(frame_name.clone(), entry.clone());
            }
            json!({
                "frames": Value::Object(map),
                "meta": {
                    "app": "https://github.com/phonedu/Pixweft",
                    "version": env!("CARGO_PKG_VERSION"),
                    "image": image,
                    "format": "RGBA8888",
                    "size": { "w": sheet_width, "h": sheet_height },
                    "scale": "1",
                    "frameTags": tag_meta,
                    "layers": [],
                    "slices": [],
                }
            })
        }
        SpriteSheetFormat::AsepriteArray => {
            let entries: Vec<Value> = frame_names
                .iter()
                .zip(aseprite_entries.iter())
                .map(|(frame_name, entry)| {
                    let mut object = entry.as_object().cloned().unwrap_or_default();
                    object.insert("filename".to_string(), Value::String(frame_name.clone()));
                    Value::Object(object)
                })
                .collect();
            json!({
                "frames": entries,
                "meta": {
                    "app": "https://github.com/phonedu/Pixweft",
                    "version": env!("CARGO_PKG_VERSION"),
                    "image": image,
                    "format": "RGBA8888",
                    "size": { "w": sheet_width, "h": sheet_height },
                    "scale": "1",
                    "frameTags": tag_meta,
                    "layers": [],
                    "slices": [],
                }
            })
        }
    };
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
                ..SpriteSheetOptions::default()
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
        assert_eq!(json["frames"][0]["name"], "sprite_0");
        assert_eq!(json["padding"], 0);
        assert_eq!(json["extrude"], 0);
        assert_eq!(json["tags"][0]["name"], "walk");
        assert_eq!(json["size"]["w"], 7);
    }

    #[test]
    fn sprite_sheet_padding_and_extrude_geometry() {
        let frames = [AnimationFrame {
            rgba: vec![
                255, 0, 0, 255, 0, 0, 255, 255, 0, 255, 0, 255, 255, 255, 0, 255,
            ],
            delay_ms: 80,
        }];
        let out = encode_sprite_sheet(
            2,
            2,
            &frames,
            SpriteSheetOptions {
                columns: 1,
                spacing: 0,
                margin: 0,
                padding: 2,
                extrude: 1,
                ..SpriteSheetOptions::default()
            },
            &[],
        )
        .unwrap();
        let (w, h, rgba) = crate::decode_rgba8(&out.png).unwrap();
        assert_eq!((w, h), (6, 6));
        let at = |x: usize, y: usize| {
            let i = (y * w as usize + x) * 4;
            [rgba[i], rgba[i + 1], rgba[i + 2], rgba[i + 3]]
        };
        // The outer padding ring stays transparent; only the 1px inner ring extrudes.
        assert_eq!(at(0, 0), [0, 0, 0, 0]);
        assert_eq!(at(1, 1), [255, 0, 0, 255]);
        assert_eq!(at(3, 1), [0, 0, 255, 255]);
        assert_eq!(at(3, 4), [255, 255, 0, 255]);
        assert_eq!(at(4, 2), [0, 0, 255, 255]);
        assert_eq!(at(5, 2), [0, 0, 0, 0]);
        let json: Value = serde_json::from_str(&out.json).unwrap();
        assert_eq!(json["size"]["w"], 6);
        assert_eq!(json["size"]["h"], 6);
        assert_eq!(json["padding"], 2);
        assert_eq!(json["extrude"], 1);
        assert_eq!(json["frames"][0]["x"], 2);
        assert_eq!(json["frames"][0]["y"], 2);
        assert_eq!(json["frames"][0]["w"], 2);
        assert_eq!(json["frames"][0]["h"], 2);
    }

    #[test]
    fn sprite_sheet_rejects_invalid_extrude_template_and_size() {
        let frames = [
            frame(Color::rgba(255, 0, 0, 255), 100),
            frame(Color::rgba(0, 255, 0, 255), 100),
        ];
        let extrude_error = encode_sprite_sheet(
            2,
            1,
            &frames,
            SpriteSheetOptions {
                padding: 1,
                extrude: 2,
                ..SpriteSheetOptions::default()
            },
            &[],
        )
        .unwrap_err();
        assert!(matches!(extrude_error, Error::InvalidArgument(_)));
        let template_error = encode_sprite_sheet(
            2,
            1,
            &frames,
            SpriteSheetOptions {
                template: "{name}".to_string(),
                ..SpriteSheetOptions::default()
            },
            &[],
        )
        .unwrap_err();
        assert!(matches!(template_error, Error::InvalidArgument(_)));
        let single = encode_sprite_sheet(
            2,
            1,
            &frames[..1],
            SpriteSheetOptions {
                template: "{name}".to_string(),
                ..SpriteSheetOptions::default()
            },
            &[],
        )
        .unwrap();
        let json: Value = serde_json::from_str(&single.json).unwrap();
        assert_eq!(json["frames"][0]["name"], "sprite");
        let size_error = encode_sprite_sheet(
            2,
            1,
            &frames[..1],
            SpriteSheetOptions {
                margin: u32::MAX,
                ..SpriteSheetOptions::default()
            },
            &[],
        )
        .unwrap_err();
        assert!(matches!(size_error, Error::InvalidArgument(_)));
    }

    #[test]
    fn sprite_sheet_aseprite_hash_and_array_presets() {
        let frames = [
            frame(Color::rgba(255, 0, 0, 255), 100),
            frame(Color::rgba(0, 255, 0, 255), 200),
        ];
        let tags = [SpriteTag {
            name: "walk".to_string(),
            from: 0,
            to: 1,
            direction: "ping_pong".to_string(),
            color: Color::rgba(255, 200, 0, 255),
        }];
        let hash = encode_sprite_sheet(
            2,
            1,
            &frames,
            SpriteSheetOptions {
                columns: 2,
                padding: 1,
                name: "hero".to_string(),
                image: "hero.png".to_string(),
                template: "{name}_{index1}".to_string(),
                format: SpriteSheetFormat::AsepriteHash,
                ..SpriteSheetOptions::default()
            },
            &tags,
        )
        .unwrap();
        let hash_json: Value = serde_json::from_str(&hash.json).unwrap();
        assert!(hash_json["frames"].is_object());
        let first = &hash_json["frames"]["hero_1"];
        assert_eq!(first["frame"], json!({"x": 1, "y": 1, "w": 2, "h": 1}));
        assert_eq!(first["rotated"], false);
        assert_eq!(first["trimmed"], false);
        assert_eq!(
            first["spriteSourceSize"],
            json!({"x": 0, "y": 0, "w": 2, "h": 1})
        );
        assert_eq!(first["sourceSize"], json!({"w": 2, "h": 1}));
        assert_eq!(first["duration"], 100);
        assert_eq!(hash_json["frames"]["hero_2"]["duration"], 200);
        assert_eq!(hash_json["meta"]["image"], "hero.png");
        assert_eq!(hash_json["meta"]["size"], json!({"w": 8, "h": 3}));
        assert_eq!(hash_json["meta"]["format"], "RGBA8888");
        assert_eq!(hash_json["meta"]["scale"], "1");
        assert_eq!(hash_json["meta"]["frameTags"][0]["direction"], "pingpong");
        assert_eq!(hash_json["meta"]["frameTags"][0]["color"], "#ffc800ff");
        assert_eq!(hash_json["meta"]["layers"], json!([]));
        assert_eq!(hash_json["meta"]["slices"], json!([]));

        let array = encode_sprite_sheet(
            2,
            1,
            &frames,
            SpriteSheetOptions {
                columns: 2,
                padding: 1,
                name: "hero".to_string(),
                image: "hero.png".to_string(),
                template: "{name}_{index1}".to_string(),
                format: SpriteSheetFormat::AsepriteArray,
                ..SpriteSheetOptions::default()
            },
            &tags,
        )
        .unwrap();
        let array_json: Value = serde_json::from_str(&array.json).unwrap();
        assert!(array_json["frames"].is_array());
        assert_eq!(array_json["frames"][0]["filename"], "hero_1");
        assert_eq!(array_json["frames"][1]["filename"], "hero_2");
        assert_eq!(
            array_json["frames"][0]["frame"],
            json!({"x": 1, "y": 1, "w": 2, "h": 1})
        );
        assert_eq!(array_json["meta"]["frameTags"][0]["direction"], "pingpong");
        assert_eq!(array_json["meta"]["image"], "hero.png");

        let generic = encode_sprite_sheet(
            2,
            1,
            &frames,
            SpriteSheetOptions {
                columns: 2,
                padding: 1,
                name: "hero".to_string(),
                template: "{name}_{index1}".to_string(),
                ..SpriteSheetOptions::default()
            },
            &tags,
        )
        .unwrap();
        let generic_json: Value = serde_json::from_str(&generic.json).unwrap();
        assert_eq!(generic_json["format"], "pixweft-spritesheet");
        assert_eq!(generic_json["tags"][0]["direction"], "ping_pong");
        assert_eq!(generic_json["frames"][0]["name"], "hero_1");
    }
}
