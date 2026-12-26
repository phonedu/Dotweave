//! Apply/revert logic for [`Edit`] commands.
//!
//! Each edit captures an [`Inverse`] snapshot while applying; the inverse is
//! replayed to undo. Pixel edits snapshot the affected cel rect before/after;
//! structural edits snapshot whole entities (see `docs/ARCHITECTURE.md`
//!).

use std::collections::{BTreeMap, BTreeSet};

use crate::color::Color;
use crate::document::{
    validate_cel_offset, Cel, Document, Frame, Layer, Tag, TagDirection, MAX_FRAMES,
    MAX_FRAME_DURATION_MS, MAX_LAYERS, MIN_FRAME_DURATION_MS,
};
use crate::edit::{CommandEffect, Edit};
use crate::error::Error;
use crate::geom::{IRect, IVec2, Size2};
use crate::image::{grown_to_cover, Image, MAX_CEL_DIM, MAX_CEL_PIXELS};
use crate::palette::Palette;
use crate::selection::SelectionMask;
use crate::{CelId, FrameId, LayerId};

/// A record of one applied edit together with the data needed to revert it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EditRecord {
    /// The edit as dispatched.
    pub edit: Edit,
    /// Snapshot captured while applying `edit`; replaying it undoes the edit.
    pub inverse: Inverse,
}

/// The undo snapshot for one edit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Inverse {
    /// The edit made no change (revert is a no-op).
    Noop,
    /// The whole document was replaced by a canvas operation. Kept as a full
    /// snapshot because canvas size, every cel and every link group change
    /// together.
    DocumentReplaced { before: Box<Document> },
    /// A layer was added.
    LayerAdded { id: LayerId },
    /// A layer's metadata was changed.
    LayerUpdated { index: usize, before: Layer },
    /// A layer (and its cels) was removed; a group removal also lists its
    /// descendants. Pairs are sorted by original index.
    LayerRemoved {
        layers: Vec<(usize, Layer)>,
        cels: Vec<Cel>,
        order: Vec<LayerId>,
        /// Link groups emptied by this removal, moved out of the document so
        /// they are reclaimed with the history entry and counted in its size.
        links: BTreeMap<String, Image>,
    },
    /// A layer block was moved; `order` restores the exact pre-move stack.
    LayerReordered { order: Vec<LayerId> },
    /// A layer was re-parented under a group (or to the root).
    LayerGroupSet {
        id: LayerId,
        before: Option<LayerId>,
        order: Vec<LayerId>,
    },
    /// A group was dissolved; `order` restores the exact pre-dissolve stack.
    LayerUngrouped {
        group: Layer,
        index: usize,
        children: Vec<LayerId>,
        order: Vec<LayerId>,
    },
    /// A frame was added.
    FrameAdded { id: FrameId },
    /// A frame (and its cels/tags) was removed.
    FrameRemoved {
        index: usize,
        frame: Frame,
        cels: Vec<Cel>,
        /// Link groups emptied by this removal; see `LayerRemoved.links`.
        links: BTreeMap<String, Image>,
        /// Tags that referenced the removed frame, with original positions.
        tags: Vec<(usize, Tag)>,
    },
    /// A frame was moved.
    FrameReordered { from: usize, to: usize },
    /// A frame's duration changed.
    FrameDurationSet { id: FrameId, before: u32 },
    /// A tag was added.
    TagAdded { id: String },
    /// A tag was changed; `index` is its position in the tag list.
    TagUpdated { index: usize, before: Tag },
    /// A tag was removed; `index` is its original position.
    TagRemoved { index: usize, tag: Tag },
    /// Pixels in a cel rect were changed.
    CelRect {
        layer: LayerId,
        frame: FrameId,
        rect: IRect,
        existed_before: bool,
        before: Vec<u8>,
    },
    /// A cel offset was changed.
    CelOffset {
        layer: LayerId,
        frame: FrameId,
        existed_before: bool,
        before_offset: IVec2,
    },
    /// Painted pixels; only the changed rect (in the cel's pre-command image
    /// coordinates) is kept, plus enough geometry to undo a grow. This keeps a
    /// 1024² stroke from storing a 4 MiB snapshot.
    CelPainted {
        layer: LayerId,
        frame: FrameId,
        existed_before: bool,
        before_size: (u32, u32),
        before_offset: IVec2,
        rect: IRect,
        before_pixels: Vec<u8>,
    },
    /// A cel's whole image/offset was replaced; `before` is the old cel (or
    /// `None` when the command created it).
    CelImageSet {
        layer: LayerId,
        frame: FrameId,
        before: Option<Cel>,
    },
    /// A cel joined (or created) a link group.
    CelLinked {
        source: Option<Cel>,
        source_layer: LayerId,
        source_frame: FrameId,
        group: String,
        created: bool,
        target_layer: LayerId,
        target_frame: FrameId,
    },
    /// A cel left its link group.
    CelUnlinked { before: Cel, group_removed: bool },
    /// The palette was changed.
    PaletteSet { before: Palette },
}

impl Edit {
    /// Apply this edit to `doc`, returning its effect and the inverse snapshot.
    ///
    /// Validation is validate-then-apply: on error the document is unchanged.
    pub fn apply(&self, doc: &mut Document) -> Result<(CommandEffect, Inverse), Error> {
        match self {
            Edit::LayerAdd { id, name, index } => apply_layer_add(doc, id, name, index),
            Edit::LayerGroupAdd { id, name, index } => apply_layer_group_add(doc, id, name, index),
            Edit::LayerUpdate {
                id,
                name,
                visible,
                locked,
                opacity,
            } => apply_layer_update(doc, id, name, visible, locked, opacity),
            Edit::LayerSetColor { id, color } => apply_layer_set_color(doc, id, *color),
            Edit::LayerSetBlend { id, blend } => apply_layer_set_blend(doc, id, *blend),
            Edit::LayerDuplicate { id } => apply_layer_duplicate(doc, id),
            Edit::LayerRemove { id } => apply_layer_remove(doc, id),
            Edit::LayerReorder { id, index } => apply_layer_reorder(doc, id, *index),
            Edit::LayerReorderAfter { id, after } => apply_layer_reorder_after(doc, id, after),
            Edit::LayerSetGroup { id, group } => apply_layer_set_group(doc, id, group),
            Edit::LayerUngroup { id } => apply_layer_ungroup(doc, id),
            Edit::LayerMergeDown { id } => apply_layer_merge_down(doc, id),
            Edit::LayerFlatten {} => apply_layer_flatten(doc),
            Edit::FrameAdd {
                id,
                after,
                duplicate,
            } => apply_frame_add(doc, id, after, *duplicate),
            Edit::FrameRemove { id } => apply_frame_remove(doc, id),
            Edit::FrameReorder { id, index } => apply_frame_reorder(doc, id, *index),
            Edit::FrameReorderAfter { id, after } => apply_frame_reorder_after(doc, id, after),
            Edit::FrameSetDuration { id, duration_ms } => {
                apply_frame_set_duration(doc, id, *duration_ms)
            }
            Edit::TagAdd {
                id,
                name,
                from,
                to,
                color,
                direction,
            } => apply_tag_add(doc, id, name, from, to, *color, direction),
            Edit::TagUpdate {
                id,
                name,
                from,
                to,
                color,
                direction,
            } => apply_tag_update(doc, id, name, from, to, *color, direction),
            Edit::TagRemove { id } => apply_tag_remove(doc, id),
            Edit::CelSetPixels {
                layer,
                frame,
                rect,
                pixels,
            } => apply_cel_set_pixels(doc, layer, frame, rect, pixels),
            Edit::CelSetImage {
                layer,
                frame,
                offset,
                width,
                height,
                pixels,
            } => apply_cel_set_image(doc, layer, frame, *offset, *width, *height, pixels),
            Edit::CelFillRect {
                layer,
                frame,
                rect,
                color,
            } => apply_cel_fill_rect(doc, layer, frame, rect, *color),
            Edit::CelFloodFill {
                layer,
                frame,
                x,
                y,
                color,
                contiguous,
                tolerance,
            } => apply_cel_flood_fill(
                doc,
                layer,
                frame,
                *x,
                *y,
                *color,
                crate::fill::FillSpec {
                    contiguous: *contiguous,
                    tolerance: *tolerance,
                },
            ),
            Edit::CelClearRect {
                layer,
                frame,
                rect,
                selection,
            } => apply_cel_clear_rect(doc, layer, frame, rect, selection.as_ref()),
            Edit::CelSetOffset {
                layer,
                frame,
                offset,
            } => apply_cel_set_offset(doc, layer, frame, *offset),
            Edit::CelMoveSelection {
                layer,
                frame,
                rect,
                dx,
                dy,
                selection,
            } => apply_cel_move_selection(doc, layer, frame, rect, *dx, *dy, selection.as_ref()),
            Edit::CelPaintPixels {
                layer,
                frame,
                points,
                color,
            } => apply_cel_paint_pixels(doc, layer, frame, points, *color, None, None),
            Edit::CelPaintPixelsMasked {
                layer,
                frame,
                points,
                color,
                selection,
            } => apply_cel_paint_pixels(doc, layer, frame, points, *color, None, Some(selection)),
            Edit::CelStroke {
                layer,
                frame,
                points,
                color,
                brush,
                selection,
            } => apply_cel_stroke(doc, layer, frame, points, *color, brush, selection.as_ref()),
            Edit::CelPastePixels {
                layer,
                frame,
                rect,
                pixels,
                selection,
            } => apply_cel_paste_pixels(doc, layer, frame, rect, pixels, selection.as_ref()),
            Edit::CelTransformSelection {
                layer,
                frame,
                selection,
                target,
                flip_x,
                flip_y,
                quarter,
            } => apply_cel_transform_selection(
                doc, layer, frame, selection, target, *flip_x, *flip_y, *quarter,
            ),
            Edit::CanvasCropToSelection { selection } => apply_canvas_crop(doc, selection),
            Edit::CanvasResize {
                width,
                height,
                offset,
            } => apply_canvas_resize(doc, *width, *height, *offset),
            Edit::CanvasTrim { .. } => apply_canvas_trim(doc),
            Edit::CanvasScale {
                numerator,
                denominator,
            } => apply_canvas_scale(doc, *numerator, *denominator),
            Edit::CanvasFlip { horizontal } => apply_canvas_flip(doc, *horizontal),
            Edit::CanvasRotate { quarter } => apply_canvas_rotate(doc, *quarter),
            Edit::CelLink {
                layer,
                frame,
                target_layer,
                target_frame,
            } => apply_cel_link(doc, layer, frame, target_layer, target_frame),
            Edit::CelUnlink { layer, frame } => apply_cel_unlink(doc, layer, frame),
            Edit::PaletteSet { index, color } => apply_palette_set(doc, *index, *color),
            Edit::PaletteInsert { index, color } => apply_palette_insert(doc, *index, *color),
            Edit::PaletteRemove { index } => apply_palette_remove(doc, *index),
            Edit::PaletteMove { from, to } => apply_palette_move(doc, *from, *to),
            Edit::PaletteReplace { colors } => apply_palette_replace(doc, colors),
            Edit::PaletteSetMeta { name, columns } => {
                apply_palette_set_meta(doc, name.clone(), *columns)
            }
        }
    }
}

/// Replay an inverse snapshot to undo the corresponding edit.
pub fn apply_inverse(inverse: &Inverse, doc: &mut Document) -> Result<(), Error> {
    match inverse {
        Inverse::Noop => Ok(()),
        Inverse::DocumentReplaced { before } => {
            doc.restore_snapshot((**before).clone());
            Ok(())
        }
        Inverse::LayerAdded { id } => {
            doc.remove_layer(id)?;
            Ok(())
        }
        Inverse::LayerUpdated { index, before } => {
            doc.set_layer(*index, before.clone())?;
            Ok(())
        }
        Inverse::LayerRemoved {
            layers,
            cels,
            order,
            links,
        } => {
            // Insert with group cleared first: a child may precede its group in
            // the flat array. Re-link after every layer exists, then restore the
            // exact pre-removal order (group blocks may have moved during
            // normalization). Link groups must exist before their cels return.
            for (index, layer) in layers {
                doc.insert_layer(*index, layer.clone().with_group(None))?;
            }
            for (_, layer) in layers {
                if let Some(group) = layer.group() {
                    doc.set_layer_group(layer.id(), Some(group))?;
                }
            }
            for (group, image) in links {
                doc.add_link_group(group.clone(), image.clone())?;
            }
            for cel in cels {
                doc.add_cel(cel.clone())?;
            }
            doc.set_layer_order(order)?;
            Ok(())
        }
        Inverse::LayerReordered { order } => {
            doc.set_layer_order(order)?;
            Ok(())
        }
        Inverse::LayerGroupSet { id, before, order } => {
            doc.set_layer_group(id, before.as_deref())?;
            doc.set_layer_order(order)?;
            Ok(())
        }
        Inverse::LayerUngrouped {
            group,
            index,
            children,
            order,
        } => {
            doc.insert_layer(*index, group.clone())?;
            for child in children {
                doc.set_layer_group_deferred(child, Some(group.id()))?;
            }
            doc.normalize_group_blocks();
            doc.set_layer_order(order)?;
            Ok(())
        }
        Inverse::FrameAdded { id } => {
            doc.remove_frame(id)?;
            Ok(())
        }
        Inverse::FrameRemoved {
            index,
            frame,
            cels,
            links,
            tags,
        } => {
            doc.insert_frame(*index, frame.clone())?;
            for (tag_index, tag) in tags {
                doc.insert_tag(*tag_index, tag.clone())?;
            }
            for (group, image) in links {
                doc.add_link_group(group.clone(), image.clone())?;
            }
            for cel in cels {
                doc.add_cel(cel.clone())?;
            }
            Ok(())
        }
        Inverse::FrameReordered { from, to } => {
            doc.move_frame(*to, *from)?;
            Ok(())
        }
        Inverse::FrameDurationSet { id, before } => {
            doc.set_frame_duration(id, *before)?;
            Ok(())
        }
        Inverse::TagAdded { id } => {
            doc.remove_tag(id)?;
            Ok(())
        }
        Inverse::TagUpdated { index, before } => {
            doc.replace_tag(*index, before.clone())?;
            Ok(())
        }
        Inverse::TagRemoved { index, tag } => {
            doc.insert_tag(*index, tag.clone())?;
            Ok(())
        }
        Inverse::CelRect {
            layer,
            frame,
            rect,
            existed_before,
            before,
        } => {
            if *existed_before {
                doc.cel_image_mut(layer, frame)
                    .ok_or_else(|| {
                        Error::Internal(format!("cel ({layer}, {frame}) missing on revert"))
                    })?
                    .write_region(
                        rect.x as u32,
                        rect.y as u32,
                        rect.width,
                        rect.height,
                        before,
                    )?;
            } else {
                doc.remove_cel(layer, frame);
            }
            Ok(())
        }
        Inverse::CelOffset {
            layer,
            frame,
            existed_before,
            before_offset,
        } => {
            if *existed_before {
                let cel = doc.cel_mut(layer, frame).ok_or_else(|| {
                    Error::Internal(format!("cel ({layer}, {frame}) missing on revert"))
                })?;
                cel.set_offset(*before_offset);
            } else {
                doc.remove_cel(layer, frame);
            }
            Ok(())
        }
        Inverse::CelPainted {
            layer,
            frame,
            existed_before,
            before_size,
            before_offset,
            rect,
            before_pixels,
        } => {
            if *existed_before {
                let current_offset = doc
                    .cel(layer, frame)
                    .ok_or_else(|| {
                        Error::Internal(format!("cel ({layer}, {frame}) missing on revert"))
                    })?
                    .offset();
                let image = doc.cel_image_mut(layer, frame).ok_or_else(|| {
                    Error::Internal(format!("cel ({layer}, {frame}) missing on revert"))
                })?;
                restore_painted(
                    image,
                    current_offset,
                    *before_size,
                    *before_offset,
                    *rect,
                    before_pixels,
                )?;
                let delta = IVec2::new(
                    before_offset.x - current_offset.x,
                    before_offset.y - current_offset.y,
                );
                doc.shift_link_group_offsets(layer, frame, delta)?;
                doc.cel_mut(layer, frame)
                    .ok_or_else(|| {
                        Error::Internal(format!("cel ({layer}, {frame}) missing on revert"))
                    })?
                    .set_offset(*before_offset);
            } else {
                doc.remove_cel(layer, frame);
            }
            Ok(())
        }
        Inverse::CelImageSet {
            layer,
            frame,
            before,
        } => {
            doc.remove_cel(layer, frame);
            if let Some(before) = before {
                doc.add_cel(before.clone())?;
            }
            Ok(())
        }
        Inverse::CelLinked {
            source,
            source_layer,
            source_frame,
            group,
            created,
            target_layer,
            target_frame,
        } => {
            match source {
                Some(cel) => {
                    let index = doc.cel_index(cel.layer(), cel.frame()).ok_or_else(|| {
                        Error::Internal("linked cel missing on revert".to_string())
                    })?;
                    doc.set_cel(index, cel.clone())?;
                }
                None => {
                    doc.remove_cel(source_layer, source_frame);
                }
            }
            if *created {
                doc.dissolve_link_group(group, target_layer, target_frame)?;
            }
            Ok(())
        }
        Inverse::CelUnlinked {
            before,
            group_removed,
        } => {
            let index = doc
                .cel_index(before.layer(), before.frame())
                .ok_or_else(|| Error::Internal("unlinked cel missing on revert".to_string()))?;
            doc.restore_unlink(index, before.clone(), *group_removed)?;
            Ok(())
        }
        Inverse::PaletteSet { before } => {
            doc.set_palette(before.clone())?;
            Ok(())
        }
    }
}

