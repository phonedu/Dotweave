//! Structural and rendered-pixel diff between two document snapshots.
//!
//! The report is deliberately data-only: every difference the MCP
//! `document.diff` tool reports is derived here from `Document` getters and
//! the same `pixel-render` path used by previews/exports.

use std::collections::{BTreeMap, BTreeSet};

use pixel_core::Document;
use pixel_render::render_frame;
use serde_json::{json, Value};

fn layer_fields(
    from: &pixel_core::document::Layer,
    to: &pixel_core::document::Layer,
) -> Vec<&'static str> {
    let mut fields = Vec::new();
    if from.name() != to.name() {
        fields.push("name");
    }
    if from.visible() != to.visible() {
        fields.push("visible");
    }
    if from.locked() != to.locked() {
        fields.push("locked");
    }
    if from.opacity() != to.opacity() {
        fields.push("opacity");
    }
    if from.color() != to.color() {
        fields.push("color");
    }
    if from.blend() != to.blend() {
        fields.push("blend");
    }
    if from.group() != to.group() {
        fields.push("group");
    }
    if from.is_group() != to.is_group() {
        fields.push("isGroup");
    }
    fields
}

fn set_diff(before: BTreeSet<String>, after: BTreeSet<String>) -> (Vec<String>, Vec<String>) {
    let added = after.difference(&before).cloned().collect();
    let removed = before.difference(&after).cloned().collect();
    (added, removed)
}

fn cel_map(doc: &Document) -> BTreeMap<String, &pixel_core::document::Cel> {
    doc.cels()
        .iter()
        .map(|cel| {
            (
                format!("{}/{}", cel.layer().as_str(), cel.frame().as_str()),
                cel,
            )
        })
        .collect()
}

fn palette_diff(from: &Document, to: &Document) -> Value {
    let before = from.palette().colors();
    let after = to.palette().colors();
    let common = before.len().min(after.len());
    let mut changed = Vec::new();
    for index in 0..common {
        if before[index] != after[index] {
            changed.push(index);
        }
    }
    json!({
        "changed": from.palette() != to.palette(),
        "fromCount": before.len(),
        "toCount": after.len(),
        "changedIndices": changed,
        "fromColors": before,
        "toColors": after,
    })
}

fn tags_value(from: &Document, to: &Document) -> Value {
    let before: BTreeMap<&str, &pixel_core::document::Tag> =
        from.tags().iter().map(|tag| (tag.id(), tag)).collect();
    let after: BTreeMap<&str, &pixel_core::document::Tag> =
        to.tags().iter().map(|tag| (tag.id(), tag)).collect();
    let before_keys: BTreeSet<String> = before.keys().map(|id| (*id).to_string()).collect();
    let after_keys: BTreeSet<String> = after.keys().map(|id| (*id).to_string()).collect();
    let (added, removed) = set_diff(before_keys, after_keys);
    let mut changed = Vec::new();
    for (id, to_tag) in &after {
        if let Some(from_tag) = before.get(id) {
            let mut fields = Vec::new();
            if from_tag.name() != to_tag.name() {
                fields.push("name");
            }
            if from_tag.from() != to_tag.from() {
                fields.push("from");
            }
            if from_tag.to() != to_tag.to() {
                fields.push("to");
            }
            if from_tag.color() != to_tag.color() {
                fields.push("color");
            }
            if from_tag.direction().as_str() != to_tag.direction().as_str() {
                fields.push("direction");
            }
            if !fields.is_empty() {
                changed.push(json!({ "id": id, "fields": fields }));
            }
        }
    }
    json!({ "added": added, "removed": removed, "changed": changed })
}

fn pixels_diff(from: &Document, to: &Document) -> Result<Value, String> {
    let from_canvas = from.canvas();
    let to_canvas = to.canvas();
    if from_canvas != to_canvas {
        return Ok(json!({
            "comparable": false,
            "reason": "canvas size changed",
            "totalChangedPixels": null,
            "bounds": null,
            "changedFrames": [],
        }));
    }
    let common_frames = from.frames().len().min(to.frames().len());
    let mut changed_frames = Vec::new();
    let mut total_changed = 0usize;
    let mut union: Option<(i32, i32, i32, i32)> = None;
    for index in 0..common_frames {
        let before = render_frame(from, index, false, 1)
            .map_err(|error| format!("render from frame {index}: {error}"))?;
        let after = render_frame(to, index, false, 1)
            .map_err(|error| format!("render to frame {index}: {error}"))?;
        let before_pixels = before.as_chunks::<4>().0;
        let after_pixels = after.as_chunks::<4>().0;
        let mut changed = 0usize;
        let mut bounds: Option<(i32, i32, i32, i32)> = None;
        for (pixel_index, (a, b)) in before_pixels.iter().zip(after_pixels.iter()).enumerate() {
            if a == b {
                continue;
            }
            changed += 1;
            let x = (pixel_index as u32 % from_canvas.width) as i32;
            let y = (pixel_index as u32 / from_canvas.width) as i32;
            bounds = Some(match bounds {
                None => (x, y, x, y),
                Some((min_x, min_y, max_x, max_y)) => {
                    (min_x.min(x), min_y.min(y), max_x.max(x), max_y.max(y))
                }
            });
            union = Some(match union {
                None => (x, y, x, y),
                Some((min_x, min_y, max_x, max_y)) => {
                    (min_x.min(x), min_y.min(y), max_x.max(x), max_y.max(y))
                }
            });
        }
        if changed > 0 {
            total_changed += changed;
            let bounds_json = bounds.map(|(x0, y0, x1, y1)| {
                json!({ "x": x0, "y": y0, "width": x1 - x0 + 1, "height": y1 - y0 + 1 })
            });
            changed_frames.push(json!({
                "index": index,
                "fromId": from.frames()[index].id(),
                "toId": to.frames()[index].id(),
                "changedPixels": changed,
                "bounds": bounds_json,
            }));
        }
    }
    let union_json = union.map(
        |(x0, y0, x1, y1)| json!({ "x": x0, "y": y0, "width": x1 - x0 + 1, "height": y1 - y0 + 1 }),
    );
    Ok(json!({
        "comparable": true,
        "totalChangedPixels": total_changed,
        "bounds": union_json,
        "changedFrames": changed_frames,
    }))
}

