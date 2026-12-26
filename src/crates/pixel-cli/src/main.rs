//! `pixel-cli` — headless CLI for Pixweft.
//!
//! Subcommands: `inspect`, `export`, `qa`, `batch`, `verify-watermark`,
//! `schema`, `version`.
//!
//! Contract (see `docs/ARCHITECTURE.md` and `docs/CLI.md`):
//!
//! - `stdout` carries exactly one JSON document on success; `stderr` carries
//!   diagnostics only. The single exception is the top-level `--version`/`-V`
//!   flag, which prints `pixel-cli <package.version>` and exits `0` even
//!   though a subcommand is otherwise required. It is not propagated to
//!   subcommands.
//! - `qa` and `batch` also print one JSON document when QA fails (exit `6`);
//!   other failures print diagnostics to `stderr` only.
//! - Exit codes: `0` success, `2` usage error (emitted by clap), `3` input
//!   error (project missing/corrupt), `4` output error (target exists without
//!   `--overwrite`, or write failure), `5` render/export error, `6` QA check
//!   failed, `70` internal.
//! - `inspect`, `export`, `qa`, `batch`, `schema`, and `verify-watermark`
//!   never modify the source `.pxproj` (only `schema` takes no file). An unknown
//!   `schema --command` id is an input error (exit `3`).

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use clap::{Parser, Subcommand, ValueEnum};
use pixel_core::{ColorMode, Document};
use pixel_io::open;
use pixel_render::{
    composite_background, encode_png, encode_sprite_sheet, render_frame, supports_scale,
    AnimationFrame, SpriteSheetFormat, SpriteSheetOptions, SpriteTag,
};
use sha2::{Digest, Sha256};

/// Exit codes. `2` is not listed here because clap emits it directly for
/// usage/parse errors.
mod exit {
    pub const OK: u8 = 0;
    pub const INPUT: u8 = 3;
    pub const OUTPUT: u8 = 4;
    pub const RENDER: u8 = 5;
    pub const QA: u8 = 6;
    pub const INTERNAL: u8 = 70;
}

/// A categorized CLI failure: message (for stderr) plus exit code.
#[derive(Debug)]
enum CliError {
    Input(String),
    Output(String),
    Render(String),
    Internal(String),
}

impl CliError {
    fn code(&self) -> u8 {
        match self {
            CliError::Input(_) => exit::INPUT,
            CliError::Output(_) => exit::OUTPUT,
            CliError::Render(_) => exit::RENDER,
            CliError::Internal(_) => exit::INTERNAL,
        }
    }
}

impl std::fmt::Display for CliError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            CliError::Input(m)
            | CliError::Output(m)
            | CliError::Render(m)
            | CliError::Internal(m) => {
                write!(f, "{m}")
            }
        }
    }
}

#[derive(Parser)]
#[command(name = "pixel-cli", about = "Pixweft headless CLI", version)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Clone, Copy, Debug, ValueEnum)]
enum PresetArg {
    Generic,
    #[value(name = "aseprite-hash")]
    AsepriteHash,
    #[value(name = "aseprite-array")]
    AsepriteArray,
}

impl PresetArg {
    fn format(self) -> SpriteSheetFormat {
        match self {
            PresetArg::Generic => SpriteSheetFormat::Generic,
            PresetArg::AsepriteHash => SpriteSheetFormat::AsepriteHash,
            PresetArg::AsepriteArray => SpriteSheetFormat::AsepriteArray,
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            PresetArg::Generic => "generic",
            PresetArg::AsepriteHash => "aseprite-hash",
            PresetArg::AsepriteArray => "aseprite-array",
        }
    }
}

