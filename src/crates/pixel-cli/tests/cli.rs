//! End-to-end CLI tests: run the real `pixel-cli` binary against generated
//! `.pxproj` projects and assert JSON shape, PNG output, source-file immutability,
//! overwrite protection, and exit codes.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};

use pixel_core::{Cel, Color, Document, Frame, Image, Layer, Palette, Size2, Tag, TagDirection};

static COUNTER: AtomicUsize = AtomicUsize::new(0);

fn temp_dir() -> PathBuf {
    let n = COUNTER.fetch_add(1, Ordering::SeqCst);
    let dir = std::env::temp_dir().join(format!("pxcli_e2e_{}_{}", std::process::id(), n));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn build_doc() -> Document {
    let mut doc = Document::new(Size2::new(4, 4), "hero").unwrap();
    doc.add_layer(Layer::new("L1", "BG").unwrap()).unwrap();
    doc.add_layer(Layer::new("L2", "Body").unwrap().with_opacity(200))
        .unwrap();
    doc.add_frame(Frame::new("F0").unwrap().with_duration_ms(100))
        .unwrap();
    doc.add_frame(Frame::new("F1").unwrap().with_duration_ms(250))
        .unwrap();

    let mut img = Image::transparent(4, 4).unwrap();
    img.set_pixel(0, 0, Color::rgba(10, 20, 30, 128)).unwrap();
    img.set_pixel(2, 2, Color::rgba(200, 0, 0, 255)).unwrap();
    doc.add_cel(Cel::new("C0", "L1", "F0", img).unwrap())
        .unwrap();

    let img2 = Image::transparent(4, 4).unwrap();
    doc.add_cel(Cel::new("C1", "L2", "F0", img2).unwrap())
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
    doc.add_tag(
        Tag::new(
            "T0",
            "walk",
            "F0",
            "F1",
            Color::rgba(255, 200, 0, 255),
            TagDirection::Forward,
        )
        .unwrap(),
    )
    .unwrap();
    // Keep the export alpha test deterministic; background compositing is
    // covered by wasm/render tests.
    doc.set_background_color(Color::rgba(0, 0, 0, 0));
    doc
}

fn save_project(dir: &Path, name: &str) -> PathBuf {
    let path = dir.join(name);
    pixel_io::save(&build_doc(), &path).unwrap();
    path
}

struct Output {
    code: i32,
    stdout: String,
    stderr: String,
}

fn run(args: &[&str]) -> Output {
    let out = Command::new(env!("CARGO_BIN_EXE_pixel-cli"))
        .args(args)
        .output()
        .expect("run pixel-cli");
    Output {
        code: out.status.code().expect("normal exit code"),
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
    }
}

fn json_stdout(out: &Output) -> serde_json::Value {
    serde_json::from_str(&out.stdout)
        .unwrap_or_else(|e| panic!("stdout is not JSON ({e}): {:?}", out.stdout))
}

fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::Digest;
    let digest = sha2::Sha256::digest(bytes);
    let mut s = String::with_capacity(64);
    for b in digest {
        s.push_str(&format!("{b:02x}"));
    }
    s
}

// ---- version --------------------------------------------------------------

#[test]
fn version_outputs_json() {
    let out = run(&["version"]);
    assert_eq!(out.code, 0, "stderr: {}", out.stderr);
    assert!(
        out.stderr.is_empty(),
        "stderr should be empty: {}",
        out.stderr
    );
    let v = json_stdout(&out);
    assert_eq!(v["name"], "pixel-cli");
    assert_eq!(v["version"], "0.1.0");
}

#[test]
fn long_version_flag_prints_name_and_version() {
    let out = run(&["--version"]);
    assert_eq!(out.code, 0, "stderr: {}", out.stderr);
    assert!(
        out.stderr.is_empty(),
        "stderr should be empty: {}",
        out.stderr
    );
    // Name comes from the clap command name (not argv[0]), so the output does
    // not depend on how the binary file is named.
    assert_eq!(
        out.stdout,
        format!("pixel-cli {}\n", env!("CARGO_PKG_VERSION"))
    );
}

#[test]
fn short_version_flag_prints_name_and_version() {
    let out = run(&["-V"]);
    assert_eq!(out.code, 0, "stderr: {}", out.stderr);
    assert!(
        out.stderr.is_empty(),
        "stderr should be empty: {}",
        out.stderr
    );
    assert_eq!(
        out.stdout,
        format!("pixel-cli {}\n", env!("CARGO_PKG_VERSION"))
    );
}