/// Snapshot the pixels a paint/move will overwrite, in the cel's pre-command
/// image coordinates. Pixels outside the old image are not stored: those were
/// transparent and are removed by shrinking the image back on undo.
fn before_pixels_for(image: &Image, offset: IVec2, need: IRect) -> (IRect, Vec<u8>) {
    let x0 = (i64::from(need.x) - i64::from(offset.x)).max(0);
    let y0 = (i64::from(need.y) - i64::from(offset.y)).max(0);
    let x1 = (i64::from(need.x) + i64::from(need.width) - i64::from(offset.x))
        .min(i64::from(image.width()));
    let y1 = (i64::from(need.y) + i64::from(need.height) - i64::from(offset.y))
        .min(i64::from(image.height()));
    if x1 <= x0 || y1 <= y0 {
        return (IRect::new(0, 0, 0, 0), Vec::new());
    }
    let width = (x1 - x0) as u32;
    let height = (y1 - y0) as u32;
    let stride = image.width() as usize * 4;
    let mut pixels = Vec::with_capacity((width * height * 4) as usize);
    for y in y0..y1 {
        let start = y as usize * stride + x0 as usize * 4;
        let end = start + width as usize * 4;
        pixels.extend_from_slice(&image.data()[start..end]);
    }
    (IRect::new(x0 as i32, y0 as i32, width, height), pixels)
}

/// Undo a paint/move: put the old image content back at its old origin (grow
/// only adds transparent space), then restore the overwritten rect.
fn restore_painted(
    image: &mut Image,
    current_offset: IVec2,
    before_size: (u32, u32),
    before_offset: IVec2,
    rect: IRect,
    pixels: &[u8],
) -> Result<(), Error> {
    let current_size = (image.width(), image.height());
    if current_size != before_size || current_offset != before_offset {
        let dx = i64::from(before_offset.x) - i64::from(current_offset.x);
        let dy = i64::from(before_offset.y) - i64::from(current_offset.y);
        if dx < 0
            || dy < 0
            || dx as u64 + u64::from(before_size.0) > u64::from(current_size.0)
            || dy as u64 + u64::from(before_size.1) > u64::from(current_size.1)
        {
            return Err(Error::Internal(
                "cel origin moved unexpectedly on revert".to_string(),
            ));
        }
        let stride = current_size.0 as usize * 4;
        let mut data = Vec::with_capacity((before_size.0 * before_size.1 * 4) as usize);
        for y in 0..before_size.1 {
            let start = (dy as usize + y as usize) * stride + dx as usize * 4;
            let end = start + before_size.0 as usize * 4;
            data.extend_from_slice(&image.data()[start..end]);
        }
        *image = Image::new(before_size.0, before_size.1, data)?;
    }
    if rect.width > 0 && rect.height > 0 {
        image.write_region(
            rect.x as u32,
            rect.y as u32,
            rect.width,
            rect.height,
            pixels,
        )?;
    }
    Ok(())
}

fn resolve_new_id(
    prefix: &str,
    requested: &Option<String>,
    existing: &[String],
    doc: &Document,
    kind: &str,
) -> Result<String, Error> {
    let Some(id) = requested else {
        return Ok(next_id(prefix, existing, doc));
    };
    if existing.iter().any(|other| other == id) {
        return Err(Error::Conflict(format!("{kind} id {id} already exists")));
    }
    if doc.is_reserved_id(id) {
        return Err(Error::Conflict(format!("{kind} id {id} was used before")));
    }
    Ok(id.clone())
}

fn apply_layer_add(
    doc: &mut Document,
    requested_id: &Option<String>,
    name: &Option<String>,
    index: &Option<usize>,
) -> Result<(CommandEffect, Inverse), Error> {
    if doc.layers().len() >= MAX_LAYERS {
        return Err(Error::InvalidArgument(format!(
            "layer count would exceed {MAX_LAYERS}"
        )));
    }
    let ids: Vec<String> = doc.layers().iter().map(|l| l.id().clone()).collect();
    let id = resolve_new_id("L", requested_id, &ids, doc, "layer")?;
    let layer_name = name.clone().unwrap_or_else(|| {
        if requested_id.is_some() {
            id.clone()
        } else {
            format!("Layer {}", id.trim_start_matches('L'))
        }
    });
    let layer = Layer::new(id.clone(), layer_name)?;
    let idx = index.unwrap_or(doc.layers().len());
    doc.insert_layer(idx, layer)?;
    let effect = CommandEffect {
        changed: None,
        layer_ids: vec![id.clone()],
        frame_ids: Vec::new(),
    };
    Ok((effect, Inverse::LayerAdded { id }))
}

fn apply_layer_group_add(
    doc: &mut Document,
    requested_id: &Option<String>,
    name: &Option<String>,
    index: &Option<usize>,
) -> Result<(CommandEffect, Inverse), Error> {
    if doc.layers().len() >= MAX_LAYERS {
        return Err(Error::InvalidArgument(format!(
            "layer count would exceed {MAX_LAYERS}"
        )));
    }
    let ids: Vec<String> = doc.layers().iter().map(|l| l.id().clone()).collect();
    let id = resolve_new_id("G", requested_id, &ids, doc, "group")?;
    let group_name = name.clone().unwrap_or_else(|| {
        if requested_id.is_some() {
            id.clone()
        } else {
            format!("组 {}", id.trim_start_matches('G'))
        }
    });
    let group = Layer::new_group(id.clone(), group_name)?;
    let idx = index.unwrap_or(doc.layers().len());
    doc.insert_layer(idx, group)?;
    let effect = CommandEffect {
        changed: None,
        layer_ids: vec![id.clone()],
        frame_ids: Vec::new(),
    };
    Ok((effect, Inverse::LayerAdded { id }))
}

#[allow(clippy::too_many_arguments)]
fn apply_layer_update(
    doc: &mut Document,
    id: &LayerId,
    name: &Option<String>,
    visible: &Option<bool>,
    locked: &Option<bool>,
    opacity: &Option<u8>,
) -> Result<(CommandEffect, Inverse), Error> {
    let index = doc
        .layer_index(id)
        .ok_or_else(|| Error::NotFound(format!("layer {id} does not exist")))?;
    let before = doc.layers()[index].clone();
    let mut updated = before.clone();
    if let Some(n) = name {
        updated = updated.with_name(n.clone());
    }
    if let Some(v) = visible {
        updated = updated.with_visible(*v);
    }
    if let Some(l) = locked {
        updated = updated.with_locked(*l);
    }
    if let Some(o) = opacity {
        updated = updated.with_opacity(*o);
    }
    doc.set_layer(index, updated)?;
    let effect = CommandEffect {
        changed: None,
        layer_ids: vec![id.clone()],
        frame_ids: Vec::new(),
    };
    Ok((effect, Inverse::LayerUpdated { index, before }))
}

fn apply_layer_set_color(
    doc: &mut Document,
    id: &LayerId,
    color: Option<u8>,
) -> Result<(CommandEffect, Inverse), Error> {
    let index = doc
        .layer_index(id)
        .ok_or_else(|| Error::NotFound(format!("layer {id} does not exist")))?;
    let before = doc.layers()[index].clone();
    if before.color() == color {
        return Ok((CommandEffect::none(), Inverse::Noop));
    }
    doc.set_layer_color(id, color)?;
    let effect = CommandEffect {
        changed: None,
        layer_ids: vec![id.clone()],
        frame_ids: Vec::new(),
    };
    Ok((effect, Inverse::LayerUpdated { index, before }))
}

fn apply_layer_set_blend(
    doc: &mut Document,
    id: &LayerId,
    blend: crate::blend::BlendMode,
) -> Result<(CommandEffect, Inverse), Error> {
    let index = doc
        .layer_index(id)
        .ok_or_else(|| Error::NotFound(format!("layer {id} does not exist")))?;
    let before = doc.layers()[index].clone();
    if before.blend() == blend {
        return Ok((CommandEffect::none(), Inverse::Noop));
    }
    doc.set_layer_blend(id, blend)?;
    let effect = CommandEffect {
        changed: None,
        layer_ids: vec![id.clone()],
        frame_ids: Vec::new(),
    };
    Ok((effect, Inverse::LayerUpdated { index, before }))
}

fn apply_layer_duplicate(
    doc: &mut Document,
    id: &LayerId,
) -> Result<(CommandEffect, Inverse), Error> {
    if doc.layers().len() >= MAX_LAYERS {
        return Err(Error::InvalidArgument(format!(
            "layer count would exceed {MAX_LAYERS}"
        )));
    }
    let index = doc
        .layer_index(id)
        .ok_or_else(|| Error::NotFound(format!("layer {id} does not exist")))?;
    let source = doc.layers()[index].clone();
    if source.is_group() {
        return Err(Error::InvalidArgument(
            "duplicating a group is not supported yet".to_string(),
        ));
    }
    let layer_ids: Vec<String> = doc.layers().iter().map(|l| l.id().clone()).collect();
    let new_id = next_id("L", &layer_ids, doc);
    let duplicate = Layer::new(new_id.clone(), format!("{} 副本", source.name()))?
        .with_visible(source.visible())
        .with_locked(source.locked())
        .with_opacity(source.opacity())
        .with_color(source.color())
        .with_blend(source.blend())
        .with_group(source.group().cloned());
    doc.insert_layer(index + 1, duplicate)?;

    let mut cel_ids: Vec<String> = doc.cels().iter().map(|c| c.id().clone()).collect();
    let mut frame_ids = Vec::new();
    let all_frames: Vec<String> = doc
        .frames()
        .iter()
        .map(|frame| frame.id().clone())
        .collect();
    for frame_id in all_frames {
        let Some(source_cel) = doc.cel(id, &frame_id).cloned() else {
            continue;
        };
        let Some(image) = doc.cel_image(id, &frame_id).cloned() else {
            continue;
        };
        let cel_id = next_id("C", &cel_ids, doc);
        cel_ids.push(cel_id.clone());
        let cel = Cel::new(cel_id, new_id.clone(), frame_id.clone(), image)?
            .with_offset(source_cel.offset());
        if let Err(error) = doc.add_cel(cel) {
            // Roll back the duplicate layer and any cels already added.
            let _ = doc.remove_layer(&new_id);
            return Err(error);
        }
        frame_ids.push(frame_id);
    }

    let effect = CommandEffect {
        changed: None,
        layer_ids: vec![new_id.clone()],
        frame_ids,
    };
    Ok((effect, Inverse::LayerAdded { id: new_id }))
}

fn apply_layer_remove(doc: &mut Document, id: &LayerId) -> Result<(CommandEffect, Inverse), Error> {
    if doc.layer(id).is_none() {
        return Err(Error::NotFound(format!("layer {id} does not exist")));
    }
    if doc.layers().len() <= 1 {
        return Err(Error::InvalidArgument(
            "cannot remove the last layer".to_string(),
        ));
    }
    let order = doc.layer_order();
    let (layers, cels) = doc.remove_layer(id)?;
    let links = doc.prune_empty_link_groups();
    if doc.layers().is_empty() {
        // Roll back atomically: insert with parent links cleared first (a
        // child may precede its group in the flat array), then re-link, then
        // restore links, cels and the exact order that belonged to the removed
        // layers.
        for (index, layer) in &layers {
            doc.insert_layer(*index, layer.clone().with_group(None))?;
        }
        for (_, layer) in &layers {
            if let Some(group) = layer.group() {
                doc.set_layer_group(layer.id(), Some(group))?;
            }
        }
        for (group, image) in &links {
            doc.add_link_group(group.clone(), image.clone())?;
        }
        for cel in &cels {
            doc.add_cel(cel.clone())?;
        }
        doc.set_layer_order(&order)?;
        return Err(Error::InvalidArgument(
            "cannot remove the last layer".to_string(),
        ));
    }
    let layer_ids: Vec<LayerId> = layers.iter().map(|(_, layer)| layer.id().clone()).collect();
    let mut frame_ids: Vec<FrameId> = cels.iter().map(|c| c.frame().clone()).collect();
    frame_ids.dedup();
    let effect = CommandEffect {
        changed: None,
        layer_ids,
        frame_ids,
    };
    Ok((
        effect,
        Inverse::LayerRemoved {
            layers,
            cels,
            order,
            links,
        },
    ))
}

fn apply_layer_reorder(
    doc: &mut Document,
    id: &LayerId,
    index: usize,
) -> Result<(CommandEffect, Inverse), Error> {
    let from = doc
        .layer_index(id)
        .ok_or_else(|| Error::NotFound(format!("layer {id} does not exist")))?;
    if index >= doc.layers().len() {
        return Err(Error::OutOfBounds(format!(
            "layer index {index} out of range (len {})",
            doc.layers().len()
        )));
    }
    if from == index {
        return Ok((CommandEffect::none(), Inverse::Noop));
    }
    let order = doc.layer_order();
    doc.move_layer(from, index)?;
    if doc.layer_order() == order {
        // Normalization pulled the block back to the same place (e.g. moving a
        // child to the group-row slot). Do not spend an undo step on a no-op.
        return Ok((CommandEffect::none(), Inverse::Noop));
    }
    let effect = CommandEffect {
        changed: None,
        layer_ids: vec![id.clone()],
        frame_ids: Vec::new(),
    };
    Ok((effect, Inverse::LayerReordered { order }))
}

fn apply_layer_reorder_after(
    doc: &mut Document,
    id: &LayerId,
    anchor_id: &str,
) -> Result<(CommandEffect, Inverse), Error> {
    if anchor_id == id {
        return Err(Error::InvalidArgument(
            "a layer cannot be placed after itself".to_string(),
        ));
    }
    let from = doc
        .layer_index(id)
        .ok_or_else(|| Error::NotFound(format!("layer {id} does not exist")))?;
    let anchor = doc
        .layer(anchor_id)
        .ok_or_else(|| Error::NotFound(format!("layer {anchor_id} does not exist")))?;
    let moving = doc
        .layer(id)
        .ok_or_else(|| Error::Internal("moving layer missing".to_string()))?;
    if anchor.group() != moving.group() {
        return Err(Error::InvalidArgument(
            "anchor must be a sibling of the moved layer".to_string(),
        ));
    }
    let anchor_pos = doc
        .layer_index(anchor_id)
        .ok_or_else(|| Error::Internal("anchor layer index missing".to_string()))?;
    let index = anchor_pos + usize::from(from > anchor_pos);
    apply_layer_reorder(doc, id, index)
}

