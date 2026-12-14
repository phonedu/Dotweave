//! End-to-end CLI tests: run the real `pixel-cli` binary against generated
//! `.pxproj` projects and assert JSON shape, PNG output, source-file immutability,
//! overwrite protection, and exit codes.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};

use pixel_core::{Cel, Color, Document, Frame, Image, Layer, Palette, Size2};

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
