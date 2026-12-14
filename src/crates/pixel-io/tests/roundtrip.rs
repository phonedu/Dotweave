//! End-to-end lossless round-trip tests .
//!
//! Every test goes through real `.pxproj` bytes: save/open (in memory or on
//! disk), edit through the command bus, then save/open again. Structure,
//! pixels, background, cel geometry and unknown manifest fields must survive.

use std::fs;
use std::io::{Cursor, Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};

use pixel_core::{
    Cel, Color, Document, Edit, Editor, Frame, IRect, IVec2, Image, Layer, Palette, Size2,
};
use pixel_io::{from_bytes, open, save, to_bytes};

static COUNTER: AtomicUsize = AtomicUsize::new(0);

fn temp_dir() -> PathBuf {
    let n = COUNTER.fetch_add(1, Ordering::SeqCst);
    let dir = std::env::temp_dir().join(format!("pxrt_{}_{}", std::process::id(), n));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

/// A document that exercises every MVP format feature at once: two layers
/// (one hidden with opacity), two frames, a cel larger than the canvas with a
/// negative offset, a palette with alpha, and a custom background.
fn rich_document() -> Document {
    let mut doc = Document::new(Size2::new(8, 6), "hero").unwrap();
    doc.add_layer(Layer::new("L1", "BG").unwrap()).unwrap();
    doc.add_layer(
        Layer::new("L2", "Body")
            .unwrap()
            .with_visible(false)
            .with_opacity(128),
    )
    .unwrap();
    doc.add_frame(Frame::new("F0").unwrap().with_duration_ms(100))
        .unwrap();
    doc.add_frame(Frame::new("F1").unwrap().with_duration_ms(250))
        .unwrap();

    let mut img = Image::transparent(8, 6).unwrap();
    img.set_pixel(0, 0, Color::rgba(1, 2, 3, 4)).unwrap();
    img.set_pixel(7, 5, Color::rgba(250, 200, 100, 255))
        .unwrap();
    doc.add_cel(Cel::new("C0", "L1", "F0", img).unwrap())
        .unwrap();

    // Larger than the canvas, placed with a negative offset.
    let mut big = Image::transparent(10, 8).unwrap();
    big.set_pixel(9, 7, Color::rgb(9, 8, 7)).unwrap();
    doc.add_cel(
        Cel::new("C1", "L2", "F0", big)
            .unwrap()
            .with_offset(IVec2::new(-2, -1)),
    )
    .unwrap();

    doc.add_cel(
        Cel::new(
            "C2",
            "L2",
            "F1",
            Image::filled(8, 6, Color::rgb(5, 5, 5)).unwrap(),
        )
        .unwrap(),
    )
    .unwrap();

    doc.set_palette(
        Palette::new(vec![
            Color::TRANSPARENT,
            Color::rgb(255, 0, 0),
            Color::rgba(0, 0, 255, 128),
        ])
        .unwrap(),
    )
    .unwrap();
    doc.set_background_color(Color::rgb(12, 34, 56));
    doc
}

fn assert_same(expected: &Document, actual: &Document) {
    assert_eq!(actual.hash(), expected.hash(), "canonical hash");
    assert_eq!(actual.name(), expected.name());
    assert_eq!(actual.canvas(), expected.canvas());
    assert_eq!(actual.background_color(), expected.background_color());
    assert_eq!(actual.palette().colors(), expected.palette().colors());

    assert_eq!(actual.layers().len(), expected.layers().len());
    for (want, got) in expected.layers().iter().zip(actual.layers()) {
        assert_eq!(got.id(), want.id());
        assert_eq!(got.name(), want.name());
        assert_eq!(got.visible(), want.visible());
        assert_eq!(got.locked(), want.locked());
        assert_eq!(got.opacity(), want.opacity());
        assert_eq!(got.is_group(), want.is_group());
        assert_eq!(got.group(), want.group());
    }

    assert_eq!(actual.frames().len(), expected.frames().len());
    for (want, got) in expected.frames().iter().zip(actual.frames()) {
        assert_eq!(got.id(), want.id());
        assert_eq!(got.duration_ms(), want.duration_ms());
    }

    assert_eq!(actual.cels().len(), expected.cels().len());
    for (want, got) in expected.cels().iter().zip(actual.cels()) {
        assert_eq!(got.id(), want.id());
        assert_eq!(got.layer(), want.layer());
        assert_eq!(got.frame(), want.frame());
        assert_eq!(got.offset(), want.offset());
        assert_eq!(got.link_group(), want.link_group());
        let want_image = expected
            .cel_image(want.layer(), want.frame())
            .expect("expected cel image");
        let got_image = actual
            .cel_image(got.layer(), got.frame())
            .expect("round-tripped cel image");
        assert_eq!(got_image.width(), want_image.width());
        assert_eq!(got_image.height(), want_image.height());
        assert_eq!(got_image.data(), want_image.data());
    }
}

#[test]
fn bytes_round_trip_is_lossless_twice() {
    let original = rich_document();

    let once = from_bytes(&to_bytes(&original).unwrap()).unwrap();
    assert_same(&original, &once);

    let twice = from_bytes(&to_bytes(&once).unwrap()).unwrap();
    assert_same(&original, &twice);
}

#[test]
fn file_round_trip_is_lossless() {
    let dir = temp_dir();
    let path = dir.join("hero.pxproj");
    let original = rich_document();

    save(&original, &path).unwrap();
    let opened = open(&path).unwrap();
    assert_same(&original, &opened);

    // Saving the re-opened document again must stay identical.
    save(&opened, &path).unwrap();
    let reopened = open(&path).unwrap();
    assert_same(&original, &reopened);
}

#[test]
fn edit_then_export_import_keeps_state() {
    let imported = from_bytes(&to_bytes(&rich_document()).unwrap()).unwrap();
    let mut editor = Editor::new(imported);
    editor
        .dispatch(Edit::CelFillRect {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            rect: IRect::new(1, 1, 2, 2),
            color: Color::rgb(200, 0, 0),
        })
        .unwrap();
    editor
        .dispatch(Edit::CelSetOffset {
            layer: "L2".to_string(),
            frame: "F0".to_string(),
            offset: IVec2::new(3, 4),
        })
        .unwrap();

    let edited = editor.document().clone();
    let reimported = from_bytes(&to_bytes(&edited).unwrap()).unwrap();
    assert_same(&edited, &reimported);

    // The edit itself survives, not just the hash.
    let cel = reimported.cel("L1", "F0").unwrap();
    for (x, y) in [(1, 1), (2, 1), (1, 2), (2, 2)] {
        assert_eq!(cel.image().get_pixel(x, y), Some(Color::rgb(200, 0, 0)));
    }
    assert_eq!(cel.image().get_pixel(0, 0), Some(Color::rgba(1, 2, 3, 4)));
    assert_eq!(
        reimported.cel("L2", "F0").unwrap().offset(),
        IVec2::new(3, 4)
    );
}

// ---- unknown fields through an edit cycle ---------------------------------

fn read_entries(bytes: &[u8]) -> Vec<(String, Vec<u8>)> {
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).unwrap();
    let mut entries = Vec::new();
    for index in 0..archive.len() {
        let mut file = archive.by_index(index).unwrap();
        let name = file.name().to_string();
        let mut data = Vec::new();
        file.read_to_end(&mut data).unwrap();
        entries.push((name, data));
    }
    entries
}

