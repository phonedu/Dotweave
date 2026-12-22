//! T-204 acceptance matrix for `.aseprite` read-only import.
//!
//! The public corpus (28 self-generated samples + 11 permissively licensed
//! real samples) is checked sample-by-sample against its manifests:
//! structure, loss report, pixel probes, repeated-import determinism and the
//! `.pxproj` v10 save/reopen round trip. An optional env var
//! `DOTWEAVE_ASEPRITE_PRIVATE_DIR` points at local private real samples
//! (official/external reference pool) for supplementary acceptance; those
//! files are never copied into the public repository.

use std::fs;
use std::path::PathBuf;

use pixel_core::color::{Color, ColorMode};
use pixel_core::document::Document;
use pixel_io::{from_bytes, import_aseprite, to_bytes, AsepriteImport, ImportLossReport};
use serde_json::Value;
use sha2::{Digest, Sha256};

const SELF_GENERATED: &str = "src/crates/pixel-io/tests/fixtures/aseprite";
const PUBLIC_REAL: &str = "src/crates/pixel-io/tests/fixtures/aseprite/real";

#[derive(Clone, Copy)]
struct PixelProbe {
    sample: &'static str,
    layer: &'static str,
    frame: usize,
    x: u32,
    y: u32,
    rgba: [u8; 4],
}

