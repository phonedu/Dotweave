//! The command model: `Edit` variants and their reported effect.
//!
//! Mirrors `docs/ARCHITECTURE.md` `Edit` is pure data
//! (suitable for serialization at the MCP layer); apply/revert logic lives in
//! [`crate::command`].

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::brush::BrushSpec;
use crate::color::Color;
use crate::geom::{IRect, IVec2};
use crate::selection::SelectionMask;
use crate::{FrameId, LayerId};

/// Highest per-command version in this build. Individual commands may be at a
/// lower version; use [`Edit::command_version`] for the accepted version of a
/// specific id.
pub const MAX_COMMAND_VERSION: u32 = 2;

fn is_zero_u8(value: &u8) -> bool {
    *value == 0
}

/// A single document mutation. Every variant is applied and reverted through
/// the command bus; the UI/MCP/CLI layers never mutate `Document` directly.
///
/// Serialized form (adjacently tagged):
/// `{ "id": "cel.paint_pixels", "params": { … } }`. The per-command version
/// lives in the envelope ([`crate::wire`]), not in this enum.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "id", content = "params")]
pub enum Edit {
    /// Add a layer. `index: None` appends to the top; `index == len` also
    /// appends; `index: 0` is the bottom layer. `id: Some` requests a stable
    /// entity id (replay/scripts); `None` generates one.
    #[serde(rename = "layer.add")]
    LayerAdd {
        id: Option<LayerId>,
        name: Option<String>,
        index: Option<usize>,
    },
    /// Add an empty layer group at `index` (`None` appends to the top).
    #[serde(rename = "layer.group_add")]
    LayerGroupAdd {
        id: Option<LayerId>,
        name: Option<String>,
        index: Option<usize>,
    },
    /// Update a layer's metadata. Only `Some` fields are changed.
    #[serde(rename = "layer.update")]
    LayerUpdate {
        id: LayerId,
        name: Option<String>,
        visible: Option<bool>,
        locked: Option<bool>,
        #[schemars(range(min = 0, max = 255))]
        opacity: Option<u8>,
    },
    /// Set or clear a layer/group color label (`0..=7`).
    #[serde(rename = "layer.set_color")]
    LayerSetColor {
        id: LayerId,
        #[schemars(range(min = 0, max = 7))]
        color: Option<u8>,
    },
    /// Set a layer/group blend mode.
    #[serde(rename = "layer.set_blend")]
    LayerSetBlend {
        id: LayerId,
        blend: crate::blend::BlendMode,
    },
    /// Duplicate a non-group layer (pixels, offsets, color) directly above it.
    #[serde(rename = "layer.duplicate")]
    LayerDuplicate { id: LayerId },
    /// Remove a layer (at least one layer must remain).
    #[serde(rename = "layer.remove")]
    LayerRemove { id: LayerId },
    /// Move a layer to a new index. Group blocks are normalized afterwards, so
    /// the caller must read the resulting order instead of assuming `index`.
    #[serde(rename = "layer.reorder")]
    LayerReorder { id: LayerId, index: usize },
    /// Move a layer after a sibling `after` anchor (stable across reorders).
    #[serde(rename = "layer.reorder_after")]
    LayerReorderAfter { id: LayerId, after: LayerId },
    /// Move a layer under `group`, or back to the root when `None`.
    #[serde(rename = "layer.set_group")]
    LayerSetGroup { id: LayerId, group: Option<LayerId> },
    /// Dissolve a group: its direct children move to the group's parent and
    /// the group row is removed. Children's subtrees and relative order are
    /// preserved. Rejected for non-groups and for the only layer.
    #[serde(rename = "layer.ungroup")]
    LayerUngroup { id: LayerId },
    /// Merge `id` into the sibling directly below it. Both layers must be
    /// visible, unlocked, non-group leaves under the same parent, with no
    /// linked cels. Every frame is composed over the canvas with both layers'
    /// opacity/blend and written back to the lower layer as Normal/255; the
    /// upper layer is then removed. One command = one undo step.
    #[serde(rename = "layer.merge_down")]
    LayerMergeDown { id: LayerId },
    /// Compose all visible layers (groups included, via group-buffer rules)
    /// into one new bottom layer and remove the originals, including hidden
    /// layers. Needs at least two layers and one effectively visible layer.
    #[serde(rename = "layer.flatten")]
    LayerFlatten {},