fn apply_layer_set_group(
    doc: &mut Document,
    id: &LayerId,
    group: &Option<LayerId>,
) -> Result<(CommandEffect, Inverse), Error> {
    let before = doc
        .layer(id)
        .ok_or_else(|| Error::NotFound(format!("layer {id} does not exist")))?
        .group()
        .cloned();
    if before == *group {
        return Ok((CommandEffect::none(), Inverse::Noop));
    }
    let order = doc.layer_order();
    doc.set_layer_group(id, group.as_deref())?;
    let effect = CommandEffect {
        changed: None,
        layer_ids: vec![id.clone()],
        frame_ids: Vec::new(),
    };
    Ok((
        effect,
        Inverse::LayerGroupSet {
            id: id.clone(),
            before,
            order,
        },
    ))
}

fn apply_layer_ungroup(
    doc: &mut Document,
    id: &LayerId,
) -> Result<(CommandEffect, Inverse), Error> {
    let (index, group, children, order) = doc.detach_group(id)?;
    let mut layer_ids = children.clone();
    layer_ids.push(group.id().clone());
    // Promoted children keep their own subtrees; list those descendants too so
    // invalidators that repaint per `layer_ids` cannot miss a nested group.
    let mut pending = children.clone();
    while let Some(parent) = pending.pop() {
        for layer in doc.layers() {
            if layer.group().is_some_and(|group| group == &parent) {
                layer_ids.push(layer.id().clone());
                pending.push(layer.id().clone());
            }
        }
    }
    let effect = CommandEffect {
        changed: None,
        layer_ids,
        frame_ids: Vec::new(),
    };
    Ok((
        effect,
        Inverse::LayerUngrouped {
            group,
            index,
            children,
            order,
        },
    ))
}

fn apply_layer_merge_down(
    doc: &mut Document,
    id: &LayerId,
) -> Result<(CommandEffect, Inverse), Error> {
    let before = doc.clone();
    let index = doc
        .layer_index(id)
        .ok_or_else(|| Error::NotFound(format!("layer {id} does not exist")))?;
    if index == 0 {
        return Err(Error::InvalidArgument(
            "the bottom layer has nothing to merge into".to_string(),
        ));
    }
    let upper_id = doc.layers()[index].id().clone();
    let lower_id = doc.layers()[index - 1].id().clone();
    let upper = doc.layers()[index].clone();
    let lower = doc.layers()[index - 1].clone();
    if upper.is_group() || lower.is_group() {
        return Err(Error::InvalidArgument(
            "merge down does not accept layer groups".to_string(),
        ));
    }
    if upper.group() != lower.group() {
        return Err(Error::InvalidArgument(
            "merge down requires the same parent".to_string(),
        ));
    }
    if !upper.visible() || !lower.visible() {
        return Err(Error::InvalidArgument(
            "show both layers before merging".to_string(),
        ));
    }
    if upper.locked() || lower.locked() {
        return Err(Error::LayerLocked(
            "unlock both layers before merging".to_string(),
        ));
    }
    // Linked cels are shared across layers/frames; baking pixels into the
    // lower layer would silently break the link for unrelated frames.
    let linked = before.cels().iter().any(|cel| {
        (cel.layer() == &lower_id || cel.layer() == &upper_id) && cel.link_group().is_some()
    });
    if linked {
        return Err(Error::InvalidArgument(
            "unlink the cels of both layers before merging".to_string(),
        ));
    }

    let canvas = before.canvas();
    let rect = IRect::new(0, 0, canvas.width, canvas.height);
    let mut frame_ids = Vec::new();
    let result = (|| -> Result<(), Error> {
        for frame in before.frames() {
            let frame_id = frame.id();
            if before.cel(&lower_id, frame_id).is_none()
                && before.cel(&upper_id, frame_id).is_none()
            {
                continue;
            }
            let image = crate::composite::compose_layers(
                &before,
                frame_id,
                rect,
                &[lower_id.as_str(), upper_id.as_str()],
            )?;
            Edit::CelSetImage {
                layer: lower_id.clone(),
                frame: frame_id.clone(),
                offset: IVec2::ZERO,
                width: canvas.width,
                height: canvas.height,
                pixels: image.data().to_vec(),
            }
            .apply(doc)?;
            frame_ids.push(frame_id.clone());
        }
        if lower.opacity() != 255 {
            Edit::LayerUpdate {
                id: lower_id.clone(),
                name: None,
                visible: None,
                locked: None,
                opacity: Some(255),
            }
            .apply(doc)?;
        }
        if lower.blend() != crate::blend::BlendMode::Normal {
            Edit::LayerSetBlend {
                id: lower_id.clone(),
                blend: crate::blend::BlendMode::Normal,
            }
            .apply(doc)?;
        }
        Edit::LayerRemove {
            id: upper_id.clone(),
        }
        .apply(doc)?;
        Ok(())
    })();
    if let Err(error) = result {
        doc.restore_snapshot(before);
        return Err(error);
    }
    let effect = CommandEffect {
        changed: Some(rect),
        layer_ids: vec![lower_id, upper_id],
        frame_ids,
    };
    Ok((
        effect,
        Inverse::DocumentReplaced {
            before: Box::new(before),
        },
    ))
}

fn apply_layer_flatten(doc: &mut Document) -> Result<(CommandEffect, Inverse), Error> {
    // The immutable snapshot is both the compose source (so group-buffer rules
    // see the original hierarchy) and the undo/rollback record.
    let before = doc.clone();
    if before.layers().len() < 2 {
        return Err(Error::InvalidArgument(
            "flatten needs at least two layers".to_string(),
        ));
    }
    if !before.layers().iter().any(|layer| {
        before
            .layer_effective(layer.id())
            .is_some_and(|(visible, _)| visible)
    }) {
        return Err(Error::InvalidArgument(
            "show at least one layer before flattening".to_string(),
        ));
    }
    let canvas = before.canvas();
    let rect = IRect::new(0, 0, canvas.width, canvas.height);
    // At the layer cap, free one slot by removing a childless layer (a leaf or
    // an empty group), never a populated group subtree.
    let pre_remove = if before.layers().len() >= MAX_LAYERS {
        let leaf = before.layers().iter().find(|layer| {
            !before
                .layers()
                .iter()
                .any(|child| child.group() == Some(layer.id()))
        });
        Some(leaf.map(|layer| layer.id().clone()).ok_or_else(|| {
            Error::InvalidArgument("could not free a layer slot for flatten".to_string())
        })?)
    } else {
        None
    };

    // Frames are composed one at a time so a multi-frame flatten does not hold
    // every composed image in memory at once.
    let result = (|| -> Result<(Vec<LayerId>, Vec<FrameId>), Error> {
        let mut layer_ids: Vec<LayerId> = before.layers().iter().map(|l| l.id().clone()).collect();
        if let Some(id) = pre_remove {
            Edit::LayerRemove { id }.apply(doc)?;
        }
        let added = Edit::LayerAdd {
            id: None,
            name: Some("拼合图层".to_string()),
            index: Some(0),
        }
        .apply(doc)?
        .0;
        let new_id = added
            .layer_ids
            .first()
            .cloned()
            .ok_or_else(|| Error::Internal("flatten layer add returned no id".to_string()))?;
        layer_ids.push(new_id.clone());
        let mut frame_ids = Vec::new();
        for frame in before.frames() {
            let frame_id = frame.id();
            let image = crate::composite::compose_frame(&before, frame_id, rect, false)?;
            if image
                .data()
                .as_chunks::<4>()
                .0
                .iter()
                .all(|pixel| pixel[3] == 0)
            {
                continue;
            }
            Edit::CelSetImage {
                layer: new_id.clone(),
                frame: frame_id.clone(),
                offset: IVec2::ZERO,
                width: canvas.width,
                height: canvas.height,
                pixels: image.data().to_vec(),
            }
            .apply(doc)?;
            frame_ids.push(frame_id.clone());
        }
        let roots: Vec<LayerId> = doc
            .layers()
            .iter()
            .filter(|layer| layer.group().is_none() && layer.id() != &new_id)
            .map(|layer| layer.id().clone())
            .collect();
        for id in roots {
            Edit::LayerRemove { id }.apply(doc)?;
        }
        Ok((layer_ids, frame_ids))
    })();
    match result {
        Ok((layer_ids, frame_ids)) => Ok((
            CommandEffect {
                changed: Some(rect),
                layer_ids,
                frame_ids,
            },
            Inverse::DocumentReplaced {
                before: Box::new(before),
            },
        )),
        Err(error) => {
            doc.restore_snapshot(before);
            Err(error)
        }
    }
}

fn apply_frame_add(
    doc: &mut Document,
    requested_id: &Option<FrameId>,
    after: &Option<FrameId>,
    duplicate: bool,
) -> Result<(CommandEffect, Inverse), Error> {
    if doc.frames().len() >= MAX_FRAMES {
        return Err(Error::InvalidArgument(format!(
            "frame count would exceed {MAX_FRAMES}"
        )));
    }
    // Insert position + the frame whose cels are duplicated (when `duplicate`).
    let (insert_index, reference) = match after {
        Some(after_id) => {
            let i = doc
                .frame_index(after_id)
                .ok_or_else(|| Error::NotFound(format!("frame {after_id} does not exist")))?;
            (i + 1, Some(after_id.clone()))
        }
        None => {
            let len = doc.frames().len();
            (len, doc.frames().last().map(|f| f.id().clone()))
        }
    };

    let ids: Vec<String> = doc.frames().iter().map(|f| f.id().clone()).collect();
    let new_id = resolve_new_id("F", requested_id, &ids, doc, "frame")?;
    let frame = Frame::new(new_id.clone())?;
    doc.insert_frame(insert_index, frame)?;

    let mut layer_ids: Vec<LayerId> = Vec::new();
    if duplicate {
        if let Some(reference_id) = reference {
            let cels: Vec<Cel> = doc
                .cels()
                .iter()
                .filter(|c| c.frame().as_str() == reference_id.as_str())
                .cloned()
                .collect();
            let mut cel_ids: Vec<CelId> = doc.cels().iter().map(|c| c.id().clone()).collect();
            for src in cels {
                let cel_id = next_id("C", &cel_ids, doc);
                // Duplicating a linked cel creates an independent copy of the
                // shared pixels (new frames do not join the old link group).
                let image = doc
                    .cel_image(src.layer(), src.frame())
                    .ok_or_else(|| {
                        Error::Internal(format!(
                            "cel ({}, {}) missing while duplicating",
                            src.layer(),
                            src.frame()
                        ))
                    })?
                    .clone();
                let cel = Cel::new(cel_id.clone(), src.layer().clone(), new_id.clone(), image)?
                    .with_offset(src.offset());
                doc.add_cel(cel)?;
                // The next iteration must not reuse this id.
                cel_ids.push(cel_id);
                layer_ids.push(src.layer().clone());
            }
        }
    }

    let effect = CommandEffect {
        changed: None,
        layer_ids,
        frame_ids: vec![new_id.clone()],
    };
    Ok((effect, Inverse::FrameAdded { id: new_id }))
}

fn apply_frame_remove(doc: &mut Document, id: &FrameId) -> Result<(CommandEffect, Inverse), Error> {
    if doc.frame(id).is_none() {
        return Err(Error::NotFound(format!("frame {id} does not exist")));
    }
    if doc.frames().len() <= 1 {
        return Err(Error::InvalidArgument(
            "cannot remove the last frame".to_string(),
        ));
    }
    let (index, frame, cels, tags) = doc.remove_frame(id)?;
    let links = doc.prune_empty_link_groups();
    let mut layer_ids: Vec<LayerId> = cels.iter().map(|c| c.layer().clone()).collect();
    layer_ids.dedup();
    let effect = CommandEffect {
        changed: None,
        layer_ids,
        frame_ids: vec![id.clone()],
    };
    Ok((
        effect,
        Inverse::FrameRemoved {
            index,
            frame,
            cels,
            links,
            tags,
        },
    ))
}

fn apply_frame_reorder(
    doc: &mut Document,
    id: &FrameId,
    index: usize,
) -> Result<(CommandEffect, Inverse), Error> {
    let from = doc
        .frame_index(id)
        .ok_or_else(|| Error::NotFound(format!("frame {id} does not exist")))?;
    if index >= doc.frames().len() {
        return Err(Error::OutOfBounds(format!(
            "frame index {index} out of range (len {})",
            doc.frames().len()
        )));
    }
    if from == index {
        return Ok((CommandEffect::none(), Inverse::Noop));
    }
    doc.move_frame(from, index)?;
    let effect = CommandEffect {
        changed: None,
        layer_ids: Vec::new(),
        frame_ids: vec![id.clone()],
    };
    Ok((effect, Inverse::FrameReordered { from, to: index }))
}

fn apply_frame_reorder_after(
    doc: &mut Document,
    id: &FrameId,
    anchor_id: &str,
) -> Result<(CommandEffect, Inverse), Error> {
    if anchor_id == id {
        return Err(Error::InvalidArgument(
            "a frame cannot be placed after itself".to_string(),
        ));
    }
    let from = doc
        .frame_index(id)
        .ok_or_else(|| Error::NotFound(format!("frame {id} does not exist")))?;
    let anchor_pos = doc
        .frame_index(anchor_id)
        .ok_or_else(|| Error::NotFound(format!("frame {anchor_id} does not exist")))?;
    let index = anchor_pos + usize::from(from > anchor_pos);
    apply_frame_reorder(doc, id, index)
}

fn apply_frame_set_duration(
    doc: &mut Document,
    id: &FrameId,
    duration_ms: u32,
) -> Result<(CommandEffect, Inverse), Error> {
    let frame = doc
        .frame(id)
        .ok_or_else(|| Error::NotFound(format!("frame {id} does not exist")))?;
    if !(MIN_FRAME_DURATION_MS..=MAX_FRAME_DURATION_MS).contains(&duration_ms) {
        return Err(Error::InvalidArgument(format!(
            "frame duration {duration_ms} ms out of range ({MIN_FRAME_DURATION_MS}..={MAX_FRAME_DURATION_MS})"
        )));
    }
    let before = frame.duration_ms();
    if before == duration_ms {
        return Ok((CommandEffect::none(), Inverse::Noop));
    }
    doc.set_frame_duration(id, duration_ms)?;
    let effect = CommandEffect {
        changed: None,
        layer_ids: Vec::new(),
        frame_ids: vec![id.clone()],
    };
    Ok((
        effect,
        Inverse::FrameDurationSet {
            id: id.clone(),
            before,
        },
    ))
}

/// Validate the shared preconditions for cel edits that target `(layer, frame)`.
/// Order follows the spec: layer exists → frame exists → layer not locked.
fn validate_cel_target(doc: &Document, layer: &str, frame: &str) -> Result<(), Error> {
    let target = doc
        .layer(layer)
        .ok_or_else(|| Error::NotFound(format!("layer {layer} does not exist")))?;
    if doc.frame(frame).is_none() {
        return Err(Error::NotFound(format!("frame {frame} does not exist")));
    }
    if target.locked() {
        return Err(Error::LayerLocked(format!("layer {layer} is locked")));
    }
    Ok(())
}

/// Validate that a rect lies within the canvas and has a positive size.
fn validate_rect(rect: &IRect, canvas: Size2) -> Result<(), Error> {
    let x = rect.x as i64;
    let y = rect.y as i64;
    let w = rect.width as i64;
    let h = rect.height as i64;
    if x < 0 || y < 0 || x + w > canvas.width as i64 || y + h > canvas.height as i64 {
        return Err(Error::OutOfBounds(format!(
            "rect ({}, {}; {}x{}) outside canvas {}x{}",
            rect.x, rect.y, rect.width, rect.height, canvas.width, canvas.height
        )));
    }
    if rect.width == 0 || rect.height == 0 {
        return Err(Error::InvalidArgument(format!(
            "rect must have positive size (got {}x{})",
            rect.width, rect.height
        )));
    }
    Ok(())
}

