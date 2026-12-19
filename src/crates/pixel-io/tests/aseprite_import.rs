//! `.aseprite` → `Document` mapping and loss-report tests (ADR-068).

use std::collections::BTreeSet;
use std::fs;
use std::path::PathBuf;

use pixel_core::blend::BlendMode;
use pixel_core::color::{Color, ColorMode};
use pixel_core::document::TagDirection;
use pixel_core::geom::IVec2;
use pixel_io::{
    import_aseprite, AsepriteCel, AsepriteCelData, AsepriteChunk, AsepriteDepth, AsepriteFile,
    AsepriteFrame, AsepriteHeader, AsepriteLayer, AsepriteOldPalette, AsepritePalette,
    AsepritePaletteEntry, AsepriteTag, AsepriteUserData, ImportLossReport, ImportLossSeverity,
};
use serde_json::Value;
use sha2::{Digest, Sha256};

fn fixtures_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests")
        .join("fixtures")
        .join("aseprite")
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

fn assert_report_is_deterministic_shape(report: &ImportLossReport) {
    assert_eq!(report.source_format, "aseprite");
    for pair in report.items.windows(2) {
        assert!(
            pair[0].code < pair[1].code,
            "loss items must be sorted and aggregated by code: {:?}",
            report.codes()
        );
    }
    for item in &report.items {
        assert!(!item.message.is_empty(), "{}: empty message", item.code);
    }
}