#[test]
fn version_flag_needs_no_subcommand_but_does_not_shadow_version_subcommand() {
    // `--version` must work without a subcommand (the CLI normally requires one).
    let flag = run(&["--version"]);
    assert_eq!(flag.code, 0, "stderr: {}", flag.stderr);
    assert!(!flag.stdout.trim().is_empty());

    // The `version` subcommand keeps its JSON contract.
    let sub = run(&["version"]);
    assert_eq!(sub.code, 0, "stderr: {}", sub.stderr);
    assert_eq!(json_stdout(&sub)["version"], env!("CARGO_PKG_VERSION"));
}

#[test]
fn top_level_help_lists_version_flag() {
    let out = run(&["--help"]);
    assert_eq!(out.code, 0, "stderr: {}", out.stderr);
    assert!(
        out.stdout.contains("-V, --version"),
        "top-level help should list -V, --version:\n{}",
        out.stdout
    );
}

// ---- inspect --------------------------------------------------------------

#[test]
fn inspect_outputs_summary_and_does_not_modify_source() {
    let dir = temp_dir();
    let path = save_project(&dir, "hero.pxproj");
    let before = fs::read(&path).unwrap();

    let out = run(&["inspect", path.to_str().unwrap()]);
    assert_eq!(out.code, 0, "stderr: {}", out.stderr);
    let v = json_stdout(&out);

    assert_eq!(v["name"], "hero");
    assert_eq!(v["canvas"]["width"], 4);
    assert_eq!(v["canvas"]["height"], 4);
    assert_eq!(v["colorMode"], "rgba8");
    assert_eq!(v["layerCount"], 2);
    assert_eq!(v["frameCount"], 2);
    assert_eq!(v["celCount"], 2);
    assert_eq!(v["paletteColorCount"], 3);

    let layers = v["layers"].as_array().unwrap();
    assert_eq!(layers.len(), 2);
    assert_eq!(layers[0]["id"], "L1");
    assert_eq!(layers[0]["name"], "BG");
    assert_eq!(layers[0]["visible"], true);
    assert_eq!(layers[0]["locked"], false);
    assert_eq!(layers[0]["opacity"], 255);
    assert_eq!(layers[1]["opacity"], 200);

    let frames = v["frames"].as_array().unwrap();
    assert_eq!(frames.len(), 2);
    assert_eq!(frames[0]["id"], "F0");
    assert_eq!(frames[0]["durationMs"], 100);
    assert_eq!(frames[1]["durationMs"], 250);

    assert!(v["path"].is_string());

    // source file untouched
    assert_eq!(fs::read(&path).unwrap(), before, "source file modified");
}

// ---- export ---------------------------------------------------------------

#[test]
fn export_writes_png_with_correct_dimensions_and_alpha() {
    let dir = temp_dir();
    let path = save_project(&dir, "hero.pxproj");
    let before = fs::read(&path).unwrap();
    let out_png = dir.join("out.png");

    let out = run(&[
        "export",
        path.to_str().unwrap(),
        "--output",
        out_png.to_str().unwrap(),
    ]);
    assert_eq!(out.code, 0, "stderr: {}", out.stderr);
    let v = json_stdout(&out);
    assert_eq!(v["frame"], 0);
    assert_eq!(v["scale"], 1);
    assert_eq!(v["width"], 4);
    assert_eq!(v["height"], 4);
    assert!(v["hash"].is_string());

    let bytes = fs::read(&out_png).unwrap();
    let (w, h, rgba) = pixel_io::decode_rgba8(&bytes).unwrap();
    assert_eq!((w, h), (4, 4));
    // (0,0) is the semi-transparent BG pixel; alpha must be preserved verbatim.
    assert_eq!(rgba[0], 10);
    assert_eq!(rgba[1], 20);
    assert_eq!(rgba[2], 30);
    assert_eq!(rgba[3], 128);

    // source file untouched
    assert_eq!(fs::read(&path).unwrap(), before, "source file modified");
}

#[test]
fn export_composites_the_document_background() {
    let dir = temp_dir();
    let path = dir.join("red.pxproj");
    let mut doc = build_doc();
    doc.set_background_color(Color::rgb(255, 0, 0));
    pixel_io::save(&doc, &path).unwrap();
    let out_png = dir.join("red.png");
    let out = run(&[
        "export",
        path.to_str().unwrap(),
        "--output",
        out_png.to_str().unwrap(),
    ]);
    assert_eq!(out.code, 0, "stderr: {}", out.stderr);
    let (_, _, rgba) = pixel_io::decode_rgba8(&std::fs::read(&out_png).unwrap()).unwrap();
    let index = (3 * 4 + 3) * 4;
    assert_eq!(&rgba[index..index + 4], &[255, 0, 0, 255]);
}

