//! `.pxproj` project format tests: round-trip, corrupt samples, atomic save.

use std::collections::BTreeMap;
use std::fs;
use std::io::{Cursor, Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};

use pixel_core::document::INITIAL_REVISION;
use pixel_core::{
    Cel, Color, Document, Edit, Editor, Frame, IVec2, Image, Layer, Palette, Size2, Tag,
    TagDirection,
};
use pixel_io::limits::{
    MAX_ENTRY_BYTES, MAX_MANIFEST_BYTES, MAX_PALETTE_BYTES, MAX_PNG_DIM, MAX_PNG_INPUT_BYTES,
    MAX_ZIP_ENTRIES,
};
use pixel_io::{
    decode_png_any_to_rgba8, decode_rgba8, encode_rgba8, from_bytes, open, save, to_bytes,
    PxprojError,
};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

static COUNTER: AtomicUsize = AtomicUsize::new(0);

fn temp_dir() -> PathBuf {
    let n = COUNTER.fetch_add(1, Ordering::SeqCst);
    let dir = std::env::temp_dir().join(format!("pxio_test_{}_{}", std::process::id(), n));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn build_doc() -> Document {
    let mut doc = Document::new(Size2::new(4, 4), "hero").unwrap();
    doc.add_layer(Layer::new("L1", "BG").unwrap()).unwrap();
    doc.add_layer(Layer::new("L2", "Body").unwrap()).unwrap();
    doc.add_frame(Frame::new("F0").unwrap().with_duration_ms(100))
        .unwrap();
    doc.add_frame(Frame::new("F1").unwrap().with_duration_ms(200))
        .unwrap();

    let mut img = Image::transparent(4, 4).unwrap();
    img.set_pixel(0, 0, Color::rgba(10, 20, 30, 128)).unwrap();
    img.set_pixel(1, 1, Color::rgba(200, 0, 0, 255)).unwrap();
    doc.add_cel(Cel::new("C0", "L1", "F0", img).unwrap())
        .unwrap();

    let img2 = Image::transparent(4, 4).unwrap();
    doc.add_cel(
        Cel::new("C1", "L2", "F0", img2)
            .unwrap()
            .with_offset(IVec2::new(1, 0)),
    )
    .unwrap();

    doc.set_palette(
        Palette::new(vec![
            Color::rgba(0, 0, 0, 0),
            Color::rgba(255, 0, 0, 255),
            Color::rgba(0, 255, 0, 255),
        ])
        .unwrap(),
    )
    .unwrap();
    doc
}

#[test]
fn cleared_palette_metadata_does_not_resurrect_from_extras() {
    let mut doc = build_doc();
    let colors = doc.palette().colors().to_vec();
    doc.set_palette(Palette::with_meta(colors.clone(), Some("Demo".into()), Some(8)).unwrap())
        .unwrap();
    doc.set_palette_extras(Some(
        r#"{"name":"Demo","columns":8,"futurePalette":{"keep":true}}"#.to_string(),
    ));
    doc.set_palette(Palette::with_meta(colors, None, None).unwrap())
        .unwrap();

    let palette = palette_of(&to_bytes(&doc).unwrap());
    assert!(palette.get("name").is_none(), "cleared name resurrected");
    assert!(
        palette.get("columns").is_none(),
        "cleared columns resurrected"
    );
    assert_eq!(palette["futurePalette"], serde_json::json!({"keep": true}));
}

#[test]
fn palette_metadata_round_trips() {
    let mut doc = build_doc();
    let colors = doc.palette().colors().to_vec();
    doc.set_palette(Palette::with_meta(colors, Some("Demo".into()), Some(8)).unwrap())
        .unwrap();
    let bytes = to_bytes(&doc).unwrap();
    let palette = palette_of(&bytes);
    assert_eq!(palette["name"], "Demo");
    assert_eq!(palette["columns"], 8);

    let reopened = from_bytes(&bytes).unwrap();
    assert_eq!(reopened.palette().name(), Some("Demo"));
    assert_eq!(reopened.palette().columns(), Some(8));
    assert_eq!(reopened.hash(), doc.hash());
}

#[test]
fn project_round_trip_hash_is_stable() {
    let doc = build_doc();
    let dir = temp_dir();
    let path = dir.join("hero.pxproj");

    save(&doc, &path).unwrap();
    let loaded = open(&path).unwrap();
    assert_eq!(loaded.hash(), doc.hash());

    // save -> load -> save must be hash-stable
    let path2 = dir.join("hero2.pxproj");
    save(&loaded, &path2).unwrap();
    let loaded2 = open(&path2).unwrap();
    assert_eq!(loaded2.hash(), doc.hash());
}

#[test]
fn round_trip_preserves_pixels_and_alpha() {
    let doc = build_doc();
    let loaded = from_bytes(&to_bytes(&doc).unwrap()).unwrap();

    let cel = loaded.cel("L1", "F0").unwrap();
    assert_eq!(
        cel.image().get_pixel(0, 0),
        Some(Color::rgba(10, 20, 30, 128))
    );
    assert_eq!(
        cel.image().get_pixel(1, 1),
        Some(Color::rgba(200, 0, 0, 255))
    );

    // offset, frames, palette
    let cel2 = loaded.cel("L2", "F0").unwrap();
    assert_eq!(cel2.offset(), IVec2::new(1, 0));
    assert_eq!(loaded.frames().len(), 2);
    assert_eq!(loaded.frames()[1].duration_ms(), 200);
    assert_eq!(loaded.palette().len(), 3);
}

#[test]
fn save_failure_leaves_existing_path_untouched() {
    let doc = build_doc();
    let dir = temp_dir();
    let path = dir.join("hero.pxproj");

    // A directory at the target path makes the final rename fail; the temp
    // file must be removed and the path left as it was.
    fs::create_dir(&path).unwrap();
    let result = save(&doc, &path);
    assert!(matches!(result, Err(PxprojError::IO(_))));
    assert!(path.is_dir());

    let entries: Vec<_> = fs::read_dir(&dir).unwrap().map(|e| e.unwrap()).collect();
    assert_eq!(entries.len(), 1, "the temp file must be cleaned up");
}

#[test]
fn save_replaces_an_existing_project() {
    let dir = temp_dir();
    let path = dir.join("hero.pxproj");
    let doc_a = build_doc();
    let mut doc_b = build_doc();
    doc_b.add_layer(Layer::new("L3", "Extra").unwrap()).unwrap();

    save(&doc_a, &path).unwrap();
    save(&doc_b, &path).unwrap();

    let loaded = open(&path).unwrap();
    assert_eq!(loaded.hash(), doc_b.hash());
}

#[test]
fn concurrent_saves_do_not_corrupt_the_target() {
    let dir = temp_dir();
    let path = dir.join("hero.pxproj");
    let doc_a = build_doc();
    let mut doc_b = build_doc();
    doc_b.add_layer(Layer::new("L3", "Extra").unwrap()).unwrap();
    let (hash_a, hash_b) = (doc_a.hash(), doc_b.hash());

    let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
    // All saves are expected to succeed here; a spurious Windows sharing
    // violation under AV would be a real-machine concern when antivirus software is involved, not a logic bug.
    let path_a = path.clone();
    let path_b = path.clone();
    let barrier_a = barrier.clone();
    let t1 = std::thread::spawn(move || {
        barrier_a.wait();
        for _ in 0..8 {
            save(&doc_a, &path_a).unwrap();
        }
    });
    let barrier_b = barrier.clone();
    let t2 = std::thread::spawn(move || {
        barrier_b.wait();
        for _ in 0..8 {
            save(&doc_b, &path_b).unwrap();
        }
    });
    t1.join().unwrap();
    t2.join().unwrap();

    let loaded = open(&path).unwrap();
    assert!(loaded.hash() == hash_a || loaded.hash() == hash_b);
    let entries: Vec<_> = fs::read_dir(&dir).unwrap().map(|e| e.unwrap()).collect();
    assert_eq!(
        entries.len(),
        1,
        "concurrent saves must not leave temp files"
    );
}

// ---- corrupt samples -------------------------------------------------------

fn build_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let cursor = Cursor::new(Vec::new());
    let mut w = ZipWriter::new(cursor);
    let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    for (name, data) in entries {
        w.start_file(*name, opts).unwrap();
        w.write_all(data).unwrap();
    }
    w.finish().unwrap().into_inner()
}

const CANVAS_4: &str = r#"{"width":4,"height":4}"#;
const LAYER_L1: &str = r#"{"id":"L1","name":"BG","visible":true,"locked":false,"opacity":255}"#;
const FRAME_F0: &str = r#"{"id":"F0","durationMs":100}"#;
const CEL_C0: &str =
    r#"{"id":"C0","layer":"L1","frame":"F0","offset":[0,0],"image":"cels/L1_0.png"}"#;
const PALETTE_OK: &str = r##"{"colors":["#00000000","#ff0000ff"]}"##;