#[test]
fn self_generated_valid_fixtures_map_and_match_manifest() {
    let dir = fixtures_dir();
    let manifest = read_json(&dir.join("manifest.json"));
    let samples = manifest["samples"].as_array().unwrap();
    assert_eq!(samples.len(), 28);
    for sample in samples {
        let file_name = sample["file"].as_str().unwrap();
        let bytes = fs::read(dir.join(file_name)).unwrap();
        let import = import_aseprite(&bytes, "fixture")
            .unwrap_or_else(|error| panic!("{file_name}: unexpected error {error}"));
        let expected = &sample["expected"];
        let doc = &import.document;

        assert_eq!(
            doc.canvas().width as u64,
            number(expected, "width"),
            "{file_name}"
        );
        assert_eq!(
            doc.canvas().height as u64,
            number(expected, "height"),
            "{file_name}"
        );
        assert_eq!(doc.color_mode(), ColorMode::Rgba8, "{file_name}");
        assert_eq!(
            doc.background_color(),
            Color::rgba(0, 0, 0, 0),
            "{file_name}"
        );
        assert_eq!(
            doc.frames().len() as u64,
            number(expected, "frames"),
            "{file_name}"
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
            "{file_name}: kept layers"
        );
        let groups = doc.layers().iter().filter(|layer| layer.is_group()).count();
        assert_eq!(
            groups as u64,
            number(expected, "groups"),
            "{file_name}: groups"
        );
        assert_eq!(
            doc.cels().len() as u64,
            number(expected, "cels") - dropped_cels,
            "{file_name}: kept cels"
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

        let linked_cels = number(expected, "linkedCels");
        let doc_linked = doc
            .cels()
            .iter()
            .filter(|cel| cel.link_group().is_some())
            .count();
        if linked_cels == 0 {
            assert_eq!(doc_linked, 0, "{file_name}: unexpected linked cels");
        } else {
            assert!(doc_linked > 0, "{file_name}: expected linked cels");
        }

        assert_eq!(
            sorted_codes(&import.report),
            expected_codes(expected),
            "{file_name}: loss codes"
        );
        assert_report_is_deterministic_shape(&import.report);

        let again = import_aseprite(&bytes, "fixture").unwrap();
        assert_eq!(
            import.document.hash(),
            again.document.hash(),
            "{file_name}: repeated import hash"
        );
        assert_eq!(
            import.report, again.report,
            "{file_name}: repeated import report"
        );
    }
}

#[test]
fn self_generated_fixture_semantics() {
    let dir = fixtures_dir();
    let load = |name: &str| {
        let bytes = fs::read(dir.join(name)).unwrap();
        import_aseprite(&bytes, "fixture").unwrap()
    };

    let single = load("rgba_single_layer.aseprite");
    assert_eq!(single.document.layers().len(), 1);
    assert_eq!(single.document.layers()[0].name(), "Background");
    let image = single.document.cel_image("L1", "F0").unwrap();
    assert_eq!(image.get_pixel(0, 0), Some(Color::rgba(255, 0, 0, 255)));
    assert_eq!(image.get_pixel(8, 0), Some(Color::rgba(0, 0, 255, 128)));
    assert!(single.report.items.is_empty());

    let compressed = load("rgba_compressed.aseprite");
    let image = compressed.document.cel_image("L1", "F0").unwrap();
    assert_eq!(image.get_pixel(0, 0), Some(Color::rgba(20, 200, 120, 255)));
    assert_eq!(image.get_pixel(1, 0), Some(Color::rgba(0, 0, 0, 0)));

    let multiframe = load("rgba_multiframe.aseprite");
    let durations: Vec<u32> = multiframe
        .document
        .frames()
        .iter()
        .map(|f| f.duration_ms())
        .collect();
    assert_eq!(durations, vec![100, 250, 150]);

    let clamp = load("rgba_duration_clamp.aseprite");
    let durations: Vec<u32> = clamp
        .document
        .frames()
        .iter()
        .map(|f| f.duration_ms())
        .collect();
    assert_eq!(durations, vec![60_000, 100]);

    let groups = load("rgba_groups.aseprite");
    let names: Vec<&str> = groups.document.layers().iter().map(|l| l.name()).collect();
    assert_eq!(
        names,
        vec!["Child 1", "Child 2", "Group A", "Nested Child", "Group B"]
    );
    let child1 = groups.document.layer("L2").unwrap();
    let child2 = groups.document.layer("L3").unwrap();
    let group_a = groups.document.layer("L1").unwrap();
    let nested = groups.document.layer("L5").unwrap();
    let group_b = groups.document.layer("L4").unwrap();
    assert_eq!(child1.group().map(String::as_str), Some("L1"));
    assert_eq!(child2.group().map(String::as_str), Some("L1"));
    assert!(group_a.is_group());
    assert!(group_a.visible());
    assert_eq!(nested.group().map(String::as_str), Some("L4"));
    assert!(group_b.is_group());
    assert_eq!(group_b.opacity(), 200);
    assert!(child2.visible());
    assert!(child2.locked());
    assert!(groups.document.cel("L2", "F0").is_some());
    assert!(groups.document.cel("L5", "F0").is_some());

    let nested = load("rgba_nested_groups.aseprite");
    let names: Vec<&str> = nested.document.layers().iter().map(|l| l.name()).collect();
    assert_eq!(names, vec!["Leaf", "Inner", "Outer", "Top"]);
    assert_eq!(
        nested
            .document
            .layer("L2")
            .unwrap()
            .group()
            .map(String::as_str),
        Some("L1")
    );
    assert_eq!(
        nested
            .document
            .layer("L3")
            .unwrap()
            .group()
            .map(String::as_str),
        Some("L2")
    );
    assert!(nested.document.cel("L3", "F0").is_some());

    let blends = load("rgba_blend_modes.aseprite");
    let modes: Vec<BlendMode> = blends.document.layers().iter().map(|l| l.blend()).collect();
    assert_eq!(
        modes,
        vec![
            BlendMode::Normal,
            BlendMode::Multiply,
            BlendMode::Screen,
            BlendMode::Overlay,
            BlendMode::Darken,
            BlendMode::Lighten,
            BlendMode::Normal,
        ]
    );

    let flags = load("rgba_layer_flags.aseprite");
    let layers = flags.document.layers();
    assert_eq!(layers.len(), 3);
    assert_eq!(layers[0].name(), "Hidden");
    assert!(!layers[0].visible());
    assert!(!layers[0].locked());
    assert_eq!(layers[1].name(), "Locked");
    assert!(layers[1].visible());
    assert!(layers[1].locked());
    assert_eq!(layers[2].name(), "BackgroundFlag");
    assert!(layers[2].visible());
    assert!(!layers[2].locked());
    assert!(flags.document.cel("L1", "F0").is_some());

    let linked = load("rgba_linked_cels.aseprite");
    assert_eq!(linked.document.cels().len(), 2);
    let f0 = linked.document.cel("L1", "F0").unwrap();
    let f1 = linked.document.cel("L1", "F1").unwrap();
    assert_eq!(f0.link_group(), Some("K1"));
    assert_eq!(f1.link_group(), Some("K1"));
    assert_eq!(f0.offset(), IVec2::ZERO);
    assert_eq!(f1.offset(), IVec2::ZERO);
    let shared = linked.document.cel_image("L1", "F0").unwrap();
    assert_eq!(shared.get_pixel(1, 2), Some(Color::rgba(25, 50, 200, 255)));
    assert_eq!(linked.document.cel_image("L1", "F1").unwrap(), shared);

    let offset = load("rgba_cel_offset.aseprite");
    let cel = offset.document.cel("L1", "F0").unwrap();
    assert_eq!(cel.offset(), IVec2::new(-4, 3));
    assert_eq!(cel.image().width(), 8);
    assert_eq!(cel.image().height(), 6);
    assert_eq!(
        cel.image().get_pixel(1, 0),
        Some(Color::rgba(20, 0, 120, 255))
    );

    let opacity = load("rgba_cel_opacity_zindex.aseprite");
    assert_eq!(opacity.document.layers()[0].opacity(), 200);
    let image = opacity.document.cel_image("L1", "F0").unwrap();
    assert_eq!(image.get_pixel(0, 0), Some(Color::rgba(100, 150, 200, 128)));

    let tags = load("rgba_tags.aseprite");
    let tag_list = tags.document.tags();
    assert_eq!(tag_list.len(), 4);
    assert_eq!(tag_list[0].name(), "forward");
    assert_eq!(tag_list[0].from(), "F0");
    assert_eq!(tag_list[0].to(), "F1");
    assert_eq!(tag_list[0].direction(), TagDirection::Forward);
    assert_eq!(tag_list[0].color(), Color::rgba(255, 0, 0, 255));
    assert_eq!(tag_list[1].direction(), TagDirection::Reverse);
    assert_eq!(tag_list[2].direction(), TagDirection::PingPong);
    assert_eq!(tag_list[3].direction(), TagDirection::PingPongReverse);
    let repeat_item = tags
        .report
        .items
        .iter()
        .find(|item| item.code == "tag-repeat-ignored")
        .unwrap();
    assert_eq!(repeat_item.count, None);

    let gray = load("grayscale_basic.aseprite");
    let image = gray.document.cel_image("L1", "F0").unwrap();
    assert_eq!(image.get_pixel(1, 0), Some(Color::rgba(30, 30, 30, 255)));
    assert_eq!(image.get_pixel(0, 4), Some(Color::rgba(0, 0, 0, 128)));

    let gray_compressed = load("grayscale_compressed.aseprite");
    assert_eq!(
        gray_compressed
            .document
            .cel_image("L1", "F0")
            .unwrap()
            .get_pixel(0, 0),
        Some(Color::rgba(50, 50, 50, 255))
    );
    assert_eq!(
        gray_compressed
            .document
            .cel_image("L1", "F1")
            .unwrap()
            .get_pixel(0, 0),
        Some(Color::rgba(200, 200, 200, 255))
    );

    let indexed = load("indexed_new_palette.aseprite");
    assert_eq!(indexed.document.palette().len(), 16);
    let image = indexed.document.cel_image("L1", "F0").unwrap();
    assert_eq!(image.get_pixel(0, 0), Some(Color::rgba(11, 29, 53, 0)));
    assert_eq!(image.get_pixel(1, 0), Some(Color::rgba(48, 102, 72, 255)));

    let large = load("indexed_large_palette.aseprite");
    assert_eq!(large.document.palette().len(), 32);
    let image = large.document.cel_image("L1", "F0").unwrap();
    assert_eq!(image.get_pixel(0, 0), Some(Color::rgba(11, 29, 53, 0)));
    assert_eq!(image.get_pixel(1, 0), Some(Color::rgba(48, 102, 72, 255)));

    let old = load("indexed_old_palette.aseprite");
    assert_eq!(old.document.palette().len(), 8);
    let image = old.document.cel_image("L1", "F0").unwrap();
    assert_eq!(image.get_pixel(0, 0), Some(Color::rgba(11, 29, 53, 0)));
    assert_eq!(image.get_pixel(1, 0), Some(Color::rgba(48, 102, 72, 255)));

    let old6 = load("indexed_old_palette_6bit.aseprite");
    assert_eq!(
        old6.document.palette().get(0),
        Some(Color::rgba(12, 28, 52, 255))
    );
    let image = old6.document.cel_image("L1", "F0").unwrap();
    assert_eq!(image.get_pixel(0, 0), Some(Color::rgba(12, 28, 52, 0)));
    assert_eq!(image.get_pixel(1, 0), Some(Color::rgba(48, 101, 73, 255)));

    let unicode = load("unicode_names.aseprite");
    assert_eq!(unicode.document.layers()[0].name(), "背景层 🌙");
    assert_eq!(unicode.document.tags()[0].name(), "循环 🌙");
    assert_eq!(
        unicode.document.tags()[0].color(),
        Color::rgba(64, 128, 255, 255)
    );

    let uuid = load("uuid_layers.aseprite");
    assert_eq!(uuid.document.layers()[0].name(), "WithUuid");
    assert!(uuid.report.items.is_empty());

    let empty = load("empty_layers.aseprite");
    assert_eq!(empty.document.layers().len(), 3);
    assert_eq!(empty.document.frames().len(), 2);
    assert!(empty.document.cels().is_empty());

    let pixel = load("single_pixel.aseprite");
    assert_eq!(
        pixel
            .document
            .cel_image("L1", "F0")
            .unwrap()
            .get_pixel(0, 0),
        Some(Color::rgba(255, 255, 0, 255))
    );

    let max = load("max_canvas_compressed.aseprite");
    assert_eq!(max.document.canvas().width, 1024);
    assert_eq!(
        max.document.cel_image("L1", "F0").unwrap().get_pixel(0, 0),
        Some(Color::rgba(40, 90, 160, 255))
    );

    let extra = load("extra_chunks.aseprite");
    assert_eq!(
        sorted_codes(&extra.report),
        vec![
            "cel-extra-ignored",
            "color-profile-ignored",
            "external-files-ignored",
            "mask-ignored",
            "slice-ignored",
            "unknown-chunk-ignored",
            "user-data-ignored",
        ]
    );

    let icc = load("color_profile_icc.aseprite");
    assert_eq!(sorted_codes(&icc.report), vec!["color-profile-ignored"]);

    let tilemap = load("tilemap_unsupported.aseprite");
    assert_eq!(tilemap.document.layers().len(), 1);
    assert_eq!(tilemap.document.layers()[0].name(), "Normal");
    assert_eq!(tilemap.document.cels().len(), 1);
    assert_eq!(
        sorted_codes(&tilemap.report),
        vec!["tilemap-layer-dropped", "tileset-ignored"]
    );

    let flags_off = load("layer_opacity_flags_off.aseprite");
    assert_eq!(flags_off.document.layers()[0].opacity(), 255);
    assert_eq!(
        sorted_codes(&flags_off.report),
        vec!["layer-opacity-ignored"]
    );
}

#[test]
fn self_generated_malformed_fixtures_keep_error_codes() {
    let dir = fixtures_dir();
    let manifest = read_json(&dir.join("manifest.json"));
    let malformed = manifest["malformed"].as_array().unwrap();
    assert_eq!(malformed.len(), 12);
    for sample in malformed {
        let file_name = sample["file"].as_str().unwrap();
        let expected_code = sample["expectedError"].as_str().unwrap();
        let bytes = fs::read(dir.join(file_name)).unwrap();
        let error = import_aseprite(&bytes, "fixture")
            .err()
            .unwrap_or_else(|| panic!("{file_name}: expected error {expected_code}"));
        assert_eq!(error.code(), expected_code, "{file_name}: {error}");
        assert!(!error.message().is_empty(), "{file_name}: empty message");
    }
}

fn expected_real_losses(file_name: &str) -> Vec<String> {
    let mut codes: Vec<&'static str> = match file_name {
        "basic-rgba-1x1-green-srgb.aseprite" => {
            vec!["color-profile-ignored", "layer-background-flag-ignored"]
        }
        "basic-grey-1x1-black.aseprite" => vec![
            "color-profile-ignored",
            "grayscale-to-rgba",
            "layer-background-flag-ignored",
            "palette-truncated",
        ],
        "basic-indexed-1x1-green.aseprite" => vec!["color-profile-ignored", "indexed-to-rgba"],
        "slice-test.aseprite" => vec![
            "color-profile-ignored",
            "slice-ignored",
            "user-data-ignored",
        ],
        "key-val-user-data-test.aseprite" => vec!["color-profile-ignored", "user-data-ignored"],
        "large-palette-test.aseprite" => vec!["indexed-to-rgba", "palette-truncated"],
        "complex.aseprite" => vec![
            "blend-mode-mapped",
            "color-profile-ignored",
            "indexed-to-rgba",
            "layer-opacity-ignored",
            "slice-ignored",
            "user-data-ignored",
        ],
        "read-test.aseprite" => vec![
            "blend-mode-mapped",
            "cel-extra-ignored",
            "color-profile-ignored",
            "layer-background-flag-ignored",
            "layer-opacity-ignored",
            "reference-layer-dropped",
            "slice-ignored",
            "tilemap-layer-dropped",
            "tileset-ignored",
            "user-data-ignored",
        ],
        "old-test.aseprite" => vec![
            "indexed-to-rgba",
            "layer-opacity-ignored",
            "palette-truncated",
        ],
        "props.aseprite" => vec!["color-profile-ignored"],
        other => panic!("missing expected losses for {other}"),
    };
    codes.sort_unstable();
    codes.into_iter().map(str::to_string).collect()
}

