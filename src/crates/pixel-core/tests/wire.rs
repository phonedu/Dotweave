//! Versioned command-envelope tests .
//!
//! Contracts pinned here:
//! - every `Edit` variant has a stable wire id and round-trips through
//!   `wire::encode` / `wire::decode`;
//! - decoding a command and applying it produces the same document hash as
//!   applying the original;
//! - a serialized command sequence replays to the same hash;
//! - unknown ids, unsupported versions, missing params and revision conflicts
//!   are structured errors and leave the document untouched.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use pixel_core::wire::{self, WireCode};
use pixel_core::{
    apply_inverse, Cel, Color, Document, Edit, Editor, Error, Frame, IRect, IVec2, Image, Layer,
    Palette, SelectionMask, Size2,
};

fn fresh() -> Document {
    let mut doc = Document::new(Size2::new(8, 8), "wire").unwrap();
    doc.add_frame(Frame::new("F0").unwrap()).unwrap();
    doc.add_frame(Frame::new("F1").unwrap()).unwrap();
    doc.add_layer(Layer::new("L1", "Layer 1").unwrap()).unwrap();
    doc.add_layer(Layer::new("L2", "Layer 2").unwrap()).unwrap();
    for (layer, frame) in [("L1", "F0"), ("L1", "F1"), ("L2", "F0"), ("L2", "F1")] {
        doc.add_cel(
            Cel::new(
                format!("C_{layer}_{frame}"),
                layer,
                frame,
                Image::transparent(8, 8).unwrap(),
            )
            .unwrap(),
        )
        .unwrap();
    }
    doc.set_palette(Palette::default()).unwrap();
    doc
}

fn with_group(doc: &mut Document) {
    doc.add_layer(Layer::new_group("G1", "Group").unwrap())
        .unwrap();
}

fn rect(x: i32, y: i32, w: u32, h: u32) -> IRect {
    IRect::new(x, y, w, h)
}

fn rgba(n: usize, value: u8) -> Vec<u8> {
    vec![value; n * 4]
}

/// Apply `edit` directly and through the wire format on identical documents;
/// hashes and effects must match.
fn check(edit: Edit, prep: impl Fn(&mut Document)) {
    let mut direct = fresh();
    let mut decoded = fresh();
    prep(&mut direct);
    prep(&mut decoded);
    assert_eq!(direct.hash(), decoded.hash(), "prep diverged");

    let before_hash = direct.hash();
    let (_, inverse) = edit.apply(&mut direct).unwrap();
    apply_inverse(&inverse, &mut direct).unwrap();
    assert_eq!(
        direct.hash(),
        before_hash,
        "apply->revert changed the hash for {}",
        edit.command_id()
    );
    // Re-apply so the decoded run is compared against the same state.
    let (direct_effect, _) = edit.apply(&mut direct).unwrap();

    let value = wire::encode(&edit, None).unwrap();
    assert_eq!(value["id"], edit.command_id(), "id mismatch");
    assert_eq!(
        value["version"],
        edit.command_version().unwrap(),
        "version mismatch"
    );
    let roundtrip = wire::decode(&value).unwrap();
    assert_eq!(roundtrip.edit, edit, "round-trip changed the command");
    assert_eq!(roundtrip.expected_revision, None);
    let (decoded_effect, _) = roundtrip.edit.apply(&mut decoded).unwrap();

    assert_eq!(
        direct.hash(),
        decoded.hash(),
        "hash mismatch for {}",
        edit.command_id()
    );
    assert_eq!(direct_effect, decoded_effect);
}

