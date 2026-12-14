//! `pixel-cli` — headless CLI for Dotweave.
//!
//! Subcommands: `inspect`, `export`, `verify-watermark`, `version`.
//!
//! Contract (see `docs/ARCHITECTURE.md`):
//!
//! - `stdout` carries exactly one JSON document on success; `stderr` carries
//!   diagnostics only. The single exception is the top-level `--version`/`-V`
//!   flag, which prints `pixel-cli <package.version>` and exits `0` even
//!   though a subcommand is otherwise required. It is not propagated to
//!   subcommands.
//! - Exit codes: `0` success, `2` usage error (emitted by clap), `3` input
//!   error (project missing/corrupt), `4` output error (target exists without
//!   `--overwrite`, or write failure), `5` render/encode error, `70` internal.
//! - `inspect` and `export` never modify the source `.pxproj`.

use std::fs;
use std::path::Path;
use std::process::ExitCode;

use clap::{Parser, Subcommand};
use pixel_core::ColorMode;
use pixel_io::open;
use pixel_render::{composite_background, encode_png, render_frame};

/// Exit codes. `2` is not listed here because clap emits it directly for
/// usage/parse errors.
mod exit {
    pub const OK: u8 = 0;
    pub const INPUT: u8 = 3;
    pub const OUTPUT: u8 = 4;
    pub const RENDER: u8 = 5;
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
#[command(name = "pixel-cli", about = "Dotweave headless CLI", version)]
struct Cli {
    #[command(subcommand)]
    command: Command,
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
    /// Verify the invisible trace id in a PNG/APNG exported by Dotweave.
    VerifyWatermark {
        /// Path to the PNG/APNG file.
        file: std::path::PathBuf,
    },
    /// Print the CLI name and version as JSON.
    Version,
}

/// clap value parser restricting `--scale` to the supported factors.
fn parse_scale(raw: &str) -> Result<u32, String> {
    match raw {
        "1" => Ok(1),
        "2" => Ok(2),
        "4" => Ok(4),
        other => Err(format!("invalid scale {other:?} (expected 1, 2, or 4)")),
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

fn run_inspect(file: &Path) -> Result<String, CliError> {
    let doc =
        open(file).map_err(|e| CliError::Input(format!("cannot open {}: {e}", file.display())))?;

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

    let output = InspectOutput {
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
    };

    to_json(&output, "inspect")
}

fn run_export(
    file: &Path,
    output: &Path,
    frame: usize,
    scale: u32,
    overwrite: bool,
) -> Result<String, CliError> {
    let doc =
        open(file).map_err(|e| CliError::Input(format!("cannot open {}: {e}", file.display())))?;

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
        Command::VerifyWatermark { file } => finish(run_verify_watermark(&file)),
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
    fn scale_parser_accepts_only_m0_factors() {
        assert_eq!(parse_scale("1").unwrap(), 1);
        assert_eq!(parse_scale("2").unwrap(), 2);
        assert_eq!(parse_scale("4").unwrap(), 4);
        assert!(parse_scale("3").is_err());
        assert!(parse_scale("0").is_err());
        assert!(parse_scale("abc").is_err());
    }

    #[test]
    fn color_mode_serializes_to_rgba8() {
        assert_eq!(color_mode_str(ColorMode::Rgba8), "rgba8");
    }
}