fn manifest_json(
    schema: u32,
    color_mode: &str,
    canvas: &str,
    layers: &str,
    frames: &str,
    cels: &str,
) -> String {
    format!(
        r#"{{"schemaVersion":{schema},"name":"hero","canvas":{canvas},"colorMode":"{color_mode}","layers":[{layers}],"frames":[{frames}],"cels":[{cels}],"palette":"palette.json"}}"#
    )
}

fn valid_cel_png() -> Vec<u8> {
    encode_rgba8(4, 4, &[0u8; 64]).unwrap()
}

fn zip_with(manifest: &str, palette: Option<&str>, cel: Option<(&str, &[u8])>) -> Vec<u8> {
    let mut entries: Vec<(&str, &[u8])> = vec![("manifest.json", manifest.as_bytes())];
    if let Some(p) = palette {
        entries.push(("palette.json", p.as_bytes()));
    }
    if let Some((name, data)) = cel {
        entries.push((name, data));
    }
    build_zip(&entries)
}

fn valid_manifest() -> String {
    manifest_json(
        pixel_io::manifest::SCHEMA_VERSION,
        "rgba8",
        CANVAS_4,
        LAYER_L1,
        FRAME_F0,
        CEL_C0,
    )
}

#[test]
fn valid_project_loads() {
    let data = zip_with(
        &valid_manifest(),
        Some(PALETTE_OK),
        Some(("cels/L1_0.png", &valid_cel_png())),
    );
    let doc = from_bytes(&data).unwrap();
    assert_eq!(doc.name(), "hero");
    assert_eq!(doc.layers().len(), 1);
    assert_eq!(doc.frames().len(), 1);
    assert_eq!(doc.cels().len(), 1);
}

#[test]
fn missing_manifest_is_io() {
    let data = build_zip(&[("palette.json", PALETTE_OK.as_bytes())]);
    assert!(matches!(from_bytes(&data), Err(PxprojError::IO(_))));
}

#[test]
fn unreadable_zip_is_io() {
    assert!(matches!(from_bytes(&[0, 1, 2, 3]), Err(PxprojError::IO(_))));
}

#[test]
fn bad_manifest_json_is_invalid_argument() {
    let data = zip_with("{not json", Some(PALETTE_OK), None);
    assert!(matches!(
        from_bytes(&data),
        Err(PxprojError::InvalidArgument(_))
    ));
}

#[test]
fn bad_palette_json_is_invalid_argument() {
    let data = zip_with(&valid_manifest(), Some("{bad"), None);
    assert!(matches!(
        from_bytes(&data),
        Err(PxprojError::InvalidArgument(_))
    ));
}

#[test]
fn future_schema_version_is_rejected() {
    let m = manifest_json(
        pixel_io::manifest::SCHEMA_VERSION + 1,
        "rgba8",
        CANVAS_4,
        LAYER_L1,
        FRAME_F0,
        CEL_C0,
    );
    let data = zip_with(&m, Some(PALETTE_OK), None);
    assert_invalid_argument_with(&data, "future schema", "newer than this build");
}

#[test]
fn unregistered_schema_version_is_rejected() {
    // Version 0 is rejected like every non-current schema version.
    let m = manifest_json(0, "rgba8", CANVAS_4, LAYER_L1, FRAME_F0, CEL_C0);
    let data = zip_with(&m, Some(PALETTE_OK), None);
    assert_invalid_argument_with(&data, "version 0", "unsupported schemaVersion 0");
}

#[test]
fn old_schema_version_is_rejected() {
    for version in 1..pixel_io::manifest::SCHEMA_VERSION {
        let m = manifest_json(version, "rgba8", CANVAS_4, LAYER_L1, FRAME_F0, CEL_C0);
        let data = zip_with(
            &m,
            Some(PALETTE_OK),
            Some(("cels/L1_0.png", &valid_cel_png())),
        );
        assert_invalid_argument_with(&data, "old schema", "older development schema");
    }
}
#[test]
fn wrong_color_mode_is_invalid_argument() {
    let m = manifest_json(
        pixel_io::manifest::SCHEMA_VERSION,
        "indexed",
        CANVAS_4,
        LAYER_L1,
        FRAME_F0,
        CEL_C0,
    );
    let data = zip_with(&m, Some(PALETTE_OK), None);
    assert!(matches!(
        from_bytes(&data),
        Err(PxprojError::InvalidArgument(_))
    ));
}

#[test]
fn duplicate_layer_id_is_invalid_argument() {
    let layers = format!("{LAYER_L1},{LAYER_L1}");
    let m = manifest_json(
        pixel_io::manifest::SCHEMA_VERSION,
        "rgba8",
        CANVAS_4,
        &layers,
        FRAME_F0,
        CEL_C0,
    );
    let data = zip_with(&m, Some(PALETTE_OK), None);
    assert!(matches!(
        from_bytes(&data),
        Err(PxprojError::InvalidArgument(_))
    ));
}

#[test]
fn cel_referencing_unknown_layer_is_invalid_argument() {
    let cel = r#"{"id":"C0","layer":"L9","frame":"F0","offset":[0,0],"image":"cels/L9_0.png"}"#;
    let m = manifest_json(
        pixel_io::manifest::SCHEMA_VERSION,
        "rgba8",
        CANVAS_4,
        LAYER_L1,
        FRAME_F0,
        cel,
    );
    let data = zip_with(
        &m,
        Some(PALETTE_OK),
        Some(("cels/L9_0.png", &valid_cel_png())),
    );
    assert!(matches!(
        from_bytes(&data),
        Err(PxprojError::InvalidArgument(_))
    ));
}

#[test]
fn cel_referencing_unknown_frame_is_invalid_argument() {
    let cel = r#"{"id":"C0","layer":"L1","frame":"F9","offset":[0,0],"image":"cels/L1_0.png"}"#;
    let m = manifest_json(
        pixel_io::manifest::SCHEMA_VERSION,
        "rgba8",
        CANVAS_4,
        LAYER_L1,
        FRAME_F0,
        cel,
    );
    let data = zip_with(
        &m,
        Some(PALETTE_OK),
        Some(("cels/L1_0.png", &valid_cel_png())),
    );
    assert!(matches!(
        from_bytes(&data),
        Err(PxprojError::InvalidArgument(_))
    ));
}

#[test]
fn cel_image_may_differ_from_canvas_size() {
    // Cels are free-sized (Aseprite model): a 3x4 cel in a 4x4 canvas is valid.
    let small = encode_rgba8(3, 4, &[0u8; 48]).unwrap();
    let data = zip_with(
        &valid_manifest(),
        Some(PALETTE_OK),
        Some(("cels/L1_0.png", &small)),
    );
    let doc = from_bytes(&data).unwrap();
    let cel = doc.cel("L1", "F0").unwrap();
    assert_eq!((cel.image().width(), cel.image().height()), (3, 4));
}

#[test]
fn round_trip_preserves_a_cel_larger_than_the_canvas() {
    let big = encode_rgba8(6, 4, &[7u8; 6 * 4 * 4]).unwrap();
    let data = zip_with(
        &valid_manifest(),
        Some(PALETTE_OK),
        Some(("cels/L1_0.png", &big)),
    );
    let doc = from_bytes(&data).unwrap();
    let cel = doc.cel("L1", "F0").unwrap();
    assert_eq!((cel.image().width(), cel.image().height()), (6, 4));

    let bytes = to_bytes(&doc).unwrap();
    let again = from_bytes(&bytes).unwrap();
    assert_eq!(
        again.hash(),
        doc.hash(),
        "round-trip must preserve cel geometry"
    );
}

#[test]
fn corrupt_cel_png_is_io() {
    let data = zip_with(
        &valid_manifest(),
        Some(PALETTE_OK),
        Some(("cels/L1_0.png", b"not a png")),
    );
    assert!(matches!(from_bytes(&data), Err(PxprojError::IO(_))));
}

#[test]
fn non_rgba_cel_png_is_invalid_argument() {
    let rgb = encode_rgb_png(4, 4, &[0u8; 48]);
    let data = zip_with(
        &valid_manifest(),
        Some(PALETTE_OK),
        Some(("cels/L1_0.png", &rgb)),
    );
    assert!(matches!(
        from_bytes(&data),
        Err(PxprojError::InvalidArgument(_))
    ));
}

#[test]
fn missing_palette_is_invalid_argument() {
    let data = zip_with(
        &valid_manifest(),
        None,
        Some(("cels/L1_0.png", &valid_cel_png())),
    );
    assert!(matches!(
        from_bytes(&data),
        Err(PxprojError::InvalidArgument(_))
    ));
}

#[test]
fn canvas_out_of_bounds_is_invalid_argument() {
    for bad in [r#"{"width":0,"height":4}"#, r#"{"width":1025,"height":4}"#] {
        let m = manifest_json(
            pixel_io::manifest::SCHEMA_VERSION,
            "rgba8",
            bad,
            LAYER_L1,
            FRAME_F0,
            CEL_C0,
        );
        let data = zip_with(&m, Some(PALETTE_OK), None);
        assert!(
            matches!(from_bytes(&data), Err(PxprojError::InvalidArgument(_))),
            "canvas {bad} should be rejected"
        );
    }
}