/// Expected pixels derived from the fixture generator's source data
/// (scripts/make-aseprite-fixtures.mjs), not from the importer itself.
const PIXEL_PROBES: &[PixelProbe] = &[
    PixelProbe {
        sample: "rgba_single_layer.aseprite",
        layer: "Background",
        frame: 0,
        x: 0,
        y: 0,
        rgba: [255, 0, 0, 255],
    },
    PixelProbe {
        sample: "rgba_single_layer.aseprite",
        layer: "Background",
        frame: 0,
        x: 8,
        y: 0,
        rgba: [0, 0, 255, 128],
    },
    PixelProbe {
        sample: "rgba_compressed.aseprite",
        layer: "Sprite",
        frame: 0,
        x: 0,
        y: 0,
        rgba: [20, 200, 120, 255],
    },
    PixelProbe {
        sample: "rgba_compressed.aseprite",
        layer: "Sprite",
        frame: 0,
        x: 1,
        y: 0,
        rgba: [0, 0, 0, 0],
    },
    PixelProbe {
        sample: "rgba_multiframe.aseprite",
        layer: "Animation",
        frame: 0,
        x: 0,
        y: 0,
        rgba: [0, 0, 100, 255],
    },
    PixelProbe {
        sample: "rgba_multiframe.aseprite",
        layer: "Animation",
        frame: 0,
        x: 4,
        y: 2,
        rgba: [120, 60, 100, 255],
    },
    PixelProbe {
        sample: "rgba_multiframe.aseprite",
        layer: "Animation",
        frame: 1,
        x: 4,
        y: 2,
        rgba: [200, 60, 100, 255],
    },
    PixelProbe {
        sample: "rgba_multiframe.aseprite",
        layer: "Animation",
        frame: 2,
        x: 0,
        y: 0,
        rgba: [160, 0, 100, 255],
    },
    PixelProbe {
        sample: "rgba_duration_clamp.aseprite",
        layer: "Layer",
        frame: 0,
        x: 0,
        y: 0,
        rgba: [0, 50, 50, 255],
    },
    PixelProbe {
        sample: "rgba_duration_clamp.aseprite",
        layer: "Layer",
        frame: 1,
        x: 0,
        y: 0,
        rgba: [100, 50, 50, 255],
    },
    PixelProbe {
        sample: "rgba_new_chunk_count.aseprite",
        layer: "L",
        frame: 0,
        x: 0,
        y: 0,
        rgba: [10, 20, 30, 255],
    },
    PixelProbe {
        sample: "rgba_new_chunk_count.aseprite",
        layer: "L",
        frame: 0,
        x: 7,
        y: 7,
        rgba: [10, 20, 30, 255],
    },
    PixelProbe {
        sample: "rgba_groups.aseprite",
        layer: "Child 1",
        frame: 0,
        x: 0,
        y: 0,
        rgba: [0, 0, 80, 255],
    },
    PixelProbe {
        sample: "rgba_groups.aseprite",
        layer: "Child 1",
        frame: 0,
        x: 7,
        y: 7,
        rgba: [140, 140, 80, 255],
    },
    PixelProbe {
        sample: "rgba_groups.aseprite",
        layer: "Nested Child",
        frame: 0,
        x: 0,
        y: 0,
        rgba: [200, 50, 20, 255],
    },
    PixelProbe {
        sample: "rgba_nested_groups.aseprite",
        layer: "Leaf",
        frame: 0,
        x: 0,
        y: 0,
        rgba: [1, 2, 3, 255],
    },
    PixelProbe {
        sample: "rgba_blend_modes.aseprite",
        layer: "Normal",
        frame: 0,
        x: 0,
        y: 0,
        rgba: [255, 255, 255, 255],
    },
    PixelProbe {
        sample: "rgba_layer_flags.aseprite",
        layer: "Hidden",
        frame: 0,
        x: 0,
        y: 0,
        rgba: [50, 60, 70, 255],
    },
    PixelProbe {
        sample: "rgba_linked_cels.aseprite",
        layer: "Shared",
        frame: 0,
        x: 1,
        y: 2,
        rgba: [25, 50, 200, 255],
    },
    PixelProbe {
        sample: "rgba_linked_cels.aseprite",
        layer: "Shared",
        frame: 1,
        x: 1,
        y: 2,
        rgba: [25, 50, 200, 255],
    },
    PixelProbe {
        sample: "rgba_cel_offset.aseprite",
        layer: "Offset",
        frame: 0,
        x: 1,
        y: 0,
        rgba: [20, 0, 120, 255],
    },
    PixelProbe {
        sample: "rgba_cel_offset.aseprite",
        layer: "Offset",
        frame: 0,
        x: 0,
        y: 5,
        rgba: [0, 100, 120, 255],
    },
    PixelProbe {
        sample: "rgba_cel_opacity_zindex.aseprite",
        layer: "Semi",
        frame: 0,
        x: 0,
        y: 0,
        rgba: [100, 150, 200, 128],
    },
    PixelProbe {
        sample: "rgba_tags.aseprite",
        layer: "Walk",
        frame: 0,
        x: 1,
        y: 0,
        rgba: [20, 0, 100, 255],
    },
    PixelProbe {
        sample: "rgba_tags.aseprite",
        layer: "Walk",
        frame: 1,
        x: 1,
        y: 0,
        rgba: [20, 40, 100, 255],
    },
    PixelProbe {
        sample: "rgba_tags.aseprite",
        layer: "Walk",
        frame: 3,
        x: 1,
        y: 0,
        rgba: [20, 120, 100, 255],
    },
    PixelProbe {
        sample: "grayscale_basic.aseprite",
        layer: "Gray",
        frame: 0,
        x: 1,
        y: 0,
        rgba: [30, 30, 30, 255],
    },
    PixelProbe {
        sample: "grayscale_basic.aseprite",
        layer: "Gray",
        frame: 0,
        x: 0,
        y: 4,
        rgba: [0, 0, 0, 128],
    },
    PixelProbe {
        sample: "grayscale_compressed.aseprite",
        layer: "GrayAnim",
        frame: 0,
        x: 0,
        y: 0,
        rgba: [50, 50, 50, 255],
    },
    PixelProbe {
        sample: "grayscale_compressed.aseprite",
        layer: "GrayAnim",
        frame: 1,
        x: 0,
        y: 0,
        rgba: [200, 200, 200, 255],
    },
    PixelProbe {
        sample: "indexed_new_palette.aseprite",
        layer: "Indexed",
        frame: 0,
        x: 0,
        y: 0,
        rgba: [11, 29, 53, 0],
    },
    PixelProbe {
        sample: "indexed_new_palette.aseprite",
        layer: "Indexed",
        frame: 0,
        x: 1,
        y: 0,
        rgba: [48, 102, 72, 255],
    },
    PixelProbe {
        sample: "indexed_large_palette.aseprite",
        layer: "BigPalette",
        frame: 0,
        x: 0,
        y: 0,
        rgba: [11, 29, 53, 0],
    },
    PixelProbe {
        sample: "indexed_large_palette.aseprite",
        layer: "BigPalette",
        frame: 0,
        x: 1,
        y: 0,
        rgba: [48, 102, 72, 255],
    },
    PixelProbe {
        sample: "indexed_old_palette.aseprite",
        layer: "OldPalette",
        frame: 0,
        x: 0,
        y: 0,
        rgba: [11, 29, 53, 0],
    },
    PixelProbe {
        sample: "indexed_old_palette.aseprite",
        layer: "OldPalette",
        frame: 0,
        x: 1,
        y: 0,
        rgba: [48, 102, 72, 255],
    },
    PixelProbe {
        sample: "indexed_old_palette_6bit.aseprite",
        layer: "Old6",
        frame: 0,
        x: 0,
        y: 0,
        rgba: [12, 28, 52, 0],
    },
    PixelProbe {
        sample: "indexed_old_palette_6bit.aseprite",
        layer: "Old6",
        frame: 0,
        x: 1,
        y: 0,
        rgba: [48, 101, 73, 255],
    },
    PixelProbe {
        sample: "single_pixel.aseprite",
        layer: "Dot",
        frame: 0,
        x: 0,
        y: 0,
        rgba: [255, 255, 0, 255],
    },
    PixelProbe {
        sample: "max_canvas_compressed.aseprite",
        layer: "Big",
        frame: 0,
        x: 0,
        y: 0,
        rgba: [40, 90, 160, 255],
    },
    PixelProbe {
        sample: "max_canvas_compressed.aseprite",
        layer: "Big",
        frame: 0,
        x: 16,
        y: 0,
        rgba: [20, 30, 50, 255],
    },
    PixelProbe {
        sample: "unicode_names.aseprite",
        layer: "背景层 🌙",
        frame: 0,
        x: 1,
        y: 0,
        rgba: [10, 0, 0, 255],
    },
    PixelProbe {
        sample: "unicode_names.aseprite",
        layer: "背景层 🌙",
        frame: 1,
        x: 1,
        y: 0,
        rgba: [10, 0, 100, 255],
    },
    PixelProbe {
        sample: "uuid_layers.aseprite",
        layer: "WithUuid",
        frame: 0,
        x: 0,
        y: 0,
        rgba: [90, 90, 90, 255],
    },
    PixelProbe {
        sample: "extra_chunks.aseprite",
        layer: "Extras",
        frame: 0,
        x: 0,
        y: 0,
        rgba: [10, 10, 10, 255],
    },
    PixelProbe {
        sample: "color_profile_icc.aseprite",
        layer: "Icc",
        frame: 0,
        x: 0,
        y: 0,
        rgba: [200, 100, 50, 255],
    },
    PixelProbe {
        sample: "tilemap_unsupported.aseprite",
        layer: "Normal",
        frame: 0,
        x: 1,
        y: 1,
        rgba: [10, 10, 100, 255],
    },
    PixelProbe {
        sample: "layer_opacity_flags_off.aseprite",
        layer: "NoOpacityFlag",
        frame: 0,
        x: 0,
        y: 0,
        rgba: [120, 130, 140, 255],
    },
];

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..")
}

