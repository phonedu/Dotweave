//! Read-only project summary and QA report shared by `pixel-cli` and
//! `pixel-ai`.
//!
//! The JSON field names are the public CLI/QA contract (see `docs/CLI.md`);
//! keeping one implementation guarantees the CLI and MCP report the same
//! checks, counts and warnings.

#![deny(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::HashSet;

use pixel_core::{ColorMode, Document};
use pixel_render::render_frame;
use serde::Serialize;

/// Canvas summary embedded in inspect/QA output.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CanvasJson {
    /// Canvas width in pixels.
    pub width: u32,
    /// Canvas height in pixels.
    pub height: u32,
}

/// Layer summary embedded in inspect output.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LayerJson {
    /// Stable layer id.
    pub id: String,
    /// Display name.
    pub name: String,
    /// Visibility flag.
    pub visible: bool,
    /// Lock flag.
    pub locked: bool,
    /// Opacity `0..=255`.
    pub opacity: u8,
}

/// Frame summary embedded in inspect output.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameJson {
    /// Stable frame id.
    pub id: String,
    /// Duration in milliseconds.
    pub duration_ms: u32,
}

/// Project summary shared with `pixel-cli inspect` and `qa.document`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectOutput {
    /// Source label (path for CLI, `mcp://session` for MCP).
    pub path: String,
    /// Document name.
    pub name: String,
    /// Canvas size.
    pub canvas: CanvasJson,
    /// Color mode string.
    pub color_mode: String,
    /// Layer count.
    pub layer_count: usize,
    /// Frame count.
    pub frame_count: usize,
    /// Cel count.
    pub cel_count: usize,
    /// Palette color count.
    pub palette_color_count: usize,
    /// Layer summaries in document order.
    pub layers: Vec<LayerJson>,
    /// Frame summaries in document order.
    pub frames: Vec<FrameJson>,
}

/// One named structural/render check in the QA report.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct QaCheck {
    /// Stable check id.
    pub id: &'static str,
    /// Whether this check passed.
    pub ok: bool,
    /// Human-readable detail.
    pub detail: String,
}

/// Per-frame transparency statistics.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameQa {
    /// 0-based frame index.
    pub index: usize,
    /// Stable frame id.
    pub id: String,
    /// Duration in milliseconds.
    pub duration_ms: u32,
    /// Canvas width.
    pub width: u32,
    /// Canvas height.
    pub height: u32,
    /// Pixels with alpha > 0.
    pub non_transparent_pixels: usize,
    /// Pixels with alpha == 255.
    pub opaque_pixels: usize,
    /// Pixels with `0 < alpha < 255`.
    pub semi_transparent_pixels: usize,
    /// Whether the frame has no non-transparent pixels.
    pub empty: bool,
}

/// Complete QA report shared by CLI and MCP.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QaReport {
    /// All checks passed and no errors.
    pub ok: bool,
    /// Source label.
    pub path: String,
    /// Document content hash.
    pub document_hash: String,
    /// Project summary.
    pub document: InspectOutput,
    /// Named checks in fixed order.
    pub checks: Vec<QaCheck>,
    /// Per-frame statistics.
    pub frame_stats: Vec<FrameQa>,
    /// Non-blocking warnings.
    pub warnings: Vec<String>,
    /// Blocking errors.
    pub errors: Vec<String>,
}

fn color_mode_str(mode: ColorMode) -> &'static str {
    match mode {
        ColorMode::Rgba8 => "rgba8",
    }
}

/// Build the project summary shown by `inspect` and embedded in QA.
pub fn inspect_document(path: &str, doc: &Document) -> InspectOutput {
    let layers = doc
        .layers()
        .iter()
        .map(|layer| LayerJson {
            id: layer.id().clone(),
            name: layer.name().to_string(),
            visible: layer.visible(),
            locked: layer.locked(),
            opacity: layer.opacity(),
        })
        .collect();
    let frames = doc
        .frames()
        .iter()
        .map(|frame| FrameJson {
            id: frame.id().clone(),
            duration_ms: frame.duration_ms(),
        })
        .collect();
    InspectOutput {
        path: path.to_string(),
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
) -> Result<FrameQa, String> {
    let canvas = doc.canvas();
    let rgba =
        render_frame(doc, index, false, 1).map_err(|e| format!("render frame {index}: {e}"))?;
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

/// Run the shared structural and render QA checks.
pub fn build_qa(path: &str, doc: &Document) -> QaReport {
    let document = inspect_document(path, doc);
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

    let mut frame_problems = qa_frames(doc);
    if doc.frames().is_empty() {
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
            Err(error) => render_problems.push(error),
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
    QaReport {
        ok,
        path: path.to_string(),
        document_hash: doc.hash(),
        document,
        checks,
        frame_stats: stats,
        warnings,
        errors,
    }
}