#[test]
fn real_fixtures_map_and_match_expected_results() {
    let dir = fixtures_dir().join("real");
    let manifest = read_json(&dir.join("manifest.json"));
    let samples = manifest["samples"].as_array().unwrap();
    assert_eq!(samples.len(), 11);
    for sample in samples {
        let file_name = sample["file"].as_str().unwrap();
        let bytes = fs::read(dir.join(file_name)).unwrap();
        let observed = &sample["observed"];
        assert_eq!(bytes.len() as u64, number(observed, "bytes"), "{file_name}");
        let digest = Sha256::digest(&bytes);
        let sha: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
        assert_eq!(sha, observed["sha256"].as_str().unwrap(), "{file_name}");

        if file_name == "basic_sprite.aseprite" {
            let error = import_aseprite(&bytes, "real").expect_err("over-limit sample must fail");
            assert_eq!(error.code(), "too-many-frames", "{file_name}: {error}");
            continue;
        }

        let import = import_aseprite(&bytes, "real")
            .unwrap_or_else(|error| panic!("{file_name}: unexpected error {error}"));
        let doc = &import.document;
        assert_eq!(
            doc.canvas().width as u64,
            number(observed, "width"),
            "{file_name}"
        );
        assert_eq!(
            doc.canvas().height as u64,
            number(observed, "height"),
            "{file_name}"
        );
        assert_eq!(
            doc.frames().len() as u64,
            number(observed, "frames"),
            "{file_name}"
        );
        assert_eq!(doc.color_mode(), ColorMode::Rgba8, "{file_name}");
        assert_eq!(
            sorted_codes(&import.report),
            expected_real_losses(file_name),
            "{file_name}"
        );
        assert_report_is_deterministic_shape(&import.report);

        let again = import_aseprite(&bytes, "real").unwrap();
        assert_eq!(
            doc.hash(),
            again.document.hash(),
            "{file_name}: repeat hash"
        );
        assert_eq!(import.report, again.report, "{file_name}: repeat report");
    }
}

