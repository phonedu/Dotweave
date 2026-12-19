//! Browser facade over the pixel editor core.
//!
//! One [`Session`] owns an [`Editor`] plus the in-progress gesture state, so
//! pointer input stays in Rust and "one drag = one undo step" holds without the
//! JavaScript side reimplementing stroke accumulation.
//!
//! Coordinates passed in are canvas pixels. Color arguments are packed
//! little-endian RGBA: `r | g << 8 | b << 16 | a << 24`.
//!
//! See `docs/ARCHITECTURE.md` for the contract.

#![deny(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::{BTreeMap, HashSet};

use pixel_core::document::DEFAULT_DOCUMENT_NAME;
use pixel_core::wire::{self, WireError};
use pixel_core::{
    flood_fill_points, flood_fill_points_from_canvas, Cel, Color, Document, Edit, Editor, Frame,
    IRect, IVec2, Image, Layer, Palette, SelectionMask, Size2,
};
use serde::Deserialize;

use pixel_render::{
    composite_background, AnimationFrame, MovePreview, OnionStyle, Preview, SpriteSheetOptions,
    SpriteTag,
};
use pixel_tools::{
    clamp_selection_rect, clip_to_canvas, ellipse_outline_points, line_points, normalize_rect,
    rect_outline_points, PxRect, Stroke,
};
use wasm_bindgen::prelude::*;

/// Shape kinds accepted by [`Session::begin_shape`].
const SHAPE_LINE: u8 = 0;
const SHAPE_RECT: u8 = 1;
const SHAPE_ELLIPSE: u8 = 2;

/// Display-only mirror axes (canvas centre). Not document state: a gesture
/// takes the mode active when it starts and bakes the mirrored pixels once.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Symmetry {
    None,
    Vertical,
    Horizontal,
    Both,
}

impl Symmetry {
    fn parse(mode: &str) -> Result<Self, JsError> {
        match mode {
            "none" => Ok(Symmetry::None),
            "vertical" => Ok(Symmetry::Vertical),
            "horizontal" => Ok(Symmetry::Horizontal),
            "both" => Ok(Symmetry::Both),
            other => Err(err(format!("unknown symmetry mode {other}"))),
        }
    }
}

/// Mirror canvas points across the requested centre axes, de-duplicated.
fn symmetry_points(
    mode: Symmetry,
    width: u32,
    height: u32,
    points: &[(i32, i32)],
) -> Vec<(i32, i32)> {
    if mode == Symmetry::None {
        return points.to_vec();
    }
    let max_x = width as i32 - 1;
    let max_y = height as i32 - 1;
    let mut out = Vec::with_capacity(points.len() * 4);
    for &(x, y) in points {
        let mx = max_x - x;
        let my = max_y - y;
        out.push((x, y));
        if matches!(mode, Symmetry::Vertical | Symmetry::Both) {
            out.push((mx, y));
        }
        if matches!(mode, Symmetry::Horizontal | Symmetry::Both) {
            out.push((x, my));
        }
        if mode == Symmetry::Both {
            out.push((mx, my));
        }
    }
    out.sort_unstable();
    out.dedup();
    out
}

/// JSON request for GIF/APNG/sprite-sheet export.
#[derive(Debug, Deserialize)]
struct AnimationRequest {
    /// Frame indices in export order.
    #[serde(default)]
    frames: Vec<u32>,
    #[serde(default = "one_scale")]
    scale: u32,
    /// Composite the document background instead of keeping transparency.
    #[serde(default)]
    background: bool,
    #[serde(default)]
    loop_play: bool,
    /// 0 means "one row, up to 8 columns" for sprite sheets.
    #[serde(default)]
    columns: u32,
    #[serde(default)]
    spacing: u32,
    #[serde(default)]
    margin: u32,
}

fn one_scale() -> u32 {
    1
}

/// Reject coordinates far outside any canvas so brush/rect math cannot overflow
/// `i32` on hostile input. The UI clamps to the canvas, so this only guards
/// direct API callers.
fn sane_point(x: i32, y: i32) -> bool {
    const LIMIT: i32 = 1_000_000;
    (-LIMIT..=LIMIT).contains(&x) && (-LIMIT..=LIMIT).contains(&y)
}

fn err(display: impl std::fmt::Display) -> JsError {
    JsError::new(&display.to_string())
}

/// Resolve `add_frame`'s optional reference index without constructing a
/// `JsError`, so the host tests can cover the rejection paths.
fn frame_add_target(
    after: Option<u32>,
    duplicate: bool,
    len: usize,
) -> Result<Option<usize>, String> {
    match after {
        Some(index) if (index as usize) < len => Ok(Some(index as usize)),
        Some(index) => Err(format!("frame index {index} out of range (len {len})")),
        None if duplicate => Err("duplicate requires the index of the frame to copy".to_string()),
        None => Ok(None),
    }
}

fn points_rect(points: &[(i32, i32)]) -> Option<PxRect> {
    let (mut min_x, mut min_y) = (i64::MAX, i64::MAX);
    let (mut max_x, mut max_y) = (i64::MIN, i64::MIN);
    for &(x, y) in points {
        min_x = min_x.min(i64::from(x));
        min_y = min_y.min(i64::from(y));
        max_x = max_x.max(i64::from(x));
        max_y = max_y.max(i64::from(y));
    }
    if min_x > max_x {
        return None;
    }
    Some(PxRect {
        x: i32::try_from(min_x).ok()?,
        y: i32::try_from(min_y).ok()?,
        w: u32::try_from(max_x - min_x + 1).ok()?,
        h: u32::try_from(max_y - min_y + 1).ok()?,
    })
}

fn union_px(a: PxRect, b: PxRect) -> PxRect {
    let x = i64::from(a.x).min(i64::from(b.x));
    let y = i64::from(a.y).min(i64::from(b.y));
    let right = (i64::from(a.x) + i64::from(a.w)).max(i64::from(b.x) + i64::from(b.w));
    let bottom = (i64::from(a.y) + i64::from(a.h)).max(i64::from(b.y) + i64::from(b.h));
    PxRect {
        x: x as i32,
        y: y as i32,
        w: (right - x) as u32,
        h: (bottom - y) as u32,
    }
}

fn clamp_px_rect(rect: PxRect, canvas: Size2) -> Option<PxRect> {
    let x0 = i64::from(rect.x).max(0);
    let y0 = i64::from(rect.y).max(0);
    let x1 = (i64::from(rect.x) + i64::from(rect.w)).min(i64::from(canvas.width));
    let y1 = (i64::from(rect.y) + i64::from(rect.h)).min(i64::from(canvas.height));
    if x1 <= x0 || y1 <= y0 {
        return None;
    }
    Some(PxRect {
        x: x0 as i32,
        y: y0 as i32,
        w: (x1 - x0) as u32,
        h: (y1 - y0) as u32,
    })
}

fn preview_bounds(preview: &Option<PreviewOwned>, moving: &Option<MovingOwned>) -> Option<PxRect> {
    let mut bounds = preview.as_ref().and_then(|p| points_rect(&p.points));
    if let Some(m) = moving {
        let dest = PxRect {
            x: m.rect.x + m.dx,
            y: m.rect.y + m.dy,
            w: m.rect.w,
            h: m.rect.h,
        };
        let moved = union_px(m.rect, dest);
        bounds = Some(match bounds {
            Some(previous) => union_px(previous, moved),
            None => moved,
        });
    }
    bounds
}

fn unpack_color(packed: u32) -> Color {
    Color {
        r: (packed & 0xff) as u8,
        g: ((packed >> 8) & 0xff) as u8,
        b: ((packed >> 16) & 0xff) as u8,
        a: ((packed >> 24) & 0xff) as u8,
    }
}

/// Bounding box of canvas points, clamped to the canvas. `None` when every
/// point is outside.
fn selection_bounds(points: &[(i32, i32)], width: u32, height: u32) -> Option<IRect> {
    let mut min_x = i64::MAX;
    let mut min_y = i64::MAX;
    let mut max_x = i64::MIN;
    let mut max_y = i64::MIN;
    for &(x, y) in points {
        if x < 0 || y < 0 || x as u32 >= width || y as u32 >= height {
            continue;
        }
        min_x = min_x.min(i64::from(x));
        min_y = min_y.min(i64::from(y));
        max_x = max_x.max(i64::from(x));
        max_y = max_y.max(i64::from(y));
    }
    if min_x > max_x {
        return None;
    }
    Some(IRect::new(
        min_x as i32,
        min_y as i32,
        (max_x - min_x + 1) as u32,
        (max_y - min_y + 1) as u32,
    ))
}

struct Paint {
    stroke: Stroke,
    brush: pixel_core::BrushSpec,
    symmetry: Symmetry,
    /// Raw sampled centers; `stroke.pixels` is their preview expansion.
    centers: Vec<(i32, i32)>,
    /// Preview pixels already pushed, so large brushes do not duplicate work.
    seen: HashSet<(i32, i32)>,
}

struct ShapeDrag {
    kind: u8,
    layer: String,
    frame: String,
    color: Color,
    start: (i32, i32),
    current: (i32, i32),
    brush: pixel_core::BrushSpec,
    symmetry: Symmetry,
    canvas_width: u32,
    canvas_height: u32,
}

struct MoveDrag {
    layer: String,
    frame: String,
    rect: PxRect,
    selection: SelectionMask,
    dx: i32,
    dy: i32,
}

/// Raw shape outline centers (unexpanded, mirrored); the command bus expands
/// the brush.
fn raw_shape_points(shape: &ShapeDrag) -> Vec<(i32, i32)> {
    let (x0, y0) = shape.start;
    let (x1, y1) = shape.current;
    let points = match shape.kind {
        SHAPE_RECT => rect_outline_points(x0, y0, x1, y1),
        SHAPE_ELLIPSE => ellipse_outline_points(x0, y0, x1, y1),
        _ => line_points(x0, y0, x1, y1),
    };
    symmetry_points(
        shape.symmetry,
        shape.canvas_width,
        shape.canvas_height,
        &points,
    )
}

/// The outline points a shape drag currently covers (already brush-expanded).
fn compute_shape_points(shape: &ShapeDrag) -> Vec<(i32, i32)> {
    shape
        .brush
        .expand(&raw_shape_points(shape))
        .unwrap_or_default()
}

fn commit_stroke(
    editor: &mut Editor,
    stroke: &Stroke,
    brush: &pixel_core::BrushSpec,
    centers: &[(i32, i32)],
    selection: Option<&SelectionMask>,
) -> Result<Option<PxRect>, JsError> {
    if centers.is_empty() {
        return Ok(None);
    }
    // The shell keeps raw centers for preview, but the command bus expands the
    // brush itself so scripts/replays get identical shape/opacity semantics.
    let edit = Edit::CelStroke {
        layer: stroke.layer.clone(),
        frame: stroke.frame.clone(),
        points: centers.to_vec(),
        color: stroke.color,
        brush: *brush,
        selection: selection.cloned(),
    };
    let effect = editor.dispatch(edit).map_err(err)?;
    Ok(effect.changed.map(|rect| PxRect {
        x: rect.x,
        y: rect.y,
        w: rect.width,
        h: rect.height,
    }))
}

/// Decode and map `.aseprite` bytes into an isolated session and report JSON.
/// Kept free of `JsError` so all rejection paths are testable on the host.
fn aseprite_session_and_report(bytes: &[u8], name: &str) -> Result<Session, String> {
    let imported = pixel_io::import_aseprite(bytes, name).map_err(|error| error.to_string())?;
    let report_json = serde_json::to_string(&imported.report)
        .map_err(|error| format!("loss report JSON: {error}"))?;
    let mut session = Session::wrap(imported.document);
    session.import_loss_report_json = Some(report_json);
    Ok(session)
}