fn write_entries(entries: &[(String, Vec<u8>)]) -> Vec<u8> {
    let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
    let options = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated);
    for (name, data) in entries {
        writer.start_file(name.as_str(), options).unwrap();
        writer.write_all(data).unwrap();
    }
    writer.finish().unwrap().into_inner()
}

fn manifest_of(bytes: &[u8]) -> serde_json::Value {
    let entries = read_entries(bytes);
    let manifest = entries
        .iter()
        .find(|(name, _)| name == "manifest.json")
        .expect("manifest entry");
    serde_json::from_slice(&manifest.1).unwrap()
}

#[test]
fn unknown_manifest_fields_survive_edit_and_resave() {
    // Inject a future field into a real project's manifest.
    let mut entries = read_entries(&to_bytes(&rich_document()).unwrap());
    let manifest = entries
        .iter_mut()
        .find(|(name, _)| name == "manifest.json")
        .expect("manifest entry");
    let mut value: serde_json::Value = serde_json::from_slice(&manifest.1).unwrap();
    value["futureField"] = serde_json::json!({"keep": true});
    value["layers"][0]["futureLayerField"] = serde_json::json!(7);
    manifest.1 = serde_json::to_vec(&value).unwrap();
    let data = write_entries(&entries);

    let mut editor = Editor::new(from_bytes(&data).unwrap());
    editor
        .dispatch(Edit::CelFillRect {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            rect: IRect::new(0, 0, 1, 1),
            color: Color::rgb(1, 1, 1),
        })
        .unwrap();

    let saved = to_bytes(editor.document()).unwrap();
    let manifest = manifest_of(&saved);
    assert_eq!(manifest["futureField"], serde_json::json!({"keep": true}));
    assert_eq!(
        manifest["layers"][0]["futureLayerField"],
        serde_json::json!(7)
    );
}