    /// Add a frame after `after` (or append when `None`). `duplicate` copies
    /// the reference frame's cels; otherwise the frame is empty. `id: Some`
    /// requests a stable entity id (replay/scripts).
    #[serde(rename = "frame.add")]
    FrameAdd {
        id: Option<FrameId>,
        after: Option<FrameId>,
        duplicate: bool,
    },
    /// Remove a frame (at least one frame must remain).
    #[serde(rename = "frame.remove")]
    FrameRemove { id: FrameId },
    /// Move a frame to `index` in the final ordering (0 = first).
    #[serde(rename = "frame.reorder")]
    FrameReorder { id: FrameId, index: usize },
    /// Move a frame after the `after` frame (stable across reorders).
    #[serde(rename = "frame.reorder_after")]
    FrameReorderAfter { id: FrameId, after: FrameId },
    /// Set a frame's duration. The range is `1..=60_000` ms; 0 is rejected.
    #[serde(rename = "frame.set_duration")]
    FrameSetDuration {
        id: FrameId,
        #[schemars(range(min = 1, max = 60000))]
        duration_ms: u32,
    },

    /// Add an animation tag. `id: Some` requests a stable id; omit to get `T#`.
    #[serde(rename = "tag.add")]
    TagAdd {
        id: Option<String>,
        name: String,
        from: FrameId,
        to: FrameId,
        color: Color,
        direction: String,
    },
    /// Update only the supplied tag fields; omitted fields keep their value.
    #[serde(rename = "tag.update")]
    TagUpdate {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        from: Option<FrameId>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        to: Option<FrameId>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        color: Option<Color>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        direction: Option<String>,
    },
    /// Remove a tag by id.
    #[serde(rename = "tag.remove")]
    TagRemove { id: String },