/// Lazily create the cel for `(layer, frame)` if it does not exist, returning
/// `true` when a cel was created (i.e. it did not exist before).
fn ensure_cel(doc: &mut Document, layer: &str, frame: &str) -> Result<bool, Error> {
    if doc.cel(layer, frame).is_some() {
        return Ok(false);
    }
    let ids: Vec<String> = doc.cels().iter().map(|c| c.id().clone()).collect();
    let cel_id = next_id("C", &ids, doc);
    let canvas = doc.canvas();
    let image = Image::transparent(canvas.width, canvas.height)?;
    let cel = Cel::new(cel_id, layer.to_string(), frame.to_string(), image)?;
    doc.add_cel(cel)?;
    Ok(true)
}

/// Snapshot the pixels of a cel rect before mutation. `existed_before == false`
/// yields an empty vector (revert removes the cel instead of restoring bytes).
fn snapshot_rect(
    doc: &Document,
    layer: &str,
    frame: &str,
    rect: &IRect,
    existed_before: bool,
) -> Result<Vec<u8>, Error> {
    if !existed_before {
        return Ok(Vec::new());
    }
    doc.cel_image(layer, frame)
        .ok_or_else(|| Error::Internal(format!("cel ({layer}, {frame}) missing")))?
        .read_region(rect.x as u32, rect.y as u32, rect.width, rect.height)
}
/// Bounds that a rect must lie within for `(layer, frame)`: the cel image when
/// it exists (images are free-sized), otherwise the canvas, because
/// [`ensure_cel`] will create a canvas-sized image.
/// Clamp a canvas-space rect to the canvas, returning `None` when empty.
fn clamp_rect_to_canvas(rect: &IRect, canvas: Size2) -> Option<IRect> {
    let x0 = i64::from(rect.x).max(0);
    let y0 = i64::from(rect.y).max(0);
    let x1 = (i64::from(rect.x) + i64::from(rect.width)).min(i64::from(canvas.width));
    let y1 = (i64::from(rect.y) + i64::from(rect.height)).min(i64::from(canvas.height));
    if x1 <= x0 || y1 <= y0 {
        return None;
    }
    Some(IRect::new(
        x0 as i32,
        y0 as i32,
        (x1 - x0) as u32,
        (y1 - y0) as u32,
    ))
}

/// Smallest rect covering both inputs (canvas coordinates, may extend past
/// the canvas).
fn rect_union(a: IRect, b: IRect) -> IRect {
    let x0 = a.x.min(b.x);
    let y0 = a.y.min(b.y);
    let x1 = (i64::from(a.x) + i64::from(a.width)).max(i64::from(b.x) + i64::from(b.width));
    let y1 = (i64::from(a.y) + i64::from(a.height)).max(i64::from(b.y) + i64::from(b.height));
    IRect::new(
        x0,
        y0,
        (x1 - i64::from(x0)) as u32,
        (y1 - i64::from(y0)) as u32,
    )
}

/// Apply [`Edit::CelMoveSelection`].
fn apply_cel_move_selection(
    doc: &mut Document,
    layer: &LayerId,
    frame: &FrameId,
    rect: &IRect,
    dx: i32,
    dy: i32,
    selection: Option<&SelectionMask>,
) -> Result<(CommandEffect, Inverse), Error> {
    validate_cel_target(doc, layer, frame)?;
    if dx == 0 && dy == 0 {
        return Ok((CommandEffect::none(), Inverse::Noop));
    }
    if i64::from(dx).abs() > 4096 || i64::from(dy).abs() > 4096 {
        return Err(Error::InvalidArgument(format!(
            "selection move ({dx}, {dy}) is out of range"
        )));
    }
    if let Some(mask) = selection {
        mask.validate()?;
        if mask.bounds() != *rect {
            return Err(Error::InvalidArgument(format!(
                "move selection bounds {:?} != rect {:?}",
                mask.bounds(),
                rect
            )));
        }
        if mask.is_empty() {
            return Ok((CommandEffect::none(), Inverse::Noop));
        }
    }
    let Some(sel) = clamp_rect_to_canvas(rect, doc.canvas()) else {
        return Ok((CommandEffect::none(), Inverse::Noop));
    };
    let Some(cel) = doc.cel(layer, frame) else {
        // Nothing to move on a layer without a cel; the selection is empty.
        return Ok((CommandEffect::none(), Inverse::Noop));
    };
    let before_image = doc
        .cel_image(layer, frame)
        .ok_or_else(|| Error::Internal(format!("cel ({layer}, {frame}) missing")))?
        .clone();
    let before_offset = cel.offset();
    let offset = before_offset;

    // Snapshot the selected content first, so overlapping moves do not smear.
    let mut moving: Vec<(i32, i32, i32, i32, Color)> =
        Vec::with_capacity((sel.width as usize) * (sel.height as usize));
    for y in sel.y..sel.y + sel.height as i32 {
        for x in sel.x..sel.x + sel.width as i32 {
            if selection.is_some_and(|mask| !mask.contains(x, y)) {
                continue;
            }
            let ix = i64::from(x) - i64::from(offset.x);
            let iy = i64::from(y) - i64::from(offset.y);
            let color = if ix >= 0 && iy >= 0 {
                before_image
                    .get_pixel(ix as u32, iy as u32)
                    .unwrap_or(Color::TRANSPARENT)
            } else {
                Color::TRANSPARENT
            };
            moving.push((x, y, x + dx, y + dy, color));
        }
    }
    if moving.is_empty() {
        return Ok((CommandEffect::none(), Inverse::Noop));
    }

    let dest = IRect::new(sel.x + dx, sel.y + dy, sel.width, sel.height);
    let needed = rect_union(sel, dest);
    let before_size = (before_image.width(), before_image.height());
    let (before_rect, before_pixels) = before_pixels_for(&before_image, before_offset, needed);
    if let Some((image, new_offset)) = grown_to_cover(&before_image, before_offset, needed)? {
        let old_offset = doc
            .cel(layer, frame)
            .ok_or_else(|| Error::Internal(format!("cel ({layer}, {frame}) missing after grow")))?
            .offset();
        doc.set_cel_image(layer, frame, image)?;
        let delta = IVec2::new(new_offset.x - old_offset.x, new_offset.y - old_offset.y);
        doc.shift_link_group_offsets(layer, frame, delta)?;
        doc.cel_mut(layer, frame)
            .ok_or_else(|| Error::Internal(format!("cel ({layer}, {frame}) missing after grow")))?
            .set_offset(new_offset);
    }

    let offset = doc
        .cel(layer, frame)
        .ok_or_else(|| Error::Internal(format!("cel ({layer}, {frame}) missing after move")))?
        .offset();
    let image = doc
        .cel_image_mut(layer, frame)
        .ok_or_else(|| Error::Internal(format!("cel ({layer}, {frame}) missing after move")))?;
    for &(x, y, _, _, _) in &moving {
        let ix = x - offset.x;
        let iy = y - offset.y;
        if ix >= 0 && iy >= 0 {
            image.set_pixel(ix as u32, iy as u32, Color::TRANSPARENT)?;
        }
    }
    for &(_, _, dest_x, dest_y, color) in &moving {
        let ix = dest_x - offset.x;
        let iy = dest_y - offset.y;
        image.set_pixel(ix as u32, iy as u32, color)?;
    }

    let effect = CommandEffect {
        changed: Some(needed),
        layer_ids: vec![layer.clone()],
        frame_ids: vec![frame.clone()],
    };
    Ok((
        effect,
        Inverse::CelPainted {
            layer: layer.clone(),
            frame: frame.clone(),
            existed_before: true,
            before_size,
            before_offset,
            rect: before_rect,
            before_pixels,
        },
    ))
}

/// Apply [`Edit::CelTransformSelection`].
#[allow(clippy::too_many_arguments)]
fn apply_cel_transform_selection(
    doc: &mut Document,
    layer: &LayerId,
    frame: &FrameId,
    selection: &SelectionMask,
    target: &IRect,
    flip_x: bool,
    flip_y: bool,
    quarter: u8,
) -> Result<(CommandEffect, Inverse), Error> {
    validate_cel_target(doc, layer, frame)?;
    selection.validate()?;
    if selection.is_empty() {
        return Ok((CommandEffect::none(), Inverse::Noop));
    }
    if quarter > 3 {
        return Err(Error::InvalidArgument(format!(
            "transform quarter {quarter} outside 0..=3"
        )));
    }
    let source = selection.bounds();
    validate_rect(&source, doc.canvas())?;
    validate_rect(target, doc.canvas())?;
    if *target == source && !flip_x && !flip_y && quarter == 0 {
        return Ok((CommandEffect::none(), Inverse::Noop));
    }
    let Some(transformed) = selection.transformed(*target, flip_x, flip_y, quarter) else {
        return Ok((CommandEffect::none(), Inverse::Noop));
    };
    let Some(cel) = doc.cel(layer, frame) else {
        return Ok((CommandEffect::none(), Inverse::Noop));
    };
    let before_image = doc
        .cel_image(layer, frame)
        .ok_or_else(|| Error::Internal(format!("cel ({layer}, {frame}) missing")))?
        .clone();
    let before_offset = cel.offset();

    // Snapshot selected source colours before clearing; unselected holes stay
    // untouched in both source and target.
    let width = source.width as usize;
    let height = source.height as usize;
    let mut source_pixels = vec![Color::TRANSPARENT; width * height];
    for y in source.y..source.y + source.height as i32 {
        for x in source.x..source.x + source.width as i32 {
            if !selection.contains(x, y) {
                continue;
            }
            let ix = i64::from(x) - i64::from(before_offset.x);
            let iy = i64::from(y) - i64::from(before_offset.y);
            if ix >= 0 && iy >= 0 {
                source_pixels[(y - source.y) as usize * width + (x - source.x) as usize] =
                    before_image
                        .get_pixel(ix as u32, iy as u32)
                        .unwrap_or(Color::TRANSPARENT);
            }
        }
    }

    // Clearing transparent source pixels or writing the same colour back is a
    // visual no-op; keep it out of history (docs/USER-GUIDE.md).
    let mut changes = source_pixels
        .iter()
        .any(|color| *color != Color::TRANSPARENT);
    if !changes {
        for y in target.y..target.y + target.height as i32 {
            for x in target.x..target.x + target.width as i32 {
                if !transformed.contains(x, y) {
                    continue;
                }
                let Some((sx, sy)) =
                    selection.map_target_point(*target, flip_x, flip_y, quarter, x, y)
                else {
                    continue;
                };
                let color =
                    source_pixels[(sy - source.y) as usize * width + (sx - source.x) as usize];
                let ix = x - before_offset.x;
                let iy = y - before_offset.y;
                let existing = if ix >= 0 && iy >= 0 {
                    before_image
                        .get_pixel(ix as u32, iy as u32)
                        .unwrap_or(Color::TRANSPARENT)
                } else {
                    Color::TRANSPARENT
                };
                if color != existing {
                    changes = true;
                    break;
                }
            }
            if changes {
                break;
            }
        }
    }
    if !changes {
        return Ok((CommandEffect::none(), Inverse::Noop));
    }

    let needed = rect_union(source, *target);
    let before_size = (before_image.width(), before_image.height());
    let (before_rect, before_pixels) = before_pixels_for(&before_image, before_offset, needed);
    if let Some((image, new_offset)) = grown_to_cover(&before_image, before_offset, needed)? {
        let old_offset = doc
            .cel(layer, frame)
            .ok_or_else(|| Error::Internal(format!("cel ({layer}, {frame}) missing after grow")))?
            .offset();
        doc.set_cel_image(layer, frame, image)?;
        let delta = IVec2::new(new_offset.x - old_offset.x, new_offset.y - old_offset.y);
        doc.shift_link_group_offsets(layer, frame, delta)?;
        doc.cel_mut(layer, frame)
            .ok_or_else(|| Error::Internal(format!("cel ({layer}, {frame}) missing after grow")))?
            .set_offset(new_offset);
    }

    let offset = doc
        .cel(layer, frame)
        .ok_or_else(|| Error::Internal(format!("cel ({layer}, {frame}) missing after transform")))?
        .offset();
    let image = doc.cel_image_mut(layer, frame).ok_or_else(|| {
        Error::Internal(format!("cel ({layer}, {frame}) missing after transform"))
    })?;
    for y in source.y..source.y + source.height as i32 {
        for x in source.x..source.x + source.width as i32 {
            if selection.contains(x, y) {
                let ix = x - offset.x;
                let iy = y - offset.y;
                if ix >= 0 && iy >= 0 {
                    image.set_pixel(ix as u32, iy as u32, Color::TRANSPARENT)?;
                }
            }
        }
    }
    for y in target.y..target.y + target.height as i32 {
        for x in target.x..target.x + target.width as i32 {
            if !transformed.contains(x, y) {
                continue;
            }
            let Some((sx, sy)) = selection.map_target_point(*target, flip_x, flip_y, quarter, x, y)
            else {
                continue;
            };
            let color = source_pixels[(sy - source.y) as usize * width + (sx - source.x) as usize];
            let ix = x - offset.x;
            let iy = y - offset.y;
            if ix >= 0 && iy >= 0 {
                image.set_pixel(ix as u32, iy as u32, color)?;
            }
        }
    }

    let effect = CommandEffect {
        changed: Some(needed),
        layer_ids: vec![layer.clone()],
        frame_ids: vec![frame.clone()],
    };
    Ok((
        effect,
        Inverse::CelPainted {
            layer: layer.clone(),
            frame: frame.clone(),
            existed_before: true,
            before_size,
            before_offset,
            rect: before_rect,
            before_pixels,
        },
    ))
}

/// Apply [`Edit::CanvasCropToSelection`].
fn apply_canvas_crop(
    doc: &mut Document,
    selection: &SelectionMask,
) -> Result<(CommandEffect, Inverse), Error> {
    selection.validate()?;
    if selection.is_empty() {
        return Ok((CommandEffect::none(), Inverse::Noop));
    }
    let bounds = selection.bounds();
    validate_rect(&bounds, doc.canvas())?;
    let canvas = doc.canvas();
    if selection.count() == canvas.width as usize * canvas.height as usize {
        return Ok((CommandEffect::none(), Inverse::Noop));
    }
    if let Some(layer) = doc.layers().iter().find(|layer| layer.locked()) {
        return Err(Error::LayerLocked(format!(
            "layer {} is locked",
            layer.id()
        )));
    }
    remap_canvas(
        doc,
        bounds,
        Size2::new(bounds.width, bounds.height),
        Some(selection),
    )
}