#[test]
fn project_id_round_trips_and_v4_migrates_without_one() {
    let mut doc = rich_document();
    doc.set_project_id(Some("P-abc_123".to_string())).unwrap();
    let bytes = to_bytes(&doc).unwrap();
    let manifest = manifest_of(&bytes);
    assert_eq!(
        manifest["schemaVersion"],
        serde_json::json!(pixel_io::manifest::SCHEMA_VERSION)
    );
    assert_eq!(manifest["projectId"], serde_json::json!("P-abc_123"));

    let reopened = from_bytes(&bytes).unwrap();
    assert_eq!(reopened.project_id(), Some("P-abc_123"));

    // A v4 manifest (no projectId) opens with None and saves as v5.
    let mut entries = read_entries(&to_bytes(&rich_document()).unwrap());
    let manifest = entries
        .iter_mut()
        .find(|(name, _)| name == "manifest.json")
        .expect("manifest entry");
    let mut value: serde_json::Value = serde_json::from_slice(&manifest.1).unwrap();
    value["schemaVersion"] = serde_json::json!(4);
    manifest.1 = serde_json::to_vec(&value).unwrap();
    let old = write_entries(&entries);
    let reopened = from_bytes(&old).unwrap();
    assert_eq!(reopened.project_id(), None);
    assert_eq!(
        manifest_of(&to_bytes(&reopened).unwrap())["schemaVersion"],
        serde_json::json!(pixel_io::manifest::SCHEMA_VERSION)
    );
}

// ---- animation edits through a real export/import  ------------------

#[test]
fn animation_edits_round_trip_through_pxproj() {
    // Start from the two-frame rich document, then exercise the animation
    // commands the UI uses: add a frame, reorder it, change durations and
    // paint a different pixel on each frame.
    let mut editor = Editor::new(rich_document());
    editor
        .dispatch(Edit::FrameAdd {
            id: None,
            after: Some("F1".to_string()),
            duplicate: false,
        })
        .unwrap(); // F2
    editor
        .dispatch(Edit::FrameReorder {
            id: "F2".to_string(),
            index: 0,
        })
        .unwrap();
    for (id, duration_ms) in [("F0", 250), ("F1", 100), ("F2", 40)] {
        editor
            .dispatch(Edit::FrameSetDuration {
                id: id.to_string(),
                duration_ms,
            })
            .unwrap();
    }
    for (frame, x, color) in [
        ("F0", 0u32, Color::rgb(10, 0, 0)),
        ("F1", 1u32, Color::rgb(0, 10, 0)),
        ("F2", 2u32, Color::rgb(0, 0, 10)),
    ] {
        editor
            .dispatch(Edit::CelFillRect {
                layer: "L1".to_string(),
                frame: frame.to_string(),
                rect: IRect::new(x as i32, 0, 1, 1),
                color,
            })
            .unwrap();
    }

    let exported = to_bytes(editor.document()).unwrap();
    let reopened = from_bytes(&exported).unwrap();
    assert_same(editor.document(), &reopened);

    // Explicit per-frame assertions: order, durations and pixels.
    let ids: Vec<&str> = reopened
        .frames()
        .iter()
        .map(|frame| frame.id().as_str())
        .collect();
    assert_eq!(ids, ["F2", "F0", "F1"]);
    let durations: Vec<u32> = reopened
        .frames()
        .iter()
        .map(|frame| frame.duration_ms())
        .collect();
    assert_eq!(durations, [40, 250, 100]);
    for (frame, x, color) in [
        ("F0", 0u32, Color::rgb(10, 0, 0)),
        ("F1", 1u32, Color::rgb(0, 10, 0)),
        ("F2", 2u32, Color::rgb(0, 0, 10)),
    ] {
        assert_eq!(
            reopened.cel("L1", frame).unwrap().image().get_pixel(x, 0),
            Some(color),
            "frame {frame} pixel changed"
        );
    }
}

// ---- Stage 1 size limits  ------------------------------------------