fn read_json(path: &PathBuf) -> Value {
    let text = fs::read_to_string(path).unwrap();
    serde_json::from_str(&text).unwrap()
}

fn number(value: &Value, key: &str) -> u64 {
    value.get(key).and_then(Value::as_u64).unwrap()
}

fn sorted_codes(report: &ImportLossReport) -> Vec<String> {
    let mut codes: Vec<String> = report.codes().into_iter().map(str::to_string).collect();
    codes.sort();
    codes
}

fn expected_codes(value: &Value) -> Vec<String> {
    let mut codes: Vec<String> = value["lossCodes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|code| code.as_str().unwrap().to_string())
        .collect();
    codes.sort();
    codes
}

fn assert_loss_shape(report: &ImportLossReport) {
    assert_eq!(report.source_format, "aseprite");
    for pair in report.items.windows(2) {
        assert!(
            pair[0].code < pair[1].code,
            "loss items not sorted/aggregated"
        );
    }
    for item in &report.items {
        assert!(!item.message.is_empty(), "{}: empty message", item.code);
    }
}

fn assert_document_structure(import: &AsepriteImport, expected: &Value, file_name: &str) {
    let doc = &import.document;
    assert_eq!(
        doc.canvas().width as u64,
        number(expected, "width"),
        "{file_name}: width"
    );
    assert_eq!(
        doc.canvas().height as u64,
        number(expected, "height"),
        "{file_name}: height"
    );
    assert_eq!(
        doc.color_mode(),
        ColorMode::Rgba8,
        "{file_name}: color mode"
    );
    assert_eq!(
        doc.background_color(),
        Color::rgba(0, 0, 0, 0),
        "{file_name}: background"
    );
    assert_eq!(
        doc.frames().len() as u64,
        number(expected, "frames"),
        "{file_name}: frames"
    );
    let dropped_layers = expected
        .get("droppedLayers")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let dropped_cels = expected
        .get("droppedCels")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    assert_eq!(
        doc.layers().len() as u64,
        number(expected, "layers") - dropped_layers,
        "{file_name}: layers"
    );
    assert_eq!(
        doc.layers().iter().filter(|layer| layer.is_group()).count() as u64,
        number(expected, "groups"),
        "{file_name}: groups"
    );
    assert_eq!(
        doc.cels().len() as u64,
        number(expected, "cels") - dropped_cels,
        "{file_name}: cels"
    );
    assert_eq!(
        doc.tags().len() as u64,
        number(expected, "tags"),
        "{file_name}: tags"
    );
    if expected["paletteColors"].is_null() {
        assert!(doc.palette().is_empty(), "{file_name}: expected no palette");
    } else {
        assert_eq!(
            doc.palette().len() as u64,
            number(expected, "paletteColors"),
            "{file_name}: palette"
        );
    }
    let linked = number(expected, "linkedCels");
    let doc_linked = doc
        .cels()
        .iter()
        .filter(|cel| cel.link_group().is_some())
        .count();
    if linked == 0 {
        assert_eq!(doc_linked, 0, "{file_name}: unexpected linked cels");
    } else {
        assert!(doc_linked > 0, "{file_name}: expected linked cels");
    }
}

fn assert_pixel_probes(doc: &Document, file_name: &str, probes: &[PixelProbe]) {
    for probe in probes.iter().filter(|probe| probe.sample == file_name) {
        let layer = doc
            .layers()
            .iter()
            .find(|layer| layer.name() == probe.layer)
            .unwrap_or_else(|| panic!("{file_name}: missing layer {}", probe.layer));
        let frame = doc
            .frames()
            .get(probe.frame)
            .unwrap_or_else(|| panic!("{file_name}: missing frame {}", probe.frame));
        let image = doc.cel_image(layer.id(), frame.id()).unwrap_or_else(|| {
            panic!(
                "{file_name}: missing cel {} frame {}",
                probe.layer, probe.frame
            )
        });
        let expected = Color::rgba(probe.rgba[0], probe.rgba[1], probe.rgba[2], probe.rgba[3]);
        assert_eq!(
            image.get_pixel(probe.x, probe.y),
            Some(expected),
            "{file_name}: pixel ({}, {}) on {}/frame {}",
            probe.x,
            probe.y,
            probe.layer,
            probe.frame
        );
    }
}

fn assert_roundtrip(doc: &Document, file_name: &str) -> Document {
    let bytes = to_bytes(doc).unwrap_or_else(|error| panic!("{file_name}: save failed: {error}"));
    let reopened =
        from_bytes(&bytes).unwrap_or_else(|error| panic!("{file_name}: reopen failed: {error}"));
    assert_eq!(
        reopened.hash(),
        doc.hash(),
        "{file_name}: .pxproj roundtrip hash"
    );
    let bytes_again =
        to_bytes(&reopened).unwrap_or_else(|error| panic!("{file_name}: re-save failed: {error}"));
    assert_eq!(
        bytes, bytes_again,
        "{file_name}: .pxproj bytes not deterministic"
    );
    reopened
}

fn pixel_checksum(doc: &Document) -> u64 {
    let mut sum = 0xcbf29ce484222325u64;
    for cel in doc.cels() {
        let image = cel.image();
        for y in 0..image.height() {
            for x in 0..image.width() {
                let pixel = image.get_pixel(x, y).unwrap_or(Color::TRANSPARENT);
                let packed = u32::from_le_bytes([pixel.r, pixel.g, pixel.b, pixel.a]);
                sum ^= u64::from(packed);
                sum = sum.wrapping_mul(0x100000001b3);
            }
        }
    }
    sum
}

#[test]
fn self_generated_samples_pass_acceptance_matrix() {
    let dir = repo_root().join(SELF_GENERATED);
    let manifest = read_json(&dir.join("manifest.json"));
    let samples = manifest["samples"].as_array().unwrap();
    assert!(
        samples.len() >= 20,
        "need at least 20 self-generated samples"
    );
    let mut with_pixel_probes = 0usize;
    for sample in samples {
        let file_name = sample["file"].as_str().unwrap();
        let bytes = fs::read(dir.join(file_name)).unwrap();
        let expected = &sample["expected"];

        let import = import_aseprite(&bytes, "fixture")
            .unwrap_or_else(|error| panic!("{file_name}: unexpected error {error}"));
        assert_document_structure(&import, expected, file_name);
        assert_loss_shape(&import.report);
        assert_eq!(
            sorted_codes(&import.report),
            expected_codes(expected),
            "{file_name}: loss codes"
        );

        let probes: Vec<PixelProbe> = PIXEL_PROBES
            .iter()
            .copied()
            .filter(|probe| probe.sample == file_name)
            .collect();
        if number(expected, "cels")
            > expected
                .get("droppedCels")
                .and_then(Value::as_u64)
                .unwrap_or(0)
        {
            assert!(
                !probes.is_empty(),
                "{file_name}: sample with cels needs pixel probes"
            );
            with_pixel_probes += 1;
        }
        assert_pixel_probes(&import.document, file_name, &probes);

        let again = import_aseprite(&bytes, "fixture").unwrap();
        assert_eq!(
            import.document.hash(),
            again.document.hash(),
            "{file_name}: repeat hash"
        );
        assert_eq!(import.report, again.report, "{file_name}: repeat report");
        let bytes_once = to_bytes(&import.document).unwrap();
        let bytes_twice = to_bytes(&again.document).unwrap();
        assert_eq!(
            bytes_once, bytes_twice,
            "{file_name}: repeated import bytes"
        );
        let reopened = assert_roundtrip(&import.document, file_name);
        assert_eq!(
            reopened.hash(),
            import.document.hash(),
            "{file_name}: roundtrip hash"
        );
        assert_eq!(
            pixel_checksum(&reopened),
            pixel_checksum(&import.document),
            "{file_name}: roundtrip pixels"
        );
    }
    assert!(
        with_pixel_probes >= 20,
        "acceptance matrix needs >=20 pixel-probed samples, got {with_pixel_probes}"
    );
    eprintln!(
        "self-generated acceptance: samples={} pixel_probed={}",
        samples.len(),
        with_pixel_probes
    );
}

#[test]
fn public_real_samples_pass_acceptance_matrix() {
    let dir = repo_root().join(PUBLIC_REAL);
    let manifest = read_json(&dir.join("manifest.json"));
    let samples = manifest["samples"].as_array().unwrap();
    assert!(samples.len() >= 10, "public real corpus unexpectedly small");
    let mut imported = 0usize;
    let mut rejected = 0usize;
    for sample in samples {
        let file_name = sample["file"].as_str().unwrap();
        let bytes = fs::read(dir.join(file_name)).unwrap();
        let observed = &sample["observed"];
        assert_eq!(
            bytes.len() as u64,
            number(observed, "bytes"),
            "{file_name}: size"
        );
        let digest = Sha256::digest(&bytes);
        let sha: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
        assert_eq!(
            sha,
            observed["sha256"].as_str().unwrap(),
            "{file_name}: sha256"
        );

        if file_name == "basic_sprite.aseprite" {
            let error = import_aseprite(&bytes, "real").expect_err("over-limit must fail");
            let again = import_aseprite(&bytes, "real").expect_err("over-limit must fail again");
            assert_eq!(error.code(), "too-many-frames", "{file_name}: {error}");
            assert_eq!(again.code(), error.code(), "{file_name}: repeat error code");
            assert_eq!(
                again.message(),
                error.message(),
                "{file_name}: repeat error message"
            );
            rejected += 1;
            continue;
        }

        imported += 1;
        let import = import_aseprite(&bytes, "real")
            .unwrap_or_else(|error| panic!("{file_name}: unexpected error {error}"));
        let doc = &import.document;
        assert_eq!(
            (doc.canvas().width as u64, doc.canvas().height as u64),
            (number(observed, "width"), number(observed, "height")),
            "{file_name}: canvas"
        );
        assert_eq!(
            doc.frames().len() as u64,
            number(observed, "frames"),
            "{file_name}: frames"
        );
        assert_eq!(
            doc.color_mode(),
            ColorMode::Rgba8,
            "{file_name}: color mode"
        );
        assert_eq!(
            doc.background_color(),
            Color::rgba(0, 0, 0, 0),
            "{file_name}: background"
        );
        assert_loss_shape(&import.report);
        let again = import_aseprite(&bytes, "real").unwrap();
        assert_eq!(
            doc.hash(),
            again.document.hash(),
            "{file_name}: repeat hash"
        );
        assert_eq!(import.report, again.report, "{file_name}: repeat report");
        let pixels = pixel_checksum(doc);
        assert_eq!(
            pixel_checksum(&again.document),
            pixels,
            "{file_name}: repeat pixels"
        );
        let reopened = assert_roundtrip(doc, file_name);
        assert_eq!(
            pixel_checksum(&reopened),
            pixels,
            "{file_name}: roundtrip pixels"
        );
    }
    eprintln!(
        "public real acceptance: samples={} imported={} rejected={}",
        samples.len(),
        imported,
        rejected
    );
}

#[test]
fn optional_private_reference_samples_acceptance() {
    let Some(root) = std::env::var_os("DOTWEAVE_ASEPRITE_PRIVATE_DIR") else {
        return;
    };
    let root = PathBuf::from(root);
    let mut checked = 0usize;
    let mut imported = 0usize;
    let mut rejected = 0usize;
    for sub in ["aseprite-official", "aseprite-external"] {
        let dir = root.join(sub);
        let manifest_path = dir.join("manifest.json");
        if !manifest_path.is_file() {
            continue;
        }
        let manifest = read_json(&manifest_path);
        for sample in manifest["samples"].as_array().unwrap() {
            let file_name = sample["file"].as_str().unwrap();
            let file_path = dir.join(file_name);
            let bytes = fs::read(&file_path)
                .unwrap_or_else(|error| panic!("{sub}/{file_name}: unreadable: {error}"));
            let observed = &sample["observed"];
            assert_eq!(
                bytes.len() as u64,
                number(observed, "bytes"),
                "{sub}/{file_name}: size"
            );
            let digest = Sha256::digest(&bytes);
            let sha: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
            assert_eq!(
                sha,
                observed["sha256"].as_str().unwrap(),
                "{sub}/{file_name}: sha256"
            );
            checked += 1;

            match import_aseprite(&bytes, "private") {
                Ok(import) => {
                    imported += 1;
                    let doc = &import.document;
                    assert_eq!(
                        (doc.canvas().width as u64, doc.canvas().height as u64),
                        (number(observed, "width"), number(observed, "height")),
                        "{sub}/{file_name}: canvas"
                    );
                    assert_eq!(
                        doc.frames().len() as u64,
                        number(observed, "frames"),
                        "{sub}/{file_name}: frames"
                    );
                    assert_eq!(
                        doc.color_mode(),
                        ColorMode::Rgba8,
                        "{sub}/{file_name}: color mode"
                    );
                    assert_loss_shape(&import.report);
                    let pixels = pixel_checksum(doc);
                    let again = import_aseprite(&bytes, "private").unwrap();
                    assert_eq!(
                        doc.hash(),
                        again.document.hash(),
                        "{sub}/{file_name}: repeat hash"
                    );
                    assert_eq!(
                        import.report, again.report,
                        "{sub}/{file_name}: repeat report"
                    );
                    assert_eq!(
                        pixel_checksum(&again.document),
                        pixels,
                        "{sub}/{file_name}: repeat pixels"
                    );
                    let roundtrip = from_bytes(&to_bytes(doc).unwrap()).unwrap();
                    assert_eq!(
                        roundtrip.hash(),
                        doc.hash(),
                        "{sub}/{file_name}: roundtrip hash"
                    );
                    assert_eq!(
                        pixel_checksum(&roundtrip),
                        pixels,
                        "{sub}/{file_name}: roundtrip pixels"
                    );
                }
                Err(error) => {
                    assert!(
                        matches!(error.code(), "too-many-frames" | "no-usable-layers"),
                        "{sub}/{file_name}: unexpected import error {error}"
                    );
                    rejected += 1;
                    let again = import_aseprite(&bytes, "private").expect_err("repeat must fail");
                    assert_eq!(
                        again.code(),
                        error.code(),
                        "{sub}/{file_name}: repeat error code"
                    );
                }
            }
        }
    }
    assert!(
        checked >= 20,
        "private acceptance expected >=20 samples, got {checked}"
    );
    eprintln!("private acceptance: checked={checked} imported={imported} rejected={rejected}");
}