/// Move the canvas window to `bounds` (old coordinates), producing `new_size`.
/// Every cel is re-anchored; `selection` limits kept pixels (crop), `None`
/// keeps everything inside the new window (resize/trim).
fn remap_canvas(
    doc: &mut Document,
    bounds: IRect,
    new_size: Size2,
    selection: Option<&SelectionMask>,
) -> Result<(CommandEffect, Inverse), Error> {
    let groups: BTreeSet<String> = doc
        .cels()
        .iter()
        .filter_map(|cel| cel.link_group().map(str::to_string))
        .collect();
    // Validate every shifted offset before mutating: a post-mutation failure
    // would leave a half-cropped document.
    for group in &groups {
        let Some((image, offsets)) = doc
            .cels()
            .iter()
            .find(|cel| cel.link_group() == Some(group.as_str()))
            .and_then(|cel| {
                let image = doc.cel_image(cel.layer(), cel.frame())?.clone();
                let offsets = doc
                    .cels()
                    .iter()
                    .filter(|member| member.link_group() == Some(group.as_str()))
                    .map(Cel::offset)
                    .collect::<Vec<_>>();
                Some((image, offsets))
            })
        else {
            continue;
        };
        let origin = crop_origin(&image, bounds, &offsets);
        for offset in offsets {
            validate_cel_offset(IVec2::new(
                offset.x - bounds.x + origin.x,
                offset.y - bounds.y + origin.y,
            ))?;
        }
    }
    for cel in doc.cels().iter().filter(|cel| cel.link_group().is_none()) {
        let Some(image) = doc.cel_image(cel.layer(), cel.frame()) else {
            continue;
        };
        let origin = crop_origin(image, bounds, &[cel.offset()]);
        validate_cel_offset(IVec2::new(
            cel.offset().x - bounds.x + origin.x,
            cel.offset().y - bounds.y + origin.y,
        ))?;
    }
    let before = doc.clone();

    for group in groups {
        let Some((layer, frame, image)) = doc
            .cels()
            .iter()
            .find(|cel| cel.link_group() == Some(group.as_str()))
            .and_then(|cel| {
                let image = doc.cel_image(cel.layer(), cel.frame())?.clone();
                Some((cel.layer().clone(), cel.frame().clone(), image))
            })
        else {
            continue;
        };
        let members: Vec<(String, String, IVec2)> = doc
            .cels()
            .iter()
            .filter(|cel| cel.link_group() == Some(group.as_str()))
            .map(|cel| (cel.layer().clone(), cel.frame().clone(), cel.offset()))
            .collect();
        let offsets: Vec<IVec2> = members.iter().map(|(_, _, offset)| *offset).collect();
        let cropped = crop_cel_image(&image, bounds, selection, &offsets)?;
        let origin = crop_origin(&image, bounds, &offsets);
        doc.set_cel_image(&layer, &frame, cropped)?;
        for (member_layer, member_frame, member_offset) in members {
            let shifted = IVec2::new(
                member_offset.x - bounds.x + origin.x,
                member_offset.y - bounds.y + origin.y,
            );
            doc.cel_mut(&member_layer, &member_frame)
                .ok_or_else(|| Error::Internal("linked cel missing after crop".to_string()))?
                .set_offset(shifted);
        }
    }

    let unlinked: Vec<(String, String)> = doc
        .cels()
        .iter()
        .filter(|cel| cel.link_group().is_none())
        .map(|cel| (cel.layer().clone(), cel.frame().clone()))
        .collect();
    for (layer, frame) in unlinked {
        let image = doc
            .cel_image(&layer, &frame)
            .ok_or_else(|| Error::Internal("cel image missing after crop".to_string()))?
            .clone();
        let offset = doc
            .cel(&layer, &frame)
            .ok_or_else(|| Error::Internal("cel missing after crop".to_string()))?
            .offset();
        let cropped = crop_cel_image(&image, bounds, selection, &[offset])?;
        let origin = crop_origin(&image, bounds, &[offset]);
        doc.set_cel_image(&layer, &frame, cropped)?;
        doc.cel_mut(&layer, &frame)
            .ok_or_else(|| Error::Internal("cel missing after crop".to_string()))?
            .set_offset(IVec2::new(
                offset.x - bounds.x + origin.x,
                offset.y - bounds.y + origin.y,
            ));
    }

    doc.set_canvas(new_size)?;
    let effect = CommandEffect {
        changed: Some(IRect::new(0, 0, new_size.width, new_size.height)),
        layer_ids: doc
            .layers()
            .iter()
            .map(|layer| layer.id().clone())
            .collect(),
        frame_ids: doc
            .frames()
            .iter()
            .map(|frame| frame.id().clone())
            .collect(),
    };
    Ok((
        effect,
        Inverse::DocumentReplaced {
            before: Box::new(before),
        },
    ))
}

fn crop_origin(image: &Image, bounds: IRect, offsets: &[IVec2]) -> IVec2 {
    image_crop_rect(image, bounds, offsets)
        .map(|rect| IVec2::new(rect.x, rect.y))
        .unwrap_or(IVec2::ZERO)
}

/// Union in image coordinates of every member-visible part of `image` that
/// falls inside the new canvas `bounds`.
fn image_crop_rect(image: &Image, bounds: IRect, offsets: &[IVec2]) -> Option<IRect> {
    let mut union: Option<IRect> = None;
    for &offset in offsets {
        let canvas_rect = IRect::new(offset.x, offset.y, image.width(), image.height());
        let Some(inter) = intersect_irect(canvas_rect, bounds) else {
            continue;
        };
        let image_rect = IRect::new(
            inter.x - offset.x,
            inter.y - offset.y,
            inter.width,
            inter.height,
        );
        union = Some(match union {
            Some(previous) => rect_union(previous, image_rect),
            None => image_rect,
        });
    }
    union
}

/// Crop one cel image into `bounds`. Shared images pass every member offset so
/// a pixel is kept when any linked member sees it inside the selection.
fn crop_cel_image(
    image: &Image,
    bounds: IRect,
    selection: Option<&SelectionMask>,
    offsets: &[IVec2],
) -> Result<Image, Error> {
    let Some(crop_rect) = image_crop_rect(image, bounds, offsets) else {
        return Image::transparent(1, 1);
    };
    let mut pixels = vec![0u8; crop_rect.width as usize * crop_rect.height as usize * 4];
    for y in crop_rect.y..crop_rect.y + crop_rect.height as i32 {
        for x in crop_rect.x..crop_rect.x + crop_rect.width as i32 {
            let keep = offsets.iter().any(|offset| {
                let canvas_x = x + offset.x;
                let canvas_y = y + offset.y;
                canvas_x >= bounds.x
                    && canvas_y >= bounds.y
                    && canvas_x < bounds.x + bounds.width as i32
                    && canvas_y < bounds.y + bounds.height as i32
                    && selection.is_none_or(|mask| mask.contains(canvas_x, canvas_y))
            });
            if !keep {
                continue;
            }
            let color = image
                .get_pixel(x as u32, y as u32)
                .ok_or_else(|| Error::Internal("crop source pixel outside image".to_string()))?;
            let index = ((y - crop_rect.y) as usize * crop_rect.width as usize
                + (x - crop_rect.x) as usize)
                * 4;
            pixels[index..index + 4].copy_from_slice(&[color.r, color.g, color.b, color.a]);
        }
    }
    Image::new(crop_rect.width, crop_rect.height, pixels)
}

fn apply_canvas_resize(
    doc: &mut Document,
    width: u32,
    height: u32,
    offset: IVec2,
) -> Result<(CommandEffect, Inverse), Error> {
    let new_size = Size2::new(width, height);
    crate::document::validate_canvas(new_size)?;
    validate_cel_offset(offset)?;
    let old = doc.canvas();
    if new_size == old && offset == IVec2::ZERO {
        return Ok((CommandEffect::none(), Inverse::Noop));
    }
    reject_locked(doc)?;
    let bounds = IRect::new(-offset.x, -offset.y, width, height);
    remap_canvas(doc, bounds, new_size, None)
}

fn apply_canvas_trim(doc: &mut Document) -> Result<(CommandEffect, Inverse), Error> {
    let Some(bounds) = content_bounds(doc) else {
        return Ok((CommandEffect::none(), Inverse::Noop));
    };
    let canvas = doc.canvas();
    if bounds == IRect::new(0, 0, canvas.width, canvas.height) {
        return Ok((CommandEffect::none(), Inverse::Noop));
    }
    if let Some(layer) = doc.layers().iter().find(|layer| layer.locked()) {
        return Err(Error::LayerLocked(format!(
            "layer {} is locked",
            layer.id()
        )));
    }
    remap_canvas(doc, bounds, Size2::new(bounds.width, bounds.height), None)
}

/// Bounding box of non-transparent pixels visible on the canvas, across all
/// cels/frames (hidden layers included, so trimming does not discard them).
fn content_bounds(doc: &Document) -> Option<IRect> {
    let canvas = doc.canvas();
    let mut min_x = i32::MAX;
    let mut min_y = i32::MAX;
    let mut max_x = i32::MIN;
    let mut max_y = i32::MIN;
    for cel in doc.cels() {
        let Some(image) = doc.cel_image(cel.layer(), cel.frame()) else {
            continue;
        };
        let offset = cel.offset();
        for y in 0..image.height() {
            for x in 0..image.width() {
                let canvas_x = offset.x + x as i32;
                let canvas_y = offset.y + y as i32;
                if canvas_x < 0
                    || canvas_y < 0
                    || canvas_x >= canvas.width as i32
                    || canvas_y >= canvas.height as i32
                {
                    continue;
                }
                let index = (y as usize * image.width() as usize + x as usize) * 4;
                if image.data()[index + 3] == 0 {
                    continue;
                }
                min_x = min_x.min(canvas_x);
                min_y = min_y.min(canvas_y);
                max_x = max_x.max(canvas_x);
                max_y = max_y.max(canvas_y);
            }
        }
    }
    if min_x > max_x {
        return None;
    }
    Some(IRect::new(
        min_x,
        min_y,
        (max_x - min_x + 1) as u32,
        (max_y - min_y + 1) as u32,
    ))
}

fn apply_canvas_scale(
    doc: &mut Document,
    numerator: u32,
    denominator: u32,
) -> Result<(CommandEffect, Inverse), Error> {
    if numerator == 0 || denominator == 0 || numerator > 16 || denominator > 16 {
        return Err(Error::InvalidArgument(
            "scale factor must use 1..=16 for numerator and denominator".to_string(),
        ));
    }
    if numerator == denominator {
        return Ok((CommandEffect::none(), Inverse::Noop));
    }
    let old = doc.canvas();
    let new_size = Size2::new(
        scaled_dimension(old.width, numerator, denominator),
        scaled_dimension(old.height, numerator, denominator),
    );
    crate::document::validate_canvas(new_size)?;
    reject_locked(doc)?;

    let groups = link_groups(doc);
    for group in &groups {
        let Some((image, offsets)) = group_image_offsets(doc, group) else {
            continue;
        };
        validate_scaled_image(&image, numerator, denominator)?;
        for offset in offsets {
            validate_cel_offset(scaled_offset(offset, numerator, denominator))?;
        }
    }
    for cel in doc.cels().iter().filter(|cel| cel.link_group().is_none()) {
        if let Some(image) = doc.cel_image(cel.layer(), cel.frame()) {
            validate_scaled_image(image, numerator, denominator)?;
        }
        validate_cel_offset(scaled_offset(cel.offset(), numerator, denominator))?;
    }
    let before = doc.clone();
    for group in groups {
        let Some((layer, frame, image)) = group_representative(doc, &group) else {
            continue;
        };
        let members: Vec<(String, String, IVec2)> = doc
            .cels()
            .iter()
            .filter(|cel| cel.link_group() == Some(group.as_str()))
            .map(|cel| (cel.layer().clone(), cel.frame().clone(), cel.offset()))
            .collect();
        let scaled = scale_image(&image, numerator, denominator)?;
        doc.set_cel_image(&layer, &frame, scaled)?;
        for (member_layer, member_frame, offset) in members {
            doc.cel_mut(&member_layer, &member_frame)
                .ok_or_else(|| Error::Internal("linked cel missing after scale".to_string()))?
                .set_offset(scaled_offset(offset, numerator, denominator));
        }
    }
    let unlinked: Vec<(String, String)> = doc
        .cels()
        .iter()
        .filter(|cel| cel.link_group().is_none())
        .map(|cel| (cel.layer().clone(), cel.frame().clone()))
        .collect();
    for (layer, frame) in unlinked {
        let image = doc
            .cel_image(&layer, &frame)
            .ok_or_else(|| Error::Internal("cel image missing after scale".to_string()))?
            .clone();
        let offset = doc
            .cel(&layer, &frame)
            .ok_or_else(|| Error::Internal("cel missing after scale".to_string()))?
            .offset();
        let scaled = scale_image(&image, numerator, denominator)?;
        doc.set_cel_image(&layer, &frame, scaled)?;
        doc.cel_mut(&layer, &frame)
            .ok_or_else(|| Error::Internal("cel missing after scale".to_string()))?
            .set_offset(scaled_offset(offset, numerator, denominator));
    }
    doc.set_canvas(new_size)?;
    Ok(canvas_effect(doc, new_size, before))
}

fn apply_canvas_flip(
    doc: &mut Document,
    horizontal: bool,
) -> Result<(CommandEffect, Inverse), Error> {
    reject_locked(doc)?;
    let canvas = doc.canvas();
    let groups = link_groups(doc);
    // Preflight uses the actual image sizes.
    for group in &groups {
        let Some((image, offsets)) = group_image_offsets(doc, group) else {
            continue;
        };
        for offset in offsets {
            validate_cel_offset(flipped_offset(
                offset,
                image.width(),
                image.height(),
                canvas,
                horizontal,
            ))?;
        }
    }
    for cel in doc.cels().iter().filter(|cel| cel.link_group().is_none()) {
        let Some(image) = doc.cel_image(cel.layer(), cel.frame()) else {
            continue;
        };
        validate_cel_offset(flipped_offset(
            cel.offset(),
            image.width(),
            image.height(),
            canvas,
            horizontal,
        ))?;
    }
    let before = doc.clone();
    for group in groups {
        let Some((layer, frame, image)) = group_representative(doc, &group) else {
            continue;
        };
        let members: Vec<(String, String, IVec2)> = doc
            .cels()
            .iter()
            .filter(|cel| cel.link_group() == Some(group.as_str()))
            .map(|cel| (cel.layer().clone(), cel.frame().clone(), cel.offset()))
            .collect();
        let flipped = flip_image(&image, horizontal)?;
        doc.set_cel_image(&layer, &frame, flipped)?;
        for (member_layer, member_frame, offset) in members {
            doc.cel_mut(&member_layer, &member_frame)
                .ok_or_else(|| Error::Internal("linked cel missing after flip".to_string()))?
                .set_offset(flipped_offset(
                    offset,
                    image.width(),
                    image.height(),
                    canvas,
                    horizontal,
                ));
        }
    }
    let unlinked: Vec<(String, String)> = doc
        .cels()
        .iter()
        .filter(|cel| cel.link_group().is_none())
        .map(|cel| (cel.layer().clone(), cel.frame().clone()))
        .collect();
    for (layer, frame) in unlinked {
        let image = doc
            .cel_image(&layer, &frame)
            .ok_or_else(|| Error::Internal("cel image missing after flip".to_string()))?
            .clone();
        let offset = doc
            .cel(&layer, &frame)
            .ok_or_else(|| Error::Internal("cel missing after flip".to_string()))?
            .offset();
        let flipped = flip_image(&image, horizontal)?;
        doc.set_cel_image(&layer, &frame, flipped)?;
        doc.cel_mut(&layer, &frame)
            .ok_or_else(|| Error::Internal("cel missing after flip".to_string()))?
            .set_offset(flipped_offset(
                offset,
                image.width(),
                image.height(),
                canvas,
                horizontal,
            ));
    }
    Ok(canvas_effect(doc, canvas, before))
}

fn apply_canvas_rotate(doc: &mut Document, quarter: u8) -> Result<(CommandEffect, Inverse), Error> {
    if quarter == 0 {
        return Ok((CommandEffect::none(), Inverse::Noop));
    }
    if quarter > 3 {
        return Err(Error::InvalidArgument(format!(
            "rotate quarter {quarter} outside 1..=3"
        )));
    }
    reject_locked(doc)?;
    let old = doc.canvas();
    let new_size = if quarter % 2 == 1 {
        Size2::new(old.height, old.width)
    } else {
        old
    };
    let groups = link_groups(doc);
    for group in &groups {
        let Some((image, offsets)) = group_image_offsets(doc, group) else {
            continue;
        };
        for offset in offsets {
            validate_cel_offset(rotated_offset(
                offset,
                image.width(),
                image.height(),
                old,
                quarter,
            ))?;
        }
    }
    for cel in doc.cels().iter().filter(|cel| cel.link_group().is_none()) {
        let Some(image) = doc.cel_image(cel.layer(), cel.frame()) else {
            continue;
        };
        validate_cel_offset(rotated_offset(
            cel.offset(),
            image.width(),
            image.height(),
            old,
            quarter,
        ))?;
    }
    let before = doc.clone();
    for group in groups {
        let Some((layer, frame, image)) = group_representative(doc, &group) else {
            continue;
        };
        let members: Vec<(String, String, IVec2)> = doc
            .cels()
            .iter()
            .filter(|cel| cel.link_group() == Some(group.as_str()))
            .map(|cel| (cel.layer().clone(), cel.frame().clone(), cel.offset()))
            .collect();
        let rotated = rotate_image(&image, quarter)?;
        doc.set_cel_image(&layer, &frame, rotated)?;
        for (member_layer, member_frame, offset) in members {
            doc.cel_mut(&member_layer, &member_frame)
                .ok_or_else(|| Error::Internal("linked cel missing after rotate".to_string()))?
                .set_offset(rotated_offset(
                    offset,
                    image.width(),
                    image.height(),
                    old,
                    quarter,
                ));
        }
    }
    let unlinked: Vec<(String, String)> = doc
        .cels()
        .iter()
        .filter(|cel| cel.link_group().is_none())
        .map(|cel| (cel.layer().clone(), cel.frame().clone()))
        .collect();
    for (layer, frame) in unlinked {
        let image = doc
            .cel_image(&layer, &frame)
            .ok_or_else(|| Error::Internal("cel image missing after rotate".to_string()))?
            .clone();
        let offset = doc
            .cel(&layer, &frame)
            .ok_or_else(|| Error::Internal("cel missing after rotate".to_string()))?
            .offset();
        let rotated = rotate_image(&image, quarter)?;
        doc.set_cel_image(&layer, &frame, rotated)?;
        doc.cel_mut(&layer, &frame)
            .ok_or_else(|| Error::Internal("cel missing after rotate".to_string()))?
            .set_offset(rotated_offset(
                offset,
                image.width(),
                image.height(),
                old,
                quarter,
            ));
    }
    doc.set_canvas(new_size)?;
    Ok(canvas_effect(doc, new_size, before))
}