#[test]
fn layer_groups_round_trip_through_pxproj() {
    let mut doc = rich_document();
    doc.add_layer(
        Layer::new_group("G1", "Group")
            .unwrap()
            .with_visible(false)
            .with_opacity(128),
    )
    .unwrap();
    doc.set_layer_group("L2", Some("G1")).unwrap();

    let reopened = from_bytes(&to_bytes(&doc).unwrap()).unwrap();
    assert_same(&doc, &reopened);
    assert!(reopened.layer("G1").unwrap().is_group());
    assert_eq!(
        reopened.layer("L2").unwrap().group().map(String::as_str),
        Some("G1")
    );
    assert_eq!(
        reopened.layer_effective("L2"),
        doc.layer_effective("L2"),
        "effective group props changed"
    );
}

#[test]
fn canvas_1024_single_layer_round_trips() {
    let mut doc = Document::new(Size2::new(1024, 1024), "big").unwrap();
    doc.add_frame(Frame::new("F0").unwrap().with_duration_ms(100))
        .unwrap();
    doc.add_layer(Layer::new("L1", "BG").unwrap()).unwrap();
    doc.add_cel(
        Cel::new(
            "C0",
            "L1",
            "F0",
            Image::filled(1024, 1024, Color::rgb(7, 8, 9)).unwrap(),
        )
        .unwrap(),
    )
    .unwrap();

    let reopened = from_bytes(&to_bytes(&doc).unwrap()).unwrap();
    assert_same(&doc, &reopened);
}

/// The full 1024² × 64-layer target (≈256 MiB of cel data). Kept `#[ignore]`
/// because the default test run must stay small; run explicitly:
/// `cargo test -p pixel-io --test roundtrip -- --ignored full_1024_64`.
#[test]
#[ignore = "256 MiB fixture; run explicitly for the size evidence"]
fn full_1024_64_layer_round_trip() {
    let mut doc = Document::new(Size2::new(1024, 1024), "max").unwrap();
    doc.add_frame(Frame::new("F0").unwrap().with_duration_ms(100))
        .unwrap();
    for layer in 0..64u32 {
        let id = format!("L{}", layer + 1);
        doc.add_layer(Layer::new(id.clone(), format!("Layer {}", layer + 1)).unwrap())
            .unwrap();
        doc.add_cel(
            Cel::new(
                format!("C{}", layer + 1),
                id,
                "F0",
                Image::filled(1024, 1024, Color::rgba(layer as u8, 0, 255, 255)).unwrap(),
            )
            .unwrap(),
        )
        .unwrap();
    }

    let bytes = to_bytes(&doc).unwrap();
    let reopened = from_bytes(&bytes).unwrap();
    assert_same(&doc, &reopened);
    assert_eq!(reopened.layers().len(), 64);
    assert_eq!(reopened.cels().len(), 64);
}

#[test]
fn linked_cels_round_trip_and_keep_sharing() {
    let red = Color::rgb(255, 0, 0);
    let blue = Color::rgb(0, 0, 255);
    let mut editor = Editor::new(rich_document());
    editor
        .dispatch(Edit::CelPaintPixels {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            points: vec![(1, 1)],
            color: red,
        })
        .unwrap();
    editor
        .dispatch(Edit::CelLink {
            layer: "L1".to_string(),
            frame: "F1".to_string(),
            target_layer: "L1".to_string(),
            target_frame: "F0".to_string(),
        })
        .unwrap();

    let bytes = to_bytes(editor.document()).unwrap();
    let reopened = from_bytes(&bytes).unwrap();
    assert_same(editor.document(), &reopened);
    assert_eq!(reopened.hash(), editor.document().hash());
    assert_eq!(
        reopened.cel("L1", "F1").unwrap().link_group(),
        reopened.cel("L1", "F0").unwrap().link_group()
    );
    assert_eq!(
        reopened.cel_image("L1", "F1").unwrap().get_pixel(1, 1),
        Some(red)
    );

    // Editing the reopened project still edits both frames, and a second
    // save/open keeps the link.
    let mut editor = Editor::new(reopened);
    editor
        .dispatch(Edit::CelPaintPixels {
            layer: "L1".to_string(),
            frame: "F1".to_string(),
            points: vec![(2, 2)],
            color: blue,
        })
        .unwrap();
    assert_eq!(
        editor
            .document()
            .cel_image("L1", "F0")
            .unwrap()
            .get_pixel(2, 2),
        Some(blue)
    );
    let reopened = from_bytes(&to_bytes(editor.document()).unwrap()).unwrap();
    assert_same(editor.document(), &reopened);
}