#[test]
fn export_scale_2_upscales() {
    let dir = temp_dir();
    let path = save_project(&dir, "hero.pxproj");
    let out_png = dir.join("out.png");

    let out = run(&[
        "export",
        path.to_str().unwrap(),
        "--output",
        out_png.to_str().unwrap(),
        "--scale",
        "2",
    ]);
    assert_eq!(out.code, 0, "stderr: {}", out.stderr);
    let v = json_stdout(&out);
    assert_eq!(v["scale"], 2);
    assert_eq!(v["width"], 8);
    assert_eq!(v["height"], 8);

    let (w, h, _) = pixel_io::decode_rgba8(&fs::read(&out_png).unwrap()).unwrap();
    assert_eq!((w, h), (8, 8));
}

#[test]
fn export_specific_frame() {
    let dir = temp_dir();
    let path = save_project(&dir, "hero.pxproj");
    let out_png = dir.join("out.png");

    let out = run(&[
        "export",
        path.to_str().unwrap(),
        "--output",
        out_png.to_str().unwrap(),
        "--frame",
        "1",
    ]);
    assert_eq!(out.code, 0, "stderr: {}", out.stderr);
    let v = json_stdout(&out);
    assert_eq!(v["frame"], 1);
    assert_eq!(v["width"], 4);
}

// ---- overwrite protection -------------------------------------------------

#[test]
fn export_refuses_to_overwrite_without_flag() {
    let dir = temp_dir();
    let path = save_project(&dir, "hero.pxproj");
    let out_png = dir.join("out.png");
    fs::write(&out_png, b"sentinel").unwrap();

    let out = run(&[
        "export",
        path.to_str().unwrap(),
        "--output",
        out_png.to_str().unwrap(),
    ]);
    assert_eq!(out.code, 4, "stdout: {}", out.stdout);
    assert!(!out.stderr.is_empty());
    assert_eq!(fs::read(&out_png).unwrap(), b"sentinel", "overwrote target");

    let out = run(&[
        "export",
        path.to_str().unwrap(),
        "--output",
        out_png.to_str().unwrap(),
        "--overwrite",
    ]);
    assert_eq!(out.code, 0, "stderr: {}", out.stderr);
    assert_ne!(
        fs::read(&out_png).unwrap(),
        b"sentinel",
        "--overwrite did not replace"
    );
}

// ---- error paths ----------------------------------------------------------

#[test]
fn corrupt_project_exits_3_without_panic() {
    let dir = temp_dir();
    let path = dir.join("bad.pxproj");
    fs::write(&path, b"this is not a zip file").unwrap();
    let path_str = path.to_str().unwrap();
    let out_png = dir.join("out.png");
    let out_png_str = out_png.to_str().unwrap();

    let out = run(&["inspect", path_str]);
    assert_eq!(out.code, 3, "inspect stderr: {}", out.stderr);
    assert!(!out.stderr.is_empty());
    assert!(
        out.stdout.trim().is_empty(),
        "stdout should be empty on error"
    );

    let out = run(&["export", path_str, "--output", out_png_str]);
    assert_eq!(out.code, 3, "export stderr: {}", out.stderr);
    assert!(!out.stderr.is_empty());
    assert!(
        out.stdout.trim().is_empty(),
        "stdout should be empty on error"
    );
}

#[test]
fn missing_file_exits_3() {
    let dir = temp_dir();
    let path = dir.join("missing.pxproj");
    let out = run(&["inspect", path.to_str().unwrap()]);
    assert_eq!(out.code, 3);
    assert!(!out.stderr.is_empty());
}

#[test]
fn frame_out_of_range_exits_5() {
    let dir = temp_dir();
    let path = save_project(&dir, "hero.pxproj");
    let out_png = dir.join("out.png");

    let out = run(&[
        "export",
        path.to_str().unwrap(),
        "--output",
        out_png.to_str().unwrap(),
        "--frame",
        "99",
    ]);
    assert_eq!(out.code, 5, "stderr: {}", out.stderr);
    assert!(
        !out_png.exists(),
        "no output should be written on render error"
    );
}

#[test]
fn argument_errors_exit_2() {
    // invalid scale value
    let dir = temp_dir();
    let path = save_project(&dir, "hero.pxproj");
    let out_png = dir.join("out.png");
    let out = run(&[
        "export",
        path.to_str().unwrap(),
        "--output",
        out_png.to_str().unwrap(),
        "--scale",
        "3",
    ]);
    assert_eq!(out.code, 2);

    // missing required --output
    let out = run(&["export", path.to_str().unwrap()]);
    assert_eq!(out.code, 2);

    // unknown subcommand
    let out = run(&["bogus"]);
    assert_eq!(out.code, 2);
}

