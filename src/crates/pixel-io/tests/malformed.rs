//! Table-driven malformed-input samples.
//!
//! Every sample must produce a typed `PxprojError` (`IO` or
//! `InvalidArgument`) quickly and without panicking. This is the single list
//! that answers "does every bad `.pxproj` fail the same way?"; the scattered
//! per-case tests in `project.rs` stay as the detailed assertions.

use std::io::{Cursor, Write};
use std::time::{Duration, Instant};

use pixel_io::{encode_rgba8, from_bytes, PxprojError};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

const PALETTE: &str = r##"{"colors":["#00000000","#ff0000ff"]}"##;
const CANVAS: &str = r#"{"width":4,"height":4}"#;
const LAYER: &str = r#"{"id":"L1","name":"BG","visible":true,"locked":false,"opacity":255}"#;
const FRAME: &str = r#"{"id":"F0","durationMs":100}"#;
const CEL: &str = r#"{"id":"C0","layer":"L1","frame":"F0","offset":[0,0],"image":"cels/L1_0.png"}"#;

fn build_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    for (name, data) in entries {
        writer.start_file(*name, options).unwrap();
        writer.write_all(data).unwrap();
    }
    writer.finish().unwrap().into_inner()
}

fn manifest(schema: u32, color_mode: &str, cels: &str, background: Option<&str>) -> String {
    let background = background
        .map(|hex| format!(r#""backgroundColor":"{hex}","#))
        .unwrap_or_default();
    format!(
        r#"{{"schemaVersion":{schema},"name":"hero","canvas":{CANVAS},{background}"colorMode":"{color_mode}","layers":[{LAYER}],"frames":[{FRAME}],"cels":[{cels}],"palette":"palette.json"}}"#
    )
}

fn valid_manifest() -> String {
    manifest(pixel_io::manifest::SCHEMA_VERSION, "rgba8", CEL, None)
}

fn cel_png() -> Vec<u8> {
    encode_rgba8(4, 4, &[0u8; 64]).unwrap()
}

fn project(m: &str, palette: Option<&str>, cel: Option<(&str, &[u8])>) -> Vec<u8> {
    let mut entries: Vec<(&str, &[u8])> = vec![("manifest.json", m.as_bytes())];
    if let Some(palette) = palette {
        entries.push(("palette.json", palette.as_bytes()));
    }
    if let Some((name, data)) = cel {
        entries.push((name, data));
    }
    build_zip(&entries)
}

fn valid_project() -> Vec<u8> {
    project(
        &valid_manifest(),
        Some(PALETTE),
        Some(("cels/L1_0.png", &cel_png())),
    )
}

fn crc32(bytes: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for &byte in bytes {
        crc ^= u32::from(byte);
        for _ in 0..8 {
            crc = if crc & 1 != 0 {
                (crc >> 1) ^ 0xEDB8_8320
            } else {
                crc >> 1
            };
        }
    }
    !crc
}

fn png_chunk(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    out.extend_from_slice(kind);
    out.extend_from_slice(payload);
    let mut crc_input = Vec::with_capacity(4 + payload.len());
    crc_input.extend_from_slice(kind);
    crc_input.extend_from_slice(payload);
    out.extend_from_slice(&crc32(&crc_input).to_be_bytes());
    out
}

/// A PNG whose IHDR declares `width` x `height` and carries no pixel data.
fn png_with_declared_size(width: u32, height: u32) -> Vec<u8> {
    let mut out = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
    let mut ihdr = Vec::new();
    ihdr.extend_from_slice(&width.to_be_bytes());
    ihdr.extend_from_slice(&height.to_be_bytes());
    ihdr.extend_from_slice(&[8, 6, 0, 0, 0]);
    out.extend_from_slice(&png_chunk(b"IHDR", &ihdr));
    out.extend_from_slice(&png_chunk(b"IDAT", &[]));
    out.extend_from_slice(&png_chunk(b"IEND", &[]));
    out
}

fn rgb_png() -> Vec<u8> {
    let mut out = Vec::new();
    let mut encoder = png::Encoder::new(&mut out, 4, 4);
    encoder.set_color(png::ColorType::Rgb);
    encoder.set_depth(png::BitDepth::Eight);
    let mut writer = encoder.write_header().unwrap();
    writer.write_image_data(&[0u8; 48]).unwrap();
    writer.finish().unwrap();
    out
}

fn samples() -> Vec<(&'static str, Vec<u8>)> {
    let valid = valid_project();
    let truncated = |len: usize| valid[..len].to_vec();
    let huge_png = png_with_declared_size(100_000, 100_000);
    let rgb = rgb_png();

    vec![
        ("empty file", Vec::new()),
        ("not a zip", vec![0, 1, 2, 3, 4, 5]),
        ("truncated at 8", truncated(8)),
        ("truncated half", truncated(valid.len() / 2)),
        ("truncated last byte", truncated(valid.len() - 1)),
        (
            "missing manifest",
            build_zip(&[("palette.json", PALETTE.as_bytes())]),
        ),
        (
            "missing palette",
            project(&valid_manifest(), None, Some(("cels/L1_0.png", &cel_png()))),
        ),
        (
            "bad manifest json",
            project("{not json", Some(PALETTE), None),
        ),
        (
            "duplicate manifest key",
            project(
                &valid_manifest().replace(r#""name":"hero""#, r#""name":"hero","name":"x""#),
                Some(PALETTE),
                None,
            ),
        ),
        (
            "future schema",
            project(
                &manifest(pixel_io::manifest::SCHEMA_VERSION + 1, "rgba8", CEL, None),
                Some(PALETTE),
                None,
            ),
        ),
        (
            "old schema v1",
            project(&manifest(1, "rgba8", CEL, None), Some(PALETTE), None),
        ),
        (
            "old schema v9",
            project(&manifest(9, "rgba8", CEL, None), Some(PALETTE), None),
        ),
        (
            "missing schemaVersion",
            project(
                &valid_manifest().replace(r#""schemaVersion":10,"#, ""),
                Some(PALETTE),
                None,
            ),
        ),
        (
            "duplicate schemaVersion",
            project(
                &valid_manifest().replace(
                    r#""schemaVersion":10,"#,
                    r#""schemaVersion":10,"schemaVersion":1,"#,
                ),
                Some(PALETTE),
                None,
            ),
        ),
        (
            "unsupported color mode",
            project(
                &manifest(pixel_io::manifest::SCHEMA_VERSION, "indexed", CEL, None),
                Some(PALETTE),
                None,
            ),
        ),
        (
            "bad background hex",
            project(
                &manifest(
                    pixel_io::manifest::SCHEMA_VERSION,
                    "rgba8",
                    CEL,
                    Some("#zzzzzzzz"),
                ),
                Some(PALETTE),
                None,
            ),
        ),
        (
            "duplicate layer id",
            project(
                &manifest(pixel_io::manifest::SCHEMA_VERSION, "rgba8", CEL, None)
                    .replace(&format!("[{LAYER}]"), &format!("[{LAYER},{LAYER}]")),
                Some(PALETTE),
                None,
            ),
        ),
        (
            "cel references unknown layer",
            project(
                &manifest(
                    pixel_io::manifest::SCHEMA_VERSION,
                    "rgba8",
                    r#"{"id":"C0","layer":"L9","frame":"F0","offset":[0,0],"image":"cels/L9_0.png"}"#,
                    None,
                ),
                Some(PALETTE),
                None,
            ),
        ),
        (
            "missing cel entry",
            project(&valid_manifest(), Some(PALETTE), None),
        ),
        (
            "corrupt cel png",
            project(
                &valid_manifest(),
                Some(PALETTE),
                Some(("cels/L1_0.png", b"not a png")),
            ),
        ),
        (
            "non-rgba cel png",
            project(
                &valid_manifest(),
                Some(PALETTE),
                Some(("cels/L1_0.png", &rgb)),
            ),
        ),
        (
            "oversized png ihdr",
            project(
                &valid_manifest(),
                Some(PALETTE),
                Some(("cels/L1_0.png", &huge_png)),
            ),
        ),
        (
            "layer id with slash",
            project(
                &valid_manifest().replace(r#""id":"L1""#, r#""id":"L/1""#),
                Some(PALETTE),
                None,
            ),
        ),
        (
            "layer id with parent dir",
            project(
                &valid_manifest().replace(r#""id":"L1""#, r#""id":"..""#),
                Some(PALETTE),
                None,
            ),
        ),
        (
            "layer id with colon",
            project(
                &valid_manifest().replace(r#""id":"L1""#, r#""id":"C:1""#),
                Some(PALETTE),
                None,
            ),
        ),
        (
            "invalid palette color",
            project(&valid_manifest(), Some(r#"{"colors":["red"]}"#), None),
        ),
        (
            "palette over the 32-color cap",
            project(
                &valid_manifest(),
                Some(&format!(
                    r#"{{"colors":[{}]}}"#,
                    std::iter::repeat_n(r##""#00000000""##, 33)
                        .collect::<Vec<_>>()
                        .join(",")
                )),
                None,
            ),
        ),
        (
            "truncated cel png",
            project(
                &valid_manifest(),
                Some(PALETTE),
                Some(("cels/L1_0.png", &cel_png()[..20])),
            ),
        ),
        (
            "duplicate cel id",
            project(
                &{
                    let l2 = LAYER.replace(r#""id":"L1""#, r#""id":"L2""#);
                    let c2 = CEL.replace(r#""layer":"L1""#, r#""layer":"L2""#);
                    let m = manifest(
                        pixel_io::manifest::SCHEMA_VERSION,
                        "rgba8",
                        &format!("{CEL},{c2}"),
                        None,
                    )
                    .replace(&format!("[{LAYER}]"), &format!("[{LAYER},{l2}]"));
                    m
                },
                Some(PALETTE),
                None,
            ),
        ),
        (
            "duplicate palette key",
            project(
                &valid_manifest(),
                Some(r#"{"colors":[],"colors":[]}"#),
                None,
            ),
        ),
        (
            "path traversal entry",
            project(
                &valid_manifest(),
                Some(PALETTE),
                Some(("../evil.png", &cel_png())),
            ),
        ),
    ]
}

#[test]
fn every_malformed_sample_returns_a_typed_error_quickly() {
    for (name, data) in samples() {
        let started = Instant::now();
        let result = from_bytes(&data);
        let elapsed = started.elapsed();

        match result {
            Ok(_) => panic!("{name}: malformed input must not open"),
            Err(PxprojError::IO(_)) | Err(PxprojError::InvalidArgument(_)) => {}
        }
        assert!(elapsed < Duration::from_secs(5), "{name}: took {elapsed:?}");
    }
}