/// Compare two snapshots and return the MCP `document.diff` payload.
pub fn diff_documents(from: &Document, to: &Document) -> Result<Value, String> {
    let from_layers: BTreeMap<String, &pixel_core::document::Layer> = from
        .layers()
        .iter()
        .map(|layer| (layer.id().as_str().to_string(), layer))
        .collect();
    let to_layers: BTreeMap<String, &pixel_core::document::Layer> = to
        .layers()
        .iter()
        .map(|layer| (layer.id().as_str().to_string(), layer))
        .collect();
    let (layers_added, layers_removed) = set_diff(
        from_layers.keys().cloned().collect(),
        to_layers.keys().cloned().collect(),
    );
    let mut layers_changed = Vec::new();
    for (id, to_layer) in &to_layers {
        if let Some(from_layer) = from_layers.get(id) {
            let fields = layer_fields(from_layer, to_layer);
            if !fields.is_empty() {
                layers_changed.push(json!({ "id": id, "fields": fields }));
            }
        }
    }

    let from_frame_ids: BTreeSet<String> = from
        .frames()
        .iter()
        .map(|frame| frame.id().as_str().to_string())
        .collect();
    let to_frame_ids: BTreeSet<String> = to
        .frames()
        .iter()
        .map(|frame| frame.id().as_str().to_string())
        .collect();
    let (frames_added, frames_removed) = set_diff(from_frame_ids, to_frame_ids);
    let mut frames_changed = Vec::new();
    for to_frame in to.frames() {
        if let Some(from_frame) = from.frame(to_frame.id().as_str()) {
            if from_frame.duration_ms() != to_frame.duration_ms() {
                frames_changed.push(json!({
                    "id": to_frame.id(),
                    "fields": ["durationMs"],
                    "fromDurationMs": from_frame.duration_ms(),
                    "toDurationMs": to_frame.duration_ms(),
                }));
            }
        }
    }
    let frame_order_changed = from
        .frames()
        .iter()
        .map(|frame| frame.id().as_str())
        .filter(|id| to.frame(id).is_some())
        .collect::<Vec<_>>()
        != to
            .frames()
            .iter()
            .map(|frame| frame.id().as_str())
            .filter(|id| from.frame(id).is_some())
            .collect::<Vec<_>>();

    let from_cels = cel_map(from);
    let to_cels = cel_map(to);
    let (cels_added, cels_removed) = set_diff(
        from_cels.keys().cloned().collect(),
        to_cels.keys().cloned().collect(),
    );
    let mut cels_changed = Vec::new();
    for (key, to_cel) in &to_cels {
        if let Some(from_cel) = from_cels.get(key) {
            let mut fields = Vec::new();
            if from_cel.offset() != to_cel.offset() {
                fields.push("offset");
            }
            if from_cel.image().data() != to_cel.image().data()
                || from_cel.image().width() != to_cel.image().width()
                || from_cel.image().height() != to_cel.image().height()
            {
                fields.push("pixels");
            }
            if from_cel.link_group() != to_cel.link_group() {
                fields.push("linkGroup");
            }
            if !fields.is_empty() {
                cels_changed.push(json!({ "cel": key, "fields": fields }));
            }
        }
    }

    let pixels = pixels_diff(from, to)?;
    Ok(json!({
        "ok": true,
        "identical": from.hash() == to.hash(),
        "fromRevision": from.revision(),
        "toRevision": to.revision(),
        "fromHash": from.hash(),
        "toHash": to.hash(),
        "name": { "changed": from.name() != to.name(), "from": from.name(), "to": to.name() },
        "canvas": {
            "changed": from.canvas() != to.canvas(),
            "from": { "width": from.canvas().width, "height": from.canvas().height },
            "to": { "width": to.canvas().width, "height": to.canvas().height },
        },
        "background": {
            "changed": from.background_color() != to.background_color(),
            "from": from.background_color(),
            "to": to.background_color(),
        },
        "layers": {
            "added": layers_added,
            "removed": layers_removed,
            "changed": layers_changed,
            "orderChanged": from.layer_order() != to.layer_order(),
        },
        "frames": {
            "added": frames_added,
            "removed": frames_removed,
            "changed": frames_changed,
            "orderChanged": frame_order_changed,
        },
        "cels": {
            "added": cels_added,
            "removed": cels_removed,
            "changed": cels_changed,
        },
        "tags": tags_value(from, to),
        "palette": palette_diff(from, to),
        "pixels": pixels,
    }))
}