#[test]
fn real_fixture_structural_checks() {
    let dir = fixtures_dir().join("real");
    let load = |name: &str| {
        let bytes = fs::read(dir.join(name)).unwrap();
        import_aseprite(&bytes, "real").unwrap()
    };

    let rgba = load("basic-rgba-1x1-green-srgb.aseprite");
    assert_eq!(rgba.document.layers().len(), 1);
    assert_eq!(rgba.document.layers()[0].name(), "Background");
    assert!(rgba.document.layers()[0].locked());
    assert_eq!(rgba.document.palette().len(), 32);
    assert_eq!(
        rgba.document.cel_image("L1", "F0").unwrap().get_pixel(0, 0),
        Some(Color::rgba(163, 206, 39, 255))
    );

    let grey = load("basic-grey-1x1-black.aseprite");
    assert_eq!(
        grey.document.cel_image("L1", "F0").unwrap().get_pixel(0, 0),
        Some(Color::rgba(0, 0, 0, 255))
    );
    assert_eq!(grey.document.palette().len(), 32);

    let indexed = load("basic-indexed-1x1-green.aseprite");
    assert_eq!(
        indexed
            .document
            .cel_image("L1", "F0")
            .unwrap()
            .get_pixel(0, 0),
        Some(Color::rgba(163, 206, 39, 255))
    );

    let slice = load("slice-test.aseprite");
    assert_eq!(slice.document.layers().len(), 1);
    assert_eq!(slice.document.layers()[0].name(), "Layer 1");
    assert!(!slice.document.layers()[0].locked());
    assert_eq!(
        slice
            .document
            .cel_image("L1", "F0")
            .unwrap()
            .get_pixel(0, 0),
        Some(Color::rgba(0, 0, 0, 0))
    );

    let user_data = load("key-val-user-data-test.aseprite");
    assert_eq!(user_data.document.palette().len(), 16);
    let cel = user_data.document.cel("L1", "F0").unwrap();
    assert_eq!(cel.offset(), IVec2::new(2, 1));
    assert_eq!(cel.image().width(), 12);
    assert_eq!(cel.image().height(), 12);

    let large = load("large-palette-test.aseprite");
    assert_eq!(large.document.palette().len(), 32);
    assert_eq!(large.document.frames().len(), 1);

    let complex = load("complex.aseprite");
    assert_eq!(complex.document.layers().len(), 26);
    assert_eq!(
        complex
            .document
            .layers()
            .iter()
            .filter(|l| l.is_group())
            .count(),
        1
    );
    assert_eq!(complex.document.cels().len(), 13);
    let linked: BTreeSet<&str> = complex
        .document
        .cels()
        .iter()
        .filter_map(|cel| cel.link_group())
        .collect();
    assert_eq!(linked.len(), 3);
    assert_eq!(
        complex
            .document
            .cels()
            .iter()
            .filter(|c| c.link_group().is_some())
            .count(),
        9
    );
    assert_eq!(complex.document.tags().len(), 6);
    assert_eq!(complex.document.palette().len(), 32);
    let durations: Vec<u32> = complex
        .document
        .frames()
        .iter()
        .map(|f| f.duration_ms())
        .collect();
    assert_eq!(durations, vec![100, 200, 300, 400, 500, 600, 700, 800, 900]);
    let group = complex
        .document
        .layers()
        .iter()
        .find(|l| l.is_group())
        .unwrap();
    assert_eq!(group.name(), "Mode Layers");
    assert_eq!(group.opacity(), 255);
    assert_eq!(group.blend(), BlendMode::Normal);
    let layer_locked = complex
        .document
        .layers()
        .iter()
        .find(|l| l.name() == "Layer Locked")
        .unwrap();
    assert!(layer_locked.locked());
    let layer_invisible = complex
        .document
        .layers()
        .iter()
        .find(|l| l.name() == "Layer Invisible")
        .unwrap();
    assert!(!layer_invisible.visible());
    let layer_opacity = complex
        .document
        .layers()
        .iter()
        .find(|l| l.name() == "Layer Opacity 127")
        .unwrap();
    assert_eq!(layer_opacity.opacity(), 127);
    let layer_multiply = complex
        .document
        .layers()
        .iter()
        .find(|l| l.name() == "Layer Multiply")
        .unwrap();
    assert_eq!(layer_multiply.blend(), BlendMode::Multiply);
    let tag_names: Vec<&str> = complex
        .document
        .tags()
        .iter()
        .map(|tag| tag.name())
        .collect();
    assert_eq!(
        tag_names,
        vec!["start", "forward", "ping-pong", "reverse", "end", "red"]
    );
    assert_eq!(
        complex.document.tags()[2].direction(),
        TagDirection::PingPong
    );

    let read_test = load("read-test.aseprite");
    assert_eq!(read_test.document.layers().len(), 9);
    assert_eq!(
        read_test
            .document
            .layers()
            .iter()
            .filter(|l| l.is_group())
            .count(),
        1
    );
    assert_eq!(read_test.document.cels().len(), 8);
    let names: Vec<&str> = read_test
        .document
        .layers()
        .iter()
        .map(|l| l.name())
        .collect();
    assert_eq!(
        names,
        vec![
            "background",
            "hidden",
            "user-data",
            "75-opacity",
            "blendmode-difference",
            "child2",
            "child1",
            "group",
            "foreground",
        ]
    );
    let background = read_test
        .document
        .layers()
        .iter()
        .find(|l| l.name() == "background")
        .unwrap();
    assert!(background.locked());
    let hidden = read_test
        .document
        .layers()
        .iter()
        .find(|l| l.name() == "hidden")
        .unwrap();
    assert!(!hidden.visible());
    let opacity = read_test
        .document
        .layers()
        .iter()
        .find(|l| l.name() == "75-opacity")
        .unwrap();
    assert_eq!(opacity.opacity(), 75);
    let difference = read_test
        .document
        .layers()
        .iter()
        .find(|l| l.name() == "blendmode-difference")
        .unwrap();
    assert_eq!(difference.blend(), BlendMode::Normal);
    let group = read_test
        .document
        .layers()
        .iter()
        .find(|l| l.is_group())
        .unwrap();
    let child2 = read_test
        .document
        .layers()
        .iter()
        .find(|l| l.name() == "child2")
        .unwrap();
    let child1 = read_test
        .document
        .layers()
        .iter()
        .find(|l| l.name() == "child1")
        .unwrap();
    assert_eq!(child2.group(), Some(group.id()));
    assert_eq!(child1.group(), Some(group.id()));
    assert_eq!(read_test.document.palette().len(), 10);
    assert_eq!(read_test.document.tags().len(), 4);
    let durations: Vec<u32> = read_test
        .document
        .frames()
        .iter()
        .map(|f| f.duration_ms())
        .collect();
    assert_eq!(durations, vec![100, 200, 123, 100, 100, 100, 100]);

    let old = load("old-test.aseprite");
    assert_eq!(old.document.frames().len(), 42);
    assert_eq!(old.document.layers().len(), 6);
    assert_eq!(old.document.cels().len(), 146);
    assert_eq!(
        old.document
            .cels()
            .iter()
            .filter(|cel| cel.link_group().is_some())
            .count(),
        132
    );
    let group_count: BTreeSet<&str> = old
        .document
        .cels()
        .iter()
        .filter_map(|cel| cel.link_group())
        .collect();
    assert_eq!(group_count.len(), 6);
    assert_eq!(old.document.palette().len(), 32);
    assert!(old
        .document
        .frames()
        .iter()
        .all(|frame| frame.duration_ms() == 70));
    let names: Vec<&str> = old.document.layers().iter().map(|l| l.name()).collect();
    assert_eq!(
        names,
        vec![
            "Background",
            "Ball shadow on floor",
            "Ball background",
            "Desktop",
            "Ball shadow on desktop",
            "Ball foreground",
        ]
    );
    assert!(old.document.layers().iter().all(|l| l.opacity() == 255));

    let props = load("props.aseprite");
    assert_eq!(props.document.canvas().width, 267);
    assert_eq!(props.document.canvas().height, 153);
    assert_eq!(props.document.layers().len(), 7);
    assert_eq!(props.document.cels().len(), 6);
    assert_eq!(props.document.palette().len(), 30);
    let layer1 = props
        .document
        .layers()
        .iter()
        .find(|l| l.name() == "Layer 1")
        .unwrap();
    assert!(!layer1.visible());
    let first_cel = props.document.cels().iter().next().unwrap();
    assert_eq!(first_cel.offset(), IVec2::new(81, 10));
    assert_eq!(first_cel.image().width(), 46);
    assert_eq!(first_cel.image().height(), 21);
}