    /// Write raw RGBA8 pixels into a rectangular region of a cel.
    ///
    /// **Image coordinates** — the rect is relative to the cel image's own
    /// origin, not the canvas, and the image must already cover it (this edit
    /// never grows the cel). For UI painting use [`Edit::CelPaintPixels`],
    /// which takes **canvas** coordinates and grows the cel as needed.
    #[serde(rename = "cel.set_pixels")]
    CelSetPixels {
        layer: LayerId,
        frame: FrameId,
        rect: IRect,
        pixels: Vec<u8>,
    },
    /// Replace a cel's whole image and offset. Used by merge/flatten tools that
    /// compose a frame in `pixel-ops`; linked cels must be unlinked first.
    /// `pixels` is tightly packed RGBA8 (`width * height * 4`).
    #[serde(rename = "cel.set_image")]
    CelSetImage {
        layer: LayerId,
        frame: FrameId,
        offset: IVec2,
        width: u32,
        height: u32,
        pixels: Vec<u8>,
    },
    /// Fill a rectangular region of a cel with a solid color.
    #[serde(rename = "cel.fill_rect")]
    CelFillRect {
        layer: LayerId,
        frame: FrameId,
        rect: IRect,
        color: Color,
    },
    /// Flood-fill starting at `(x, y)`. `contiguous: false` replaces every
    /// matching pixel on the canvas, not just the 4-connected region.
    #[serde(rename = "cel.flood_fill")]
    CelFloodFill {
        layer: LayerId,
        frame: FrameId,
        x: u32,
        y: u32,
        color: Color,
        contiguous: bool,
        /// Per-channel tolerance (0 = exact match). Omitted at 0 so old v1
        /// payload bytes stay unchanged.
        #[serde(default, skip_serializing_if = "is_zero_u8")]
        #[schemars(range(min = 0, max = 255))]
        tolerance: u8,
    },
    /// Clear (make transparent) a rectangular region of a cel.
    ///
    /// `selection`, when present, limits the clear to masked pixels (v2). Its
    /// bounds must equal `rect`, and **both use the cel image's coordinates**
    /// (unlike the canvas-space masks on paint/move/paste). Older v1 payloads
    /// omit it.
    #[serde(rename = "cel.clear_rect")]
    CelClearRect {
        layer: LayerId,
        frame: FrameId,
        rect: IRect,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        selection: Option<SelectionMask>,
    },
    /// Set a cel's offset (may be any signed value; not canvas-clamped).
    #[serde(rename = "cel.set_offset")]
    CelSetOffset {
        layer: LayerId,
        frame: FrameId,
        offset: IVec2,
    },
    /// Move the pixels inside a canvas-space rectangle by `(dx, dy)`.
    ///
    /// The source area becomes transparent and the content is written at the
    /// destination (transparent pixels included, like a cut-and-paste). The cel
    /// grows when the destination leaves it. One edit = one undo step.
    ///
    /// `selection`, when present, moves only masked pixels (v2); `rect` stays
    /// the mask bounds so v1 callers and inverse snapshots agree.
    #[serde(rename = "cel.move_selection")]
    CelMoveSelection {
        layer: LayerId,
        frame: FrameId,
        rect: IRect,
        dx: i32,
        dy: i32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        selection: Option<SelectionMask>,
    },
    /// Paint a set of **canvas** pixels with one color.
    ///
    /// Unlike [`Edit::CelSetPixels`], the points are canvas coordinates and the
    /// cel image grows when a point falls outside it (Aseprite model), so
    /// painting never has "dead" areas after a cel has been moved.
    #[serde(rename = "cel.paint_pixels")]
    CelPaintPixels {
        layer: LayerId,
        frame: FrameId,
        points: Vec<(i32, i32)>,
        color: Color,
    },
    /// Like [`Edit::CelPaintPixels`], but clipped to a canvas-space mask.
    /// This is the command the shell uses while a selection is active; scripts
    /// get the same clipping without having to pre-filter points.
    #[serde(rename = "cel.paint_pixels_masked")]
    CelPaintPixelsMasked {
        layer: LayerId,
        frame: FrameId,
        points: Vec<(i32, i32)>,
        color: Color,
        selection: SelectionMask,
    },
    /// Paint brush centers with a [`BrushSpec`]; core expands the footprint.
    ///
    /// This is the command scripts/AI use for a brush stroke. The shell may
    /// still use [`Edit::CelPaintPixels`] for already-expanded preview points.
    #[serde(rename = "cel.stroke")]
    CelStroke {
        layer: LayerId,
        frame: FrameId,
        points: Vec<(i32, i32)>,
        color: Color,
        brush: BrushSpec,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        selection: Option<SelectionMask>,
    },
    /// Paste tightly-packed RGBA pixels at a **canvas** rectangle.
    ///
    /// Unlike [`Edit::CelSetPixels`], the rect is in canvas coordinates and
    /// the cel grows to cover it. Every byte is written, including transparent
    /// pixels, so pasting cuts a hole where the clipboard is transparent.
    ///
    /// `selection`, when present, writes only masked pixels (v2); unselected
    /// destination pixels keep their previous value.
    #[serde(rename = "cel.paste_pixels")]
    CelPastePixels {
        layer: LayerId,
        frame: FrameId,
        rect: IRect,
        pixels: Vec<u8>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        selection: Option<SelectionMask>,
    },
    /// Transform the selected pixels of one cel into `target`.
    ///
    /// The mapping is flip X/Y → 0–3 clockwise quarter turns → nearest-neighbour
    /// scale. Source pixels outside `selection` stay where they are; target
    /// pixels that do not map to a selected source pixel are left untouched.
    #[serde(rename = "cel.transform_selection")]
    CelTransformSelection {
        layer: LayerId,
        frame: FrameId,
        selection: SelectionMask,
        target: IRect,
        flip_x: bool,
        flip_y: bool,
        #[schemars(range(min = 0, max = 3))]
        quarter: u8,
    },
    /// Crop the whole document to a selection: the canvas becomes the mask
    /// bounds and every cel keeps only selected pixels. One undo restores the
    /// complete pre-crop document.
    #[serde(rename = "canvas.crop_to_selection")]
    CanvasCropToSelection { selection: SelectionMask },
    /// Resize the canvas, placing the old canvas origin at `offset`.
    #[serde(rename = "canvas.resize")]
    CanvasResize {
        #[schemars(range(min = 1, max = 1024))]
        width: u32,
        #[schemars(range(min = 1, max = 1024))]
        height: u32,
        offset: IVec2,
    },
    /// Crop away transparent borders around all cel/frame content.
    #[serde(rename = "canvas.trim")]
    CanvasTrim {},
    /// Scale the whole document by `numerator / denominator` with nearest
    /// neighbour sampling.
    #[serde(rename = "canvas.scale")]
    CanvasScale {
        #[schemars(range(min = 1, max = 16))]
        numerator: u32,
        #[schemars(range(min = 1, max = 16))]
        denominator: u32,
    },
    /// Mirror the whole document horizontally or vertically.
    #[serde(rename = "canvas.flip")]
    CanvasFlip { horizontal: bool },
    /// Rotate the whole document clockwise by 0–3 quarter turns.
    #[serde(rename = "canvas.rotate")]
    CanvasRotate {
        #[schemars(range(min = 0, max = 3))]
        quarter: u8,
    },