#[test]
fn png_roundtrip_is_lossless_and_deterministic() {
    let rgba: Vec<u8> = (0..(4 * 4 * 4)).map(|i| i as u8).collect();
    let encoded = encode_rgba8(4, 4, &rgba).unwrap();
    let encoded2 = encode_rgba8(4, 4, &rgba).unwrap();
    assert_eq!(encoded, encoded2);

    let (w, h, decoded) = decode_rgba8(&encoded).unwrap();
    assert_eq!((w, h), (4, 4));
    assert_eq!(decoded, rgba);
}

fn encode_gray_png(width: u32, height: u32, gray: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut enc = png::Encoder::new(&mut out, width, height);
    enc.set_color(png::ColorType::Grayscale);
    enc.set_depth(png::BitDepth::Eight);
    let mut w = enc.write_header().unwrap();
    w.write_image_data(gray).unwrap();
    w.finish().unwrap();
    out
}

#[test]
fn permissive_png_decode_expands_rgb_and_gray() {
    let rgb = encode_rgb_png(2, 2, &[255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255]);
    let (w, h, rgba) = decode_png_any_to_rgba8(&rgb).unwrap();
    assert_eq!((w, h), (2, 2));
    assert_eq!(&rgba[0..4], &[255, 0, 0, 255]);
    assert_eq!(&rgba[12..16], &[255, 255, 255, 255]);

    let gray = encode_gray_png(2, 1, &[10, 200]);
    let (w, h, rgba) = decode_png_any_to_rgba8(&gray).unwrap();
    assert_eq!((w, h), (2, 1));
    assert_eq!(&rgba[0..4], &[10, 10, 10, 255]);
    assert_eq!(&rgba[4..8], &[200, 200, 200, 255]);
}

fn encode_rgb_png(width: u32, height: u32, rgb: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut enc = png::Encoder::new(&mut out, width, height);
    enc.set_color(png::ColorType::Rgb);
    enc.set_depth(png::BitDepth::Eight);
    let mut w = enc.write_header().unwrap();
    w.write_image_data(rgb).unwrap();
    w.finish().unwrap();
    out
}

// ---- resource limits ------------------------------------------------------

fn assert_invalid_argument(data: &[u8], what: &str) {
    assert!(
        matches!(from_bytes(data), Err(PxprojError::InvalidArgument(_))),
        "{what}: expected InvalidArgument"
    );
}

/// Assert the error kind and that the message names the violated limit, so a
/// test cannot pass because of an earlier, unrelated rejection.
fn assert_invalid_argument_with(data: &[u8], what: &str, needle: &str) {
    match from_bytes(data) {
        Err(PxprojError::InvalidArgument(message)) => {
            assert!(
                message.contains(needle),
                "{what}: unexpected message {message:?}"
            );
        }
        Err(_) => panic!("{what}: expected InvalidArgument"),
        Ok(_) => panic!("{what}: expected an error"),
    }
}

#[test]
fn too_many_zip_entries_is_rejected() {
    let names: Vec<String> = (0..=MAX_ZIP_ENTRIES)
        .map(|i| format!("pad/{i}.bin"))
        .collect();
    let entries: Vec<(&str, &[u8])> = names.iter().map(|n| (n.as_str(), &[][..])).collect();
    let data = build_zip(&entries);
    let message = format!("over the {MAX_ZIP_ENTRIES}-entry limit");
    assert_invalid_argument_with(&data, "entry flood", &message);
}

#[test]
fn duplicate_name_entry_flood_is_rejected_before_parsing() {
    // Duplicate names collapse to one parsed entry, so only the declared
    // central-directory count can catch this flood. The `zip` writer refuses
    // duplicates, so build unique equal-length names and rewrite them.
    let names: Vec<String> = (0..=MAX_ZIP_ENTRIES)
        .map(|i| format!("p{i:04}.bin"))
        .collect();
    let entries: Vec<(&str, &[u8])> = names.iter().map(|n| (n.as_str(), &[][..])).collect();
    let mut data = build_zip(&entries);
    collapse_entry_names(&mut data, &names);
    let message = format!("over the {MAX_ZIP_ENTRIES}-entry limit");
    assert_invalid_argument_with(&data, "duplicate flood", &message);
}

/// Rewrite every name in `names[1..]` to `names[0]` (all have equal length), so
/// the parsed archive would see a single unique name for many records.
fn collapse_entry_names(bytes: &mut [u8], names: &[String]) {
    use std::collections::HashSet;

    let target = names[0].clone().into_bytes();
    let len = target.len();
    let sources: HashSet<&[u8]> = names[1..].iter().map(|n| n.as_bytes()).collect();
    let mut at = 0;
    while at + len <= bytes.len() {
        if sources.contains(&bytes[at..at + len]) {
            bytes[at..at + len].copy_from_slice(&target);
            at += len;
        } else {
            at += 1;
        }
    }
}

#[test]
fn duplicate_entry_names_are_rejected() {
    let names = vec!["p0000.bin".to_string(), "p0001.bin".to_string()];
    let entries: Vec<(&str, &[u8])> = names.iter().map(|n| (n.as_str(), &[][..])).collect();
    let mut data = build_zip(&entries);
    collapse_entry_names(&mut data, &names);
    assert_invalid_argument_with(&data, "duplicate names", "duplicate entry names");
}

#[test]
fn unsafe_zip_entry_names_are_rejected() {
    let png = valid_cel_png();
    for bad in [
        "../evil.png",
        "cels/../../evil.png",
        "/etc/passwd",
        "cels\\L1_0.png",
        "C:evil.png",
        "./manifest.json",
        "cels//L1_0.png",
    ] {
        let data = zip_with(&valid_manifest(), Some(PALETTE_OK), Some((bad, &png)));
        assert_invalid_argument(&data, bad);
    }
}