/// Decode a PNG into a single-layer, single-frame [`Document`].
///
/// Kept free of `JsError` so the size limit is testable on the host.
fn png_to_document(bytes: &[u8], name: &str) -> Result<Document, String> {
    let (width, height, pixels) =
        pixel_io::decode_png_any_to_rgba8(bytes).map_err(|e| e.to_string())?;
    let max = pixel_core::document::MAX_CANVAS;
    if width == 0 || height == 0 || width > max || height > max {
        return Err(format!(
            "PNG 尺寸 {width}x{height} 超过画布上限 {max}x{max}"
        ));
    }

    // A PNG import keeps its own transparency; only new blank documents are
    // white-backed.
    let mut doc =
        Document::new_with_background(Size2::new(width, height), name, Color::TRANSPARENT)
            .map_err(|e| e.to_string())?;
    doc.add_frame(Frame::new("F0").map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    doc.add_layer(Layer::new("L1", "图层 1").map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    doc.set_palette(Palette::default())
        .map_err(|e| e.to_string())?;
    let image = Image::new(width, height, pixels).map_err(|e| e.to_string())?;
    doc.add_cel(Cel::new("C0", "L1", "F0", image).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    Ok(doc)
}

/// Build the default -shaped document (one layer, one frame, one transparent
/// cel, default palette) at an arbitrary canvas size.
/// Last-resort text if the error payload itself cannot be serialized (never
/// expected: it is a plain JSON object).
fn command_error_fallback() -> String {
    "{\"ok\":false,\"error\":{\"code\":\"invalid\",\"message\":\"could not encode command result\"}}"
        .to_string()
}

/// Serialize a wire error as `{"ok":false,"error":{...}}`.
fn wire_error_json(error: &WireError) -> String {
    serde_json::to_string(&wire::error_value(error)).unwrap_or_else(|_| command_error_fallback())
}

fn new_document(width: u32, height: u32) -> Option<Document> {
    let mut doc = Document::new(Size2::new(width, height), DEFAULT_DOCUMENT_NAME).ok()?;
    doc.add_layer(Layer::new("L1", "图层 1").ok()?).ok()?;
    doc.add_frame(Frame::new("F0").ok()?).ok()?;
    let image = Image::transparent(width, height).ok()?;
    doc.add_cel(Cel::new("C0", "L1", "F0", image).ok()?).ok()?;
    doc.set_palette(Palette::default()).ok()?;
    Some(doc)
}

fn parse_animation_request(options_json: &str) -> Result<AnimationRequest, JsError> {
    let request: AnimationRequest = serde_json::from_str(options_json)
        .map_err(|e| err(format!("invalid animation options: {e}")))?;
    if request.frames.is_empty() {
        return Err(err("animation needs at least one frame"));
    }
    if !pixel_render::supports_scale(request.scale) {
        return Err(err("animation scale must be 1, 2, 4 or 8"));
    }
    Ok(request)
}

/// Render selected frames in request order. The document is never mutated.
fn blend_rgba_overlay(
    base: &mut [u8],
    width: u32,
    height: u32,
    overlay_width: u32,
    overlay_height: u32,
    overlay: &[u8],
) {
    if overlay_width != width || overlay_height != height {
        return;
    }
    for y in 0..height as usize {
        for x in 0..width as usize {
            let i = (y * width as usize + x) * 4;
            let sa = u32::from(overlay[i + 3]);
            if sa == 0 {
                continue;
            }
            if sa == 255 {
                base[i..i + 4].copy_from_slice(&overlay[i..i + 4]);
                continue;
            }
            let da = u32::from(base[i + 3]);
            let out_a = sa + da * (255 - sa) / 255;
            if out_a == 0 {
                continue;
            }
            for channel in 0..3 {
                let src = u32::from(overlay[i + channel]) * sa;
                let dst = u32::from(base[i + channel]) * da * (255 - sa) / 255;
                base[i + channel] = ((src + dst) / out_a).min(255) as u8;
            }
            base[i + 3] = out_a.min(255) as u8;
        }
    }
}

fn animation_frames(
    doc: &Document,
    request: &AnimationRequest,
) -> Result<(u32, u32, Vec<AnimationFrame>), JsError> {
    let canvas = doc.canvas();
    let width = canvas
        .width
        .checked_mul(request.scale)
        .ok_or_else(|| err("animation width overflow"))?;
    let height = canvas
        .height
        .checked_mul(request.scale)
        .ok_or_else(|| err("animation height overflow"))?;
    let mut frames = Vec::with_capacity(request.frames.len());
    for &index in &request.frames {
        let frame = doc
            .frames()
            .get(index as usize)
            .ok_or_else(|| err(format!("frame index {index} out of range")))?;
        let mut rgba =
            pixel_render::render_frame(doc, index as usize, false, request.scale).map_err(err)?;
        if request.background {
            rgba = composite_background(&rgba, doc.background_color());
        }
        frames.push(AnimationFrame {
            rgba,
            delay_ms: frame.duration_ms(),
        });
    }
    Ok((width, height, frames))
}

fn sprite_options(request: &AnimationRequest) -> SpriteSheetOptions {
    SpriteSheetOptions {
        columns: if request.columns == 0 {
            request.frames.len().min(8) as u32
        } else {
            request.columns
        },
        spacing: request.spacing,
        margin: request.margin,
    }
}

fn sprite_tags(doc: &Document, request: &AnimationRequest) -> Vec<SpriteTag> {
    doc.tags()
        .iter()
        .filter_map(|tag| {
            let from_doc = doc
                .frames()
                .iter()
                .position(|frame| frame.id() == tag.from())?;
            let to_doc = doc
                .frames()
                .iter()
                .position(|frame| frame.id() == tag.to())?;
            let from = request
                .frames
                .iter()
                .position(|&index| index as usize == from_doc)?;
            let to = request
                .frames
                .iter()
                .position(|&index| index as usize == to_doc)?;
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

/// Same result as [`composite_background`] for a single pixel, so a thumbnail
/// can sample the cached RGBA first and blend only the pixels it keeps.
fn composite_pixel_over_background(pixel: [u8; 4], background: Color) -> [u8; 4] {
    let ba = u64::from(background.a);
    if ba == 0 {
        return pixel;
    }
    let sa = u64::from(pixel[3]);
    let inv = 255 - sa;
    let alpha = sa + (ba * inv + 127) / 255;
    if alpha == 0 {
        return [0, 0, 0, 0];
    }
    let blend = |src: u8, bg: u8| -> u8 {
        ((u64::from(src) * sa + u64::from(bg) * ba * inv / 255 + alpha / 2) / alpha) as u8
    };
    [
        blend(pixel[0], background.r),
        blend(pixel[1], background.g),
        blend(pixel[2], background.b),
        alpha as u8,
    ]
}

#[wasm_bindgen]
pub struct Session {
    editor: Editor,
    paint: Option<Paint>,
    shape: Option<ShapeDrag>,
    /// Points of the in-progress shape, recomputed on every `shape_to`.
    shape_points: Vec<(i32, i32)>,
    /// Canvas selection (shell state, not document state). Pencil/eraser/shape/
    /// fill/move are clipped to it; it may be a rectangle or a 1-bit mask.
    selection: Option<SelectionMask>,
    /// Selection before/after the history transactions that changed it, keyed
    /// by transaction id. Undo/redo restores the matching side so the marquee
    /// follows the pixels without persisting selection in the document.
    selection_history: BTreeMap<u64, (Option<SelectionMask>, Option<SelectionMask>)>,
    move_start: Option<(String, String, IVec2)>,
    move_preview: Option<MoveDrag>,
    rgba: Vec<u8>,
    /// Frame index `rgba` was rendered from.
    rendered_frame: Option<usize>,
    /// Document revision `rgba` reflects. Any other edit bumps the revision
    /// and forces a full recomposite even if it forgot to mark a rect.
    rendered_revision: u64,
    /// What has changed since `rgba` was rendered.
    dirty: Dirty,
    /// Canvas area of `rgba` that currently contains preview pixels. Reused so
    /// a moving selection can clear its previous ghost.
    preview_rect: Option<PxRect>,
    /// Number of stroke preview points already composited into `rgba`. A
    /// stroke only appends points, so each frame recomposites just the new
    /// points instead of the whole stroke's bounding box .
    preview_points_rendered: usize,
    /// Onion-skin display toggle (UI state; not document state).
    onion: bool,
    onion_before: u8,
    onion_after: u8,
    onion_alpha: u8,
    onion_prev: Color,
    onion_next: Color,
    /// Active layer index for `current layer only`; negative means all layers.
    onion_layer: i32,
    onion_wrap: bool,
    /// Display-only mirror mode for the next gesture (not document state).
    symmetry: Symmetry,
    /// `(revision, hash)` cache; see [`Session::content_hash`].
    hash_cache: Option<(u64, String)>,
    /// Export-only watermark overlay (width, height, RGBA); never document state.
    export_overlay: Option<(u32, u32, Vec<u8>)>,
    /// Export-only metadata; empty means no text chunks.
    export_metadata: Vec<(String, String)>,
    /// Export-only invisible trace id (16 hex chars).
    export_trace: Option<String>,
    /// Deterministic report attached only to sessions created from `.aseprite`.
    import_loss_report_json: Option<String>,
}

/// How much of the cached RGBA buffer is stale .
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Dirty {
    Clean,
    /// Only this canvas rect needs recompositing.
    Rect(PxRect),
    /// Structural change: recomposite the whole frame.
    Full,
}

/// Owned preview state so it can outlive the borrow of `Paint`/`ShapeDrag`.
struct PreviewOwned {
    layer: String,
    points: Vec<(i32, i32)>,
    color: Color,
    erase_strength: Option<u8>,
}

struct MovingOwned {
    layer: String,
    rect: PxRect,
    selection: SelectionMask,
    dx: i32,
    dy: i32,
}

#[wasm_bindgen]
impl Session {
    /// Create an empty document at `width`×`height` (1..=MAX_CANVAS, see
    /// `pixel_core::document::MAX_CANVAS`).
    #[wasm_bindgen(constructor)]
    pub fn new(width: u32, height: u32) -> Result<Session, JsError> {
        let doc = new_document(width, height)
            .ok_or_else(|| err(format!("invalid canvas size {width}x{height}")))?;
        Ok(Session::wrap(doc))
    }

    /// Import a PNG as a single-layer, single-frame document.
    ///
    /// Pixels and alpha are preserved as-is; PNG cannot carry layers, frames,
    /// palette or background, so the caller shows a loss report. Images larger
    /// than the canvas cap (`MAX_CANVAS`) are rejected rather than scaled.
    pub fn from_png(bytes: &[u8], name: &str) -> Result<Session, JsError> {
        png_to_document(bytes, name).map(Session::wrap).map_err(err)
    }

    /// Import `.aseprite` bytes as a new editable session.
    ///
    /// The import is all-or-nothing. Malformed, over-limit, and unsupported-only
    /// files return a readable error without touching any existing session.
    pub fn from_aseprite(bytes: &[u8], name: &str) -> Result<Session, JsError> {
        aseprite_session_and_report(bytes, name).map_err(err)
    }

    /// Deterministic [`pixel_io::ImportLossReport`] JSON for an Aseprite import.
    /// Returns `null` for sessions created through another path.
    pub fn import_loss_report_json(&self) -> String {
        self.import_loss_report_json
            .clone()
            .unwrap_or_else(|| "null".to_string())
    }

    /// Set an export-only RGBA overlay (visible signature). It is composited
    /// onto exported frames but never touches the document, hash or undo.
    pub fn set_export_watermark(
        &mut self,
        width: u32,
        height: u32,
        rgba: &[u8],
    ) -> Result<(), JsError> {
        let expected = (width as usize)
            .checked_mul(height as usize)
            .and_then(|v| v.checked_mul(4))
            .ok_or_else(|| err("watermark dimensions overflow"))?;
        if width == 0 || height == 0 || rgba.len() != expected {
            return Err(err("watermark RGBA length does not match dimensions"));
        }
        self.export_overlay = Some((width, height, rgba.to_vec()));
        Ok(())
    }

    pub fn clear_export_watermark(&mut self) {
        self.export_overlay = None;
    }

    /// Set the invisible trace id embedded into transparent exports.
    pub fn set_export_trace_id(&mut self, id: &str) -> Result<(), JsError> {
        pixel_io::validate_trace_id(id).map_err(err)?;
        self.export_trace = Some(id.to_ascii_lowercase());
        Ok(())
    }

    pub fn clear_export_trace_id(&mut self) {
        self.export_trace = None;
    }

    /// Set export metadata as a JSON object with optional `author`,
    /// `copyright`, `license`, `software`, `source`, `comment` strings.
    pub fn set_export_metadata(&mut self, json: &str) -> Result<(), JsError> {
        let value: serde_json::Value =
            serde_json::from_str(json).map_err(|e| err(format!("metadata JSON: {e}")))?;
        let object = value
            .as_object()
            .ok_or_else(|| err("metadata must be a JSON object"))?;
        let mut pairs = Vec::new();
        let mut total = 0usize;
        for key in [
            "author",
            "copyright",
            "license",
            "software",
            "source",
            "comment",
            "exportId",
        ] {
            let Some(raw) = object.get(key) else { continue };
            let Some(text) = raw.as_str() else {
                return Err(err(format!("metadata {key} must be a string")));
            };
            let text = text.trim();
            if text.is_empty() {
                continue;
            }
            if text.chars().count() > 1024 {
                return Err(err(format!("metadata {key} is too long")));
            }
            total += text.len();
            if total > 4096 {
                return Err(err("metadata is too large"));
            }
            pairs.push((key.to_string(), text.to_string()));
        }
        self.export_metadata = pairs;
        Ok(())
    }

    pub fn clear_export_metadata(&mut self) {
        self.export_metadata.clear();
    }

    fn png_with_text(&self, png: Vec<u8>) -> Result<Vec<u8>, JsError> {
        if self.export_metadata.is_empty() {
            return Ok(png);
        }
        let keywords = [
            ("author", "Author"),
            ("copyright", "Copyright"),
            ("license", "License"),
            ("software", "Software"),
            ("source", "Source"),
            ("comment", "Comment"),
            ("exportId", "Export-ID"),
        ];
        let pairs: Vec<(String, String)> = self
            .export_metadata
            .iter()
            .filter_map(|(key, value)| {
                keywords
                    .iter()
                    .find(|(name, _)| name == key)
                    .map(|(_, keyword)| ((*keyword).to_string(), value.clone()))
            })
            .collect();
        pixel_io::insert_png_text(&png, &pairs).map_err(err)
    }

    fn gif_with_comment(&self, gif: Vec<u8>) -> Result<Vec<u8>, JsError> {
        if self.export_metadata.is_empty() {
            return Ok(gif);
        }
        let labels = [
            ("author", "Author"),
            ("copyright", "Copyright"),
            ("license", "License"),
            ("software", "Software"),
            ("source", "Source"),
            ("comment", "Comment"),
            ("exportId", "Export-ID"),
        ];
        let mut lines = Vec::new();
        for (key, value) in &self.export_metadata {
            if let Some((_, label)) = labels.iter().find(|(name, _)| name == key) {
                lines.push(format!("{label}: {value}"));
            }
        }
        pixel_io::add_gif_comment(&gif, &lines.join("\n")).map_err(err)
    }

    fn apply_export_overlay_frames(&self, width: u32, height: u32, frames: &mut [AnimationFrame]) {
        let Some((ow, oh, pixels)) = &self.export_overlay else {
            return;
        };
        for frame in frames {
            blend_rgba_overlay(&mut frame.rgba, width, height, *ow, *oh, pixels);
        }
    }

    fn apply_export_trace_frames(
        &self,
        width: u32,
        height: u32,
        frames: &mut [AnimationFrame],
    ) -> Result<(), JsError> {
        let Some(id) = &self.export_trace else {
            return Ok(());
        };
        for frame in frames {
            pixel_io::embed_trace(&mut frame.rgba, width, height, id).map_err(err)?;
        }
        Ok(())
    }

    /// Export the composited frame as a PNG at an integer scale (1/2/4/8).
    ///
    /// Encoded from the raw RGBA buffer, so semi-transparent pixels are not
    /// round-tripped through a premultiplied canvas.
    pub fn export_png(&mut self, frame: u32, scale: u32) -> Result<Vec<u8>, JsError> {
        self.export_png_ex(frame, scale, true)
    }

    /// PNG export with an explicit background choice. `background=false`
    /// keeps transparent pixels transparent.
    pub fn export_png_ex(
        &mut self,
        frame: u32,
        scale: u32,
        background: bool,
    ) -> Result<Vec<u8>, JsError> {
        if !matches!(scale, 1 | 2 | 4 | 8) {
            return Err(err("scale must be 1, 2, 4 or 8"));
        }
        let canvas = self.editor.document().canvas();
        let base = pixel_render::render_frame(self.editor.document(), frame as usize, false, 1)
            .map_err(err)?;
        let base = if background {
            composite_background(&base, self.editor.document().background_color())
        } else {
            base
        };
        let width = canvas.width * scale;
        let height = canvas.height * scale;
        let mut out = vec![0u8; (width as usize) * (height as usize) * 4];
        for y in 0..canvas.height {
            for x in 0..canvas.width {
                let src = ((y * canvas.width + x) * 4) as usize;
                let pixel = [base[src], base[src + 1], base[src + 2], base[src + 3]];
                for dy in 0..scale {
                    for dx in 0..scale {
                        let dst_x = x * scale + dx;
                        let dst_y = y * scale + dy;
                        let dst = ((dst_y * width + dst_x) * 4) as usize;
                        out[dst..dst + 4].copy_from_slice(&pixel);
                    }
                }
            }
        }
        if let Some((ow, oh, pixels)) = &self.export_overlay {
            blend_rgba_overlay(&mut out, width, height, *ow, *oh, pixels);
        }
        if let Some(id) = &self.export_trace {
            pixel_io::embed_trace(&mut out, width, height, id).map_err(err)?;
        }
        let png = pixel_io::encode_rgba8(width, height, &out).map_err(err)?;
        self.png_with_text(png)
    }

    /// Export selected frames as an animated GIF.
    ///
    /// `options_json` is an [`AnimationRequest`]: `frames`, `scale`,
    /// `background`, `loop_play`. GIF has 1-bit alpha and 256 colours, so
    /// semi-transparent pixels become opaque.
    pub fn export_animation_gif(&mut self, options_json: &str) -> Result<Vec<u8>, JsError> {
        let request = parse_animation_request(options_json)?;
        let (width, height, mut frames) = animation_frames(self.editor.document(), &request)?;
        self.apply_export_overlay_frames(width, height, &mut frames);
        let gif =
            pixel_render::encode_gif(width, height, &frames, request.loop_play).map_err(err)?;
        self.gif_with_comment(gif)
    }

    /// Export selected frames as an APNG (full alpha).
    pub fn export_animation_apng(&mut self, options_json: &str) -> Result<Vec<u8>, JsError> {
        let request = parse_animation_request(options_json)?;
        let (width, height, mut frames) = animation_frames(self.editor.document(), &request)?;
        self.apply_export_overlay_frames(width, height, &mut frames);
        self.apply_export_trace_frames(width, height, &mut frames)?;
        let apng =
            pixel_render::encode_apng(width, height, &frames, request.loop_play).map_err(err)?;
        self.png_with_text(apng)
    }

    /// Sprite-sheet PNG. The JSON companion comes from
    /// [`Self::export_sprite_sheet_json`].
    pub fn export_sprite_sheet_png(&mut self, options_json: &str) -> Result<Vec<u8>, JsError> {
        let request = parse_animation_request(options_json)?;
        let (width, height, mut frames) = animation_frames(self.editor.document(), &request)?;
        self.apply_export_overlay_frames(width, height, &mut frames);
        self.apply_export_trace_frames(width, height, &mut frames)?;
        let output = pixel_render::encode_sprite_sheet(
            width,
            height,
            &frames,
            sprite_options(&request),
            &sprite_tags(self.editor.document(), &request),
        )
        .map_err(err)?;
        self.png_with_text(output.png)
    }

    /// Sprite-sheet JSON metadata for [`Self::export_sprite_sheet_png`].
    pub fn export_sprite_sheet_json(&mut self, options_json: &str) -> Result<String, JsError> {
        let request = parse_animation_request(options_json)?;
        let (width, height, frames) = animation_frames(self.editor.document(), &request)?;
        let output = pixel_render::encode_sprite_sheet(
            width,
            height,
            &frames,
            sprite_options(&request),
            &sprite_tags(self.editor.document(), &request),
        )
        .map_err(err)?;
        Ok(output.json)
    }

    /// Import a PNG as a new layer above `layer_index` (or inside it when the
    /// selected row is a group), targeting `frame`. One transaction = one
    /// undo. Returns the new layer id.
    #[allow(clippy::too_many_arguments)]
    pub fn import_png_as_layer(
        &mut self,
        layer_index: u32,
        frame: u32,
        bytes: &[u8],
        name: &str,
    ) -> Result<String, JsError> {
        let (width, height, pixels) = pixel_io::decode_png_any_to_rgba8(bytes).map_err(err)?;
        let max = pixel_core::document::MAX_CANVAS;
        if width == 0 || height == 0 || width > max || height > max {
            return Err(err(format!("PNG 尺寸 {width}x{height} 超过画布上限 {max}")));
        }
        let image = Image::new(width, height, pixels).map_err(err)?;
        let frame_id = self.frame_id(frame)?;
        let selected_id = self.layer_id(layer_index)?;
        let (index, parent) = {
            let doc = self.editor.document();
            let index = doc
                .layers()
                .iter()
                .position(|layer| layer.id() == &selected_id)
                .ok_or_else(|| err("selected layer disappeared"))?;
            let selected = &doc.layers()[index];
            let parent = if selected.is_group() {
                Some(selected.id().clone())
            } else {
                selected.group().cloned()
            };
            (index, parent)
        };
        let before: HashSet<String> = self
            .editor
            .document()
            .layers()
            .iter()
            .map(|layer| layer.id().to_string())
            .collect();
        self.editor
            .transaction_begin(Some("import png layer".to_string()))
            .map_err(err)?;
        let result = (|| -> Result<String, JsError> {
            self.editor
                .dispatch(Edit::LayerAdd {
                    id: None,
                    name: Some(if name.trim().is_empty() {
                        "导入图层".to_string()
                    } else {
                        name.to_string()
                    }),
                    index: Some(index + 1),
                })
                .map_err(err)?;
            let new_id = self
                .editor
                .document()
                .layers()
                .iter()
                .find(|layer| !before.contains(layer.id().as_str()))
                .map(|layer| layer.id().clone())
                .ok_or_else(|| err("layer add produced no layer"))?;
            if let Some(parent) = parent {
                self.editor
                    .dispatch(Edit::LayerSetGroup {
                        id: new_id.clone(),
                        group: Some(parent),
                    })
                    .map_err(err)?;
            }
            self.editor
                .dispatch(Edit::CelSetImage {
                    layer: new_id.clone(),
                    frame: frame_id,
                    offset: IVec2::ZERO,
                    width,
                    height,
                    pixels: image.data().to_vec(),
                })
                .map_err(err)?;
            self.editor.transaction_commit().map_err(err)?;
            Ok(new_id.to_string())
        })();
        if let Err(error) = result {
            let _ = self.editor.transaction_rollback();
            return Err(error);
        }
        result
    }

    /// Open a `.pxproj` byte buffer.
    pub fn from_bytes(bytes: &[u8]) -> Result<Session, JsError> {
        let doc = pixel_io::from_bytes(bytes).map_err(err)?;
        Ok(Session::wrap(doc))
    }

    /// Serialize to `.pxproj` bytes.
    pub fn to_bytes(&self) -> Result<Vec<u8>, JsError> {
        pixel_io::to_bytes(self.editor.document()).map_err(err)
    }

    // --- document info -------------------------------------------------

    pub fn canvas_width(&self) -> u32 {
        self.editor.document().canvas().width
    }

    pub fn canvas_height(&self) -> u32 {
        self.editor.document().canvas().height
    }

    pub fn document_name(&self) -> String {
        self.editor.document().name().to_string()
    }

    /// Rename the document (manifest name; changes the content hash).
    pub fn set_document_name(&mut self, name: &str) -> Result<(), JsError> {
        self.editor.set_name(name).map_err(err)?;
        Ok(())
    }

    /// Stable project identity from `.pxproj` (null for v1–v4 files).
    pub fn project_id(&self) -> Option<String> {
        self.editor.document().project_id().map(str::to_string)
    }

    /// Set the stable project id (identity metadata; not an edit, not undoable).
    pub fn set_project_id(&mut self, id: Option<String>) -> Result<(), JsError> {
        self.editor.set_project_id(id).map_err(err)?;
        Ok(())
    }

    /// Author/license metadata stored in the manifest (not pixels, not hash).
    pub fn set_project_author(&mut self, json: &str) -> Result<(), JsError> {
        let value: serde_json::Value =
            serde_json::from_str(json).map_err(|e| err(format!("author JSON: {e}")))?;
        let object = value
            .as_object()
            .ok_or_else(|| err("author must be a JSON object"))?;
        let field = |key: &str, max: usize| -> Result<Option<String>, JsError> {
            let Some(raw) = object.get(key) else {
                return Ok(None);
            };
            if raw.is_null() {
                return Ok(None);
            }
            let text = raw
                .as_str()
                .ok_or_else(|| err(format!("author.{key} must be a string")))?
                .trim();
            if text.is_empty() {
                return Ok(None);
            }
            if text.chars().count() > max {
                return Err(err(format!("author.{key} is too long")));
            }
            Ok(Some(text.to_string()))
        };
        let name = field("name", 200)?.unwrap_or_default();
        let handle = field("handle", 200)?;
        let homepage = field("homepage", 500)?;
        let license = field("license", 200)?;
        let copyright = field("copyright", 500)?;
        if name.is_empty()
            && handle.is_none()
            && homepage.is_none()
            && license.is_none()
            && copyright.is_none()
        {
            self.editor.set_author(None);
        } else {
            self.editor
                .set_author(Some(pixel_core::document::DocumentAuthor {
                    name,
                    handle,
                    homepage,
                    license,
                    copyright,
                }));
        }
        Ok(())
    }

    pub fn project_author_json(&self) -> String {
        match self.editor.document().author() {
            Some(author) => serde_json::json!({
                "name": author.name,
                "handle": author.handle,
                "homepage": author.homepage,
                "license": author.license,
                "copyright": author.copyright,
            })
            .to_string(),
            None => "null".to_string(),
        }
    }

    /// Document background as packed RGBA.
    pub fn background_color(&self) -> u32 {
        let color = self.editor.document().background_color();
        u32::from(color.r)
            | u32::from(color.g) << 8
            | u32::from(color.b) << 16
            | u32::from(color.a) << 24
    }

    /// Set the document background (metadata; bumps revision, not undoable).
    /// Returns whether the color changed.
    pub fn set_background_color(&mut self, packed: u32) -> Result<bool, JsError> {
        let color = unpack_color(packed);
        if color == self.editor.document().background_color() {
            return Ok(false);
        }
        self.editor.set_background_color(color).map_err(err)?;
        self.rgba.clear();
        self.rendered_frame = None;
        self.rendered_revision = 0;
        self.dirty = Dirty::Full;
        Ok(true)
    }

    pub fn revision(&self) -> u32 {
        self.editor.document().revision() as u32
    }

    /// Content identity (revision excluded). Use this for document identity —
    /// `revision` advances on undo and would misreport a reverted document.
    /// For dirty/save tracking prefer [`Session::revision`] (no hashing).
    ///
    /// Hashing walks every cel byte (~14 ms at 256×256 with 16 layers, seconds
    /// at 1024²×64), so the result is cached per revision. Nothing is cached
    /// inside a transaction: text uses no revision bump then, and a rollback
    /// would otherwise leave a stale hash behind.
    pub fn content_hash(&mut self) -> String {
        let in_transaction = self.editor.is_in_transaction();
        let revision = self.editor.document().revision();
        if !in_transaction {
            if let Some((cached_revision, hash)) = &self.hash_cache {
                if *cached_revision == revision {
                    return hash.clone();
                }
            }
        }
        let hash = self.editor.document().hash();
        if !in_transaction {
            self.hash_cache = Some((revision, hash.clone()));
        }
        hash
    }

    /// Cel offset of `(layer, frame)` as JSON `[dx, dy]`; `null` when no cel.
    ///
    /// A non-zero offset means the cel image is shifted against the canvas, so
    /// part of the canvas has no pixels to paint on. The shell surfaces this.
    pub fn cel_offset_json(&self, layer: u32, frame: u32) -> String {
        let (Ok(layer), Ok(frame)) = (self.layer_id(layer), self.frame_id(frame)) else {
            return "null".to_string();
        };
        match self.editor.document().cel(&layer, &frame) {
            Some(cel) => {
                let offset = cel.offset();
                serde_json::json!([offset.x, offset.y]).to_string()
            }
            None => "null".to_string(),
        }
    }

    /// Put the cel back at the canvas origin.
    pub fn reset_cel_offset(&mut self, layer: u32, frame: u32) -> Result<(), JsError> {
        let layer = self.layer_id(layer)?;
        let frame = self.frame_id(frame)?;
        self.editor
            .dispatch(Edit::CelSetOffset {
                layer,
                frame,
                offset: IVec2::ZERO,
            })
            .map_err(err)?;
        Ok(())
    }

    // --- rendering -----------------------------------------------------

    /// Toggle onion skins. Display-only: no revision bump, no document change.
    pub fn set_onion_enabled(&mut self, enabled: bool) {
        if self.onion == enabled {
            return;
        }
        self.onion = enabled;
        self.dirty = Dirty::Full;
        self.preview_rect = None;
    }

    pub fn onion_enabled(&self) -> bool {
        self.onion
    }

    /// Configure onion ghosts. Display-only; invalidates the render cache.
    #[allow(clippy::too_many_arguments)]
    pub fn set_onion_config(
        &mut self,
        before: u8,
        after: u8,
        alpha: u8,
        previous: u32,
        next: u32,
        layer_index: i32,
        wrap: bool,
    ) {
        self.onion_before = before.min(3);
        self.onion_after = after.min(3);
        self.onion_alpha = alpha;
        self.onion_prev = unpack_color(previous);
        self.onion_next = unpack_color(next);
        self.onion_layer = layer_index;
        self.onion_wrap = wrap;
        self.dirty = Dirty::Full;
        self.preview_rect = None;
    }

    /// Update the active layer used by `current layer only` onion mode.
    pub fn set_onion_layer(&mut self, layer_index: i32) {
        if self.onion_layer == layer_index {
            return;
        }
        self.onion_layer = layer_index;
        if self.onion {
            self.dirty = Dirty::Full;
            self.preview_rect = None;
        }
    }

    /// Set the display-only mirror mode for the next paint gesture.
    ///
    /// `none` / `vertical` / `horizontal` / `both`. The axis is always the
    /// canvas centre; the mode is not saved in the document and does not bump
    /// the revision.
    pub fn set_symmetry(&mut self, mode: &str) -> Result<(), JsError> {
        self.symmetry = Symmetry::parse(mode)?;
        Ok(())
    }

    pub fn symmetry(&self) -> String {
        match self.symmetry {
            Symmetry::None => "none",
            Symmetry::Vertical => "vertical",
            Symmetry::Horizontal => "horizontal",
            Symmetry::Both => "both",
        }
        .to_string()
    }

    /// Composite `frame` into the internal buffer, including any uncommitted
    /// stroke or shape preview.
    ///
    /// The preview is composited *at its layer's position* (see
    /// [`pixel_render::render_frame_with_preview`]), so what you see during the
    /// drag is exactly what the commit will produce: no showing through an
    /// opaque layer above, no preview on a hidden layer.
    pub fn render(&mut self, frame: u32) -> Result<(), JsError> {
        self.render_dirty(frame).map(|_| ())
    }

    /// Render `frame` and return only the part of the display buffer that
    /// changed, as `[x, y, w, h]` (four little-endian u32s) followed by the
    /// region's RGBA8 rows.
    ///
    /// An empty vector means nothing changed (clean cache). A full redraw
    /// returns the whole canvas rect, so callers never need [`Session::rgba`]
    /// on the interactive path.
    pub fn render_region(&mut self, frame: u32) -> Result<Vec<u8>, JsError> {
        let rect = self.render_dirty(frame)?;
        let Some(rect) = rect else {
            return Ok(Vec::new());
        };
        let width = self.editor.document().canvas().width as usize;
        let row_bytes = rect.w as usize * 4;
        let mut out = Vec::with_capacity(16 + row_bytes * rect.h as usize);
        out.extend_from_slice(&rect.x.to_le_bytes());
        out.extend_from_slice(&rect.y.to_le_bytes());
        out.extend_from_slice(&rect.w.to_le_bytes());
        out.extend_from_slice(&rect.h.to_le_bytes());
        for y in 0..rect.h as usize {
            let src = ((rect.y as usize + y) * width + rect.x as usize) * 4;
            out.extend_from_slice(&self.rgba[src..src + row_bytes]);
        }
        Ok(out)
    }

    /// Bring the cached RGBA buffer up to date; returns the changed canvas
    /// rect, or `None` when the cache was already current.
    fn render_dirty(&mut self, frame: u32) -> Result<Option<PxRect>, JsError> {
        let index = frame as usize;
        let canvas = self.editor.document().canvas();
        if self.editor.document().frames().get(index).is_none() {
            return Err(err(format!("frame index {frame} out of range")));
        }
        // A revision change means an edit happened; without a marked rect the
        // only safe redraw is the full frame.
        if matches!(self.dirty, Dirty::Clean)
            && self.rendered_revision != self.editor.document().revision()
        {
            self.dirty = Dirty::Full;
        }
        let (preview, moving, from_stroke) = self.preview_state(index);
        let has_preview = preview.is_some() || moving.is_some();
        let cache_ok = self.rendered_frame == Some(index)
            && self.rgba.len() == (canvas.width as usize * canvas.height as usize * 4);

        if has_preview {
            if cache_ok && matches!(self.dirty, Dirty::Clean) {
                let (rect, extent) = if from_stroke {
                    // A freehand stroke only appends points: composite just the
                    // new points' bounds; earlier preview pixels stay valid.
                    let total = preview.as_ref().map_or(0, |p| p.points.len());
                    let start = self.preview_points_rendered.min(total);
                    let Some(current) = preview
                        .as_ref()
                        .and_then(|p| p.points.get(start..))
                        .and_then(points_rect)
                        .and_then(|r| clamp_px_rect(r, canvas))
                    else {
                        return Ok(None);
                    };
                    let extent = match self.preview_rect {
                        Some(previous) => union_px(previous, current),
                        None => current,
                    };
                    (current, extent)
                } else {
                    let Some(current) =
                        preview_bounds(&preview, &moving).and_then(|r| clamp_px_rect(r, canvas))
                    else {
                        return Ok(None);
                    };
                    let rect = match self.preview_rect {
                        Some(previous) => union_px(previous, current),
                        None => current,
                    };
                    let rect = clamp_px_rect(rect, canvas).unwrap_or(current);
                    (rect, current)
                };
                let region = {
                    let preview_ref = preview.as_ref().map(|p| Preview {
                        layer_id: p.layer.as_str(),
                        points: &p.points,
                        color: p.color,
                        erase_strength: p.erase_strength,
                    });
                    let moving_ref = moving.as_ref().map(|m| MovePreview {
                        layer_id: m.layer.as_str(),
                        rect: IRect::new(m.rect.x, m.rect.y, m.rect.w, m.rect.h),
                        selection: Some(&m.selection),
                        dx: m.dx,
                        dy: m.dy,
                    });
                    pixel_render::render_rect_with_onion(
                        self.editor.document(),
                        index,
                        IRect::new(rect.x, rect.y, rect.w, rect.h),
                        false,
                        preview_ref,
                        moving_ref,
                        self.onion_style(),
                    )
                    .map_err(err)?
                };
                self.blit(rect, &region);
                self.preview_rect = Some(extent);
                if from_stroke {
                    self.preview_points_rendered = preview.as_ref().map_or(0, |p| p.points.len());
                }
                return Ok(Some(rect));
            }
            self.render_full(index, &preview, &moving)?;
            return Ok(Some(PxRect {
                x: 0,
                y: 0,
                w: canvas.width,
                h: canvas.height,
            }));
        }

        if cache_ok {
            match self.dirty {
                Dirty::Clean => return Ok(None),
                Dirty::Rect(rect) => {
                    let changed = if let Some(rect) = clamp_px_rect(rect, canvas) {
                        let region = pixel_render::render_rect_with_onion(
                            self.editor.document(),
                            index,
                            IRect::new(rect.x, rect.y, rect.w, rect.h),
                            false,
                            None,
                            None,
                            self.onion_style(),
                        )
                        .map_err(err)?;
                        self.blit(rect, &region);
                        Some(rect)
                    } else {
                        None
                    };
                    self.dirty = Dirty::Clean;
                    self.rendered_revision = self.editor.document().revision();
                    self.preview_rect = None;
                    return Ok(changed);
                }
                Dirty::Full => {}
            }
        }
        self.render_full(index, &preview, &moving)?;
        Ok(Some(PxRect {
            x: 0,
            y: 0,
            w: canvas.width,
            h: canvas.height,
        }))
    }

    /// The last rendered RGBA8 buffer (`canvas_width * canvas_height * 4`).
    ///
    /// Copied across the boundary; at 1024×1024 that is 4 MiB per frame.
    pub fn rgba(&self) -> Vec<u8> {
        self.rgba.clone()
    }

    /// A square RGBA thumbnail (`size * size * 4`) of one layer's cel on a
    /// frame, letterboxed and scaled with nearest-neighbour. Groups and layers
    /// without a cel return transparent pixels; visibility/opacity are not
    /// applied (the panel still shows the stored content).
    pub fn layer_thumbnail(&self, layer: u32, frame: u32, size: u32) -> Result<Vec<u8>, JsError> {
        if size == 0 || size > 128 {
            return Err(err("thumbnail size must be 1..=128"));
        }
        let document = self.editor.document();
        let target = document
            .layers()
            .get(layer as usize)
            .ok_or_else(|| err(format!("layer index {layer} out of range")))?;
        let frame_id = self.frame_id(frame)?;
        let mut out = vec![0u8; (size * size * 4) as usize];
        if target.is_group() {
            return Ok(out);
        }
        let canvas = document.canvas();
        let scale = f64::min(
            size as f64 / canvas.width as f64,
            size as f64 / canvas.height as f64,
        );
        let draw_w = (canvas.width as f64 * scale).max(1.0);
        let draw_h = (canvas.height as f64 * scale).max(1.0);
        let off_x = ((size as f64 - draw_w) / 2.0).floor();
        let off_y = ((size as f64 - draw_h) / 2.0).floor();
        let Some(image) = document.cel_image(target.id(), &frame_id) else {
            return Ok(out);
        };
        let offset = document
            .cel(target.id(), &frame_id)
            .map(Cel::offset)
            .unwrap_or(IVec2::ZERO);
        let image_w = image.width() as i32;
        let image_h = image.height() as i32;
        let stride = image_w as usize * 4;
        for dy in 0..size {
            let local_y = dy as f64 - off_y;
            if local_y < 0.0 || local_y >= draw_h {
                continue;
            }
            let py = if draw_h <= 1.0 {
                0
            } else {
                (local_y * (canvas.height.saturating_sub(1)) as f64 / (draw_h - 1.0)).round() as i32
            };
            for dx in 0..size {
                let local_x = dx as f64 - off_x;
                if local_x < 0.0 || local_x >= draw_w {
                    continue;
                }
                let px = if draw_w <= 1.0 {
                    0
                } else {
                    (local_x * (canvas.width.saturating_sub(1)) as f64 / (draw_w - 1.0)).round()
                        as i32
                };
                let ix = px - offset.x;
                let iy = py - offset.y;
                if ix < 0 || iy < 0 || ix >= image_w || iy >= image_h {
                    continue;
                }
                let src = iy as usize * stride + ix as usize * 4;
                let dst = ((dy * size + dx) * 4) as usize;
                out[dst..dst + 4].copy_from_slice(&image.data()[src..src + 4]);
            }
        }
        Ok(out)
    }

    /// Composite a frame thumbnail at `size`×`size` (letterboxed, nearest).
    ///
    /// Reuses the cached display buffer when it already matches this frame
    /// (clean, same revision, no preview, onion off): at 1024²×64 a full
    /// recomposite costs ~0.4 s, which used to freeze the editor after every
    /// stroke just to refresh one 36 px thumbnail.
    pub fn frame_thumbnail(&self, frame: u32, size: u32) -> Result<Vec<u8>, JsError> {
        if size == 0 || size > 128 {
            return Err(err("thumbnail size must be 1..=128"));
        }
        let document = self.editor.document();
        let frame_index = frame as usize;
        if frame_index >= document.frames().len() {
            return Err(err(format!("frame index {frame} out of range")));
        }
        let canvas = document.canvas();
        let cache_usable = self.rendered_frame == Some(frame_index)
            && matches!(self.dirty, Dirty::Clean)
            && self.rendered_revision == document.revision()
            && !self.onion
            && self.paint.is_none()
            && self.shape.is_none()
            && self.move_preview.is_none()
            && self.rgba.len() == (canvas.width as usize * canvas.height as usize * 4);
        let fallback;
        let rgba: &[u8] = if cache_usable {
            &self.rgba
        } else {
            fallback = pixel_render::render_frame(document, frame_index, false, 1).map_err(err)?;
            &fallback
        };
        let background = document.background_color();
        let scale = f64::min(
            size as f64 / canvas.width as f64,
            size as f64 / canvas.height as f64,
        );
        let draw_w = (canvas.width as f64 * scale).max(1.0);
        let draw_h = (canvas.height as f64 * scale).max(1.0);
        let off_x = ((size as f64 - draw_w) / 2.0).floor();
        let off_y = ((size as f64 - draw_h) / 2.0).floor();
        let mut out = vec![0u8; (size * size * 4) as usize];
        for dy in 0..size {
            let local_y = dy as f64 - off_y;
            if local_y < 0.0 || local_y >= draw_h {
                continue;
            }
            let py = if draw_h <= 1.0 {
                0
            } else {
                (local_y * (canvas.height.saturating_sub(1)) as f64 / (draw_h - 1.0)).round() as u32
            };
            for dx in 0..size {
                let local_x = dx as f64 - off_x;
                if local_x < 0.0 || local_x >= draw_w {
                    continue;
                }
                let px = if draw_w <= 1.0 {
                    0
                } else {
                    (local_x * (canvas.width.saturating_sub(1)) as f64 / (draw_w - 1.0)).round()
                        as u32
                };
                let src = ((py * canvas.width + px) * 4) as usize;
                let dst = ((dy * size + dx) * 4) as usize;
                let pixel = [rgba[src], rgba[src + 1], rgba[src + 2], rgba[src + 3]];
                out[dst..dst + 4]
                    .copy_from_slice(&composite_pixel_over_background(pixel, background));
            }
        }
        Ok(out)
    }

    /// Composited color at a canvas pixel, packed as `r | g<<8 | b<<16 | a<<24`.
    pub fn sample(&self, frame: u32, x: u32, y: u32) -> Result<u32, JsError> {
        let canvas = self.editor.document().canvas();
        if x >= canvas.width || y >= canvas.height {
            return Err(err("sample point outside the canvas"));
        }
        let rgba = pixel_render::render_frame(self.editor.document(), frame as usize, false, 1)
            .map_err(err)?;
        let i = ((y * canvas.width + x) * 4) as usize;
        Ok(rgba[i] as u32
            | (rgba[i + 1] as u32) << 8
            | (rgba[i + 2] as u32) << 16
            | (rgba[i + 3] as u32) << 24)
    }

    // --- freehand ------------------------------------------------------

    pub fn begin_stroke(
        &mut self,
        layer: u32,
        frame: u32,
        x: i32,
        y: i32,
        brush: u32,
        packed: u32,
    ) -> Result<(), JsError> {
        let layer = self.layer_id(layer)?;
        let frame = self.frame_id(frame)?;
        let stroke = Stroke {
            layer,
            frame,
            color: unpack_color(packed),
            pixels: Vec::new(),
        };
        let brush = pixel_core::BrushSpec {
            size: brush,
            ..pixel_core::BrushSpec::default()
        };
        brush.validate().map_err(err)?;
        self.preview_points_rendered = 0;
        self.paint = Some(Paint {
            stroke,
            brush,
            symmetry: self.symmetry,
            centers: Vec::new(),
            seen: HashSet::new(),
        });
        self.paint_at(x, y);
        Ok(())
    }

    /// Brush stroke with an explicit shape/opacity (`square`/`circle`).
    #[allow(clippy::too_many_arguments)]
    pub fn begin_stroke_brush(
        &mut self,
        layer: u32,
        frame: u32,
        x: i32,
        y: i32,
        size: u32,
        shape: &str,
        opacity: u8,
        erase: bool,
        packed: u32,
    ) -> Result<(), JsError> {
        let shape = match shape {
            "square" => pixel_core::BrushShape::Square,
            "circle" => pixel_core::BrushShape::Circle,
            other => return Err(err(format!("unknown brush shape {other}"))),
        };
        let brush = pixel_core::BrushSpec {
            size,
            shape,
            opacity,
            erase,
        };
        brush.validate().map_err(err)?;
        let layer = self.layer_id(layer)?;
        let frame = self.frame_id(frame)?;
        let stroke = Stroke {
            layer,
            frame,
            color: unpack_color(packed),
            pixels: Vec::new(),
        };
        if opacity == 0 {
            self.paint = None;
            self.preview_points_rendered = 0;
            return Ok(());
        }
        self.preview_points_rendered = 0;
        self.paint = Some(Paint {
            stroke,
            brush,
            symmetry: self.symmetry,
            centers: Vec::new(),
            seen: HashSet::new(),
        });
        self.paint_at(x, y);
        Ok(())
    }

    pub fn stroke_to(&mut self, x: i32, y: i32) {
        self.paint_at(x, y);
    }

    pub fn end_stroke(&mut self) -> Result<(), JsError> {
        let Some(paint) = self.paint.take() else {
            return Ok(());
        };
        let rect = commit_stroke(
            &mut self.editor,
            &paint.stroke,
            &paint.brush,
            &paint.centers,
            self.selection.as_ref(),
        )?;
        if let Some(rect) = rect {
            self.mark_dirty_rect(rect);
            self.preview_rect = None;
        }
        self.preview_points_rendered = 0;
        Ok(())
    }

    pub fn cancel_stroke(&mut self) {
        self.paint = None;
        self.preview_points_rendered = 0;
        self.drop_preview_cache();
    }

    // --- selection -----------------------------------------------------

    /// Set a rectangular selection in canvas pixels, clamped to the canvas.
    /// An empty or fully outside rect clears the selection.
    pub fn set_selection(&mut self, x: i32, y: i32, w: u32, h: u32) {
        let canvas = self.editor.document().canvas();
        self.selection = clamp_selection_rect(PxRect { x, y, w, h }, canvas.width, canvas.height)
            .map(|rect| SelectionMask::rect(IRect::new(rect.x, rect.y, rect.w, rect.h)));
    }

    /// Set a selection from a 1-bit mask (`bits` is hex, `None` = full rect).
    pub fn set_selection_mask(
        &mut self,
        x: i32,
        y: i32,
        w: u32,
        h: u32,
        bits: Option<String>,
    ) -> Result<(), JsError> {
        let canvas = self.editor.document().canvas();
        let bounds = IRect::new(x, y, w, h);
        let mask = match bits {
            Some(bits) => SelectionMask::from_bits_hex(bounds, bits),
            None => Ok(SelectionMask::rect(bounds)),
        }
        .map_err(err)?;
        self.selection = mask
            .cropped(IRect::new(0, 0, canvas.width, canvas.height))
            .filter(|mask| !mask.is_empty());
        Ok(())
    }

    /// The current selection as `{x,y,w,h,bits}` JSON, or `null`.
    pub fn selection_mask_json(&self) -> String {
        match &self.selection {
            Some(mask) => {
                let (bounds, bits) = mask.parts();
                serde_json::json!({
                    "x": bounds.x,
                    "y": bounds.y,
                    "w": bounds.width,
                    "h": bounds.height,
                    "bits": bits,
                })
                .to_string()
            }
            None => "null".to_string(),
        }
    }

    /// Replace/add/subtract/intersect the selection with a rectangle.
    pub fn select_rect(
        &mut self,
        x0: i32,
        y0: i32,
        x1: i32,
        y1: i32,
        mode: &str,
    ) -> Result<(), JsError> {
        let canvas = self.editor.document().canvas();
        let rect = normalize_rect((x0, y0), (x1, y1));
        let Some(trimmed) = pixel_tools::intersect_rect(
            rect,
            PxRect {
                x: 0,
                y: 0,
                w: canvas.width,
                h: canvas.height,
            },
        ) else {
            return self.combine_selection(None, mode);
        };
        let mask = SelectionMask::rect(IRect::new(trimmed.x, trimmed.y, trimmed.w, trimmed.h));
        self.combine_selection(Some(mask), mode)
    }

    /// Replace/add/subtract/intersect the selection with a filled ellipse.
    pub fn select_ellipse(
        &mut self,
        x0: i32,
        y0: i32,
        x1: i32,
        y1: i32,
        mode: &str,
    ) -> Result<(), JsError> {
        let canvas = self.editor.document().canvas();
        let rect = normalize_rect((x0, y0), (x1, y1));
        let Some(trimmed) = pixel_tools::intersect_rect(
            rect,
            PxRect {
                x: 0,
                y: 0,
                w: canvas.width,
                h: canvas.height,
            },
        ) else {
            return self.combine_selection(None, mode);
        };
        let bounds = IRect::new(trimmed.x, trimmed.y, trimmed.w, trimmed.h);
        self.combine_selection(SelectionMask::ellipse(bounds), mode)
    }

    /// Replace/add/subtract/intersect the selection with a freehand polygon.
    /// `points_json` is `[[x,y], …]` in canvas pixels.
    pub fn select_lasso(&mut self, points_json: &str, mode: &str) -> Result<(), JsError> {
        let points: Vec<(i32, i32)> =
            serde_json::from_str(points_json).map_err(|_| err("套索点不是有效的坐标数组"))?;
        if points.len() < 3 {
            return self.combine_selection(None, mode);
        }
        if points.len() > 4096 {
            return Err(err("套索点过多，请减少采样点"));
        }
        let canvas = self.editor.document().canvas();
        let Some(bounds) = selection_bounds(&points, canvas.width, canvas.height) else {
            return self.combine_selection(None, mode);
        };
        self.combine_selection(SelectionMask::polygon(bounds, &points), mode)
    }

    /// Replace/add/subtract/intersect the selection with a contiguous wand
    /// region at canvas `(x, y)`.
    #[allow(clippy::too_many_arguments)]
    pub fn select_wand(
        &mut self,
        layer: u32,
        frame: u32,
        x: i32,
        y: i32,
        tolerance: u8,
        sample_composite: bool,
        mode: &str,
    ) -> Result<(), JsError> {
        let points = self.wand_points(layer, frame, x, y, tolerance, sample_composite)?;
        let canvas = self.editor.document().canvas();
        let Some(bounds) = selection_bounds(&points, canvas.width, canvas.height) else {
            return self.combine_selection(None, mode);
        };
        self.combine_selection(SelectionMask::from_points(bounds, &points), mode)
    }

    /// Select the whole canvas.
    pub fn select_all(&mut self) -> Result<(), JsError> {
        let canvas = self.editor.document().canvas();
        self.combine_selection(
            Some(SelectionMask::rect(IRect::new(
                0,
                0,
                canvas.width,
                canvas.height,
            ))),
            "new",
        )
    }

    /// Invert the selection inside the canvas; with no selection, select all.
    pub fn invert_selection(&mut self) -> Result<(), JsError> {
        let canvas = self.editor.document().canvas();
        let bounds = IRect::new(0, 0, canvas.width, canvas.height);
        let next = match &self.selection {
            Some(mask) => mask.invert(bounds),
            None => Some(SelectionMask::rect(bounds)),
        };
        self.selection = next.filter(|mask| !mask.is_empty());
        Ok(())
    }

    /// Move the selection itself (not pixels) by `(dx, dy)`, clipped to the
    /// canvas. Returns whether a selection remains.
    pub fn nudge_selection(&mut self, dx: i32, dy: i32) -> bool {
        let Some(mask) = &self.selection else {
            return false;
        };
        let canvas = self.editor.document().canvas();
        let bounds = IRect::new(0, 0, canvas.width, canvas.height);
        self.selection = mask
            .translated(dx, dy)
            .and_then(|mask| mask.cropped(bounds))
            .filter(|mask| !mask.is_empty());
        self.selection.is_some()
    }

    /// Transform the selected pixels of the current layer/frame into `target`.
    /// Flips apply before `quarter` clockwise turns, then nearest-neighbour
    /// scaling. Returns whether pixels changed.
    #[allow(clippy::too_many_arguments)]
    pub fn transform_selection(
        &mut self,
        layer: u32,
        frame: u32,
        x: i32,
        y: i32,
        w: u32,
        h: u32,
        flip_x: bool,
        flip_y: bool,
        quarter: u32,
    ) -> Result<bool, JsError> {
        let Some(selection) = self.selection.clone() else {
            return Ok(false);
        };
        let quarter = u8::try_from(quarter)
            .ok()
            .filter(|quarter| *quarter <= 3)
            .ok_or_else(|| err("旋转只能是 0/90/180/270"))?;
        let layer = self.layer_id(layer)?;
        let frame = self.frame_id(frame)?;
        let target = IRect::new(x, y, w, h);
        let before = Some(selection.clone());
        let effect = self
            .editor
            .dispatch(Edit::CelTransformSelection {
                layer,
                frame,
                selection,
                target,
                flip_x,
                flip_y,
                quarter,
            })
            .map_err(err)?;
        if effect.changed.is_none() {
            return Ok(false);
        }
        let canvas = self.editor.document().canvas();
        self.selection = self
            .selection
            .as_ref()
            .and_then(|mask| mask.transformed(target, flip_x, flip_y, quarter))
            .and_then(|mask| mask.cropped(IRect::new(0, 0, canvas.width, canvas.height)))
            .filter(|mask| !mask.is_empty());
        self.remember_selection_transaction(before);
        Ok(true)
    }

    /// Crop the document to the current selection (canvas becomes mask bounds).
    pub fn crop_to_selection(&mut self) -> Result<bool, JsError> {
        let Some(selection) = self.selection.clone() else {
            return Ok(false);
        };
        let bounds = selection.bounds();
        if self.editor.document().estimated_bytes() > self.editor.history_byte_limit() {
            return Err(err("画布内容超过撤销预算，暂时无法裁剪"));
        }
        let before = Some(selection.clone());
        let effect = self
            .editor
            .dispatch(Edit::CanvasCropToSelection { selection })
            .map_err(err)?;
        if effect.changed.is_none() {
            return Ok(false);
        }
        let canvas = self.editor.document().canvas();
        self.selection = self
            .selection
            .as_ref()
            .and_then(|mask| mask.translated(-bounds.x, -bounds.y))
            .and_then(|mask| mask.cropped(IRect::new(0, 0, canvas.width, canvas.height)))
            .filter(|mask| !mask.is_empty());
        self.rgba.clear();
        self.rendered_frame = None;
        self.rendered_revision = 0;
        self.dirty = Dirty::Full;
        self.preview_rect = None;
        self.remember_selection_transaction(before);
        Ok(true)
    }

    /// Resize the canvas, placing the old origin at `(offset_x, offset_y)`.
    pub fn resize_canvas(
        &mut self,
        width: u32,
        height: u32,
        offset_x: i32,
        offset_y: i32,
    ) -> Result<bool, JsError> {
        self.apply_canvas_edit(Edit::CanvasResize {
            width,
            height,
            offset: IVec2::new(offset_x, offset_y),
        })
    }

    /// Crop transparent borders around all content.
    pub fn trim_canvas(&mut self) -> Result<bool, JsError> {
        self.apply_canvas_edit(Edit::CanvasTrim {})
    }

    /// Nearest-neighbour scale of the whole document.
    pub fn scale_canvas(&mut self, numerator: u32, denominator: u32) -> Result<bool, JsError> {
        self.apply_canvas_edit(Edit::CanvasScale {
            numerator,
            denominator,
        })
    }

    pub fn flip_canvas(&mut self, horizontal: bool) -> Result<bool, JsError> {
        self.apply_canvas_edit(Edit::CanvasFlip { horizontal })
    }

    pub fn rotate_canvas(&mut self, quarter: u32) -> Result<bool, JsError> {
        let quarter = u8::try_from(quarter)
            .ok()
            .filter(|quarter| *quarter <= 3)
            .ok_or_else(|| err("旋转只能是 0/90/180/270"))?;
        self.apply_canvas_edit(Edit::CanvasRotate { quarter })
    }

    fn apply_canvas_edit(&mut self, edit: Edit) -> Result<bool, JsError> {
        if self.editor.document().estimated_bytes() > self.editor.history_byte_limit() {
            return Err(err("画布内容超过撤销预算，暂时无法执行该操作"));
        }
        let before = self.selection.clone();
        let effect = self.editor.dispatch(edit).map_err(err)?;
        if effect.changed.is_none() {
            return Ok(false);
        }
        self.selection = None;
        self.remember_selection_transaction(before);
        self.rgba.clear();
        self.rendered_frame = None;
        self.rendered_revision = 0;
        self.dirty = Dirty::Full;
        self.preview_rect = None;
        Ok(true)
    }

    /// Clear the selection (subsequent paint is unconstrained).
    pub fn clear_selection(&mut self) {
        self.selection = None;
    }

    /// Whether a selection is active.
    pub fn has_selection(&self) -> bool {
        self.selection.is_some()
    }

    /// Selection as `[x, y, width, height]` in canvas pixels, or an empty
    /// array when nothing is selected.
    pub fn selection(&self) -> Vec<i32> {
        match &self.selection {
            Some(selection) => {
                let bounds = selection.bounds();
                vec![
                    bounds.x,
                    bounds.y,
                    bounds.width as i32,
                    bounds.height as i32,
                ]
            }
            None => Vec::new(),
        }
    }

    fn combine_selection(
        &mut self,
        candidate: Option<SelectionMask>,
        mode: &str,
    ) -> Result<(), JsError> {
        let next = match mode {
            "new" => candidate,
            "add" => match (&self.selection, &candidate) {
                (Some(current), Some(candidate)) => current.union(candidate),
                (None, candidate) => candidate.clone(),
                (Some(_), None) => self.selection.clone(),
            },
            "subtract" => match (&self.selection, &candidate) {
                (Some(current), Some(candidate)) => current.subtract(candidate),
                (current, _) => current.clone(),
            },
            "intersect" => match (&self.selection, &candidate) {
                (Some(current), Some(candidate)) => current.intersect(candidate),
                _ => None,
            },
            other => return Err(err(format!("unknown selection mode {other}"))),
        };
        self.selection = next.filter(|mask| !mask.is_empty());
        Ok(())
    }

    fn wand_points(
        &self,
        layer: u32,
        frame: u32,
        x: i32,
        y: i32,
        tolerance: u8,
        sample_composite: bool,
    ) -> Result<Vec<(i32, i32)>, JsError> {
        if !sane_point(x, y) || x < 0 || y < 0 {
            return Err(err("魔棒位置在画布外"));
        }
        let frame_index = frame as usize;
        let layer = self.layer_id(layer)?;
        let frame = self.frame_id(frame)?;
        let canvas = self.editor.document().canvas();
        if x as u32 >= canvas.width || y as u32 >= canvas.height {
            return Err(err("魔棒位置在画布外"));
        }
        if sample_composite {
            let rgba = pixel_render::render_frame(self.editor.document(), frame_index, false, 1)
                .map_err(err)?;
            let image = Image::new(canvas.width, canvas.height, rgba).map_err(err)?;
            flood_fill_points_from_canvas(&image, x as u32, y as u32, true, tolerance).map_err(err)
        } else {
            flood_fill_points(
                self.editor.document(),
                &layer,
                &frame,
                x as u32,
                y as u32,
                true,
                tolerance,
            )
            .map_err(err)
        }
    }

    // --- shapes --------------------------------------------------------

    #[allow(clippy::too_many_arguments)]
    pub fn begin_shape(
        &mut self,
        kind: u8,
        layer: u32,
        frame: u32,
        x: i32,
        y: i32,
        brush: u32,
        packed: u32,
    ) -> Result<(), JsError> {
        self.begin_shape_brush(
            kind, layer, frame, x, y, brush, "square", 255, false, packed,
        )
    }

    /// Shape drag with the same brush shape/opacity options as freehand.
    #[allow(clippy::too_many_arguments)]
    pub fn begin_shape_brush(
        &mut self,
        kind: u8,
        layer: u32,
        frame: u32,
        x: i32,
        y: i32,
        size: u32,
        shape: &str,
        opacity: u8,
        erase: bool,
        packed: u32,
    ) -> Result<(), JsError> {
        if !(SHAPE_LINE..=SHAPE_ELLIPSE).contains(&kind) {
            return Err(err("unknown shape kind"));
        }
        if !sane_point(x, y) {
            return Ok(());
        }
        let shape = match shape {
            "square" => pixel_core::BrushShape::Square,
            "circle" => pixel_core::BrushShape::Circle,
            other => return Err(err(format!("unknown brush shape {other}"))),
        };
        let brush = pixel_core::BrushSpec {
            size,
            shape,
            opacity,
            erase,
        };
        brush.validate().map_err(err)?;
        let layer = self.layer_id(layer)?;
        let frame = self.frame_id(frame)?;
        if opacity == 0 {
            self.shape = None;
            self.shape_points.clear();
            return Ok(());
        }
        self.preview_points_rendered = 0;
        let mut color = unpack_color(packed);
        color.a = (u16::from(color.a) * u16::from(opacity) / 255) as u8;
        let canvas = self.editor.document().canvas();
        let shape = ShapeDrag {
            kind,
            layer,
            frame,
            color,
            start: (x, y),
            current: (x, y),
            brush,
            symmetry: self.symmetry,
            canvas_width: canvas.width,
            canvas_height: canvas.height,
        };
        self.shape_points = compute_shape_points(&shape);
        self.shape = Some(shape);
        Ok(())
    }

    pub fn shape_to(&mut self, x: i32, y: i32) {
        if !sane_point(x, y) {
            return;
        }
        let points = {
            let Some(shape) = self.shape.as_mut() else {
                return;
            };
            shape.current = (x, y);
            compute_shape_points(shape)
        };
        self.shape_points = points;
    }

    pub fn end_shape(&mut self) -> Result<(), JsError> {
        let Some(shape) = self.shape.take() else {
            return Ok(());
        };
        self.shape_points.clear();
        // Paint colours are already multiplied by opacity in begin_shape_brush;
        // erase uses opacity as strength. Either way the command bus expands the
        // raw outline centres, so shapes and freehand share one pixel formula.
        let mut brush = shape.brush;
        if !brush.erase {
            brush.opacity = 255;
        }
        let selection = self.selection.clone();
        let points = raw_shape_points(&shape);
        let edit = Edit::CelStroke {
            layer: shape.layer,
            frame: shape.frame,
            points,
            color: shape.color,
            brush,
            selection,
        };
        let effect = self.editor.dispatch(edit).map_err(err)?;
        if let Some(rect) = effect.changed {
            self.mark_dirty_rect(PxRect {
                x: rect.x,
                y: rect.y,
                w: rect.width,
                h: rect.height,
            });
            self.preview_rect = None;
        }
        Ok(())
    }

    pub fn cancel_shape(&mut self) {
        self.shape = None;
        self.shape_points.clear();
        self.drop_preview_cache();
    }

    // --- clipboard ------------------------------------------------------

    /// Read the selected layer's pixels in a canvas rectangle as RGBA.
    ///
    /// This is a read-only companion to [`Session::paste_pixels`]. Pixels the
    /// cel does not cover are transparent, so copying outside a moved cel is
    /// still well-defined. The caller owns the bytes (an app-level clipboard).
    #[allow(clippy::too_many_arguments)]
    pub fn read_cel_rect(
        &self,
        layer: u32,
        frame: u32,
        x0: i32,
        y0: i32,
        x1: i32,
        y1: i32,
    ) -> Result<Vec<u8>, JsError> {
        let layer = self.layer_id(layer)?;
        let frame = self.frame_id(frame)?;
        if !sane_point(x0, y0) || !sane_point(x1, y1) {
            return Ok(Vec::new());
        }
        let canvas = self.editor.document().canvas();
        let rect = normalize_rect((x0, y0), (x1, y1));
        let Some(rect) = clip_to_canvas(rect, canvas.width, canvas.height) else {
            return Ok(Vec::new());
        };
        let byte_len = (rect.w as usize)
            .checked_mul(rect.h as usize)
            .and_then(|v| v.checked_mul(4))
            .ok_or_else(|| err("复制区域过大"))?;
        let mut out = vec![0u8; byte_len];
        let Some(cel) = self.editor.document().cel(&layer, &frame) else {
            return Ok(out);
        };
        let image = self
            .editor
            .document()
            .cel_image(&layer, &frame)
            .ok_or_else(|| err("linked cel image missing"))?;
        let offset = cel.offset();
        let stride = image.width() as usize * 4;
        let x_start = rect.x.max(offset.x);
        let x_end = (rect.x + rect.w as i32).min(offset.x + image.width() as i32);
        if x_end <= x_start {
            return Ok(out);
        }
        for row in 0..rect.h as i32 {
            let canvas_y = rect.y + row;
            let image_y = canvas_y - offset.y;
            if image_y < 0 || image_y >= image.height() as i32 {
                continue;
            }
            let src = image_y as usize * stride + (x_start - offset.x) as usize * 4;
            let len = (x_end - x_start) as usize * 4;
            let dst = (row as usize * rect.w as usize + (x_start - rect.x) as usize) * 4;
            out[dst..dst + len].copy_from_slice(&image.data()[src..src + len]);
        }
        Ok(out)
    }

    /// Paste RGBA bytes at a canvas rect onto the current layer/frame.
    ///
    /// The paste is one undo step and grows the cel when the target falls
    /// outside it. The rect is clipped to the canvas; fully outside is a no-op.
    #[allow(clippy::too_many_arguments)]
    pub fn paste_pixels(
        &mut self,
        layer: u32,
        frame: u32,
        x: i32,
        y: i32,
        w: u32,
        h: u32,
        pixels: &[u8],
    ) -> Result<(), JsError> {
        self.paste_pixels_at(layer, frame, x, y, w, h, pixels, None)
    }

    /// Paste RGBA bytes but write only the pixels set in the 1-bit `bits` mask
    /// (row-major, LSB first, hex). Unselected destination pixels are kept.
    #[allow(clippy::too_many_arguments)]
    pub fn paste_pixels_masked(
        &mut self,
        layer: u32,
        frame: u32,
        x: i32,
        y: i32,
        w: u32,
        h: u32,
        pixels: &[u8],
        bits: &str,
    ) -> Result<(), JsError> {
        let canvas = self.editor.document().canvas();
        let mask = SelectionMask::from_bits_hex(IRect::new(x, y, w, h), bits)
            .map_err(err)?
            .cropped(IRect::new(0, 0, canvas.width, canvas.height))
            .ok_or_else(|| err("选区在画布外"))?;
        self.paste_pixels_at(layer, frame, x, y, w, h, pixels, Some(mask))
    }

    #[allow(clippy::too_many_arguments)]
    fn paste_pixels_at(
        &mut self,
        layer: u32,
        frame: u32,
        x: i32,
        y: i32,
        w: u32,
        h: u32,
        pixels: &[u8],
        selection: Option<SelectionMask>,
    ) -> Result<(), JsError> {
        let layer = self.layer_id(layer)?;
        let frame = self.frame_id(frame)?;
        if w == 0 || h == 0 {
            return Ok(());
        }
        if !sane_point(x, y) {
            return Ok(());
        }
        let canvas = self.editor.document().canvas();
        if w > canvas.width || h > canvas.height {
            return Err(err("剪贴板大于画布，已拒绝粘贴"));
        }
        let expected = (w as usize)
            .checked_mul(h as usize)
            .and_then(|v| v.checked_mul(4))
            .ok_or_else(|| err("粘贴区域过大"))?;
        if pixels.len() != expected {
            return Err(err("剪贴板像素长度与区域不一致"));
        }
        let rect = PxRect { x, y, w, h };
        let Some(clipped) = clip_to_canvas(rect, canvas.width, canvas.height) else {
            return Ok(());
        };
        let dx = (clipped.x - x) as usize;
        let dy = (clipped.y - y) as usize;
        let cropped = if dx == 0 && dy == 0 && clipped.w == w && clipped.h == h {
            pixels.to_vec()
        } else {
            let src_w = w as usize;
            let mut out = Vec::with_capacity(clipped.w as usize * clipped.h as usize * 4);
            for row in 0..clipped.h as usize {
                let start = ((row + dy) * src_w + dx) * 4;
                out.extend_from_slice(&pixels[start..start + clipped.w as usize * 4]);
            }
            out
        };
        self.editor
            .dispatch(Edit::CelPastePixels {
                layer,
                frame,
                rect: IRect::new(clipped.x, clipped.y, clipped.w, clipped.h),
                pixels: cropped,
                selection,
            })
            .map_err(err)?;
        Ok(())
    }

    // --- direct edits ---------------------------------------------------

    pub fn flood_fill(
        &mut self,
        layer: u32,
        frame: u32,
        x: u32,
        y: u32,
        packed: u32,
    ) -> Result<(), JsError> {
        self.flood_fill_ex(layer, frame, x, y, packed, true, 0, false)
    }

    /// Flood fill with tolerance and contiguous/global mode. The shell mirrors
    /// these in the Context Bar; scripts get the same behavior. Symmetry
    /// mirrors the seed and groups every fill into one undo step.
    #[allow(clippy::too_many_arguments)]
    pub fn flood_fill_ex(
        &mut self,
        layer: u32,
        frame: u32,
        x: u32,
        y: u32,
        packed: u32,
        contiguous: bool,
        tolerance: u8,
        sample_composite: bool,
    ) -> Result<(), JsError> {
        let layer_id = self.layer_id(layer)?;
        let frame_id = self.frame_id(frame)?;
        let canvas = self.editor.document().canvas();
        let seed_x = i32::try_from(x).map_err(|_| err("fill x overflow"))?;
        let seed_y = i32::try_from(y).map_err(|_| err("fill y overflow"))?;
        let seeds = symmetry_points(
            self.symmetry,
            canvas.width,
            canvas.height,
            &[(seed_x, seed_y)],
        );
        if seeds.len() <= 1 {
            return self.flood_fill_one(
                layer_id,
                frame_id,
                frame as usize,
                x,
                y,
                packed,
                contiguous,
                tolerance,
                sample_composite,
            );
        }
        self.editor
            .transaction_begin(Some("symmetry fill".to_string()))
            .map_err(err)?;
        let result = (|| -> Result<(), JsError> {
            for (sx, sy) in seeds {
                self.flood_fill_one(
                    layer_id.clone(),
                    frame_id.clone(),
                    frame as usize,
                    sx as u32,
                    sy as u32,
                    packed,
                    contiguous,
                    tolerance,
                    sample_composite,
                )?;
            }
            self.editor.transaction_commit().map_err(err)?;
            Ok(())
        })();
        if let Err(error) = result {
            let _ = self.editor.transaction_rollback();
            return Err(error);
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    fn flood_fill_one(
        &mut self,
        layer: String,
        frame: String,
        frame_idx: usize,
        x: u32,
        y: u32,
        packed: u32,
        contiguous: bool,
        tolerance: u8,
        sample_composite: bool,
    ) -> Result<(), JsError> {
        if sample_composite {
            let canvas = self.editor.document().canvas();
            let rgba = pixel_render::render_frame(self.editor.document(), frame_idx, false, 1)
                .map_err(err)?;
            let image = pixel_core::Image::new(canvas.width, canvas.height, rgba).map_err(err)?;
            let color = unpack_color(packed);
            let target = image
                .get_pixel(x, y)
                .ok_or_else(|| err("该位置没有像素可填充"))?;
            if tolerance == 0 && target == color {
                return Ok(());
            }
            let points =
                pixel_core::flood_fill_points_from_canvas(&image, x, y, contiguous, tolerance)
                    .map_err(err)?;
            let selection = self.selection.clone();
            let edit = match selection {
                Some(selection) => Edit::CelPaintPixelsMasked {
                    layer,
                    frame,
                    points,
                    color,
                    selection,
                },
                None => Edit::CelPaintPixels {
                    layer,
                    frame,
                    points,
                    color,
                },
            };
            self.editor.dispatch(edit).map_err(err)?;
            return Ok(());
        }
        if self.selection.is_some() {
            // Selection active: compute the region, clip it, paint in one
            // command (one undo step). Canvas coordinates throughout.
            let color = unpack_color(packed);
            let points = pixel_core::flood_fill_points(
                self.editor.document(),
                &layer,
                &frame,
                x,
                y,
                contiguous,
                tolerance,
            )
            .map_err(err)?;
            // Only an exact match at tolerance 0 is a guaranteed no-op; with
            // tolerance the fill can still change nearby colors.
            if tolerance == 0 && self.canvas_color(&layer, &frame, x, y) == color {
                return Ok(());
            }
            self.editor
                .dispatch(Edit::CelPaintPixelsMasked {
                    layer,
                    frame,
                    points,
                    color,
                    selection: self
                        .selection
                        .clone()
                        .ok_or_else(|| err("selection disappeared"))?,
                })
                .map_err(err)?;
            return Ok(());
        }
        // Flood fill works in image space; canvas space only lines up when the
        // cel sits at the origin.
        let (offset, cw, ch) = match self.editor.document().cel(&layer, &frame) {
            Some(cel) => {
                let image = self
                    .editor
                    .document()
                    .cel_image(&layer, &frame)
                    .ok_or_else(|| err("linked cel image missing"))?;
                (cel.offset(), image.width(), image.height())
            }
            None => (
                IVec2::ZERO,
                self.editor.document().canvas().width,
                self.editor.document().canvas().height,
            ),
        };
        let ix = x as i64 - offset.x as i64;
        let iy = y as i64 - offset.y as i64;
        if ix < 0 || iy < 0 || ix >= cw as i64 || iy >= ch as i64 {
            return Err(err("该位置没有像素可填充（图层已偏移）"));
        }
        self.editor
            .dispatch(Edit::CelFloodFill {
                layer,
                frame,
                x: ix as u32,
                y: iy as u32,
                color: unpack_color(packed),
                contiguous,
                tolerance,
            })
            .map_err(err)?;
        Ok(())
    }

    /// Sample the current layer's cel at a canvas pixel (0 when transparent).
    pub fn sample_layer(&self, layer: u32, frame: u32, x: u32, y: u32) -> Result<u32, JsError> {
        self.sample_layer_impl(layer, frame, x, y).map_err(err)
    }

    /// Native-testable body of [`Session::sample_layer`] (no `JsError`).
    fn sample_layer_impl(&self, layer: u32, frame: u32, x: u32, y: u32) -> Result<u32, String> {
        let doc = self.editor.document();
        let layer = doc
            .layers()
            .get(layer as usize)
            .ok_or_else(|| format!("layer index {layer} out of range"))?
            .id()
            .clone();
        let frame = doc
            .frames()
            .get(frame as usize)
            .ok_or_else(|| format!("frame index {frame} out of range"))?
            .id()
            .clone();
        let canvas = doc.canvas();
        if x >= canvas.width || y >= canvas.height {
            return Err("sample point outside the canvas".to_string());
        }
        if doc.layer(&layer).is_some_and(|layer| layer.is_group()) {
            return Err("groups have no pixels; use composite sampling".to_string());
        }
        let Some(cel) = doc.cel(&layer, &frame) else {
            return Ok(0);
        };
        let offset = cel.offset();
        let ix = i64::from(x) - i64::from(offset.x);
        let iy = i64::from(y) - i64::from(offset.y);
        let image = doc
            .cel_image(&layer, &frame)
            .ok_or_else(|| "linked cel image missing".to_string())?;
        if ix < 0 || iy < 0 || ix >= i64::from(image.width()) || iy >= i64::from(image.height()) {
            return Ok(0);
        }
        let color = image
            .get_pixel(ix as u32, iy as u32)
            .unwrap_or(pixel_core::Color::TRANSPARENT);
        Ok(u32::from(color.r)
            | u32::from(color.g) << 8
            | u32::from(color.b) << 16
            | u32::from(color.a) << 24)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn clear_rect(
        &mut self,
        layer: u32,
        frame: u32,
        x0: i32,
        y0: i32,
        x1: i32,
        y1: i32,
    ) -> Result<(), JsError> {
        let layer = self.layer_id(layer)?;
        let frame = self.frame_id(frame)?;
        if !sane_point(x0, y0) || !sane_point(x1, y1) {
            return Ok(());
        }
        let (offset, cw, ch) = match self.editor.document().cel(&layer, &frame) {
            Some(cel) => {
                let image = self
                    .editor
                    .document()
                    .cel_image(&layer, &frame)
                    .ok_or_else(|| err("linked cel image missing"))?;
                (cel.offset(), image.width(), image.height())
            }
            None => (
                IVec2::ZERO,
                self.editor.document().canvas().width,
                self.editor.document().canvas().height,
            ),
        };
        let rect = normalize_rect((x0, y0), (x1, y1));
        let rect_mask = SelectionMask::rect(IRect::new(rect.x, rect.y, rect.w, rect.h));
        let selection = match &self.selection {
            Some(selection) => match selection.intersect(&rect_mask) {
                Some(clipped) => clipped,
                None => return Ok(()),
            },
            None => rect_mask,
        };
        let Some(image_selection) = selection
            .translated(-offset.x, -offset.y)
            .and_then(|mask| mask.cropped(IRect::new(0, 0, cw, ch)))
        else {
            return Ok(());
        };
        let image_rect = image_selection.bounds();
        self.editor
            .dispatch(Edit::CelClearRect {
                layer,
                frame,
                rect: image_rect,
                selection: Some(image_selection),
            })
            .map_err(err)?;
        Ok(())
    }

    // --- move (grouped into one undo step) ------------------------------

    pub fn begin_move(&mut self, layer: u32, frame: u32) -> Result<(), JsError> {
        let layer = self.layer_id(layer)?;
        let frame = self.frame_id(frame)?;
        let offset = self
            .editor
            .document()
            .cel(&layer, &frame)
            .map(|cel| cel.offset())
            .unwrap_or(IVec2::ZERO);
        self.editor
            .transaction_begin(Some("move".to_string()))
            .map_err(err)?;
        self.move_start = Some((layer, frame, offset));
        Ok(())
    }

    pub fn move_to(&mut self, dx: i32, dy: i32) -> Result<(), JsError> {
        let Some((layer, frame, start)) = self.move_start.as_ref() else {
            return Ok(());
        };
        let offset = IVec2::new(start.x + dx, start.y + dy);
        self.editor
            .dispatch(Edit::CelSetOffset {
                layer: layer.clone(),
                frame: frame.clone(),
                offset,
            })
            .map_err(err)?;
        Ok(())
    }

    pub fn end_move(&mut self) -> Result<(), JsError> {
        if self.move_start.take().is_none() {
            return Ok(());
        }
        self.editor.transaction_commit().map_err(err)?;
        Ok(())
    }

    /// Abandon an in-progress move and roll the transaction back.
    ///
    /// Required when a gesture is interrupted (e.g. a second finger starts a
    /// pinch): leaving the transaction open would disable undo/redo until the
    /// page reloads.
    /// Move the pixels inside the current selection by `(dx, dy)` canvas
    /// pixels as one undo step. Does nothing when there is no selection.
    /// Show a pending selection move without committing it. The next
    /// `render` includes the translated pixels; `clear_move_preview` drops it.
    #[allow(clippy::too_many_arguments)] // wasm-bindgen API: flat numeric parameters.
    pub fn set_move_preview(
        &mut self,
        layer: u32,
        frame: u32,
        x: i32,
        y: i32,
        w: u32,
        h: u32,
        dx: i32,
        dy: i32,
    ) -> Result<(), JsError> {
        if w == 0 || h == 0 {
            self.move_preview = None;
            self.drop_preview_cache();
            return Ok(());
        }
        let layer = self.layer_id(layer)?;
        let frame = self.frame_id(frame)?;
        let canvas = self.editor.document().canvas();
        let rect = clamp_selection_rect(PxRect { x, y, w, h }, canvas.width, canvas.height)
            .ok_or_else(|| err("selection outside the canvas"))?;
        self.move_preview = Some(MoveDrag {
            layer,
            frame,
            rect,
            selection: SelectionMask::rect(IRect::new(rect.x, rect.y, rect.w, rect.h)),
            dx,
            dy,
        });
        Ok(())
    }

    /// Show a pending move of the **current mask selection** without committing.
    /// Unlike [`Self::set_move_preview`], this keeps non-rectangular shapes.
    pub fn set_selection_move_preview(
        &mut self,
        layer: u32,
        frame: u32,
        dx: i32,
        dy: i32,
    ) -> Result<(), JsError> {
        let Some(selection) = self.selection.clone() else {
            self.move_preview = None;
            self.drop_preview_cache();
            return Ok(());
        };
        let layer = self.layer_id(layer)?;
        let frame = self.frame_id(frame)?;
        let canvas = self.editor.document().canvas();
        let selection = selection
            .cropped(IRect::new(0, 0, canvas.width, canvas.height))
            .ok_or_else(|| err("selection outside the canvas"))?;
        let bounds = selection.bounds();
        self.move_preview = Some(MoveDrag {
            layer,
            frame,
            rect: PxRect {
                x: bounds.x,
                y: bounds.y,
                w: bounds.width,
                h: bounds.height,
            },
            selection,
            dx,
            dy,
        });
        Ok(())
    }

    /// Drop the pending selection move preview.
    pub fn clear_move_preview(&mut self) {
        self.move_preview = None;
        self.drop_preview_cache();
    }

    pub fn move_selection(
        &mut self,
        layer: u32,
        frame: u32,
        dx: i32,
        dy: i32,
    ) -> Result<bool, JsError> {
        let Some(selection) = self.selection.clone() else {
            return Ok(false);
        };
        let layer = self.layer_id(layer)?;
        let frame = self.frame_id(frame)?;
        let bounds = selection.bounds();
        let before = Some(selection.clone());
        let effect = self
            .editor
            .dispatch(Edit::CelMoveSelection {
                layer,
                frame,
                rect: IRect::new(bounds.x, bounds.y, bounds.width, bounds.height),
                dx,
                dy,
                selection: Some(selection),
            })
            .map_err(err)?;
        if effect.changed.is_some() {
            let canvas = self.editor.document().canvas();
            self.selection = self
                .selection
                .as_ref()
                .and_then(|mask| mask.translated(dx, dy))
                .and_then(|mask| mask.cropped(IRect::new(0, 0, canvas.width, canvas.height)))
                .filter(|mask| !mask.is_empty());
            self.remember_selection_transaction(before);
        }
        self.move_preview = None;
        Ok(effect.changed.is_some())
    }

    pub fn cancel_move(&mut self) -> Result<(), JsError> {
        if self.move_start.take().is_none() {
            return Ok(());
        }
        self.editor.transaction_rollback().map_err(err)?;
        Ok(())
    }

    // --- history -------------------------------------------------------

    /// Number of undoable transactions in history.
    pub fn undo_depth(&self) -> u32 {
        u32::try_from(self.editor.history_status().undo).unwrap_or(u32::MAX)
    }

    pub fn can_undo(&self) -> bool {
        self.editor.history_status().undo > 0
    }

    pub fn can_redo(&self) -> bool {
        self.editor.history_status().redo > 0
    }

    fn remember_selection_transaction(&mut self, before: Option<SelectionMask>) {
        let id = self
            .editor
            .active_transaction_id()
            .or_else(|| self.editor.last_committed_transaction());
        let Some(id) = id else {
            return;
        };
        self.selection_history
            .insert(id, (before, self.selection.clone()));
        while self.selection_history.len() > 256 {
            let Some(oldest) = self.selection_history.keys().next().copied() else {
                break;
            };
            self.selection_history.remove(&oldest);
        }
    }

    fn restore_selection_from_history(&mut self, id: Option<u64>, before: bool) {
        let Some(id) = id else {
            return;
        };
        let Some((before_selection, after_selection)) = self.selection_history.get(&id) else {
            return;
        };
        self.selection = if before {
            before_selection.clone()
        } else {
            after_selection.clone()
        };
    }

    pub fn undo(&mut self) -> Result<bool, JsError> {
        if self.gesture_active() || !self.can_undo() {
            return Ok(false);
        }
        self.editor.undo().map_err(err)?;
        let id = self.editor.last_undone_transaction();
        self.restore_selection_from_history(id, true);
        Ok(true)
    }

    pub fn redo(&mut self) -> Result<bool, JsError> {
        if self.gesture_active() || !self.can_redo() {
            return Ok(false);
        }
        self.editor.redo().map_err(err)?;
        let id = self.editor.last_redone_transaction();
        self.restore_selection_from_history(id, false);
        Ok(true)
    }

    // --- versioned command entry  -------------------------------

    /// Dispatch one versioned JSON command:
    /// `{ "version": 1, "id": "cel.paint_pixels", "params": { … },
    ///    "expected_revision": <optional> }`.
    ///
    /// Returns a JSON envelope (`{"ok":true,…}` on success,
    /// `{"ok":false,"error":{"code":…,"message":…}}` otherwise). Malformed
    /// commands, unknown ids and document-level rejections never throw across
    /// the wasm boundary.
    ///
    /// The UI selection is shell state and is **not** applied: commands target
    /// the exact layer/frame/rect in their params, unlike pointer tools.
    pub fn dispatch_json(&mut self, json: &str) -> String {
        let result = (|| -> Result<String, WireError> {
            let decoded = wire::decode_json(json)?;
            let effect = match decoded.expected_revision {
                Some(expected) => self.editor.dispatch_expecting(decoded.edit, expected)?,
                None => self.editor.dispatch(decoded.edit)?,
            };
            // The revision check in `render` normally catches edits, but a
            // dispatch inside a transaction does not bump the revision until
            // commit; mark the frame dirty so intermediate renders are right.
            self.dirty = Dirty::Full;
            let revision = self.editor.document().revision();
            serde_json::to_string(&wire::effect_value(&effect, revision))
                .map_err(|error| WireError::invalid(format!("could not encode result: {error}")))
        })();
        match result {
            Ok(text) => text,
            Err(error) => wire_error_json(&error),
        }
    }

    /// Begin one undo transaction. Dispatches until `commit_transaction` or
    /// `rollback_transaction` join it; a nested begin is a `conflict`.
    pub fn begin_transaction(&mut self, label: Option<String>) -> String {
        match self.editor.transaction_begin(label) {
            Ok(id) => serde_json::to_string(&serde_json::json!({
                "ok": true,
                "transaction": id,
            }))
            .unwrap_or_else(|_| command_error_fallback()),
            Err(error) => wire_error_json(&WireError::from(error)),
        }
    }

    /// Commit the active transaction. An empty transaction is discarded
    /// without a revision bump or an undo entry.
    pub fn commit_transaction(&mut self) -> String {
        match self.editor.transaction_commit() {
            Ok((id, revision)) => {
                self.dirty = Dirty::Full;
                serde_json::to_string(&serde_json::json!({
                    "ok": true,
                    "transaction": id,
                    "revision": revision,
                }))
                .unwrap_or_else(|_| command_error_fallback())
            }
            Err(error) => wire_error_json(&WireError::from(error)),
        }
    }

    /// Roll back the active transaction. The revision is unchanged, so the
    /// cached frame is marked dirty explicitly.
    pub fn rollback_transaction(&mut self) -> String {
        match self.editor.transaction_rollback() {
            Ok(id) => {
                self.dirty = Dirty::Full;
                serde_json::to_string(&serde_json::json!({
                    "ok": true,
                    "transaction": id,
                }))
                .unwrap_or_else(|_| command_error_fallback())
            }
            Err(error) => wire_error_json(&WireError::from(error)),
        }
    }

    // --- layers --------------------------------------------------------

    /// Layer list, bottom-to-top, as JSON:
    /// `[{id, name, visible, locked, opacity, color, blend, group, isGroup,
    /// linked, effectiveVisible}]`. `group` is the parent group id or null;
    /// `isGroup` marks a group node; `linked` marks linked cels;
    /// `effectiveVisible` includes hidden ancestors.
    pub fn layers_json(&self) -> String {
        let layers: Vec<serde_json::Value> = self
            .editor
            .document()
            .layers()
            .iter()
            .map(|layer| {
                serde_json::json!({
                    "id": layer.id(),
                    "name": layer.name(),
                    "visible": layer.visible(),
                    "locked": layer.locked(),
                    "opacity": layer.opacity(),
                    "color": layer.color(),
                    "blend": layer.blend().as_str(),
                    "group": layer.group(),
                    "isGroup": layer.is_group(),
                    "linked": self.editor.document().cels().iter().any(|cel| {
                        cel.layer() == layer.id() && cel.link_group().is_some()
                    }),
                    "effectiveVisible": self
                        .editor
                        .document()
                        .layer_effective(layer.id())
                        .is_some_and(|(visible, _)| visible),
                })
            })
            .collect();
        serde_json::Value::Array(layers).to_string()
    }

    pub fn add_layer(&mut self, name: &str) -> Result<(), JsError> {
        self.editor
            .dispatch(Edit::LayerAdd {
                id: None,
                name: Some(name.to_string()),
                index: None,
            })
            .map_err(err)?;
        Ok(())
    }

    /// Add an empty layer group on top of the stack.
    pub fn add_group(&mut self, name: &str) -> Result<(), JsError> {
        self.editor
            .dispatch(Edit::LayerGroupAdd {
                id: None,
                name: Some(name.to_string()),
                index: None,
            })
            .map_err(err)?;
        Ok(())
    }

    /// Move the layer at `index` under the group at `group_index`, or back to
    /// the root when `group_index` is absent.
    pub fn set_layer_group(&mut self, index: u32, group_index: Option<u32>) -> Result<(), JsError> {
        let id = self.layer_id(index)?;
        let group = group_index.map(|group| self.layer_id(group)).transpose()?;
        self.editor
            .dispatch(Edit::LayerSetGroup { id, group })
            .map_err(err)?;
        Ok(())
    }

    pub fn remove_layer(&mut self, index: u32) -> Result<(), JsError> {
        let id = self.layer_id(index)?;
        self.editor
            .dispatch(Edit::LayerRemove { id })
            .map_err(err)?;
        Ok(())
    }

    pub fn set_layer_name(&mut self, index: u32, name: &str) -> Result<(), JsError> {
        let id = self.layer_id(index)?;
        self.editor
            .dispatch(Edit::LayerUpdate {
                id,
                name: Some(name.to_string()),
                visible: None,
                locked: None,
                opacity: None,
            })
            .map_err(err)?;
        Ok(())
    }

    pub fn set_layer_visible(&mut self, index: u32, visible: bool) -> Result<(), JsError> {
        let id = self.layer_id(index)?;
        self.editor
            .dispatch(Edit::LayerUpdate {
                id,
                name: None,
                visible: Some(visible),
                locked: None,
                opacity: None,
            })
            .map_err(err)?;
        Ok(())
    }

    pub fn set_layer_locked(&mut self, index: u32, locked: bool) -> Result<(), JsError> {
        let id = self.layer_id(index)?;
        self.editor
            .dispatch(Edit::LayerUpdate {
                id,
                name: None,
                visible: None,
                locked: Some(locked),
                opacity: None,
            })
            .map_err(err)?;
        Ok(())
    }

    /// Set or clear a layer/group color label (`0..=7`).
    pub fn set_layer_color(&mut self, index: u32, color: Option<u8>) -> Result<(), JsError> {
        let id = self.layer_id(index)?;
        self.editor
            .dispatch(Edit::LayerSetColor { id, color })
            .map_err(err)?;
        Ok(())
    }

    /// Set a layer/group blend mode by its wire name.
    pub fn set_layer_blend(&mut self, index: u32, blend: &str) -> Result<(), JsError> {
        let id = self.layer_id(index)?;
        let blend = pixel_core::BlendMode::parse(blend)
            .ok_or_else(|| err(format!("unknown blend mode {blend}")))?;
        self.editor
            .dispatch(Edit::LayerSetBlend { id, blend })
            .map_err(err)?;
        Ok(())
    }

    /// Duplicate a non-group layer directly above it (pixels and offsets).
    pub fn duplicate_layer(&mut self, index: u32) -> Result<(), JsError> {
        let id = self.layer_id(index)?;
        self.editor
            .dispatch(Edit::LayerDuplicate { id })
            .map_err(err)?;
        Ok(())
    }

    /// Dissolve the group at `index`; direct children move to its parent.
    pub fn ungroup_layer(&mut self, index: u32) -> Result<(), JsError> {
        let id = self.layer_id(index)?;
        self.editor
            .dispatch(Edit::LayerUngroup { id })
            .map_err(err)?;
        Ok(())
    }

    /// Merge the layer at `index` into the layer directly below it (same
    /// parent, both non-group, visible and unlocked, no linked cels).
    ///
    /// Every frame is composed over the canvas with the layers' opacity/blend
    /// (via `pixel-ops`), written back to the lower layer as a Normal/255
    /// layer, and the upper layer is removed — one undo step. Content outside
    /// the canvas is not part of the merge.
    pub fn merge_down(&mut self, index: u32) -> Result<(), JsError> {
        self.merge_down_impl(index).map_err(err)
    }

    /// Roll back a failed merge, surfacing a rollback failure instead of
    /// leaving a half-merged document plus an active transaction silently.
    fn rollback_message(&mut self, cause: String) -> String {
        match self.editor.transaction_rollback() {
            Ok(_) => cause,
            Err(error) => format!("{cause}; rollback failed: {error}"),
        }
    }

    /// Native-testable body of [`Session::merge_down`] (no `JsError` on the
    /// error path, which would call into wasm-bindgen under `cargo test`).
    fn merge_down_impl(&mut self, index: u32) -> Result<(), String> {
        if index == 0 {
            return Err("the bottom layer has nothing to merge into".to_string());
        }
        let (lower_id, upper_id, lower_opacity, lower_blend, canvas) = {
            let doc = self.editor.document();
            let layers = doc.layers();
            let upper = layers
                .get(index as usize)
                .ok_or_else(|| format!("layer index {index} out of range"))?;
            let lower = &layers[index as usize - 1];
            if upper.is_group() || lower.is_group() {
                return Err("merge down does not accept layer groups".to_string());
            }
            if upper.group() != lower.group() {
                return Err("merge down requires the same parent".to_string());
            }
            if !upper.visible() || !lower.visible() {
                return Err("show both layers before merging".to_string());
            }
            if upper.locked() || lower.locked() {
                return Err("unlock both layers before merging".to_string());
            }
            let linked = doc.cels().iter().any(|cel| {
                (cel.layer() == lower.id() || cel.layer() == upper.id())
                    && cel.link_group().is_some()
            });
            if linked {
                return Err("unlink the cels of both layers before merging".to_string());
            }
            (
                lower.id().clone(),
                upper.id().clone(),
                lower.opacity(),
                lower.blend(),
                doc.canvas(),
            )
        };

        let rect = pixel_core::IRect::new(0, 0, canvas.width, canvas.height);
        let frames: Vec<String> = self
            .editor
            .document()
            .frames()
            .iter()
            .map(|frame| frame.id().clone())
            .collect();
        self.editor
            .transaction_begin(Some("merge down".to_string()))
            .map_err(|error| error.to_string())?;
        // Compose one frame at a time so a multi-frame merge never holds every
        // composed image in memory at once; a failure rolls the transaction back.
        for frame in frames {
            let composed = {
                let doc = self.editor.document();
                if doc.cel(&lower_id, &frame).is_none() && doc.cel(&upper_id, &frame).is_none() {
                    None
                } else {
                    Some(
                        pixel_ops::compose_layers(doc, &frame, rect, &[&lower_id, &upper_id])
                            .map(|image| image.data().to_vec())
                            .map_err(|error| error.to_string()),
                    )
                }
            };
            let pixels = match composed {
                None => continue,
                Some(Ok(pixels)) => pixels,
                Some(Err(message)) => return Err(self.rollback_message(message)),
            };
            if let Err(error) = self.editor.dispatch(Edit::CelSetImage {
                layer: lower_id.clone(),
                frame,
                offset: pixel_core::IVec2::ZERO,
                width: canvas.width,
                height: canvas.height,
                pixels,
            }) {
                return Err(self.rollback_message(error.to_string()));
            }
        }
        if lower_opacity != 255 {
            if let Err(error) = self.editor.dispatch(Edit::LayerUpdate {
                id: lower_id.clone(),
                name: None,
                visible: None,
                locked: None,
                opacity: Some(255),
            }) {
                return Err(self.rollback_message(error.to_string()));
            }
        }
        if lower_blend != pixel_core::BlendMode::Normal {
            if let Err(error) = self.editor.dispatch(Edit::LayerSetBlend {
                id: lower_id.clone(),
                blend: pixel_core::BlendMode::Normal,
            }) {
                return Err(self.rollback_message(error.to_string()));
            }
        }
        if let Err(error) = self.editor.dispatch(Edit::LayerRemove { id: upper_id }) {
            return Err(self.rollback_message(error.to_string()));
        }
        self.editor
            .transaction_commit()
            .map_err(|error| error.to_string())?;
        Ok(())
    }

    /// Flatten every visible layer (groups included, via the group-buffer
    /// rules) into one new bottom layer, then remove all original layers —
    /// one undo step. Hidden layers are removed too; undo restores them.
    pub fn flatten(&mut self) -> Result<(), JsError> {
        self.flatten_impl().map_err(err)
    }

    fn flatten_impl(&mut self) -> Result<(), String> {
        let source = self.editor.document().clone();
        if source.layers().len() < 2 {
            return Err("flatten needs at least two layers".to_string());
        }
        if !source.layers().iter().any(|layer| {
            source
                .layer_effective(layer.id())
                .is_some_and(|(visible, _)| visible)
        }) {
            return Err("show at least one layer before flattening".to_string());
        }
        let canvas = source.canvas();
        let rect = pixel_core::IRect::new(0, 0, canvas.width, canvas.height);
        // Adding a layer at the cap would be rejected; free one slot by
        // removing a childless layer (a leaf or an empty group) from the live
        // document, never a populated group subtree.
        let pre_remove = if source.layers().len() >= pixel_core::MAX_LAYERS {
            let leaf = source.layers().iter().find(|layer| {
                !source
                    .layers()
                    .iter()
                    .any(|child| child.group() == Some(layer.id()))
            });
            Some(
                leaf.map(|layer| layer.id().clone())
                    .ok_or_else(|| "could not free a layer slot for flatten".to_string())?,
            )
        } else {
            None
        };
        let frames: Vec<String> = source
            .frames()
            .iter()
            .map(|frame| frame.id().clone())
            .collect();

        self.editor
            .transaction_begin(Some("flatten".to_string()))
            .map_err(|error| error.to_string())?;
        if let Some(id) = pre_remove {
            if let Err(error) = self.editor.dispatch(Edit::LayerRemove { id }) {
                return Err(self.rollback_message(error.to_string()));
            }
        }
        let new_id = match self.editor.dispatch(Edit::LayerAdd {
            id: None,
            name: Some("拼合图层".to_string()),
            index: Some(0),
        }) {
            Ok(effect) => match effect.layer_ids.first() {
                Some(id) => id.clone(),
                None => {
                    return Err(
                        self.rollback_message("flatten layer add returned no id".to_string())
                    )
                }
            },
            Err(error) => return Err(self.rollback_message(error.to_string())),
        };
        for frame in frames {
            let image = match pixel_ops::compose_frame(&source, &frame, rect, false) {
                Ok(image) => image,
                Err(error) => return Err(self.rollback_message(error.to_string())),
            };
            if image
                .data()
                .as_chunks::<4>()
                .0
                .iter()
                .all(|pixel| pixel[3] == 0)
            {
                continue;
            }
            if let Err(error) = self.editor.dispatch(Edit::CelSetImage {
                layer: new_id.clone(),
                frame,
                offset: pixel_core::IVec2::ZERO,
                width: canvas.width,
                height: canvas.height,
                pixels: image.data().to_vec(),
            }) {
                return Err(self.rollback_message(error.to_string()));
            }
        }
        let roots: Vec<String> = self
            .editor
            .document()
            .layers()
            .iter()
            .filter(|layer| layer.group().is_none() && layer.id() != &new_id)
            .map(|layer| layer.id().clone())
            .collect();
        for id in roots {
            if let Err(error) = self.editor.dispatch(Edit::LayerRemove { id }) {
                return Err(self.rollback_message(error.to_string()));
            }
        }
        self.editor
            .transaction_commit()
            .map_err(|error| error.to_string())?;
        Ok(())
    }

    /// Move the layer at `from` to position `to` (same semantics as
    /// [`Edit::LayerReorder`]).
    pub fn move_layer(&mut self, from: u32, to: u32) -> Result<(), JsError> {
        let id = self.layer_id(from)?;
        self.editor
            .dispatch(Edit::LayerReorder {
                id,
                index: to as usize,
            })
            .map_err(err)?;
        Ok(())
    }

    pub fn set_layer_opacity(&mut self, index: u32, opacity: u8) -> Result<(), JsError> {
        let id = self.layer_id(index)?;
        self.editor
            .dispatch(Edit::LayerUpdate {
                id,
                name: None,
                visible: None,
                locked: None,
                opacity: Some(opacity),
            })
            .map_err(err)?;
        Ok(())
    }

    // --- frames --------------------------------------------------------

    /// Animation tags as JSON: `[{id, name, from, to, color:{r,g,b,a}, direction}]`.
    pub fn tags_json(&self) -> String {
        let tags: Vec<serde_json::Value> = self
            .editor
            .document()
            .tags()
            .iter()
            .map(|tag| {
                serde_json::json!({
                    "id": tag.id(),
                    "name": tag.name(),
                    "from": tag.from(),
                    "to": tag.to(),
                    "color": {
                        "r": tag.color().r,
                        "g": tag.color().g,
                        "b": tag.color().b,
                        "a": tag.color().a,
                    },
                    "direction": tag.direction().as_str(),
                })
            })
            .collect();
        serde_json::Value::Array(tags).to_string()
    }

    /// Add a tag; returns its generated/provided id.
    pub fn add_tag(
        &mut self,
        name: &str,
        from: &str,
        to: &str,
        packed: u32,
        direction: &str,
    ) -> Result<String, JsError> {
        self.editor
            .dispatch(Edit::TagAdd {
                id: None,
                name: name.to_string(),
                from: from.to_string(),
                to: to.to_string(),
                color: unpack_color(packed),
                direction: direction.to_string(),
            })
            .map_err(err)?;
        self.editor
            .document()
            .tags()
            .last()
            .map(|tag| tag.id().to_string())
            .ok_or_else(|| err("tag add produced no tag"))
    }

    /// Update only the fields that are provided (`None` keeps the old value).
    #[allow(clippy::too_many_arguments)]
    pub fn update_tag(
        &mut self,
        id: &str,
        name: Option<String>,
        from: Option<String>,
        to: Option<String>,
        packed: Option<u32>,
        direction: Option<String>,
    ) -> Result<(), JsError> {
        self.editor
            .dispatch(Edit::TagUpdate {
                id: id.to_string(),
                name,
                from,
                to,
                color: packed.map(unpack_color),
                direction,
            })
            .map_err(err)?;
        Ok(())
    }

    /// Remove a tag by id.
    pub fn remove_tag(&mut self, id: &str) -> Result<(), JsError> {
        self.editor
            .dispatch(Edit::TagRemove { id: id.to_string() })
            .map_err(err)?;
        Ok(())
    }

    /// Frame list as JSON: `[{id, durationMs}]`.
    pub fn frames_json(&self) -> String {
        let frames: Vec<serde_json::Value> = self
            .editor
            .document()
            .frames()
            .iter()
            .map(|frame| {
                serde_json::json!({
                    "id": frame.id(),
                    "durationMs": frame.duration_ms(),
                })
            })
            .collect();
        serde_json::Value::Array(frames).to_string()
    }

    /// Link state per frame for one layer: `[{frame, linkGroup}]`.
    /// `linkGroup` is null for an independent cel or a frame without a cel.
    pub fn cel_links_json(&self, layer: u32) -> Result<String, JsError> {
        let layer = self.layer_id(layer)?;
        let doc = self.editor.document();
        let links: Vec<serde_json::Value> = doc
            .frames()
            .iter()
            .map(|frame| {
                let cel = doc.cel(&layer, frame.id());
                let group = cel.and_then(|cel| cel.link_group());
                serde_json::json!({
                    "frame": frame.id(),
                    "hasCel": cel.is_some(),
                    "linkGroup": group,
                })
            })
            .collect();
        Ok(serde_json::Value::Array(links).to_string())
    }

    /// Link the cel at `frame` to the cel at `target_frame` (same layer).
    pub fn link_cel(&mut self, layer: u32, frame: u32, target_frame: u32) -> Result<(), JsError> {
        let layer = self.layer_id(layer)?;
        let frame = self.frame_id(frame)?;
        let target_frame = self.frame_id(target_frame)?;
        self.editor
            .dispatch(Edit::CelLink {
                layer: layer.clone(),
                frame,
                target_layer: layer,
                target_frame,
            })
            .map_err(err)?;
        Ok(())
    }

    /// Give the cel at `frame` its own pixels and leave its link group.
    pub fn unlink_cel(&mut self, layer: u32, frame: u32) -> Result<(), JsError> {
        let layer = self.layer_id(layer)?;
        let frame = self.frame_id(frame)?;
        self.editor
            .dispatch(Edit::CelUnlink { layer, frame })
            .map_err(err)?;
        Ok(())
    }

    /// Add a frame after `after` (`Some(index)`), or append when `None`.
    /// `duplicate` copies the reference frame and requires `Some(index)`.
    pub fn add_frame(&mut self, after: Option<u32>, duplicate: bool) -> Result<(), JsError> {
        let len = self.editor.document().frames().len();
        let target = frame_add_target(after, duplicate, len).map_err(err)?;
        let after_id = target
            .map(|index| self.frame_id(index as u32))
            .transpose()?;
        self.editor
            .dispatch(Edit::FrameAdd {
                id: None,
                after: after_id,
                duplicate,
            })
            .map_err(err)?;
        Ok(())
    }

    pub fn remove_frame(&mut self, index: u32) -> Result<(), JsError> {
        let id = self.frame_id(index)?;
        self.editor
            .dispatch(Edit::FrameRemove { id })
            .map_err(err)?;
        Ok(())
    }

    /// Move the frame at `index` to final position `to`.
    pub fn reorder_frame(&mut self, index: u32, to: u32) -> Result<(), JsError> {
        let id = self.frame_id(index)?;
        let len = self.editor.document().frames().len();
        if to as usize >= len {
            return Err(err(format!("frame index {to} out of range (len {len})")));
        }
        self.editor
            .dispatch(Edit::FrameReorder {
                id,
                index: to as usize,
            })
            .map_err(err)?;
        Ok(())
    }

    /// Set a frame's duration in milliseconds (`1..=60_000`).
    pub fn set_frame_duration(&mut self, index: u32, duration_ms: u32) -> Result<(), JsError> {
        let id = self.frame_id(index)?;
        self.editor
            .dispatch(Edit::FrameSetDuration { id, duration_ms })
            .map_err(err)?;
        Ok(())
    }

    /// Set every frame's duration in one undoable transaction (the FPS
    /// control). Rejects the whole batch if any frame rejects the value.
    pub fn set_all_frame_durations(&mut self, duration_ms: u32) -> Result<(), JsError> {
        let count = self.editor.document().frames().len();
        if count == 0 {
            return Ok(());
        }
        self.editor
            .transaction_begin(Some("frame durations".to_string()))
            .map_err(err)?;
        for index in 0..count {
            let id = match self.frame_id(index as u32) {
                Ok(id) => id,
                Err(e) => {
                    let _ = self.editor.transaction_rollback();
                    return Err(e);
                }
            };
            if let Err(e) = self
                .editor
                .dispatch(Edit::FrameSetDuration { id, duration_ms })
            {
                let _ = self.editor.transaction_rollback();
                return Err(err(e));
            }
        }
        self.editor.transaction_commit().map_err(err)?;
        Ok(())
    }

    // --- palette -------------------------------------------------------

    /// Palette as JSON: `["#rrggbbaa", ...]`.
    pub fn palette_json(&self) -> String {
        let colors: Vec<serde_json::Value> = self
            .editor
            .document()
            .palette()
            .colors()
            .iter()
            .map(|c| {
                serde_json::Value::String(format!("#{:02x}{:02x}{:02x}{:02x}", c.r, c.g, c.b, c.a))
            })
            .collect();
        serde_json::Value::Array(colors).to_string()
    }

    pub fn palette_len(&self) -> u32 {
        self.editor.document().palette().len() as u32
    }

    /// Replace the swatch at `index`, or append when `index == palette_len`.
    pub fn set_palette_color(&mut self, index: u32, packed: u32) -> Result<(), JsError> {
        self.editor
            .dispatch(Edit::PaletteSet {
                index: index as usize,
                color: unpack_color(packed),
            })
            .map_err(err)?;
        Ok(())
    }

    /// Insert the packed color at `index` (`0..=palette_len`).
    pub fn palette_insert(&mut self, index: u32, packed: u32) -> Result<(), JsError> {
        self.editor
            .dispatch(Edit::PaletteInsert {
                index: index as usize,
                color: unpack_color(packed),
            })
            .map_err(err)?;
        Ok(())
    }

    /// Remove the swatch at `index`.
    pub fn palette_remove(&mut self, index: u32) -> Result<(), JsError> {
        self.editor
            .dispatch(Edit::PaletteRemove {
                index: index as usize,
            })
            .map_err(err)?;
        Ok(())
    }

    /// Move the swatch at `from` to its final position `to`.
    pub fn palette_move(&mut self, from: u32, to: u32) -> Result<(), JsError> {
        self.editor
            .dispatch(Edit::PaletteMove {
                from: from as usize,
                to: to as usize,
            })
            .map_err(err)?;
        Ok(())
    }

    /// Replace the palette from GIMP `.gpl` text.
    ///
    /// Returns a JSON envelope (`{"ok":true,"count":N}` or
    /// `{"ok":false,"error":{...}}`) so a malformed file never throws across
    /// the wasm boundary and leaves the palette untouched.
    pub fn import_gpl(&mut self, text: &str) -> String {
        match pixel_io::parse_gpl_with_meta(text) {
            Ok(parsed) => {
                let count = parsed.colors.len() as u32;
                if let Err(error) = self
                    .editor
                    .transaction_begin(Some("import gpl".to_string()))
                {
                    return wire_error_json(&WireError::from(error));
                }
                let dispatch = |editor: &mut Editor, edit: Edit| editor.dispatch(edit);
                if let Err(error) = dispatch(
                    &mut self.editor,
                    Edit::PaletteReplace {
                        colors: parsed.colors,
                    },
                ) {
                    let _ = self.editor.transaction_rollback();
                    return wire_error_json(&WireError::from(error));
                }
                if let Err(error) = dispatch(
                    &mut self.editor,
                    Edit::PaletteSetMeta {
                        name: parsed.name,
                        columns: parsed.columns,
                    },
                ) {
                    let _ = self.editor.transaction_rollback();
                    return wire_error_json(&WireError::from(error));
                }
                match self.editor.transaction_commit() {
                    Ok(_) => serde_json::json!({"ok": true, "count": count}).to_string(),
                    Err(error) => wire_error_json(&WireError::from(error)),
                }
            }
            Err(error) => wire_error_json(&WireError::invalid(error.to_string())),
        }
    }

    /// Palette `.gpl` metadata as `{"name": string|null, "columns": number|null}`.
    pub fn palette_meta_json(&self) -> String {
        serde_json::json!({
            "name": self.editor.document().palette().name(),
            "columns": self.editor.document().palette().columns(),
        })
        .to_string()
    }
}

impl Session {
    /// Cel colour at a canvas point (transparent when outside the cel image).
    fn canvas_color(&self, layer: &str, frame: &str, x: u32, y: u32) -> Color {
        let Some(cel) = self.editor.document().cel(layer, frame) else {
            return Color::TRANSPARENT;
        };
        let ix = i64::from(x) - i64::from(cel.offset().x);
        let iy = i64::from(y) - i64::from(cel.offset().y);
        if ix < 0 || iy < 0 {
            return Color::TRANSPARENT;
        }
        self.editor
            .document()
            .cel_image(layer, frame)
            .unwrap_or_else(|| cel.image())
            .get_pixel(ix as u32, iy as u32)
            .unwrap_or(Color::TRANSPARENT)
    }

    fn wrap(doc: Document) -> Session {
        Session {
            editor: Editor::new(doc),
            paint: None,
            shape: None,
            shape_points: Vec::new(),
            selection: None,
            selection_history: BTreeMap::new(),
            move_start: None,
            move_preview: None,
            rgba: Vec::new(),
            rendered_frame: None,
            rendered_revision: 0,
            dirty: Dirty::Full,
            preview_rect: None,
            preview_points_rendered: 0,
            onion: false,
            onion_before: 1,
            onion_after: 1,
            onion_alpha: 96,
            onion_prev: Color::rgba(255, 80, 80, 255),
            onion_next: Color::rgba(80, 160, 255, 255),
            onion_layer: -1,
            onion_wrap: false,
            symmetry: Symmetry::None,
            hash_cache: None,
            export_overlay: None,
            export_metadata: Vec::new(),
            export_trace: None,
            import_loss_report_json: None,
        }
    }

    fn gesture_active(&self) -> bool {
        self.paint.is_some() || self.shape.is_some() || self.move_start.is_some()
    }

    fn onion_style(&self) -> Option<OnionStyle> {
        self.onion.then(|| OnionStyle {
            before: self.onion_before,
            after: self.onion_after,
            previous: self.onion_prev,
            next: self.onion_next,
            alpha: self.onion_alpha,
            layer_index: usize::try_from(self.onion_layer).ok(),
            wrap: self.onion_wrap,
        })
    }

    /// Owned preview state for `index`; empty points are filtered by the
    /// renderer, but the bounds helper treats them as no preview. The bool is
    /// true when the preview is an accumulating freehand stroke.
    fn preview_state(&self, index: usize) -> (Option<PreviewOwned>, Option<MovingOwned>, bool) {
        let Some(frame_id) = self
            .editor
            .document()
            .frames()
            .get(index)
            .map(|frame| frame.id().clone())
        else {
            return (None, None, false);
        };
        let mut preview = None;
        let mut from_stroke = false;
        if let Some(paint) = &self.paint {
            if paint.stroke.frame == frame_id {
                let points = match &self.selection {
                    Some(selection) => selection.filter_points(&paint.stroke.pixels),
                    None => paint.stroke.pixels.clone(),
                };
                // Preview must use the same opacity the command will bake.
                let mut color = paint.stroke.color;
                color.a = (u16::from(color.a) * u16::from(paint.brush.opacity) / 255) as u8;
                preview = Some(PreviewOwned {
                    layer: paint.stroke.layer.clone(),
                    points,
                    color,
                    erase_strength: paint.brush.erase.then_some(paint.brush.opacity),
                });
                from_stroke = true;
            }
        } else if let Some(shape) = &self.shape {
            if shape.frame == frame_id {
                let points = match &self.selection {
                    Some(selection) => selection.filter_points(&self.shape_points),
                    None => self.shape_points.clone(),
                };
                preview = Some(PreviewOwned {
                    layer: shape.layer.clone(),
                    points,
                    color: shape.color,
                    erase_strength: shape.brush.erase.then_some(shape.brush.opacity),
                });
            }
        }
        let moving = self
            .move_preview
            .as_ref()
            .filter(|m| m.frame == frame_id)
            .map(|m| MovingOwned {
                layer: m.layer.clone(),
                rect: PxRect {
                    x: m.rect.x,
                    y: m.rect.y,
                    w: m.rect.w,
                    h: m.rect.h,
                },
                selection: m.selection.clone(),
                dx: m.dx,
                dy: m.dy,
            });
        (preview, moving, from_stroke)
    }

    fn render_full(
        &mut self,
        index: usize,
        preview: &Option<PreviewOwned>,
        moving: &Option<MovingOwned>,
    ) -> Result<(), JsError> {
        let rgba = {
            let preview_ref = preview.as_ref().map(|p| Preview {
                layer_id: p.layer.as_str(),
                points: &p.points,
                color: p.color,
                erase_strength: p.erase_strength,
            });
            let moving_ref = moving.as_ref().map(|m| MovePreview {
                layer_id: m.layer.as_str(),
                rect: IRect::new(m.rect.x, m.rect.y, m.rect.w, m.rect.h),
                selection: Some(&m.selection),
                dx: m.dx,
                dy: m.dy,
            });
            pixel_render::render_frame_with_onion(
                self.editor.document(),
                index,
                false,
                1,
                preview_ref,
                moving_ref,
                self.onion_style(),
            )
            .map_err(err)?
        };
        self.rgba = rgba;
        self.rendered_frame = Some(index);
        self.rendered_revision = self.editor.document().revision();
        self.dirty = Dirty::Clean;
        self.preview_rect = preview_bounds(preview, moving)
            .and_then(|rect| clamp_px_rect(rect, self.editor.document().canvas()));
        self.preview_points_rendered = preview.as_ref().map_or(0, |p| p.points.len());
        Ok(())
    }

    fn blit(&mut self, rect: PxRect, region: &[u8]) {
        let width = self.editor.document().canvas().width as usize;
        let row = rect.w as usize * 4;
        for y in 0..rect.h as usize {
            let source = y * row;
            let target = ((rect.y as usize + y) * width + rect.x as usize) * 4;
            self.rgba[target..target + row].copy_from_slice(&region[source..source + row]);
        }
    }

    fn mark_dirty_rect(&mut self, rect: PxRect) {
        self.dirty = match self.dirty {
            Dirty::Rect(previous) => Dirty::Rect(union_px(previous, rect)),
            Dirty::Clean => Dirty::Rect(rect),
            Dirty::Full => Dirty::Full,
        };
    }

    /// Drop preview pixels from the cache (cancel) without a commit to redraw.
    fn drop_preview_cache(&mut self) {
        if let Some(rect) = self.preview_rect.take() {
            self.mark_dirty_rect(rect);
        }
    }

    fn layer_id(&self, index: u32) -> Result<String, JsError> {
        self.editor
            .document()
            .layers()
            .get(index as usize)
            .map(|layer| layer.id().clone())
            .ok_or_else(|| err(format!("layer index {index} out of range")))
    }

    fn frame_id(&self, index: u32) -> Result<String, JsError> {
        self.editor
            .document()
            .frames()
            .get(index as usize)
            .map(|frame| frame.id().clone())
            .ok_or_else(|| err(format!("frame index {index} out of range")))
    }

    fn paint_at(&mut self, x: i32, y: i32) {
        if !sane_point(x, y) {
            return;
        }
        let canvas = self.editor.document().canvas();
        let selection = self.selection.as_ref();
        let Some(paint) = self.paint.as_mut() else {
            return;
        };
        let points = symmetry_points(paint.symmetry, canvas.width, canvas.height, &[(x, y)]);
        for point in points {
            let Ok(expanded) = paint.brush.expand(&[point]) else {
                continue;
            };
            if paint.centers.last() != Some(&point) {
                paint.centers.push(point);
            }
            for (px, py) in expanded {
                if px < 0 || py < 0 || (px as u32) >= canvas.width || (py as u32) >= canvas.height {
                    continue;
                }
                if let Some(selection) = &selection {
                    if !selection.contains(px, py) {
                        continue;
                    }
                }
                if paint.seen.insert((px, py)) {
                    paint.stroke.pixels.push((px, py));
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    #![allow(
        clippy::unwrap_used,
        clippy::expect_used,
        clippy::panic,
        clippy::chunks_exact_to_as_chunks
    )]

    use super::*;
    use std::path::PathBuf;

    fn packed(color: Color) -> u32 {
        u32::from(color.r)
            | u32::from(color.g) << 8
            | u32::from(color.b) << 16
            | u32::from(color.a) << 24
    }

    fn alpha_at(session: &Session, x: u32, y: u32) -> u8 {
        (session.sample(0, x, y).unwrap() >> 24) as u8
    }

    fn aseprite_fixture(name: &str) -> Vec<u8> {
        std::fs::read(
            PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("../pixel-io/tests/fixtures/aseprite")
                .join(name),
        )
        .unwrap()
    }

    fn reference_only_fixture() -> Vec<u8> {
        let mut bytes = aseprite_fixture("rgba_single_layer.aseprite");
        let mut cursor = 128 + 16;
        while cursor + 6 <= bytes.len() {
            let size = u32::from_le_bytes(bytes[cursor..cursor + 4].try_into().unwrap()) as usize;
            let kind = u16::from_le_bytes(bytes[cursor + 4..cursor + 6].try_into().unwrap());
            if kind == 0x2004 {
                let flags = u16::from_le_bytes(bytes[cursor + 6..cursor + 8].try_into().unwrap());
                bytes[cursor + 6..cursor + 8].copy_from_slice(&(flags | 64).to_le_bytes());
                return bytes;
            }
            cursor += size;
        }
        panic!("fixture has no layer chunk");
    }

    #[test]
    fn aseprite_import_returns_session_and_deterministic_loss_report() {
        let clean = aseprite_fixture("rgba_single_layer.aseprite");
        let mut imported = Session::from_aseprite(&clean, "sprite").unwrap();
        assert_eq!(imported.document_name(), "sprite");
        assert_eq!(
            (imported.canvas_width(), imported.canvas_height()),
            (16, 16)
        );
        let report: serde_json::Value =
            serde_json::from_str(&imported.import_loss_report_json()).unwrap();
        assert_eq!(report["sourceFormat"], "aseprite");
        assert_eq!(report["items"], serde_json::json!([]));
        assert_eq!(
            Session::new(8, 8).unwrap().import_loss_report_json(),
            "null"
        );
        let hash = imported.content_hash();
        let mut reopened = Session::from_bytes(&imported.to_bytes().unwrap()).unwrap();
        assert_eq!(
            reopened.content_hash(),
            hash,
            "import must save as schema v10"
        );

        let lossy = aseprite_fixture("rgba_duration_clamp.aseprite");
        let mut first = Session::from_aseprite(&lossy, "lossy").unwrap();
        let mut second = Session::from_aseprite(&lossy, "lossy").unwrap();
        assert_eq!(first.content_hash(), second.content_hash());
        assert_eq!(
            first.import_loss_report_json(),
            second.import_loss_report_json()
        );
        let report: serde_json::Value =
            serde_json::from_str(&first.import_loss_report_json()).unwrap();
        assert_eq!(report["items"][0]["code"], "frame-duration-clamped");
        assert_eq!(report["items"][1]["code"], "frame-duration-defaulted");
    }

    #[test]
    fn aseprite_import_rejects_malformed_over_limit_and_no_usable_layers_without_side_effects() {
        let mut current = Session::new(8, 8).unwrap();
        let before = current.content_hash();
        for (name, bytes, code) in [
            (
                "malformed",
                aseprite_fixture("truncated_header.aseprite"),
                "truncated-header",
            ),
            (
                "over-limit",
                aseprite_fixture("too_many_layers.aseprite"),
                "too-many-layers",
            ),
            ("no-layers", reference_only_fixture(), "no-usable-layers"),
        ] {
            let error = match aseprite_session_and_report(&bytes, name) {
                Ok(_) => panic!("{name}: import unexpectedly succeeded"),
                Err(error) => error,
            };
            assert!(error.contains(code), "{name}: {error}");
            assert_eq!(
                current.content_hash(),
                before,
                "{name} mutated current session"
            );
            assert_eq!(current.undo_depth(), 0, "{name} added history");
        }
    }

    #[test]
    fn symmetry_stroke_mirrors_both_axes_as_one_undo() {
        let mut session = Session::new(16, 16).unwrap();
        session.set_symmetry("both").unwrap();
        let red = packed(Color::rgb(255, 0, 0));
        session
            .begin_stroke_brush(0, 0, 2, 3, 1, "square", 255, false, red)
            .unwrap();
        session.end_stroke().unwrap();
        for (x, y) in [(2, 3), (13, 3), (2, 12), (13, 12)] {
            assert_eq!(alpha_at(&session, x, y), 255, "missing mirror at {x},{y}");
        }
        assert_eq!(session.undo_depth(), 1, "symmetry stroke must be one undo");
        assert!(session.undo().unwrap());
        for (x, y) in [(2, 3), (13, 3), (2, 12), (13, 12)] {
            assert_eq!(alpha_at(&session, x, y), 0, "undo left {x},{y}");
        }
    }

    #[test]
    fn symmetry_shape_mirrors_its_outline_as_one_undo() {
        let mut session = Session::new(16, 16).unwrap();
        session.set_symmetry("both").unwrap();
        let red = packed(Color::rgb(255, 0, 0));
        session
            .begin_shape_brush(SHAPE_RECT, 0, 0, 2, 2, 1, "square", 255, false, red)
            .unwrap();
        session.shape_to(4, 4);
        session.end_shape().unwrap();
        for (x, y) in [(2, 2), (13, 13), (2, 13), (13, 2)] {
            assert_eq!(
                alpha_at(&session, x, y),
                255,
                "missing shape mirror at {x},{y}"
            );
        }
        assert_eq!(session.undo_depth(), 1, "shape must be one undo");
        assert!(session.undo().unwrap());
        for (x, y) in [(2, 2), (13, 13), (2, 13), (13, 2)] {
            assert_eq!(alpha_at(&session, x, y), 0, "undo left {x},{y}");
        }
    }

    #[test]
    fn symmetry_stroke_respects_the_selection_and_does_not_double_alpha() {
        let mut session = Session::new(15, 15).unwrap();
        session.set_symmetry("both").unwrap();
        // Only the top-left corner is selected; mirrored points must clip.
        session.set_selection(0, 0, 4, 4);
        let red = packed(Color::rgba(255, 0, 0, 255));
        session
            .begin_stroke_brush(0, 0, 1, 1, 1, "square", 128, false, red)
            .unwrap();
        session.end_stroke().unwrap();
        assert_eq!(alpha_at(&session, 1, 1), 128, "selected seed missing");
        assert_eq!(
            alpha_at(&session, 13, 13),
            0,
            "mirror escaped the selection"
        );

        // The canvas centre mirrors to itself. Four copies must collapse to
        // one paint, not compound a semi-transparent brush four times.
        session.set_selection(0, 0, 15, 15);
        let blue = packed(Color::rgba(0, 0, 255, 255));
        session
            .begin_stroke_brush(0, 0, 7, 7, 1, "square", 128, false, blue)
            .unwrap();
        session.end_stroke().unwrap();
        assert_eq!(alpha_at(&session, 7, 7), 128, "centre painted four times");
    }

    #[test]
    fn symmetry_fill_mirrors_quadrants_as_one_undo() {
        let mut session = Session::new(16, 16).unwrap();
        let red = packed(Color::rgb(255, 0, 0));
        let mut cross = Vec::new();
        for i in 0..16 {
            cross.push((7, i));
            cross.push((i, 7));
        }
        session
            .editor
            .dispatch(Edit::CelPaintPixels {
                layer: "L1".to_string(),
                frame: "F0".to_string(),
                points: cross,
                color: Color::rgb(0, 0, 0),
            })
            .unwrap();
        session.set_symmetry("both").unwrap();
        session
            .flood_fill_ex(0, 0, 1, 1, red, true, 0, false)
            .unwrap();
        for (x, y) in [(1, 1), (14, 1), (1, 14), (14, 14)] {
            let rgba = session.sample(0, x, y).unwrap();
            assert_eq!(rgba & 0xff, 255, "fill did not reach {x},{y}");
            assert_eq!((rgba >> 8) & 0xff, 0, "fill not red at {x},{y}");
        }
        assert_eq!(alpha_at(&session, 7, 0), 255, "cross was overwritten");
        assert_eq!(session.undo_depth(), 2, "fill must add one undo step");
        assert!(session.undo().unwrap());
        for (x, y) in [(1, 1), (14, 1), (1, 14), (14, 14)] {
            assert_eq!(alpha_at(&session, x, y), 0, "undo left {x},{y}");
        }
        assert_eq!(alpha_at(&session, 7, 0), 255, "undo removed the cross");
    }

    #[test]
    fn end_to_end_new_paint_undo_save_open_continue() {
        let mut session = Session::new(16, 16).unwrap();
        let red = packed(Color::rgb(255, 0, 0));
        let blue = packed(Color::rgb(0, 0, 255));

        session.begin_stroke(0, 0, 1, 1, 1, red).unwrap();
        session.end_stroke().unwrap();
        let painted = session.content_hash();

        assert!(session.undo().unwrap());
        assert_ne!(session.content_hash(), painted);
        assert!(session.redo().unwrap());
        assert_eq!(session.content_hash(), painted);

        // Export → import → continue painting → export → import.
        let mut reopened = Session::from_bytes(&session.to_bytes().unwrap()).unwrap();
        assert_eq!(reopened.content_hash(), painted);
        assert_eq!(reopened.sample(0, 1, 1).unwrap(), red);

        reopened.begin_stroke(0, 0, 2, 2, 1, blue).unwrap();
        reopened.end_stroke().unwrap();
        assert_ne!(reopened.content_hash(), painted);

        let again = Session::from_bytes(&reopened.to_bytes().unwrap()).unwrap();
        assert_eq!(again.sample(0, 1, 1).unwrap(), red);
        assert_eq!(again.sample(0, 2, 2).unwrap(), blue);
    }

    #[test]
    fn rename_invalidates_cached_content_hash_and_survives_reopen() {
        let mut session = Session::new(8, 8).unwrap();
        let before = session.content_hash();
        let revision = session.revision();

        session.set_document_name("renamed").unwrap();
        assert_eq!(session.revision(), revision + 1, "rename must bump");
        assert_ne!(
            session.content_hash(),
            before,
            "cached hash must follow the rename"
        );

        let renamed = session.content_hash();
        let mut reopened = Session::from_bytes(&session.to_bytes().unwrap()).unwrap();
        assert_eq!(reopened.document_name(), "renamed");
        assert_eq!(reopened.content_hash(), renamed);
    }

    #[test]
    fn selection_is_transient_and_not_persisted() {
        let mut session = Session::new(8, 8).unwrap();
        session.set_selection(1, 1, 2, 2);
        assert!(session.has_selection());
        let reopened = Session::from_bytes(&session.to_bytes().unwrap()).unwrap();
        assert!(!reopened.has_selection());
    }

    #[test]
    fn moving_without_a_selection_is_a_no_op() {
        let mut session = Session::new(8, 8).unwrap();
        assert!(!session.move_selection(0, 0, 1, 0).unwrap());
        assert_eq!(session.undo_depth(), 0);
    }

    #[test]
    fn filling_with_the_same_colour_does_not_add_history() {
        let mut session = Session::new(8, 8).unwrap();
        let blue = packed(Color::rgb(0, 0, 255));
        session.set_selection(2, 2, 4, 4);
        session.flood_fill(0, 0, 3, 3, blue).unwrap();
        let depth = session.undo_depth();
        session.flood_fill(0, 0, 3, 3, blue).unwrap();
        assert_eq!(session.undo_depth(), depth);
    }

    #[test]
    fn clear_rect_is_clipped_to_the_selection() {
        let mut session = Session::new(8, 8).unwrap();
        let red = packed(Color::rgb(255, 0, 0));
        let green = packed(Color::rgb(0, 255, 0));
        session.begin_stroke(0, 0, 0, 0, 1, red).unwrap();
        session.end_stroke().unwrap();
        session.begin_stroke(0, 0, 2, 2, 1, green).unwrap();
        session.end_stroke().unwrap();

        session.set_selection(2, 2, 2, 2);
        session.clear_rect(0, 0, 0, 0, 4, 4).unwrap();
        assert_eq!(session.sample(0, 0, 0).unwrap(), red, "outside selection");
        assert_eq!(session.sample(0, 2, 2).unwrap(), 0, "inside selection");
    }

    #[test]
    fn shape_preview_is_clipped_to_the_selection() {
        let mut session = Session::new(8, 8).unwrap();
        session.set_selection(2, 2, 2, 2);
        session
            .begin_shape(SHAPE_LINE, 0, 0, 0, 0, 1, packed(Color::rgb(0, 255, 0)))
            .unwrap();
        session.shape_to(7, 7);
        session.render(0).unwrap();

        let rgba = session.rgba();
        for y in 0..8 {
            for x in 0..8 {
                if !((2..4).contains(&x) && (2..4).contains(&y)) {
                    let alpha = rgba[((y * 8 + x) * 4 + 3) as usize];
                    assert_eq!(alpha, 0, "({x}, {y}) outside the selection");
                }
            }
        }
        session.cancel_shape();
    }

    #[test]
    fn selection_is_clamped_and_cleared() {
        let mut session = Session::new(8, 8).unwrap();
        assert!(!session.has_selection());

        session.set_selection(-2, -2, 4, 4);
        assert_eq!(session.selection(), vec![0, 0, 2, 2]);

        session.set_selection(100, 100, 4, 4);
        assert!(!session.has_selection());
        assert!(session.selection().is_empty());

        session.set_selection(1, 1, 2, 2);
        assert_eq!(session.selection(), vec![1, 1, 2, 2]);
        session.clear_selection();
        assert!(!session.has_selection());
    }

    #[test]
    fn pencil_stays_inside_the_selection() {
        let mut session = Session::new(8, 8).unwrap();
        session.set_selection(2, 2, 2, 2);
        session
            .begin_stroke(0, 0, 0, 0, 8, packed(Color::rgb(255, 0, 0)))
            .unwrap();
        session.stroke_to(7, 7);
        session.end_stroke().unwrap();

        for y in 0..8 {
            for x in 0..8 {
                let inside = (2..4).contains(&x) && (2..4).contains(&y);
                assert_eq!(
                    alpha_at(&session, x, y),
                    if inside { 255 } else { 0 },
                    "({x}, {y})"
                );
            }
        }
    }

    #[test]
    fn clipboard_copy_paste_cross_frame_and_undo() {
        let mut session = Session::new(8, 8).unwrap();
        let red = packed(Color::rgb(255, 0, 0));
        session.begin_stroke(0, 0, 1, 1, 1, red).unwrap();
        session.end_stroke().unwrap();
        let bytes = session.read_cel_rect(0, 0, 1, 1, 1, 1).unwrap();
        assert_eq!(bytes, vec![255, 0, 0, 255]);

        session.add_frame(Some(0), false).unwrap();
        session.paste_pixels(0, 1, 3, 4, 1, 1, &bytes).unwrap();
        assert_eq!(session.sample(1, 3, 4).unwrap(), red);
        assert!(session.undo().unwrap());
        assert_eq!(session.sample(1, 3, 4).unwrap(), 0);
    }

    #[test]
    fn clipboard_read_is_transparent_outside_the_cel() {
        let mut session = Session::new(8, 8).unwrap();
        let red = packed(Color::rgb(255, 0, 0));
        session.begin_stroke(0, 0, 1, 1, 1, red).unwrap();
        session.end_stroke().unwrap();

        let bytes = session.read_cel_rect(0, 0, 0, 0, 2, 2).unwrap();
        assert_eq!(&bytes[0..4], &[0, 0, 0, 0]);
        assert_eq!(&bytes[4..8], &[0, 0, 0, 0]);
        assert_eq!(&bytes[8..12], &[0, 0, 0, 0]);
        let at = (3 + 1) * 4;
        assert_eq!(&bytes[at..at + 4], &[255, 0, 0, 255]);
    }

    #[test]
    fn clipboard_paste_clips_to_the_canvas() {
        let mut session = Session::new(8, 8).unwrap();
        let blue = [0u8, 0, 255, 255];
        let pixels: Vec<u8> = blue.iter().copied().cycle().take(4 * 4 * 4).collect();
        session.paste_pixels(0, 0, 6, 6, 4, 4, &pixels).unwrap();

        assert_eq!(
            session.sample(0, 6, 6).unwrap(),
            packed(Color::rgba(0, 0, 255, 255))
        );
        assert_eq!(
            session.sample(0, 7, 7).unwrap(),
            packed(Color::rgba(0, 0, 255, 255))
        );
        assert_eq!(session.undo_depth(), 1);
        assert!(session.undo().unwrap());
        assert_eq!(session.sample(0, 6, 6).unwrap(), 0);
    }

    #[test]
    fn png_import_makes_a_single_layer_single_frame_document() {
        let mut rgba = vec![0u8; 4 * 3 * 4];
        let pixel = (4 + 1) * 4;
        rgba[pixel..pixel + 4].copy_from_slice(&[10, 20, 30, 40]);
        let png = pixel_io::encode_rgba8(4, 3, &rgba).unwrap();

        let session = Session::from_png(&png, "导入").unwrap();
        assert_eq!((session.canvas_width(), session.canvas_height()), (4, 3));
        assert_eq!(
            session.background_color(),
            0,
            "PNG import keeps transparency"
        );
        assert_eq!(session.layers_json().matches("\"id\"").count(), 1);
        assert_eq!(session.frames_json().matches("\"id\"").count(), 1);
        assert_eq!(
            session.sample(0, 1, 1).unwrap(),
            packed(Color::rgba(10, 20, 30, 40))
        );
    }

    #[test]
    fn png_export_preserves_alpha_and_scales_nearest() {
        let mut session = Session::new(4, 4).unwrap();
        let color = Color::rgba(10, 20, 30, 40);
        session.set_background_color(0).unwrap();
        session.begin_stroke(0, 0, 1, 1, 1, packed(color)).unwrap();
        session.end_stroke().unwrap();

        let png = session.export_png(0, 2).unwrap();
        let (w, h, rgba) = pixel_io::decode_rgba8(&png).unwrap();
        assert_eq!((w, h), (8, 8));
        for y in 2..4 {
            for x in 2..4 {
                let i = ((y * 8 + x) * 4) as usize;
                assert_eq!(&rgba[i..i + 4], &[10, 20, 30, 40]);
            }
        }
        assert_eq!(&rgba[0..4], &[0, 0, 0, 0]);
    }

    #[test]
    fn png_export_composites_the_document_background() {
        let mut session = Session::new(2, 1).unwrap();
        let depth = session.undo_depth();
        let png = session.export_png(0, 1).unwrap();
        let (_, _, rgba) = pixel_io::decode_rgba8(&png).unwrap();
        assert_eq!(
            &rgba[0..4],
            &[255, 255, 255, 255],
            "default white background"
        );

        assert!(session.set_background_color(0xff0000ff).unwrap());
        assert_eq!(
            session.undo_depth(),
            depth,
            "background must not enter undo"
        );
        let png = session.export_png(0, 1).unwrap();
        let (_, _, rgba) = pixel_io::decode_rgba8(&png).unwrap();
        assert_eq!(&rgba[0..4], &[255, 0, 0, 255], "red document background");

        assert!(session.set_background_color(0).unwrap());
        let png = session.export_png(0, 1).unwrap();
        let (_, _, rgba) = pixel_io::decode_rgba8(&png).unwrap();
        assert_eq!(
            &rgba[0..4],
            &[0, 0, 0, 0],
            "transparent background stays transparent"
        );
    }

    #[test]
    fn png_export_uses_only_the_requested_frame() {
        let mut session = Session::new(4, 4).unwrap();
        session.set_background_color(0).unwrap();
        session
            .begin_stroke(0, 0, 1, 1, 1, packed(Color::rgb(255, 0, 0)))
            .unwrap();
        session.end_stroke().unwrap();
        session.add_frame(Some(0), false).unwrap();
        session
            .begin_stroke(0, 1, 2, 2, 1, packed(Color::rgb(0, 0, 255)))
            .unwrap();
        session.end_stroke().unwrap();

        let mut sample = |frame: u32, x: u32, y: u32| {
            let png = session.export_png(frame, 1).unwrap();
            let (w, _h, rgba) = pixel_io::decode_rgba8(&png).unwrap();
            let i = ((y * w + x) * 4) as usize;
            rgba[i..i + 4].to_vec()
        };
        assert_eq!(sample(0, 1, 1), [255, 0, 0, 255]);
        assert_eq!(sample(0, 2, 2), [0, 0, 0, 0]);
        assert_eq!(sample(1, 2, 2), [0, 0, 255, 255]);
        assert_eq!(sample(1, 1, 1), [0, 0, 0, 0]);
    }

    #[test]
    fn png_import_rejects_garbage_and_truncated_data() {
        assert!(png_to_document(b"not a png", "bad").is_err());
        let mut png = pixel_io::encode_rgba8(4, 4, &[0u8; 64]).unwrap();
        png.truncate(png.len() / 2);
        assert!(png_to_document(&png, "cut").is_err());
    }

    #[test]
    fn png_import_rejects_images_larger_than_the_canvas() {
        // Free function: error paths cannot construct JsError on the host.
        let png = pixel_io::encode_rgba8(1025, 2, &vec![0u8; 1025 * 2 * 4]).unwrap();
        assert!(png_to_document(&png, "big").is_err());
    }

    #[test]
    fn single_frame_document_round_trips() {
        let mut session = Session::new(8, 8).unwrap();
        assert_eq!(session.frames_json(), r#"[{"durationMs":100,"id":"F0"}]"#);

        session
            .begin_stroke(0, 0, 2, 2, 1, packed(Color::rgb(9, 8, 7)))
            .unwrap();
        session.end_stroke().unwrap();
        let hash = session.content_hash();

        let mut reopened = Session::from_bytes(&session.to_bytes().unwrap()).unwrap();
        assert_eq!(reopened.frames_json(), session.frames_json());
        assert_eq!(reopened.content_hash(), hash);
    }

    fn rgba_at(session: &Session, x: u32, y: u32) -> [u8; 4] {
        let width = session.canvas_width();
        let rgba = session.rgba();
        let i = ((y * width + x) * 4) as usize;
        [rgba[i], rgba[i + 1], rgba[i + 2], rgba[i + 3]]
    }

    #[test]
    fn composite_fill_samples_visible_layers_and_writes_the_current_one() {
        let mut session = Session::new(4, 4).unwrap();
        let red = packed(Color::rgb(255, 0, 0));
        let blue = packed(Color::rgb(0, 0, 255));
        let green = packed(Color::rgb(0, 255, 0));
        session.flood_fill(0, 0, 0, 0, red).unwrap();
        session.add_layer("Top").unwrap();
        for y in 0..4 {
            session.begin_stroke(1, 0, 2, y, 1, blue).unwrap();
            session.end_stroke().unwrap();
        }
        // The top layer is transparent left of the blue line, but the composite
        // is red there; sampling the composite must stop at the blue line.
        session
            .flood_fill_ex(1, 0, 0, 0, green, true, 0, true)
            .unwrap();
        assert_eq!(session.sample_layer(1, 0, 0, 0).unwrap(), green);
        assert_eq!(session.sample_layer(1, 0, 1, 0).unwrap(), green);
        assert_eq!(session.sample_layer(1, 0, 3, 0).unwrap(), 0);
        assert_eq!(session.sample_layer(0, 0, 3, 0).unwrap(), red);

        session.undo().unwrap();
        assert_eq!(session.sample_layer(1, 0, 0, 0).unwrap(), 0);
    }

    #[test]
    fn composite_fill_respects_the_selection_mask() {
        let mut session = Session::new(4, 4).unwrap();
        let red = packed(Color::rgb(255, 0, 0));
        let green = packed(Color::rgb(0, 255, 0));
        session.flood_fill(0, 0, 0, 0, red).unwrap();
        session.add_layer("Top").unwrap();
        session.set_selection(0, 0, 2, 4);
        session
            .flood_fill_ex(1, 0, 0, 0, green, true, 0, true)
            .unwrap();
        assert_eq!(session.sample_layer(1, 0, 0, 0).unwrap(), green);
        assert_eq!(session.sample_layer(1, 0, 3, 0).unwrap(), 0);
        session.clear_selection();
    }

    #[test]
    fn fill_tolerance_and_global_mode_change_the_reached_pixels() {
        let base = packed(Color::rgb(100, 100, 100));
        let near = packed(Color::rgb(110, 110, 110));
        let blue = packed(Color::rgb(0, 0, 255));

        let mut adjacent = Session::new(8, 8).unwrap();
        for (x, color) in [(1, base), (2, near)] {
            adjacent.begin_stroke(0, 0, x, 1, 1, color).unwrap();
            adjacent.end_stroke().unwrap();
        }
        adjacent
            .flood_fill_ex(0, 0, 1, 1, blue, true, 0, false)
            .unwrap();
        assert_eq!(adjacent.sample(0, 1, 1).unwrap(), blue);
        assert_eq!(
            adjacent.sample(0, 2, 1).unwrap(),
            near,
            "tolerance 0 spread"
        );
        adjacent.undo().unwrap();
        adjacent
            .flood_fill_ex(0, 0, 1, 1, blue, true, 20, false)
            .unwrap();
        assert_eq!(
            adjacent.sample(0, 2, 1).unwrap(),
            blue,
            "tolerance not applied"
        );

        let mut apart = Session::new(8, 8).unwrap();
        for x in [1, 5] {
            apart.begin_stroke(0, 0, x, 1, 1, base).unwrap();
            apart.end_stroke().unwrap();
        }
        apart
            .flood_fill_ex(0, 0, 1, 1, blue, true, 0, false)
            .unwrap();
        assert_eq!(
            apart.sample(0, 5, 1).unwrap(),
            base,
            "contiguous crossed a gap"
        );
        apart.undo().unwrap();
        apart
            .flood_fill_ex(0, 0, 1, 1, blue, false, 0, false)
            .unwrap();
        assert_eq!(
            apart.sample(0, 5, 1).unwrap(),
            blue,
            "global fill missed a match"
        );
    }

    #[test]
    fn selection_fill_applies_tolerance_without_the_same_color_shortcut() {
        let mut session = Session::new(16, 16).unwrap();
        let base = packed(Color::rgb(100, 100, 100));
        let near = packed(Color::rgb(110, 110, 110));
        for (x, color) in [(4, base), (5, near)] {
            session.begin_stroke(0, 0, x, 4, 1, color).unwrap();
            session.end_stroke().unwrap();
        }
        session.set_selection(0, 0, 10, 10);
        session
            .flood_fill_ex(0, 0, 4, 4, base, true, 20, false)
            .unwrap();
        assert_eq!(
            session.sample(0, 5, 4).unwrap(),
            base,
            "selection fill missed a tolerant neighbor"
        );
        assert_eq!(session.sample(0, 0, 0).unwrap(), 0);
    }

    #[test]
    fn sample_layer_ignores_layers_above() {
        let mut session = Session::new(4, 4).unwrap();
        let red = packed(Color::rgb(255, 0, 0));
        let blue = packed(Color::rgb(0, 0, 255));
        session.begin_stroke(0, 0, 1, 1, 1, red).unwrap();
        session.end_stroke().unwrap();
        session.add_layer("Upper").unwrap();
        session.begin_stroke(1, 0, 2, 2, 1, blue).unwrap();
        session.end_stroke().unwrap();
        assert_eq!(session.sample_layer(0, 0, 1, 1).unwrap(), red);
        assert_eq!(session.sample_layer(1, 0, 1, 1).unwrap(), 0);
        assert_eq!(session.sample(0, 1, 1).unwrap(), red);

        session.add_group("G").unwrap();
        assert!(
            session.sample_layer_impl(2, 0, 1, 1).is_err(),
            "group sampled as a pixel layer"
        );
        assert!(
            session
                .dispatch_json(
                    r#"{"version":1,"id":"cel.set_offset","params":{"layer":"L1","frame":"F0","offset":{"x":2,"y":1}}}"#
                )
                .contains("\"ok\":true"),
            "offset setup failed"
        );
        assert_eq!(
            session.sample_layer(0, 0, 3, 2).unwrap(),
            red,
            "sample_layer ignored the cel offset"
        );
    }

    #[test]
    fn brush_shape_and_opacity_reach_the_committed_pixels() {
        let red = packed(Color::rgb(255, 0, 0));
        let mut circle = Session::new(8, 8).unwrap();
        circle
            .begin_stroke_brush(0, 0, 4, 4, 5, "circle", 128, false, red)
            .unwrap();
        circle.end_stroke().unwrap();
        assert_eq!(alpha_at(&circle, 4, 4), 128);
        assert_eq!(alpha_at(&circle, 6, 4), 128, "diamond tip missing");
        assert_eq!(alpha_at(&circle, 2, 2), 0, "circle kept a corner");

        let mut square = Session::new(8, 8).unwrap();
        square
            .begin_stroke_brush(0, 0, 4, 4, 5, "square", 255, false, red)
            .unwrap();
        square.end_stroke().unwrap();
        assert_eq!(alpha_at(&square, 2, 2), 255, "square lost a corner");
    }

    #[test]
    fn zero_opacity_shape_makes_no_edit() {
        let mut session = Session::new(8, 8).unwrap();
        let before = session.content_hash();
        session
            .begin_shape_brush(
                SHAPE_RECT,
                0,
                0,
                1,
                1,
                3,
                "square",
                0,
                false,
                packed(Color::rgb(9, 9, 9)),
            )
            .unwrap();
        session.shape_to(6, 6);
        session.end_shape().unwrap();
        assert_eq!(session.content_hash(), before);
        assert_eq!(session.undo_depth(), 0);
    }

    #[test]
    fn shape_brush_carries_opacity_and_shape() {
        let mut session = Session::new(8, 8).unwrap();
        session
            .begin_shape_brush(
                SHAPE_LINE,
                0,
                0,
                1,
                1,
                3,
                "square",
                64,
                false,
                packed(Color::rgb(255, 0, 0)),
            )
            .unwrap();
        session.shape_to(6, 1);
        session.end_shape().unwrap();
        assert_eq!(alpha_at(&session, 4, 1), 64, "shape opacity not applied");
        assert_eq!(alpha_at(&session, 4, 0), 64, "shape brush size not applied");
    }

    #[test]
    fn freehand_erase_reduces_alpha_by_strength() {
        let mut session = Session::new(8, 8).unwrap();
        let red = packed(Color::rgb(255, 0, 0));
        session
            .begin_stroke_brush(0, 0, 2, 2, 1, "square", 255, false, red)
            .unwrap();
        session.end_stroke().unwrap();
        session
            .begin_stroke_brush(
                0,
                0,
                2,
                2,
                1,
                "square",
                128,
                true,
                packed(Color::rgba(0, 0, 0, 0)),
            )
            .unwrap();
        session.end_stroke().unwrap();
        assert_eq!(alpha_at(&session, 2, 2), 127);
        assert!(session.undo().unwrap());
        assert_eq!(alpha_at(&session, 2, 2), 255);
    }

    #[test]
    fn shape_erase_uses_strength_and_expands_once() {
        let mut session = Session::new(8, 8).unwrap();
        let red = packed(Color::rgb(255, 0, 0));
        session
            .begin_stroke_brush(0, 0, 4, 4, 8, "square", 255, false, red)
            .unwrap();
        session.end_stroke().unwrap();
        session
            .begin_shape_brush(
                SHAPE_LINE,
                0,
                0,
                2,
                3,
                3,
                "square",
                128,
                true,
                packed(Color::rgba(0, 0, 0, 0)),
            )
            .unwrap();
        session.shape_to(6, 3);
        session.end_shape().unwrap();
        assert_eq!(alpha_at(&session, 4, 3), 127);
        assert_eq!(alpha_at(&session, 4, 4), 127, "size 3 footprint lost");
        assert_eq!(
            alpha_at(&session, 4, 5),
            255,
            "shape points were expanded twice"
        );
        assert!(session.undo().unwrap());
        assert_eq!(alpha_at(&session, 4, 3), 255);
    }

    #[test]
    fn freehand_erase_size_three_covers_its_footprint() {
        let mut session = Session::new(8, 8).unwrap();
        let red = packed(Color::rgb(255, 0, 0));
        session
            .begin_stroke_brush(0, 0, 4, 4, 8, "square", 255, false, red)
            .unwrap();
        session.end_stroke().unwrap();
        session
            .begin_stroke_brush(
                0,
                0,
                4,
                4,
                3,
                "square",
                128,
                true,
                packed(Color::rgba(0, 0, 0, 0)),
            )
            .unwrap();
        session.end_stroke().unwrap();
        assert_eq!(alpha_at(&session, 4, 4), 127);
        assert_eq!(alpha_at(&session, 4, 5), 127, "size 3 erase lost a row");
        assert_eq!(
            alpha_at(&session, 4, 6),
            255,
            "erase grew beyond its footprint"
        );
    }

    #[test]
    fn zero_opacity_brush_makes_no_edit() {
        let mut session = Session::new(4, 4).unwrap();
        let before = session.content_hash();
        session
            .begin_stroke_brush(
                0,
                0,
                1,
                1,
                3,
                "square",
                0,
                false,
                packed(Color::rgb(9, 9, 9)),
            )
            .unwrap();
        session.end_stroke().unwrap();
        assert_eq!(session.content_hash(), before);
        assert_eq!(session.undo_depth(), 0);
    }

    #[test]
    fn rendered_cache_tracks_stroke_preview_commit_and_cancel() {
        let mut session = Session::new(8, 8).unwrap();
        session.render(0).unwrap();
        assert_eq!(rgba_at(&session, 2, 2), [0, 0, 0, 0]);

        // Preview shows during the drag, and cancelling clears the ghost.
        session
            .begin_stroke(0, 0, 2, 2, 1, packed(Color::rgb(255, 0, 0)))
            .unwrap();
        session.render(0).unwrap();
        assert_eq!(rgba_at(&session, 2, 2), [255, 0, 0, 255]);
        session.cancel_stroke();
        session.render(0).unwrap();
        assert_eq!(rgba_at(&session, 2, 2), [0, 0, 0, 0]);

        // Commit shows the pixel; undo removes it again.
        session
            .begin_stroke(0, 0, 2, 2, 1, packed(Color::rgb(255, 0, 0)))
            .unwrap();
        session.end_stroke().unwrap();
        session.render(0).unwrap();
        assert_eq!(rgba_at(&session, 2, 2), [255, 0, 0, 255]);
        assert!(session.undo().unwrap());
        session.render(0).unwrap();
        assert_eq!(rgba_at(&session, 2, 2), [0, 0, 0, 0]);
    }

    #[test]
    fn rendered_cache_tracks_structural_changes_and_frames() {
        let mut session = Session::new(8, 8).unwrap();
        session
            .begin_stroke(0, 0, 3, 3, 1, packed(Color::rgb(0, 0, 255)))
            .unwrap();
        session.end_stroke().unwrap();
        session.render(0).unwrap();
        assert_eq!(rgba_at(&session, 3, 3), [0, 0, 255, 255]);

        // Hiding the layer is not a rect edit; the revision check forces a full
        // recomposite instead of keeping the stale pixel.
        session.set_layer_visible(0, false).unwrap();
        session.render(0).unwrap();
        assert_eq!(rgba_at(&session, 3, 3), [0, 0, 0, 0]);
        session.undo().unwrap();
        session.render(0).unwrap();
        assert_eq!(rgba_at(&session, 3, 3), [0, 0, 255, 255]);

        // A new empty frame renders empty; switching back restores the pixel.
        session.add_frame(Some(0), false).unwrap();
        session.render(1).unwrap();
        assert_eq!(rgba_at(&session, 3, 3), [0, 0, 0, 0]);
        session.render(0).unwrap();
        assert_eq!(rgba_at(&session, 3, 3), [0, 0, 255, 255]);
    }

    #[test]
    fn rendered_cache_clears_a_cancelled_move_preview() {
        let mut session = Session::new(8, 8).unwrap();
        session
            .begin_stroke(0, 0, 1, 1, 1, packed(Color::rgb(255, 0, 0)))
            .unwrap();
        session.end_stroke().unwrap();
        session.render(0).unwrap();
        assert_eq!(rgba_at(&session, 1, 1), [255, 0, 0, 255]);

        session.set_selection(1, 1, 1, 1);
        session.set_move_preview(0, 0, 1, 1, 1, 1, 3, 0).unwrap();
        session.render(0).unwrap();
        assert_eq!(rgba_at(&session, 1, 1), [0, 0, 0, 0]);
        assert_eq!(rgba_at(&session, 4, 1), [255, 0, 0, 255]);

        // Cancelling the drag must clear the preview ghost from the cache too.
        session.clear_move_preview();
        session.render(0).unwrap();
        assert_eq!(rgba_at(&session, 1, 1), [255, 0, 0, 255]);
        assert_eq!(rgba_at(&session, 4, 1), [0, 0, 0, 0]);
    }

    /// Decode a `render_region` payload: `(x, y, w, h, rgba rows)`.
    fn parse_region(bytes: &[u8]) -> (u32, u32, u32, u32, &[u8]) {
        assert!(bytes.len() >= 16, "region header missing");
        let read = |at: usize| {
            u32::from_le_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]])
        };
        let (x, y, w, h) = (read(0), read(4), read(8), read(12));
        assert_eq!(
            bytes.len(),
            16 + (w * h * 4) as usize,
            "region size mismatch"
        );
        (x, y, w, h, &bytes[16..])
    }

    /// Copy a region payload into a full-frame buffer the way the web shell does.
    fn blit_region(target: &mut [u8], width: u32, bytes: &[u8]) {
        let (x, y, w, h, rows) = parse_region(bytes);
        let row_bytes = w as usize * 4;
        for row in 0..h as usize {
            let src = row * row_bytes;
            let dst = ((y as usize + row) * width as usize + x as usize) * 4;
            target[dst..dst + row_bytes].copy_from_slice(&rows[src..src + row_bytes]);
        }
    }

    /// Render a compact copy of the document's cache into a fresh session so
    /// tests can compare against an unmistakable full composite.
    fn full_render_from_bytes(session: &Session) -> Vec<u8> {
        let bytes = session.to_bytes().unwrap();
        let mut fresh = Session::from_bytes(&bytes).unwrap();
        fresh.render(0).unwrap();
        fresh.rgba()
    }

    #[test]
    fn render_region_tracks_dirty_rect_preview_and_matches_full_composite() {
        let mut session = Session::new(32, 32).unwrap();
        let red = packed(Color::rgb(255, 0, 0));

        // First render is a full canvas region; nothing changed afterwards.
        let full = session.render_region(0).unwrap();
        let (x, y, w, h, _) = parse_region(&full);
        assert_eq!((x, y, w, h), (0, 0, 32, 32));
        assert_eq!(session.render_region(0).unwrap().len(), 0);

        // Live preview: only the touched rect comes back and carries the pixel.
        session.begin_stroke(0, 0, 5, 5, 1, red).unwrap();
        let preview = session.render_region(0).unwrap();
        let (px, py, pw, ph, _) = parse_region(&preview);
        assert!(pw <= 4 && ph <= 4, "preview region too large: {pw}x{ph}");
        assert!(px <= 5 && py <= 5 && px + pw > 5 && py + ph > 5);
        assert_eq!(rgba_at(&session, 5, 5), [255, 0, 0, 255]);

        // A growing stroke only recomposites the new points, not its whole
        // bounding box, while earlier preview pixels stay in the cache.
        let mut widest = pw;
        let mut mirror = vec![0u8; 32 * 32 * 4];
        blit_region(&mut mirror, 32, &full);
        blit_region(&mut mirror, 32, &preview);
        for x in 6..=20 {
            session.stroke_to(x, 5);
            let moved = session.render_region(0).unwrap();
            let (mx, _, mw, _, _) = parse_region(&moved);
            assert!(
                mx >= (x - 1) as u32,
                "region {mx} includes old stroke pixels"
            );
            assert!(mw <= 4, "stroke region grew to {mw}px wide");
            widest = widest.max(mw);
            blit_region(&mut mirror, 32, &moved);
        }
        assert_eq!(rgba_at(&session, 5, 5), [255, 0, 0, 255]);
        assert_eq!(rgba_at(&session, 20, 5), [255, 0, 0, 255]);
        assert_eq!(session.render_region(0).unwrap().len(), 0);
        assert!(widest <= 4);
        // Region payloads applied in order equal the cached full frame.
        assert_eq!(mirror, session.rgba());

        // Commit marks a dirty rect; cancelling a preview restores the pixels.
        session.cancel_stroke();
        let cancelled = session.render_region(0).unwrap();
        blit_region(&mut mirror, 32, &cancelled);
        assert_eq!(rgba_at(&session, 20, 5), [0, 0, 0, 0]);
        assert_eq!(mirror, session.rgba());

        session.begin_stroke(0, 0, 5, 5, 1, red).unwrap();
        session.end_stroke().unwrap();
        let committed = session.render_region(0).unwrap();
        blit_region(&mut mirror, 32, &committed);
        assert_eq!(mirror, full_render_from_bytes(&session));
        assert_eq!(session.render_region(0).unwrap().len(), 0);

        // Undo is a rect edit too; a hidden-layer toggle forces a full region.
        assert!(session.undo().unwrap());
        let undone = session.render_region(0).unwrap();
        blit_region(&mut mirror, 32, &undone);
        assert_eq!(mirror, full_render_from_bytes(&session));
        session.set_layer_visible(0, false).unwrap();
        let toggled = session.render_region(0).unwrap();
        let (tx, ty, tw, th, _) = parse_region(&toggled);
        assert_eq!((tx, ty, tw, th), (0, 0, 32, 32));
        assert_eq!(rgba_at(&session, 5, 5), [0, 0, 0, 0]);
    }

    #[test]
    fn frame_thumbnail_reuses_clean_cache_and_matches_full_render() {
        let mut session = Session::new(8, 8).unwrap();
        let red = packed(Color::rgb(255, 0, 0));
        session.begin_stroke(0, 0, 2, 2, 1, red).unwrap();
        session.end_stroke().unwrap();

        let expected = |session: &Session, size: u32| -> Vec<u8> {
            let doc = session.editor.document();
            let full = composite_background(
                &pixel_render::render_frame(doc, 0, false, 1).unwrap(),
                doc.background_color(),
            );
            // Re-sample with the same nearest mapping as frame_thumbnail.
            let canvas = doc.canvas();
            let scale = f64::min(
                size as f64 / canvas.width as f64,
                size as f64 / canvas.height as f64,
            );
            let draw_w = (canvas.width as f64 * scale).max(1.0);
            let draw_h = (canvas.height as f64 * scale).max(1.0);
            let off_x = ((size as f64 - draw_w) / 2.0).floor();
            let off_y = ((size as f64 - draw_h) / 2.0).floor();
            let mut out = vec![0u8; (size * size * 4) as usize];
            for dy in 0..size {
                let local_y = dy as f64 - off_y;
                if local_y < 0.0 || local_y >= draw_h {
                    continue;
                }
                let py = if draw_h <= 1.0 {
                    0
                } else {
                    (local_y * (canvas.height.saturating_sub(1)) as f64 / (draw_h - 1.0)).round()
                        as u32
                };
                for dx in 0..size {
                    let local_x = dx as f64 - off_x;
                    if local_x < 0.0 || local_x >= draw_w {
                        continue;
                    }
                    let px = if draw_w <= 1.0 {
                        0
                    } else {
                        (local_x * (canvas.width.saturating_sub(1)) as f64 / (draw_w - 1.0)).round()
                            as u32
                    };
                    let src = ((py * canvas.width + px) * 4) as usize;
                    let dst = ((dy * size + dx) * 4) as usize;
                    out[dst..dst + 4].copy_from_slice(&full[src..src + 4]);
                }
            }
            out
        };

        // Transparent background: fallback before any render, then cached.
        let fallback = session.frame_thumbnail(0, 8).unwrap();
        assert_eq!(fallback, expected(&session, 8));
        session.render(0).unwrap();
        let cached = session.frame_thumbnail(0, 8).unwrap();
        assert_eq!(cached, fallback);
        assert_eq!(cached, expected(&session, 8));

        // Opaque background goes through the per-pixel blend path.
        session
            .set_background_color(packed(Color::rgba(10, 20, 30, 255)))
            .unwrap();
        session.render(0).unwrap();
        assert_eq!(
            session.frame_thumbnail(0, 8).unwrap(),
            expected(&session, 8)
        );
        // A new edit without rendering falls back and still matches.
        session.begin_stroke(0, 0, 5, 5, 1, red).unwrap();
        session.end_stroke().unwrap();
        assert_eq!(
            session.frame_thumbnail(0, 8).unwrap(),
            expected(&session, 8)
        );

        // Onion ghosts must never leak into thumbnails; onion forces fallback.
        session.set_onion_enabled(true);
        session.render(0).unwrap();
        assert_eq!(
            session.frame_thumbnail(0, 8).unwrap(),
            expected(&session, 8)
        );
    }

    #[test]
    fn onion_current_layer_filter_and_frame_thumbnail() {
        let mut session = Session::new(2, 1).unwrap();
        let red = packed(Color::rgb(255, 0, 0));
        session.begin_stroke(0, 0, 0, 0, 1, red).unwrap();
        session.end_stroke().unwrap();
        session.add_frame(Some(0), false).unwrap();
        session.add_layer("Top").unwrap();
        session.set_onion_config(
            1,
            0,
            255,
            packed(Color::rgb(255, 0, 0)),
            packed(Color::rgb(0, 0, 255)),
            1,
            false,
        );
        session.set_onion_enabled(true);
        session.render(1).unwrap();
        assert_eq!(
            &session.rgba()[0..4],
            &[0, 0, 0, 0],
            "current-layer onion leaked layer 0"
        );
        session.set_onion_layer(-1);
        session.render(1).unwrap();
        assert_eq!(
            &session.rgba()[0..4],
            &[255, 0, 0, 255],
            "all-layer onion missing"
        );

        let thumb = session.frame_thumbnail(0, 36).unwrap();
        assert_eq!(thumb.len(), 36 * 36 * 4);
        assert!(thumb.chunks_exact(4).any(|px| px == [255, 0, 0, 255]));
    }

    #[test]
    fn onion_skin_is_display_only_and_tints_neighbours() {
        let mut session = Session::new(3, 1).unwrap();
        session
            .begin_stroke(0, 0, 0, 0, 1, packed(Color::rgb(200, 0, 0)))
            .unwrap();
        session.end_stroke().unwrap();
        session.add_frame(Some(0), false).unwrap();
        session
            .begin_stroke(0, 1, 1, 0, 1, packed(Color::rgb(0, 200, 0)))
            .unwrap();
        session.end_stroke().unwrap();
        session.add_frame(Some(1), false).unwrap();
        session
            .begin_stroke(0, 2, 2, 0, 1, packed(Color::rgb(0, 0, 200)))
            .unwrap();
        session.end_stroke().unwrap();

        session.render(1).unwrap();
        assert_eq!(rgba_at(&session, 0, 0), [0, 0, 0, 0]);
        assert_eq!(rgba_at(&session, 1, 0), [0, 200, 0, 255]);
        assert_eq!(rgba_at(&session, 2, 0), [0, 0, 0, 0]);
        let exported_before = session.export_png(1, 1).unwrap();
        let revision = session.revision();

        session.set_onion_enabled(true);
        assert_eq!(session.revision(), revision, "onion bumped the revision");
        session.render(1).unwrap();
        let previous = rgba_at(&session, 0, 0);
        assert_eq!(&previous[0..3], &[255, 80, 80], "previous ghost tint");
        assert!(previous[3] > 0);
        let next = rgba_at(&session, 2, 0);
        assert_eq!(&next[0..3], &[80, 160, 255], "next ghost tint");
        assert!(next[3] > 0);
        assert_eq!(rgba_at(&session, 1, 0), [0, 200, 0, 255]);

        assert_eq!(
            session.export_png(1, 1).unwrap(),
            exported_before,
            "onion must not affect PNG export"
        );

        session.set_onion_enabled(false);
        session.render(1).unwrap();
        assert_eq!(rgba_at(&session, 0, 0), [0, 0, 0, 0]);
        assert_eq!(rgba_at(&session, 2, 0), [0, 0, 0, 0]);
    }

    #[test]
    fn frame_add_inserts_after_the_reference_and_duplicates_it() {
        let mut session = Session::new(4, 4).unwrap();
        session
            .begin_stroke(0, 0, 1, 1, 1, packed(Color::rgb(9, 9, 9)))
            .unwrap();
        session.end_stroke().unwrap();

        // Duplicate frame 0: the copy lands directly after it with the pixels.
        session.add_frame(Some(0), true).unwrap();
        let ids = frame_ids(&session);
        assert_eq!(ids, ["F0", "F1"]);
        assert_eq!(
            session.sample(0, 1, 1).unwrap(),
            packed(Color::rgb(9, 9, 9)),
            "duplicated frame lost the pixels"
        );

        // Empty insert after F0 pushes the duplicate to the end.
        session.add_frame(Some(0), false).unwrap();
        assert_eq!(frame_ids(&session), ["F0", "F2", "F1"]);
        assert_eq!(
            session.sample(1, 1, 1).unwrap(),
            packed(Color::rgba(0, 0, 0, 0)),
            "new frame should be empty"
        );
    }

    #[test]
    fn frame_add_target_validates_without_js() {
        assert_eq!(frame_add_target(None, false, 1), Ok(None));
        assert_eq!(frame_add_target(Some(0), false, 1), Ok(Some(0)));
        assert!(frame_add_target(None, true, 1).is_err());
        assert!(frame_add_target(Some(1), false, 1).is_err());
    }

    #[test]
    fn fps_bulk_duration_is_a_single_undo_step() {
        let mut session = Session::new(4, 4).unwrap();
        session.add_frame(Some(0), false).unwrap();
        session.set_frame_duration(0, 250).unwrap();
        session.set_frame_duration(1, 300).unwrap();

        session.set_all_frame_durations(125).unwrap();
        assert_eq!(
            session.frames_json(),
            r#"[{"durationMs":125,"id":"F0"},{"durationMs":125,"id":"F1"}]"#
        );
        // One undo restores both previous values.
        assert!(session.undo().unwrap());
        assert_eq!(
            session.frames_json(),
            r#"[{"durationMs":250,"id":"F0"},{"durationMs":300,"id":"F1"}]"#
        );
    }

    #[test]
    fn frame_reorder_and_duration_undo_and_persist() {
        let mut session = Session::new(4, 4).unwrap();
        session.add_frame(Some(0), false).unwrap();
        session.add_frame(Some(1), false).unwrap();

        session.set_frame_duration(0, 250).unwrap();
        assert!(session.frames_json().contains(r#""durationMs":250"#));
        session.reorder_frame(2, 0).unwrap();
        assert_eq!(frame_ids(&session), ["F2", "F0", "F1"]);

        // Undo reorder, then undo duration.
        assert!(session.undo().unwrap());
        assert_eq!(frame_ids(&session), ["F0", "F1", "F2"]);
        assert!(session.undo().unwrap());
        assert_eq!(
            session.frames_json(),
            r#"[{"durationMs":100,"id":"F0"},{"durationMs":100,"id":"F1"},{"durationMs":100,"id":"F2"}]"#
        );
        assert!(session.redo().unwrap());
        assert!(session.frames_json().contains(r#""durationMs":250"#));

        // The edited order and duration survive save/open.
        session.reorder_frame(0, 2).unwrap();
        let expected = session.frames_json();
        let reopened = Session::from_bytes(&session.to_bytes().unwrap()).unwrap();
        assert_eq!(reopened.frames_json(), expected);
    }

    fn frame_ids(session: &Session) -> Vec<String> {
        let frames: serde_json::Value = serde_json::from_str(&session.frames_json()).unwrap();
        frames
            .as_array()
            .unwrap()
            .iter()
            .map(|frame| frame["id"].as_str().unwrap().to_string())
            .collect()
    }

    #[test]
    fn layer_thumbnail_scales_the_cel_and_keeps_transparency() {
        let mut session = Session::new(4, 4).unwrap();
        let red = packed(Color::rgb(255, 0, 0));
        session.begin_stroke(0, 0, 1, 1, 1, red).unwrap();
        session.end_stroke().unwrap();

        let thumb = session.layer_thumbnail(0, 0, 4).unwrap();
        assert_eq!(thumb.len(), 4 * 4 * 4);
        let at = |x: usize, y: usize| {
            let i = (y * 4 + x) * 4;
            [thumb[i], thumb[i + 1], thumb[i + 2], thumb[i + 3]]
        };
        assert_eq!(at(1, 1), [255, 0, 0, 255]);
        assert_eq!(at(0, 0), [0, 0, 0, 0]);

        // A group has no cel and renders as transparent.
        session.add_group("G").unwrap();
        session.set_layer_group(0, Some(1)).unwrap();
        let group_thumb = session.layer_thumbnail(1, 0, 4).unwrap();
        assert!(group_thumb.iter().all(|&value| value == 0));
    }

    #[test]
    fn layer_thumbnail_keeps_the_canvas_corner_pixel() {
        let mut session = Session::new(64, 64).unwrap();
        let red = packed(Color::rgb(255, 0, 0));
        session.begin_stroke(0, 0, 63, 63, 1, red).unwrap();
        session.end_stroke().unwrap();
        let thumb = session.layer_thumbnail(0, 0, 26).unwrap();
        let at = |x: usize, y: usize| {
            let i = (y * 26 + x) * 4;
            [thumb[i], thumb[i + 1], thumb[i + 2], thumb[i + 3]]
        };
        assert_eq!(at(25, 25), [255, 0, 0, 255]);
    }

    #[test]
    fn layer_operations_persist_through_save_and_open() {
        let mut session = Session::new(8, 8).unwrap();
        session.add_layer("Top").unwrap();
        session.set_layer_name(1, "Ink").unwrap();
        session.set_layer_opacity(1, 128).unwrap();
        session.set_layer_visible(1, false).unwrap();
        session.set_layer_locked(1, true).unwrap();
        // Reorder: the new layer goes below L1.
        session.move_layer(1, 0).unwrap();

        let expected = session.layers_json();
        let reopened = Session::from_bytes(&session.to_bytes().unwrap()).unwrap();
        assert_eq!(reopened.layers_json(), expected);

        // And the reverse reorder persists too.
        session.move_layer(0, 1).unwrap();
        let expected = session.layers_json();
        let reopened = Session::from_bytes(&session.to_bytes().unwrap()).unwrap();
        assert_eq!(reopened.layers_json(), expected);
    }

    #[test]
    fn layer_groups_aggregate_visibility_and_round_trip() {
        let mut session = Session::new(8, 8).unwrap();
        session.add_group("Group").unwrap(); // index 1
        session.add_layer("Ink").unwrap(); // index 2
        session.set_layer_group(2, Some(1)).unwrap();
        // Group normalization puts the group row on top: [L1, Ink, G].
        session
            .begin_stroke(1, 0, 1, 1, 1, packed(Color::rgb(255, 0, 0)))
            .unwrap();
        session.end_stroke().unwrap();
        let red = packed(Color::rgb(255, 0, 0));
        assert_eq!(session.sample(0, 1, 1).unwrap(), red);

        let layers: serde_json::Value = serde_json::from_str(&session.layers_json()).unwrap();
        assert_eq!(layers[1]["isGroup"], false);
        assert_eq!(layers[1]["group"], "G1");
        assert_eq!(layers[2]["isGroup"], true);
        assert_eq!(layers[2]["group"], serde_json::Value::Null);

        // The group's visibility hides its children.
        session.set_layer_visible(2, false).unwrap();
        assert_eq!(session.sample(0, 1, 1).unwrap(), 0);
        session.set_layer_visible(2, true).unwrap();

        // Re-parenting to the root restores the standalone layer.
        session.set_layer_group(1, None).unwrap();
        assert_eq!(session.sample(0, 1, 1).unwrap(), red);
        session.set_layer_group(1, Some(2)).unwrap();

        let expected = session.layers_json();
        let reopened = Session::from_bytes(&session.to_bytes().unwrap()).unwrap();
        assert_eq!(reopened.layers_json(), expected);

        // Deleting the group removes its child; undo restores both.
        let before = session.content_hash();
        session.remove_layer(2).unwrap();
        assert_eq!(session.layers_json().matches("\"id\"").count(), 1);
        assert!(session.undo().unwrap());
        assert_eq!(session.content_hash(), before);
    }

    #[test]
    fn ungroup_layer_dissolves_the_group_and_round_trips() {
        let mut session = Session::new(8, 8).unwrap();
        session.add_group("Group").unwrap(); // index 1
        session.add_layer("Ink").unwrap(); // index 2
        session.set_layer_group(2, Some(1)).unwrap();
        let before = session.content_hash();

        session.ungroup_layer(2).unwrap();
        let layers: serde_json::Value = serde_json::from_str(&session.layers_json()).unwrap();
        assert_eq!(layers.as_array().unwrap().len(), 2);
        assert!(layers
            .as_array()
            .unwrap()
            .iter()
            .all(|layer| !layer["isGroup"].as_bool().unwrap()));
        assert!(layers
            .as_array()
            .unwrap()
            .iter()
            .all(|layer| layer["group"].is_null()));

        let expected = session.layers_json();
        let reopened = Session::from_bytes(&session.to_bytes().unwrap()).unwrap();
        assert_eq!(reopened.layers_json(), expected);

        assert!(session.undo().unwrap());
        assert_eq!(session.content_hash(), before);
        let restored: serde_json::Value = serde_json::from_str(&session.layers_json()).unwrap();
        assert_eq!(restored.as_array().unwrap().len(), 3);
        assert_eq!(restored[2]["isGroup"], true);
    }

    #[test]
    fn merge_down_bakes_pixels_and_undoes_in_one_step() {
        let mut session = Session::new(4, 4).unwrap();
        let red = packed(Color::rgb(255, 0, 0));
        let blue = packed(Color::rgb(0, 0, 255));
        session.begin_stroke(0, 0, 1, 1, 1, red).unwrap();
        session.end_stroke().unwrap();
        session.set_layer_opacity(0, 128).unwrap();
        session.add_layer("Upper").unwrap();
        session.begin_stroke(1, 0, 2, 2, 1, blue).unwrap();
        session.end_stroke().unwrap();
        let depth = session.undo_depth();

        session.merge_down(1).unwrap();
        let layers: serde_json::Value = serde_json::from_str(&session.layers_json()).unwrap();
        assert_eq!(layers.as_array().unwrap().len(), 1);
        assert_eq!(layers[0]["opacity"], 255);
        let lower = session.sample(0, 1, 1).unwrap();
        assert_eq!(lower & 0xff, 0xff, "lower red channel lost");
        assert_eq!((lower >> 24) & 0xff, 128, "lower opacity was not baked");
        assert_eq!(session.sample(0, 2, 2).unwrap(), blue);
        assert_eq!(
            session.undo_depth(),
            depth + 1,
            "merge was not one undo step"
        );

        assert!(session.undo().unwrap());
        let restored: serde_json::Value = serde_json::from_str(&session.layers_json()).unwrap();
        assert_eq!(restored.as_array().unwrap().len(), 2);
        assert_eq!(restored[0]["opacity"], 128);
        assert_eq!(session.sample(0, 2, 2).unwrap(), blue);
    }

    #[test]
    fn merge_down_composes_each_frame_and_checks_its_boundaries() {
        let mut session = Session::new(4, 4).unwrap();
        let red = packed(Color::rgb(255, 0, 0));
        let green = packed(Color::rgb(0, 255, 0));
        let blue = packed(Color::rgb(0, 0, 255));
        let yellow = packed(Color::rgb(255, 255, 0));
        session.add_frame(None, false).unwrap();
        session.add_frame(None, false).unwrap();
        session.add_frame(None, false).unwrap();
        session.begin_stroke(0, 0, 1, 1, 1, red).unwrap();
        session.end_stroke().unwrap();
        session.begin_stroke(0, 1, 1, 1, 1, green).unwrap();
        session.end_stroke().unwrap();
        session.add_layer("Upper").unwrap();
        session.begin_stroke(1, 0, 1, 1, 1, blue).unwrap();
        session.end_stroke().unwrap();
        session.begin_stroke(1, 2, 1, 1, 1, yellow).unwrap();
        session.end_stroke().unwrap();

        session.merge_down(1).unwrap();
        assert_eq!(session.sample(0, 1, 1).unwrap(), blue);
        assert_eq!(
            session.sample(1, 1, 1).unwrap(),
            green,
            "frame 1 lost the lower layer"
        );
        assert_eq!(
            session.sample(2, 1, 1).unwrap(),
            yellow,
            "frame 2 lost the upper-only content"
        );
        assert_eq!(session.layers_json().matches("\"id\"").count(), 1);

        assert!(session.undo().unwrap());
        assert_eq!(session.sample(1, 1, 1).unwrap(), green);
        assert_eq!(session.layers_json().matches("\"id\"").count(), 2);
        // The lower cel created only for the upper-only frame must be gone.
        session.set_layer_visible(1, false).unwrap();
        assert_eq!(
            session.sample(2, 1, 1).unwrap(),
            0,
            "undo left the lower cel created for frame 2"
        );
    }

    #[test]
    fn merge_down_rejects_groups_hidden_locked_and_linked_layers() {
        let mut session = Session::new(4, 4).unwrap();
        assert!(session.merge_down_impl(0).is_err(), "bottom layer merged");
        session.add_layer("Upper").unwrap();
        session.set_layer_visible(0, false).unwrap();
        assert!(session.merge_down_impl(1).is_err(), "hidden lower merged");
        session.set_layer_visible(0, true).unwrap();
        session.set_layer_locked(1, true).unwrap();
        assert!(session.merge_down_impl(1).is_err(), "locked upper merged");
        session.set_layer_locked(1, false).unwrap();
        session.add_group("G").unwrap();
        assert!(session.merge_down_impl(2).is_err(), "group merged");
        session.set_layer_group(1, Some(2)).unwrap();
        assert!(
            session.merge_down_impl(1).is_err(),
            "cross-parent layers merged"
        );

        let mut linked = Session::new(4, 4).unwrap();
        linked.add_frame(None, false).unwrap();
        linked.link_cel(0, 1, 0).unwrap();
        linked.add_layer("Upper").unwrap();
        assert!(linked.merge_down_impl(1).is_err(), "linked lower merged");

        let mut linked_upper = Session::new(4, 4).unwrap();
        linked_upper.add_frame(None, false).unwrap();
        linked_upper.add_layer("Upper").unwrap();
        for frame in [0, 1] {
            linked_upper
                .begin_stroke(1, frame, 1, 1, 1, packed(Color::rgb(1, 2, 3)))
                .unwrap();
            linked_upper.end_stroke().unwrap();
        }
        linked_upper.link_cel(1, 1, 0).unwrap();
        assert!(
            linked_upper.merge_down_impl(1).is_err(),
            "linked upper merged"
        );
    }

    #[test]
    fn flatten_merges_visible_groups_drops_hidden_layers_and_undoes() {
        let mut session = Session::new(4, 4).unwrap();
        let red = packed(Color::rgb(255, 0, 0));
        let blue = packed(Color::rgb(0, 0, 255));
        let green = packed(Color::rgb(0, 255, 0));
        session.begin_stroke(0, 0, 1, 1, 1, red).unwrap();
        session.end_stroke().unwrap();
        session.add_group("G").unwrap();
        session.set_layer_group(0, Some(1)).unwrap();
        session.set_layer_opacity(1, 128).unwrap();
        session.add_layer("Upper").unwrap();
        session.begin_stroke(2, 0, 2, 2, 1, blue).unwrap();
        session.end_stroke().unwrap();
        session.set_layer_locked(2, true).unwrap();
        session.add_layer("Hidden").unwrap();
        session.begin_stroke(3, 0, 3, 3, 1, green).unwrap();
        session.end_stroke().unwrap();
        session.set_layer_visible(3, false).unwrap();
        let depth = session.undo_depth();

        session.flatten().unwrap();
        let layers: serde_json::Value = serde_json::from_str(&session.layers_json()).unwrap();
        assert_eq!(layers.as_array().unwrap().len(), 1);
        assert_eq!(layers[0]["name"], "拼合图层");
        assert_eq!(layers[0]["opacity"], 255);
        let grouped = session.sample(0, 1, 1).unwrap();
        assert_eq!((grouped >> 24) & 0xff, 128, "group opacity was not baked");
        assert_eq!(grouped & 0xff, 255, "grouped red was lost");
        assert_eq!(session.sample(0, 2, 2).unwrap(), blue);
        assert_eq!(
            session.sample(0, 3, 3).unwrap(),
            0,
            "hidden layer was baked"
        );
        assert_eq!(
            session.undo_depth(),
            depth + 1,
            "flatten was not one undo step"
        );

        assert!(session.undo().unwrap());
        let restored: serde_json::Value = serde_json::from_str(&session.layers_json()).unwrap();
        assert_eq!(restored.as_array().unwrap().len(), 4);
        assert_eq!(restored[3]["visible"], false);
        assert_eq!(restored[2]["name"], "Upper");
        assert_eq!(restored[2]["locked"], true, "locked layer was not restored");
        assert_eq!(restored[1]["isGroup"], true);
        assert_eq!(restored[1]["opacity"], 128);
        assert_eq!(session.sample(0, 2, 2).unwrap(), blue);
    }

    #[test]
    fn flatten_composes_each_frame_and_respects_the_layer_cap() {
        let mut session = Session::new(4, 4).unwrap();
        let red = packed(Color::rgb(255, 0, 0));
        let green = packed(Color::rgb(0, 255, 0));
        let blue = packed(Color::rgb(0, 0, 255));
        session.add_frame(None, false).unwrap();
        session.add_frame(None, false).unwrap();
        session.begin_stroke(0, 0, 1, 1, 1, red).unwrap();
        session.end_stroke().unwrap();
        session.begin_stroke(0, 1, 1, 1, 1, green).unwrap();
        session.end_stroke().unwrap();
        session.add_layer("Upper").unwrap();
        session.begin_stroke(1, 0, 1, 1, 1, blue).unwrap();
        session.end_stroke().unwrap();
        session.flatten().unwrap();
        assert_eq!(session.sample(0, 1, 1).unwrap(), blue);
        assert_eq!(session.sample(1, 1, 1).unwrap(), green);
        assert_eq!(
            session.sample(2, 1, 1).unwrap(),
            0,
            "transparent frame gained pixels"
        );
        assert!(session.undo().unwrap());
        assert_eq!(session.layers_json().matches("\"id\"").count(), 2);
        assert!(session.redo().unwrap());
        assert_eq!(session.layers_json().matches("\"id\"").count(), 1);
        assert_eq!(session.sample(1, 1, 1).unwrap(), green);
        assert_eq!(
            session.sample(2, 1, 1).unwrap(),
            0,
            "redo painted the empty frame"
        );

        let mut full = Session::new(2, 2).unwrap();
        full.begin_stroke(0, 0, 1, 1, 1, red).unwrap();
        full.end_stroke().unwrap();
        full.add_group("G").unwrap();
        full.set_layer_group(0, Some(1)).unwrap();
        for _ in 2..pixel_core::MAX_LAYERS {
            full.add_layer("Ink").unwrap();
        }
        assert_eq!(full.layers_json().matches("\"id\"").count(), 64);
        full.flatten().unwrap();
        assert_eq!(full.layers_json().matches("\"id\"").count(), 1);
        assert_eq!(
            full.sample(0, 1, 1).unwrap(),
            red,
            "pre-removed leaf pixels were not composed"
        );
        assert!(full.undo().unwrap());
        assert_eq!(full.layers_json().matches("\"id\"").count(), 64);
        assert_eq!(full.sample(0, 1, 1).unwrap(), red);
    }

    #[test]
    fn flatten_rejects_single_layer_and_all_hidden_documents() {
        let mut single = Session::new(2, 2).unwrap();
        assert!(single.flatten_impl().is_err(), "single layer flattened");

        let mut hidden = Session::new(2, 2).unwrap();
        hidden.add_layer("Upper").unwrap();
        hidden.set_layer_visible(0, false).unwrap();
        hidden.set_layer_visible(1, false).unwrap();
        assert!(
            hidden.flatten_impl().is_err(),
            "all-hidden document flattened"
        );

        let mut grouped = Session::new(2, 2).unwrap();
        grouped.add_group("G").unwrap();
        grouped.set_layer_group(0, Some(1)).unwrap();
        grouped.set_layer_visible(1, false).unwrap();
        assert!(
            grouped.flatten_impl().is_err(),
            "hidden group with a visible child was flattened"
        );
    }

    #[test]
    fn flatten_composes_linked_cels_and_restores_the_link_on_undo() {
        let mut session = Session::new(4, 4).unwrap();
        let red = packed(Color::rgb(255, 0, 0));
        session.add_frame(None, false).unwrap();
        session.begin_stroke(0, 0, 1, 1, 1, red).unwrap();
        session.end_stroke().unwrap();
        session.link_cel(0, 1, 0).unwrap();
        session.add_layer("Upper").unwrap();

        session.flatten().unwrap();
        assert_eq!(session.sample(0, 1, 1).unwrap(), red);
        assert_eq!(session.sample(1, 1, 1).unwrap(), red);
        assert_eq!(session.layers_json().matches("\"id\"").count(), 1);

        assert!(session.undo().unwrap());
        let links: serde_json::Value =
            serde_json::from_str(&session.cel_links_json(0).unwrap()).unwrap();
        assert!(
            links[0]["linkGroup"].as_str().is_some(),
            "undo lost the link group"
        );
        assert_eq!(session.sample(1, 1, 1).unwrap(), red);
    }

    #[test]
    fn linked_cels_share_pixels_and_survive_round_trip() {
        let mut session = Session::new(8, 8).unwrap();
        session.add_frame(None, false).unwrap();
        let red = packed(Color::rgb(255, 0, 0));
        let blue = packed(Color::rgb(0, 0, 255));
        session.begin_stroke(0, 0, 2, 2, 1, red).unwrap();
        session.end_stroke().unwrap();

        session.link_cel(0, 1, 0).unwrap();
        assert_eq!(session.sample(1, 2, 2).unwrap(), red, "link not shared");
        let links: serde_json::Value =
            serde_json::from_str(&session.cel_links_json(0).unwrap()).unwrap();
        assert!(links[0]["linkGroup"].as_str().is_some());
        assert_eq!(
            links[0]["linkGroup"].as_str(),
            links[1]["linkGroup"].as_str()
        );

        let expected_links = session.cel_links_json(0).unwrap();
        let reopened = Session::from_bytes(&session.to_bytes().unwrap()).unwrap();
        assert_eq!(reopened.cel_links_json(0).unwrap(), expected_links);
        assert_eq!(reopened.sample(1, 2, 2).unwrap(), red);

        // Unlink, then paint only the second frame.
        session.unlink_cel(0, 1).unwrap();
        session.begin_stroke(0, 1, 4, 4, 1, blue).unwrap();
        session.end_stroke().unwrap();
        assert_eq!(session.sample(1, 4, 4).unwrap(), blue);
        assert_eq!(session.sample(0, 4, 4).unwrap(), 0, "unlinked paint leaked");

        // Undo the paint and the unlink: sharing is back.
        session.undo().unwrap();
        session.undo().unwrap();
        let red2 = packed(Color::rgb(0, 255, 0));
        session.begin_stroke(0, 1, 5, 5, 1, red2).unwrap();
        session.end_stroke().unwrap();
        assert_eq!(session.sample(0, 5, 5).unwrap(), red2);

        // Linking an empty frame creates its cel; undo removes it again.
        let mut session = Session::new(8, 8).unwrap();
        session.add_frame(None, false).unwrap();
        session.add_frame(None, false).unwrap();
        session.begin_stroke(0, 0, 1, 1, 1, red).unwrap();
        session.end_stroke().unwrap();
        session.link_cel(0, 1, 0).unwrap();
        assert_eq!(session.sample(1, 1, 1).unwrap(), red);
        session.undo().unwrap();
        let links: serde_json::Value =
            serde_json::from_str(&session.cel_links_json(0).unwrap()).unwrap();
        assert_eq!(links[1]["linkGroup"], serde_json::Value::Null);
    }

    #[test]
    fn flood_fill_with_a_selection_uses_the_linked_image() {
        let mut session = Session::new(8, 8).unwrap();
        session.add_frame(None, false).unwrap();
        let red = packed(Color::rgb(255, 0, 0));
        let blue = packed(Color::rgb(0, 0, 255));
        session.begin_stroke(0, 0, 2, 2, 1, red).unwrap();
        session.end_stroke().unwrap();
        session.link_cel(0, 1, 0).unwrap();

        // The selection path calls the shared flood-fill target resolver; it
        // must see the linked image, not the 1×1 placeholder.
        session.set_selection(0, 0, 4, 4);
        session.flood_fill(0, 1, 2, 2, blue).unwrap();
        assert_eq!(session.sample(1, 2, 2).unwrap(), blue);
        assert_eq!(session.sample(0, 2, 2).unwrap(), blue, "fill did not share");

        session.undo().unwrap();
        assert_eq!(session.sample(0, 2, 2).unwrap(), red);
        assert_eq!(session.sample(1, 2, 2).unwrap(), red);
    }

    #[test]
    fn palette_replacement_and_custom_colors_survive_round_trip() {
        let mut session = Session::new(8, 8).unwrap();
        let custom = Color::rgba(9, 8, 7, 6);
        session.set_palette_color(0, packed(custom)).unwrap();
        // Painting is not limited to palette swatches.
        session.begin_stroke(0, 0, 3, 3, 1, packed(custom)).unwrap();
        session.end_stroke().unwrap();
        assert_eq!(session.sample(0, 3, 3).unwrap(), packed(custom));

        let expected_palette = session.palette_json();
        let reopened = Session::from_bytes(&session.to_bytes().unwrap()).unwrap();
        assert_eq!(reopened.palette_json(), expected_palette);
        assert_eq!(reopened.sample(0, 3, 3).unwrap(), packed(custom));
    }

    #[test]
    fn eraser_writes_transparency_and_reveals_the_lower_layer() {
        let mut session = Session::new(8, 8).unwrap();
        let red = packed(Color::rgb(255, 0, 0));
        let green = packed(Color::rgb(0, 255, 0));
        session.begin_stroke(0, 0, 2, 2, 1, red).unwrap();
        session.end_stroke().unwrap();
        session.add_layer("Top").unwrap();
        session.begin_stroke(1, 0, 2, 2, 1, green).unwrap();
        session.end_stroke().unwrap();
        assert_eq!(session.sample(0, 2, 2).unwrap(), green);

        // Eraser = transparent paint; no blend mode involved.
        session.begin_stroke(1, 0, 2, 2, 1, 0).unwrap();
        session.end_stroke().unwrap();
        assert_eq!(session.sample(0, 2, 2).unwrap(), red);
    }

    #[test]
    fn hundred_steps_undo_and_redo() {
        let mut session = Session::new(16, 16).unwrap();
        let red = packed(Color::rgb(255, 0, 0));
        for i in 0..100u32 {
            session
                .begin_stroke(0, 0, (i % 16) as i32, (i / 16) as i32, 1, red)
                .unwrap();
            session.end_stroke().unwrap();
        }
        let hash = session.content_hash();

        for _ in 0..100 {
            assert!(session.undo().unwrap());
        }
        assert!(!session.can_undo());
        assert_eq!(session.sample(0, 0, 0).unwrap(), 0);

        for _ in 0..100 {
            assert!(session.redo().unwrap());
        }
        assert!(!session.can_redo());
        assert_eq!(session.content_hash(), hash);
    }

    #[test]
    fn edits_go_through_the_command_bus() {
        let mut session = Session::new(8, 8).unwrap();
        assert_eq!(session.undo_depth(), 0);

        let red = packed(Color::rgb(255, 0, 0));
        session.begin_stroke(0, 0, 1, 1, 1, red).unwrap();
        session.end_stroke().unwrap();
        assert_eq!(session.undo_depth(), 1, "one stroke = one transaction");

        session.add_layer("L2").unwrap();
        assert_eq!(session.undo_depth(), 2);
        session.set_palette_color(0, red).unwrap();
        assert_eq!(session.undo_depth(), 3);
        session.set_layer_visible(1, false).unwrap();
        assert_eq!(session.undo_depth(), 4);
        session.set_selection(0, 0, 2, 2);
        session.move_selection(0, 0, 1, 0).unwrap();
        assert_eq!(session.undo_depth(), 5);
    }

    #[test]
    fn selection_move_moves_only_selected_pixels_and_undoes() {
        let mut session = Session::new(8, 8).unwrap();
        let red = packed(Color::rgb(255, 0, 0));
        let blue = packed(Color::rgb(0, 0, 255));
        session.begin_stroke(0, 0, 0, 0, 1, red).unwrap();
        session.end_stroke().unwrap();
        session.begin_stroke(0, 0, 7, 7, 1, blue).unwrap();
        session.end_stroke().unwrap();

        session.set_selection(0, 0, 2, 2);
        session.move_selection(0, 0, 1, 1).unwrap();

        // Moved by one pixel; the far pixel is untouched.
        assert_eq!(session.sample(0, 0, 0).unwrap(), 0);
        assert_eq!(session.sample(0, 1, 1).unwrap(), red);
        assert_eq!(session.sample(0, 7, 7).unwrap(), blue);

        // One undo restores the move.
        assert!(session.undo().unwrap());
        assert_eq!(session.sample(0, 0, 0).unwrap(), red);
        assert_eq!(session.sample(0, 1, 1).unwrap(), 0);
    }

    #[test]
    fn flood_fill_stays_inside_the_selection() {
        let mut session = Session::new(8, 8).unwrap();
        session.set_selection(2, 2, 2, 2);
        session
            .flood_fill(0, 0, 3, 3, packed(Color::rgb(0, 0, 255)))
            .unwrap();

        for y in 0..8 {
            for x in 0..8 {
                let inside = (2..4).contains(&x) && (2..4).contains(&y);
                assert_eq!(
                    alpha_at(&session, x, y),
                    if inside { 255 } else { 0 },
                    "({x}, {y})"
                );
            }
        }
    }

    #[test]
    fn line_shape_stays_inside_the_selection() {
        let mut session = Session::new(8, 8).unwrap();
        session.set_selection(2, 2, 2, 2);
        session
            .begin_shape(SHAPE_LINE, 0, 0, 0, 0, 1, packed(Color::rgb(0, 255, 0)))
            .unwrap();
        session.shape_to(7, 7);
        session.end_shape().unwrap();

        // Nothing lands outside the selection.
        for y in 0..8 {
            for x in 0..8 {
                if !((2..4).contains(&x) && (2..4).contains(&y)) {
                    assert_eq!(alpha_at(&session, x, y), 0, "({x}, {y})");
                }
            }
        }
        // The diagonal inside the selection is painted.
        assert_eq!(alpha_at(&session, 2, 2), 255);
        assert_eq!(alpha_at(&session, 3, 3), 255);
    }

    fn parse(text: &str) -> serde_json::Value {
        serde_json::from_str(text).unwrap()
    }

    fn paint_command(x: i32, y: i32) -> String {
        serde_json::json!({
            "version": 1,
            "id": "cel.paint_pixels",
            "params": {
                "layer": "L1",
                "frame": "F0",
                "points": [[x, y]],
                "color": {"r": 255, "g": 0, "b": 0, "a": 255}
            }
        })
        .to_string()
    }

    #[test]
    fn dispatch_json_paints_and_undoes() {
        let mut session = Session::new(8, 8).unwrap();
        let before = session.content_hash();
        let revision = session.revision();

        let result = parse(&session.dispatch_json(&paint_command(2, 3)));
        assert_eq!(result["ok"], true);
        assert_eq!(result["revision"].as_u64(), Some(u64::from(revision) + 1));
        assert_eq!(result["changed"]["x"].as_i64(), Some(2));
        assert_eq!(result["changed"]["width"].as_u64(), Some(1));

        assert_eq!(alpha_at(&session, 2, 3), 255);
        assert_ne!(session.content_hash(), before);
        assert!(session.undo().unwrap());
        assert_eq!(session.content_hash(), before);
    }

    #[test]
    fn transaction_groups_dispatches_into_one_undo_step() {
        let mut session = Session::new(8, 8).unwrap();
        let before = session.content_hash();

        assert_eq!(
            parse(&session.begin_transaction(Some("script".into())))["ok"],
            true
        );
        assert_eq!(
            parse(&session.dispatch_json(&paint_command(0, 0)))["ok"],
            true
        );
        assert_eq!(
            parse(&session.dispatch_json(&paint_command(1, 0)))["ok"],
            true
        );
        assert_eq!(parse(&session.commit_transaction())["ok"], true);

        assert_eq!(session.undo_depth(), 1);
        assert_ne!(session.content_hash(), before);
        assert!(session.undo().unwrap());
        assert_eq!(session.content_hash(), before);
    }

    #[test]
    fn transaction_rollback_restores_hash_and_marks_the_frame_dirty() {
        let mut session = Session::new(8, 8).unwrap();
        let before = session.content_hash();
        let revision = session.revision();

        assert_eq!(parse(&session.begin_transaction(None))["ok"], true);
        assert_eq!(
            parse(&session.dispatch_json(&paint_command(1, 1)))["ok"],
            true
        );
        assert_eq!(parse(&session.rollback_transaction())["ok"], true);

        assert_eq!(session.content_hash(), before);
        assert_eq!(session.revision(), revision);
        assert_eq!(session.undo_depth(), 0);

        // Rollback does not bump the revision; the dirty flag must still force
        // a recomposite so the cached frame drops the painted pixel.
        session.render(0).unwrap();
        let rgba = session.rgba();
        // Alpha of pixel (1, 1) in an 8-wide RGBA frame.
        assert_eq!(rgba[9 * 4 + 3], 0);
    }

    #[test]
    fn dispatch_json_reports_structured_errors() {
        let mut session = Session::new(8, 8).unwrap();

        let unknown = parse(&session.dispatch_json(r#"{"version":1,"id":"nope","params":{}}"#));
        assert_eq!(unknown["ok"], false);
        assert_eq!(unknown["error"]["code"], "unknown_command");

        let stale = serde_json::json!({
            "version": 1,
            "id": "layer.update",
            "params": {"id": "L1", "name": "x"},
            "expected_revision": 999
        })
        .to_string();
        let conflict = parse(&session.dispatch_json(&stale));
        assert_eq!(conflict["ok"], false);
        assert_eq!(conflict["error"]["code"], "conflict");

        let version =
            parse(&session.dispatch_json(r#"{"version":3,"id":"layer.add","params":{}}"#));
        assert_eq!(version["error"]["code"], "unsupported_version");
    }

    #[test]
    fn nested_transaction_is_a_conflict() {
        let mut session = Session::new(8, 8).unwrap();
        assert_eq!(parse(&session.begin_transaction(None))["ok"], true);
        let nested = parse(&session.begin_transaction(None));
        assert_eq!(nested["ok"], false);
        assert_eq!(nested["error"]["code"], "conflict");
        assert_eq!(parse(&session.rollback_transaction())["ok"], true);
    }

    fn palette_colors(session: &Session) -> Vec<String> {
        serde_json::from_str(&session.palette_json()).unwrap()
    }

    #[test]
    fn palette_insert_move_remove_undo() {
        let mut session = Session::new(8, 8).unwrap();
        let before = session.palette_json();
        assert_eq!(session.palette_len(), 16);

        let red = packed(Color::rgb(255, 0, 0));
        session.palette_insert(1, red).unwrap();
        assert_eq!(session.palette_len(), 17);
        assert_eq!(palette_colors(&session)[1], "#ff0000ff");

        session.palette_move(1, 0).unwrap();
        assert_eq!(palette_colors(&session)[0], "#ff0000ff");

        session.palette_remove(0).unwrap();
        assert_eq!(session.palette_len(), 16);

        assert!(session.undo().unwrap());
        assert_eq!(session.palette_len(), 17);
        assert!(session.undo().unwrap());
        assert!(session.undo().unwrap());
        assert_eq!(session.palette_json(), before);
    }

    #[test]
    fn import_gpl_replaces_the_palette_and_undoes() {
        let mut session = Session::new(8, 8).unwrap();
        let before = session.palette_json();

        let text = "GIMP Palette\n#\n255 0 0 Red\n0 255 0 Green\n";
        let result = parse(&session.import_gpl(text));
        assert_eq!(result["ok"], true);
        assert_eq!(result["count"].as_u64(), Some(2));
        assert_eq!(
            palette_colors(&session),
            vec!["#ff0000ff".to_string(), "#00ff00ff".to_string()]
        );

        assert!(session.undo().unwrap());
        assert_eq!(session.palette_json(), before);
    }

    #[test]
    fn import_gpl_keeps_metadata_and_round_trips() {
        let mut session = Session::new(8, 8).unwrap();
        let text = "GIMP Palette
Name: Demo
Columns: 8
#
255 0 0 Red
";
        assert_eq!(parse(&session.import_gpl(text))["ok"], true);
        let meta: serde_json::Value = serde_json::from_str(&session.palette_meta_json()).unwrap();
        assert_eq!(meta["name"], "Demo");
        assert_eq!(meta["columns"], 8);

        let reopened = Session::from_bytes(&session.to_bytes().unwrap()).unwrap();
        let reopened_meta: serde_json::Value =
            serde_json::from_str(&reopened.palette_meta_json()).unwrap();
        assert_eq!(reopened_meta["name"], "Demo");
        assert_eq!(reopened_meta["columns"], 8);

        assert!(session.undo().unwrap());
        let undone: serde_json::Value = serde_json::from_str(&session.palette_meta_json()).unwrap();
        assert!(undone["name"].is_null());
        assert!(undone["columns"].is_null());
    }

    #[test]
    fn import_gpl_rejects_bad_text_without_mutating() {
        let mut session = Session::new(8, 8).unwrap();
        let before = session.palette_json();
        let result = parse(&session.import_gpl("not a palette"));
        assert_eq!(result["ok"], false);
        assert_eq!(result["error"]["code"], "invalid");
        assert_eq!(session.palette_json(), before);
        assert_eq!(session.undo_depth(), 0);
    }
}

#[cfg(test)]
mod selection_tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use super::*;

    fn packed(color: Color) -> u32 {
        u32::from(color.r)
            | u32::from(color.g) << 8
            | u32::from(color.b) << 16
            | u32::from(color.a) << 24
    }

    #[test]
    fn shape_selections_combine_nudge_and_invert() {
        let mut session = Session::new(8, 8).unwrap();
        session.select_rect(1, 1, 3, 3, "new").unwrap();
        assert_eq!(session.selection(), vec![1, 1, 3, 3]);

        session.select_rect(3, 3, 5, 5, "add").unwrap();
        assert_eq!(session.selection(), vec![1, 1, 5, 5]);
        let json = session.selection_mask_json();
        assert!(
            json.contains("\"bits\":\""),
            "combined mask should have bits: {json}"
        );

        session.select_rect(1, 1, 3, 3, "intersect").unwrap();
        assert_eq!(session.selection(), vec![1, 1, 3, 3]);

        assert!(session.nudge_selection(1, 1));
        assert_eq!(session.selection(), vec![2, 2, 3, 3]);

        session.invert_selection().unwrap();
        assert_eq!(session.selection(), vec![0, 0, 8, 8]);
        assert!(session.selection_mask_json().contains("\"bits\":\""));

        session.select_all().unwrap();
        assert_eq!(session.selection(), vec![0, 0, 8, 8]);
        assert!(session.selection_mask_json().contains("\"bits\":null"));
    }

    #[test]
    fn ellipse_lasso_and_wand_masks_stay_inside_the_canvas() {
        let mut session = Session::new(8, 8).unwrap();
        session.select_ellipse(0, 0, 7, 7, "new").unwrap();
        assert_eq!(session.selection(), vec![0, 0, 8, 8]);
        assert!(session.selection_mask_json().contains("\"bits\":\""));

        session.select_lasso("[[1,1],[6,1],[4,6]]", "new").unwrap();
        assert_eq!(session.selection(), vec![1, 1, 6, 6]);
        assert!(session.selection_mask_json().contains("\"bits\":\""));

        session.clear_selection();
        let red = packed(Color::rgb(255, 0, 0));
        session.begin_stroke(0, 0, 0, 0, 1, red).unwrap();
        session.stroke_to(1, 0);
        session.stroke_to(2, 0);
        session.stroke_to(3, 0);
        session.end_stroke().unwrap();
        session.select_wand(0, 0, 0, 0, 0, true, "new").unwrap();
        assert_eq!(session.selection(), vec![0, 0, 4, 1]);
        assert!(session.selection_mask_json().contains("\"bits\":null"));
    }

    #[test]
    fn masked_move_translates_the_selection_and_leaves_other_pixels() {
        let mut session = Session::new(4, 4).unwrap();
        let red = packed(Color::rgb(255, 0, 0));
        session.begin_stroke(0, 0, 0, 0, 1, red).unwrap();
        session.stroke_to(1, 0);
        session.end_stroke().unwrap();

        session
            .set_selection_mask(0, 0, 2, 1, Some("01".to_string()))
            .unwrap();
        assert!(session.move_selection(0, 0, 1, 0).unwrap());
        assert_eq!(session.selection(), vec![1, 0, 2, 1]);
        assert_eq!(session.sample_layer(0, 0, 0, 0).unwrap(), 0);
        assert_eq!(session.sample_layer(0, 0, 1, 0).unwrap(), red);

        assert!(session.undo().unwrap());
        assert_eq!(session.sample_layer(0, 0, 0, 0).unwrap(), red);
    }

    #[test]
    fn masked_paste_keeps_unselected_destination_pixels() {
        let mut session = Session::new(4, 4).unwrap();
        let blue = packed(Color::rgb(0, 0, 255));
        session.begin_stroke(0, 0, 0, 0, 1, blue).unwrap();
        session.stroke_to(1, 0);
        session.end_stroke().unwrap();

        let red = Color::rgb(255, 0, 0);
        let pixels: Vec<u8> = (0..4).flat_map(|_| [red.r, red.g, red.b, red.a]).collect();
        session
            .paste_pixels_masked(0, 0, 0, 0, 2, 2, &pixels, "09")
            .unwrap();
        assert_eq!(session.sample_layer(0, 0, 0, 0).unwrap(), packed(red));
        assert_eq!(session.sample_layer(0, 0, 1, 0).unwrap(), blue);
        assert_eq!(session.sample_layer(0, 0, 0, 1).unwrap(), 0);
        assert_eq!(session.sample_layer(0, 0, 1, 1).unwrap(), packed(red));
    }
}

#[cfg(test)]
mod transform_tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use super::*;

    fn packed(color: Color) -> u32 {
        u32::from(color.r)
            | u32::from(color.g) << 8
            | u32::from(color.b) << 16
            | u32::from(color.a) << 24
    }

    #[test]
    fn transform_and_undo_restore_the_selection_box() {
        let mut session = Session::new(4, 4).unwrap();
        let red = packed(Color::rgb(255, 0, 0));
        let blue = packed(Color::rgb(0, 0, 255));
        session.begin_stroke(0, 0, 0, 0, 1, red).unwrap();
        session.end_stroke().unwrap();
        session.begin_stroke(0, 0, 1, 0, 1, blue).unwrap();
        session.end_stroke().unwrap();
        session.set_selection(0, 0, 2, 1);

        assert!(session
            .transform_selection(0, 0, 0, 0, 2, 1, true, false, 0)
            .unwrap());
        assert_eq!(session.selection(), vec![0, 0, 2, 1]);
        assert_eq!(session.sample_layer(0, 0, 0, 0).unwrap(), blue);
        assert_eq!(session.sample_layer(0, 0, 1, 0).unwrap(), red);

        assert!(session.undo().unwrap());
        assert_eq!(session.selection(), vec![0, 0, 2, 1]);
        assert_eq!(session.sample_layer(0, 0, 0, 0).unwrap(), red);
        assert_eq!(session.sample_layer(0, 0, 1, 0).unwrap(), blue);

        assert!(session.redo().unwrap());
        assert_eq!(session.selection(), vec![0, 0, 2, 1]);
        assert_eq!(session.sample_layer(0, 0, 0, 0).unwrap(), blue);
        assert_eq!(session.sample_layer(0, 0, 1, 0).unwrap(), red);
    }

    #[test]
    fn move_undo_restores_the_selection_box() {
        let mut session = Session::new(4, 4).unwrap();
        session.set_selection(1, 1, 1, 1);
        assert!(session.move_selection(0, 0, 1, 0).unwrap());
        assert_eq!(session.selection(), vec![2, 1, 1, 1]);
        assert!(session.undo().unwrap());
        assert_eq!(session.selection(), vec![1, 1, 1, 1]);
    }

    #[test]
    fn canvas_resize_scale_flip_trim_and_rotate_undo() {
        let mut session = Session::new(4, 4).unwrap();
        let red = packed(Color::rgb(255, 0, 0));
        session.begin_stroke(0, 0, 1, 1, 1, red).unwrap();
        session.end_stroke().unwrap();

        assert!(session.resize_canvas(8, 8, 2, 2).unwrap());
        assert_eq!((session.canvas_width(), session.canvas_height()), (8, 8));
        assert_eq!(session.sample_layer(0, 0, 3, 3).unwrap(), red);
        assert!(session.undo().unwrap());
        assert_eq!((session.canvas_width(), session.canvas_height()), (4, 4));

        assert!(session.scale_canvas(2, 1).unwrap());
        assert_eq!((session.canvas_width(), session.canvas_height()), (8, 8));
        assert_eq!(session.sample_layer(0, 0, 2, 2).unwrap(), red);
        assert!(session.undo().unwrap());

        session.set_selection(0, 0, 2, 2);
        assert!(session.flip_canvas(true).unwrap());
        assert!(!session.has_selection());
        assert_eq!(session.sample_layer(0, 0, 2, 1).unwrap(), red);
        assert!(session.undo().unwrap());

        assert!(session.rotate_canvas(1).unwrap());
        assert_eq!(session.sample_layer(0, 0, 2, 1).unwrap(), red);
        assert!(session.undo().unwrap());

        assert!(session.trim_canvas().unwrap());
        assert_eq!((session.canvas_width(), session.canvas_height()), (1, 1));
        assert_eq!(session.sample_layer(0, 0, 0, 0).unwrap(), red);
        assert!(session.undo().unwrap());
        assert_eq!((session.canvas_width(), session.canvas_height()), (4, 4));
    }

    #[test]
    fn canvas_undo_restores_the_selection_box() {
        let mut session = Session::new(4, 4).unwrap();
        session.set_selection(1, 1, 2, 2);
        assert!(session.resize_canvas(8, 8, 2, 2).unwrap());
        assert!(!session.has_selection());
        assert!(session.undo().unwrap());
        assert_eq!(session.selection(), vec![1, 1, 2, 2]);
        assert!(session.redo().unwrap());
        assert!(!session.has_selection());
    }

    #[test]
    fn crop_changes_canvas_selection_and_undoes() {
        let mut session = Session::new(4, 4).unwrap();
        let red = packed(Color::rgb(255, 0, 0));
        session.begin_stroke(0, 0, 1, 1, 1, red).unwrap();
        session.end_stroke().unwrap();
        session.set_selection(1, 1, 2, 2);

        assert!(session.crop_to_selection().unwrap());
        assert_eq!((session.canvas_width(), session.canvas_height()), (2, 2));
        assert_eq!(session.selection(), vec![0, 0, 2, 2]);
        assert_eq!(session.sample_layer(0, 0, 0, 0).unwrap(), red);

        assert!(session.undo().unwrap());
        assert_eq!((session.canvas_width(), session.canvas_height()), (4, 4));
        assert_eq!(session.selection(), vec![1, 1, 2, 2]);
        assert_eq!(session.sample_layer(0, 0, 1, 1).unwrap(), red);
    }

    #[test]
    fn animation_exports_render_order_scale_background_and_tags() {
        let mut session = Session::new(2, 1).unwrap();
        let red = packed(Color::rgb(255, 0, 0));
        let green = packed(Color::rgb(0, 255, 0));
        session.begin_stroke(0, 0, 0, 0, 1, red).unwrap();
        session.end_stroke().unwrap();
        session.add_frame(Some(0), false).unwrap();
        session.begin_stroke(0, 1, 1, 0, 1, green).unwrap();
        session.end_stroke().unwrap();
        session.set_frame_duration(0, 100).unwrap();
        session.set_frame_duration(1, 200).unwrap();
        session
            .add_tag(
                "walk",
                "F0",
                "F1",
                packed(Color::rgb(255, 200, 0)),
                "forward",
            )
            .unwrap();
        let options = r#"{"frames":[0,1],"scale":1,"background":false,"loop_play":true}"#;

        let gif = session.export_animation_gif(options).unwrap();
        assert!(gif.starts_with(b"GIF89a"));
        let apng = session.export_animation_apng(options).unwrap();
        assert!(apng.starts_with(b"\x89PNG\r\n\x1a\n"));
        let sheet = session.export_sprite_sheet_png(options).unwrap();
        let (width, height, rgba) = pixel_render::decode_rgba8(&sheet).unwrap();
        assert_eq!((width, height), (4, 1));
        assert_eq!(&rgba[0..4], &[255, 0, 0, 255]);
        assert_eq!(&rgba[12..16], &[0, 255, 0, 255]);
        let meta = session.export_sprite_sheet_json(options).unwrap();
        let meta: serde_json::Value = serde_json::from_str(&meta).unwrap();
        assert_eq!(meta["frames"][1]["duration"], 200);
        assert_eq!(meta["tags"][0]["name"], "walk");

        let opaque = r#"{"frames":[0],"scale":2,"background":true}"#;
        let sheet = session.export_sprite_sheet_png(opaque).unwrap();
        let (width, height, rgba) = pixel_render::decode_rgba8(&sheet).unwrap();
        assert_eq!((width, height), (4, 2));
        // (3,1) is the transparent source pixel composited over the white doc.
        let i = (width + 3) as usize * 4;
        assert_eq!(&rgba[i..i + 4], &[255, 255, 255, 255]);
    }

    #[test]
    fn export_trace_id_is_embedded_and_verifiable() {
        let mut session = Session::new(16, 16).unwrap();
        session.set_export_trace_id("0123456789abcdef").unwrap();
        let png = session.export_png_ex(0, 1, false).unwrap();
        assert_eq!(
            pixel_io::verify_png_trace(&png).unwrap().as_deref(),
            Some("0123456789abcdef")
        );
        let apng = session
            .export_animation_apng(
                r#"{"frames":[0],"scale":1,"background":false,"loop_play":false}"#,
            )
            .unwrap();
        assert_eq!(
            pixel_io::verify_png_trace(&apng).unwrap().as_deref(),
            Some("0123456789abcdef")
        );
        session.clear_export_trace_id();
        session
            .set_export_metadata(r#"{"exportId":"0123456789abcdef"}"#)
            .unwrap();
        let with_meta = session.export_png_ex(0, 1, false).unwrap();
        assert!(with_meta.windows(9).any(|w| w == b"Export-ID"));
    }

    #[test]
    fn project_author_roundtrips_and_is_not_hashed() {
        let mut session = Session::new(2, 2).unwrap();
        let before = session.content_hash();
        session
            .set_project_author(r#"{"name":"Ada","handle":"@ada","license":"CC0"}"#)
            .unwrap();
        assert_eq!(session.content_hash(), before);
        let bytes = session.to_bytes().unwrap();
        let mut reopened = Session::from_bytes(&bytes).unwrap();
        let json = reopened.project_author_json();
        assert!(json.contains("Ada") && json.contains("@ada") && json.contains("CC0"));
        assert_eq!(reopened.content_hash(), before);
        reopened.set_project_author("{}").unwrap();
        assert_eq!(reopened.project_author_json(), "null");
        let saved = reopened.to_bytes().unwrap();
        let again = Session::from_bytes(&saved).unwrap();
        assert_eq!(again.project_author_json(), "null");
    }

    #[test]
    fn export_watermark_and_metadata_stay_out_of_document() {
        let mut session = Session::new(2, 2).unwrap();
        let before = session.content_hash();
        session
            .set_export_metadata(r#"{"author":"Ada","copyright":"c","license":"CC0"}"#)
            .unwrap();
        let mut overlay = vec![0u8; 2 * 2 * 4];
        overlay[0..4].copy_from_slice(&[255, 0, 0, 255]);
        overlay[4..8].copy_from_slice(&[255, 0, 0, 128]);
        session.set_export_watermark(2, 2, &overlay).unwrap();
        let png = session.export_png_ex(0, 1, false).unwrap();
        let (width, height, rgba) = pixel_io::decode_png_any_to_rgba8(&png).unwrap();
        assert_eq!((width, height), (2, 2));
        assert_eq!(&rgba[0..4], &[255, 0, 0, 255]);
        assert_eq!(&rgba[4..8], &[255, 0, 0, 128]);
        assert_eq!(session.content_hash(), before);
        assert!(png.windows(3).any(|w| w == b"Ada"));
        assert!(png.windows(3).any(|w| w == b"CC0"));

        let gif = session
            .export_animation_gif(
                r#"{"frames":[0],"scale":1,"background":false,"loop_play":false}"#,
            )
            .unwrap();
        assert!(gif.windows(11).any(|w| w == b"Author: Ada"));
        let apng = session
            .export_animation_apng(
                r#"{"frames":[0],"scale":1,"background":false,"loop_play":false}"#,
            )
            .unwrap();
        assert!(apng.windows(3).any(|w| w == b"Ada"));
        let sheet = session
            .export_sprite_sheet_png(
                r#"{"frames":[0],"scale":1,"background":false,"columns":1,"spacing":0,"margin":0}"#,
            )
            .unwrap();
        assert!(sheet.windows(3).any(|w| w == b"Ada"));
        session.clear_export_watermark();
        session.clear_export_metadata();
        assert_eq!(session.content_hash(), before);
    }

    #[test]
    fn import_png_as_layer_adds_one_undoable_layer() {
        let mut session = Session::new(2, 1).unwrap();
        let png = pixel_io::encode_rgba8(2, 1, &[255, 0, 0, 255, 0, 255, 0, 255]).unwrap();
        let id = session.import_png_as_layer(0, 0, &png, "导入").unwrap();
        let layers: serde_json::Value = serde_json::from_str(&session.layers_json()).unwrap();
        assert_eq!(layers.as_array().unwrap().len(), 2);
        assert!(layers
            .as_array()
            .unwrap()
            .iter()
            .any(|layer| layer["id"] == id));
        assert_eq!(
            session.sample_layer(1, 0, 1, 0).unwrap(),
            packed(Color::rgb(0, 255, 0))
        );
        assert!(session.undo().unwrap());
        let layers: serde_json::Value = serde_json::from_str(&session.layers_json()).unwrap();
        assert_eq!(layers.as_array().unwrap().len(), 1);
    }
}