#[derive(Subcommand)]
enum Command {
    /// Inspect a `.pxproj` project and print a document summary as JSON.
    Inspect {
        /// Path to the `.pxproj` project file.
        file: std::path::PathBuf,
    },
    /// Export a frame of a `.pxproj` project to a PNG file.
    Export {
        /// Path to the `.pxproj` project file.
        file: std::path::PathBuf,
        /// Output PNG path.
        #[arg(long)]
        output: std::path::PathBuf,
        /// Frame index (0-based). Defaults to 0.
        #[arg(long, default_value_t = 0)]
        frame: usize,
        /// Nearest-neighbor scale factor: 1, 2, or 4.
        #[arg(long, default_value_t = 1, value_parser = parse_scale)]
        scale: u32,
        /// Replace the output file if it already exists.
        #[arg(long)]
        overwrite: bool,
    },
    /// Validate a `.pxproj` project and print a QA JSON report.
    Qa {
        /// Path to the `.pxproj` project file.
        file: std::path::PathBuf,
    },
    /// Open a project, export frame PNGs and a sprite sheet, and print one JSON
    /// report including QA results and output digests.
    Batch {
        /// Path to the `.pxproj` project file.
        file: std::path::PathBuf,
        /// Directory where exported files are written (created if needed).
        #[arg(long)]
        out_dir: std::path::PathBuf,
        /// Frame indices to export as individual `frame_0000.png` PNGs.
        #[arg(long, value_delimiter = ',')]
        png_frames: Vec<usize>,
        /// Frame indices included in the sprite sheet, in export order.
        /// Defaults to all frames.
        #[arg(long, value_delimiter = ',')]
        frames: Vec<usize>,
        /// Nearest-neighbor scale factor: 1, 2, 4, or 8.
        #[arg(long, default_value_t = 1, value_parser = parse_batch_scale)]
        scale: u32,
        /// Composite the document background color into exported pixels.
        #[arg(long)]
        background: bool,
        /// Replace existing output files.
        #[arg(long)]
        overwrite: bool,
        /// Sprite sheet JSON layout preset.
        #[arg(long, value_enum, default_value_t = PresetArg::Generic)]
        preset: PresetArg,
        /// Sprite sheet columns; 0 picks up to 8 columns automatically.
        #[arg(long, default_value_t = 0)]
        columns: u32,
        /// Transparent gap between cells.
        #[arg(long, default_value_t = 0)]
        spacing: u32,
        /// Transparent border around the whole sheet.
        #[arg(long, default_value_t = 0)]
        margin: u32,
        /// Transparent padding around each frame.
        #[arg(long, default_value_t = 0)]
        padding: u32,
        /// Edge extrusion inside padding (must not exceed padding).
        #[arg(long, default_value_t = 0)]
        extrude: u32,
        /// Sprite sheet name used by JSON metadata and default image stem.
        #[arg(long)]
        name: Option<String>,
        /// Sprite sheet PNG file name (must end with `.png`).
        #[arg(long)]
        image: Option<String>,
        /// Frame name template, e.g. `{name}_{index1}`.
        #[arg(long)]
        template: Option<String>,
    },
    /// Verify the invisible trace id in a PNG/APNG exported by Pixweft.
    VerifyWatermark {
        /// Path to the PNG/APNG file.
        file: std::path::PathBuf,
    },
    /// Print the JSON Schema (Draft 2020-12) for the wire command envelope.
    Schema {
        /// Restrict output to a single command id (for example `cel.stroke`).
        #[arg(long)]
        command: Option<String>,
    },
    /// Print the CLI name and version as JSON.
    Version,
}

/// clap value parser restricting `--scale` to the supported legacy factors.
fn parse_scale(raw: &str) -> Result<u32, String> {
    match raw {
        "1" => Ok(1),
        "2" => Ok(2),
        "4" => Ok(4),
        other => Err(format!("invalid scale {other:?} (expected 1, 2, or 4)")),
    }
}

/// Batch shares the renderer's full scale set (1/2/4/8).
fn parse_batch_scale(raw: &str) -> Result<u32, String> {
    let scale: u32 = raw
        .parse()
        .map_err(|_| format!("invalid scale {raw:?} (expected 1, 2, 4, or 8)"))?;
    if supports_scale(scale) {
        Ok(scale)
    } else {
        Err(format!("invalid scale {raw:?} (expected 1, 2, 4, or 8)"))
    }
}

// ---- JSON output models ---------------------------------------------------

#[derive(serde::Serialize)]
struct CanvasJson {
    width: u32,
    height: u32,
}