#[test]
fn cel_image_path_traversal_is_rejected() {
    for (bad, needle) in [
        ("../evil.png", "unsafe path segment"),
        ("/etc/passwd", "is absolute"),
        ("cels/../../evil.png", "unsafe path segment"),
    ] {
        let cel =
            format!(r#"{{"id":"C0","layer":"L1","frame":"F0","offset":[0,0],"image":"{bad}"}}"#);
        // The archive itself only holds safe entries, so the rejection must
        // come from validating the manifest's `image` field.
        let m = manifest_json(
            pixel_io::manifest::SCHEMA_VERSION,
            "rgba8",
            CANVAS_4,
            LAYER_L1,
            FRAME_F0,
            &cel,
        );
        let data = zip_with(&m, Some(PALETTE_OK), None);
        assert_invalid_argument_with(&data, bad, needle);
    }
}

#[test]
fn non_canonical_palette_entry_is_rejected() {
    let m = valid_manifest().replace(
        r#""palette":"palette.json""#,
        r#""palette":"meta/palette.json""#,
    );
    let data = zip_with(&m, Some(PALETTE_OK), None);
    assert_invalid_argument_with(&data, "non-canonical palette", "must be palette.json");
}

#[test]
fn non_canonical_cel_image_path_is_rejected() {
    let cel = r#"{"id":"C0","layer":"L1","frame":"F0","offset":[0,0],"image":"cels/other.png"}"#;
    let m = manifest_json(
        pixel_io::manifest::SCHEMA_VERSION,
        "rgba8",
        CANVAS_4,
        LAYER_L1,
        FRAME_F0,
        cel,
    );
    let data = zip_with(
        &m,
        Some(PALETTE_OK),
        Some(("cels/other.png", &valid_cel_png())),
    );
    assert_invalid_argument_with(&data, "non-canonical cel path", "must be cels/L1_0.png");
}

#[test]
fn palette_entry_path_traversal_is_rejected() {
    let m = valid_manifest().replace(
        r#""palette":"palette.json""#,
        r#""palette":"../palette.json""#,
    );
    let data = zip_with(&m, Some(PALETTE_OK), None);
    // A missing palette is already InvalidArgument, so require the name-check
    // message specifically.
    assert_invalid_argument_with(&data, "palette traversal", "unsafe path segment");
}

#[test]
fn oversized_manifest_is_rejected() {
    // Valid JSON plus trailing whitespace (which serde accepts), just over the
    // cap: only the size check can reject this.
    let valid = valid_manifest();
    let big = format!(
        "{valid}{}",
        " ".repeat(MAX_MANIFEST_BYTES as usize + 1 - valid.len())
    );
    let data = zip_with(&big, Some(PALETTE_OK), None);
    assert_invalid_argument_with(&data, "oversized manifest", "over the 1048576-byte limit");
}

#[test]
fn oversized_palette_is_rejected() {
    let big = format!(
        "{PALETTE_OK}{}",
        " ".repeat(MAX_PALETTE_BYTES as usize + 1 - PALETTE_OK.len())
    );
    let data = zip_with(&valid_manifest(), Some(big.as_str()), None);
    assert_invalid_argument_with(&data, "oversized palette", "over the 65536-byte limit");
}

#[test]
fn compressed_entry_bomb_is_rejected() {
    // One cel entry expanding to just over the per-entry cap: a few KiB on
    // disk, the shape of a ZIP bomb. It must be refused before decompression.
    let bomb = vec![0u8; MAX_ENTRY_BYTES as usize + 1];
    let data = zip_with(
        &valid_manifest(),
        Some(PALETTE_OK),
        Some(("cels/L1_0.png", &bomb)),
    );
    assert_invalid_argument(&data, "cel entry bomb");
}

// ---- PNG decode limits ----------------------------------------------------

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

/// A PNG carrying a declared size but no pixel data: enough for `read_info`,
/// so it costs nothing to build even for giant dimensions.
fn png_with_declared_size(width: u32, height: u32) -> Vec<u8> {
    let mut out = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
    let mut ihdr = Vec::new();
    ihdr.extend_from_slice(&width.to_be_bytes());
    ihdr.extend_from_slice(&height.to_be_bytes());
    ihdr.extend_from_slice(&[8, 6, 0, 0, 0]); // 8-bit RGBA, deflate, no filter, no interlace
    out.extend_from_slice(&png_chunk(b"IHDR", &ihdr));
    out.extend_from_slice(&png_chunk(b"IDAT", &[]));
    out.extend_from_slice(&png_chunk(b"IEND", &[]));
    out
}

fn assert_decode_rejects(data: &[u8], what: &str, needle: &str) {
    match decode_rgba8(data) {
        Err(PxprojError::InvalidArgument(message)) => {
            assert!(
                message.contains(needle),
                "{what}: unexpected message {message:?}"
            );
        }
        Err(_) => panic!("{what}: expected InvalidArgument"),
        Ok(_) => panic!("{what}: expected an error"),
    }
}

#[test]
fn oversized_png_dimensions_are_rejected_before_allocation() {
    for (w, h, needle) in [
        (100_000, 100_000, "1048576px"),
        (MAX_PNG_DIM + 1, 4, "1024px"),
        (4, MAX_PNG_DIM + 1, "1024px"),
    ] {
        let data = png_with_declared_size(w, h);
        assert_decode_rejects(&data, &format!("png {w}x{h}"), needle);
    }
}

#[test]
fn oversized_png_input_is_rejected() {
    let data = vec![0u8; MAX_PNG_INPUT_BYTES as usize + 1];
    assert_decode_rejects(&data, "png input", "over the 8388608-byte limit");
}

#[test]
fn maximum_cel_png_decodes() {
    let rgba = vec![7u8; 1024 * 1024 * 4];
    let png = encode_rgba8(1024, 1024, &rgba).unwrap();
    let (w, h, decoded) = decode_rgba8(&png).unwrap();
    assert_eq!((w, h), (1024, 1024));
    assert_eq!(decoded.len(), rgba.len());
    assert_eq!(&decoded[..32], &rgba[..32]);
}

#[test]
fn oversized_png_in_project_is_rejected_before_allocation() {
    // The same guard applies through the `.pxproj` path, not just the direct
    // decode call.
    let huge = png_with_declared_size(100_000, 100_000);
    let data = zip_with(
        &valid_manifest(),
        Some(PALETTE_OK),
        Some(("cels/L1_0.png", &huge)),
    );
    assert_invalid_argument_with(&data, "project png dims", "px limit");
}

// ---- unknown manifest fields ----------------------------------------------

fn palette_of(bytes: &[u8]) -> serde_json::Value {
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).unwrap();
    let mut file = archive.by_name("palette.json").unwrap();
    let mut text = String::new();
    file.read_to_string(&mut text).unwrap();
    serde_json::from_str(&text).unwrap()
}

fn manifest_of(bytes: &[u8]) -> serde_json::Value {
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).unwrap();
    let mut file = archive.by_name("manifest.json").unwrap();
    let mut text = String::new();
    file.read_to_string(&mut text).unwrap();
    serde_json::from_str(&text).unwrap()
}

#[test]
fn unknown_manifest_fields_survive_round_trip() {
    let mut manifest: serde_json::Value = serde_json::from_str(&valid_manifest()).unwrap();
    manifest["futureField"] = serde_json::json!({"nested": true});
    manifest["layers"][0]["futureLayerField"] = serde_json::json!(7);
    manifest["frames"][0]["futureFrameField"] = serde_json::json!(false);
    manifest["cels"][0]["futureCelField"] = serde_json::json!("keep");
    let m = serde_json::to_string(&manifest).unwrap();

    let data = zip_with(
        &m,
        Some(PALETTE_OK),
        Some(("cels/L1_0.png", &valid_cel_png())),
    );
    let doc = from_bytes(&data).unwrap();
    let saved = manifest_of(&to_bytes(&doc).unwrap());
    assert_eq!(saved["futureField"], serde_json::json!({"nested": true}));
    assert_eq!(saved["layers"][0]["futureLayerField"], serde_json::json!(7));
    assert_eq!(
        saved["cels"][0]["futureCelField"],
        serde_json::json!("keep")
    );

    // A second save/open cycle must keep them and keep the pixels identical.
    let doc2 = from_bytes(&to_bytes(&doc).unwrap()).unwrap();
    assert_eq!(doc2.hash(), doc.hash());
    let saved2 = manifest_of(&to_bytes(&doc2).unwrap());
    assert_eq!(saved2["futureField"], serde_json::json!({"nested": true}));
    assert_eq!(
        saved2["frames"][0]["futureFrameField"],
        serde_json::json!(false)
    );
}

#[test]
fn unknown_fields_do_not_change_known_values() {
    // Build a document, rename the layer, and confirm the save keeps the new
    // known value while restoring the captured unknown fields.
    let mut manifest: serde_json::Value = serde_json::from_str(&valid_manifest()).unwrap();
    manifest["futureField"] = serde_json::json!(1);
    let m = serde_json::to_string(&manifest).unwrap();

    let data = zip_with(
        &m,
        Some(PALETTE_OK),
        Some(("cels/L1_0.png", &valid_cel_png())),
    );
    let mut editor = pixel_core::Editor::new(from_bytes(&data).unwrap());
    editor
        .dispatch(pixel_core::Edit::LayerUpdate {
            id: "L1".to_string(),
            name: Some("renamed".to_string()),
            visible: None,
            locked: None,
            opacity: None,
        })
        .unwrap();

    let saved = manifest_of(&to_bytes(editor.document()).unwrap());
    assert_eq!(saved["layers"][0]["name"], serde_json::json!("renamed"));
    assert_eq!(saved["futureField"], serde_json::json!(1));
}