fn reject_locked(doc: &Document) -> Result<(), Error> {
    if let Some(layer) = doc.layers().iter().find(|layer| layer.locked()) {
        return Err(Error::LayerLocked(format!(
            "layer {} is locked",
            layer.id()
        )));
    }
    Ok(())
}

fn canvas_effect(doc: &Document, new_size: Size2, before: Document) -> (CommandEffect, Inverse) {
    (
        CommandEffect {
            changed: Some(IRect::new(0, 0, new_size.width, new_size.height)),
            layer_ids: doc
                .layers()
                .iter()
                .map(|layer| layer.id().clone())
                .collect(),
            frame_ids: doc
                .frames()
                .iter()
                .map(|frame| frame.id().clone())
                .collect(),
        },
        Inverse::DocumentReplaced {
            before: Box::new(before),
        },
    )
}

fn link_groups(doc: &Document) -> BTreeSet<String> {
    doc.cels()
        .iter()
        .filter_map(|cel| cel.link_group().map(str::to_string))
        .collect()
}

fn group_image_offsets(doc: &Document, group: &str) -> Option<(Image, Vec<IVec2>)> {
    doc.cels()
        .iter()
        .find(|cel| cel.link_group() == Some(group))
        .and_then(|cel| {
            let image = doc.cel_image(cel.layer(), cel.frame())?.clone();
            let offsets = doc
                .cels()
                .iter()
                .filter(|member| member.link_group() == Some(group))
                .map(Cel::offset)
                .collect();
            Some((image, offsets))
        })
}

fn group_representative(doc: &Document, group: &str) -> Option<(String, String, Image)> {
    doc.cels()
        .iter()
        .find(|cel| cel.link_group() == Some(group))
        .and_then(|cel| {
            let image = doc.cel_image(cel.layer(), cel.frame())?.clone();
            Some((cel.layer().clone(), cel.frame().clone(), image))
        })
}

fn validate_scaled_image(image: &Image, numerator: u32, denominator: u32) -> Result<(), Error> {
    let width = scaled_dimension(image.width(), numerator, denominator);
    let height = scaled_dimension(image.height(), numerator, denominator);
    if width > MAX_CEL_DIM || height > MAX_CEL_DIM || width.saturating_mul(height) > MAX_CEL_PIXELS
    {
        return Err(Error::InvalidArgument(format!(
            "scaled cel {width}x{height} exceeds the {MAX_CEL_DIM}px limit"
        )));
    }
    Ok(())
}

fn scaled_dimension(value: u32, numerator: u32, denominator: u32) -> u32 {
    let scaled = (u64::from(value) * u64::from(numerator) + u64::from(denominator) / 2)
        / u64::from(denominator);
    u32::try_from(scaled.max(1)).unwrap_or(1)
}

fn scaled_offset(offset: IVec2, numerator: u32, denominator: u32) -> IVec2 {
    IVec2::new(
        (i64::from(offset.x) * i64::from(numerator)).div_euclid(i64::from(denominator)) as i32,
        (i64::from(offset.y) * i64::from(numerator)).div_euclid(i64::from(denominator)) as i32,
    )
}

fn scale_image(image: &Image, numerator: u32, denominator: u32) -> Result<Image, Error> {
    let width = scaled_dimension(image.width(), numerator, denominator);
    let height = scaled_dimension(image.height(), numerator, denominator);
    let mut pixels = vec![0u8; width as usize * height as usize * 4];
    for y in 0..height {
        let source_y = ((u64::from(2 * y + 1) * u64::from(image.height()))
            / (2 * u64::from(height)))
        .min(u64::from(image.height() - 1)) as u32;
        for x in 0..width {
            let source_x = ((u64::from(2 * x + 1) * u64::from(image.width()))
                / (2 * u64::from(width)))
            .min(u64::from(image.width() - 1)) as u32;
            let color = image
                .get_pixel(source_x, source_y)
                .ok_or_else(|| Error::Internal("scale source pixel outside image".to_string()))?;
            let index = (y as usize * width as usize + x as usize) * 4;
            pixels[index..index + 4].copy_from_slice(&[color.r, color.g, color.b, color.a]);
        }
    }
    Image::new(width, height, pixels)
}

fn flip_image(image: &Image, horizontal: bool) -> Result<Image, Error> {
    let width = image.width();
    let height = image.height();
    let mut pixels = vec![0u8; width as usize * height as usize * 4];
    for y in 0..height {
        for x in 0..width {
            let source_x = if horizontal { width - 1 - x } else { x };
            let source_y = if horizontal { y } else { height - 1 - y };
            let color = image
                .get_pixel(source_x, source_y)
                .ok_or_else(|| Error::Internal("flip source pixel outside image".to_string()))?;
            let index = (y as usize * width as usize + x as usize) * 4;
            pixels[index..index + 4].copy_from_slice(&[color.r, color.g, color.b, color.a]);
        }
    }
    Image::new(width, height, pixels)
}

fn rotate_image(image: &Image, quarter: u8) -> Result<Image, Error> {
    let width = image.width();
    let height = image.height();
    let (new_width, new_height) = if quarter % 2 == 1 {
        (height, width)
    } else {
        (width, height)
    };
    let mut pixels = vec![0u8; new_width as usize * new_height as usize * 4];
    for y in 0..new_height {
        for x in 0..new_width {
            let (source_x, source_y) = match quarter {
                1 => (y, height - 1 - x),
                2 => (width - 1 - x, height - 1 - y),
                3 => (width - 1 - y, x),
                _ => (x, y),
            };
            let color = image
                .get_pixel(source_x, source_y)
                .ok_or_else(|| Error::Internal("rotate source pixel outside image".to_string()))?;
            let index = (y as usize * new_width as usize + x as usize) * 4;
            pixels[index..index + 4].copy_from_slice(&[color.r, color.g, color.b, color.a]);
        }
    }
    Image::new(new_width, new_height, pixels)
}

fn flipped_offset(
    offset: IVec2,
    width: u32,
    height: u32,
    canvas: Size2,
    horizontal: bool,
) -> IVec2 {
    if horizontal {
        IVec2::new(canvas.width as i32 - offset.x - width as i32, offset.y)
    } else {
        IVec2::new(offset.x, canvas.height as i32 - offset.y - height as i32)
    }
}

fn rotated_offset(offset: IVec2, width: u32, height: u32, canvas: Size2, quarter: u8) -> IVec2 {
    match quarter {
        1 => IVec2::new(canvas.height as i32 - offset.y - height as i32, offset.x),
        2 => IVec2::new(
            canvas.width as i32 - offset.x - width as i32,
            canvas.height as i32 - offset.y - height as i32,
        ),
        3 => IVec2::new(offset.y, canvas.width as i32 - offset.x - width as i32),
        _ => offset,
    }
}

fn intersect_irect(a: IRect, b: IRect) -> Option<IRect> {
    let x = a.x.max(b.x);
    let y = a.y.max(b.y);
    let right = (i64::from(a.x) + i64::from(a.width)).min(i64::from(b.x) + i64::from(b.width));
    let bottom = (i64::from(a.y) + i64::from(a.height)).min(i64::from(b.y) + i64::from(b.height));
    if right <= i64::from(x) || bottom <= i64::from(y) {
        return None;
    }
    Some(IRect::new(
        x,
        y,
        u32::try_from(right - i64::from(x)).ok()?,
        u32::try_from(bottom - i64::from(y)).ok()?,
    ))
}

/// Canvas-space points a flood fill at canvas `(x, y)` would recolor.
///
/// Read-only counterpart of [`Edit::CelFloodFill`] for shells that need to
/// clip the region (for example to a selection) before dispatching a paint
/// command. Matching rules mirror the edit (same target colour, same
/// contiguous/non-contiguous set). Bounds are stricter on purpose: the point
/// must be inside the canvas as well as the cel image, and a missing cel is
/// treated as a transparent canvas-sized image at the origin. (Only cels
/// larger than the canvas notice the difference.)
/// Canvas-space points a flood fill would recolor when sampling an already
/// composited canvas image (origin at 0,0). Read-only; the shell composes the
/// frame and then dispatches a normal paint command on the target layer.
pub fn flood_fill_points_from_canvas(
    image: &Image,
    x: u32,
    y: u32,
    contiguous: bool,
    tolerance: u8,
) -> Result<Vec<(i32, i32)>, Error> {
    if x >= image.width() || y >= image.height() {
        return Err(Error::OutOfBounds(format!(
            "point ({x}, {y}) outside image {}x{}",
            image.width(),
            image.height()
        )));
    }
    let target = image
        .get_pixel(x, y)
        .ok_or_else(|| Error::Internal("composite pixel read failed".to_string()))?;
    let points = if contiguous {
        flood_contiguous(image, x, y, target, tolerance)
    } else {
        all_matching(image, target, tolerance)
    };
    Ok(points
        .into_iter()
        .map(|(px, py)| (px as i32, py as i32))
        .collect())
}

pub fn flood_fill_points(
    doc: &Document,
    layer: &str,
    frame: &str,
    x: u32,
    y: u32,
    contiguous: bool,
    tolerance: u8,
) -> Result<Vec<(i32, i32)>, Error> {
    validate_cel_target(doc, layer, frame)?;
    let canvas = doc.canvas();
    if x >= canvas.width || y >= canvas.height {
        return Err(Error::OutOfBounds(format!(
            "point ({x}, {y}) outside canvas {}x{}",
            canvas.width, canvas.height
        )));
    }

    let empty;
    let (image, offset): (&Image, IVec2) = match doc.cel(layer, frame) {
        Some(cel) => (
            doc.cel_image(layer, frame)
                .ok_or_else(|| Error::Internal(format!("cel ({layer}, {frame}) missing")))?,
            cel.offset(),
        ),
        None => {
            empty = Image::transparent(canvas.width, canvas.height)?;
            (&empty, IVec2::ZERO)
        }
    };

    let ix = i64::from(x) - i64::from(offset.x);
    let iy = i64::from(y) - i64::from(offset.y);
    if ix < 0 || iy < 0 || ix >= i64::from(image.width()) || iy >= i64::from(image.height()) {
        return Err(Error::OutOfBounds(format!(
            "point ({x}, {y}) outside cel image {}x{} at offset ({}, {})",
            image.width(),
            image.height(),
            offset.x,
            offset.y
        )));
    }
    let target = image
        .get_pixel(ix as u32, iy as u32)
        .ok_or_else(|| Error::Internal("cel pixel read failed".to_string()))?;
    let points = if contiguous {
        flood_contiguous(image, ix as u32, iy as u32, target, tolerance)
    } else {
        all_matching(image, target, tolerance)
    };
    Ok(points
        .into_iter()
        .map(|(px, py)| (px as i32 + offset.x, py as i32 + offset.y))
        .collect())
}

fn target_bounds(doc: &Document, layer: &str, frame: &str) -> Size2 {
    match doc.cel_image(layer, frame) {
        Some(image) => Size2::new(image.width(), image.height()),
        None => doc.canvas(),
    }
}

fn parse_tag_direction(value: &str) -> Result<TagDirection, Error> {
    TagDirection::parse(value)
        .ok_or_else(|| Error::InvalidArgument(format!("unknown tag direction {value}")))
}

fn tag_effect() -> CommandEffect {
    CommandEffect {
        changed: None,
        layer_ids: Vec::new(),
        frame_ids: Vec::new(),
    }
}

fn apply_tag_add(
    doc: &mut Document,
    requested_id: &Option<String>,
    name: &str,
    from: &FrameId,
    to: &FrameId,
    color: Color,
    direction: &str,
) -> Result<(CommandEffect, Inverse), Error> {
    let existing: Vec<String> = doc.tags().iter().map(|tag| tag.id().to_string()).collect();
    let id = resolve_new_id("T", requested_id, &existing, doc, "tag")?;
    let tag = Tag::new(
        id.clone(),
        name.to_string(),
        from.clone(),
        to.clone(),
        color,
        parse_tag_direction(direction)?,
    )?;
    doc.add_tag(tag)?;
    Ok((tag_effect(), Inverse::TagAdded { id }))
}

fn apply_tag_update(
    doc: &mut Document,
    id: &str,
    name: &Option<String>,
    from: &Option<FrameId>,
    to: &Option<FrameId>,
    color: Option<Color>,
    direction: &Option<String>,
) -> Result<(CommandEffect, Inverse), Error> {
    let index = doc
        .tag_index(id)
        .ok_or_else(|| Error::NotFound(format!("tag {id} does not exist")))?;
    let before = doc.tags()[index].clone();
    let next = Tag::new(
        id.to_string(),
        name.clone().unwrap_or_else(|| before.name().to_string()),
        from.clone().unwrap_or_else(|| before.from().clone()),
        to.clone().unwrap_or_else(|| before.to().clone()),
        color.unwrap_or(before.color()),
        match direction {
            Some(value) => parse_tag_direction(value)?,
            None => before.direction(),
        },
    )?;
    if next == before {
        return Ok((CommandEffect::none(), Inverse::Noop));
    }
    doc.replace_tag(index, next)?;
    Ok((tag_effect(), Inverse::TagUpdated { index, before }))
}

fn apply_tag_remove(doc: &mut Document, id: &str) -> Result<(CommandEffect, Inverse), Error> {
    let index = doc
        .tag_index(id)
        .ok_or_else(|| Error::NotFound(format!("tag {id} does not exist")))?;
    let tag = doc.remove_tag(id)?;
    Ok((tag_effect(), Inverse::TagRemoved { index, tag }))
}

fn apply_cel_set_pixels(
    doc: &mut Document,
    layer: &LayerId,
    frame: &FrameId,
    rect: &IRect,
    pixels: &[u8],
) -> Result<(CommandEffect, Inverse), Error> {
    validate_cel_target(doc, layer, frame)?;
    validate_rect(rect, target_bounds(doc, layer, frame))?;
    let expected = (rect.width as usize) * (rect.height as usize) * 4;
    if pixels.len() != expected {
        return Err(Error::InvalidArgument(format!(
            "pixels length {} != expected {expected} ({}x{}x4)",
            pixels.len(),
            rect.width,
            rect.height
        )));
    }
    let existed_before = doc.cel(layer, frame).is_some();
    let before = snapshot_rect(doc, layer, frame, rect, existed_before)?;
    ensure_cel(doc, layer, frame)?;
    doc.cel_image_mut(layer, frame)
        .ok_or_else(|| Error::Internal(format!("cel ({layer}, {frame}) missing after ensure")))?
        .write_region(
            rect.x as u32,
            rect.y as u32,
            rect.width,
            rect.height,
            pixels,
        )?;
    let effect = CommandEffect {
        changed: Some(*rect),
        layer_ids: vec![layer.clone()],
        frame_ids: vec![frame.clone()],
    };
    Ok((
        effect,
        Inverse::CelRect {
            layer: layer.clone(),
            frame: frame.clone(),
            rect: *rect,
            existed_before,
            before,
        },
    ))
}