    /// Link the source cel to the target cel's pixels. Both must exist on the
    /// same layer; linking discards the source's own pixels (undo restores
    /// them) and makes every later edit shared.
    #[serde(rename = "cel.link")]
    CelLink {
        layer: LayerId,
        frame: FrameId,
        target_layer: LayerId,
        target_frame: FrameId,
    },
    /// Give the cel its own copy of the shared pixels and leave its link group.
    #[serde(rename = "cel.unlink")]
    CelUnlink { layer: LayerId, frame: FrameId },

    /// Set a palette swatch: update in place, or append when `index == len`
    /// (under the 32-color cap).
    #[serde(rename = "palette.set")]
    PaletteSet { index: usize, color: Color },
    /// Insert a swatch at `index` (`0..=len`); a full palette is rejected.
    #[serde(rename = "palette.insert")]
    PaletteInsert { index: usize, color: Color },
    /// Remove the swatch at `index` (the palette may become empty).
    #[serde(rename = "palette.remove")]
    PaletteRemove { index: usize },
    /// Move a swatch to its final position; both indices must be valid.
    #[serde(rename = "palette.move")]
    PaletteMove { from: usize, to: usize },
    /// Replace the whole palette (used by `.gpl` import); 0..=32 colors.
    #[serde(rename = "palette.replace")]
    PaletteReplace {
        #[schemars(length(max = 32))]
        colors: Vec<Color>,
    },
    /// Set/clear palette `.gpl` metadata (name and column count).
    #[serde(rename = "palette.set_meta")]
    PaletteSetMeta {
        name: Option<String>,
        #[schemars(range(min = 1, max = 32))]
        columns: Option<u8>,
    },
}