fn header(
    width: u16,
    height: u16,
    depth: AsepriteDepth,
    flags: u32,
    speed_ms: u16,
    transparent_index: u8,
) -> AsepriteHeader {
    AsepriteHeader {
        file_size: 0,
        frames: 1,
        width,
        height,
        depth,
        flags,
        speed_ms,
        transparent_index,
        color_count: 0,
        pixel_width: 1,
        pixel_height: 1,
        grid_x: 0,
        grid_y: 0,
        grid_width: 16,
        grid_height: 16,
    }
}

fn layer(name: &str, flags: u16, layer_type: u16, child_level: u16) -> AsepriteLayer {
    AsepriteLayer {
        flags,
        layer_type,
        child_level,
        blend_mode: 0,
        opacity: 255,
        name: name.to_string(),
        tilemap_tileset: None,
        uuid: None,
    }
}

fn raw_cel(
    layer_index: u16,
    x: i16,
    y: i16,
    width: u16,
    height: u16,
    pixels: Vec<u8>,
) -> AsepriteCel {
    AsepriteCel {
        layer_index,
        x,
        y,
        opacity: 255,
        z_index: 0,
        data: AsepriteCelData::Raw {
            width,
            height,
            pixels,
        },
    }
}

fn file_with(header: AsepriteHeader, frames: Vec<AsepriteFrame>) -> AsepriteFile {
    AsepriteFile { header, frames }
}