fn apply_cel_set_image(
    doc: &mut Document,
    layer: &LayerId,
    frame: &FrameId,
    offset: IVec2,
    width: u32,
    height: u32,
    pixels: &[u8],
) -> Result<(CommandEffect, Inverse), Error> {
    let target = doc
        .layer(layer)
        .ok_or_else(|| Error::NotFound(format!("layer {layer} does not exist")))?;
    if target.is_group() {
        return Err(Error::InvalidArgument(format!(
            "layer {layer} is a group and cannot hold cels"
        )));
    }
    if target.locked() {
        return Err(Error::LayerLocked(format!("layer {layer} is locked")));
    }
    if doc.frame(frame).is_none() {
        return Err(Error::NotFound(format!("frame {frame} does not exist")));
    }
    if width == 0 || height == 0 {
        return Err(Error::InvalidArgument(format!(
            "cel image must have positive size (got {width}x{height})"
        )));
    }
    if width > MAX_CEL_DIM || height > MAX_CEL_DIM {
        return Err(Error::OutOfBounds(format!(
            "cel image {width}x{height} exceeds the {MAX_CEL_DIM}px limit"
        )));
    }
    if u64::from(width) * u64::from(height) > u64::from(MAX_CEL_PIXELS) {
        return Err(Error::InvalidArgument(format!(
            "cel image {width}x{height} exceeds the {MAX_CEL_PIXELS}px limit"
        )));
    }
    validate_cel_offset(offset)?;
    if let Some(cel) = doc.cel(layer, frame) {
        if cel.link_group().is_some() {
            return Err(Error::InvalidArgument(
                "linked cels must be unlinked before replacing the image".to_string(),
            ));
        }
    }
    let image = Image::new(width, height, pixels.to_vec())?;
    let before = doc.cel(layer, frame).cloned();
    ensure_cel(doc, layer, frame)?;
    doc.set_cel_image(layer, frame, image)?;
    doc.cel_mut(layer, frame)
        .ok_or_else(|| Error::Internal(format!("cel ({layer}, {frame}) missing after set_image")))?
        .set_offset(offset);
    let canvas = doc.canvas();
    let effect = CommandEffect {
        changed: Some(IRect::new(0, 0, canvas.width, canvas.height)),
        layer_ids: vec![layer.clone()],
        frame_ids: vec![frame.clone()],
    };
    Ok((
        effect,
        Inverse::CelImageSet {
            layer: layer.clone(),
            frame: frame.clone(),
            before,
        },
    ))
}

fn apply_cel_fill_rect(
    doc: &mut Document,
    layer: &LayerId,
    frame: &FrameId,
    rect: &IRect,
    color: Color,
) -> Result<(CommandEffect, Inverse), Error> {
    validate_cel_target(doc, layer, frame)?;
    validate_rect(rect, target_bounds(doc, layer, frame))?;
    let existed_before = doc.cel(layer, frame).is_some();
    let before = snapshot_rect(doc, layer, frame, rect, existed_before)?;
    ensure_cel(doc, layer, frame)?;
    doc.cel_image_mut(layer, frame)
        .ok_or_else(|| Error::Internal(format!("cel ({layer}, {frame}) missing after ensure")))?
        .fill_region(rect.x as u32, rect.y as u32, rect.width, rect.height, color)?;
    let effect = CommandEffect {
        changed: Some(*rect),
        layer_ids: vec![layer.clone()],
        frame_ids: vec![frame.clone()],
    };
    Ok((
        effect,
        Inverse::CelRect {
            layer: layer.clone(),
            frame: frame.clone(),
            rect: *rect,
            existed_before,
            before,
        },
    ))
}

fn apply_cel_clear_rect(
    doc: &mut Document,
    layer: &LayerId,
    frame: &FrameId,
    rect: &IRect,
    selection: Option<&SelectionMask>,
) -> Result<(CommandEffect, Inverse), Error> {
    let Some(selection) = selection else {
        return apply_cel_fill_rect(doc, layer, frame, rect, Color::TRANSPARENT);
    };
    selection.validate()?;
    if selection.bounds() != *rect {
        return Err(Error::InvalidArgument(format!(
            "clear selection bounds {:?} != rect {:?}",
            selection.bounds(),
            rect
        )));
    }
    if selection.is_empty() {
        return Ok((CommandEffect::none(), Inverse::Noop));
    }
    validate_cel_target(doc, layer, frame)?;
    validate_rect(rect, target_bounds(doc, layer, frame))?;
    let existed_before = doc.cel(layer, frame).is_some();
    let before = snapshot_rect(doc, layer, frame, rect, existed_before)?;
    ensure_cel(doc, layer, frame)?;
    let image = doc
        .cel_image_mut(layer, frame)
        .ok_or_else(|| Error::Internal(format!("cel ({layer}, {frame}) missing after ensure")))?;
    for y in rect.y..rect.y + rect.height as i32 {
        for x in rect.x..rect.x + rect.width as i32 {
            if selection.contains(x, y) {
                image.set_pixel(x as u32, y as u32, Color::TRANSPARENT)?;
            }
        }
    }
    let effect = CommandEffect {
        changed: Some(*rect),
        layer_ids: vec![layer.clone()],
        frame_ids: vec![frame.clone()],
    };
    Ok((
        effect,
        Inverse::CelRect {
            layer: layer.clone(),
            frame: frame.clone(),
            rect: *rect,
            existed_before,
            before,
        },
    ))
}

fn apply_cel_flood_fill(
    doc: &mut Document,
    layer: &LayerId,
    frame: &FrameId,
    x: u32,
    y: u32,
    color: Color,
    fill: crate::fill::FillSpec,
) -> Result<(CommandEffect, Inverse), Error> {
    validate_cel_target(doc, layer, frame)?;
    let bounds = target_bounds(doc, layer, frame);
    if x >= bounds.width || y >= bounds.height {
        return Err(Error::OutOfBounds(format!(
            "point ({x}, {y}) outside cel image {}x{}",
            bounds.width, bounds.height
        )));
    }
    let existed_before = doc.cel(layer, frame).is_some();
    let target = match doc.cel_image(layer, frame) {
        Some(image) => image
            .get_pixel(x, y)
            .ok_or_else(|| Error::Internal("cel pixel read failed".to_string()))?,
        None => Color::TRANSPARENT,
    };
    if target == color && fill.tolerance == 0 {
        // A no-op must not create a cel: the inverse is Noop, so the document
        // has to be unchanged .
        let effect = CommandEffect {
            changed: None,
            layer_ids: vec![layer.clone()],
            frame_ids: vec![frame.clone()],
        };
        return Ok((effect, Inverse::Noop));
    }
    if target == color && doc.cel(layer, frame).is_none() {
        // Transparent canvas has no near-colour pixels to change.
        let effect = CommandEffect {
            changed: None,
            layer_ids: vec![layer.clone()],
            frame_ids: vec![frame.clone()],
        };
        return Ok((effect, Inverse::Noop));
    }
    ensure_cel(doc, layer, frame)?;

    let changed = {
        let image = doc
            .cel_image(layer, frame)
            .ok_or_else(|| Error::Internal(format!("cel ({layer}, {frame}) missing")))?;
        if fill.contiguous {
            flood_contiguous(image, x, y, target, fill.tolerance)
        } else {
            all_matching(image, target, fill.tolerance)
        }
    };
    if changed.is_empty() {
        let effect = CommandEffect {
            changed: None,
            layer_ids: vec![layer.clone()],
            frame_ids: vec![frame.clone()],
        };
        return Ok((effect, Inverse::Noop));
    }
    let already = {
        let image = doc
            .cel_image(layer, frame)
            .ok_or_else(|| Error::Internal(format!("cel ({layer}, {frame}) missing")))?;
        changed
            .iter()
            .all(|(px, py)| image.get_pixel(*px, *py) == Some(color))
    };
    if already {
        let effect = CommandEffect {
            changed: None,
            layer_ids: vec![layer.clone()],
            frame_ids: vec![frame.clone()],
        };
        return Ok((effect, Inverse::Noop));
    }

    let (min_x, max_x, min_y, max_y) = changed.iter().fold(
        (u32::MAX, 0u32, u32::MAX, 0u32),
        |(mnx, mxx, mny, mxy), (px, py)| (mnx.min(*px), mxx.max(*px), mny.min(*py), mxy.max(*py)),
    );
    let rect = IRect::new(
        min_x as i32,
        min_y as i32,
        max_x - min_x + 1,
        max_y - min_y + 1,
    );
    let before = {
        let image = doc
            .cel_image(layer, frame)
            .ok_or_else(|| Error::Internal(format!("cel ({layer}, {frame}) missing")))?;
        image.read_region(min_x, min_y, rect.width, rect.height)?
    };

    let image = doc
        .cel_image_mut(layer, frame)
        .ok_or_else(|| Error::Internal(format!("cel ({layer}, {frame}) missing")))?;
    for (px, py) in &changed {
        image
            .set_pixel(*px, *py, color)
            .map_err(|e| Error::Internal(format!("flood fill set_pixel: {e}")))?;
    }

    let effect = CommandEffect {
        changed: Some(rect),
        layer_ids: vec![layer.clone()],
        frame_ids: vec![frame.clone()],
    };
    Ok((
        effect,
        Inverse::CelRect {
            layer: layer.clone(),
            frame: frame.clone(),
            rect,
            existed_before,
            before,
        },
    ))
}

/// Bounding box of canvas-space points, or `None` when empty.
fn points_bbox(points: &[(i32, i32)]) -> Option<IRect> {
    if points.is_empty() {
        return None;
    }
    let (mut min_x, mut min_y) = (i64::MAX, i64::MAX);
    let (mut max_x, mut max_y) = (i64::MIN, i64::MIN);
    for &(x, y) in points {
        min_x = min_x.min(x as i64);
        min_y = min_y.min(y as i64);
        max_x = max_x.max(x as i64);
        max_y = max_y.max(y as i64);
    }
    let width = u32::try_from(max_x - min_x + 1).ok()?;
    let height = u32::try_from(max_y - min_y + 1).ok()?;
    let x = i32::try_from(min_x).ok()?;
    let y = i32::try_from(min_y).ok()?;
    Some(IRect::new(x, y, width, height))
}

fn apply_cel_stroke(
    doc: &mut Document,
    layer: &LayerId,
    frame: &FrameId,
    points: &[(i32, i32)],
    color: Color,
    brush: &crate::brush::BrushSpec,
    selection: Option<&SelectionMask>,
) -> Result<(CommandEffect, Inverse), Error> {
    validate_cel_target(doc, layer, frame)?;
    brush.validate()?;
    if points.is_empty() || brush.opacity == 0 {
        return Ok((CommandEffect::none(), Inverse::Noop));
    }
    let canvas = doc.canvas();
    let expanded: Vec<(i32, i32)> = brush
        .expand(points)?
        .into_iter()
        .filter(|(x, y)| {
            *x >= 0
                && *y >= 0
                && u32::try_from(*x).is_ok_and(|x| x < canvas.width)
                && u32::try_from(*y).is_ok_and(|y| y < canvas.height)
        })
        .collect();
    if expanded.is_empty() {
        return Ok((CommandEffect::none(), Inverse::Noop));
    }
    if brush.erase {
        // Erasing outside the existing cel has nothing to remove: do not grow
        // the image or create an empty cel just to write transparent pixels.
        let Some((offset, width, height)) = doc.cel(layer, frame).and_then(|cel| {
            doc.cel_image(layer, frame)
                .map(|image| (cel.offset(), image.width(), image.height()))
        }) else {
            return Ok((CommandEffect::none(), Inverse::Noop));
        };
        let inside: Vec<(i32, i32)> = expanded
            .into_iter()
            .filter(|(x, y)| {
                let ix = x - offset.x;
                let iy = y - offset.y;
                ix >= 0
                    && iy >= 0
                    && u32::try_from(ix).is_ok_and(|ix| ix < width)
                    && u32::try_from(iy).is_ok_and(|iy| iy < height)
            })
            .collect();
        if inside.is_empty() {
            return Ok((CommandEffect::none(), Inverse::Noop));
        }
        return apply_cel_paint_pixels(
            doc,
            layer,
            frame,
            &inside,
            color,
            Some(brush.opacity),
            selection,
        );
    }
    let alpha = (u16::from(color.a) * u16::from(brush.opacity) / 255) as u8;
    let color = Color::rgba(color.r, color.g, color.b, alpha);
    apply_cel_paint_pixels(doc, layer, frame, &expanded, color, None, selection)
}

/// Paint canvas-space points into a cel, growing the cel image when a point
/// falls outside it.
///
/// This is the pixel-editing path used by the UI shells: unlike
/// [`Edit::CelSetPixels`] it is expressed in **canvas** coordinates and has no
/// "dead" area — a cel that has been moved away from the canvas simply grows
/// to cover the new strokes.
fn apply_cel_paint_pixels(
    doc: &mut Document,
    layer: &LayerId,
    frame: &FrameId,
    points: &[(i32, i32)],
    color: Color,
    erase_strength: Option<u8>,
    selection: Option<&SelectionMask>,
) -> Result<(CommandEffect, Inverse), Error> {
    validate_cel_target(doc, layer, frame)?;
    let filtered;
    let points = match selection {
        Some(mask) => {
            mask.validate()?;
            filtered = mask.filter_points(points.iter());
            filtered.as_slice()
        }
        None => points,
    };
    let Some(need) = points_bbox(points) else {
        return Ok((CommandEffect::none(), Inverse::Noop));
    };

    let existed_before = doc.cel(layer, frame).is_some();
    let (before_size, before_offset, rect, before_pixels) = match doc.cel(layer, frame) {
        Some(cel) => {
            let offset = cel.offset();
            let image = doc
                .cel_image(layer, frame)
                .ok_or_else(|| Error::Internal(format!("cel ({layer}, {frame}) missing")))?;
            let (rect, pixels) = before_pixels_for(image, offset, need);
            ((image.width(), image.height()), offset, rect, pixels)
        }
        None => ((0, 0), IVec2::ZERO, IRect::new(0, 0, 0, 0), Vec::new()),
    };

    // Grow first: if the points exceed the cel limits the command must fail
    // without touching the document . The inverse only keeps the
    // overwritten rect, not the whole image .
    let grown = match doc.cel(layer, frame) {
        Some(cel) => {
            let image = doc
                .cel_image(layer, frame)
                .ok_or_else(|| Error::Internal(format!("cel ({layer}, {frame}) missing")))?;
            grown_to_cover(image, cel.offset(), need)?
        }
        None => grown_to_cover(&Image::transparent(1, 1)?, IVec2::ZERO, need)?,
    };
    ensure_cel(doc, layer, frame)?;
    if let Some((image, offset)) = grown {
        let old_offset = doc
            .cel(layer, frame)
            .ok_or_else(|| Error::Internal(format!("cel ({layer}, {frame}) missing after grow")))?
            .offset();
        doc.set_cel_image(layer, frame, image)?;
        let delta = IVec2::new(offset.x - old_offset.x, offset.y - old_offset.y);
        doc.shift_link_group_offsets(layer, frame, delta)?;
        doc.cel_mut(layer, frame)
            .ok_or_else(|| Error::Internal(format!("cel ({layer}, {frame}) missing after grow")))?
            .set_offset(offset);
    }

    let offset = doc
        .cel(layer, frame)
        .ok_or_else(|| Error::Internal(format!("cel ({layer}, {frame}) missing after paint")))?
        .offset();
    let image = doc
        .cel_image_mut(layer, frame)
        .ok_or_else(|| Error::Internal(format!("cel ({layer}, {frame}) missing after paint")))?;
    for &(x, y) in points {
        let ix = x - offset.x;
        let iy = y - offset.y;
        if ix < 0 || iy < 0 {
            continue;
        }
        let pixel = match erase_strength {
            Some(strength) => {
                let old = image.get_pixel(ix as u32, iy as u32).ok_or_else(|| {
                    Error::Internal("erase pixel out of image bounds".to_string())
                })?;
                let alpha = ((u16::from(old.a) * u16::from(255 - strength) + 127) / 255) as u8;
                Color::rgba(old.r, old.g, old.b, alpha)
            }
            None => color,
        };
        image.set_pixel(ix as u32, iy as u32, pixel)?;
    }

    let effect = CommandEffect {
        changed: Some(need),
        layer_ids: vec![layer.clone()],
        frame_ids: vec![frame.clone()],
    };
    Ok((
        effect,
        Inverse::CelPainted {
            layer: layer.clone(),
            frame: frame.clone(),
            existed_before,
            before_size,
            before_offset,
            rect,
            before_pixels,
        },
    ))
}