#[test]
fn duplicate_manifest_keys_are_rejected() {
    // The strict JSON parse runs before version routing, so a duplicated
    // known key is an error rather than a silent last-wins.
    // Current-version files take the strict typed parse.
    let m = manifest_json(
        pixel_io::manifest::SCHEMA_VERSION,
        "rgba8",
        CANVAS_4,
        LAYER_L1,
        FRAME_F0,
        CEL_C0,
    )
    .replace(r#""name":"hero""#, r#""name":"hero","name":"dup""#);
    let data = zip_with(&m, Some(PALETTE_OK), None);
    assert_invalid_argument(&data, "duplicate manifest key");
}

#[test]
fn deleted_entry_unknown_fields_are_not_reused() {
    // L1 + L2, where L2 carries an unknown field. Delete L2, add a layer: the
    // new layer must not reuse L2's id (and therefore must not inherit the
    // preserved field).
    let mut manifest: serde_json::Value = serde_json::from_str(&valid_manifest()).unwrap();
    let mut l2 = manifest["layers"][0].clone();
    l2["id"] = serde_json::json!("L2");
    l2["name"] = serde_json::json!("Top");
    l2["futureLayerField"] = serde_json::json!(9);
    manifest["layers"].as_array_mut().unwrap().push(l2);
    let m = serde_json::to_string(&manifest).unwrap();

    let data = zip_with(
        &m,
        Some(PALETTE_OK),
        Some(("cels/L1_0.png", &valid_cel_png())),
    );
    let mut editor = pixel_core::Editor::new(from_bytes(&data).unwrap());
    editor
        .dispatch(pixel_core::Edit::LayerRemove {
            id: "L2".to_string(),
        })
        .unwrap();
    editor
        .dispatch(pixel_core::Edit::LayerAdd {
            id: None,
            name: None,
            index: None,
        })
        .unwrap();

    let saved = manifest_of(&to_bytes(editor.document()).unwrap());
    let layers = saved["layers"].as_array().unwrap();
    assert_eq!(layers.len(), 2);
    let added = layers
        .iter()
        .find(|layer| layer["id"] == serde_json::json!("L3"))
        .expect("the new layer must get L3, not the deleted L2");
    assert!(added.get("futureLayerField").is_none());
}

// ---- schema version gate ------------------------------------------------

#[test]
fn duplicate_schema_version_cannot_route_past_the_gate() {
    // Declares a future version first, then an old one: last-wins would open it.
    let m = format!(
        r#"{{"schemaVersion":10,"schemaVersion":1,"name":"hero","canvas":{CANVAS_4},"colorMode":"rgba8","layers":[{LAYER_L1}],"frames":[{FRAME_F0}],"cels":[{CEL_C0}],"palette":"palette.json"}}"#
    );
    let data = zip_with(&m, Some(PALETTE_OK), None);
    assert_invalid_argument_with(&data, "duplicate schemaVersion", "duplicate field");
}

#[test]
fn duplicate_nested_manifest_key_is_rejected() {
    // The duplicate sits inside an unknown field, where the typed manifest
    // ignores it and only the strict JSON visitor can catch it.
    let m = valid_manifest().replace(
        r#""schemaVersion":10,"#,
        r#""future":{"a":1,"a":2},"schemaVersion":10,"#,
    );
    let data = zip_with(&m, Some(PALETTE_OK), None);
    assert_invalid_argument_with(&data, "duplicate nested key", "duplicate field");
}

#[test]
fn invalid_schema_version_values_are_rejected() {
    let cases = [
        (r#""2""#, "invalid schemaVersion"),
        ("2.0", "invalid schemaVersion"),
        ("-1", "invalid schemaVersion"),
        ("4294967296", "unsupported schemaVersion"),
    ];
    for (raw, needle) in cases {
        let m = valid_manifest().replace(
            r#""schemaVersion":10"#,
            &format!(r#""schemaVersion":{raw}"#),
        );
        let data = zip_with(&m, Some(PALETTE_OK), None);
        assert_invalid_argument_with(&data, raw, needle);
    }

    let missing = valid_manifest().replace(r#""schemaVersion":10,"#, "");
    let data = zip_with(&missing, Some(PALETTE_OK), None);
    assert_invalid_argument_with(&data, "missing version", "missing schemaVersion");
}

#[cfg(unix)]
#[test]
fn save_preserves_existing_permissions() {
    use std::os::unix::fs::PermissionsExt;

    let dir = temp_dir();
    let path = dir.join("hero.pxproj");
    let doc = build_doc();
    save(&doc, &path).unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();

    // A replace must not widen the file back to the umask default.
    save(&doc, &path).unwrap();
    let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode, 0o600);
}

// ---- background color -----------------------------------------------------

#[test]
fn background_color_round_trips() {
    let mut doc = build_doc();
    doc.set_background_color(Color::rgb(10, 20, 30));

    let loaded = from_bytes(&to_bytes(&doc).unwrap()).unwrap();
    assert_eq!(loaded.background_color(), Color::rgb(10, 20, 30));
    assert_eq!(loaded.hash(), doc.hash());
    assert_eq!(
        loaded.revision(),
        INITIAL_REVISION,
        "loading a saved background is not an edit"
    );

    let saved = manifest_of(&to_bytes(&doc).unwrap());
    assert_eq!(saved["backgroundColor"], serde_json::json!("#0a141eff"));
}

#[test]
fn manifest_without_background_defaults_to_white() {
    // The current schema requires no backgroundColor; the default fills it.
    let data = zip_with(
        &valid_manifest(),
        Some(PALETTE_OK),
        Some(("cels/L1_0.png", &valid_cel_png())),
    );
    let doc = from_bytes(&data).unwrap();
    assert_eq!(doc.background_color(), Color::rgb(255, 255, 255));

    let saved = manifest_of(&to_bytes(&doc).unwrap());
    assert_eq!(saved["backgroundColor"], serde_json::json!("#ffffffff"));
}

#[test]
fn transparent_background_round_trips() {
    let mut doc = build_doc();
    doc.set_background_color(Color::rgba(17, 34, 51, 0));

    let loaded = from_bytes(&to_bytes(&doc).unwrap()).unwrap();
    assert_eq!(loaded.background_color(), Color::rgba(17, 34, 51, 0));
    assert_eq!(
        manifest_of(&to_bytes(&doc).unwrap())["backgroundColor"],
        serde_json::json!("#11223300")
    );
}

#[test]
fn current_schema_without_background_defaults_to_white() {
    // Omitted backgroundColor takes the default.
    let m = manifest_json(
        pixel_io::manifest::SCHEMA_VERSION,
        "rgba8",
        CANVAS_4,
        LAYER_L1,
        FRAME_F0,
        CEL_C0,
    );
    let data = zip_with(
        &m,
        Some(PALETTE_OK),
        Some(("cels/L1_0.png", &valid_cel_png())),
    );
    let doc = from_bytes(&data).unwrap();
    assert_eq!(doc.background_color(), Color::rgb(255, 255, 255));
}

#[test]
fn invalid_background_hex_is_rejected() {
    for bad in ["", "#123", "#zzzzzzzz"] {
        let m = manifest_json(
            pixel_io::manifest::SCHEMA_VERSION,
            "rgba8",
            CANVAS_4,
            LAYER_L1,
            FRAME_F0,
            CEL_C0,
        )
        .replace(
            r#""colorMode":"rgba8""#,
            &format!(r#""backgroundColor":"{bad}","colorMode":"rgba8""#),
        );
        let data = zip_with(&m, Some(PALETTE_OK), None);
        assert_invalid_argument(&data, bad);
    }
}

#[test]
fn default_background_hex_matches_core_color() {
    // The model default and the manifest default must not drift apart.
    assert_eq!(
        pixel_io::manifest::DEFAULT_BACKGROUND_HEX,
        pixel_io::color_to_hex(pixel_core::document::DEFAULT_BACKGROUND_COLOR)
    );
}

#[test]
fn unknown_palette_fields_survive_round_trip() {
    let palette = r##"{"colors":["#00000000"],"futurePalette":{"keep":true}}"##;
    let data = zip_with(
        &valid_manifest(),
        Some(palette),
        Some(("cels/L1_0.png", &valid_cel_png())),
    );
    let mut editor = pixel_core::Editor::new(from_bytes(&data).unwrap());
    editor
        .dispatch(pixel_core::Edit::PaletteSet {
            index: 0,
            color: Color::rgb(1, 2, 3),
        })
        .unwrap();

    let saved = to_bytes(editor.document()).unwrap();
    let palette = palette_of(&saved);
    assert_eq!(palette["futurePalette"], serde_json::json!({"keep": true}));
    assert_eq!(palette["colors"][0], serde_json::json!("#010203ff"));
}

#[test]
fn layer_color_round_trips_and_defaults_to_none() {
    let mut doc = build_doc();
    doc.set_layer_color("L1", Some(4)).unwrap();
    let bytes = to_bytes(&doc).unwrap();
    let manifest = manifest_of(&bytes);
    let layer = manifest["layers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|layer| layer["id"] == "L1")
        .unwrap();
    assert_eq!(layer["color"], serde_json::json!(4));

    let loaded = from_bytes(&bytes).unwrap();
    assert_eq!(loaded.layer("L1").unwrap().color(), Some(4));
    assert_eq!(loaded.layer("L2").unwrap().color(), None);

    let mut plain = build_doc();
    plain.set_layer_color("L1", None).unwrap();
    let manifest = manifest_of(&to_bytes(&plain).unwrap());
    let layer = manifest["layers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|layer| layer["id"] == "L1")
        .unwrap();
    assert!(layer.get("color").is_none());
}

#[test]
fn layer_blend_round_trips_and_defaults_to_normal() {
    let mut doc = build_doc();
    doc.set_layer_blend("L1", pixel_core::BlendMode::Multiply)
        .unwrap();
    let bytes = to_bytes(&doc).unwrap();
    let manifest = manifest_of(&bytes);
    let layer = manifest["layers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|layer| layer["id"] == "L1")
        .unwrap();
    assert_eq!(layer["blend"], serde_json::json!("multiply"));
    let loaded = from_bytes(&bytes).unwrap();
    assert_eq!(
        loaded.layer("L1").unwrap().blend(),
        pixel_core::BlendMode::Multiply
    );
    assert_eq!(
        loaded.layer("L2").unwrap().blend(),
        pixel_core::BlendMode::Normal
    );

    let manifest = manifest_of(&to_bytes(&build_doc()).unwrap());
    let layer = manifest["layers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|layer| layer["id"] == "L1")
        .unwrap();
    assert!(layer.get("blend").is_none());
}

// ---- layer groups -------------------------------------------------------

const GROUP_G1: &str =
    r#"{"id":"G1","name":"Group","visible":true,"locked":false,"opacity":255,"isGroup":true}"#;
const LAYER_L1_IN_G1: &str =
    r#"{"id":"L1","name":"BG","visible":true,"locked":false,"opacity":255,"group":"G1"}"#;

#[test]
fn layer_without_group_fields_loads_with_defaults() {
    let m = manifest_json(
        pixel_io::manifest::SCHEMA_VERSION,
        "rgba8",
        CANVAS_4,
        LAYER_L1,
        FRAME_F0,
        CEL_C0,
    );
    let data = zip_with(
        &m,
        Some(PALETTE_OK),
        Some(("cels/L1_0.png", &valid_cel_png())),
    );
    let doc = from_bytes(&data).unwrap();
    let layer = doc.layer("L1").unwrap();
    assert!(!layer.is_group());
    assert_eq!(layer.group(), None);

    let saved = to_bytes(&doc).unwrap();
    let manifest = manifest_of(&saved);
    assert_eq!(
        manifest["schemaVersion"],
        serde_json::json!(pixel_io::manifest::SCHEMA_VERSION)
    );
    assert_eq!(manifest["layers"][0]["isGroup"], serde_json::json!(false));
    assert_eq!(manifest["layers"][0]["group"], serde_json::Value::Null);
    assert!(from_bytes(&saved).is_ok());
}

#[test]
fn group_links_load_even_when_the_child_precedes_the_group() {
    let layers = format!("{LAYER_L1_IN_G1},{GROUP_G1}");
    let m = manifest_json(
        pixel_io::manifest::SCHEMA_VERSION,
        "rgba8",
        CANVAS_4,
        &layers,
        FRAME_F0,
        CEL_C0,
    );
    let data = zip_with(
        &m,
        Some(PALETTE_OK),
        Some(("cels/L1_0.png", &valid_cel_png())),
    );
    let doc = from_bytes(&data).unwrap();
    assert!(doc.layer("G1").unwrap().is_group());
    assert_eq!(
        doc.layer("L1").unwrap().group().map(String::as_str),
        Some("G1")
    );
    assert_eq!(doc.layer_effective("L1"), Some((true, 255)));
}

#[test]
fn layer_color_round_trips_and_invalid_color_is_rejected() {
    let layer = r#"{"id":"L1","name":"BG","visible":true,"locked":false,"opacity":255,"color":3}"#;
    let m = manifest_json(
        pixel_io::manifest::SCHEMA_VERSION,
        "rgba8",
        CANVAS_4,
        layer,
        FRAME_F0,
        CEL_C0,
    );
    let data = zip_with(
        &m,
        Some(PALETTE_OK),
        Some(("cels/L1_0.png", &valid_cel_png())),
    );
    let doc = from_bytes(&data).unwrap();
    assert_eq!(doc.layer("L1").unwrap().color(), Some(3));

    let bad = r#"{"id":"L1","name":"BG","visible":true,"locked":false,"opacity":255,"color":8}"#;
    let m = manifest_json(
        pixel_io::manifest::SCHEMA_VERSION,
        "rgba8",
        CANVAS_4,
        bad,
        FRAME_F0,
        CEL_C0,
    );
    let data = zip_with(
        &m,
        Some(PALETTE_OK),
        Some(("cels/L1_0.png", &valid_cel_png())),
    );
    assert!(from_bytes(&data).is_err());
}

#[test]
fn group_children_are_normalized_into_a_contiguous_block_on_load() {
    // Old files may list child A, an unrelated root layer, child B, then the
    // group. Loading gathers both children in file order: [L2, L1, L3, G1].
    let layer_l2 = r#"{"id":"L2","name":"Top","visible":true,"locked":false,"opacity":255}"#;
    let layer_l3 =
        r#"{"id":"L3","name":"Ink","visible":true,"locked":false,"opacity":255,"group":"G1"}"#;
    let cel_l2 = r#"{"id":"C1","layer":"L2","frame":"F0","offset":[0,0],"image":"cels/L2_0.png"}"#;
    let layers = format!("{LAYER_L1_IN_G1},{layer_l2},{layer_l3},{GROUP_G1}");
    let cels = format!("{CEL_C0},{cel_l2}");
    let m = manifest_json(
        pixel_io::manifest::SCHEMA_VERSION,
        "rgba8",
        CANVAS_4,
        &layers,
        FRAME_F0,
        &cels,
    );
    let png = valid_cel_png();
    let data = build_zip(&[
        ("manifest.json", m.as_bytes()),
        ("palette.json", PALETTE_OK.as_bytes()),
        ("cels/L1_0.png", &png),
        ("cels/L2_0.png", &png),
    ]);
    let doc = from_bytes(&data).unwrap();
    let ids: Vec<&str> = doc
        .layers()
        .iter()
        .map(|layer| layer.id().as_str())
        .collect();
    assert_eq!(ids, ["L2", "L1", "L3", "G1"]);
    assert_eq!(
        doc.layer("L1").unwrap().group().map(String::as_str),
        Some("G1")
    );
    assert_eq!(
        doc.layer("L3").unwrap().group().map(String::as_str),
        Some("G1")
    );
    assert_eq!(doc.layer("L2").unwrap().group(), None);

    let reopened = from_bytes(&to_bytes(&doc).unwrap()).unwrap();
    let ids: Vec<&str> = reopened
        .layers()
        .iter()
        .map(|layer| layer.id().as_str())
        .collect();
    assert_eq!(ids, ["L2", "L1", "L3", "G1"]);
}

#[test]
fn invalid_group_parents_are_rejected() {
    let missing =
        r#"{"id":"L1","name":"BG","visible":true,"locked":false,"opacity":255,"group":"nope"}"#;
    let m = manifest_json(
        pixel_io::manifest::SCHEMA_VERSION,
        "rgba8",
        CANVAS_4,
        missing,
        FRAME_F0,
        CEL_C0,
    );
    let data = zip_with(
        &m,
        Some(PALETTE_OK),
        Some(("cels/L1_0.png", &valid_cel_png())),
    );
    assert_invalid_argument_with(&data, "missing parent", "does not exist");

    let not_a_group =
        r#"{"id":"L1","name":"BG","visible":true,"locked":false,"opacity":255,"group":"L2"}"#;
    let l2 = r#"{"id":"L2","name":"Plain","visible":true,"locked":false,"opacity":255}"#;
    let layers = format!("{not_a_group},{l2}");
    let m = manifest_json(
        pixel_io::manifest::SCHEMA_VERSION,
        "rgba8",
        CANVAS_4,
        &layers,
        FRAME_F0,
        CEL_C0,
    );
    let data = zip_with(
        &m,
        Some(PALETTE_OK),
        Some(("cels/L1_0.png", &valid_cel_png())),
    );
    assert_invalid_argument_with(&data, "non-group parent", "is not a group");

    let cycle_a = r#"{"id":"G1","name":"A","visible":true,"locked":false,"opacity":255,"isGroup":true,"group":"G2"}"#;
    let cycle_b = r#"{"id":"G2","name":"B","visible":true,"locked":false,"opacity":255,"isGroup":true,"group":"G1"}"#;
    let layers = format!("{LAYER_L1},{cycle_a},{cycle_b}");
    let m = manifest_json(
        pixel_io::manifest::SCHEMA_VERSION,
        "rgba8",
        CANVAS_4,
        &layers,
        FRAME_F0,
        CEL_C0,
    );
    let data = zip_with(
        &m,
        Some(PALETTE_OK),
        Some(("cels/L1_0.png", &valid_cel_png())),
    );
    assert_invalid_argument_with(&data, "cycle", "cycle");
}

#[test]
fn group_depth_beyond_the_limit_is_rejected() {
    let mut layers: Vec<String> = vec![LAYER_L1.to_string()];
    for i in 1..=10 {
        let group = if i == 1 {
            String::new()
        } else {
            format!(r#","group":"G{}""#, i - 1)
        };
        layers.push(format!(
            r#"{{"id":"G{i}","name":"G{i}","visible":true,"locked":false,"opacity":255,"isGroup":true{group}}}"#
        ));
    }
    let layers = layers.join(",");
    let m = manifest_json(
        pixel_io::manifest::SCHEMA_VERSION,
        "rgba8",
        CANVAS_4,
        &layers,
        FRAME_F0,
        CEL_C0,
    );
    let data = zip_with(
        &m,
        Some(PALETTE_OK),
        Some(("cels/L1_0.png", &valid_cel_png())),
    );
    assert_invalid_argument_with(&data, "depth", "nesting exceeds");
}

// ---- linked cels --------------------------------------------------------

const FRAME_F1: &str = r#"{"id":"F1","durationMs":100}"#;

fn linked_manifest(first: &str, second: &str, layers: &str) -> String {
    let cels = format!(
        r#"{{"id":"C0","layer":"L1","frame":"F0","offset":[0,0],"image":"{first}","linkGroup":"K1"}},{{"id":"C1","layer":"L1","frame":"F1","offset":[0,0],"image":"{second}","linkGroup":"K1"}}"#
    );
    format!(
        r#"{{"schemaVersion":10,"name":"hero","canvas":{CANVAS_4},"colorMode":"rgba8","layers":[{layers}],"frames":[{FRAME_F0},{FRAME_F1}],"cels":[{cels}],"palette":"palette.json"}}"#
    )
}

#[test]
fn cels_without_optional_fields_load_with_defaults() {
    let m = manifest_json(
        pixel_io::manifest::SCHEMA_VERSION,
        "rgba8",
        CANVAS_4,
        LAYER_L1,
        FRAME_F0,
        CEL_C0,
    );
    let data = zip_with(
        &m,
        Some(PALETTE_OK),
        Some(("cels/L1_0.png", &valid_cel_png())),
    );
    let doc = from_bytes(&data).unwrap();
    assert_eq!(doc.cel("L1", "F0").unwrap().link_group(), None);

    let saved = to_bytes(&doc).unwrap();
    let manifest = manifest_of(&saved);
    assert_eq!(
        manifest["schemaVersion"],
        serde_json::json!(pixel_io::manifest::SCHEMA_VERSION)
    );
    assert_eq!(manifest["cels"][0]["linkGroup"], serde_json::Value::Null);
    assert!(from_bytes(&saved).is_ok());
}

#[test]
fn linked_cels_share_one_zip_entry() {
    // The JSON uses one image path for both cels; the ZIP has that entry once.
    let m = linked_manifest("cels/links/K1.png", "cels/links/K1.png", LAYER_L1);
    let data = zip_with(
        &m,
        Some(PALETTE_OK),
        Some(("cels/links/K1.png", &valid_cel_png())),
    );
    let doc = from_bytes(&data).unwrap();
    assert!(doc.cel("L1", "F0").unwrap().link_group().is_some());
    assert_eq!(
        doc.cel("L1", "F0").unwrap().link_group(),
        doc.cel("L1", "F1").unwrap().link_group()
    );
    assert_eq!(doc.cel_image("L1", "F0"), doc.cel_image("L1", "F1"));

    let saved = to_bytes(&doc).unwrap();
    let mut archive = zip::ZipArchive::new(Cursor::new(&saved)).unwrap();
    let names: Vec<String> = (0..archive.len())
        .map(|i| archive.by_index(i).unwrap().name().to_string())
        .collect();
    assert_eq!(
        names
            .iter()
            .filter(|n| n.as_str() == "cels/links/K1.png")
            .count(),
        1,
        "shared image written more than once: {names:?}"
    );
    let manifest = manifest_of(&saved);
    assert_eq!(manifest["cels"][0]["linkGroup"], serde_json::json!("K1"));
}

#[test]
fn link_group_with_mismatched_or_missing_images_is_rejected() {
    let mismatched = linked_manifest("cels/links/K1.png", "cels/links/K2.png", LAYER_L1);
    let data = zip_with(
        &mismatched,
        Some(PALETTE_OK),
        Some(("cels/links/K1.png", &valid_cel_png())),
    );
    assert_invalid_argument_with(&data, "mismatched links", "must be cels/links/K1.png");

    let missing = linked_manifest("cels/links/K1.png", "cels/links/K1.png", LAYER_L1);
    let data = zip_with(&missing, Some(PALETTE_OK), None);
    assert!(matches!(from_bytes(&data), Err(PxprojError::IO(_))));
}

#[test]
fn link_group_across_layers_is_rejected() {
    let l2 = r#"{"id":"L2","name":"Other","visible":true,"locked":false,"opacity":255}"#;
    let layers = format!("{LAYER_L1},{l2}");
    let cels = r#"{"id":"C0","layer":"L1","frame":"F0","offset":[0,0],"image":"cels/links/K1.png","linkGroup":"K1"},{"id":"C1","layer":"L2","frame":"F1","offset":[0,0],"image":"cels/links/K1.png","linkGroup":"K1"}"#;
    let m = format!(
        r#"{{"schemaVersion":10,"name":"hero","canvas":{CANVAS_4},"colorMode":"rgba8","layers":[{layers}],"frames":[{FRAME_F0},{FRAME_F1}],"cels":[{cels}],"palette":"palette.json"}}"#
    );
    let data = zip_with(
        &m,
        Some(PALETTE_OK),
        Some(("cels/links/K1.png", &valid_cel_png())),
    );
    assert_invalid_argument_with(&data, "cross-layer link", "share one layer");
}

#[test]
fn unknown_zip_assets_round_trip_and_stay_byte_identical() {
    let png = valid_cel_png();
    let extra = b"{\"plugin\":\"keep-me\"}";
    let data = build_zip(&[
        ("manifest.json", valid_manifest().as_bytes()),
        ("palette.json", PALETTE_OK.as_bytes()),
        ("cels/L1_0.png", &png),
        ("meta/plugin.json", extra),
    ]);
    let doc = from_bytes(&data).unwrap();
    assert_eq!(
        doc.unknown_assets()
            .get("meta/plugin.json")
            .map(|data| data.as_slice()),
        Some(extra.as_slice())
    );

    let saved = to_bytes(&doc).unwrap();
    let mut archive = zip::ZipArchive::new(Cursor::new(&saved)).unwrap();
    let mut found = None;
    for index in 0..archive.len() {
        let mut entry = archive.by_index(index).unwrap();
        if entry.name() == "meta/plugin.json" {
            let mut bytes = Vec::new();
            entry.read_to_end(&mut bytes).unwrap();
            found = Some(bytes);
        }
    }
    assert_eq!(found.as_deref(), Some(extra.as_slice()));
    let reopened = from_bytes(&saved).unwrap();
    assert_eq!(reopened.hash(), doc.hash());
    assert_eq!(
        reopened
            .unknown_assets()
            .get("meta/plugin.json")
            .map(|data| data.as_slice()),
        Some(extra.as_slice())
    );
}

#[test]
fn oversized_unknown_asset_is_rejected_before_writing() {
    let mut doc = from_bytes(&zip_with(
        &valid_manifest(),
        Some(PALETTE_OK),
        Some(("cels/L1_0.png", &valid_cel_png())),
    ))
    .unwrap();
    doc.set_unknown_assets(BTreeMap::from([(
        "meta/huge.bin".to_string(),
        vec![0u8; (MAX_ENTRY_BYTES + 1) as usize],
    )]));
    assert!(matches!(
        to_bytes(&doc),
        Err(PxprojError::InvalidArgument(_))
    ));
}

#[test]
fn link_and_cel_entries_cannot_collide_after_the_path_change() {
    let mut doc = Document::new(Size2::new(4, 4), "collision").unwrap();
    doc.add_layer(Layer::new("link", "independent").unwrap())
        .unwrap();
    doc.add_layer(Layer::new("L1", "linked").unwrap()).unwrap();
    doc.add_frame(Frame::new("F0").unwrap()).unwrap();
    let image = Image::transparent(4, 4).unwrap();
    doc.add_cel(Cel::new("C0", "link", "F0", image.clone()).unwrap())
        .unwrap();
    doc.add_link_group("0".to_string(), image).unwrap();
    doc.add_cel(Cel::new_linked("C1", "L1", "F0", "0".to_string()).unwrap())
        .unwrap();
    let saved = to_bytes(&doc).unwrap();
    let reopened = from_bytes(&saved).unwrap();
    assert_eq!(reopened.hash(), doc.hash());
}

#[test]
fn cleared_known_fields_do_not_resurrect_from_format_extras() {
    let mut doc = build_doc();
    doc.set_project_id(Some("P-clear".to_string())).unwrap();
    doc.set_layer_color("L1", Some(3)).unwrap();
    doc.set_layer_blend("L1", pixel_core::BlendMode::Multiply)
        .unwrap();
    let loaded = from_bytes(&to_bytes(&doc).unwrap()).unwrap();
    assert_eq!(loaded.layer("L1").unwrap().color(), Some(3));

    let mut cleared = loaded;
    cleared.set_project_id(None).unwrap();
    cleared.set_layer_color("L1", None).unwrap();
    cleared
        .set_layer_blend("L1", pixel_core::BlendMode::Normal)
        .unwrap();
    let saved = to_bytes(&cleared).unwrap();
    let manifest = manifest_of(&saved);
    assert!(manifest.get("projectId").is_none());
    let layer = manifest["layers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|layer| layer["id"] == "L1")
        .unwrap();
    assert!(layer.get("color").is_none());
    assert!(layer.get("blend").is_none());

    let reopened = from_bytes(&saved).unwrap();
    assert_eq!(reopened.project_id(), None);
    assert_eq!(reopened.layer("L1").unwrap().color(), None);
    assert_eq!(
        reopened.layer("L1").unwrap().blend(),
        pixel_core::BlendMode::Normal
    );
}

#[test]
fn invalid_frame_duration_and_cel_offset_are_rejected_on_load() {
    let bad_frame = r#"{"id":"F0","durationMs":0}"#;
    let m = manifest_json(
        pixel_io::manifest::SCHEMA_VERSION,
        "rgba8",
        CANVAS_4,
        LAYER_L1,
        bad_frame,
        CEL_C0,
    );
    let data = zip_with(
        &m,
        Some(PALETTE_OK),
        Some(("cels/L1_0.png", &valid_cel_png())),
    );
    assert!(from_bytes(&data).is_err());

    let bad_cel =
        r#"{"id":"C0","layer":"L1","frame":"F0","offset":[2000000,0],"image":"cels/L1_0.png"}"#;
    let m = manifest_json(
        pixel_io::manifest::SCHEMA_VERSION,
        "rgba8",
        CANVAS_4,
        LAYER_L1,
        FRAME_F0,
        bad_cel,
    );
    let data = zip_with(
        &m,
        Some(PALETTE_OK),
        Some(("cels/L1_0.png", &valid_cel_png())),
    );
    assert!(from_bytes(&data).is_err());
}

#[test]
fn removing_the_last_link_member_stops_writing_the_empty_group() {
    let mut doc = Document::new(Size2::new(4, 4), "links").unwrap();
    doc.add_layer(Layer::new("L1", "Layer 1").unwrap()).unwrap();
    doc.add_frame(Frame::new("F0").unwrap()).unwrap();
    doc.add_frame(Frame::new("F1").unwrap()).unwrap();
    doc.add_link_group(
        "K1".to_string(),
        Image::filled(4, 4, Color::rgb(1, 2, 3)).unwrap(),
    )
    .unwrap();
    doc.add_cel(Cel::new_linked("C0", "L1", "F0", "K1").unwrap())
        .unwrap();
    doc.add_cel(Cel::new("C1", "L1", "F1", Image::transparent(4, 4).unwrap()).unwrap())
        .unwrap();
    let before = doc.hash();

    let mut editor = Editor::new(doc);
    editor
        .dispatch(Edit::FrameRemove {
            id: "F0".to_string(),
        })
        .unwrap();
    let saved = to_bytes(editor.document()).unwrap();
    let mut archive = zip::ZipArchive::new(Cursor::new(&saved)).unwrap();
    let names: Vec<String> = (0..archive.len())
        .map(|i| archive.by_index(i).unwrap().name().to_string())
        .collect();
    assert!(
        !names.iter().any(|name| name == "cels/links/K1.png"),
        "empty link group was written: {names:?}"
    );
    assert_eq!(from_bytes(&saved).unwrap().hash(), editor.document().hash());

    editor.undo().unwrap();
    assert_eq!(editor.document().hash(), before, "undo lost the link group");
    let restored = to_bytes(editor.document()).unwrap();
    let mut archive = zip::ZipArchive::new(Cursor::new(&restored)).unwrap();
    let names: Vec<String> = (0..archive.len())
        .map(|i| archive.by_index(i).unwrap().name().to_string())
        .collect();
    assert!(
        names.iter().any(|name| name == "cels/links/K1.png"),
        "undo did not restore the link image: {names:?}"
    );
}

#[test]
fn tags_round_trip_and_conflict_is_rejected() {
    let mut doc = Document::new(Size2::new(4, 4), "tags").unwrap();
    doc.add_layer(Layer::new("L1", "Layer").unwrap()).unwrap();
    doc.add_frame(Frame::new("F0").unwrap()).unwrap();
    doc.add_frame(Frame::new("F1").unwrap()).unwrap();
    doc.add_tag(
        Tag::new(
            "T1",
            "Walk",
            "F0",
            "F1",
            Color::rgba(10, 20, 30, 255),
            TagDirection::PingPongReverse,
        )
        .unwrap(),
    )
    .unwrap();
    let data = to_bytes(&doc).unwrap();
    let loaded = from_bytes(&data).unwrap();
    assert_eq!(loaded.tags().len(), 1);
    assert_eq!(loaded.tags()[0].name(), "Walk");
    assert_eq!(loaded.tags()[0].direction(), TagDirection::PingPongReverse);
    assert_eq!(loaded.hash(), doc.hash());
    let mut loaded = from_bytes(&data).unwrap();
    assert!(matches!(
        loaded.add_tag(
            Tag::new(
                "T1",
                "Again",
                "F0",
                "F1",
                Color::rgb(1, 2, 3),
                TagDirection::Forward
            )
            .unwrap()
        ),
        Err(pixel_core::Error::Conflict(_))
    ));
}

#[test]
fn invalid_tags_are_rejected() {
    let make = |tag: serde_json::Value| {
        let mut manifest: serde_json::Value = serde_json::from_str(&manifest_json(
            pixel_io::manifest::SCHEMA_VERSION,
            "rgba8",
            CANVAS_4,
            LAYER_L1,
            FRAME_F0,
            CEL_C0,
        ))
        .unwrap();
        manifest["tags"] = serde_json::json!([tag]);
        zip_with(
            &manifest.to_string(),
            Some(PALETTE_OK),
            Some(("cels/L1_0.png", &valid_cel_png())),
        )
    };
    for (tag, expected) in [
        (
            serde_json::json!({"id":"T","name":"x","from":"F0","to":"F0","color":"#000000ff","direction":"bogus"}),
            "unknown direction",
        ),
        (
            serde_json::json!({"id":"T","name":"x","from":"F0","to":"F0","color":"not-a-color","direction":"forward"}),
            "must start with '#'",
        ),
        (
            serde_json::json!({"id":"T","name":"x","from":"missing","to":"F0","color":"#000000ff","direction":"forward"}),
            "unknown frame",
        ),
    ] {
        let error = from_bytes(&make(tag)).unwrap_err().to_string();
        assert!(error.contains(expected), "unexpected error: {error}");
    }
}

#[test]
fn removing_a_tagged_frame_does_not_resurrect_tags_from_extras() {
    let frames = format!("{FRAME_F0},{{\"id\":\"F1\",\"durationMs\":100}}");
    let mut manifest: serde_json::Value = serde_json::from_str(&manifest_json(
        pixel_io::manifest::SCHEMA_VERSION,
        "rgba8",
        CANVAS_4,
        LAYER_L1,
        &frames,
        CEL_C0,
    ))
    .unwrap();
    manifest["future"] = serde_json::json!({"keep": true});
    manifest["tags"] = serde_json::json!([{
        "id": "T1", "name": "Walk", "from": "F0", "to": "F1",
        "color": "#0a141eff", "direction": "forward"
    }]);
    let data = zip_with(
        &manifest.to_string(),
        Some(PALETTE_OK),
        Some(("cels/L1_0.png", &valid_cel_png())),
    );
    let doc = from_bytes(&data).unwrap();
    let mut editor = Editor::new(doc);
    editor
        .dispatch(Edit::FrameRemove {
            id: "F0".to_string(),
        })
        .unwrap();
    let saved = to_bytes(editor.document()).unwrap();
    let saved_manifest = manifest_of(&saved);
    assert!(
        saved_manifest.get("tags").is_none(),
        "empty tags were resurrected from extras"
    );
    let reopened = from_bytes(&saved).unwrap();
    assert!(reopened.tags().is_empty());
}

#[test]
fn canvas_scale_round_trips_canvas_and_pixels() {
    let mut editor = Editor::new(build_doc());
    editor
        .dispatch(Edit::CanvasScale {
            numerator: 2,
            denominator: 1,
        })
        .unwrap();
    let loaded = from_bytes(&to_bytes(editor.document()).unwrap()).unwrap();
    assert_eq!(loaded.canvas(), Size2::new(8, 8));
    assert_eq!(
        loaded.cel("L1", "F0").unwrap().image().get_pixel(2, 2),
        Some(Color::rgba(200, 0, 0, 255))
    );
}

#[test]
fn author_metadata_round_trips_and_preserves_unknown_subfields() {
    let mut manifest: serde_json::Value = serde_json::from_str(&valid_manifest()).unwrap();
    manifest["author"] = serde_json::json!({
        "name": "Ada",
        "handle": "@ada",
        "license": "CC0",
        "futureAuthorField": 7
    });
    let m = serde_json::to_string(&manifest).unwrap();
    let data = zip_with(
        &m,
        Some(PALETTE_OK),
        Some(("cels/L1_0.png", &valid_cel_png())),
    );
    let mut doc = from_bytes(&data).unwrap();
    assert_eq!(doc.author().unwrap().name, "Ada");
    assert_eq!(doc.author().unwrap().license.as_deref(), Some("CC0"));
    let saved = manifest_of(&to_bytes(&doc).unwrap());
    assert_eq!(saved["author"]["license"], "CC0");
    assert_eq!(saved["author"]["futureAuthorField"], 7);

    doc.set_author(None);
    let cleared = manifest_of(&to_bytes(&doc).unwrap());
    assert!(cleared.get("author").is_none());
}

#[test]
fn author_without_name_still_opens() {
    let mut manifest: serde_json::Value = serde_json::from_str(&valid_manifest()).unwrap();
    manifest["author"] = serde_json::json!({"handle": "@x"});
    let m = serde_json::to_string(&manifest).unwrap();
    let data = zip_with(
        &m,
        Some(PALETTE_OK),
        Some(("cels/L1_0.png", &valid_cel_png())),
    );
    let doc = from_bytes(&data).unwrap();
    assert_eq!(doc.author().unwrap().name, "");
    assert_eq!(doc.author().unwrap().handle.as_deref(), Some("@x"));
}