#[test]
fn indexed_pixels_use_full_palette_and_respect_background_flag() {
    let mut palette_entries: Vec<AsepritePaletteEntry> = (0..40u8)
        .map(|index| AsepritePaletteEntry {
            r: index.wrapping_mul(5),
            g: index.wrapping_mul(3),
            b: index.wrapping_mul(7),
            a: 255,
            name: None,
        })
        .collect();
    palette_entries[0] = AsepritePaletteEntry {
        r: 10,
        g: 20,
        b: 30,
        a: 255,
        name: None,
    };
    palette_entries[39] = AsepritePaletteEntry {
        r: 200,
        g: 100,
        b: 50,
        a: 255,
        name: Some("named".to_string()),
    };
    let file = file_with(
        header(2, 1, AsepriteDepth::Indexed8, 3, 100, 0),
        vec![AsepriteFrame {
            duration_ms: 100,
            chunks: vec![
                AsepriteChunk::Layer(layer("Bg", 3 | 8, 0, 0)),
                AsepriteChunk::Layer(layer("Fg", 3, 0, 0)),
                AsepriteChunk::Palette(AsepritePalette {
                    first_index: 0,
                    last_index: 39,
                    entries: palette_entries,
                }),
                AsepriteChunk::Cel(raw_cel(0, 0, 0, 2, 1, vec![0, 0])),
                AsepriteChunk::Cel(raw_cel(1, 0, 0, 2, 1, vec![39, 0])),
            ],
        }],
    );
    let import = pixel_io::aseprite_to_document(&file, "indexed").unwrap();
    let doc = &import.document;
    assert_eq!(doc.palette().len(), 32);
    let image = doc.cel_image("L1", "F0").unwrap();
    assert_eq!(image.get_pixel(0, 0), Some(Color::rgba(10, 20, 30, 255)));
    assert_eq!(image.get_pixel(1, 0), Some(Color::rgba(10, 20, 30, 255)));
    let image = doc.cel_image("L2", "F0").unwrap();
    assert_eq!(image.get_pixel(0, 0), Some(Color::rgba(200, 100, 50, 255)));
    assert_eq!(image.get_pixel(1, 0), Some(Color::rgba(10, 20, 30, 0)));
    assert_eq!(
        sorted_codes(&import.report),
        vec![
            "indexed-to-rgba",
            "layer-background-flag-ignored",
            "palette-entry-name-dropped",
            "palette-truncated",
        ]
    );
}

#[test]
fn tags_clamp_ranges_and_report_repeat() {
    let file = file_with(
        header(1, 1, AsepriteDepth::Rgba32, 3, 100, 0),
        vec![
            AsepriteFrame {
                duration_ms: 100,
                chunks: vec![
                    AsepriteChunk::Layer(layer("L", 3, 0, 0)),
                    AsepriteChunk::Tags(vec![AsepriteTag {
                        from_frame: 5,
                        to_frame: 9,
                        direction: 1,
                        repeat: 3,
                        color: [1, 2, 3],
                        name: String::new(),
                    }]),
                ],
            },
            AsepriteFrame {
                duration_ms: 100,
                chunks: vec![],
            },
        ],
    );
    let import = pixel_io::aseprite_to_document(&file, "tags").unwrap();
    let tag = &import.document.tags()[0];
    assert_eq!(tag.name(), "Tag");
    assert_eq!(tag.from(), "F1");
    assert_eq!(tag.to(), "F1");
    assert_eq!(tag.direction(), TagDirection::Reverse);
    assert_eq!(tag.color(), Color::rgba(1, 2, 3, 255));
    assert_eq!(
        sorted_codes(&import.report),
        vec!["tag-range-clamped", "tag-repeat-ignored"]
    );
}

#[test]
fn unresolved_and_cyclic_linked_cels_are_dropped_with_loss() {
    let bytes = vec![10u8, 20, 30, 200];
    let file = file_with(
        header(1, 1, AsepriteDepth::Rgba32, 3, 100, 0),
        vec![
            AsepriteFrame {
                duration_ms: 100,
                chunks: vec![AsepriteChunk::Layer(layer("L", 3, 0, 0))],
            },
            AsepriteFrame {
                duration_ms: 100,
                chunks: vec![AsepriteChunk::Cel(raw_cel(0, 0, 0, 1, 1, bytes))],
            },
            AsepriteFrame {
                duration_ms: 100,
                chunks: vec![AsepriteChunk::Cel(AsepriteCel {
                    layer_index: 0,
                    x: 0,
                    y: 0,
                    opacity: 255,
                    z_index: 0,
                    data: AsepriteCelData::Linked { frame_position: 99 },
                })],
            },
        ],
    );
    let import = pixel_io::aseprite_to_document(&file, "links").unwrap();
    assert_eq!(import.document.cels().len(), 1);
    assert_eq!(sorted_codes(&import.report), vec!["linked-cel-unresolved"]);

    let cyclic = file_with(
        header(1, 1, AsepriteDepth::Rgba32, 3, 100, 0),
        vec![
            AsepriteFrame {
                duration_ms: 100,
                chunks: vec![
                    AsepriteChunk::Layer(layer("L", 3, 0, 0)),
                    AsepriteChunk::Cel(AsepriteCel {
                        layer_index: 0,
                        x: 0,
                        y: 0,
                        opacity: 255,
                        z_index: 0,
                        data: AsepriteCelData::Linked { frame_position: 1 },
                    }),
                ],
            },
            AsepriteFrame {
                duration_ms: 100,
                chunks: vec![AsepriteChunk::Cel(AsepriteCel {
                    layer_index: 0,
                    x: 0,
                    y: 0,
                    opacity: 255,
                    z_index: 0,
                    data: AsepriteCelData::Linked { frame_position: 0 },
                })],
            },
        ],
    );
    let import = pixel_io::aseprite_to_document(&cyclic, "links").unwrap();
    assert!(import.document.cels().is_empty());
    let item = &import.report.items[0];
    assert_eq!(item.code, "linked-cel-unresolved");
    assert_eq!(item.count, Some(2));
}