/// Paste RGBA bytes at a canvas rect, growing the cel when the rect falls
/// outside it.
///
/// This is the clipboard counterpart of [`apply_cel_paint_pixels`]: transparent
/// bytes overwrite the destination, and the whole paste is one undo step.
fn apply_cel_paste_pixels(
    doc: &mut Document,
    layer: &LayerId,
    frame: &FrameId,
    rect: &IRect,
    pixels: &[u8],
    selection: Option<&SelectionMask>,
) -> Result<(CommandEffect, Inverse), Error> {
    validate_cel_target(doc, layer, frame)?;
    if rect.width == 0 || rect.height == 0 {
        return Err(Error::InvalidArgument(format!(
            "paste rect must have positive size (got {}x{})",
            rect.width, rect.height
        )));
    }
    if let Some(mask) = selection {
        mask.validate()?;
        if mask.bounds() != *rect {
            return Err(Error::InvalidArgument(format!(
                "paste selection bounds {:?} != rect {:?}",
                mask.bounds(),
                rect
            )));
        }
        if mask.is_empty() {
            return Ok((CommandEffect::none(), Inverse::Noop));
        }
    }
    let expected = u64::from(rect.width)
        .checked_mul(u64::from(rect.height))
        .and_then(|v| v.checked_mul(4))
        .ok_or_else(|| Error::InvalidArgument("paste size overflows byte length".to_string()))?;
    if pixels.len() as u64 != expected {
        return Err(Error::InvalidArgument(format!(
            "pixels length {} != expected {expected} ({}x{}x4)",
            pixels.len(),
            rect.width,
            rect.height
        )));
    }

    // A masked paste keeps unselected destination pixels. Patch those bytes
    // before growing so the existing write path stays unchanged.
    let masked_pixels;
    let pixels = if let Some(mask) = selection {
        let mut copy = pixels.to_vec();
        let target = doc.cel(layer, frame).and_then(|cel| {
            doc.cel_image(layer, frame)
                .map(|image| (cel.offset(), image))
        });
        for row in 0..rect.height as usize {
            for col in 0..rect.width as usize {
                let x = rect.x + col as i32;
                let y = rect.y + row as i32;
                if mask.contains(x, y) {
                    continue;
                }
                let dst = (row * rect.width as usize + col) * 4;
                if let Some((offset, image)) = target {
                    let ix = x - offset.x;
                    let iy = y - offset.y;
                    if ix >= 0 && iy >= 0 {
                        if let Some(pixel) = image.get_pixel(ix as u32, iy as u32) {
                            copy[dst..dst + 4]
                                .copy_from_slice(&[pixel.r, pixel.g, pixel.b, pixel.a]);
                            continue;
                        }
                    }
                }
                copy[dst..dst + 4].fill(0);
            }
        }
        masked_pixels = copy;
        &masked_pixels[..]
    } else {
        pixels
    };

    let need = *rect;
    let existed_before = doc.cel(layer, frame).is_some();
    let (before_size, before_offset, before_rect, before_pixels) = match doc.cel(layer, frame) {
        Some(cel) => {
            let offset = cel.offset();
            let image = doc
                .cel_image(layer, frame)
                .ok_or_else(|| Error::Internal(format!("cel ({layer}, {frame}) missing")))?;
            let (rect, pixels) = before_pixels_for(image, offset, need);
            ((image.width(), image.height()), offset, rect, pixels)
        }
        None => ((0, 0), IVec2::ZERO, IRect::new(0, 0, 0, 0), Vec::new()),
    };

    // Grow first: a paste outside the cel limits must fail without touching
    // the document, exactly like painting.
    let grown = match doc.cel(layer, frame) {
        Some(cel) => {
            let image = doc
                .cel_image(layer, frame)
                .ok_or_else(|| Error::Internal(format!("cel ({layer}, {frame}) missing")))?;
            grown_to_cover(image, cel.offset(), need)?
        }
        None => grown_to_cover(&Image::transparent(1, 1)?, IVec2::ZERO, need)?,
    };
    ensure_cel(doc, layer, frame)?;
    if let Some((image, offset)) = grown {
        let old_offset = doc
            .cel(layer, frame)
            .ok_or_else(|| Error::Internal(format!("cel ({layer}, {frame}) missing after grow")))?
            .offset();
        doc.set_cel_image(layer, frame, image)?;
        let delta = IVec2::new(offset.x - old_offset.x, offset.y - old_offset.y);
        doc.shift_link_group_offsets(layer, frame, delta)?;
        doc.cel_mut(layer, frame)
            .ok_or_else(|| Error::Internal(format!("cel ({layer}, {frame}) missing after grow")))?
            .set_offset(offset);
    }

    let offset = doc
        .cel(layer, frame)
        .ok_or_else(|| Error::Internal(format!("cel ({layer}, {frame}) missing after paste")))?
        .offset();
    let image = doc
        .cel_image_mut(layer, frame)
        .ok_or_else(|| Error::Internal(format!("cel ({layer}, {frame}) missing after paste")))?;
    let ix = i64::from(rect.x) - i64::from(offset.x);
    let iy = i64::from(rect.y) - i64::from(offset.y);
    let ix = u32::try_from(ix)
        .map_err(|_| Error::Internal("pasted rect is left of the cel image".to_string()))?;
    let iy = u32::try_from(iy)
        .map_err(|_| Error::Internal("pasted rect is above the cel image".to_string()))?;
    image.write_region(ix, iy, rect.width, rect.height, pixels)?;

    let effect = CommandEffect {
        changed: Some(need),
        layer_ids: vec![layer.clone()],
        frame_ids: vec![frame.clone()],
    };
    Ok((
        effect,
        Inverse::CelPainted {
            layer: layer.clone(),
            frame: frame.clone(),
            existed_before,
            before_size,
            before_offset,
            rect: before_rect,
            before_pixels,
        },
    ))
}

fn apply_cel_link(
    doc: &mut Document,
    layer: &LayerId,
    frame: &FrameId,
    target_layer: &LayerId,
    target_frame: &FrameId,
) -> Result<(CommandEffect, Inverse), Error> {
    validate_cel_target(doc, layer, frame)?;
    if layer != target_layer {
        return Err(Error::InvalidArgument(
            "linked cels must share one layer".to_string(),
        ));
    }
    if frame == target_frame {
        return Err(Error::InvalidArgument(
            "a cel cannot link to itself".to_string(),
        ));
    }
    let source_before = doc.cel(layer, frame).cloned();
    let target_index = doc.cel_index(target_layer, target_frame).ok_or_else(|| {
        Error::NotFound(format!(
            "cel ({target_layer}, {target_frame}) does not exist"
        ))
    })?;
    let target_group = doc
        .cel(target_layer, target_frame)
        .ok_or_else(|| Error::Internal("target cel missing".to_string()))?
        .link_group()
        .map(str::to_string);
    if let Some(source_group) = source_before.as_ref().and_then(|cel| cel.link_group()) {
        if target_group.as_deref() != Some(source_group) {
            // Moving a linked cel to another group would orphan its old group
            // and its shared image; the UI is unlink-then-link.
            return Err(Error::InvalidArgument(
                "cel is already linked; unlink it before linking to another group".to_string(),
            ));
        }
    }
    if source_before.is_none() {
        // Linking an empty frame is allowed: create its cel, then join. Do it
        // after every fallible validation so a rejected link cannot leave a
        // stray cel behind.
        ensure_cel(doc, layer, frame)?;
    }
    let source_index = doc
        .cel_index(layer, frame)
        .ok_or_else(|| Error::Internal("source cel missing after ensure".to_string()))?;
    let (group, created) = match target_group {
        Some(group) => (group, false),
        None => {
            let group = next_id("K", &doc.link_group_ids(), doc);
            doc.start_link_group(target_index, group.clone())?;
            (group, true)
        }
    };
    if doc
        .cel(layer, frame)
        .ok_or_else(|| Error::Internal("source cel missing".to_string()))?
        .link_group()
        == Some(group.as_str())
    {
        return Ok((CommandEffect::none(), Inverse::Noop));
    }
    doc.join_link_group(source_index, &group)?;
    let canvas = doc.canvas();
    let effect = CommandEffect {
        changed: Some(IRect::new(0, 0, canvas.width, canvas.height)),
        layer_ids: vec![layer.clone()],
        frame_ids: vec![frame.clone(), target_frame.clone()],
    };
    Ok((
        effect,
        Inverse::CelLinked {
            source: source_before,
            source_layer: layer.clone(),
            source_frame: frame.clone(),
            group,
            created,
            target_layer: target_layer.clone(),
            target_frame: target_frame.clone(),
        },
    ))
}

fn apply_cel_unlink(
    doc: &mut Document,
    layer: &LayerId,
    frame: &FrameId,
) -> Result<(CommandEffect, Inverse), Error> {
    validate_cel_target(doc, layer, frame)?;
    let index = doc
        .cel_index(layer, frame)
        .ok_or_else(|| Error::NotFound(format!("cel ({layer}, {frame}) does not exist")))?;
    let before = doc
        .cel(layer, frame)
        .ok_or_else(|| Error::Internal("cel missing".to_string()))?
        .clone();
    if before.link_group().is_none() {
        return Ok((CommandEffect::none(), Inverse::Noop));
    }
    let group_removed = doc.unlink_cel(index)?;
    let canvas = doc.canvas();
    let effect = CommandEffect {
        changed: Some(IRect::new(0, 0, canvas.width, canvas.height)),
        layer_ids: vec![layer.clone()],
        frame_ids: vec![frame.clone()],
    };
    Ok((
        effect,
        Inverse::CelUnlinked {
            before,
            group_removed,
        },
    ))
}

fn apply_cel_set_offset(
    doc: &mut Document,
    layer: &LayerId,
    frame: &FrameId,
    offset: IVec2,
) -> Result<(CommandEffect, Inverse), Error> {
    validate_cel_target(doc, layer, frame)?;
    crate::document::validate_cel_offset(offset)?;
    let existed_before = doc.cel(layer, frame).is_some();
    let before_offset = doc
        .cel(layer, frame)
        .map(|c| c.offset())
        .unwrap_or(IVec2::ZERO);
    ensure_cel(doc, layer, frame)?;
    doc.cel_mut(layer, frame)
        .ok_or_else(|| Error::Internal(format!("cel ({layer}, {frame}) missing after ensure")))?
        .set_offset(offset);
    let effect = CommandEffect {
        changed: None,
        layer_ids: vec![layer.clone()],
        frame_ids: vec![frame.clone()],
    };
    Ok((
        effect,
        Inverse::CelOffset {
            layer: layer.clone(),
            frame: frame.clone(),
            existed_before,
            before_offset,
        },
    ))
}

fn apply_palette_set(
    doc: &mut Document,
    index: usize,
    color: Color,
) -> Result<(CommandEffect, Inverse), Error> {
    let before = doc.palette().clone();
    doc.palette_mut().set(index, color)?;
    Ok((CommandEffect::none(), Inverse::PaletteSet { before }))
}

fn apply_palette_insert(
    doc: &mut Document,
    index: usize,
    color: Color,
) -> Result<(CommandEffect, Inverse), Error> {
    let before = doc.palette().clone();
    doc.palette_mut().insert(index, color)?;
    Ok((CommandEffect::none(), Inverse::PaletteSet { before }))
}

fn apply_palette_remove(
    doc: &mut Document,
    index: usize,
) -> Result<(CommandEffect, Inverse), Error> {
    let before = doc.palette().clone();
    doc.palette_mut().remove(index)?;
    Ok((CommandEffect::none(), Inverse::PaletteSet { before }))
}

fn apply_palette_move(
    doc: &mut Document,
    from: usize,
    to: usize,
) -> Result<(CommandEffect, Inverse), Error> {
    let before = doc.palette().clone();
    doc.palette_mut().move_to(from, to)?;
    Ok((CommandEffect::none(), Inverse::PaletteSet { before }))
}

fn apply_palette_replace(
    doc: &mut Document,
    colors: &[Color],
) -> Result<(CommandEffect, Inverse), Error> {
    let before = doc.palette().clone();
    doc.palette_mut().replace(colors.to_vec())?;
    Ok((CommandEffect::none(), Inverse::PaletteSet { before }))
}

fn apply_palette_set_meta(
    doc: &mut Document,
    name: Option<String>,
    columns: Option<u8>,
) -> Result<(CommandEffect, Inverse), Error> {
    let before = doc.palette().clone();
    let normalized = name
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_string);
    if before.name().map(str::to_string) == normalized && before.columns() == columns {
        return Ok((CommandEffect::none(), Inverse::Noop));
    }
    doc.palette_mut().set_meta(name, columns)?;
    Ok((CommandEffect::none(), Inverse::PaletteSet { before }))
}

/// Iterative 4-connected flood fill; the explicit stack avoids recursion limits
/// on a 256×256 canvas.
fn flood_contiguous(
    image: &Image,
    sx: u32,
    sy: u32,
    target: Color,
    tolerance: u8,
) -> Vec<(u32, u32)> {
    let w = image.width();
    let h = image.height();
    let mut visited = vec![false; (w as usize) * (h as usize)];
    let mut stack = vec![(sx, sy)];
    let mut out = Vec::new();
    while let Some((x, y)) = stack.pop() {
        if x >= w || y >= h {
            continue;
        }
        let idx = y as usize * w as usize + x as usize;
        if visited[idx] {
            continue;
        }
        visited[idx] = true;
        if image
            .get_pixel(x, y)
            .is_none_or(|pixel| !colors_match(pixel, target, tolerance))
        {
            continue;
        }
        out.push((x, y));
        if x > 0 {
            stack.push((x - 1, y));
        }
        stack.push((x + 1, y));
        if y > 0 {
            stack.push((x, y - 1));
        }
        stack.push((x, y + 1));
    }
    out
}

/// Collect every pixel equal to `target` (used by `contiguous: false`).
fn all_matching(image: &Image, target: Color, tolerance: u8) -> Vec<(u32, u32)> {
    let mut out = Vec::new();
    for y in 0..image.height() {
        for x in 0..image.width() {
            if image
                .get_pixel(x, y)
                .is_some_and(|pixel| colors_match(pixel, target, tolerance))
            {
                out.push((x, y));
            }
        }
    }
    out
}

fn colors_match(a: Color, b: Color, tolerance: u8) -> bool {
    fn diff(a: u8, b: u8) -> u8 {
        a.abs_diff(b)
    }
    diff(a.r, b.r) <= tolerance
        && diff(a.g, b.g) <= tolerance
        && diff(a.b, b.b) <= tolerance
        && diff(a.a, b.a) <= tolerance
}

/// Deterministic, collision-free id: `prefix + (max_numeric + 1)`, scanning
/// upward past any pre-existing or load-reserved ids. Does not depend on map
/// iteration order.
fn next_id(prefix: &str, existing: &[String], doc: &Document) -> String {
    let mut max: u64 = 0;
    for id in existing {
        if let Some(rest) = id.strip_prefix(prefix) {
            if let Ok(n) = rest.parse::<u64>() {
                max = max.max(n);
            }
        }
    }
    loop {
        max += 1;
        let candidate = format!("{prefix}{max}");
        if !existing.iter().any(|id| id == &candidate) && !doc.is_reserved_id(&candidate) {
            return candidate;
        }
    }
}