#[test]
fn command_ids_are_stable() {
    let expected = [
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
    assert_eq!(Edit::IDS, expected);
}

#[test]
fn every_variant_round_trips_and_applies_identically() {
    let color = Color::rgb(10, 20, 30);

    check(
        Edit::LayerAdd {
            id: None,
            name: Some("Ink".into()),
            index: None,
        },
        |_| {},
    );
    check(
        Edit::LayerAdd {
            id: Some("L9".into()),
            name: None,
            index: None,
        },
        |_| {},
    );
    check(
        Edit::LayerGroupAdd {
            id: None,
            name: Some("G".into()),
            index: None,
        },
        |_| {},
    );
    check(
        Edit::LayerGroupAdd {
            id: Some("G9".into()),
            name: None,
            index: None,
        },
        |_| {},
    );
    check(
        Edit::LayerUpdate {
            id: "L1".into(),
            name: Some("Base".into()),
            visible: Some(false),
            locked: Some(true),
            opacity: Some(128),
        },
        |_| {},
    );
    check(Edit::LayerRemove { id: "L2".into() }, |_| {});
    check(
        Edit::LayerReorder {
            id: "L1".into(),
            index: 1,
        },
        |_| {},
    );
    check(
        Edit::LayerReorderAfter {
            id: "L1".into(),
            after: "L2".into(),
        },
        |_| {},
    );
    check(
        Edit::LayerSetGroup {
            id: "L1".into(),
            group: Some("G1".into()),
        },
        with_group,
    );
    check(Edit::LayerUngroup { id: "G1".into() }, |doc| {
        with_group(doc);
        doc.set_layer_group("L1", Some("G1")).unwrap();
    });
    check(Edit::LayerMergeDown { id: "L2".into() }, |_| {});
    check(Edit::LayerFlatten {}, |_| {});
    check(
        Edit::FrameAdd {
            id: None,
            after: Some("F0".into()),
            duplicate: true,
        },
        |_| {},
    );
    check(Edit::FrameRemove { id: "F1".into() }, |_| {});
    check(
        Edit::FrameReorder {
            id: "F0".into(),
            index: 1,
        },
        |_| {},
    );
    check(
        Edit::FrameReorderAfter {
            id: "F0".into(),
            after: "F1".into(),
        },
        |_| {},
    );
    check(
        Edit::FrameSetDuration {
            id: "F0".into(),
            duration_ms: 120,
        },
        |_| {},
    );
    check(
        Edit::CelSetPixels {
            layer: "L1".into(),
            frame: "F0".into(),
            rect: rect(0, 0, 2, 2),
            pixels: rgba(4, 200),
        },
        |_| {},
    );
    check(
        Edit::CelSetImage {
            layer: "L1".into(),
            frame: "F0".into(),
            offset: IVec2::new(-2, 3),
            width: 2,
            height: 2,
            pixels: rgba(4, 42),
        },
        |_| {},
    );
    check(
        Edit::PaletteSetMeta {
            name: Some("Demo".into()),
            columns: Some(8),
        },
        |_| {},
    );
    check(
        Edit::CelFillRect {
            layer: "L1".into(),
            frame: "F0".into(),
            rect: rect(0, 0, 2, 2),
            color,
        },
        |_| {},
    );
    check(
        Edit::CelFloodFill {
            layer: "L1".into(),
            frame: "F0".into(),
            x: 0,
            y: 0,
            color,
            contiguous: true,
            tolerance: 0,
        },
        |_| {},
    );
    check(
        Edit::CelClearRect {
            layer: "L1".into(),
            frame: "F0".into(),
            rect: rect(1, 1, 2, 2),
            selection: None,
        },
        |doc| {
            Edit::CelFillRect {
                layer: "L1".into(),
                frame: "F0".into(),
                rect: rect(0, 0, 4, 4),
                color,
            }
            .apply(doc)
            .unwrap();
        },
    );
    check(
        Edit::CelSetOffset {
            layer: "L1".into(),
            frame: "F0".into(),
            offset: IVec2::new(-2, 3),
        },
        |_| {},
    );
    check(
        Edit::CelMoveSelection {
            layer: "L1".into(),
            frame: "F0".into(),
            rect: rect(0, 0, 2, 2),
            dx: 1,
            dy: 1,
            selection: None,
        },
        |doc| {
            Edit::CelFillRect {
                layer: "L1".into(),
                frame: "F0".into(),
                rect: rect(0, 0, 2, 2),
                color,
            }
            .apply(doc)
            .unwrap();
        },
    );
    check(
        Edit::CelPaintPixels {
            layer: "L1".into(),
            frame: "F0".into(),
            points: vec![(1, 1), (2, 2), (7, 7)],
            color,
        },
        |_| {},
    );
    check(
        Edit::CelPaintPixelsMasked {
            layer: "L1".into(),
            frame: "F0".into(),
            points: vec![(0, 0), (1, 1)],
            color,
            selection: SelectionMask::rect(IRect::new(1, 1, 1, 1)),
        },
        |_| {},
    );
    check(
        Edit::CelPaintPixelsMasked {
            layer: "L1".into(),
            frame: "F0".into(),
            points: vec![(0, 1), (2, 1)],
            color,
            selection: SelectionMask::from_bits_hex(IRect::new(0, 0, 3, 2), "28").unwrap(),
        },
        |_| {},
    );
    check(
        Edit::CelStroke {
            layer: "L1".into(),
            frame: "F0".into(),
            points: vec![(1, 1)],
            color,
            brush: pixel_core::BrushSpec {
                size: 2,
                shape: pixel_core::BrushShape::Square,
                opacity: 255,
                erase: false,
            },
            selection: None,
        },
        |_| {},
    );
    check(
        Edit::CelPastePixels {
            layer: "L1".into(),
            frame: "F0".into(),
            rect: rect(0, 0, 1, 1),
            pixels: rgba(1, 90),
            selection: None,
        },
        |_| {},
    );
    check(
        Edit::CelTransformSelection {
            layer: "L1".into(),
            frame: "F0".into(),
            selection: SelectionMask::rect(rect(0, 0, 2, 2)),
            target: rect(0, 0, 2, 2),
            flip_x: true,
            flip_y: false,
            quarter: 0,
        },
        |_| {},
    );
    check(
        Edit::CanvasCropToSelection {
            selection: SelectionMask::rect(rect(1, 1, 2, 2)),
        },
        |_| {},
    );
    check(
        Edit::CanvasResize {
            width: 10,
            height: 9,
            offset: IVec2::new(1, 1),
        },
        |_| {},
    );
    check(Edit::CanvasTrim {}, |_| {});
    check(
        Edit::CanvasScale {
            numerator: 2,
            denominator: 1,
        },
        |_| {},
    );
    check(Edit::CanvasFlip { horizontal: true }, |_| {});
    check(Edit::CanvasRotate { quarter: 1 }, |_| {});
    check(
        Edit::CelLink {
            layer: "L1".into(),
            frame: "F1".into(),
            target_layer: "L1".into(),
            target_frame: "F0".into(),
        },
        |_| {},
    );
    check(
        Edit::CelUnlink {
            layer: "L1".into(),
            frame: "F1".into(),
        },
        |doc| {
            Edit::CelLink {
                layer: "L1".into(),
                frame: "F1".into(),
                target_layer: "L1".into(),
                target_frame: "F0".into(),
            }
            .apply(doc)
            .unwrap();
        },
    );
    check(Edit::PaletteSet { index: 0, color }, |_| {});
    check(Edit::PaletteInsert { index: 1, color }, |_| {});
    check(Edit::PaletteRemove { index: 0 }, |_| {});
    check(Edit::PaletteMove { from: 1, to: 0 }, |_| {});
    check(
        Edit::PaletteReplace {
            colors: vec![color, Color::rgb(4, 5, 6)],
        },
        |_| {},
    );
    check(
        Edit::TagAdd {
            id: None,
            name: "Walk".into(),
            from: "F0".into(),
            to: "F1".into(),
            color,
            direction: "forward".into(),
        },
        |_| {},
    );
    check(
        Edit::TagUpdate {
            id: "T1".into(),
            name: Some("Run".into()),
            from: Some("F1".into()),
            to: Some("F0".into()),
            color: Some(Color::rgb(4, 5, 6)),
            direction: Some("ping_pong".into()),
        },
        |doc| {
            Edit::TagAdd {
                id: Some("T1".into()),
                name: "Walk".into(),
                from: "F0".into(),
                to: "F1".into(),
                color,
                direction: "forward".into(),
            }
            .apply(doc)
            .unwrap();
        },
    );
    check(Edit::TagRemove { id: "T1".into() }, |doc| {
        Edit::TagAdd {
            id: Some("T1".into()),
            name: "Walk".into(),
            from: "F0".into(),
            to: "F1".into(),
            color,
            direction: "forward".into(),
        }
        .apply(doc)
        .unwrap();
    });
}

#[test]
fn serialized_script_replays_to_the_same_hash() {
    let color = Color::rgb(1, 2, 3);
    let script = vec![
        Edit::CelPaintPixels {
            layer: "L1".into(),
            frame: "F0".into(),
            points: vec![(1, 1), (2, 2)],
            color,
        },
        Edit::CelFillRect {
            layer: "L1".into(),
            frame: "F0".into(),
            rect: rect(0, 0, 2, 2),
            color,
        },
        Edit::CelClearRect {
            layer: "L1".into(),
            frame: "F0".into(),
            rect: rect(1, 1, 1, 1),
            selection: None,
        },
        Edit::CelMoveSelection {
            layer: "L1".into(),
            frame: "F0".into(),
            rect: rect(0, 0, 2, 2),
            dx: 1,
            dy: 1,
            selection: None,
        },
        Edit::CelSetOffset {
            layer: "L1".into(),
            frame: "F0".into(),
            offset: IVec2::new(-1, 2),
        },
        Edit::CelPaintPixels {
            layer: "L1".into(),
            frame: "F0".into(),
            points: vec![(0, 0)],
            color,
        },
        Edit::LayerUpdate {
            id: "L1".into(),
            name: Some("Base".into()),
            visible: None,
            locked: None,
            opacity: None,
        },
        Edit::FrameSetDuration {
            id: "F0".into(),
            duration_ms: 120,
        },
        Edit::PaletteSet { index: 0, color },
        Edit::PaletteInsert { index: 1, color },
        Edit::PaletteMove { from: 1, to: 0 },
        Edit::PaletteRemove { index: 1 },
        Edit::PaletteReplace {
            colors: vec![color, Color::rgb(4, 5, 6)],
        },
        Edit::CelLink {
            layer: "L1".into(),
            frame: "F1".into(),
            target_layer: "L1".into(),
            target_frame: "F0".into(),
        },
        Edit::CelPaintPixels {
            layer: "L1".into(),
            frame: "F1".into(),
            points: vec![(3, 3)],
            color,
        },
        Edit::CelUnlink {
            layer: "L1".into(),
            frame: "F1".into(),
        },
    ];

    let mut direct = fresh();
    let mut wired = fresh();
    for edit in &script {
        edit.apply(&mut direct).unwrap();
        let json = wire::encode_json(edit, None).unwrap();
        let decoded = wire::decode_json(&json).unwrap();
        decoded.edit.apply(&mut wired).unwrap();
    }
    assert_eq!(direct.hash(), wired.hash());
}

#[test]
fn explicit_ids_and_anchors_replay_to_the_same_hash() {
    let script = vec![
        Edit::LayerAdd {
            id: Some("L9".into()),
            name: None,
            index: None,
        },
        Edit::FrameAdd {
            id: Some("F9".into()),
            after: None,
            duplicate: false,
        },
        Edit::LayerReorderAfter {
            id: "L1".into(),
            after: "L9".into(),
        },
        Edit::FrameReorderAfter {
            id: "F0".into(),
            after: "F9".into(),
        },
    ];
    let mut direct = fresh();
    let mut wired = fresh();
    for edit in &script {
        edit.apply(&mut direct).unwrap();
        let decoded = wire::decode_json(&wire::encode_json(edit, None).unwrap()).unwrap();
        decoded.edit.apply(&mut wired).unwrap();
    }
    assert_eq!(direct.hash(), wired.hash());
    assert!(wired.layer("L9").is_some() && wired.frame("F9").is_some());
}

#[test]
fn v1_add_payloads_still_decode_without_an_id() {
    for (id, params) in [
        (
            "layer.add",
            serde_json::json!({"name": null, "index": null}),
        ),
        (
            "layer.group_add",
            serde_json::json!({"name": null, "index": null}),
        ),
        (
            "frame.add",
            serde_json::json!({"after": null, "duplicate": false}),
        ),
        (
            "tag.add",
            serde_json::json!({
                "name": "Walk",
                "from": "F0",
                "to": "F1",
                "color": {"r": 1, "g": 2, "b": 3, "a": 255},
                "direction": "forward"
            }),
        ),
    ] {
        let value = serde_json::json!({"version": 1, "id": id, "params": params});
        let decoded = wire::decode(&value).unwrap();
        match decoded.edit {
            Edit::LayerAdd { id, .. } | Edit::LayerGroupAdd { id, .. } => assert!(id.is_none()),
            Edit::FrameAdd { id, .. } => assert!(id.is_none()),
            Edit::TagAdd { id, .. } => assert!(id.is_none()),
            _ => panic!("unexpected command for {id}"),
        }
    }

    // v1 carrying an id is accepted and behaves as an explicit id.
    let value = serde_json::json!({
        "version": 1,
        "id": "layer.add",
        "params": {"id": "L8", "name": null, "index": null}
    });
    match wire::decode(&value).unwrap().edit {
        Edit::LayerAdd { id, .. } => assert_eq!(id.as_deref(), Some("L8")),
        other => panic!("unexpected command {other:?}"),
    }
}

#[test]
fn v1_flood_fill_without_tolerance_decodes_as_zero() {
    let value = serde_json::json!({
        "version": 1,
        "id": "cel.flood_fill",
        "params": {
            "layer": "L1",
            "frame": "F0",
            "x": 0,
            "y": 0,
            "color": {"r": 1, "g": 2, "b": 3, "a": 255},
            "contiguous": true
        }
    });
    match wire::decode(&value).unwrap().edit {
        Edit::CelFloodFill { tolerance, .. } => assert_eq!(tolerance, 0),
        other => panic!("unexpected command {other:?}"),
    }
    let encoded = wire::encode(
        &Edit::CelFloodFill {
            layer: "L1".into(),
            frame: "F0".into(),
            x: 0,
            y: 0,
            color: Color::rgb(1, 2, 3),
            contiguous: true,
            tolerance: 0,
        },
        None,
    )
    .unwrap();
    assert!(encoded["params"].get("tolerance").is_none());
}

#[test]
fn v1_stroke_without_erase_decodes_and_v2_encodes_it() {
    let value = serde_json::json!({
        "version": 1,
        "id": "cel.stroke",
        "params": {
            "layer": "L1",
            "frame": "F0",
            "points": [[1, 1]],
            "color": {"r": 1, "g": 2, "b": 3, "a": 255},
            "brush": {"size": 1, "shape": "square", "opacity": 255, "erase": true}
        }
    });
    match wire::decode(&value).unwrap().edit {
        Edit::CelStroke { brush, .. } => assert!(!brush.erase, "v1 must ignore erase"),
        other => panic!("unexpected command {other:?}"),
    }

    let encoded = wire::encode(
        &Edit::CelStroke {
            layer: "L1".into(),
            frame: "F0".into(),
            points: vec![(1, 1)],
            color: Color::rgb(1, 2, 3),
            brush: pixel_core::BrushSpec {
                size: 1,
                shape: pixel_core::BrushShape::Square,
                opacity: 255,
                erase: true,
            },
            selection: None,
        },
        None,
    )
    .unwrap();
    assert_eq!(encoded["version"], 2);
    assert_eq!(encoded["params"]["brush"]["erase"], true);
    match wire::decode(&encoded).unwrap().edit {
        Edit::CelStroke { brush, .. } => assert!(brush.erase, "v2 erase bit was lost"),
        other => panic!("unexpected command {other:?}"),
    }
}

#[test]
fn command_versions_match_ids_in_order() {
    let ids: Vec<&str> = Edit::COMMAND_VERSIONS.iter().map(|(id, _)| *id).collect();
    assert_eq!(Edit::IDS, ids);
}

#[test]
fn unknown_id_is_reported_before_a_missing_version() {
    let value = serde_json::json!({"id": "nope.nope", "params": {}});
    assert_eq!(
        wire::decode(&value).unwrap_err().code,
        WireCode::UnknownCommand
    );
}

#[test]
fn unknown_command_is_structured() {
    let value = serde_json::json!({"version": 1, "id": "nope.nope", "params": {}});
    let error = wire::decode(&value).unwrap_err();
    assert_eq!(error.code, WireCode::UnknownCommand);
    assert!(error.message.contains("nope.nope"));
}

#[test]
fn unsupported_version_is_structured() {
    // layer.add is v2; palette.set is still v1. Each id checks its own version.
    let old_add = serde_json::json!({
        "version": 3,
        "id": "layer.add",
        "params": {"id": null, "name": null, "index": null}
    });
    assert_eq!(
        wire::decode(&old_add).unwrap_err().code,
        WireCode::UnsupportedVersion
    );
    let new_palette = serde_json::json!({
        "version": 2,
        "id": "palette.set",
        "params": {"index": 0, "color": {"r": 1, "g": 2, "b": 3, "a": 255}}
    });
    assert_eq!(
        wire::decode(&new_palette).unwrap_err().code,
        WireCode::UnsupportedVersion
    );
}

#[test]
fn command_versions_are_pinned_per_id() {
    let expected = [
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
    assert_eq!(Edit::COMMAND_VERSIONS, expected);
    assert!(Edit::IDS
        .iter()
        .all(|id| Edit::version_for_id(id).is_some()));
    for (id, version) in Edit::COMMAND_VERSIONS {
        assert!(
            Edit::accepts_version(id, *version),
            "table version rejected for {id}"
        );
    }
    assert_eq!(
        pixel_core::MAX_COMMAND_VERSION,
        Edit::COMMAND_VERSIONS
            .iter()
            .map(|(_, version)| *version)
            .max()
            .unwrap()
    );
}

#[test]
fn missing_or_malformed_params_are_invalid() {
    let missing = serde_json::json!({"version": 2, "id": "layer.add"});
    assert_eq!(wire::decode(&missing).unwrap_err().code, WireCode::Invalid);

    let not_an_object = serde_json::json!({"version": 2, "id": "layer.add", "params": []});
    assert_eq!(
        wire::decode(&not_an_object).unwrap_err().code,
        WireCode::Invalid
    );

    let bad_field = serde_json::json!({
        "version": 1,
        "id": "layer.remove",
        "params": {"id": 7}
    });
    assert_eq!(
        wire::decode(&bad_field).unwrap_err().code,
        WireCode::Invalid
    );

    let bad_json = "{\"version\": 1,";
    assert_eq!(
        wire::decode_json(bad_json).unwrap_err().code,
        WireCode::Invalid
    );
}

#[test]
fn expected_revision_is_envelope_level() {
    let edit = Edit::LayerUpdate {
        id: "L1".into(),
        name: Some("Base".into()),
        visible: None,
        locked: None,
        opacity: None,
    };
    let json = wire::encode_json(&edit, Some(7)).unwrap();
    let decoded = wire::decode_json(&json).unwrap();
    assert_eq!(decoded.edit, edit);
    assert_eq!(decoded.expected_revision, Some(7));

    let mut editor = Editor::new(fresh());
    let revision = editor.document().revision();
    editor
        .dispatch_expecting(decoded.edit.clone(), revision)
        .unwrap();

    let stale = decoded.edit;
    let error = editor.dispatch_expecting(stale, revision).unwrap_err();
    assert!(matches!(error, Error::Conflict(_)));
}

#[test]
fn failed_decode_does_not_touch_the_document() {
    let editor = Editor::new(fresh());
    let before = editor.document().hash();
    let value = serde_json::json!({
        "version": 1,
        "id": "cel.flood_fill",
        "params": {"layer": "L1"}
    });
    assert!(wire::decode(&value).is_err());
    assert_eq!(editor.document().hash(), before);
}

#[test]
fn v1_selection_commands_decode_without_a_mask_and_v2_carries_it() {
    let clear = serde_json::json!({
        "version": 1,
        "id": "cel.clear_rect",
        "params": {
            "layer": "L1", "frame": "F0",
            "rect": {"x": 0, "y": 0, "width": 2, "height": 2},
            "selection": {"bounds": {"x": 0, "y": 0, "width": 2, "height": 2}, "bits": "01"}
        }
    });
    match wire::decode(&clear).unwrap().edit {
        Edit::CelClearRect { selection, .. } => {
            assert!(selection.is_none(), "v1 must ignore a forward-encoded mask")
        }
        other => panic!("unexpected command {other:?}"),
    }

    let move_v1 = serde_json::json!({
        "version": 1,
        "id": "cel.move_selection",
        "params": {"layer": "L1", "frame": "F0", "rect": {"x": 0, "y": 0, "width": 2, "height": 2}, "dx": 1, "dy": 0}
    });
    match wire::decode(&move_v1).unwrap().edit {
        Edit::CelMoveSelection { selection, .. } => assert!(selection.is_none()),
        other => panic!("unexpected command {other:?}"),
    }

    let paste_v1 = serde_json::json!({
        "version": 1,
        "id": "cel.paste_pixels",
        "params": {"layer": "L1", "frame": "F0", "rect": {"x": 0, "y": 0, "width": 2, "height": 2}, "pixels": [1, 2, 3, 4]}
    });
    match wire::decode(&paste_v1).unwrap().edit {
        Edit::CelPastePixels { selection, .. } => assert!(selection.is_none()),
        other => panic!("unexpected command {other:?}"),
    }

    let mask = SelectionMask::from_points(IRect::new(0, 0, 2, 2), &[(0, 0)]).unwrap();
    let encoded = wire::encode(
        &Edit::CelMoveSelection {
            layer: "L1".into(),
            frame: "F0".into(),
            rect: IRect::new(0, 0, 2, 2),
            dx: 1,
            dy: 0,
            selection: Some(mask),
        },
        None,
    )
    .unwrap();
    assert_eq!(encoded["version"], 2);
    assert_eq!(encoded["params"]["selection"]["bits"], "01");
}