#[test]
fn linked_cel_opacity_is_reported_not_baked() {
    let file = file_with(
        header(1, 1, AsepriteDepth::Rgba32, 3, 100, 0),
        vec![
            AsepriteFrame {
                duration_ms: 100,
                chunks: vec![
                    AsepriteChunk::Layer(layer("L", 3, 0, 0)),
                    AsepriteChunk::Cel(raw_cel(0, 0, 0, 1, 1, vec![10, 20, 30, 200])),
                ],
            },
            AsepriteFrame {
                duration_ms: 100,
                chunks: vec![AsepriteChunk::Cel(AsepriteCel {
                    layer_index: 0,
                    x: 0,
                    y: 0,
                    opacity: 128,
                    z_index: 0,
                    data: AsepriteCelData::Linked { frame_position: 0 },
                })],
            },
        ],
    );
    let import = pixel_io::aseprite_to_document(&file, "links").unwrap();
    assert_eq!(sorted_codes(&import.report), vec!["cel-opacity-ignored"]);
    let image = import.document.cel_image("L1", "F0").unwrap();
    assert_eq!(image.get_pixel(0, 0), Some(Color::rgba(10, 20, 30, 200)));
}

#[test]
fn files_without_usable_layers_return_readable_error() {
    let tilemap_only = file_with(
        header(1, 1, AsepriteDepth::Rgba32, 3, 100, 0),
        vec![AsepriteFrame {
            duration_ms: 100,
            chunks: vec![AsepriteChunk::Layer(layer("T", 3, 2, 0))],
        }],
    );
    let error = pixel_io::aseprite_to_document(&tilemap_only, "x").unwrap_err();
    assert_eq!(error.code(), "no-usable-layers");
    assert!(!error.message().is_empty());

    let reference_only = file_with(
        header(1, 1, AsepriteDepth::Rgba32, 3, 100, 0),
        vec![AsepriteFrame {
            duration_ms: 100,
            chunks: vec![AsepriteChunk::Layer(layer("R", 3 | 64, 0, 0))],
        }],
    );
    let error = pixel_io::aseprite_to_document(&reference_only, "x").unwrap_err();
    assert_eq!(error.code(), "no-usable-layers");

    let no_layers = file_with(
        header(1, 1, AsepriteDepth::Rgba32, 3, 100, 0),
        vec![AsepriteFrame {
            duration_ms: 100,
            chunks: vec![],
        }],
    );
    let error = pixel_io::aseprite_to_document(&no_layers, "x").unwrap_err();
    assert_eq!(error.code(), "no-usable-layers");

    let group_only = file_with(
        header(1, 1, AsepriteDepth::Rgba32, 3, 100, 0),
        vec![AsepriteFrame {
            duration_ms: 100,
            chunks: vec![AsepriteChunk::Layer(layer("G", 3, 1, 0))],
        }],
    );
    let error = pixel_io::aseprite_to_document(&group_only, "x").unwrap_err();
    assert_eq!(error.code(), "no-usable-layers");
}

#[test]
fn tag_user_data_color_takes_precedence_and_other_fields_are_reported() {
    let file = file_with(
        header(1, 1, AsepriteDepth::Rgba32, 3, 100, 0),
        vec![AsepriteFrame {
            duration_ms: 100,
            chunks: vec![
                AsepriteChunk::Layer(layer("L", 3, 0, 0)),
                AsepriteChunk::Tags(vec![
                    AsepriteTag {
                        from_frame: 0,
                        to_frame: 0,
                        direction: 0,
                        repeat: 0,
                        color: [1, 2, 3],
                        name: "a".to_string(),
                    },
                    AsepriteTag {
                        from_frame: 0,
                        to_frame: 0,
                        direction: 0,
                        repeat: 0,
                        color: [4, 5, 6],
                        name: "b".to_string(),
                    },
                    AsepriteTag {
                        from_frame: 0,
                        to_frame: 0,
                        direction: 0,
                        repeat: 0,
                        color: [7, 8, 9],
                        name: "c".to_string(),
                    },
                ]),
                AsepriteChunk::UserData(AsepriteUserData {
                    flags: 2,
                    text: None,
                    color: Some([10, 20, 30, 128]),
                }),
                AsepriteChunk::UserData(AsepriteUserData {
                    flags: 3,
                    text: Some("note".to_string()),
                    color: Some([40, 50, 60, 200]),
                }),
            ],
        }],
    );
    let import = pixel_io::aseprite_to_document(&file, "tags").unwrap();
    let tags = import.document.tags();
    assert_eq!(tags[0].color(), Color::rgba(10, 20, 30, 128));
    assert_eq!(tags[1].color(), Color::rgba(40, 50, 60, 200));
    assert_eq!(tags[2].color(), Color::rgba(7, 8, 9, 255));
    assert_eq!(sorted_codes(&import.report), vec!["user-data-ignored"]);
    assert_eq!(import.report.items[0].count, None);
}

#[test]
fn old_palette_skip_indices_are_used_for_indexed_pixels() {
    let file = file_with(
        header(1, 1, AsepriteDepth::Indexed8, 3, 100, 0),
        vec![AsepriteFrame {
            duration_ms: 100,
            chunks: vec![
                AsepriteChunk::Layer(layer("L", 3, 0, 0)),
                AsepriteChunk::OldPalette(AsepriteOldPalette {
                    six_bit: false,
                    legacy_vga: false,
                    entries: vec![[1, 2, 3], [4, 5, 6], [7, 8, 9]],
                    indices: vec![0, 1, 4],
                }),
                AsepriteChunk::Cel(raw_cel(0, 0, 0, 1, 1, vec![4])),
            ],
        }],
    );
    let import = pixel_io::aseprite_to_document(&file, "old").unwrap();
    assert_eq!(import.document.palette().len(), 3);
    assert_eq!(
        import.document.palette().get(2),
        Some(Color::rgba(7, 8, 9, 255))
    );
    assert_eq!(
        import
            .document
            .cel_image("L1", "F0")
            .unwrap()
            .get_pixel(0, 0),
        Some(Color::rgba(7, 8, 9, 255))
    );
}