#[test]
fn source_hash_unchanged_after_inspect_and_export() {
    let dir = temp_dir();
    let path = save_project(&dir, "hero.pxproj");
    let before_hash = sha256_hex(&fs::read(&path).unwrap());
    let mtime_before = fs::metadata(&path).unwrap().modified().unwrap();

    run(&["inspect", path.to_str().unwrap()]);
    let out_png = dir.join("out.png");
    run(&[
        "export",
        path.to_str().unwrap(),
        "--output",
        out_png.to_str().unwrap(),
        "--scale",
        "4",
    ]);

    let after_hash = sha256_hex(&fs::read(&path).unwrap());
    let mtime_after = fs::metadata(&path).unwrap().modified().unwrap();
    assert_eq!(before_hash, after_hash, "source bytes changed");
    assert_eq!(mtime_before, mtime_after, "source mtime changed");
}

// ---- qa -------------------------------------------------------------------

#[test]
fn qa_outputs_checks_frame_stats_and_warnings() {
    let dir = temp_dir();
    let path = save_project(&dir, "hero.pxproj");
    let before = fs::read(&path).unwrap();

    let out = run(&["qa", path.to_str().unwrap()]);
    assert_eq!(out.code, 0, "stderr: {}", out.stderr);
    assert!(out.stderr.is_empty(), "stderr: {}", out.stderr);
    let v = json_stdout(&out);

    assert_eq!(v["ok"], true);
    assert_eq!(v["document"]["name"], "hero");
    assert_eq!(v["document"]["frameCount"], 2);
    assert!(v["documentHash"].as_str().is_some_and(|s| !s.is_empty()));

    let checks = v["checks"].as_array().unwrap();
    assert_eq!(
        checks
            .iter()
            .map(|c| c["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec!["canvas", "layers", "frames", "cels", "tags", "render"]
    );
    assert!(checks.iter().all(|c| c["ok"] == true));
    assert_eq!(v["errors"].as_array().unwrap().len(), 0);

    let stats = v["frameStats"].as_array().unwrap();
    assert_eq!(stats.len(), 2);
    assert_eq!(stats[0]["id"], "F0");
    assert_eq!(stats[0]["durationMs"], 100);
    assert_eq!(stats[0]["width"], 4);
    assert_eq!(stats[0]["height"], 4);
    assert_eq!(stats[0]["nonTransparentPixels"], 2);
    assert_eq!(stats[0]["opaquePixels"], 1);
    assert_eq!(stats[0]["semiTransparentPixels"], 1);
    assert_eq!(stats[0]["empty"], false);
    assert_eq!(stats[1]["id"], "F1");
    assert_eq!(stats[1]["nonTransparentPixels"], 0);
    assert_eq!(stats[1]["empty"], true);

    let warnings = v["warnings"].as_array().unwrap();
    assert!(warnings.iter().any(|w| w
        .as_str()
        .unwrap()
        .contains("frame 1 (F1) is fully transparent")));

    assert_eq!(fs::read(&path).unwrap(), before, "source file modified");
}

fn save_reversed_tag_project(dir: &Path) -> PathBuf {
    let mut doc = build_doc();
    doc.add_tag(
        Tag::new(
            "T1",
            "backwards",
            "F1",
            "F0",
            Color::rgba(0, 255, 0, 255),
            TagDirection::Forward,
        )
        .unwrap(),
    )
    .unwrap();
    let path = dir.join("bad-tag.pxproj");
    pixel_io::save(&doc, &path).unwrap();
    path
}

#[test]
fn qa_reversed_tag_project_exits_6_with_json_report() {
    let dir = temp_dir();
    let path = save_reversed_tag_project(&dir);

    let out = run(&["qa", path.to_str().unwrap()]);
    assert_eq!(out.code, 6, "stdout: {} stderr: {}", out.stdout, out.stderr);
    let v = json_stdout(&out);
    assert_eq!(v["ok"], false);
    assert!(v["errors"].as_array().unwrap().iter().any(|e| e
        .as_str()
        .unwrap()
        .contains("starts at frame 1 after its end 0")));
    let tags_check = v["checks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["id"] == "tags")
        .unwrap();
    assert_eq!(tags_check["ok"], false);
}

// ---- batch ----------------------------------------------------------------

#[test]
fn batch_exports_frame_pngs_and_generic_sprite_sheet_in_one_json() {
    let dir = temp_dir();
    let path = save_project(&dir, "hero.pxproj");
    let before = fs::read(&path).unwrap();
    let mtime_before = fs::metadata(&path).unwrap().modified().unwrap();
    let out_dir = dir.join("out");

    let out = run(&[
        "batch",
        path.to_str().unwrap(),
        "--out-dir",
        out_dir.to_str().unwrap(),
        "--png-frames",
        "0",
        "--frames",
        "0,1",
        "--scale",
        "2",
        "--columns",
        "2",
        "--spacing",
        "1",
        "--margin",
        "2",
        "--padding",
        "1",
        "--extrude",
        "1",
        "--name",
        "hero",
        "--template",
        "{name}_{index1}",
    ]);
    assert_eq!(out.code, 0, "stderr: {}", out.stderr);
    assert!(out.stderr.is_empty(), "stderr: {}", out.stderr);
    let v = json_stdout(&out);
    assert_eq!(v["ok"], true);
    assert_eq!(v["qa"]["ok"], true);
    assert_eq!(v["sheet"]["format"], "generic");
    assert_eq!(v["sheet"]["name"], "hero");
    assert_eq!(v["sheet"]["image"], "hero.png");
    assert_eq!(v["sheet"]["json"], "hero.json");
    assert_eq!(v["sheet"]["columns"], 2);
    assert_eq!(v["sheet"]["rows"], 1);
    assert_eq!(v["sheet"]["width"], 25);
    assert_eq!(v["sheet"]["height"], 14);
    assert_eq!(v["sheet"]["frameIndices"], serde_json::json!([0, 1]));

    let outputs = v["outputs"].as_array().unwrap();
    assert_eq!(outputs.len(), 3);
    assert_eq!(outputs[0]["kind"], "framePng");
    assert_eq!(outputs[0]["frameIndex"], 0);
    assert_eq!(outputs[1]["kind"], "spriteSheetPng");
    assert_eq!(outputs[2]["kind"], "spriteSheetJson");
    for entry in outputs {
        let file_path = PathBuf::from(entry["path"].as_str().unwrap());
        assert!(file_path.exists(), "missing output {}", file_path.display());
        let bytes = fs::read(&file_path).unwrap();
        assert_eq!(entry["bytes"].as_u64().unwrap() as usize, bytes.len());
        assert_eq!(entry["sha256"].as_str().unwrap(), sha256_hex(&bytes));
    }

    let frame_png = fs::read(out_dir.join("frame_0000.png")).unwrap();
    let (w, h, rgba) = pixel_io::decode_rgba8(&frame_png).unwrap();
    assert_eq!((w, h), (8, 8));
    assert_eq!(rgba[3], 128);
    assert_eq!(
        &rgba[((4 * 8) + 4) * 4..((4 * 8) + 4) * 4 + 4],
        &[200, 0, 0, 255]
    );

    let sheet_png = fs::read(out_dir.join("hero.png")).unwrap();
    let (sw, sh, sr) = pixel_io::decode_rgba8(&sheet_png).unwrap();
    assert_eq!((sw, sh), (25, 14));
    assert_eq!(sr[3], 0, "sheet margin should stay transparent");
    // First cell starts at x = 2 (margin) + 1 (padding), y = 3.
    let first_cell_pixel = (3 * 25 + 3) * 4;
    assert_eq!(sr[first_cell_pixel + 3], 128);
    // Second cell holds the empty frame F1.
    let second_cell_pixel = (3 * 25 + 14) * 4;
    assert_eq!(sr[second_cell_pixel + 3], 0);

    let sheet_json: serde_json::Value =
        serde_json::from_slice(&fs::read(out_dir.join("hero.json")).unwrap()).unwrap();
    assert_eq!(sheet_json["format"], "pixweft-spritesheet");
    assert_eq!(sheet_json["size"], serde_json::json!({"w": 25, "h": 14}));
    assert_eq!(sheet_json["frameSize"], serde_json::json!({"w": 8, "h": 8}));
    assert_eq!(sheet_json["columns"], 2);
    assert_eq!(sheet_json["spacing"], 1);
    assert_eq!(sheet_json["margin"], 2);
    assert_eq!(sheet_json["padding"], 1);
    assert_eq!(sheet_json["extrude"], 1);
    assert_eq!(sheet_json["frames"][0]["name"], "hero_1");
    assert_eq!(sheet_json["frames"][1]["name"], "hero_2");
    assert_eq!(sheet_json["tags"][0]["name"], "walk");
    assert_eq!(sheet_json["tags"][0]["from"], 0);
    assert_eq!(sheet_json["tags"][0]["to"], 1);

    assert_eq!(fs::read(&path).unwrap(), before, "source file modified");
    assert_eq!(
        fs::metadata(&path).unwrap().modified().unwrap(),
        mtime_before,
        "source mtime changed"
    );
}

#[test]
fn batch_exports_aseprite_hash_and_array_with_selected_frames() {
    let dir = temp_dir();
    let path = save_project(&dir, "hero.pxproj");

    let hash_dir = dir.join("hash");
    let out = run(&[
        "batch",
        path.to_str().unwrap(),
        "--out-dir",
        hash_dir.to_str().unwrap(),
        "--frames",
        "0,1",
        "--preset",
        "aseprite-hash",
        "--image",
        "atlas.png",
        "--name",
        "hero",
        "--scale",
        "2",
    ]);
    assert_eq!(out.code, 0, "stderr: {}", out.stderr);
    let v = json_stdout(&out);
    assert_eq!(v["sheet"]["format"], "aseprite-hash");
    assert_eq!(v["sheet"]["image"], "atlas.png");
    assert_eq!(v["sheet"]["json"], "atlas.json");
    let hash_json: serde_json::Value =
        serde_json::from_slice(&fs::read(hash_dir.join("atlas.json")).unwrap()).unwrap();
    assert_eq!(hash_json["meta"]["image"], "atlas.png");
    assert_eq!(
        hash_json["meta"]["size"],
        serde_json::json!({"w": 16, "h": 8})
    );
    assert!(hash_json["frames"].is_object());
    assert!(hash_json["frames"].get("hero_0").is_some());
    assert!(hash_json["frames"].get("hero_1").is_some());

    let array_dir = dir.join("array");
    let out = run(&[
        "batch",
        path.to_str().unwrap(),
        "--out-dir",
        array_dir.to_str().unwrap(),
        "--frames",
        "1",
        "--preset",
        "aseprite-array",
        "--image",
        "arr.png",
        "--name",
        "hero",
    ]);
    assert_eq!(out.code, 0, "stderr: {}", out.stderr);
    let v = json_stdout(&out);
    assert_eq!(v["sheet"]["format"], "aseprite-array");
    assert_eq!(v["sheet"]["columns"], 1);
    assert_eq!(v["sheet"]["rows"], 1);
    let array_json: serde_json::Value =
        serde_json::from_slice(&fs::read(array_dir.join("arr.json")).unwrap()).unwrap();
    assert_eq!(array_json["meta"]["image"], "arr.png");
    assert!(array_json["frames"].is_array());
    assert_eq!(array_json["frames"].as_array().unwrap().len(), 1);
    assert_eq!(array_json["frames"][0]["filename"], "hero_0");
    assert_eq!(v["sheet"]["frameIndices"], serde_json::json!([1]));
}

#[test]
fn batch_refuses_to_overwrite_and_keeps_source_unchanged() {
    let dir = temp_dir();
    let path = save_project(&dir, "hero.pxproj");
    let before = fs::read(&path).unwrap();
    let out_dir = dir.join("out");
    fs::create_dir_all(&out_dir).unwrap();
    let existing = out_dir.join("frame_0000.png");
    fs::write(&existing, b"sentinel").unwrap();

    let out = run(&[
        "batch",
        path.to_str().unwrap(),
        "--out-dir",
        out_dir.to_str().unwrap(),
    ]);
    assert_eq!(out.code, 4, "stdout: {} stderr: {}", out.stdout, out.stderr);
    assert_eq!(fs::read(&existing).unwrap(), b"sentinel");
    assert!(
        !out_dir.join("sprite.png").exists(),
        "wrote after preflight failed"
    );
    assert!(!out_dir.join("sprite.json").exists());

    let out = run(&[
        "batch",
        path.to_str().unwrap(),
        "--out-dir",
        out_dir.to_str().unwrap(),
        "--overwrite",
    ]);
    assert_eq!(out.code, 0, "stderr: {}", out.stderr);
    let replacement = fs::read(&existing).unwrap();
    assert_ne!(replacement, b"sentinel");
    assert_eq!(&replacement[..8], b"\x89PNG\r\n\x1a\n");
    assert_eq!(fs::read(&path).unwrap(), before, "source file modified");
}

#[test]
fn batch_invalid_parameters_exit_5_without_creating_outputs() {
    let dir = temp_dir();
    let path = save_project(&dir, "hero.pxproj");
    let path_str = path.to_str().unwrap();

    let cases: Vec<(&str, Vec<&str>)> = vec![
        ("extrude", vec!["--padding", "1", "--extrude", "2"]),
        ("frame_range", vec!["--frames", "9"]),
        ("frame_duplicate", vec!["--frames", "0,0"]),
        ("template", vec!["--frames", "0,1", "--template", "fixed"]),
        ("image_escape", vec!["--image", "../hero.png"]),
        ("name_escape", vec!["--name", "../hero"]),
        ("name_empty_path", vec!["--name", "a/b"]),
    ];
    for (label, extra) in cases {
        let out_dir = dir.join(format!("bad_{label}"));
        let mut args = vec!["batch", path_str, "--out-dir", out_dir.to_str().unwrap()];
        args.extend(extra);
        let out = run(&args);
        assert_eq!(
            out.code, 5,
            "{label}: stdout: {} stderr: {}",
            out.stdout, out.stderr
        );
        assert!(
            !out_dir.exists(),
            "{label}: output directory should not be created"
        );
    }

    let out = run(&[
        "batch",
        path_str,
        "--out-dir",
        dir.join("bad_preset").to_str().unwrap(),
        "--preset",
        "unknown",
    ]);
    assert_eq!(out.code, 2, "unknown preset should be a clap usage error");
}

#[test]
fn batch_qa_failure_exits_6_without_writing_files() {
    let dir = temp_dir();
    let path = save_reversed_tag_project(&dir);
    let out_dir = dir.join("out");

    let out = run(&[
        "batch",
        path.to_str().unwrap(),
        "--out-dir",
        out_dir.to_str().unwrap(),
    ]);
    assert_eq!(out.code, 6, "stderr: {}", out.stderr);
    let v = json_stdout(&out);
    assert_eq!(v["ok"], false);
    assert_eq!(v["qa"]["ok"], false);
    assert!(v["sheet"].is_null());
    assert_eq!(v["outputs"].as_array().unwrap().len(), 0);
    assert!(!out_dir.exists(), "QA failure must not write outputs");
}

// ---- schema ---------------------------------------------------------------

fn schema_branch<'a>(schema: &'a serde_json::Value, id: &str) -> Option<&'a serde_json::Value> {
    schema["oneOf"]
        .as_array()?
        .iter()
        .find(|branch| branch["properties"]["id"]["enum"][0].as_str() == Some(id))
}

#[test]
fn schema_outputs_all_commands_with_registry_versions_and_constraints() {
    let out = run(&["schema"]);
    assert_eq!(out.code, 0, "stderr: {}", out.stderr);
    assert!(
        out.stderr.is_empty(),
        "stderr should be empty: {}",
        out.stderr
    );
    assert_eq!(
        out.stdout.trim().lines().count(),
        1,
        "schema stdout must be exactly one JSON document"
    );

    let schema = json_stdout(&out);
    assert_eq!(schema["$schema"], pixel_core::schema::DIALECT);
    assert_eq!(schema["type"], "object");
    let branches = schema["oneOf"].as_array().unwrap();
    assert_eq!(branches.len(), 47);
    assert_eq!(branches.len(), pixel_core::Edit::IDS.len());

    for (index, id) in pixel_core::Edit::IDS.iter().enumerate() {
        let branch = &branches[index];
        assert_eq!(
            branch["properties"]["id"]["enum"][0].as_str(),
            Some(*id),
            "command order/id mismatch at {index}"
        );
        let required = branch["required"].as_array().unwrap();
        for field in ["id", "version", "params"] {
            assert!(
                required.iter().any(|item| item.as_str() == Some(field)),
                "{id} must require {field}"
            );
        }
        let expected_versions: Vec<u64> = (1..=2u32)
            .filter(|version| pixel_core::Edit::accepts_version(id, *version))
            .map(u64::from)
            .collect();
        let actual_versions: Vec<u64> = branch["properties"]["version"]["enum"]
            .as_array()
            .unwrap()
            .iter()
            .map(|value| value.as_u64().unwrap())
            .collect();
        assert_eq!(actual_versions, expected_versions, "versions for {id}");
        assert_eq!(
            branch["properties"]["params"]["type"], "object",
            "params type for {id}"
        );
        let expected_revision = &branch["properties"]["expected_revision"];
        assert_eq!(expected_revision["minimum"].as_f64(), Some(0.0));
        assert!(expected_revision["type"]
            .as_array()
            .unwrap()
            .iter()
            .any(|kind| kind == "integer"));
        assert!(expected_revision["type"]
            .as_array()
            .unwrap()
            .iter()
            .any(|kind| kind == "null"));
    }

    let stroke = schema_branch(&schema, "cel.stroke").unwrap();
    let stroke_params = &stroke["properties"]["params"];
    let stroke_required = stroke_params["required"].as_array().unwrap();
    for field in ["brush", "color", "frame", "layer", "points"] {
        assert!(stroke_required
            .iter()
            .any(|item| item.as_str() == Some(field)));
    }
    assert_eq!(
        stroke_params["properties"]["brush"]["$ref"],
        "#/$defs/BrushSpec"
    );
    let defs = &schema["$defs"];
    let brush = &defs["BrushSpec"]["properties"];
    assert_eq!(brush["size"]["minimum"].as_f64(), Some(1.0));
    assert_eq!(brush["size"]["maximum"].as_f64(), Some(64.0));
    assert_eq!(brush["opacity"]["minimum"].as_f64(), Some(0.0));
    assert_eq!(brush["opacity"]["maximum"].as_f64(), Some(255.0));
    assert_eq!(
        defs["BrushShape"]["oneOf"][0]["enum"][0].as_str(),
        Some("square")
    );
    assert_eq!(
        defs["Color"]["properties"]["r"]["maximum"].as_f64(),
        Some(255.0)
    );

    let duration = schema_branch(&schema, "frame.set_duration").unwrap();
    let duration_versions: Vec<u64> = duration["properties"]["version"]["enum"]
        .as_array()
        .unwrap()
        .iter()
        .map(|value| value.as_u64().unwrap())
        .collect();
    assert_eq!(duration_versions, vec![1]);
    let duration_param = &duration["properties"]["params"]["properties"]["duration_ms"];
    assert_eq!(duration_param["minimum"].as_f64(), Some(1.0));
    assert_eq!(duration_param["maximum"].as_f64(), Some(60_000.0));

    let layer_color = &schema_branch(&schema, "layer.set_color").unwrap()["properties"]["params"]
        ["properties"]["color"];
    assert_eq!(layer_color["maximum"].as_f64(), Some(7.0));
    assert!(layer_color["type"]
        .as_array()
        .unwrap()
        .iter()
        .any(|kind| kind == "null"));

    let layer_add_versions: Vec<u64> = schema_branch(&schema, "layer.add").unwrap()["properties"]
        ["version"]["enum"]
        .as_array()
        .unwrap()
        .iter()
        .map(|value| value.as_u64().unwrap())
        .collect();
    assert_eq!(layer_add_versions, vec![1, 2]);
    assert_eq!(
        schema_branch(&schema, "layer.flatten").unwrap()["properties"]["params"]["type"],
        "object"
    );
}

#[test]
fn schema_command_filters_single_command_and_prunes_definitions() {
    let out = run(&["schema", "--command", "cel.stroke"]);
    assert_eq!(out.code, 0, "stderr: {}", out.stderr);
    assert!(out.stderr.is_empty());
    assert_eq!(out.stdout.trim().lines().count(), 1);
    let schema = json_stdout(&out);
    assert_eq!(schema["title"], "Pixweft command: cel.stroke");
    let branches = schema["oneOf"].as_array().unwrap();
    assert_eq!(branches.len(), 1);
    assert_eq!(
        branches[0]["properties"]["id"]["enum"][0].as_str(),
        Some("cel.stroke")
    );
    let defs = schema["$defs"].as_object().unwrap();
    for name in ["BrushSpec", "BrushShape", "Color", "SelectionMask", "IRect"] {
        assert!(
            defs.contains_key(name),
            "missing reachable definition {name}"
        );
    }
    assert!(!defs.contains_key("BlendMode"));

    let flatten_out = run(&["schema", "--command", "layer.flatten"]);
    assert_eq!(flatten_out.code, 0, "stderr: {}", flatten_out.stderr);
    let flatten = json_stdout(&flatten_out);
    assert_eq!(flatten["oneOf"].as_array().unwrap().len(), 1);
    assert!(flatten.get("$defs").is_none());
}

#[test]
fn schema_unknown_command_exits_3_and_missing_value_exits_2() {
    let unknown = run(&["schema", "--command", "no.such.command"]);
    assert_eq!(unknown.code, 3, "stderr: {}", unknown.stderr);
    assert!(
        unknown.stdout.is_empty(),
        "failure must not print schema JSON"
    );
    assert!(
        unknown.stderr.contains("unknown command") && unknown.stderr.contains("no.such.command"),
        "stderr: {}",
        unknown.stderr
    );

    let missing = run(&["schema", "--command"]);
    assert_eq!(missing.code, 2, "clap usage error");
    assert!(missing.stdout.is_empty());
}