impl Edit {
    /// Stable wire id for this command.
    ///
    /// Renaming an id is a breaking change: callers (scripts, stored task
    /// artifacts, MCP clients) refer to it. `tests/wire.rs` pins the full set.
    pub fn command_id(&self) -> &'static str {
        match self {
            Edit::LayerAdd { .. } => "layer.add",
            Edit::LayerGroupAdd { .. } => "layer.group_add",
            Edit::LayerUpdate { .. } => "layer.update",
            Edit::LayerSetColor { .. } => "layer.set_color",
            Edit::LayerSetBlend { .. } => "layer.set_blend",
            Edit::LayerDuplicate { .. } => "layer.duplicate",
            Edit::LayerRemove { .. } => "layer.remove",
            Edit::LayerReorder { .. } => "layer.reorder",
            Edit::LayerReorderAfter { .. } => "layer.reorder_after",
            Edit::LayerSetGroup { .. } => "layer.set_group",
            Edit::LayerUngroup { .. } => "layer.ungroup",
            Edit::LayerMergeDown { .. } => "layer.merge_down",
            Edit::LayerFlatten { .. } => "layer.flatten",
            Edit::FrameAdd { .. } => "frame.add",
            Edit::FrameRemove { .. } => "frame.remove",
            Edit::FrameReorder { .. } => "frame.reorder",
            Edit::FrameReorderAfter { .. } => "frame.reorder_after",
            Edit::FrameSetDuration { .. } => "frame.set_duration",
            Edit::TagAdd { .. } => "tag.add",
            Edit::TagUpdate { .. } => "tag.update",
            Edit::TagRemove { .. } => "tag.remove",
            Edit::CelSetPixels { .. } => "cel.set_pixels",
            Edit::CelSetImage { .. } => "cel.set_image",
            Edit::CelFillRect { .. } => "cel.fill_rect",
            Edit::CelFloodFill { .. } => "cel.flood_fill",
            Edit::CelClearRect { .. } => "cel.clear_rect",
            Edit::CelSetOffset { .. } => "cel.set_offset",
            Edit::CelMoveSelection { .. } => "cel.move_selection",
            Edit::CelPaintPixels { .. } => "cel.paint_pixels",
            Edit::CelPaintPixelsMasked { .. } => "cel.paint_pixels_masked",
            Edit::CelStroke { .. } => "cel.stroke",
            Edit::CelPastePixels { .. } => "cel.paste_pixels",
            Edit::CelTransformSelection { .. } => "cel.transform_selection",
            Edit::CanvasCropToSelection { .. } => "canvas.crop_to_selection",
            Edit::CanvasResize { .. } => "canvas.resize",
            Edit::CanvasTrim { .. } => "canvas.trim",
            Edit::CanvasScale { .. } => "canvas.scale",
            Edit::CanvasFlip { .. } => "canvas.flip",
            Edit::CanvasRotate { .. } => "canvas.rotate",
            Edit::CelLink { .. } => "cel.link",
            Edit::CelUnlink { .. } => "cel.unlink",
            Edit::PaletteSet { .. } => "palette.set",
            Edit::PaletteInsert { .. } => "palette.insert",
            Edit::PaletteRemove { .. } => "palette.remove",
            Edit::PaletteMove { .. } => "palette.move",
            Edit::PaletteReplace { .. } => "palette.replace",
            Edit::PaletteSetMeta { .. } => "palette.set_meta",
        }
    }

    /// Every command id this build accepts. The wire layer rejects others as
    /// `unknown_command` before attempting to deserialize.
    pub const IDS: &'static [&'static str] = &[
        "layer.add",
        "layer.group_add",
        "layer.update",
        "layer.set_color",
        "layer.set_blend",
        "layer.duplicate",
        "layer.remove",
        "layer.reorder",
        "layer.reorder_after",
        "layer.set_group",
        "layer.ungroup",
        "layer.merge_down",
        "layer.flatten",
        "frame.add",
        "frame.remove",
        "frame.reorder",
        "frame.reorder_after",
        "frame.set_duration",
        "tag.add",
        "tag.update",
        "tag.remove",
        "cel.set_pixels",
        "cel.set_image",
        "cel.fill_rect",
        "cel.flood_fill",
        "cel.clear_rect",
        "cel.set_offset",
        "cel.move_selection",
        "cel.paint_pixels",
        "cel.paint_pixels_masked",
        "cel.stroke",
        "cel.paste_pixels",
        "cel.transform_selection",
        "canvas.crop_to_selection",
        "canvas.resize",
        "canvas.trim",
        "canvas.scale",
        "canvas.flip",
        "canvas.rotate",
        "cel.link",
        "cel.unlink",
        "palette.set",
        "palette.insert",
        "palette.remove",
        "palette.move",
        "palette.replace",
        "palette.set_meta",
    ];

    /// Accepted wire version per command id, in [`Edit::IDS`] order.
    ///
    /// Bump one entry for a semantic change to that id; other commands keep
    /// their versions. The wire layer validates `version` against this table,
    /// not a global constant. `tests/wire.rs` pins the full table.
    pub const COMMAND_VERSIONS: &'static [(&'static str, u32)] = &[
        ("layer.add", 2),
        ("layer.group_add", 2),
        ("layer.update", 1),
        ("layer.set_color", 1),
        ("layer.set_blend", 1),
        ("layer.duplicate", 1),
        ("layer.remove", 1),
        ("layer.reorder", 1),
        ("layer.reorder_after", 1),
        ("layer.set_group", 1),
        ("layer.ungroup", 1),
        ("layer.merge_down", 1),
        ("layer.flatten", 1),
        ("frame.add", 2),
        ("frame.remove", 1),
        ("frame.reorder", 1),
        ("frame.reorder_after", 1),
        ("frame.set_duration", 1),
        ("tag.add", 1),
        ("tag.update", 1),
        ("tag.remove", 1),
        ("cel.set_pixels", 1),
        ("cel.set_image", 1),
        ("cel.fill_rect", 1),
        ("cel.flood_fill", 1),
        ("cel.clear_rect", 2),
        ("cel.set_offset", 1),
        ("cel.move_selection", 2),
        ("cel.paint_pixels", 1),
        ("cel.paint_pixels_masked", 1),
        ("cel.stroke", 2),
        ("cel.paste_pixels", 2),
        ("cel.transform_selection", 1),
        ("canvas.crop_to_selection", 1),
        ("canvas.resize", 1),
        ("canvas.trim", 1),
        ("canvas.scale", 1),
        ("canvas.flip", 1),
        ("canvas.rotate", 1),
        ("cel.link", 1),
        ("cel.unlink", 1),
        ("palette.set", 1),
        ("palette.insert", 1),
        ("palette.remove", 1),
        ("palette.move", 1),
        ("palette.replace", 1),
        ("palette.set_meta", 1),
    ];

    /// Accepted wire version for `id`, if this build knows the command.
    pub fn version_for_id(id: &str) -> Option<u32> {
        Self::COMMAND_VERSIONS
            .iter()
            .find(|(command, _)| *command == id)
            .map(|(_, version)| *version)
    }

    /// Accepted wire version for this command, or `None` if the id is not
    /// registered (a programming error caught by encode/tests).
    pub fn command_version(&self) -> Option<u32> {
        Self::version_for_id(self.command_id())
    }

    /// Whether this build can decode `version` for `id`. The additive add
    /// commands and the v2 pixel commands also accept v1 so old replays keep
    /// working.
    pub fn accepts_version(id: &str, version: u32) -> bool {
        if Self::version_for_id(id) == Some(version) {
            return true;
        }
        version == 1
            && matches!(
                id,
                "layer.add"
                    | "layer.group_add"
                    | "frame.add"
                    | "cel.stroke"
                    | "cel.move_selection"
                    | "cel.clear_rect"
                    | "cel.paste_pixels"
            )
    }
}

/// What an applied edit changed, returned to the caller for render/UI
/// invalidation.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct CommandEffect {
    /// Bounding rect of changed pixels, if pixels changed.
    pub changed: Option<IRect>,
    /// Layers affected by the edit.
    pub layer_ids: Vec<LayerId>,
    /// Frames affected by the edit.
    pub frame_ids: Vec<FrameId>,
}

impl CommandEffect {
    /// A no-op effect.
    pub fn none() -> Self {
        CommandEffect::default()
    }
}