#[derive(serde::Serialize)]
struct LayerJson {
    id: String,
    name: String,
    visible: bool,
    locked: bool,
    opacity: u8,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct FrameJson {
    id: String,
    duration_ms: u32,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct InspectOutput {
    path: String,
    name: String,
    canvas: CanvasJson,
    color_mode: String,
    layer_count: usize,
    frame_count: usize,
    cel_count: usize,
    palette_color_count: usize,
    layers: Vec<LayerJson>,
    frames: Vec<FrameJson>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ExportOutput {
    path: String,
    frame: usize,
    scale: u32,
    width: u32,
    height: u32,
    hash: String,
}

#[derive(serde::Serialize)]
struct VersionOutput {
    name: &'static str,
    version: &'static str,
}

#[derive(serde::Serialize)]
struct QaCheck {
    id: &'static str,
    ok: bool,
    detail: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct FrameQa {
    index: usize,
    id: String,
    duration_ms: u32,
    width: u32,
    height: u32,
    non_transparent_pixels: usize,
    opaque_pixels: usize,
    semi_transparent_pixels: usize,
    empty: bool,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct QaReport {
    ok: bool,
    path: String,
    document_hash: String,
    document: InspectOutput,
    checks: Vec<QaCheck>,
    frame_stats: Vec<FrameQa>,
    warnings: Vec<String>,
    errors: Vec<String>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct OutputFile {
    kind: &'static str,
    path: String,
    bytes: usize,
    sha256: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    frame_index: Option<usize>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct SheetOutputInfo {
    format: &'static str,
    name: String,
    image: String,
    json: String,
    columns: u32,
    rows: u32,
    width: u32,
    height: u32,
    frame_indices: Vec<usize>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct BatchOutput {
    ok: bool,
    file: String,
    qa: QaReport,
    sheet: Option<SheetOutputInfo>,
    outputs: Vec<OutputFile>,
}

struct BatchArgs {
    file: PathBuf,
    out_dir: PathBuf,
    png_frames: Vec<usize>,
    frames: Vec<usize>,
    scale: u32,
    background: bool,
    overwrite: bool,
    preset: PresetArg,
    columns: u32,
    spacing: u32,
    margin: u32,
    padding: u32,
    extrude: u32,
    name: Option<String>,
    image: Option<String>,
    template: Option<String>,
}

// ---- commands -------------------------------------------------------------

fn color_mode_str(mode: ColorMode) -> &'static str {
    match mode {
        ColorMode::Rgba8 => "rgba8",
    }
}

fn to_json<T: serde::Serialize>(value: &T, what: &str) -> Result<String, CliError> {
    serde_json::to_string(value)
        .map_err(|e| CliError::Internal(format!("serialize {what} output: {e}")))
}

fn open_document(file: &Path) -> Result<Document, CliError> {
    open(file).map_err(|e| CliError::Input(format!("cannot open {}: {e}", file.display())))
}

fn inspect_document(file: &Path, doc: &Document) -> InspectOutput {
    let layers = doc
        .layers()
        .iter()
        .map(|l| LayerJson {
            id: l.id().clone(),
            name: l.name().to_string(),
            visible: l.visible(),
            locked: l.locked(),
            opacity: l.opacity(),
        })
        .collect();

    let frames = doc
        .frames()
        .iter()
        .map(|f| FrameJson {
            id: f.id().clone(),
            duration_ms: f.duration_ms(),
        })
        .collect();

    InspectOutput {
        path: file.to_string_lossy().into_owned(),
        name: doc.name().to_string(),
        canvas: CanvasJson {
            width: doc.canvas().width,
            height: doc.canvas().height,
        },
        color_mode: color_mode_str(doc.color_mode()).to_string(),
        layer_count: doc.layers().len(),
        frame_count: doc.frames().len(),
        cel_count: doc.cels().len(),
        palette_color_count: doc.palette().len(),
        layers,
        frames,
    }
}

fn run_inspect(file: &Path) -> Result<String, CliError> {
    let doc = open_document(file)?;
    to_json(&inspect_document(file, &doc), "inspect")
}

fn run_export(
    file: &Path,
    output: &Path,
    frame: usize,
    scale: u32,
    overwrite: bool,
) -> Result<String, CliError> {
    let doc = open_document(file)?;

    if output.exists() && !overwrite {
        return Err(CliError::Output(format!(
            "output file already exists (pass --overwrite to replace): {}",
            output.display()
        )));
    }

    let rgba = render_frame(&doc, frame, false, scale)
        .map_err(|e| CliError::Render(format!("render frame {frame}: {e}")))?;
    let rgba = composite_background(&rgba, doc.background_color());

    let canvas = doc.canvas();
    let width = canvas.width * scale;
    let height = canvas.height * scale;

    let png = encode_png(width, height, &rgba)
        .map_err(|e| CliError::Render(format!("encode PNG: {e}")))?;

    fs::write(output, &png.bytes)
        .map_err(|e| CliError::Output(format!("cannot write {}: {e}", output.display())))?;

    let result = ExportOutput {
        path: output.to_string_lossy().into_owned(),
        frame,
        scale,
        width,
        height,
        hash: png.pixel_hash,
    };

    to_json(&result, "export")
}

fn run_version() -> Result<String, CliError> {
    let output = VersionOutput {
        name: env!("CARGO_PKG_NAME"),
        version: env!("CARGO_PKG_VERSION"),
    };
    to_json(&output, "version")
}

fn run_schema(command: Option<&str>) -> Result<String, CliError> {
    let schema = match command {
        Some(id) => pixel_core::schema::command_schema_for(id)
            .ok_or_else(|| CliError::Input(format!("unknown command `{id}`")))?,
        None => pixel_core::schema::command_schema(),
    };
    to_json(&schema, "schema")
}

fn run_verify_watermark(file: &Path) -> Result<String, CliError> {
    let bytes = fs::read(file)
        .map_err(|e| CliError::Input(format!("cannot read {}: {e}", file.display())))?;
    match pixel_io::verify_png_trace(&bytes) {
        Ok(Some(export_id)) => Ok(serde_json::json!({
            "path": file.display().to_string(),
            "found": true,
            "exportId": export_id,
        })
        .to_string()),
        Ok(None) => Ok(serde_json::json!({
            "path": file.display().to_string(),
            "found": false,
            "exportId": null,
        })
        .to_string()),
        Err(e) => Err(CliError::Input(format!("not a readable PNG: {e}"))),
    }
}

// ---- QA -------------------------------------------------------------------

fn push_check(
    checks: &mut Vec<QaCheck>,
    errors: &mut Vec<String>,
    id: &'static str,
    problems: Vec<String>,
    ok_detail: String,
) {
    if problems.is_empty() {
        checks.push(QaCheck {
            id,
            ok: true,
            detail: ok_detail,
        });
    } else {
        for problem in &problems {
            errors.push(format!("{id}: {problem}"));
        }
        checks.push(QaCheck {
            id,
            ok: false,
            detail: problems.join("; "),
        });
    }
}

fn qa_layers(doc: &Document) -> Vec<String> {
    let mut problems = Vec::new();
    let mut seen = HashSet::new();
    for layer in doc.layers() {
        if !seen.insert(layer.id().as_str()) {
            problems.push(format!("duplicate layer id {:?}", layer.id()));
        }
    }
    for layer in doc.layers() {
        if let Some(parent) = layer.group() {
            if parent == layer.id() {
                problems.push(format!("layer {:?} is its own group parent", layer.id()));
                continue;
            }
            let Some(parent_layer) = doc.layers().iter().find(|l| l.id() == parent) else {
                problems.push(format!(
                    "layer {:?} references missing group {:?}",
                    layer.id(),
                    parent
                ));
                continue;
            };
            if !parent_layer.is_group() {
                problems.push(format!(
                    "layer {:?} references non-group parent {:?}",
                    layer.id(),
                    parent
                ));
            }
            // Walk the parent chain to catch cycles even if a group flag is
            // accidentally missing somewhere in the loop.
            let mut cursor = parent_layer.group();
            let mut guard = 0usize;
            while let Some(next) = cursor {
                guard += 1;
                if guard > doc.layers().len() + 1 {
                    problems.push(format!("layer {:?} group chain cycles", layer.id()));
                    break;
                }
                if next == layer.id() {
                    problems.push(format!("layer {:?} group chain cycles", layer.id()));
                    break;
                }
                cursor = doc
                    .layers()
                    .iter()
                    .find(|l| l.id() == next)
                    .and_then(|l| l.group());
            }
        }
    }
    problems
}

fn qa_frames(doc: &Document) -> Vec<String> {
    let mut problems = Vec::new();
    let mut seen = HashSet::new();
    for frame in doc.frames() {
        if !seen.insert(frame.id().as_str()) {
            problems.push(format!("duplicate frame id {:?}", frame.id()));
        }
        if frame.duration_ms() == 0 {
            problems.push(format!("frame {:?} has zero duration", frame.id()));
        }
    }
    problems
}

fn qa_cels(doc: &Document) -> Vec<String> {
    let mut problems = Vec::new();
    let layers: HashSet<&str> = doc.layers().iter().map(|l| l.id().as_str()).collect();
    let frames: HashSet<&str> = doc.frames().iter().map(|f| f.id().as_str()).collect();
    let mut seen = HashSet::new();
    let canvas = doc.canvas();
    for cel in doc.cels() {
        if !seen.insert((cel.layer().as_str(), cel.frame().as_str())) {
            problems.push(format!(
                "duplicate cel for layer {:?} frame {:?}",
                cel.layer(),
                cel.frame()
            ));
        }
        if !layers.contains(cel.layer().as_str()) {
            problems.push(format!("cel references missing layer {:?}", cel.layer()));
        }
        if !frames.contains(cel.frame().as_str()) {
            problems.push(format!("cel references missing frame {:?}", cel.frame()));
        }
        let image = cel.image();
        if image.width() != canvas.width || image.height() != canvas.height {
            problems.push(format!(
                "cel {:?}/{:?} image is {}x{}, expected {}x{}",
                cel.layer(),
                cel.frame(),
                image.width(),
                image.height(),
                canvas.width,
                canvas.height
            ));
        }
    }
    problems
}

fn qa_tags(doc: &Document) -> Vec<String> {
    let mut problems = Vec::new();
    let mut seen = HashSet::new();
    for tag in doc.tags() {
        if !seen.insert(tag.id()) {
            problems.push(format!("duplicate tag id {:?}", tag.id()));
        }
        let from = doc.frames().iter().position(|f| f.id() == tag.from());
        let to = doc.frames().iter().position(|f| f.id() == tag.to());
        match (from, to) {
            (Some(from_index), Some(to_index)) => {
                if from_index > to_index {
                    problems.push(format!(
                        "tag {:?} starts at frame {from_index} after its end {to_index}",
                        tag.name()
                    ));
                }
            }
            _ => problems.push(format!("tag {:?} references a missing frame", tag.name())),
        }
    }
    problems
}

fn frame_stats(
    doc: &Document,
    index: usize,
    frame_id: &str,
    duration_ms: u32,
) -> Result<FrameQa, CliError> {
    let canvas = doc.canvas();
    let rgba = render_frame(doc, index, false, 1)
        .map_err(|e| CliError::Render(format!("render frame {index}: {e}")))?;
    let mut non_transparent = 0usize;
    let mut opaque = 0usize;
    let mut semi = 0usize;
    for pixel in rgba.as_chunks::<4>().0 {
        match pixel[3] {
            0 => {}
            255 => {
                non_transparent += 1;
                opaque += 1;
            }
            _ => {
                non_transparent += 1;
                semi += 1;
            }
        }
    }
    Ok(FrameQa {
        index,
        id: frame_id.to_string(),
        duration_ms,
        width: canvas.width,
        height: canvas.height,
        non_transparent_pixels: non_transparent,
        opaque_pixels: opaque,
        semi_transparent_pixels: semi,
        empty: non_transparent == 0,
    })
}

fn build_qa(file: &Path, doc: &Document) -> Result<QaReport, CliError> {
    let document = inspect_document(file, doc);
    let mut checks = Vec::new();
    let mut errors = Vec::new();
    let mut warnings = Vec::new();

    let canvas = doc.canvas();
    let canvas_problems = if canvas.width == 0 || canvas.height == 0 {
        vec!["canvas has a zero dimension".to_string()]
    } else {
        Vec::new()
    };
    push_check(
        &mut checks,
        &mut errors,
        "canvas",
        canvas_problems,
        format!("{}x{}", canvas.width, canvas.height),
    );

    let layer_problems = qa_layers(doc);
    push_check(
        &mut checks,
        &mut errors,
        "layers",
        layer_problems,
        format!("{} layers", doc.layers().len()),
    );

    let frame_problems = qa_frames(doc);
    let frames_empty = doc.frames().is_empty();
    let mut frame_problems = frame_problems;
    if frames_empty {
        frame_problems.push("project has no frames".to_string());
    }
    push_check(
        &mut checks,
        &mut errors,
        "frames",
        frame_problems,
        format!("{} frames", doc.frames().len()),
    );

    let cel_problems = qa_cels(doc);
    push_check(
        &mut checks,
        &mut errors,
        "cels",
        cel_problems,
        format!("{} cels", doc.cels().len()),
    );

    let tag_problems = qa_tags(doc);
    push_check(
        &mut checks,
        &mut errors,
        "tags",
        tag_problems,
        format!("{} tags", doc.tags().len()),
    );

    let mut stats = Vec::new();
    let mut render_problems = Vec::new();
    for (index, frame) in doc.frames().iter().enumerate() {
        match frame_stats(doc, index, frame.id(), frame.duration_ms()) {
            Ok(entry) => {
                if entry.empty {
                    warnings.push(format!("frame {index} ({}) is fully transparent", entry.id));
                }
                stats.push(entry);
            }
            Err(e) => render_problems.push(e.to_string()),
        }
    }
    if doc.frames().is_empty() {
        render_problems.push("no frames to render".to_string());
    }
    push_check(
        &mut checks,
        &mut errors,
        "render",
        render_problems,
        format!("{} frames rendered", stats.len()),
    );

    if !doc.layers().iter().any(|l| l.visible()) {
        warnings.push("all layers are hidden; exported frames will be transparent".to_string());
    }

    let ok = errors.is_empty() && checks.iter().all(|check| check.ok);
    Ok(QaReport {
        ok,
        path: file.to_string_lossy().into_owned(),
        document_hash: doc.hash(),
        document,
        checks,
        frame_stats: stats,
        warnings,
        errors,
    })
}

fn run_qa(file: &Path) -> Result<(String, u8), CliError> {
    let doc = open_document(file)?;
    let report = build_qa(file, &doc)?;
    let code = if report.ok { exit::OK } else { exit::QA };
    Ok((to_json(&report, "qa")?, code))
}

// ---- batch ----------------------------------------------------------------

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

fn valid_file_component(value: &str) -> bool {
    !value.is_empty()
        && value != "."
        && value != ".."
        && !value.ends_with(['.', ' '])
        && !value.chars().any(|c| {
            c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')
        })
}

fn sheet_naming(name: Option<&str>, image: Option<&str>) -> Result<(String, String), CliError> {
    let name = name
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("sprite");
    if name.chars().count() > 120 {
        return Err(CliError::Render(
            "sprite sheet name must be at most 120 characters".to_string(),
        ));
    }
    if !valid_file_component(name) {
        return Err(CliError::Render(format!(
            "invalid sprite sheet name {name:?}: must be a single file-safe name"
        )));
    }
    let image = image
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("{name}.png"));
    if image.chars().count() > 120 {
        return Err(CliError::Render(
            "sprite sheet image name must be at most 120 characters".to_string(),
        ));
    }
    if !valid_file_component(&image) || !image.to_ascii_lowercase().ends_with(".png") {
        return Err(CliError::Render(format!(
            "invalid sprite sheet image {image:?}: must be a single file-safe name ending in .png"
        )));
    }
    Ok((name.to_string(), image))
}

fn unique_frame_indices(
    indices: &[usize],
    label: &str,
    frame_count: usize,
) -> Result<Vec<usize>, CliError> {
    let mut out = Vec::with_capacity(indices.len());
    let mut seen = HashSet::new();
    for &index in indices {
        if !seen.insert(index) {
            return Err(CliError::Render(format!(
                "{label} lists frame index {index} more than once"
            )));
        }
        if index >= frame_count {
            return Err(CliError::Render(format!(
                "{label} frame index {index} out of range (project has {frame_count} frames)"
            )));
        }
        out.push(index);
    }
    Ok(out)
}

fn sprite_tags_for_selection(doc: &Document, selected: &[usize]) -> Vec<SpriteTag> {
    doc.tags()
        .iter()
        .filter_map(|tag| {
            let from_doc = doc.frames().iter().position(|f| f.id() == tag.from())?;
            let to_doc = doc.frames().iter().position(|f| f.id() == tag.to())?;
            let from = selected.iter().position(|&index| index == from_doc)?;
            let to = selected.iter().position(|&index| index == to_doc)?;
            Some(SpriteTag {
                name: tag.name().to_string(),
                from: from as u32,
                to: to as u32,
                direction: tag.direction().as_str().to_string(),
                color: tag.color(),
            })
        })
        .collect()
}

fn render_frame_rgba(
    doc: &Document,
    index: usize,
    scale: u32,
    background: bool,
) -> Result<Vec<u8>, CliError> {
    let rgba = render_frame(doc, index, false, scale)
        .map_err(|e| CliError::Render(format!("render frame {index}: {e}")))?;
    if background {
        Ok(composite_background(&rgba, doc.background_color()))
    } else {
        Ok(rgba)
    }
}

fn sheet_dimensions(
    frame_width: u32,
    frame_height: u32,
    count: usize,
    columns: u32,
    spacing: u32,
    margin: u32,
    padding: u32,
) -> (u32, u32) {
    let cols = u64::from(columns);
    let rows = (count as u64).div_ceil(cols);
    let cell_width = u64::from(frame_width) + u64::from(padding) * 2;
    let cell_height = u64::from(frame_height) + u64::from(padding) * 2;
    let width =
        u64::from(margin) * 2 + cols * cell_width + cols.saturating_sub(1) * u64::from(spacing);
    let height =
        u64::from(margin) * 2 + rows * cell_height + rows.saturating_sub(1) * u64::from(spacing);
    (width as u32, height as u32)
}

fn run_batch(args: &BatchArgs) -> Result<(String, u8), CliError> {
    let doc = open_document(&args.file)?;
    let qa = build_qa(&args.file, &doc)?;
    if !qa.ok {
        let output = BatchOutput {
            ok: false,
            file: args.file.to_string_lossy().into_owned(),
            qa,
            sheet: None,
            outputs: Vec::new(),
        };
        return Ok((to_json(&output, "batch")?, exit::QA));
    }

    let frame_count = doc.frames().len();
    let png_frames = if args.png_frames.is_empty() {
        vec![0]
    } else {
        unique_frame_indices(&args.png_frames, "--png-frames", frame_count)?
    };
    let sheet_frames = if args.frames.is_empty() {
        (0..frame_count).collect()
    } else {
        unique_frame_indices(&args.frames, "--frames", frame_count)?
    };

    if !supports_scale(args.scale) {
        return Err(CliError::Render(format!(
            "unsupported scale {} (expected 1, 2, 4, or 8)",
            args.scale
        )));
    }
    if args.extrude > args.padding {
        return Err(CliError::Render(
            "extrude must not exceed padding".to_string(),
        ));
    }
    let template = args
        .template
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("{name}_{index}");
    if template.chars().count() > 120 {
        return Err(CliError::Render(
            "sprite sheet template must be at most 120 characters".to_string(),
        ));
    }
    if sheet_frames.len() > 1 && !template.contains("{index}") && !template.contains("{index1}") {
        return Err(CliError::Render(
            "sprite sheet frame template must contain {index} or {index1} for multiple frames"
                .to_string(),
        ));
    }
    let (name, image) = sheet_naming(args.name.as_deref(), args.image.as_deref())?;
    let json_name = Path::new(&image)
        .with_extension("json")
        .to_string_lossy()
        .into_owned();
    let columns = if args.columns == 0 {
        sheet_frames.len().min(8) as u32
    } else {
        args.columns
    };
    let effective_columns = columns.clamp(1, sheet_frames.len() as u32);

    let canvas = doc.canvas();
    let width = canvas.width * args.scale;
    let height = canvas.height * args.scale;

    // Render and encode everything before touching the output directory so a
    // render failure cannot leave a half-written batch behind.
    let mut frame_pngs: Vec<(usize, PathBuf, Vec<u8>)> = Vec::with_capacity(png_frames.len());
    for &index in &png_frames {
        let rgba = render_frame_rgba(&doc, index, args.scale, args.background)?;
        let png = encode_png(width, height, &rgba)
            .map_err(|e| CliError::Render(format!("encode frame {index} PNG: {e}")))?;
        frame_pngs.push((
            index,
            args.out_dir.join(format!("frame_{index:04}.png")),
            png.bytes,
        ));
    }

    let mut frames = Vec::with_capacity(sheet_frames.len());
    for &index in &sheet_frames {
        let rgba = render_frame_rgba(&doc, index, args.scale, args.background)?;
        frames.push(AnimationFrame {
            rgba,
            delay_ms: doc.frames()[index].duration_ms(),
        });
    }
    let options = SpriteSheetOptions {
        columns: effective_columns,
        spacing: args.spacing,
        margin: args.margin,
        padding: args.padding,
        extrude: args.extrude,
        format: args.preset.format(),
        name: name.clone(),
        image: image.clone(),
        template: template.to_string(),
    };
    let tags = sprite_tags_for_selection(&doc, &sheet_frames);
    let sheet = encode_sprite_sheet(width, height, &frames, options, &tags)
        .map_err(|e| CliError::Render(format!("encode sprite sheet: {e}")))?;
    let sheet_png_path = args.out_dir.join(&image);
    let sheet_json_path = args.out_dir.join(&json_name);
    let sheet_png_bytes = sheet.png;
    let sheet_json_bytes = sheet.json.into_bytes();

    // Preflight every target before writing anything.
    let mut planned_paths = Vec::with_capacity(frame_pngs.len() + 2);
    for (_, path, _) in &frame_pngs {
        planned_paths.push(path.clone());
    }
    planned_paths.push(sheet_png_path.clone());
    planned_paths.push(sheet_json_path.clone());
    let mut seen_paths = HashSet::new();
    for path in &planned_paths {
        if !seen_paths.insert(path.clone()) {
            return Err(CliError::Render(format!(
                "output path collision in batch: {}",
                path.display()
            )));
        }
        if path.exists() && !args.overwrite {
            return Err(CliError::Output(format!(
                "output file already exists (pass --overwrite to replace): {}",
                path.display()
            )));
        }
    }

    fs::create_dir_all(&args.out_dir).map_err(|e| {
        CliError::Output(format!(
            "cannot create output directory {}: {e}",
            args.out_dir.display()
        ))
    })?;
    let write_file = |path: &Path, bytes: &[u8]| -> Result<(), CliError> {
        fs::write(path, bytes)
            .map_err(|e| CliError::Output(format!("cannot write {}: {e}", path.display())))
    };

    let mut outputs = Vec::with_capacity(frame_pngs.len() + 2);
    for (index, path, bytes) in &frame_pngs {
        write_file(path, bytes)?;
        outputs.push(OutputFile {
            kind: "framePng",
            path: path.to_string_lossy().into_owned(),
            bytes: bytes.len(),
            sha256: sha256_hex(bytes),
            frame_index: Some(*index),
        });
    }
    write_file(&sheet_png_path, &sheet_png_bytes)?;
    outputs.push(OutputFile {
        kind: "spriteSheetPng",
        path: sheet_png_path.to_string_lossy().into_owned(),
        bytes: sheet_png_bytes.len(),
        sha256: sha256_hex(&sheet_png_bytes),
        frame_index: None,
    });
    write_file(&sheet_json_path, &sheet_json_bytes)?;
    outputs.push(OutputFile {
        kind: "spriteSheetJson",
        path: sheet_json_path.to_string_lossy().into_owned(),
        bytes: sheet_json_bytes.len(),
        sha256: sha256_hex(&sheet_json_bytes),
        frame_index: None,
    });

    let rows = (sheet_frames.len() as u64).div_ceil(u64::from(effective_columns)) as u32;
    let (sheet_width, sheet_height) = sheet_dimensions(
        width,
        height,
        sheet_frames.len(),
        effective_columns,
        args.spacing,
        args.margin,
        args.padding,
    );
    let output = BatchOutput {
        ok: true,
        file: args.file.to_string_lossy().into_owned(),
        qa,
        sheet: Some(SheetOutputInfo {
            format: args.preset.as_str(),
            name,
            image,
            json: json_name,
            columns: effective_columns,
            rows,
            width: sheet_width,
            height: sheet_height,
            frame_indices: sheet_frames,
        }),
        outputs,
    };
    Ok((to_json(&output, "batch")?, exit::OK))
}

fn finish(result: Result<String, CliError>) -> ExitCode {
    match result {
        Ok(json) => {
            println!("{json}");
            ExitCode::from(exit::OK)
        }
        Err(e) => {
            eprintln!("error: {e}");
            ExitCode::from(e.code())
        }
    }
}

fn finish_code(result: Result<(String, u8), CliError>) -> ExitCode {
    match result {
        Ok((json, code)) => {
            println!("{json}");
            ExitCode::from(code)
        }
        Err(e) => {
            eprintln!("error: {e}");
            ExitCode::from(e.code())
        }
    }
}

fn main() -> ExitCode {
    let cli = Cli::parse();

    match cli.command {
        Command::Inspect { file } => finish(run_inspect(&file)),
        Command::Export {
            file,
            output,
            frame,
            scale,
            overwrite,
        } => finish(run_export(&file, &output, frame, scale, overwrite)),
        Command::Qa { file } => finish_code(run_qa(&file)),
        Command::Batch {
            file,
            out_dir,
            png_frames,
            frames,
            scale,
            background,
            overwrite,
            preset,
            columns,
            spacing,
            margin,
            padding,
            extrude,
            name,
            image,
            template,
        } => finish_code(run_batch(&BatchArgs {
            file,
            out_dir,
            png_frames,
            frames,
            scale,
            background,
            overwrite,
            preset,
            columns,
            spacing,
            margin,
            padding,
            extrude,
            name,
            image,
            template,
        })),
        Command::VerifyWatermark { file } => finish(run_verify_watermark(&file)),
        Command::Schema { command } => finish(run_schema(command.as_deref())),
        Command::Version => finish(run_version()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exit_codes_are_stable() {
        assert_eq!(exit::OK, 0);
        assert_eq!(exit::INPUT, 3);
        assert_eq!(exit::OUTPUT, 4);
        assert_eq!(exit::RENDER, 5);
        assert_eq!(exit::QA, 6);
        assert_eq!(exit::INTERNAL, 70);
    }

    #[test]
    fn cli_error_maps_to_exit_code() {
        assert_eq!(CliError::Input("x".into()).code(), 3);
        assert_eq!(CliError::Output("x".into()).code(), 4);
        assert_eq!(CliError::Render("x".into()).code(), 5);
        assert_eq!(CliError::Internal("x".into()).code(), 70);
    }

    #[test]
    fn version_json_has_name_and_version() {
        let value = serde_json::to_value(VersionOutput {
            name: "pixel-cli",
            version: "0.1.0",
        })
        .unwrap();
        assert_eq!(value["name"], "pixel-cli");
        assert_eq!(value["version"], "0.1.0");
    }

    #[test]
    fn scale_parser_accepts_only_legacy_and_batch_scale_factors() {
        assert_eq!(parse_scale("1").unwrap(), 1);
        assert_eq!(parse_scale("2").unwrap(), 2);
        assert_eq!(parse_scale("4").unwrap(), 4);
        assert!(parse_scale("3").is_err());
        assert!(parse_scale("0").is_err());
        assert!(parse_scale("abc").is_err());

        assert_eq!(parse_batch_scale("8").unwrap(), 8);
        assert!(parse_batch_scale("3").is_err());
        assert!(parse_batch_scale("0").is_err());
    }

    #[test]
    fn color_mode_serializes_to_rgba8() {
        assert_eq!(color_mode_str(ColorMode::Rgba8), "rgba8");
    }

    #[test]
    fn sheet_naming_rejects_path_escapes() {
        assert!(sheet_naming(Some("../sprite"), None).is_err());
        assert!(sheet_naming(Some("ok"), Some("a/b.png")).is_err());
        assert!(sheet_naming(Some("ok"), Some("atlas.json")).is_err());
        assert_eq!(
            sheet_naming(Some("hero"), None).unwrap(),
            ("hero".to_string(), "hero.png".to_string())
        );
        assert_eq!(
            sheet_naming(None, Some("atlas.png")).unwrap(),
            ("sprite".to_string(), "atlas.png".to_string())
        );
    }

    #[test]
    fn sha256_hex_matches_known_vector() {
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn sheet_dimensions_account_for_margin_padding_and_spacing() {
        let (w, h) = sheet_dimensions(4, 4, 3, 2, 1, 2, 1);
        assert_eq!(w, 2 * 2 + 2 * (4 + 2) + 1);
        assert_eq!(h, 2 * 2 + 2 * (4 + 2) + 1);
    }

    #[test]
    fn unique_frame_indices_rejects_duplicates_and_out_of_range() {
        assert_eq!(
            unique_frame_indices(&[0, 1], "--frames", 2).unwrap(),
            vec![0, 1]
        );
        assert!(unique_frame_indices(&[0, 0], "--frames", 2).is_err());
        assert!(unique_frame_indices(&[2], "--frames", 2).is_err());
    }
}