#[test]
fn invalid_tag_direction_and_layer_hierarchy_are_errors() {
    let bad_direction = file_with(
        header(1, 1, AsepriteDepth::Rgba32, 3, 100, 0),
        vec![AsepriteFrame {
            duration_ms: 100,
            chunks: vec![
                AsepriteChunk::Layer(layer("L", 3, 0, 0)),
                AsepriteChunk::Tags(vec![AsepriteTag {
                    from_frame: 0,
                    to_frame: 0,
                    direction: 9,
                    repeat: 0,
                    color: [0, 0, 0],
                    name: "bad".to_string(),
                }]),
            ],
        }],
    );
    let error = pixel_io::aseprite_to_document(&bad_direction, "x").unwrap_err();
    assert_eq!(error.code(), "invalid-tags");

    let orphan = file_with(
        header(1, 1, AsepriteDepth::Rgba32, 3, 100, 0),
        vec![AsepriteFrame {
            duration_ms: 100,
            chunks: vec![AsepriteChunk::Layer(layer("Child", 3, 0, 1))],
        }],
    );
    let error = pixel_io::aseprite_to_document(&orphan, "x").unwrap_err();
    assert_eq!(error.code(), "invalid-layer-hierarchy");

    let not_group = file_with(
        header(1, 1, AsepriteDepth::Rgba32, 3, 100, 0),
        vec![AsepriteFrame {
            duration_ms: 100,
            chunks: vec![
                AsepriteChunk::Layer(layer("Parent", 3, 0, 0)),
                AsepriteChunk::Layer(layer("Child", 3, 0, 1)),
            ],
        }],
    );
    let error = pixel_io::aseprite_to_document(&not_group, "x").unwrap_err();
    assert_eq!(error.code(), "invalid-layer-hierarchy");
}

#[test]
fn indexed_pixels_require_palette_entries() {
    let no_palette = file_with(
        header(1, 1, AsepriteDepth::Indexed8, 3, 100, 0),
        vec![AsepriteFrame {
            duration_ms: 100,
            chunks: vec![
                AsepriteChunk::Layer(layer("L", 3, 0, 0)),
                AsepriteChunk::Cel(raw_cel(0, 0, 0, 1, 1, vec![1])),
            ],
        }],
    );
    let error = pixel_io::aseprite_to_document(&no_palette, "x").unwrap_err();
    assert_eq!(error.code(), "missing-palette-entry");

    let out_of_range = file_with(
        header(1, 1, AsepriteDepth::Indexed8, 3, 100, 0),
        vec![AsepriteFrame {
            duration_ms: 100,
            chunks: vec![
                AsepriteChunk::Layer(layer("L", 3, 0, 0)),
                AsepriteChunk::Palette(AsepritePalette {
                    first_index: 0,
                    last_index: 0,
                    entries: vec![AsepritePaletteEntry {
                        r: 1,
                        g: 2,
                        b: 3,
                        a: 255,
                        name: None,
                    }],
                }),
                AsepriteChunk::Cel(raw_cel(0, 0, 0, 1, 1, vec![1])),
            ],
        }],
    );
    let error = pixel_io::aseprite_to_document(&out_of_range, "x").unwrap_err();
    assert_eq!(error.code(), "missing-palette-entry");

    let transparent_missing = file_with(
        header(2, 1, AsepriteDepth::Indexed8, 3, 100, 0),
        vec![AsepriteFrame {
            duration_ms: 100,
            chunks: vec![
                AsepriteChunk::Layer(layer("L", 3, 0, 0)),
                AsepriteChunk::Palette(AsepritePalette {
                    first_index: 1,
                    last_index: 1,
                    entries: vec![AsepritePaletteEntry {
                        r: 9,
                        g: 8,
                        b: 7,
                        a: 255,
                        name: None,
                    }],
                }),
                AsepriteChunk::Cel(raw_cel(0, 0, 0, 2, 1, vec![0, 1])),
            ],
        }],
    );
    let import = pixel_io::aseprite_to_document(&transparent_missing, "x").unwrap();
    let image = import.document.cel_image("L1", "F0").unwrap();
    assert_eq!(image.get_pixel(0, 0), Some(Color::rgba(0, 0, 0, 0)));
    assert_eq!(image.get_pixel(1, 0), Some(Color::rgba(9, 8, 7, 255)));
}

#[test]
fn loss_report_serializes_camel_case_sorted_with_counts() {
    let dir = fixtures_dir();
    let bytes = fs::read(dir.join("grayscale_compressed.aseprite")).unwrap();
    let import = import_aseprite(&bytes, "fixture").unwrap();
    assert_eq!(import.report.codes(), vec!["grayscale-to-rgba"]);
    let item = &import.report.items[0];
    assert_eq!(item.severity, ImportLossSeverity::Info);
    assert_eq!(item.count, Some(2));
    let json: Value =
        serde_json::from_str(&serde_json::to_string(&import.report).unwrap()).unwrap();
    assert_eq!(json["sourceFormat"], "aseprite");
    assert_eq!(json["items"][0]["code"], "grayscale-to-rgba");
    assert_eq!(json["items"][0]["severity"], "info");
    assert_eq!(json["items"][0]["count"], 2);
    assert!(json["items"][0]["message"].as_str().is_some());

    let bytes = fs::read(dir.join("rgba_single_layer.aseprite")).unwrap();
    let no_loss = import_aseprite(&bytes, "fixture").unwrap();
    let json = serde_json::to_string(&no_loss.report).unwrap();
    assert_eq!(json, r#"{"sourceFormat":"aseprite","items":[]}"#);

    let bytes = fs::read(dir.join("extra_chunks.aseprite")).unwrap();
    let many = import_aseprite(&bytes, "fixture").unwrap();
    let json: Value = serde_json::from_str(&serde_json::to_string(&many.report).unwrap()).unwrap();
    for item in json["items"].as_array().unwrap() {
        assert!(item.get("count").is_none(), "single occurrence omits count");
    }
}
