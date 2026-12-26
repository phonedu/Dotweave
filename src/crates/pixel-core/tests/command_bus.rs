//! Integration tests for the command bus, transactions, and history.
//!
//! `docs/ARCHITECTURE.md` and

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use pixel_core::{
    apply_inverse, BrushShape, BrushSpec, Cel, Color, Document, Edit, Editor, Error, Frame, IRect,
    IVec2, Image, Layer, Palette, SelectionMask, Size2, Tag, TagDirection,
};

/// A small document: `w`×`h`, one layer `L1`, one frame `F0`, one transparent
/// cel `C0`, and the default 16-color palette.
fn make_doc(w: u32, h: u32) -> Document {
    let mut doc = Document::new(Size2::new(w, h), "test").unwrap();
    doc.add_frame(Frame::new("F0").unwrap()).unwrap();
    doc.add_layer(Layer::new("L1", "Layer 1").unwrap()).unwrap();
    let img = Image::transparent(w, h).unwrap();
    doc.add_cel(Cel::new("C0", "L1", "F0", img).unwrap())
        .unwrap();
    doc.set_palette(Palette::default()).unwrap();
    doc
}

/// A document with two layers (`L1`, `L2`), each with a transparent cel on `F0`.
fn make_two_layer_doc() -> Document {
    let mut doc = Document::new(Size2::new(4, 4), "two").unwrap();
    doc.add_frame(Frame::new("F0").unwrap()).unwrap();
    doc.add_layer(Layer::new("L1", "Layer 1").unwrap()).unwrap();
    doc.add_layer(Layer::new("L2", "Layer 2").unwrap()).unwrap();
    for id in ["L1", "L2"] {
        let img = Image::transparent(4, 4).unwrap();
        doc.add_cel(Cel::new(format!("C_{id}"), id, "F0", img).unwrap())
            .unwrap();
    }
    doc.set_palette(Palette::default()).unwrap();
    doc
}

/// Apply an edit then replay its inverse and assert the document hash is
/// unchanged (the apply→revert identity contract).
fn assert_identity(edit: Edit, doc: &Document) {
    let before = doc.hash();
    let mut d = doc.clone();
    let (_, inverse) = edit.apply(&mut d).unwrap();
    apply_inverse(&inverse, &mut d).unwrap();
    assert_eq!(
        d.hash(),
        before,
        "apply->revert changed the hash for edit {:?}",
        edit
    );
}

fn rect(x: i32, y: i32, w: u32, h: u32) -> IRect {
    IRect::new(x, y, w, h)
}

fn rgba(n: usize, v: u8) -> Vec<u8> {
    vec![v; n * 4]
}

#[test]
fn palette_metadata_is_versioned_and_undoable() {
    let mut e = Editor::new(make_doc(4, 4));
    let before = e.document().hash();
    e.dispatch(Edit::PaletteSetMeta {
        name: Some("Demo".into()),
        columns: Some(8),
    })
    .unwrap();
    assert_eq!(e.document().palette().name(), Some("Demo"));
    assert_eq!(e.document().palette().columns(), Some(8));
    assert_ne!(
        e.document().hash(),
        before,
        "palette metadata is not hashed"
    );
    e.undo().unwrap();
    assert_eq!(e.document().hash(), before);

    e.dispatch(Edit::PaletteSetMeta {
        name: Some("Demo".into()),
        columns: None,
    })
    .unwrap();
    let depth = e.history_status().undo;
    e.dispatch(Edit::PaletteSetMeta {
        name: Some(" Demo ".into()),
        columns: None,
    })
    .unwrap();
    assert_eq!(e.document().palette().name(), Some("Demo"));
    assert_eq!(
        e.history_status().undo,
        depth,
        "padded name pushed a no-op step"
    );

    for columns in [0, 33] {
        assert!(matches!(
            e.dispatch(Edit::PaletteSetMeta {
                name: None,
                columns: Some(columns),
            }),
            Err(Error::InvalidArgument(_))
        ));
    }
    assert!(matches!(
        e.dispatch(Edit::PaletteSetMeta {
            name: Some("x".repeat(129)),
            columns: None,
        }),
        Err(Error::InvalidArgument(_))
    ));
}

#[test]
fn every_edit_is_apply_revert_identity() {
    // LayerAdd (append + explicit index)
    assert_identity(
        Edit::LayerAdd {
            id: None,
            name: None,
            index: None,
        },
        &make_doc(4, 4),
    );
    assert_identity(
        Edit::LayerAdd {
            id: None,
            name: Some("BG".to_string()),
            index: Some(0),
        },
        &make_doc(4, 4),
    );

    // LayerUpdate
    assert_identity(
        Edit::LayerUpdate {
            id: "L1".to_string(),
            name: Some("renamed".to_string()),
            visible: Some(false),
            locked: Some(true),
            opacity: Some(128),
        },
        &make_doc(4, 4),
    );

    // LayerRemove (two-layer doc)
    assert_identity(
        Edit::LayerRemove {
            id: "L2".to_string(),
        },
        &make_two_layer_doc(),
    );

    // LayerReorder
    assert_identity(
        Edit::LayerReorder {
            id: "L1".to_string(),
            index: 1,
        },
        &make_two_layer_doc(),
    );

    // FrameAdd (empty + duplicate)
    assert_identity(
        Edit::FrameAdd {
            id: None,
            after: None,
            duplicate: false,
        },
        &make_doc(4, 4),
    );
    // Paint a pixel on F0 then duplicate the frame.
    let mut editor = Editor::new(make_doc(4, 4));
    editor
        .dispatch(Edit::CelFillRect {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            rect: rect(0, 0, 2, 2),
            color: Color::rgb(1, 2, 3),
        })
        .unwrap();
    let doc = editor.document().clone();
    assert_identity(
        Edit::FrameAdd {
            id: None,
            after: Some("F0".to_string()),
            duplicate: true,
        },
        &doc,
    );

    // FrameRemove (needs two frames)
    let mut two_frames = make_doc(4, 4);
    two_frames.add_frame(Frame::new("F1").unwrap()).unwrap();
    assert_identity(
        Edit::FrameRemove {
            id: "F1".to_string(),
        },
        &two_frames,
    );
    assert_identity(
        Edit::FrameReorder {
            id: "F0".to_string(),
            index: 1,
        },
        &two_frames,
    );
    assert_identity(
        Edit::FrameSetDuration {
            id: "F0".to_string(),
            duration_ms: 250,
        },
        &two_frames,
    );

    // CelSetPixels
    assert_identity(
        Edit::CelSetPixels {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            rect: rect(1, 1, 2, 2),
            pixels: rgba(4, 7),
        },
        &make_doc(4, 4),
    );

    // CelSetImage (replace and create)
    assert_identity(
        Edit::CelSetImage {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            offset: IVec2::new(-1, 2),
            width: 2,
            height: 2,
            pixels: rgba(4, 9),
        },
        &make_doc(4, 4),
    );
    // CelPastePixels
    assert_identity(
        Edit::CelPastePixels {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            rect: rect(1, 1, 2, 2),
            pixels: rgba(4, 7),
            selection: None,
        },
        &make_doc(4, 4),
    );

    // CelFillRect
    assert_identity(
        Edit::CelFillRect {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            rect: rect(0, 0, 4, 4),
            color: Color::rgb(9, 9, 9),
        },
        &make_doc(4, 4),
    );

    // CelFloodFill (contiguous and non-contiguous)
    assert_identity(
        Edit::CelFloodFill {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            x: 0,
            y: 0,
            color: Color::rgb(5, 5, 5),
            contiguous: true,
            tolerance: 0,
        },
        &make_doc(4, 4),
    );
    assert_identity(
        Edit::CelFloodFill {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            x: 3,
            y: 3,
            color: Color::rgb(5, 5, 5),
            contiguous: false,
            tolerance: 0,
        },
        &make_doc(4, 4),
    );

    // CelClearRect
    assert_identity(
        Edit::CelClearRect {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            rect: rect(0, 0, 4, 4),
            selection: None,
        },
        &make_doc(4, 4),
    );

    // CelSetOffset
    assert_identity(
        Edit::CelSetOffset {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            offset: IVec2::new(-3, 2),
        },
        &make_doc(4, 4),
    );

    // PaletteSet (update in place + append)
    assert_identity(
        Edit::PaletteSet {
            index: 1,
            color: Color::rgb(200, 100, 50),
        },
        &make_doc(4, 4),
    );
    assert_identity(
        Edit::PaletteSet {
            index: 16,
            color: Color::rgb(200, 100, 50),
        },
        &make_doc(4, 4),
    );
}

#[test]
fn validation_error_codes() {
    // Unknown layer / frame
    let mut e = Editor::new(make_doc(4, 4));
    assert!(matches!(
        e.dispatch(Edit::CelFillRect {
            layer: "L9".to_string(),
            frame: "F0".to_string(),
            rect: rect(0, 0, 1, 1),
            color: Color::rgb(1, 2, 3),
        }),
        Err(Error::NotFound(_))
    ));
    assert!(matches!(
        e.dispatch(Edit::CelFillRect {
            layer: "L1".to_string(),
            frame: "F9".to_string(),
            rect: rect(0, 0, 1, 1),
            color: Color::rgb(1, 2, 3),
        }),
        Err(Error::NotFound(_))
    ));

    // Locked layer
    let mut e = Editor::new(make_doc(4, 4));
    e.dispatch(Edit::LayerUpdate {
        id: "L1".to_string(),
        name: None,
        visible: None,
        locked: Some(true),
        opacity: None,
    })
    .unwrap();
    assert!(matches!(
        e.dispatch(Edit::CelFillRect {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            rect: rect(0, 0, 1, 1),
            color: Color::rgb(1, 2, 3),
        }),
        Err(Error::LayerLocked(_))
    ));

    // Out of bounds rect
    let mut e = Editor::new(make_doc(4, 4));
    assert!(matches!(
        e.dispatch(Edit::CelFillRect {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            rect: rect(3, 3, 2, 2),
            color: Color::rgb(1, 2, 3),
        }),
        Err(Error::OutOfBounds(_))
    ));
    assert!(matches!(
        e.dispatch(Edit::CelFillRect {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            rect: rect(-1, 0, 1, 1),
            color: Color::rgb(1, 2, 3),
        }),
        Err(Error::OutOfBounds(_))
    ));

    // Pixel length mismatch + zero-size rect
    let mut e = Editor::new(make_doc(4, 4));
    assert!(matches!(
        e.dispatch(Edit::CelSetPixels {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            rect: rect(0, 0, 2, 2),
            pixels: vec![0u8; 15],
        }),
        Err(Error::InvalidArgument(_))
    ));
    assert!(matches!(
        e.dispatch(Edit::CelSetPixels {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            rect: rect(0, 0, 0, 2),
            pixels: vec![],
        }),
        Err(Error::InvalidArgument(_))
    ));

    // Flood fill out of bounds
    let mut e = Editor::new(make_doc(4, 4));
    assert!(matches!(
        e.dispatch(Edit::CelFloodFill {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            x: 4,
            y: 0,
            color: Color::rgb(1, 2, 3),
            contiguous: true,
            tolerance: 0,
        }),
        Err(Error::OutOfBounds(_))
    ));

    // Delete last layer / frame
    let mut e = Editor::new(make_doc(4, 4));
    assert!(matches!(
        e.dispatch(Edit::LayerRemove {
            id: "L1".to_string()
        }),
        Err(Error::InvalidArgument(_))
    ));
    assert!(matches!(
        e.dispatch(Edit::FrameRemove {
            id: "F0".to_string()
        }),
        Err(Error::InvalidArgument(_))
    ));

    // Unknown layer/frame remove
    let mut e = Editor::new(make_doc(4, 4));
    assert!(matches!(
        e.dispatch(Edit::LayerRemove {
            id: "L9".to_string()
        }),
        Err(Error::NotFound(_))
    ));
    assert!(matches!(
        e.dispatch(Edit::FrameRemove {
            id: "F9".to_string()
        }),
        Err(Error::NotFound(_))
    ));

    // LayerReorder out of bounds
    let mut e = Editor::new(make_two_layer_doc());
    assert!(matches!(
        e.dispatch(Edit::LayerReorder {
            id: "L1".to_string(),
            index: 9,
        }),
        Err(Error::OutOfBounds(_))
    ));

    // FrameAdd after unknown frame
    let mut e = Editor::new(make_doc(4, 4));
    assert!(matches!(
        e.dispatch(Edit::FrameAdd {
            id: None,
            after: Some("F9".to_string()),
            duplicate: false,
        }),
        Err(Error::NotFound(_))
    ));

    // PaletteSet out of bounds (index > len)
    let mut e = Editor::new(make_doc(4, 4));
    assert!(matches!(
        e.dispatch(Edit::PaletteSet {
            index: 99,
            color: Color::rgb(0, 0, 0),
        }),
        Err(Error::OutOfBounds(_))
    ));

    // LayerUpdate unknown
    let mut e = Editor::new(make_doc(4, 4));
    assert!(matches!(
        e.dispatch(Edit::LayerUpdate {
            id: "L9".to_string(),
            name: None,
            visible: None,
            locked: None,
            opacity: None,
        }),
        Err(Error::NotFound(_))
    ));
}

#[test]
fn transaction_grouping_increments_revision_once() {
    let mut e = Editor::new(make_doc(4, 4));
    let r0 = e.document().revision();

    e.transaction_begin(Some("batch".to_string())).unwrap();
    e.dispatch(Edit::CelFillRect {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        rect: rect(0, 0, 1, 1),
        color: Color::rgb(1, 2, 3),
    })
    .unwrap();
    e.dispatch(Edit::LayerAdd {
        id: None,
        name: None,
        index: None,
    })
    .unwrap();
    e.dispatch(Edit::PaletteSet {
        index: 1,
        color: Color::rgb(9, 9, 9),
    })
    .unwrap();
    // Still in transaction: revision unchanged.
    assert_eq!(e.document().revision(), r0);

    let (_, rev) = e.transaction_commit().unwrap();
    assert_eq!(rev, r0 + 1, "multi-edit commit must bump revision once");
}

#[test]
fn auto_transaction_bumps_revision_each_dispatch() {
    let mut e = Editor::new(make_doc(4, 4));
    let r0 = e.document().revision();
    e.dispatch(Edit::PaletteSet {
        index: 1,
        color: Color::rgb(9, 9, 9),
    })
    .unwrap();
    assert_eq!(e.document().revision(), r0 + 1);
    e.dispatch(Edit::PaletteSet {
        index: 2,
        color: Color::rgb(9, 9, 9),
    })
    .unwrap();
    assert_eq!(e.document().revision(), r0 + 2);
}

#[test]
fn empty_commit_is_discarded() {
    let mut e = Editor::new(make_doc(4, 4));
    let r0 = e.document().revision();
    e.transaction_begin(None).unwrap();
    let (_, rev) = e.transaction_commit().unwrap();
    assert_eq!(rev, r0, "empty commit must not bump revision");
    assert_eq!(
        e.history_status().undo,
        0,
        "empty commit must not be pushed"
    );
}

#[test]
fn rollback_restores_document_and_revision() {
    let mut e = Editor::new(make_doc(4, 4));
    let before = e.document().hash();
    let r0 = e.document().revision();

    e.transaction_begin(None).unwrap();
    e.dispatch(Edit::CelFillRect {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        rect: rect(0, 0, 2, 2),
        color: Color::rgb(1, 2, 3),
    })
    .unwrap();
    assert_ne!(e.document().hash(), before);

    e.transaction_rollback().unwrap();
    assert_eq!(e.document().hash(), before);
    assert_eq!(
        e.document().revision(),
        r0,
        "rollback must not bump revision"
    );
    assert_eq!(e.history_status().undo, 0);
}

#[test]
fn rename_is_allowed_before_a_transaction_records_edits() {
    // Pointerdown opens a transaction before a focused name input fires its
    // change (blur); that rename must not be swallowed.
    let mut e = Editor::new(make_doc(4, 4));
    let r0 = e.document().revision();
    e.transaction_begin(None).unwrap();
    e.set_name("renamed").unwrap();
    assert_eq!(e.document().name(), "renamed");
    assert_eq!(e.document().revision(), r0 + 1);
    e.transaction_rollback().unwrap();
    assert_eq!(
        e.document().name(),
        "renamed",
        "metadata is not rolled back"
    );
    assert_eq!(e.document().revision(), r0 + 1);
}

#[test]
fn rename_is_refused_after_a_transaction_records_edits() {
    let mut e = Editor::new(make_doc(4, 4));
    let r0 = e.document().revision();
    e.transaction_begin(None).unwrap();
    e.dispatch(Edit::CelFillRect {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        rect: rect(0, 0, 1, 1),
        color: Color::rgb(1, 2, 3),
    })
    .unwrap();
    assert!(
        matches!(e.set_name("renamed"), Err(Error::Conflict(_))),
        "rollback cannot restore a rename made after edits"
    );
    assert_eq!(e.document().name(), "test");
    assert_eq!(e.document().revision(), r0);
    e.transaction_rollback().unwrap();
    assert_eq!(e.document().revision(), r0);
}

#[test]
fn undo_redo_roundtrip() {
    let mut e = Editor::new(make_doc(4, 4));
    let before = e.document().hash();
    e.dispatch(Edit::CelFillRect {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        rect: rect(0, 0, 2, 2),
        color: Color::rgb(1, 2, 3),
    })
    .unwrap();
    let after = e.document().hash();
    assert_ne!(before, after);

    e.undo().unwrap();
    assert_eq!(
        e.document().hash(),
        before,
        "undo must restore pre-edit hash"
    );
    assert_eq!(e.history_status().redo, 1);

    e.redo().unwrap();
    assert_eq!(
        e.document().hash(),
        after,
        "redo must restore post-edit hash"
    );
    assert_eq!(e.history_status().undo, 1);
    assert_eq!(e.history_status().redo, 0);
}

#[test]
fn undo_redo_preserves_generated_ids() {
    let mut e = Editor::new(make_doc(4, 4));
    e.dispatch(Edit::LayerAdd {
        id: None,
        name: None,
        index: None,
    })
    .unwrap();
    assert!(e.document().layer("L2").is_some());

    e.undo().unwrap();
    assert!(e.document().layer("L2").is_none());

    e.redo().unwrap();
    assert!(
        e.document().layer("L2").is_some(),
        "redo must restore the same generated id"
    );
}

#[test]
fn transaction_conflict_errors() {
    let mut e = Editor::new(make_doc(4, 4));

    // Begin twice
    e.transaction_begin(None).unwrap();
    assert!(matches!(e.transaction_begin(None), Err(Error::Conflict(_))));
    e.transaction_rollback().unwrap();

    // Commit/rollback with no active transaction
    assert!(matches!(e.transaction_commit(), Err(Error::Conflict(_))));
    assert!(matches!(e.transaction_rollback(), Err(Error::Conflict(_))));

    // undo/redo during active transaction
    e.transaction_begin(None).unwrap();
    assert!(matches!(e.undo(), Err(Error::Conflict(_))));
    assert!(matches!(e.redo(), Err(Error::Conflict(_))));
    e.transaction_rollback().unwrap();

    // undo/redo on empty stacks
    assert!(matches!(e.undo(), Err(Error::Conflict(_))));
    assert!(matches!(e.redo(), Err(Error::Conflict(_))));
}

#[test]
fn expected_revision_conflict() {
    let mut e = Editor::new(make_doc(4, 4));
    let edit = Edit::PaletteSet {
        index: 1,
        color: Color::rgb(9, 9, 9),
    };
    assert!(matches!(
        e.dispatch_expecting(edit.clone(), 999),
        Err(Error::Conflict(_))
    ));
    assert!(e.dispatch_expecting(edit, e.document().revision()).is_ok());
}

#[test]
fn duplicate_frame_copies_cels() {
    let mut e = Editor::new(make_doc(4, 4));
    e.dispatch(Edit::CelFillRect {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        rect: rect(0, 0, 2, 2),
        color: Color::rgb(1, 2, 3),
    })
    .unwrap();
    e.dispatch(Edit::FrameAdd {
        id: None,
        after: Some("F0".to_string()),
        duplicate: true,
    })
    .unwrap();

    let f1 = e.document().frame("F1").expect("new frame F1");
    assert_eq!(f1.id(), "F1");
    // The duplicated cel should have the same pixels as F0's cel.
    let c0 = e.document().cel("L1", "F0").unwrap();
    let c1 = e.document().cel("L1", "F1").unwrap();
    assert_eq!(c0.image().data(), c1.image().data());
    assert_ne!(c0.id(), c1.id());
}

#[test]
fn duplicate_frame_uses_the_reference_frame_not_the_last() {
    let mut e = Editor::new(make_doc(4, 4));
    // F1 is appended after F0 and painted blue.
    e.dispatch(Edit::FrameAdd {
        id: None,
        after: Some("F0".to_string()),
        duplicate: false,
    })
    .unwrap();
    e.dispatch(Edit::CelFillRect {
        layer: "L1".to_string(),
        frame: "F1".to_string(),
        rect: rect(0, 0, 1, 1),
        color: Color::rgb(0, 0, 255),
    })
    .unwrap();

    // Duplicating F0 must copy F0 (still transparent), not the last frame F1.
    e.dispatch(Edit::FrameAdd {
        id: None,
        after: Some("F0".to_string()),
        duplicate: true,
    })
    .unwrap();
    let order: Vec<_> = e
        .document()
        .frames()
        .iter()
        .map(|f| f.id().clone())
        .collect();
    assert_eq!(order, ["F0", "F2", "F1"]);

    let copy = e.document().cel("L1", "F2").expect("duplicated cel");
    let source = e.document().cel("L1", "F0").expect("source cel");
    assert_eq!(copy.image().data(), source.image().data());
    assert!(
        copy.image().data().iter().all(|&byte| byte == 0),
        "copy should be the transparent F0 cel"
    );
}

#[test]
fn frame_reorder_moves_and_undo_restores_order() {
    let mut e = Editor::new(make_doc(4, 4));
    for (after, id) in [("F0", "F1"), ("F1", "F2")] {
        e.dispatch(Edit::FrameAdd {
            id: None,
            after: Some(after.to_string()),
            duplicate: false,
        })
        .unwrap();
        assert!(e.document().frame(id).is_some());
    }
    let order =
        |doc: &Document| -> Vec<String> { doc.frames().iter().map(|f| f.id().clone()).collect() };
    assert_eq!(order(e.document()), ["F0", "F1", "F2"]);

    e.dispatch(Edit::FrameReorder {
        id: "F2".to_string(),
        index: 0,
    })
    .unwrap();
    assert_eq!(order(e.document()), ["F2", "F0", "F1"]);

    e.undo().unwrap();
    assert_eq!(order(e.document()), ["F0", "F1", "F2"]);
    e.redo().unwrap();
    assert_eq!(order(e.document()), ["F2", "F0", "F1"]);
}

#[test]
fn frame_reorder_rejects_bad_targets() {
    let mut e = Editor::new(make_doc(4, 4));
    assert!(matches!(
        e.dispatch(Edit::FrameReorder {
            id: "F9".to_string(),
            index: 0,
        }),
        Err(Error::NotFound(_))
    ));
    assert!(matches!(
        e.dispatch(Edit::FrameReorder {
            id: "F0".to_string(),
            index: 1,
        }),
        Err(Error::OutOfBounds(_))
    ));
}

#[test]
fn noop_edit_adds_no_history_or_revision() {
    let mut e = Editor::new(make_doc(4, 4));
    let revision = e.document().revision();
    let hash = e.document().hash();

    e.dispatch(Edit::FrameSetDuration {
        id: "F0".to_string(),
        duration_ms: 100,
    })
    .unwrap();
    e.dispatch(Edit::FrameReorder {
        id: "F0".to_string(),
        index: 0,
    })
    .unwrap();

    assert_eq!(
        e.document().revision(),
        revision,
        "no-op bumped the revision"
    );
    assert_eq!(e.document().hash(), hash, "no-op changed the document");
    assert_eq!(e.history_status().undo, 0, "no-op created an undo step");
}

#[test]
fn dirty_rect_undo_keeps_a_1024_paint_small() {
    let mut doc = Document::new(Size2::new(1024, 1024), "big").unwrap();
    doc.add_frame(Frame::new("F0").unwrap()).unwrap();
    doc.add_layer(Layer::new("L1", "BG").unwrap()).unwrap();
    doc.add_cel(
        Cel::new(
            "C0",
            "L1",
            "F0",
            Image::filled(1024, 1024, Color::rgb(1, 2, 3)).unwrap(),
        )
        .unwrap(),
    )
    .unwrap();
    doc.set_palette(Palette::default()).unwrap();

    let mut e = Editor::new(doc);
    e.dispatch(Edit::CelPaintPixels {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        points: vec![(5, 5), (6, 5)],
        color: Color::rgb(9, 9, 9),
    })
    .unwrap();
    let bytes = e.history_status().bytes;
    assert!(
        bytes < 4096,
        "paint inverse stored {bytes} bytes for a 2-pixel stroke"
    );

    e.undo().unwrap();
    assert_eq!(
        e.document()
            .cel("L1", "F0")
            .unwrap()
            .image()
            .get_pixel(5, 5),
        Some(Color::rgb(1, 2, 3))
    );
}

#[test]
fn frame_duration_validates_and_undo_restores() {
    let mut e = Editor::new(make_doc(4, 4));
    let hash = e.document().hash();

    for invalid in [0, 60_001] {
        assert!(matches!(
            e.dispatch(Edit::FrameSetDuration {
                id: "F0".to_string(),
                duration_ms: invalid,
            }),
            Err(Error::InvalidArgument(_))
        ));
    }
    assert!(matches!(
        e.dispatch(Edit::FrameSetDuration {
            id: "F9".to_string(),
            duration_ms: 250,
        }),
        Err(Error::NotFound(_))
    ));
    assert_eq!(
        e.document().hash(),
        hash,
        "rejected durations changed the doc"
    );
    assert_eq!(e.document().frame("F0").unwrap().duration_ms(), 100);

    e.dispatch(Edit::FrameSetDuration {
        id: "F0".to_string(),
        duration_ms: 250,
    })
    .unwrap();
    assert_eq!(e.document().frame("F0").unwrap().duration_ms(), 250);
    assert_ne!(e.document().hash(), hash, "duration must affect the hash");

    e.undo().unwrap();
    assert_eq!(e.document().frame("F0").unwrap().duration_ms(), 100);
    e.redo().unwrap();
    assert_eq!(e.document().frame("F0").unwrap().duration_ms(), 250);
}

#[test]
fn flood_fill_contiguous_and_global() {
    // Build a 5x5 doc with a red 2x2 block at (1,1); contiguous fill from the
    // block must not cross into a separated same-color pixel.
    let mut e = Editor::new(make_doc(5, 5));
    let red = Color::rgb(255, 0, 0);
    e.dispatch(Edit::CelFillRect {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        rect: rect(1, 1, 2, 2),
        color: red,
    })
    .unwrap();
    e.dispatch(Edit::CelSetPixels {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        rect: rect(4, 4, 1, 1),
        pixels: vec![255, 0, 0, 255],
    })
    .unwrap();

    // Contiguous fill from (1,1): only the connected 2x2 block changes.
    e.dispatch(Edit::CelFloodFill {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        x: 1,
        y: 1,
        color: Color::rgb(0, 255, 0),
        contiguous: true,
        tolerance: 0,
    })
    .unwrap();
    let green = Color::rgb(0, 255, 0);
    assert_eq!(
        e.document()
            .cel("L1", "F0")
            .unwrap()
            .image()
            .get_pixel(1, 1),
        Some(green)
    );
    assert_eq!(
        e.document()
            .cel("L1", "F0")
            .unwrap()
            .image()
            .get_pixel(2, 2),
        Some(green)
    );
    // The separated pixel stays red.
    assert_eq!(
        e.document()
            .cel("L1", "F0")
            .unwrap()
            .image()
            .get_pixel(4, 4),
        Some(red)
    );

    // Non-contiguous fill replaces all matching pixels anywhere.
    e.dispatch(Edit::CelFloodFill {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        x: 4,
        y: 4,
        color: Color::rgb(0, 0, 255),
        contiguous: false,
        tolerance: 0,
    })
    .unwrap();
    let blue = Color::rgb(0, 0, 255);
    assert_eq!(
        e.document()
            .cel("L1", "F0")
            .unwrap()
            .image()
            .get_pixel(4, 4),
        Some(blue)
    );
}

#[test]
fn history_drops_oldest_at_cap() {
    let mut e = Editor::with_history_limits(make_doc(4, 4), 5, 64 * 1024 * 1024);
    for i in 0..7 {
        e.dispatch(Edit::PaletteSet {
            index: 1,
            color: Color::rgb(i as u8, 0, 0),
        })
        .unwrap();
    }
    assert_eq!(
        e.history_status().undo,
        5,
        "history must cap at 5 transactions"
    );
    // Undo five times to exhaust the retained transactions.
    for _ in 0..5 {
        e.undo().unwrap();
    }
    assert!(matches!(e.undo(), Err(Error::Conflict(_))));
}

#[test]
fn default_history_cap_is_100() {
    let mut e = Editor::new(make_doc(4, 4));
    for i in 0..101 {
        e.dispatch(Edit::PaletteSet {
            index: 1,
            color: Color::rgb((i % 256) as u8, 0, 0),
        })
        .unwrap();
    }
    assert_eq!(e.history_status().undo, 100);
}

#[test]
fn lazy_cel_creation_and_revert() {
    // A document with a layer+frame but no cel: pixel edits must create the cel
    // lazily and undo must remove it again.
    let mut doc = Document::new(Size2::new(4, 4), "lazy").unwrap();
    doc.add_frame(Frame::new("F0").unwrap()).unwrap();
    doc.add_layer(Layer::new("L1", "Layer 1").unwrap()).unwrap();
    assert!(doc.cel("L1", "F0").is_none());

    let before = doc.hash();
    let mut e = Editor::new(doc);
    e.dispatch(Edit::CelFillRect {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        rect: rect(0, 0, 2, 2),
        color: Color::rgb(1, 2, 3),
    })
    .unwrap();
    assert!(e.document().cel("L1", "F0").is_some());

    e.undo().unwrap();
    assert!(
        e.document().cel("L1", "F0").is_none(),
        "undo must remove the lazily-created cel"
    );
    assert_eq!(e.document().hash(), before);
}

#[test]
fn layer_reorder_same_index_is_noop() {
    let mut e = Editor::new(make_two_layer_doc());
    let before = e.document().hash();
    let effect = e
        .dispatch(Edit::LayerReorder {
            id: "L1".to_string(),
            index: 0,
        })
        .unwrap();
    assert_eq!(effect.changed, None);
    assert_eq!(e.document().hash(), before);
}

// --- CelPaintPixels: cels grow instead of dropping strokes -------------------

#[test]
fn paint_inside_the_cel_does_not_grow_it() {
    let mut doc = make_doc(4, 4);
    Edit::CelPaintPixels {
        layer: "L1".into(),
        frame: "F0".into(),
        points: vec![(1, 1), (2, 2)],
        color: Color::rgb(1, 2, 3),
    }
    .apply(&mut doc)
    .unwrap();

    let cel = doc.cel("L1", "F0").unwrap();
    assert_eq!((cel.image().width(), cel.image().height()), (4, 4));
    assert_eq!(cel.offset(), IVec2::ZERO);
    assert_eq!(cel.image().get_pixel(1, 1), Some(Color::rgb(1, 2, 3)));
    assert_eq!(cel.image().get_pixel(2, 2), Some(Color::rgb(1, 2, 3)));
}

#[test]
fn paint_outside_a_moved_cel_grows_it_and_undo_restores_geometry() {
    let mut doc = make_doc(4, 4);
    // Move the cel down: it now covers canvas rows 2..6.
    Edit::CelSetOffset {
        layer: "L1".into(),
        frame: "F0".into(),
        offset: IVec2::new(0, 2),
    }
    .apply(&mut doc)
    .unwrap();
    // Existing content sits at canvas (0, 2).
    Edit::CelSetPixels {
        layer: "L1".into(),
        frame: "F0".into(),
        rect: rect(0, 0, 1, 1),
        pixels: rgba(1, 9),
    }
    .apply(&mut doc)
    .unwrap();

    let before = doc.hash();
    let (_, inverse) = Edit::CelPaintPixels {
        layer: "L1".into(),
        frame: "F0".into(),
        points: vec![(1, 0)],
        color: Color::rgb(7, 7, 7),
    }
    .apply(&mut doc)
    .unwrap();

    {
        let cel = doc.cel("L1", "F0").unwrap();
        // Grown upwards to cover canvas row 0.
        assert_eq!(cel.offset(), IVec2::ZERO);
        assert_eq!((cel.image().width(), cel.image().height()), (4, 6));
        assert_eq!(cel.image().get_pixel(1, 0), Some(Color::rgb(7, 7, 7)));
        // The pre-existing pixel has not moved in canvas space: it was at
        // canvas (0, 2) before and is at image (0, 2) with offset 0 now.
        assert_eq!(cel.image().get_pixel(0, 2), Some(Color::rgba(9, 9, 9, 9)));
    }

    apply_inverse(&inverse, &mut doc).unwrap();
    assert_eq!(
        doc.hash(),
        before,
        "revert must restore image size and offset"
    );
    let cel = doc.cel("L1", "F0").unwrap();
    assert_eq!(cel.offset(), IVec2::new(0, 2));
    assert_eq!((cel.image().width(), cel.image().height()), (4, 4));
}

#[test]
fn paint_lazily_creates_a_cel_and_undo_removes_it() {
    let mut doc = Document::new(Size2::new(4, 4), "bare").unwrap();
    doc.add_frame(Frame::new("F0").unwrap()).unwrap();
    doc.add_layer(Layer::new("L1", "Layer 1").unwrap()).unwrap();
    doc.set_palette(Palette::default()).unwrap();
    assert!(doc.cel("L1", "F0").is_none());

    let before = doc.hash();
    let (_, inverse) = Edit::CelPaintPixels {
        layer: "L1".into(),
        frame: "F0".into(),
        points: vec![(1, 1)],
        color: Color::rgb(4, 5, 6),
    }
    .apply(&mut doc)
    .unwrap();
    assert_eq!(
        doc.cel("L1", "F0").unwrap().image().get_pixel(1, 1),
        Some(Color::rgb(4, 5, 6))
    );

    apply_inverse(&inverse, &mut doc).unwrap();
    assert!(doc.cel("L1", "F0").is_none(), "revert must remove the cel");
    assert_eq!(doc.hash(), before);
}

#[test]
fn paint_apply_revert_identity() {
    let mut doc = make_doc(8, 8);
    Edit::CelSetOffset {
        layer: "L1".into(),
        frame: "F0".into(),
        offset: IVec2::new(3, 5),
    }
    .apply(&mut doc)
    .unwrap();
    assert_identity(
        Edit::CelPaintPixels {
            layer: "L1".into(),
            frame: "F0".into(),
            points: vec![(0, 0), (1, 1), (7, 7)],
            color: Color::rgb(200, 100, 50),
        },
        &doc,
    );
}

// --- CelPastePixels: clipboard paste is one growing edit ---------------------

#[test]
fn paste_writes_transparent_pixels_and_undoes() {
    let mut doc = make_doc(4, 4);
    Edit::CelSetPixels {
        layer: "L1".into(),
        frame: "F0".into(),
        rect: rect(0, 0, 2, 2),
        pixels: vec![9; 16],
    }
    .apply(&mut doc)
    .unwrap();
    let before = doc.hash();

    // Opaque red, transparent, opaque blue, transparent: transparency must
    // overwrite the destination instead of being skipped.
    let pixels = vec![255, 0, 0, 255, 0, 0, 0, 0, 0, 0, 255, 255, 0, 0, 0, 0];
    let (_, inverse) = Edit::CelPastePixels {
        layer: "L1".into(),
        frame: "F0".into(),
        rect: rect(0, 0, 2, 2),
        pixels,
        selection: None,
    }
    .apply(&mut doc)
    .unwrap();

    let image = doc.cel("L1", "F0").unwrap().image();
    assert_eq!(image.get_pixel(0, 0), Some(Color::rgba(255, 0, 0, 255)));
    assert_eq!(image.get_pixel(1, 0), Some(Color::TRANSPARENT));
    assert_eq!(image.get_pixel(0, 1), Some(Color::rgba(0, 0, 255, 255)));
    assert_eq!(image.get_pixel(1, 1), Some(Color::TRANSPARENT));

    apply_inverse(&inverse, &mut doc).unwrap();
    assert_eq!(doc.hash(), before);
}

#[test]
fn paste_outside_a_moved_cel_grows_it_and_undo_restores_geometry() {
    let mut doc = make_doc(4, 4);
    Edit::CelSetOffset {
        layer: "L1".into(),
        frame: "F0".into(),
        offset: IVec2::new(0, 2),
    }
    .apply(&mut doc)
    .unwrap();
    Edit::CelSetPixels {
        layer: "L1".into(),
        frame: "F0".into(),
        rect: rect(0, 0, 1, 1),
        pixels: vec![1, 2, 3, 4],
    }
    .apply(&mut doc)
    .unwrap();
    let before = doc.hash();

    let (_, inverse) = Edit::CelPastePixels {
        layer: "L1".into(),
        frame: "F0".into(),
        rect: rect(1, 0, 1, 1),
        pixels: vec![7, 7, 7, 255],
        selection: None,
    }
    .apply(&mut doc)
    .unwrap();

    {
        let cel = doc.cel("L1", "F0").unwrap();
        assert_eq!(cel.offset(), IVec2::ZERO);
        assert_eq!((cel.image().width(), cel.image().height()), (4, 6));
        assert_eq!(cel.image().get_pixel(1, 0), Some(Color::rgba(7, 7, 7, 255)));
        // The pre-existing pixel stays at canvas (0, 2).
        assert_eq!(cel.image().get_pixel(0, 2), Some(Color::rgba(1, 2, 3, 4)));
    }

    apply_inverse(&inverse, &mut doc).unwrap();
    assert_eq!(doc.hash(), before);
    let cel = doc.cel("L1", "F0").unwrap();
    assert_eq!(cel.offset(), IVec2::new(0, 2));
    assert_eq!((cel.image().width(), cel.image().height()), (4, 4));
}

#[test]
fn paste_lazily_creates_a_cel_and_undo_removes_it() {
    let mut doc = Document::new(Size2::new(4, 4), "bare").unwrap();
    doc.add_frame(Frame::new("F0").unwrap()).unwrap();
    doc.add_layer(Layer::new("L1", "Layer 1").unwrap()).unwrap();
    doc.set_palette(Palette::default()).unwrap();
    assert!(doc.cel("L1", "F0").is_none());
    let before = doc.hash();

    let (_, inverse) = Edit::CelPastePixels {
        layer: "L1".into(),
        frame: "F0".into(),
        rect: rect(2, 2, 2, 2),
        pixels: rgba(4, 5),
        selection: None,
    }
    .apply(&mut doc)
    .unwrap();
    assert_eq!(
        doc.cel("L1", "F0").unwrap().image().get_pixel(2, 2),
        Some(Color::rgba(5, 5, 5, 5))
    );

    apply_inverse(&inverse, &mut doc).unwrap();
    assert!(doc.cel("L1", "F0").is_none(), "revert must remove the cel");
    assert_eq!(doc.hash(), before);
}

#[test]
fn set_image_replaces_and_creates_cels_with_undo() {
    let mut doc = Document::new(Size2::new(4, 4), "bare").unwrap();
    doc.add_frame(Frame::new("F0").unwrap()).unwrap();
    doc.add_layer(Layer::new("L1", "Layer 1").unwrap()).unwrap();
    doc.set_palette(Palette::default()).unwrap();
    let empty_hash = doc.hash();

    let mut pixels = vec![0u8; 3 * 2 * 4];
    pixels[0..4].copy_from_slice(&[9, 8, 7, 255]);
    let (effect, inverse) = Edit::CelSetImage {
        layer: "L1".into(),
        frame: "F0".into(),
        offset: IVec2::new(-1, 2),
        width: 3,
        height: 2,
        pixels,
    }
    .apply(&mut doc)
    .unwrap();
    assert_eq!(effect.changed, Some(rect(0, 0, 4, 4)));
    let cel = doc.cel("L1", "F0").unwrap();
    assert_eq!(cel.offset(), IVec2::new(-1, 2));
    assert_eq!(cel.image().get_pixel(0, 0), Some(Color::rgba(9, 8, 7, 255)));
    apply_inverse(&inverse, &mut doc).unwrap();
    assert!(doc.cel("L1", "F0").is_none(), "revert must remove the cel");
    assert!(doc.cels().is_empty(), "revert left another cel behind");
    assert_eq!(doc.hash(), empty_hash);

    let mut e = Editor::new(make_doc(4, 4));
    let before = e.document().hash();
    let before_cel = e.document().cel("L1", "F0").unwrap().id().clone();
    e.dispatch(Edit::CelSetImage {
        layer: "L1".into(),
        frame: "F0".into(),
        offset: IVec2::ZERO,
        width: 2,
        height: 2,
        pixels: rgba(4, 6),
    })
    .unwrap();
    assert_eq!(
        e.document().cel("L1", "F0").unwrap().id(),
        &before_cel,
        "replacing the image changed the cel id"
    );
    assert_eq!(e.document().cel("L1", "F0").unwrap().image().width(), 2);
    e.undo().unwrap();
    assert_eq!(e.document().hash(), before);
}

#[test]
fn set_image_rejects_invalid_input_linked_cels_and_groups() {
    let mut doc = make_doc(4, 4);
    let before = doc.hash();
    for edit in [
        Edit::CelSetImage {
            layer: "L1".into(),
            frame: "F0".into(),
            offset: IVec2::ZERO,
            width: 2,
            height: 2,
            pixels: vec![0; 3],
        },
        Edit::CelSetImage {
            layer: "L1".into(),
            frame: "F0".into(),
            offset: IVec2::ZERO,
            width: 0,
            height: 2,
            pixels: Vec::new(),
        },
        Edit::CelSetImage {
            layer: "L1".into(),
            frame: "F0".into(),
            offset: IVec2::ZERO,
            width: 1025,
            height: 1,
            pixels: vec![0; 1025 * 4],
        },
        Edit::CelSetImage {
            layer: "L1".into(),
            frame: "F0".into(),
            offset: IVec2::new(i32::MAX, 0),
            width: 1,
            height: 1,
            pixels: rgba(1, 1),
        },
        Edit::CelSetImage {
            layer: "missing".into(),
            frame: "F0".into(),
            offset: IVec2::ZERO,
            width: 1,
            height: 1,
            pixels: rgba(1, 1),
        },
        Edit::CelSetImage {
            layer: "L1".into(),
            frame: "missing".into(),
            offset: IVec2::ZERO,
            width: 1,
            height: 1,
            pixels: rgba(1, 1),
        },
        Edit::CelSetImage {
            layer: "L1".into(),
            frame: "F0".into(),
            offset: IVec2::new(i32::MAX, 0),
            width: 1,
            height: 1,
            pixels: rgba(1, 1),
        },
    ] {
        assert!(edit.apply(&mut doc.clone()).is_err(), "{edit:?}");
    }
    assert_eq!(doc.hash(), before);

    doc.add_layer(Layer::new_group("G", "Group").unwrap())
        .unwrap();
    assert!(matches!(
        Edit::CelSetImage {
            layer: "G".into(),
            frame: "F0".into(),
            offset: IVec2::ZERO,
            width: 1,
            height: 1,
            pixels: rgba(1, 1),
        }
        .apply(&mut doc),
        Err(Error::InvalidArgument(_))
    ));

    let mut locked = Editor::new(make_doc(4, 4));
    locked
        .dispatch(Edit::LayerUpdate {
            id: "L1".into(),
            name: None,
            visible: None,
            locked: Some(true),
            opacity: None,
        })
        .unwrap();
    let locked_hash = locked.document().hash();
    assert!(matches!(
        locked.dispatch(Edit::CelSetImage {
            layer: "L1".into(),
            frame: "F0".into(),
            offset: IVec2::ZERO,
            width: 1,
            height: 1,
            pixels: rgba(1, 1),
        }),
        Err(Error::LayerLocked(_))
    ));
    assert_eq!(locked.document().hash(), locked_hash);

    let mut linked = make_doc(4, 4);
    linked.add_frame(Frame::new("F1").unwrap()).unwrap();
    linked
        .add_cel(Cel::new("C1", "L1", "F1", Image::transparent(4, 4).unwrap()).unwrap())
        .unwrap();
    Edit::CelLink {
        layer: "L1".into(),
        frame: "F1".into(),
        target_layer: "L1".into(),
        target_frame: "F0".into(),
    }
    .apply(&mut linked)
    .unwrap();
    let linked_hash = linked.hash();
    assert!(matches!(
        Edit::CelSetImage {
            layer: "L1".into(),
            frame: "F1".into(),
            offset: IVec2::ZERO,
            width: 1,
            height: 1,
            pixels: rgba(1, 1),
        }
        .apply(&mut linked),
        Err(Error::InvalidArgument(_))
    ));
    assert_eq!(linked.hash(), linked_hash);
}

#[test]
fn set_image_history_counts_the_replaced_cel() {
    let mut e = Editor::new(make_doc(4, 4));
    let before = e.history_status().bytes;
    e.dispatch(Edit::CelSetImage {
        layer: "L1".into(),
        frame: "F0".into(),
        offset: IVec2::ZERO,
        width: 1,
        height: 1,
        pixels: rgba(1, 2),
    })
    .unwrap();
    // The old 4x4 cel is the undo payload; ids add a little more.
    assert!(
        e.history_status().bytes - before >= 4 * 4 * 4,
        "history undercounted the replaced cel"
    );
}

#[test]
fn set_image_history_counts_the_new_image_payload() {
    let mut e = Editor::new(make_doc(8, 8));
    let before = e.history_status().bytes;
    e.dispatch(Edit::CelSetImage {
        layer: "L1".into(),
        frame: "F0".into(),
        offset: IVec2::ZERO,
        width: 8,
        height: 8,
        pixels: vec![7; 8 * 8 * 4],
    })
    .unwrap();
    // The edit payload (new image) and the inverse (old image) are both kept.
    assert!(
        e.history_status().bytes - before >= 2 * 8 * 8 * 4,
        "history must count both the new and the replaced image"
    );
}

#[test]
fn paste_rejects_wrong_length_without_mutation() {
    let mut editor = Editor::new(make_doc(4, 4));
    let before = editor.document().hash();
    let result = editor.dispatch(Edit::CelPastePixels {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        rect: rect(0, 0, 2, 2),
        pixels: vec![0; 15],
        selection: None,
    });
    assert!(matches!(result, Err(Error::InvalidArgument(_))));
    assert_eq!(editor.document().hash(), before);

    let empty = editor.dispatch(Edit::CelPastePixels {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        rect: rect(0, 0, 0, 0),
        pixels: Vec::new(),
        selection: None,
    });
    assert!(matches!(empty, Err(Error::InvalidArgument(_))));
    assert_eq!(editor.document().hash(), before);
}

#[test]
fn flood_fill_points_map_cel_offset_back_to_canvas() {
    let mut editor = Editor::new(make_doc(4, 4));
    editor
        .dispatch(Edit::CelPaintPixels {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            points: vec![(1, 1)],
            color: Color::rgb(255, 0, 0),
        })
        .unwrap();
    editor
        .dispatch(Edit::CelSetOffset {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            offset: IVec2::new(1, 1),
        })
        .unwrap();
    let doc = editor.document();

    // The painted pixel moved to canvas (2, 2) with the cel.
    let red = pixel_core::flood_fill_points(doc, "L1", "F0", 2, 2, true, 0).unwrap();
    assert_eq!(red, vec![(2, 2)]);

    // The transparent region around it spreads but never reaches the red pixel.
    let transparent = pixel_core::flood_fill_points(doc, "L1", "F0", 1, 1, true, 0).unwrap();
    assert!(transparent.contains(&(1, 1)));
    assert!(!transparent.contains(&(2, 2)));

    // Canvas (0, 0) is outside the offset cel image.
    assert!(pixel_core::flood_fill_points(doc, "L1", "F0", 0, 0, true, 0).is_err());
}

#[test]
fn cel_move_selection_moves_only_the_rect_and_undoes() {
    let mut editor = Editor::new(make_doc(4, 4));
    editor
        .dispatch(Edit::CelPaintPixels {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            points: vec![(0, 0)],
            color: Color::rgb(255, 0, 0),
        })
        .unwrap();
    editor
        .dispatch(Edit::CelPaintPixels {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            points: vec![(3, 3)],
            color: Color::rgb(0, 0, 255),
        })
        .unwrap();
    let before = editor.document().hash();

    editor
        .dispatch(Edit::CelMoveSelection {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            rect: IRect::new(0, 0, 2, 1),
            dx: 1,
            dy: 0,
            selection: None,
        })
        .unwrap();

    let doc = editor.document();
    let cel = doc.cel("L1", "F0").unwrap();
    assert_eq!(cel.image().get_pixel(0, 0), Some(Color::TRANSPARENT));
    assert_eq!(cel.image().get_pixel(1, 0), Some(Color::rgb(255, 0, 0)));
    assert_eq!(cel.image().get_pixel(2, 0), Some(Color::TRANSPARENT));
    assert_eq!(cel.image().get_pixel(3, 3), Some(Color::rgb(0, 0, 255)));

    editor.undo().unwrap();
    assert_eq!(editor.document().hash(), before);
}

#[test]
fn cel_move_selection_grows_the_cel_and_respects_locks() {
    let mut editor = Editor::new(make_doc(4, 4));
    editor
        .dispatch(Edit::CelPaintPixels {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            points: vec![(3, 3)],
            color: Color::rgb(255, 0, 0),
        })
        .unwrap();

    // Moving past the canvas edge grows the cel.
    editor
        .dispatch(Edit::CelMoveSelection {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            rect: IRect::new(3, 3, 1, 1),
            dx: 1,
            dy: 0,
            selection: None,
        })
        .unwrap();
    let cel = editor.document().cel("L1", "F0").unwrap();
    assert_eq!(cel.image().width(), 5);
    assert_eq!(cel.image().get_pixel(3, 3), Some(Color::TRANSPARENT));
    assert_eq!(cel.image().get_pixel(4, 3), Some(Color::rgb(255, 0, 0)));

    editor
        .dispatch(Edit::LayerUpdate {
            id: "L1".to_string(),
            name: None,
            visible: None,
            locked: Some(true),
            opacity: None,
        })
        .unwrap();
    assert!(matches!(
        editor.dispatch(Edit::CelMoveSelection {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            rect: IRect::new(0, 0, 1, 1),
            dx: 1,
            dy: 0,
            selection: None,
        }),
        Err(Error::LayerLocked(_))
    ));
}

#[test]
fn cel_move_selection_pastes_transparency_over_opaque_pixels() {
    let mut editor = Editor::new(make_doc(4, 4));
    editor
        .dispatch(Edit::CelPaintPixels {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            points: vec![(0, 1)],
            color: Color::rgb(0, 0, 255),
        })
        .unwrap();
    editor
        .dispatch(Edit::CelPaintPixels {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            points: vec![(1, 1)],
            color: Color::rgb(255, 0, 0),
        })
        .unwrap();

    // The 2x2 selection has a transparent top row; moving it down one pixel
    // must overwrite the opaque row with that transparency.
    editor
        .dispatch(Edit::CelMoveSelection {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            rect: IRect::new(0, 0, 2, 2),
            dx: 0,
            dy: 1,
            selection: None,
        })
        .unwrap();

    let cel = editor.document().cel("L1", "F0").unwrap();
    assert_eq!(cel.image().get_pixel(0, 1), Some(Color::TRANSPARENT));
    assert_eq!(cel.image().get_pixel(1, 1), Some(Color::TRANSPARENT));
    assert_eq!(cel.image().get_pixel(0, 2), Some(Color::rgb(0, 0, 255)));
    assert_eq!(cel.image().get_pixel(1, 2), Some(Color::rgb(255, 0, 0)));
}

#[test]
fn cel_move_selection_can_grow_left() {
    let mut editor = Editor::new(make_doc(4, 4));
    editor
        .dispatch(Edit::CelPaintPixels {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            points: vec![(0, 0)],
            color: Color::rgb(255, 0, 0),
        })
        .unwrap();
    editor
        .dispatch(Edit::CelMoveSelection {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            rect: IRect::new(0, 0, 1, 1),
            dx: -1,
            dy: 0,
            selection: None,
        })
        .unwrap();

    let cel = editor.document().cel("L1", "F0").unwrap();
    assert_eq!(cel.offset(), IVec2::new(-1, 0));
    assert_eq!(cel.image().width(), 5);
    assert_eq!(cel.image().get_pixel(0, 0), Some(Color::rgb(255, 0, 0)));
    assert_eq!(cel.image().get_pixel(1, 0), Some(Color::TRANSPARENT));
}

#[test]
fn duplicate_frame_gives_each_copied_cel_a_unique_id() {
    let mut editor = Editor::new(make_two_layer_doc());
    editor
        .dispatch(Edit::CelPaintPixels {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            points: vec![(1, 1)],
            color: Color::rgb(255, 0, 0),
        })
        .unwrap();
    editor
        .dispatch(Edit::CelPaintPixels {
            layer: "L2".to_string(),
            frame: "F0".to_string(),
            points: vec![(2, 2)],
            color: Color::rgb(0, 0, 255),
        })
        .unwrap();

    editor
        .dispatch(Edit::FrameAdd {
            id: None,
            after: None,
            duplicate: true,
        })
        .unwrap();

    let doc = editor.document();
    let mut ids = Vec::new();
    for layer in ["L1", "L2"] {
        let cel = doc.cel(layer, "F1").expect("duplicated cel");
        ids.push(cel.id().clone());
    }
    assert_ne!(ids[0], ids[1], "copied cels must not share an id");
    assert_eq!(
        doc.cel("L1", "F1").unwrap().image().get_pixel(1, 1),
        Some(Color::rgb(255, 0, 0))
    );
    assert_eq!(
        doc.cel("L2", "F1").unwrap().image().get_pixel(2, 2),
        Some(Color::rgb(0, 0, 255))
    );
}

#[test]
fn duplicate_cel_id_is_rejected() {
    let mut doc = make_two_layer_doc();
    doc.add_frame(Frame::new("F1").unwrap()).unwrap();
    // Different (layer, frame) pair, same id: only the id check can reject it.
    let img = Image::transparent(4, 4).unwrap();
    let result = doc.add_cel(Cel::new("C_L1", "L2", "F1", img).unwrap());
    assert!(matches!(result, Err(Error::Conflict(_))));
}

// --- : a no-op or failed command must not mutate the document ---------

fn doc_without_cel() -> Document {
    let mut doc = Document::new(Size2::new(4, 4), "empty").unwrap();
    doc.add_frame(Frame::new("F0").unwrap()).unwrap();
    doc.add_layer(Layer::new("L1", "Layer 1").unwrap()).unwrap();
    doc.set_palette(Palette::default()).unwrap();
    doc
}

#[test]
fn transparent_fill_on_missing_cel_is_a_true_noop() {
    let mut editor = Editor::new(doc_without_cel());
    let before = editor.document().hash();

    editor
        .dispatch(Edit::CelFloodFill {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            x: 0,
            y: 0,
            color: Color::TRANSPARENT,
            contiguous: true,
            tolerance: 0,
        })
        .unwrap();

    assert_eq!(editor.document().hash(), before);
    assert_eq!(editor.document().cels().len(), 0);
}

#[test]
fn fill_on_missing_cel_creates_and_undo_removes_it() {
    let mut editor = Editor::new(doc_without_cel());
    let before = editor.document().hash();

    editor
        .dispatch(Edit::CelFloodFill {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            x: 0,
            y: 0,
            color: Color::rgb(255, 0, 0),
            contiguous: false,
            tolerance: 0,
        })
        .unwrap();
    assert_eq!(editor.document().cels().len(), 1);

    assert!(editor.undo().unwrap() > 0);
    assert_eq!(editor.document().cels().len(), 0);
    assert_eq!(editor.document().hash(), before);
}

#[test]
fn oversized_paint_does_not_create_a_cel() {
    let mut editor = Editor::new(doc_without_cel());
    let before = editor.document().hash();

    let result = editor.dispatch(Edit::CelPaintPixels {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        points: vec![(0, 0), (2_000, 0)],
        color: Color::rgb(0, 0, 0),
    });

    assert!(matches!(result, Err(Error::OutOfBounds(_))), "{result:?}");
    assert_eq!(editor.document().hash(), before);
    assert_eq!(editor.document().cels().len(), 0);
    assert_eq!(editor.history_status().undo, 0);
}

#[test]
fn group_visibility_and_opacity_apply_to_children() {
    let mut e = Editor::new(make_doc(4, 4));
    e.dispatch(Edit::LayerGroupAdd {
        id: None,
        name: Some("G".to_string()),
        index: None,
    })
    .unwrap();
    let group = e
        .document()
        .layers()
        .iter()
        .find(|layer| layer.is_group())
        .unwrap()
        .id()
        .clone();
    e.dispatch(Edit::LayerSetGroup {
        id: "L1".to_string(),
        group: Some(group.clone()),
    })
    .unwrap();
    assert_eq!(
        e.document().layer("L1").unwrap().group(),
        Some(&group),
        "layer not re-parented"
    );
    assert_eq!(e.document().layer_effective("L1"), Some((true, 255)));

    e.dispatch(Edit::LayerUpdate {
        id: group.clone(),
        name: None,
        visible: Some(false),
        locked: None,
        opacity: None,
    })
    .unwrap();
    assert_eq!(e.document().layer_effective("L1"), Some((false, 255)));

    e.dispatch(Edit::LayerUpdate {
        id: group.clone(),
        name: None,
        visible: Some(true),
        locked: None,
        opacity: Some(128),
    })
    .unwrap();
    assert_eq!(e.document().layer_effective("L1"), Some((true, 128)));

    e.dispatch(Edit::LayerSetGroup {
        id: "L1".to_string(),
        group: None,
    })
    .unwrap();
    assert_eq!(e.document().layer_effective("L1"), Some((true, 255)));
}

#[test]
fn layer_color_and_duplicate_are_undoable() {
    let mut e = Editor::new(make_doc(4, 4));
    let before = e.document().hash();

    e.dispatch(Edit::LayerSetColor {
        id: "L1".to_string(),
        color: Some(3),
    })
    .unwrap();
    assert_eq!(e.document().layer("L1").unwrap().color(), Some(3));
    e.undo().unwrap();
    assert_eq!(e.document().hash(), before);

    assert!(matches!(
        e.dispatch(Edit::LayerSetColor {
            id: "L1".to_string(),
            color: Some(8),
        }),
        Err(Error::InvalidArgument(_))
    ));
    assert_eq!(e.document().hash(), before);

    e.dispatch(Edit::CelFillRect {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        rect: IRect::new(1, 1, 1, 1),
        color: Color::rgb(255, 0, 0),
    })
    .unwrap();
    let before_duplicate = e.document().hash();
    e.dispatch(Edit::LayerDuplicate {
        id: "L1".to_string(),
    })
    .unwrap();

    let layers = e.document().layers();
    assert_eq!(layers.len(), 2);
    assert_eq!(layers[1].name(), "Layer 1 副本");
    assert_eq!(layers[1].group(), None);
    assert_eq!(
        e.document().cel_image("L2", "F0").unwrap().get_pixel(1, 1),
        Some(Color::rgb(255, 0, 0))
    );
    e.undo().unwrap();
    assert_eq!(e.document().hash(), before_duplicate);
    assert_eq!(e.document().layers().len(), 1);
}

#[test]
fn layer_blend_is_undoable() {
    let mut e = Editor::new(make_doc(4, 4));
    let before = e.document().hash();
    e.dispatch(Edit::LayerSetBlend {
        id: "L1".to_string(),
        blend: pixel_core::BlendMode::Screen,
    })
    .unwrap();
    assert_eq!(
        e.document().layer("L1").unwrap().blend(),
        pixel_core::BlendMode::Screen
    );
    e.undo().unwrap();
    assert_eq!(e.document().hash(), before);
}

#[test]
fn duplicate_rejects_groups() {
    let mut e = Editor::new(make_doc(4, 4));
    e.dispatch(Edit::LayerGroupAdd {
        id: None,
        name: Some("G".to_string()),
        index: None,
    })
    .unwrap();
    let group = e
        .document()
        .layers()
        .iter()
        .find(|layer| layer.is_group())
        .unwrap()
        .id()
        .clone();
    let before = e.document().hash();
    assert!(matches!(
        e.dispatch(Edit::LayerDuplicate { id: group }),
        Err(Error::InvalidArgument(_))
    ));
    assert_eq!(e.document().hash(), before);
}

#[test]
fn layer_block_reorder_and_reparent_undo_restore_exact_order() {
    let mut e = Editor::new(make_doc(4, 4));
    e.dispatch(Edit::LayerAdd {
        id: None,
        name: Some("L2".to_string()),
        index: None,
    })
    .unwrap();
    e.dispatch(Edit::LayerGroupAdd {
        id: None,
        name: Some("G".to_string()),
        index: None,
    })
    .unwrap();
    let group = e
        .document()
        .layers()
        .iter()
        .find(|layer| layer.is_group())
        .unwrap()
        .id()
        .clone();
    e.dispatch(Edit::LayerSetGroup {
        id: "L1".to_string(),
        group: Some(group.clone()),
    })
    .unwrap();
    let before = e.document().hash();
    let before_order = e.document().layer_order();
    assert_eq!(before_order, ["L2", "L1", group.as_str()]);

    // Moving the group row moves its whole block; undo restores the stack.
    e.dispatch(Edit::LayerReorder {
        id: group.clone(),
        index: 0,
    })
    .unwrap();
    assert_eq!(e.document().layer_order(), ["L1", group.as_str(), "L2"]);
    e.undo().unwrap();
    assert_eq!(e.document().hash(), before);
    assert_eq!(e.document().layer_order(), before_order);

    // Re-parenting out of the group also restores the exact order on undo.
    e.dispatch(Edit::LayerSetGroup {
        id: "L1".to_string(),
        group: None,
    })
    .unwrap();
    assert_eq!(e.document().layer("L1").unwrap().group(), None);
    e.undo().unwrap();
    assert_eq!(e.document().hash(), before);
    assert_eq!(e.document().layer_order(), before_order);
}

#[test]
fn deleting_a_group_cascades_and_undo_restores_children() {
    let mut e = Editor::new(make_doc(4, 4));
    e.dispatch(Edit::LayerAdd {
        id: None,
        name: Some("L2".to_string()),
        index: None,
    })
    .unwrap();
    e.dispatch(Edit::LayerGroupAdd {
        id: None,
        name: Some("G".to_string()),
        index: None,
    })
    .unwrap();
    let group = e
        .document()
        .layers()
        .iter()
        .find(|layer| layer.is_group())
        .unwrap()
        .id()
        .clone();
    for id in ["L1", "L2"] {
        e.dispatch(Edit::LayerSetGroup {
            id: id.to_string(),
            group: Some(group.clone()),
        })
        .unwrap();
    }
    e.dispatch(Edit::LayerAdd {
        id: None,
        name: Some("L3".to_string()),
        index: None,
    })
    .unwrap();
    let before = e.document().hash();

    e.dispatch(Edit::LayerRemove { id: group.clone() }).unwrap();
    let remaining: Vec<String> = e
        .document()
        .layers()
        .iter()
        .map(|layer| layer.id().clone())
        .collect();
    assert_eq!(remaining, ["L3"], "group children survived removal");
    assert!(
        e.document().cels().is_empty(),
        "child cels survived removal"
    );

    e.undo().unwrap();
    assert_eq!(e.document().hash(), before, "undo did not restore the tree");
    assert_eq!(
        e.document().layer("L1").unwrap().group(),
        Some(&group),
        "undo lost the parent link"
    );
    assert_eq!(e.document().layer("L2").unwrap().group(), Some(&group));
    assert_eq!(e.document().layers().len(), 4);
}

#[test]
fn group_parent_cycles_and_cels_are_rejected() {
    let mut e = Editor::new(make_doc(4, 4));
    for name in ["G1", "G2"] {
        e.dispatch(Edit::LayerGroupAdd {
            id: None,
            name: Some(name.to_string()),
            index: None,
        })
        .unwrap();
    }
    e.dispatch(Edit::LayerSetGroup {
        id: "G1".to_string(),
        group: Some("G2".to_string()),
    })
    .unwrap();
    let hash = e.document().hash();
    assert!(matches!(
        e.dispatch(Edit::LayerSetGroup {
            id: "G2".to_string(),
            group: Some("G1".to_string()),
        }),
        Err(Error::InvalidArgument(_))
    ));
    assert_eq!(e.document().hash(), hash, "cycle rejection mutated the doc");
    assert!(matches!(
        e.dispatch(Edit::LayerSetGroup {
            id: "L1".to_string(),
            group: Some("L1".to_string()),
        }),
        Err(Error::InvalidArgument(_))
    ));
    assert!(matches!(
        e.dispatch(Edit::LayerSetGroup {
            id: "G1".to_string(),
            group: Some("L1".to_string()),
        }),
        Err(Error::InvalidArgument(_))
    ));

    let cel = Cel::new("CG", "G1", "F0", Image::transparent(4, 4).unwrap()).unwrap();
    assert!(matches!(
        e.document().clone().add_cel(cel),
        Err(Error::InvalidArgument(_))
    ));
}

#[test]
fn invalid_group_parents_are_rejected_without_mutation() {
    let mut e = Editor::new(make_doc(4, 4));
    e.dispatch(Edit::LayerGroupAdd {
        id: None,
        name: Some("G".to_string()),
        index: None,
    })
    .unwrap();
    let hash = e.document().hash();
    let undo_depth = e.history_status().undo;

    assert!(matches!(
        e.dispatch(Edit::LayerSetGroup {
            id: "L1".to_string(),
            group: Some("missing".to_string()),
        }),
        Err(Error::NotFound(_))
    ));
    assert!(matches!(
        e.dispatch(Edit::LayerSetGroup {
            id: "L1".to_string(),
            group: Some("L1".to_string()),
        }),
        Err(Error::InvalidArgument(_))
    ));
    // The group itself must not accept a cel.
    assert!(matches!(
        e.document()
            .clone()
            .add_cel(Cel::new("CG", "G1", "F0", Image::transparent(4, 4).unwrap()).unwrap()),
        Err(Error::InvalidArgument(_))
    ));
    assert_eq!(e.document().hash(), hash, "rejection mutated the document");
    assert_eq!(e.history_status().undo, undo_depth);
}

#[test]
fn ungroup_moves_children_to_parent_and_undo_restores_exact_tree() {
    let mut e = Editor::new(make_two_layer_doc());
    e.dispatch(Edit::LayerGroupAdd {
        id: Some("G1".to_string()),
        name: Some("Group".to_string()),
        index: None,
    })
    .unwrap();
    for id in ["L1", "L2"] {
        e.dispatch(Edit::LayerSetGroup {
            id: id.to_string(),
            group: Some("G1".to_string()),
        })
        .unwrap();
    }
    let before = e.document().hash();
    let before_order = e.document().layer_order();
    assert_eq!(before_order, ["L2", "L1", "G1"]);

    e.dispatch(Edit::LayerUngroup {
        id: "G1".to_string(),
    })
    .unwrap();
    assert_eq!(e.document().layer_order(), ["L2", "L1"]);
    assert_eq!(e.document().layer("L1").unwrap().group(), None);
    assert_eq!(e.document().layer("L2").unwrap().group(), None);
    assert_eq!(e.document().layers().len(), 2);
    assert_eq!(e.document().cels().len(), 2, "ungroup dropped cels");

    e.undo().unwrap();
    assert_eq!(e.document().hash(), before, "undo lost the group tree");
    assert_eq!(e.document().layer_order(), before_order);
    assert_eq!(
        e.document().layer("L1").unwrap().group(),
        Some(&"G1".to_string())
    );
    assert_eq!(
        e.document().layer("L2").unwrap().group(),
        Some(&"G1".to_string())
    );

    e.redo().unwrap();
    assert_eq!(e.document().layer_order(), ["L2", "L1"]);
    assert_eq!(e.document().layer("L1").unwrap().group(), None);
}

#[test]
fn ungroup_keeps_nested_groups_and_their_subtrees_together() {
    let mut e = Editor::new(make_two_layer_doc());
    for (id, name) in [("G1", "Outer"), ("G2", "Inner")] {
        e.dispatch(Edit::LayerGroupAdd {
            id: Some(id.to_string()),
            name: Some(name.to_string()),
            index: None,
        })
        .unwrap();
    }
    e.dispatch(Edit::LayerSetGroup {
        id: "L1".to_string(),
        group: Some("G1".to_string()),
    })
    .unwrap();
    e.dispatch(Edit::LayerSetGroup {
        id: "G2".to_string(),
        group: Some("G1".to_string()),
    })
    .unwrap();
    e.dispatch(Edit::LayerSetGroup {
        id: "L2".to_string(),
        group: Some("G2".to_string()),
    })
    .unwrap();
    let before = e.document().hash();
    let before_order = e.document().layer_order();

    let effect = e
        .dispatch(Edit::LayerUngroup {
            id: "G1".to_string(),
        })
        .unwrap();
    assert!(
        ["L1", "G2", "L2", "G1"].iter().all(|id| {
            effect
                .layer_ids
                .iter()
                .any(|affected| affected.as_str() == *id)
        }),
        "effect must list the group, direct children and nested descendants: {:?}",
        effect.layer_ids
    );
    assert_eq!(e.document().layer_order(), ["L1", "L2", "G2"]);
    assert_eq!(e.document().layer("L1").unwrap().group(), None);
    assert_eq!(e.document().layer("G2").unwrap().group(), None);
    assert_eq!(
        e.document().layer("L2").unwrap().group(),
        Some(&"G2".to_string()),
        "inner subtree was re-parented"
    );

    e.undo().unwrap();
    assert_eq!(e.document().hash(), before);
    assert_eq!(e.document().layer_order(), before_order);
    assert_eq!(
        e.document().layer("G2").unwrap().group(),
        Some(&"G1".to_string())
    );
    assert_eq!(
        e.document().layer("L2").unwrap().group(),
        Some(&"G2".to_string())
    );

    // Dissolving the inner group promotes its child to the outer group.
    e.dispatch(Edit::LayerUngroup {
        id: "G2".to_string(),
    })
    .unwrap();
    assert_eq!(e.document().layer_order(), ["L1", "L2", "G1"]);
    assert_eq!(
        e.document().layer("L2").unwrap().group(),
        Some(&"G1".to_string()),
        "inner child did not move to the outer group"
    );
    e.undo().unwrap();
    assert_eq!(e.document().hash(), before);
    assert_eq!(e.document().layer_order(), before_order);
    assert_eq!(
        e.document().layer("L2").unwrap().group(),
        Some(&"G2".to_string())
    );
}

#[test]
fn ungroup_empty_group_removes_only_the_row_and_undo_restores_it() {
    let mut doc = Document::new(Size2::new(4, 4), "empty").unwrap();
    doc.add_frame(Frame::new("F0").unwrap()).unwrap();
    doc.add_layer(Layer::new("L1", "Layer 1").unwrap()).unwrap();
    let mut e = Editor::new(doc);
    e.dispatch(Edit::LayerGroupAdd {
        id: Some("G1".to_string()),
        name: Some("Empty".to_string()),
        index: None,
    })
    .unwrap();
    let before = e.document().hash();

    e.dispatch(Edit::LayerUngroup {
        id: "G1".to_string(),
    })
    .unwrap();
    assert_eq!(e.document().layer_order(), ["L1"]);
    e.undo().unwrap();
    assert_eq!(e.document().hash(), before);
    assert_eq!(e.document().layer_order(), ["L1", "G1"]);
}

#[test]
fn ungroup_rejects_non_groups_the_only_layer_and_missing_ids() {
    let mut e = Editor::new(make_doc(4, 4));
    let hash = e.document().hash();
    let undo_depth = e.history_status().undo;

    assert!(matches!(
        e.dispatch(Edit::LayerUngroup {
            id: "L1".to_string(),
        }),
        Err(Error::InvalidArgument(_))
    ));
    assert!(matches!(
        e.dispatch(Edit::LayerUngroup {
            id: "missing".to_string(),
        }),
        Err(Error::NotFound(_))
    ));
    assert_eq!(e.document().hash(), hash, "rejection mutated the document");
    assert_eq!(e.history_status().undo, undo_depth);

    let mut doc = Document::new(Size2::new(4, 4), "only-group").unwrap();
    doc.add_frame(Frame::new("F0").unwrap()).unwrap();
    doc.add_layer(Layer::new_group("G1", "Only").unwrap())
        .unwrap();
    let mut only = Editor::new(doc);
    let only_hash = only.document().hash();
    assert!(matches!(
        only.dispatch(Edit::LayerUngroup {
            id: "G1".to_string(),
        }),
        Err(Error::InvalidArgument(_))
    ));
    assert_eq!(only.document().hash(), only_hash);
    assert_eq!(only.document().layers().len(), 1);
}

#[test]
fn ungroup_history_counts_the_group_and_restored_order() {
    let mut e = Editor::new(make_two_layer_doc());
    e.dispatch(Edit::LayerGroupAdd {
        id: Some("G1".to_string()),
        name: Some("Group with a longer name".to_string()),
        index: None,
    })
    .unwrap();
    e.dispatch(Edit::LayerSetGroup {
        id: "L1".to_string(),
        group: Some("G1".to_string()),
    })
    .unwrap();
    let before = e.history_status().bytes;
    e.dispatch(Edit::LayerUngroup {
        id: "G1".to_string(),
    })
    .unwrap();
    let used = e.history_status().bytes - before;
    // estimate_layer(group) + direct child ids + the full pre-ungroup order.
    let expected = "G1".len()
        + "Group with a longer name".len()
        + 4
        + "L1".len()
        + ["L2", "L1", "G1"].iter().map(|id| id.len()).sum::<usize>();
    assert_eq!(
        used, expected,
        "history estimate must include the group, children and restored order"
    );
}

#[test]
fn ungroup_promotes_children_between_the_parents_other_siblings() {
    let mut doc = Document::new(Size2::new(4, 4), "siblings").unwrap();
    doc.add_frame(Frame::new("F0").unwrap()).unwrap();
    for (id, name, group) in [
        ("A", "A", false),
        ("g1", "g1", false),
        ("g2", "g2", false),
        ("G", "G", true),
        ("B", "B", false),
        ("P", "P", true),
    ] {
        let layer = if group {
            Layer::new_group(id, name).unwrap()
        } else {
            Layer::new(id, name).unwrap()
        };
        doc.add_layer(layer).unwrap();
    }
    // Load-style ordering: assign parents without normalizing per link, then
    // normalize once. The array order is [A, g1, g2, G, B, P].
    doc.set_layer_group_deferred("g1", Some("G")).unwrap();
    doc.set_layer_group_deferred("g2", Some("G")).unwrap();
    doc.set_layer_group_deferred("G", Some("P")).unwrap();
    doc.set_layer_group_deferred("A", Some("P")).unwrap();
    doc.set_layer_group_deferred("B", Some("P")).unwrap();
    doc.normalize_group_blocks();
    let mut e = Editor::new(doc);
    assert_eq!(e.document().layer_order(), ["A", "g1", "g2", "G", "B", "P"]);
    let before = e.document().hash();
    let before_order = e.document().layer_order();

    e.dispatch(Edit::LayerUngroup {
        id: "G".to_string(),
    })
    .unwrap();
    assert_eq!(
        e.document().layer_order(),
        ["A", "g1", "g2", "B", "P"],
        "promoted children did not take the group's slot"
    );
    assert_eq!(
        e.document().layer("g1").unwrap().group(),
        Some(&"P".to_string())
    );
    assert_eq!(
        e.document().layer("B").unwrap().group(),
        Some(&"P".to_string())
    );

    e.undo().unwrap();
    assert_eq!(e.document().hash(), before);
    assert_eq!(e.document().layer_order(), before_order);
    assert_eq!(
        e.document().layer("g1").unwrap().group(),
        Some(&"G".to_string())
    );
}

#[test]
fn group_depth_limit_applies_to_chains_and_subtrees() {
    let mut e = Editor::new(make_doc(4, 4));
    // G1..G9 chained: the deepest layer has 8 group ancestors, the limit.
    for _ in 0..9 {
        e.dispatch(Edit::LayerGroupAdd {
            id: None,
            name: None,
            index: None,
        })
        .unwrap();
    }
    for i in 1..9 {
        e.dispatch(Edit::LayerSetGroup {
            id: format!("G{}", i + 1),
            group: Some(format!("G{i}")),
        })
        .unwrap();
    }
    assert_eq!(
        e.document()
            .layer("G9")
            .unwrap()
            .group()
            .map(String::as_str),
        Some("G8")
    );

    // A tenth level has 9 ancestors and is rejected.
    e.dispatch(Edit::LayerGroupAdd {
        id: None,
        name: None,
        index: None,
    })
    .unwrap();
    assert!(matches!(
        e.dispatch(Edit::LayerSetGroup {
            id: "G10".to_string(),
            group: Some("G9".to_string()),
        }),
        Err(Error::InvalidArgument(_))
    ));

    // Moving a group that already has descendants under a nested parent counts
    // the whole subtree: depth(G11)=2 + nesting(G1)=8 exceeds the limit.
    e.dispatch(Edit::LayerGroupAdd {
        id: None,
        name: None,
        index: None,
    })
    .unwrap();
    e.dispatch(Edit::LayerGroupAdd {
        id: None,
        name: None,
        index: None,
    })
    .unwrap();
    e.dispatch(Edit::LayerSetGroup {
        id: "G11".to_string(),
        group: Some("G12".to_string()),
    })
    .unwrap();
    assert!(matches!(
        e.dispatch(Edit::LayerSetGroup {
            id: "G1".to_string(),
            group: Some("G11".to_string()),
        }),
        Err(Error::InvalidArgument(_))
    ));
}

#[test]
fn removing_the_only_top_level_group_rolls_back_layers_links_and_cels() {
    let mut e = Editor::new(make_doc(4, 4));
    e.dispatch(Edit::LayerGroupAdd {
        id: None,
        name: Some("G".to_string()),
        index: None,
    })
    .unwrap();
    e.dispatch(Edit::LayerSetGroup {
        id: "L1".to_string(),
        group: Some("G1".to_string()),
    })
    .unwrap();
    // Flat array is [L1, G1]: the child precedes its group, which must survive
    // the rollback insert order.
    let before = e.document().hash();
    let undo_depth = e.history_status().undo;

    assert!(matches!(
        e.dispatch(Edit::LayerRemove {
            id: "G1".to_string(),
        }),
        Err(Error::InvalidArgument(_))
    ));
    assert_eq!(e.document().hash(), before, "rollback lost state");
    assert_eq!(e.document().layers().len(), 2);
    assert_eq!(
        e.document()
            .layer("L1")
            .unwrap()
            .group()
            .map(String::as_str),
        Some("G1")
    );
    assert!(
        e.document().cel("L1", "F0").is_some(),
        "rollback lost a cel"
    );
    assert_eq!(e.history_status().undo, undo_depth);
}

// ---- linked cels  ---------------------------------------------------

fn pixel_at(e: &Editor, frame: &str, x: u32, y: u32) -> Color {
    e.document()
        .cel_image("L1", frame)
        .expect("cel image")
        .get_pixel(x, y)
        .expect("pixel")
}

#[test]
fn linked_cels_share_pixels_and_unlink_copies() {
    let red = Color::rgb(255, 0, 0);
    let blue = Color::rgb(0, 0, 255);
    let green = Color::rgb(0, 255, 0);
    let mut e = Editor::new(make_doc(4, 4));
    e.dispatch(Edit::FrameAdd {
        id: None,
        after: None,
        duplicate: false,
    })
    .unwrap();
    e.dispatch(Edit::CelPaintPixels {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        points: vec![(1, 1)],
        color: red,
    })
    .unwrap();
    e.dispatch(Edit::CelLink {
        layer: "L1".to_string(),
        frame: "F1".to_string(),
        target_layer: "L1".to_string(),
        target_frame: "F0".to_string(),
    })
    .unwrap();
    assert_eq!(pixel_at(&e, "F0", 1, 1), red);
    assert_eq!(pixel_at(&e, "F1", 1, 1), red, "link did not share pixels");
    assert_eq!(
        e.document().cel("L1", "F1").unwrap().link_group(),
        e.document().cel("L1", "F0").unwrap().link_group()
    );

    // Painting either member updates both frames.
    e.dispatch(Edit::CelPaintPixels {
        layer: "L1".to_string(),
        frame: "F1".to_string(),
        points: vec![(2, 2)],
        color: blue,
    })
    .unwrap();
    assert_eq!(pixel_at(&e, "F0", 2, 2), blue, "paint did not reach F0");

    e.dispatch(Edit::CelUnlink {
        layer: "L1".to_string(),
        frame: "F1".to_string(),
    })
    .unwrap();
    e.dispatch(Edit::CelPaintPixels {
        layer: "L1".to_string(),
        frame: "F1".to_string(),
        points: vec![(3, 3)],
        color: green,
    })
    .unwrap();
    assert_eq!(pixel_at(&e, "F1", 3, 3), green);
    assert_eq!(
        pixel_at(&e, "F0", 3, 3),
        Color::TRANSPARENT,
        "unlinked cel still shares pixels"
    );

    // Undo the post-unlink paint, then undo the unlink: sharing is restored.
    e.undo().unwrap();
    e.undo().unwrap();
    assert_eq!(
        e.document().cel("L1", "F1").unwrap().link_group(),
        e.document().cel("L1", "F0").unwrap().link_group(),
        "undo unlink lost the group"
    );
    e.dispatch(Edit::CelPaintPixels {
        layer: "L1".to_string(),
        frame: "F1".to_string(),
        points: vec![(0, 0)],
        color: green,
    })
    .unwrap();
    assert_eq!(pixel_at(&e, "F0", 0, 0), green);
}

#[test]
fn linking_an_empty_frame_and_undo_restores_both_sides() {
    let red = Color::rgb(255, 0, 0);
    let mut e = Editor::new(make_doc(4, 4));
    e.dispatch(Edit::FrameAdd {
        id: None,
        after: None,
        duplicate: false,
    })
    .unwrap();
    e.dispatch(Edit::CelPaintPixels {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        points: vec![(1, 1)],
        color: red,
    })
    .unwrap();
    assert!(e.document().cel("L1", "F1").is_none());

    e.dispatch(Edit::CelLink {
        layer: "L1".to_string(),
        frame: "F1".to_string(),
        target_layer: "L1".to_string(),
        target_frame: "F0".to_string(),
    })
    .unwrap();
    assert_eq!(pixel_at(&e, "F1", 1, 1), red);

    e.undo().unwrap();
    assert!(
        e.document().cel("L1", "F1").is_none(),
        "undo left the cel it created"
    );
    assert!(
        e.document().cel("L1", "F0").unwrap().link_group().is_none(),
        "undo did not dissolve the target's new group"
    );
    assert_eq!(pixel_at(&e, "F0", 1, 1), red);

    e.redo().unwrap();
    assert_eq!(pixel_at(&e, "F1", 1, 1), red);
}

#[test]
fn cross_layer_links_are_rejected_without_mutation() {
    let mut e = Editor::new(make_doc(4, 4));
    e.dispatch(Edit::LayerAdd {
        id: None,
        name: Some("L2".to_string()),
        index: None,
    })
    .unwrap();
    e.dispatch(Edit::FrameAdd {
        id: None,
        after: None,
        duplicate: false,
    })
    .unwrap();
    let hash = e.document().hash();
    assert!(matches!(
        e.dispatch(Edit::CelLink {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            target_layer: "L2".to_string(),
            target_frame: "F1".to_string(),
        }),
        Err(Error::InvalidArgument(_))
    ));
    assert_eq!(e.document().hash(), hash);
    assert!(matches!(
        e.dispatch(Edit::CelLink {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            target_layer: "L1".to_string(),
            target_frame: "F0".to_string(),
        }),
        Err(Error::InvalidArgument(_))
    ));
}

#[test]
fn deleting_a_linked_member_keeps_the_rest_and_undoes() {
    let red = Color::rgb(255, 0, 0);
    let mut e = Editor::new(make_doc(4, 4));
    e.dispatch(Edit::FrameAdd {
        id: None,
        after: None,
        duplicate: false,
    })
    .unwrap();
    e.dispatch(Edit::CelPaintPixels {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        points: vec![(1, 1)],
        color: red,
    })
    .unwrap();
    e.dispatch(Edit::CelLink {
        layer: "L1".to_string(),
        frame: "F1".to_string(),
        target_layer: "L1".to_string(),
        target_frame: "F0".to_string(),
    })
    .unwrap();

    e.dispatch(Edit::FrameRemove {
        id: "F1".to_string(),
    })
    .unwrap();
    assert_eq!(pixel_at(&e, "F0", 1, 1), red);
    assert!(e.document().cel("L1", "F1").is_none());

    e.undo().unwrap();
    assert_eq!(
        e.document().cel("L1", "F1").unwrap().link_group(),
        e.document().cel("L1", "F0").unwrap().link_group(),
        "undo did not restore the link"
    );
    assert_eq!(pixel_at(&e, "F1", 1, 1), red);
}

#[test]
fn duplicating_a_linked_frame_creates_independent_pixels() {
    let red = Color::rgb(255, 0, 0);
    let blue = Color::rgb(0, 0, 255);
    let mut e = Editor::new(make_doc(4, 4));
    e.dispatch(Edit::FrameAdd {
        id: None,
        after: None,
        duplicate: false,
    })
    .unwrap();
    e.dispatch(Edit::CelPaintPixels {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        points: vec![(1, 1)],
        color: red,
    })
    .unwrap();
    e.dispatch(Edit::CelLink {
        layer: "L1".to_string(),
        frame: "F1".to_string(),
        target_layer: "L1".to_string(),
        target_frame: "F0".to_string(),
    })
    .unwrap();

    e.dispatch(Edit::FrameAdd {
        id: None,
        after: Some("F0".to_string()),
        duplicate: true,
    })
    .unwrap();
    let copy = e
        .document()
        .frames()
        .iter()
        .map(|f| f.id().clone())
        .find(|id| id != "F0" && id != "F1")
        .expect("duplicated frame");
    assert!(
        e.document()
            .cel("L1", &copy)
            .unwrap()
            .link_group()
            .is_none(),
        "duplicate inherited the link group"
    );
    e.dispatch(Edit::CelPaintPixels {
        layer: "L1".to_string(),
        frame: copy.clone(),
        points: vec![(2, 2)],
        color: blue,
    })
    .unwrap();
    assert_eq!(
        pixel_at(&e, "F0", 2, 2),
        Color::TRANSPARENT,
        "duplicate shares pixels with the source"
    );
}

#[test]
fn growing_a_linked_image_shifts_all_member_offsets_and_undoes() {
    let red = Color::rgb(255, 0, 0);
    let mut e = Editor::new(make_doc(4, 4));
    e.dispatch(Edit::FrameAdd {
        id: None,
        after: None,
        duplicate: false,
    })
    .unwrap();
    e.dispatch(Edit::CelLink {
        layer: "L1".to_string(),
        frame: "F1".to_string(),
        target_layer: "L1".to_string(),
        target_frame: "F0".to_string(),
    })
    .unwrap();
    e.dispatch(Edit::CelSetOffset {
        layer: "L1".to_string(),
        frame: "F1".to_string(),
        offset: IVec2::new(2, 2),
    })
    .unwrap();

    // Painting outside the shared image grows it from the top-left; every
    // member shifts by the same delta so its artwork stays put.
    e.dispatch(Edit::CelPaintPixels {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        points: vec![(-1, -1)],
        color: red,
    })
    .unwrap();
    assert_eq!(
        e.document().cel("L1", "F0").unwrap().offset(),
        IVec2::new(-1, -1)
    );
    assert_eq!(
        e.document().cel("L1", "F1").unwrap().offset(),
        IVec2::new(1, 1),
        "linked member did not follow the image origin"
    );

    e.undo().unwrap();
    assert_eq!(e.document().cel("L1", "F0").unwrap().offset(), IVec2::ZERO);
    assert_eq!(
        e.document().cel("L1", "F1").unwrap().offset(),
        IVec2::new(2, 2),
        "undo did not restore the member offset"
    );
}

#[test]
fn rect_edits_on_a_linked_cel_undo_on_the_shared_image() {
    let red = Color::rgb(255, 0, 0);
    let mut e = Editor::new(make_doc(4, 4));
    e.dispatch(Edit::FrameAdd {
        id: None,
        after: None,
        duplicate: false,
    })
    .unwrap();
    e.dispatch(Edit::CelPaintPixels {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        points: vec![(1, 1)],
        color: red,
    })
    .unwrap();
    e.dispatch(Edit::CelLink {
        layer: "L1".to_string(),
        frame: "F1".to_string(),
        target_layer: "L1".to_string(),
        target_frame: "F0".to_string(),
    })
    .unwrap();

    // Delete-key path: CelClearRect on the linked member.
    e.dispatch(Edit::CelClearRect {
        layer: "L1".to_string(),
        frame: "F1".to_string(),
        rect: IRect::new(1, 1, 1, 1),
        selection: None,
    })
    .unwrap();
    assert_eq!(pixel_at(&e, "F0", 1, 1), Color::TRANSPARENT);
    assert_eq!(pixel_at(&e, "F1", 1, 1), Color::TRANSPARENT);

    e.undo().unwrap();
    assert_eq!(pixel_at(&e, "F0", 1, 1), red, "undo hit the placeholder");
    assert_eq!(pixel_at(&e, "F1", 1, 1), red);
}

#[test]
fn removing_the_last_linked_frame_moves_the_image_into_history() {
    let mut doc = Document::new(Size2::new(4, 4), "links").unwrap();
    doc.add_layer(Layer::new("L1", "Layer 1").unwrap()).unwrap();
    doc.add_frame(Frame::new("F0").unwrap()).unwrap();
    doc.add_frame(Frame::new("F1").unwrap()).unwrap();
    doc.add_link_group(
        "K1".to_string(),
        Image::filled(32, 32, Color::rgb(1, 2, 3)).unwrap(),
    )
    .unwrap();
    doc.add_cel(Cel::new_linked("C0", "L1", "F0", "K1").unwrap())
        .unwrap();
    doc.add_cel(Cel::new("C1", "L1", "F1", Image::transparent(4, 4).unwrap()).unwrap())
        .unwrap();
    let before = doc.hash();

    let mut editor = Editor::new(doc);
    editor
        .dispatch(Edit::FrameRemove {
            id: "F0".to_string(),
        })
        .unwrap();
    let after_remove = editor.document().hash();
    assert_ne!(after_remove, before);
    assert!(
        editor.history_status().bytes >= 4096,
        "removed link image must count toward the history budget"
    );

    editor.undo().unwrap();
    assert_eq!(editor.document().hash(), before, "undo lost the link group");
    assert!(
        editor.history_status().bytes >= 4096,
        "unlinked image still needs its history budget"
    );

    editor.redo().unwrap();
    assert_eq!(editor.document().hash(), after_remove);
    assert!(
        editor.history_status().bytes >= 4096,
        "redo must re-own the removed link image"
    );
}

#[test]
fn relinking_a_linked_cel_to_another_group_is_rejected() {
    let mut e = Editor::new(make_doc(4, 4));
    for _ in 0..3 {
        e.dispatch(Edit::FrameAdd {
            id: None,
            after: None,
            duplicate: false,
        })
        .unwrap();
    }
    // F1 joins F0 (K1); F2 joins F3 (K2), so both target shapes are covered.
    for frame in ["F2", "F3"] {
        e.dispatch(Edit::CelFillRect {
            layer: "L1".to_string(),
            frame: frame.to_string(),
            rect: rect(0, 0, 1, 1),
            color: Color::rgb(1, 2, 3),
        })
        .unwrap();
    }
    for (frame, target) in [("F1", "F0"), ("F2", "F3")] {
        e.dispatch(Edit::CelLink {
            layer: "L1".to_string(),
            frame: frame.to_string(),
            target_layer: "L1".to_string(),
            target_frame: target.to_string(),
        })
        .unwrap();
    }
    let group = e
        .document()
        .cel("L1", "F1")
        .unwrap()
        .link_group()
        .unwrap()
        .to_string();
    let group2 = e
        .document()
        .cel("L1", "F2")
        .unwrap()
        .link_group()
        .unwrap()
        .to_string();
    assert_ne!(group, group2);

    // Re-linking into the same group is a no-op, not an undo step.
    let hash = e.document().hash();
    let undo = e.history_status().undo;
    e.dispatch(Edit::CelLink {
        layer: "L1".to_string(),
        frame: "F1".to_string(),
        target_layer: "L1".to_string(),
        target_frame: "F0".to_string(),
    })
    .unwrap();
    assert_eq!(e.document().hash(), hash);
    assert_eq!(e.history_status().undo, undo);

    assert!(matches!(
        e.dispatch(Edit::CelLink {
            layer: "L1".to_string(),
            frame: "F1".to_string(),
            target_layer: "L1".to_string(),
            target_frame: "F2".to_string(),
        }),
        Err(Error::InvalidArgument(_))
    ));
    assert_eq!(
        e.document().hash(),
        hash,
        "rejected relink changed the document"
    );
    assert_eq!(
        e.document().cel("L1", "F1").unwrap().link_group(),
        Some(group.as_str())
    );
    assert_eq!(
        e.document().cel("L1", "F2").unwrap().link_group(),
        Some(group2.as_str())
    );
}

#[test]
fn explicit_layer_and_frame_ids_are_used_and_collisions_rejected() {
    let mut e = Editor::new(make_doc(4, 4));
    e.dispatch(Edit::LayerAdd {
        id: Some("BG".to_string()),
        name: None,
        index: None,
    })
    .unwrap();
    assert!(e.document().layer("BG").is_some());
    assert_eq!(e.document().layer("BG").unwrap().name(), "BG");

    e.dispatch(Edit::LayerGroupAdd {
        id: Some("G9".to_string()),
        name: None,
        index: None,
    })
    .unwrap();
    assert!(e.document().layer("G9").unwrap().is_group());
    assert_eq!(e.document().layer("G9").unwrap().name(), "G9");

    e.dispatch(Edit::FrameAdd {
        id: Some("F9".to_string()),
        after: None,
        duplicate: false,
    })
    .unwrap();
    assert!(e.document().frame("F9").is_some());

    let hash = e.document().hash();
    assert!(matches!(
        e.dispatch(Edit::LayerAdd {
            id: Some("BG".to_string()),
            name: None,
            index: None,
        }),
        Err(Error::Conflict(_))
    ));
    assert!(matches!(
        e.dispatch(Edit::FrameAdd {
            id: Some("F9".to_string()),
            after: None,
            duplicate: false,
        }),
        Err(Error::Conflict(_))
    ));
    assert!(matches!(
        e.dispatch(Edit::LayerAdd {
            id: Some("bad id".to_string()),
            name: None,
            index: None,
        }),
        Err(Error::InvalidArgument(_))
    ));
    assert_eq!(
        e.document().hash(),
        hash,
        "rejected ids changed the document"
    );

    let mut reserved = make_doc(4, 4);
    for id in ["L7", "G7", "F7"] {
        reserved.reserve_id(id);
    }
    let mut e = Editor::new(reserved);
    let hash = e.document().hash();
    assert!(matches!(
        e.dispatch(Edit::LayerAdd {
            id: Some("L7".to_string()),
            name: None,
            index: None,
        }),
        Err(Error::Conflict(_))
    ));
    assert!(matches!(
        e.dispatch(Edit::LayerGroupAdd {
            id: Some("G7".to_string()),
            name: None,
            index: None,
        }),
        Err(Error::Conflict(_))
    ));
    assert!(matches!(
        e.dispatch(Edit::FrameAdd {
            id: Some("F7".to_string()),
            after: None,
            duplicate: false,
        }),
        Err(Error::Conflict(_))
    ));
    assert_eq!(
        e.document().hash(),
        hash,
        "reserved ids changed the document"
    );
}

#[test]
fn reorder_after_uses_a_stable_sibling_anchor() {
    let mut e = Editor::new(make_doc(4, 4));
    for id in ["F1", "F2"] {
        e.dispatch(Edit::FrameAdd {
            id: Some(id.to_string()),
            after: None,
            duplicate: false,
        })
        .unwrap();
    }
    let ids: Vec<String> = e
        .document()
        .frames()
        .iter()
        .map(|frame| frame.id().clone())
        .collect();
    assert_eq!(ids, ["F0", "F1", "F2"]);

    e.dispatch(Edit::FrameReorderAfter {
        id: "F0".to_string(),
        after: "F1".to_string(),
    })
    .unwrap();
    let ids: Vec<String> = e
        .document()
        .frames()
        .iter()
        .map(|frame| frame.id().clone())
        .collect();
    assert_eq!(ids, ["F1", "F0", "F2"]);

    // Moving from after the anchor (the other index branch) and a no-op.
    e.dispatch(Edit::FrameReorderAfter {
        id: "F2".to_string(),
        after: "F1".to_string(),
    })
    .unwrap();
    let ids: Vec<String> = e
        .document()
        .frames()
        .iter()
        .map(|frame| frame.id().clone())
        .collect();
    assert_eq!(ids, ["F1", "F2", "F0"]);
    let undo = e.history_status().undo;
    e.dispatch(Edit::FrameReorderAfter {
        id: "F2".to_string(),
        after: "F1".to_string(),
    })
    .unwrap();
    assert_eq!(
        e.history_status().undo,
        undo,
        "adjacent anchor added a step"
    );

    let hash = e.document().hash();
    assert!(matches!(
        e.dispatch(Edit::FrameReorderAfter {
            id: "F1".to_string(),
            after: "F1".to_string(),
        }),
        Err(Error::InvalidArgument(_))
    ));
    assert!(matches!(
        e.dispatch(Edit::FrameReorderAfter {
            id: "F1".to_string(),
            after: "missing".to_string(),
        }),
        Err(Error::NotFound(_))
    ));
    assert_eq!(
        e.document().hash(),
        hash,
        "rejected anchors changed the document"
    );

    // Layers: root siblings can anchor; crossing a group boundary is refused.
    e.dispatch(Edit::LayerAdd {
        id: Some("L2".to_string()),
        name: None,
        index: None,
    })
    .unwrap();
    e.dispatch(Edit::LayerAdd {
        id: Some("L8".to_string()),
        name: None,
        index: None,
    })
    .unwrap();
    e.dispatch(Edit::LayerReorderAfter {
        id: "L1".to_string(),
        after: "L8".to_string(),
    })
    .unwrap();
    assert_eq!(e.document().layer_order(), ["L2", "L8", "L1"]);

    // Moving from after the anchor, then an adjacent no-op.
    e.dispatch(Edit::LayerReorderAfter {
        id: "L2".to_string(),
        after: "L1".to_string(),
    })
    .unwrap();
    assert_eq!(e.document().layer_order(), ["L8", "L1", "L2"]);
    let undo = e.history_status().undo;
    e.dispatch(Edit::LayerReorderAfter {
        id: "L2".to_string(),
        after: "L1".to_string(),
    })
    .unwrap();
    assert_eq!(
        e.history_status().undo,
        undo,
        "adjacent layer anchor added a step"
    );

    e.dispatch(Edit::LayerGroupAdd {
        id: Some("G8".to_string()),
        name: Some("Group".to_string()),
        index: None,
    })
    .unwrap();
    e.dispatch(Edit::LayerSetGroup {
        id: "L2".to_string(),
        group: Some("G8".to_string()),
    })
    .unwrap();
    let hash = e.document().hash();
    assert!(matches!(
        e.dispatch(Edit::LayerReorderAfter {
            id: "L1".to_string(),
            after: "L2".to_string(),
        }),
        Err(Error::InvalidArgument(_))
    ));
    assert_eq!(
        e.document().hash(),
        hash,
        "cross-parent anchor changed the document"
    );
}

#[test]
fn masked_paint_clips_points_in_core() {
    let red = Color::rgb(255, 0, 0);
    let mut e = Editor::new(make_doc(8, 8));
    let mask = SelectionMask::rect(IRect::new(1, 1, 2, 2));
    e.dispatch(Edit::CelPaintPixelsMasked {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        points: vec![(0, 0), (1, 1), (2, 2), (3, 3)],
        color: red,
        selection: mask,
    })
    .unwrap();
    assert_eq!(pixel_at(&e, "F0", 1, 1), red);
    assert_eq!(pixel_at(&e, "F0", 2, 2), red);
    assert_eq!(pixel_at(&e, "F0", 0, 0), Color::rgba(0, 0, 0, 0));
    assert_eq!(pixel_at(&e, "F0", 3, 3), Color::rgba(0, 0, 0, 0));
}

#[test]
fn masked_paint_outside_the_mask_is_a_no_op() {
    let mut e = Editor::new(make_doc(8, 8));
    let hash = e.document().hash();
    let undo = e.history_status().undo;
    let mask = SelectionMask::rect(IRect::new(1, 1, 2, 2));
    e.dispatch(Edit::CelPaintPixelsMasked {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        points: vec![(5, 5), (6, 6)],
        color: Color::rgb(1, 2, 3),
        selection: mask,
    })
    .unwrap();
    assert_eq!(e.document().hash(), hash);
    assert_eq!(e.history_status().undo, undo);
}

#[test]
fn empty_mask_paint_does_not_create_a_cel_or_history() {
    let mut doc = Document::new(Size2::new(8, 8), "empty-mask").unwrap();
    doc.add_layer(Layer::new("L1", "Layer 1").unwrap()).unwrap();
    doc.add_frame(Frame::new("F0").unwrap()).unwrap();
    doc.set_palette(Palette::default()).unwrap();
    let mut e = Editor::new(doc);
    let hash = e.document().hash();
    e.dispatch(Edit::CelPaintPixelsMasked {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        points: vec![(1, 1)],
        color: Color::rgb(1, 2, 3),
        selection: SelectionMask::rect(IRect::new(0, 0, 0, 0)),
    })
    .unwrap();
    assert!(e.document().cel("L1", "F0").is_none());
    assert_eq!(e.document().hash(), hash);
    assert_eq!(e.history_status().undo, 0);
}

#[test]
fn stroke_expands_square_circle_and_applies_opacity() {
    let color = Color::rgb(10, 20, 30);
    let mut e = Editor::new(make_doc(8, 8));
    e.dispatch(Edit::CelStroke {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        points: vec![(2, 2)],
        color,
        brush: BrushSpec {
            size: 2,
            shape: BrushShape::Square,
            opacity: 255,
            erase: false,
        },
        selection: None,
    })
    .unwrap();
    for (x, y) in [(1, 1), (1, 2), (2, 1), (2, 2)] {
        assert_eq!(pixel_at(&e, "F0", x, y), color);
    }

    let mut e = Editor::new(make_doc(8, 8));
    e.dispatch(Edit::CelStroke {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        points: vec![(3, 3)],
        color,
        brush: BrushSpec {
            size: 3,
            shape: BrushShape::Circle,
            opacity: 128,
            erase: false,
        },
        selection: None,
    })
    .unwrap();
    let expected = Color::rgba(10, 20, 30, 128);
    assert_eq!(pixel_at(&e, "F0", 3, 3), expected);
    assert_eq!(pixel_at(&e, "F0", 2, 3), expected);
    assert_eq!(pixel_at(&e, "F0", 2, 2), Color::rgba(0, 0, 0, 0));
}

#[test]
fn stroke_honours_the_selection_mask() {
    let color = Color::rgb(9, 9, 9);
    let mut e = Editor::new(make_doc(8, 8));
    e.dispatch(Edit::CelStroke {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        points: vec![(3, 3)],
        color,
        brush: BrushSpec {
            size: 3,
            shape: BrushShape::Square,
            opacity: 255,
            erase: false,
        },
        selection: Some(SelectionMask::rect(IRect::new(3, 3, 1, 1))),
    })
    .unwrap();
    assert_eq!(pixel_at(&e, "F0", 3, 3), color);
    assert_eq!(pixel_at(&e, "F0", 2, 2), Color::rgba(0, 0, 0, 0));
}

#[test]
fn composite_fill_points_follow_the_composited_image() {
    let red = Color::rgb(255, 0, 0);
    let blue = Color::rgb(0, 0, 255);
    let mut image = Image::transparent(4, 1).unwrap();
    image.set_pixel(0, 0, red).unwrap();
    image.set_pixel(1, 0, red).unwrap();
    image.set_pixel(2, 0, blue).unwrap();
    image.set_pixel(3, 0, red).unwrap();

    assert_eq!(
        pixel_core::flood_fill_points_from_canvas(&image, 0, 0, true, 0).unwrap(),
        vec![(0, 0), (1, 0)]
    );
    assert_eq!(
        pixel_core::flood_fill_points_from_canvas(&image, 0, 0, false, 0).unwrap(),
        vec![(0, 0), (1, 0), (3, 0)]
    );
    assert!(pixel_core::flood_fill_points_from_canvas(&image, 4, 0, true, 0).is_err());
}

#[test]
fn flood_fill_tolerance_matches_near_colours() {
    let exact_red = Color::rgb(255, 0, 0);
    let near_red = Color::rgb(245, 0, 0);
    let blue = Color::rgb(0, 0, 255);
    let build = || {
        let mut e = Editor::new(make_doc(4, 4));
        e.dispatch(Edit::CelFillRect {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            rect: IRect::new(0, 0, 2, 4),
            color: exact_red,
        })
        .unwrap();
        e.dispatch(Edit::CelFillRect {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            rect: IRect::new(2, 0, 2, 4),
            color: near_red,
        })
        .unwrap();
        e
    };

    let mut exact = build();
    exact
        .dispatch(Edit::CelFloodFill {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            x: 0,
            y: 0,
            color: blue,
            contiguous: true,
            tolerance: 0,
        })
        .unwrap();
    assert_eq!(pixel_at(&exact, "F0", 1, 1), blue);
    assert_eq!(pixel_at(&exact, "F0", 2, 1), near_red);

    let mut tolerant = build();
    tolerant
        .dispatch(Edit::CelFloodFill {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            x: 0,
            y: 0,
            color: blue,
            contiguous: true,
            tolerance: 10,
        })
        .unwrap();
    assert_eq!(pixel_at(&tolerant, "F0", 2, 1), blue);
}

#[test]
fn stroke_multiplies_colour_alpha_by_opacity() {
    let mut e = Editor::new(make_doc(8, 8));
    e.dispatch(Edit::CelStroke {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        points: vec![(2, 2)],
        color: Color::rgba(10, 20, 30, 128),
        brush: BrushSpec {
            size: 1,
            shape: BrushShape::Square,
            opacity: 128,
            erase: false,
        },
        selection: None,
    })
    .unwrap();
    assert_eq!(pixel_at(&e, "F0", 2, 2), Color::rgba(10, 20, 30, 64));
}

#[test]
fn stroke_erase_reduces_alpha_by_strength_and_undoes() {
    let red = Color::rgb(255, 0, 0);
    let mut e = Editor::new(make_doc(8, 8));
    e.dispatch(Edit::CelFillRect {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        rect: IRect::new(0, 0, 8, 8),
        color: red,
    })
    .unwrap();
    e.dispatch(Edit::CelStroke {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        points: vec![(2, 2)],
        color: Color::rgba(0, 0, 0, 0),
        brush: BrushSpec {
            size: 1,
            shape: BrushShape::Square,
            opacity: 128,
            erase: true,
        },
        selection: None,
    })
    .unwrap();
    assert_eq!(pixel_at(&e, "F0", 2, 2), Color::rgba(255, 0, 0, 127));
    e.undo().unwrap();
    assert_eq!(pixel_at(&e, "F0", 2, 2), red);
    e.redo().unwrap();
    assert_eq!(pixel_at(&e, "F0", 2, 2), Color::rgba(255, 0, 0, 127));
}

#[test]
fn stroke_erase_rounds_low_alpha_instead_of_truncating() {
    let mut e = Editor::new(make_doc(8, 8));
    e.dispatch(Edit::CelFillRect {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        rect: IRect::new(2, 2, 1, 1),
        color: Color::rgba(255, 0, 0, 3),
    })
    .unwrap();
    e.dispatch(Edit::CelStroke {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        points: vec![(2, 2)],
        color: Color::rgba(0, 0, 0, 0),
        brush: BrushSpec {
            size: 1,
            shape: BrushShape::Square,
            opacity: 1,
            erase: true,
        },
        selection: None,
    })
    .unwrap();
    // 3 * 254 / 255 = 2.988 -> round 3 (floor would be 2).
    assert_eq!(pixel_at(&e, "F0", 2, 2), Color::rgba(255, 0, 0, 3));
}

#[test]
fn stroke_erase_honours_the_selection_mask() {
    let red = Color::rgb(255, 0, 0);
    let mut e = Editor::new(make_doc(8, 8));
    e.dispatch(Edit::CelFillRect {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        rect: IRect::new(0, 0, 8, 8),
        color: red,
    })
    .unwrap();
    e.dispatch(Edit::CelStroke {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        points: vec![(2, 2)],
        color: Color::rgba(0, 0, 0, 0),
        brush: BrushSpec {
            size: 3,
            shape: BrushShape::Square,
            opacity: 128,
            erase: true,
        },
        selection: Some(SelectionMask::rect(IRect::new(2, 2, 1, 1))),
    })
    .unwrap();
    assert_eq!(pixel_at(&e, "F0", 2, 2), Color::rgba(255, 0, 0, 127));
    assert_eq!(
        pixel_at(&e, "F0", 1, 1),
        red,
        "erase crossed the selection mask"
    );
}

#[test]
fn stroke_erase_reaches_linked_cels_and_undoes_once() {
    let red = Color::rgb(255, 0, 0);
    let mut e = Editor::new(make_doc(4, 4));
    e.dispatch(Edit::FrameAdd {
        id: None,
        after: None,
        duplicate: false,
    })
    .unwrap();
    e.dispatch(Edit::CelPaintPixels {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        points: vec![(1, 1)],
        color: red,
    })
    .unwrap();
    e.dispatch(Edit::CelLink {
        layer: "L1".to_string(),
        frame: "F1".to_string(),
        target_layer: "L1".to_string(),
        target_frame: "F0".to_string(),
    })
    .unwrap();
    e.dispatch(Edit::CelStroke {
        layer: "L1".to_string(),
        frame: "F1".to_string(),
        points: vec![(1, 1)],
        color: Color::rgba(0, 0, 0, 0),
        brush: BrushSpec {
            size: 1,
            shape: BrushShape::Square,
            opacity: 128,
            erase: true,
        },
        selection: None,
    })
    .unwrap();
    assert_eq!(pixel_at(&e, "F0", 1, 1), Color::rgba(255, 0, 0, 127));
    assert_eq!(pixel_at(&e, "F1", 1, 1), Color::rgba(255, 0, 0, 127));
    e.undo().unwrap();
    assert_eq!(pixel_at(&e, "F0", 1, 1), red);
    assert_eq!(pixel_at(&e, "F1", 1, 1), red);
}

#[test]
fn erase_outside_the_cel_does_not_grow_or_create_it() {
    let mut e = Editor::new(make_doc(8, 8));
    e.dispatch(Edit::CelFillRect {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        rect: IRect::new(0, 0, 1, 1),
        color: Color::rgb(255, 0, 0),
    })
    .unwrap();
    let before = e.document().hash();
    let (w, h) = {
        let image = e.document().cel_image("L1", "F0").unwrap();
        (image.width(), image.height())
    };
    e.dispatch(Edit::CelStroke {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        points: vec![(7, 7)],
        color: Color::rgba(0, 0, 0, 0),
        brush: BrushSpec {
            size: 3,
            shape: BrushShape::Square,
            opacity: 128,
            erase: true,
        },
        selection: None,
    })
    .unwrap();
    assert_eq!(
        e.document().hash(),
        before,
        "erase outside the cel changed the document"
    );
    let image = e.document().cel_image("L1", "F0").unwrap();
    assert_eq!(
        (image.width(), image.height()),
        (w, h),
        "erase grew the cel"
    );
}

#[test]
fn stroke_erase_zero_is_a_noop_and_full_strength_clears() {
    let red = Color::rgb(255, 0, 0);
    let mut e = Editor::new(make_doc(8, 8));
    e.dispatch(Edit::CelFillRect {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        rect: IRect::new(0, 0, 8, 8),
        color: red,
    })
    .unwrap();
    let before = e.document().hash();
    e.dispatch(Edit::CelStroke {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        points: vec![(3, 3)],
        color: Color::rgba(0, 0, 0, 0),
        brush: BrushSpec {
            size: 1,
            shape: BrushShape::Square,
            opacity: 0,
            erase: true,
        },
        selection: None,
    })
    .unwrap();
    assert_eq!(e.document().hash(), before);
    e.dispatch(Edit::CelStroke {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        points: vec![(3, 3)],
        color: Color::rgba(0, 0, 0, 0),
        brush: BrushSpec {
            size: 1,
            shape: BrushShape::Square,
            opacity: 255,
            erase: true,
        },
        selection: None,
    })
    .unwrap();
    assert_eq!(pixel_at(&e, "F0", 3, 3), Color::rgba(255, 0, 0, 0));
}

#[test]
fn stroke_clips_to_the_canvas_and_grows_then_undoes() {
    let mut e = Editor::new(make_doc(8, 8));
    e.dispatch(Edit::CelSetOffset {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        offset: IVec2::new(4, 4),
    })
    .unwrap();
    let before = e.document().hash();
    e.dispatch(Edit::CelStroke {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        points: vec![(0, 0)],
        color: Color::rgb(1, 2, 3),
        brush: BrushSpec {
            size: 3,
            shape: BrushShape::Square,
            opacity: 255,
            erase: false,
        },
        selection: None,
    })
    .unwrap();
    let cel = e.document().cel("L1", "F0").unwrap();
    assert_eq!(
        cel.offset(),
        IVec2::ZERO,
        "stroke did not clip to the canvas"
    );
    assert_eq!((cel.image().width(), cel.image().height()), (12, 12));
    e.undo().unwrap();
    assert_eq!(
        e.document().hash(),
        before,
        "undo did not restore the offset"
    );
}

#[test]
fn flood_fill_tolerance_changes_only_near_pixels() {
    let exact_red = Color::rgb(255, 0, 0);
    let near_red = Color::rgb(245, 0, 0);
    let build = || {
        let mut e = Editor::new(make_doc(4, 4));
        e.dispatch(Edit::CelFillRect {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            rect: IRect::new(0, 0, 2, 4),
            color: exact_red,
        })
        .unwrap();
        e.dispatch(Edit::CelFillRect {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            rect: IRect::new(2, 0, 2, 4),
            color: near_red,
        })
        .unwrap();
        e
    };

    // target == color but tolerance > 0: near pixels must still change.
    let mut e = build();
    e.dispatch(Edit::CelFloodFill {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        x: 0,
        y: 0,
        color: exact_red,
        contiguous: true,
        tolerance: 10,
    })
    .unwrap();
    assert_eq!(pixel_at(&e, "F0", 2, 1), exact_red);

    // Exact target with tolerance 0 stays a no-op.
    let mut e = build();
    let undo = e.history_status().undo;
    e.dispatch(Edit::CelFloodFill {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        x: 0,
        y: 0,
        color: exact_red,
        contiguous: true,
        tolerance: 0,
    })
    .unwrap();
    assert_eq!(e.history_status().undo, undo);
}

#[test]
fn flood_fill_tolerance_handles_full_range_and_already_exact() {
    let red = Color::rgb(255, 0, 0);
    let blue = Color::rgb(0, 0, 255);
    let mut e = Editor::new(make_doc(4, 4));
    e.dispatch(Edit::CelFillRect {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        rect: IRect::new(0, 0, 4, 4),
        color: red,
    })
    .unwrap();
    let undo = e.history_status().undo;
    e.dispatch(Edit::CelFloodFill {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        x: 0,
        y: 0,
        color: red,
        contiguous: true,
        tolerance: 10,
    })
    .unwrap();
    assert_eq!(
        e.history_status().undo,
        undo,
        "exact fill made an empty step"
    );

    e.dispatch(Edit::CelFloodFill {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        x: 0,
        y: 0,
        color: blue,
        contiguous: true,
        tolerance: 255,
    })
    .unwrap();
    assert_eq!(pixel_at(&e, "F0", 3, 3), blue);

    // Alpha is part of the tolerance match too.
    let opaque = Color::rgba(10, 20, 30, 255);
    let half = Color::rgba(10, 20, 30, 250);
    let mut e = Editor::new(make_doc(4, 4));
    e.dispatch(Edit::CelFillRect {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        rect: IRect::new(0, 0, 2, 4),
        color: opaque,
    })
    .unwrap();
    e.dispatch(Edit::CelFillRect {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        rect: IRect::new(2, 0, 2, 4),
        color: half,
    })
    .unwrap();
    e.dispatch(Edit::CelFloodFill {
        layer: "L1".to_string(),
        frame: "F0".to_string(),
        x: 0,
        y: 0,
        color: blue,
        contiguous: true,
        tolerance: 10,
    })
    .unwrap();
    assert_eq!(pixel_at(&e, "F0", 2, 1), blue);
}

#[test]
fn removing_a_frame_removes_tags_and_undo_restores_them() {
    let mut doc = make_doc(4, 4);
    doc.add_frame(Frame::new("F1").unwrap()).unwrap();
    for (id, name, from, to, direction) in [
        ("T1", "Walk", "F0", "F1", TagDirection::Forward),
        ("T2", "Idle", "F1", "F1", TagDirection::Reverse),
        ("T3", "Blink", "F0", "F0", TagDirection::PingPong),
    ] {
        doc.add_tag(Tag::new(id, name, from, to, Color::rgb(10, 20, 30), direction).unwrap())
            .unwrap();
    }
    let before = doc.hash();
    let mut e = Editor::new(doc);
    e.dispatch(Edit::FrameRemove {
        id: "F0".to_string(),
    })
    .unwrap();
    assert_eq!(e.document().tags().len(), 1);
    assert_eq!(e.document().tags()[0].name(), "Idle");
    e.undo().unwrap();
    let names: Vec<&str> = e.document().tags().iter().map(|tag| tag.name()).collect();
    assert_eq!(names, ["Walk", "Idle", "Blink"]);
    assert_eq!(e.document().hash(), before);
    e.redo().unwrap();
    assert_eq!(e.document().tags().len(), 1);
}

#[test]
fn tag_commands_add_update_remove_and_undo() {
    let mut e = Editor::new(make_doc(8, 8));
    e.dispatch(Edit::FrameAdd {
        id: None,
        after: None,
        duplicate: false,
    })
    .unwrap();
    e.dispatch(Edit::FrameAdd {
        id: None,
        after: None,
        duplicate: false,
    })
    .unwrap();
    let color = Color::rgba(10, 20, 30, 255);
    e.dispatch(Edit::TagAdd {
        id: None,
        name: "Walk".to_string(),
        from: "F0".to_string(),
        to: "F1".to_string(),
        color,
        direction: "forward".to_string(),
    })
    .unwrap();
    assert_eq!(e.document().tags().len(), 1);
    let tag = &e.document().tags()[0];
    assert_eq!(tag.id(), "T1");
    assert_eq!(tag.name(), "Walk");
    assert_eq!(tag.from(), "F0");
    assert_eq!(tag.to(), "F1");
    assert_eq!(tag.color(), color);
    assert_eq!(tag.direction(), pixel_core::TagDirection::Forward);

    e.undo().unwrap();
    assert!(e.document().tags().is_empty());
    e.redo().unwrap();
    assert_eq!(e.document().tags().len(), 1);

    e.dispatch(Edit::TagUpdate {
        id: "T1".to_string(),
        name: Some("Run".to_string()),
        from: Some("F1".to_string()),
        to: Some("F2".to_string()),
        color: None,
        direction: Some("ping_pong".to_string()),
    })
    .unwrap();
    let tag = &e.document().tags()[0];
    assert_eq!(tag.name(), "Run");
    assert_eq!(tag.from(), "F1");
    assert_eq!(tag.to(), "F2");
    assert_eq!(tag.color(), color);
    assert_eq!(tag.direction(), pixel_core::TagDirection::PingPong);
    e.undo().unwrap();
    assert_eq!(e.document().tags()[0].name(), "Walk");

    e.dispatch(Edit::TagRemove {
        id: "T1".to_string(),
    })
    .unwrap();
    assert!(e.document().tags().is_empty());
    e.undo().unwrap();
    assert_eq!(e.document().tags()[0].id(), "T1");

    assert!(e
        .dispatch(Edit::TagAdd {
            id: None,
            name: "Bad".to_string(),
            from: "F0".to_string(),
            to: "F9".to_string(),
            color,
            direction: "forward".to_string(),
        })
        .is_err());
    assert!(e
        .dispatch(Edit::TagUpdate {
            id: "T1".to_string(),
            name: None,
            from: None,
            to: None,
            color: None,
            direction: Some("sideways".to_string()),
        })
        .is_err());
}

#[test]
fn tags_validate_ids_endpoints_and_uniqueness() {
    let mut doc = make_doc(4, 4);
    doc.add_frame(Frame::new("F1").unwrap()).unwrap();
    let tag = Tag::new(
        "T1",
        "Walk",
        "F0",
        "F1",
        Color::rgb(1, 2, 3),
        TagDirection::PingPong,
    )
    .unwrap();
    doc.add_tag(tag.clone()).unwrap();
    assert!(matches!(doc.add_tag(tag), Err(Error::Conflict(_))));
    assert!(matches!(
        doc.add_tag(
            Tag::new(
                "T2",
                "Bad",
                "F0",
                "missing",
                Color::rgb(1, 2, 3),
                TagDirection::Forward
            )
            .unwrap()
        ),
        Err(Error::NotFound(_))
    ));
    assert!(Tag::new(
        "bad id",
        "x",
        "F0",
        "F0",
        Color::rgb(1, 2, 3),
        TagDirection::Forward
    )
    .is_err());
    assert!(Tag::new(
        "T9",
        " ",
        "F0",
        "F0",
        Color::rgb(1, 2, 3),
        TagDirection::Forward
    )
    .is_err());
    doc.reserve_id("T8");
    assert!(matches!(
        doc.add_tag(
            Tag::new(
                "T8",
                "Reserved",
                "F0",
                "F0",
                Color::rgb(1, 2, 3),
                TagDirection::Forward
            )
            .unwrap()
        ),
        Err(Error::Conflict(_))
    ));
    let hash = doc.hash();
    doc.remove_tag("T1").unwrap();
    assert_ne!(doc.hash(), hash);
    assert!(matches!(doc.remove_tag("T1"), Err(Error::NotFound(_))));
}

#[test]
fn frame_removal_history_counts_tag_bytes() {
    let build = |with_tag: bool| {
        let mut doc = make_doc(4, 4);
        doc.add_frame(Frame::new("F1").unwrap()).unwrap();
        if with_tag {
            doc.add_tag(
                Tag::new(
                    "T1",
                    "A rather long tag name",
                    "F0",
                    "F1",
                    Color::rgb(1, 2, 3),
                    TagDirection::Forward,
                )
                .unwrap(),
            )
            .unwrap();
        }
        let mut e = Editor::new(doc);
        e.dispatch(Edit::FrameRemove {
            id: "F0".to_string(),
        })
        .unwrap();
        e.history_status().bytes
    };
    assert!(build(true) > build(false) + 20);
}

#[test]
fn undo_can_restore_a_reserved_tag_id() {
    let mut doc = make_doc(4, 4);
    doc.add_frame(Frame::new("F1").unwrap()).unwrap();
    doc.add_tag(
        Tag::new(
            "T1",
            "Walk",
            "F0",
            "F1",
            Color::rgb(1, 2, 3),
            TagDirection::Forward,
        )
        .unwrap(),
    )
    .unwrap();
    doc.reserve_id("T1");
    let mut e = Editor::new(doc);
    e.dispatch(Edit::FrameRemove {
        id: "F0".to_string(),
    })
    .unwrap();
    e.undo().unwrap();
    assert_eq!(e.document().tags()[0].id(), "T1");
}

#[test]
fn move_selection_with_a_mask_moves_only_selected_pixels() {
    let mut editor = Editor::new(make_doc(4, 4));
    editor
        .dispatch(Edit::CelPaintPixels {
            layer: "L1".into(),
            frame: "F0".into(),
            points: vec![(0, 0), (1, 0), (0, 1), (1, 1)],
            color: Color::rgb(255, 0, 0),
        })
        .unwrap();
    editor
        .dispatch(Edit::CelPaintPixels {
            layer: "L1".into(),
            frame: "F0".into(),
            points: vec![(1, 0)],
            color: Color::rgb(0, 0, 255),
        })
        .unwrap();
    let mask = SelectionMask::from_points(IRect::new(0, 0, 2, 2), &[(0, 0), (1, 1)]).unwrap();

    editor
        .dispatch(Edit::CelMoveSelection {
            layer: "L1".into(),
            frame: "F0".into(),
            rect: IRect::new(0, 0, 2, 2),
            dx: 2,
            dy: 2,
            selection: Some(mask),
        })
        .unwrap();

    assert_eq!(pixel_at(&editor, "F0", 0, 0), Color::TRANSPARENT);
    assert_eq!(pixel_at(&editor, "F0", 1, 1), Color::TRANSPARENT);
    assert_eq!(pixel_at(&editor, "F0", 1, 0), Color::rgb(0, 0, 255));
    assert_eq!(pixel_at(&editor, "F0", 0, 1), Color::rgb(255, 0, 0));
    assert_eq!(pixel_at(&editor, "F0", 2, 2), Color::rgb(255, 0, 0));
    assert_eq!(pixel_at(&editor, "F0", 3, 3), Color::rgb(255, 0, 0));
    assert_eq!(pixel_at(&editor, "F0", 3, 2), Color::TRANSPARENT);

    editor.undo().unwrap();
    assert_eq!(pixel_at(&editor, "F0", 0, 0), Color::rgb(255, 0, 0));
    assert_eq!(pixel_at(&editor, "F0", 1, 1), Color::rgb(255, 0, 0));
    assert_eq!(pixel_at(&editor, "F0", 2, 2), Color::TRANSPARENT);
}

#[test]
fn clear_rect_with_a_mask_clears_only_selected_pixels() {
    let mut editor = Editor::new(make_doc(4, 4));
    let red = Color::rgb(255, 0, 0);
    editor
        .dispatch(Edit::CelPaintPixels {
            layer: "L1".into(),
            frame: "F0".into(),
            points: vec![(0, 0), (1, 0), (0, 1), (1, 1)],
            color: red,
        })
        .unwrap();
    let mask = SelectionMask::from_points(IRect::new(0, 0, 2, 2), &[(0, 0), (1, 1)]).unwrap();
    editor
        .dispatch(Edit::CelClearRect {
            layer: "L1".into(),
            frame: "F0".into(),
            rect: IRect::new(0, 0, 2, 2),
            selection: Some(mask),
        })
        .unwrap();

    assert_eq!(pixel_at(&editor, "F0", 0, 0), Color::TRANSPARENT);
    assert_eq!(pixel_at(&editor, "F0", 1, 1), Color::TRANSPARENT);
    assert_eq!(pixel_at(&editor, "F0", 1, 0), red);
    assert_eq!(pixel_at(&editor, "F0", 0, 1), red);

    editor.undo().unwrap();
    for (x, y) in [(0, 0), (1, 0), (0, 1), (1, 1)] {
        assert_eq!(pixel_at(&editor, "F0", x, y), red);
    }
}

#[test]
fn paste_pixels_with_a_mask_keeps_unselected_destination() {
    let mut editor = Editor::new(make_doc(4, 4));
    let blue = Color::rgb(0, 0, 255);
    editor
        .dispatch(Edit::CelPaintPixels {
            layer: "L1".into(),
            frame: "F0".into(),
            points: vec![(0, 0), (1, 0)],
            color: blue,
        })
        .unwrap();
    let red = Color::rgb(255, 0, 0);
    let pixels: Vec<u8> = (0..4).flat_map(|_| [red.r, red.g, red.b, red.a]).collect();
    let mask = SelectionMask::from_points(IRect::new(0, 0, 2, 2), &[(0, 0), (1, 1)]).unwrap();
    editor
        .dispatch(Edit::CelPastePixels {
            layer: "L1".into(),
            frame: "F0".into(),
            rect: IRect::new(0, 0, 2, 2),
            pixels,
            selection: Some(mask),
        })
        .unwrap();

    assert_eq!(pixel_at(&editor, "F0", 0, 0), red);
    assert_eq!(pixel_at(&editor, "F0", 1, 0), blue);
    assert_eq!(pixel_at(&editor, "F0", 0, 1), Color::TRANSPARENT);
    assert_eq!(pixel_at(&editor, "F0", 1, 1), red);

    editor.undo().unwrap();
    assert_eq!(pixel_at(&editor, "F0", 0, 0), blue);
    assert_eq!(pixel_at(&editor, "F0", 1, 0), blue);
    assert_eq!(pixel_at(&editor, "F0", 1, 1), Color::TRANSPARENT);
}

#[test]
fn masked_clear_uses_cel_image_coordinates_with_a_nonzero_offset() {
    let mut editor = Editor::new(make_doc(16, 16));
    editor
        .dispatch(Edit::CelSetOffset {
            layer: "L1".into(),
            frame: "F0".into(),
            offset: IVec2::new(3, 3),
        })
        .unwrap();
    let red = Color::rgb(255, 0, 0);
    editor
        .dispatch(Edit::CelPaintPixels {
            layer: "L1".into(),
            frame: "F0".into(),
            points: vec![(3, 3), (4, 3), (3, 4), (4, 4)],
            color: red,
        })
        .unwrap();
    // Canvas (3,3) is image (0,0); the mask uses the image space, like rect.
    let mask = SelectionMask::from_points(IRect::new(0, 0, 2, 2), &[(0, 0), (1, 1)]).unwrap();
    editor
        .dispatch(Edit::CelClearRect {
            layer: "L1".into(),
            frame: "F0".into(),
            rect: IRect::new(0, 0, 2, 2),
            selection: Some(mask),
        })
        .unwrap();

    assert_eq!(pixel_at(&editor, "F0", 0, 0), Color::TRANSPARENT);
    assert_eq!(pixel_at(&editor, "F0", 1, 1), Color::TRANSPARENT);
    assert_eq!(pixel_at(&editor, "F0", 1, 0), red);
    assert_eq!(pixel_at(&editor, "F0", 0, 1), red);

    editor.undo().unwrap();
    assert_eq!(pixel_at(&editor, "F0", 0, 0), red);
    assert_eq!(pixel_at(&editor, "F0", 1, 1), red);
}

#[test]
fn transform_selection_flips_rotates_and_undoes() {
    let mut editor = Editor::new(make_doc(4, 4));
    let red = Color::rgb(255, 0, 0);
    let blue = Color::rgb(0, 0, 255);
    editor
        .dispatch(Edit::CelPaintPixels {
            layer: "L1".into(),
            frame: "F0".into(),
            points: vec![(0, 0)],
            color: red,
        })
        .unwrap();
    editor
        .dispatch(Edit::CelPaintPixels {
            layer: "L1".into(),
            frame: "F0".into(),
            points: vec![(1, 0)],
            color: blue,
        })
        .unwrap();
    let mask = SelectionMask::rect(IRect::new(0, 0, 2, 1));
    editor
        .dispatch(Edit::CelTransformSelection {
            layer: "L1".into(),
            frame: "F0".into(),
            selection: mask.clone(),
            target: IRect::new(0, 0, 2, 1),
            flip_x: true,
            flip_y: false,
            quarter: 0,
        })
        .unwrap();
    assert_eq!(pixel_at(&editor, "F0", 0, 0), blue);
    assert_eq!(pixel_at(&editor, "F0", 1, 0), red);

    editor.undo().unwrap();
    assert_eq!(pixel_at(&editor, "F0", 0, 0), red);
    assert_eq!(pixel_at(&editor, "F0", 1, 0), blue);

    // 90° clockwise: red moves to (0,0), blue to (0,1) of a 1×2 target.
    editor
        .dispatch(Edit::CelTransformSelection {
            layer: "L1".into(),
            frame: "F0".into(),
            selection: mask,
            target: IRect::new(0, 0, 1, 2),
            flip_x: false,
            flip_y: false,
            quarter: 1,
        })
        .unwrap();
    assert_eq!(pixel_at(&editor, "F0", 0, 0), red);
    assert_eq!(pixel_at(&editor, "F0", 0, 1), blue);
    editor.undo().unwrap();
    assert_eq!(pixel_at(&editor, "F0", 0, 0), red);
    assert_eq!(pixel_at(&editor, "F0", 1, 0), blue);
}

#[test]
fn crop_to_selection_changes_canvas_and_undoes() {
    let mut editor = Editor::new(make_doc(4, 4));
    let red = Color::rgb(255, 0, 0);
    let blue = Color::rgb(0, 0, 255);
    editor
        .dispatch(Edit::CelPaintPixels {
            layer: "L1".into(),
            frame: "F0".into(),
            points: vec![(1, 1)],
            color: red,
        })
        .unwrap();
    editor
        .dispatch(Edit::CelPaintPixels {
            layer: "L1".into(),
            frame: "F0".into(),
            points: vec![(2, 2)],
            color: blue,
        })
        .unwrap();

    editor
        .dispatch(Edit::CanvasCropToSelection {
            selection: SelectionMask::rect(IRect::new(1, 1, 2, 2)),
        })
        .unwrap();
    assert_eq!(editor.document().canvas(), Size2::new(2, 2));
    assert_eq!(pixel_at(&editor, "F0", 0, 0), red);
    assert_eq!(pixel_at(&editor, "F0", 1, 1), blue);
    assert_eq!(pixel_at(&editor, "F0", 0, 1), Color::TRANSPARENT);

    editor.undo().unwrap();
    assert_eq!(editor.document().canvas(), Size2::new(4, 4));
    assert_eq!(pixel_at(&editor, "F0", 1, 1), red);
    assert_eq!(pixel_at(&editor, "F0", 2, 2), blue);
}

#[test]
fn crop_to_a_nonrect_selection_clears_pixels_inside_bounds_but_outside_mask() {
    let mut editor = Editor::new(make_doc(4, 4));
    let red = Color::rgb(255, 0, 0);
    let blue = Color::rgb(0, 0, 255);
    editor
        .dispatch(Edit::CelPaintPixels {
            layer: "L1".into(),
            frame: "F0".into(),
            points: vec![(1, 1), (2, 1), (1, 2), (2, 2)],
            color: red,
        })
        .unwrap();
    editor
        .dispatch(Edit::CelPaintPixels {
            layer: "L1".into(),
            frame: "F0".into(),
            points: vec![(2, 1)],
            color: blue,
        })
        .unwrap();
    let mask = SelectionMask::from_points(IRect::new(1, 1, 2, 2), &[(1, 1)]).unwrap();
    editor
        .dispatch(Edit::CanvasCropToSelection { selection: mask })
        .unwrap();

    assert_eq!(editor.document().canvas(), Size2::new(2, 2));
    assert_eq!(pixel_at(&editor, "F0", 0, 0), red);
    assert_eq!(pixel_at(&editor, "F0", 1, 0), Color::TRANSPARENT);
    assert_eq!(pixel_at(&editor, "F0", 0, 1), Color::TRANSPARENT);
    assert_eq!(pixel_at(&editor, "F0", 1, 1), Color::TRANSPARENT);

    editor.undo().unwrap();
    assert_eq!(editor.document().canvas(), Size2::new(4, 4));
    assert_eq!(pixel_at(&editor, "F0", 2, 1), blue);
}

#[test]
fn crop_handles_a_cel_offset() {
    let mut editor = Editor::new(make_doc(8, 8));
    let red = Color::rgb(255, 0, 0);
    editor
        .dispatch(Edit::CelSetOffset {
            layer: "L1".into(),
            frame: "F0".into(),
            offset: IVec2::new(2, 2),
        })
        .unwrap();
    editor
        .dispatch(Edit::CelPaintPixels {
            layer: "L1".into(),
            frame: "F0".into(),
            points: vec![(3, 3)],
            color: red,
        })
        .unwrap();
    editor
        .dispatch(Edit::CanvasCropToSelection {
            selection: SelectionMask::rect(IRect::new(3, 3, 2, 2)),
        })
        .unwrap();

    assert_eq!(editor.document().canvas(), Size2::new(2, 2));
    assert_eq!(pixel_at(&editor, "F0", 0, 0), red);
    editor.undo().unwrap();
    assert_eq!(editor.document().canvas(), Size2::new(8, 8));
    assert_eq!(pixel_at(&editor, "F0", 1, 1), red);
}

#[test]
fn crop_preserves_linked_members_with_different_offsets() {
    let mut editor = Editor::new(make_doc(8, 8));
    editor
        .dispatch(Edit::CelSetOffset {
            layer: "L1".into(),
            frame: "F0".into(),
            offset: IVec2::new(3, 0),
        })
        .unwrap();
    editor
        .dispatch(Edit::FrameAdd {
            id: None,
            after: Some("F0".into()),
            duplicate: false,
        })
        .unwrap();
    editor
        .dispatch(Edit::CelLink {
            layer: "L1".into(),
            frame: "F1".into(),
            target_layer: "L1".into(),
            target_frame: "F0".into(),
        })
        .unwrap();
    let red = Color::rgb(255, 0, 0);
    editor
        .dispatch(Edit::CelPaintPixels {
            layer: "L1".into(),
            frame: "F0".into(),
            points: vec![(5, 5)],
            color: red,
        })
        .unwrap();
    editor
        .dispatch(Edit::CanvasCropToSelection {
            selection: SelectionMask::rect(IRect::new(5, 5, 1, 1)),
        })
        .unwrap();

    assert_eq!(editor.document().canvas(), Size2::new(1, 1));
    let f0 = editor.document().cel_image("L1", "F0").unwrap();
    let f1 = editor.document().cel_image("L1", "F1").unwrap();
    let f0_offset = editor.document().cel("L1", "F0").unwrap().offset();
    let f1_offset = editor.document().cel("L1", "F1").unwrap().offset();
    assert_eq!(f0_offset, IVec2::ZERO);
    assert_eq!(f1_offset, IVec2::new(-3, 0));
    assert_eq!(f0.get_pixel(0, 0), Some(red));
    assert_eq!(f1.get_pixel(3, 0), Some(Color::TRANSPARENT));
}

#[test]
fn crop_rejects_locked_layers() {
    let mut editor = Editor::new(make_doc(4, 4));
    editor
        .dispatch(Edit::LayerUpdate {
            id: "L1".into(),
            name: None,
            visible: None,
            locked: Some(true),
            opacity: None,
        })
        .unwrap();
    let before = editor.document().hash();
    let result = editor.dispatch(Edit::CanvasCropToSelection {
        selection: SelectionMask::rect(IRect::new(1, 1, 2, 2)),
    });
    assert!(matches!(result, Err(Error::LayerLocked(_))));
    assert_eq!(editor.document().canvas(), Size2::new(4, 4));
    assert_eq!(editor.document().hash(), before);
}

#[test]
fn transforming_transparent_selection_does_not_add_history() {
    let mut editor = Editor::new(make_doc(4, 4));
    let depth = editor.history_status().undo;
    editor
        .dispatch(Edit::CelTransformSelection {
            layer: "L1".into(),
            frame: "F0".into(),
            selection: SelectionMask::rect(IRect::new(0, 0, 2, 1)),
            target: IRect::new(0, 0, 2, 1),
            flip_x: true,
            flip_y: false,
            quarter: 0,
        })
        .unwrap();
    assert_eq!(editor.history_status().undo, depth);
}

#[test]
fn transform_selection_handles_a_cel_offset() {
    let mut editor = Editor::new(make_doc(8, 8));
    editor
        .dispatch(Edit::CelSetOffset {
            layer: "L1".into(),
            frame: "F0".into(),
            offset: IVec2::new(3, 3),
        })
        .unwrap();
    let red = Color::rgb(255, 0, 0);
    let blue = Color::rgb(0, 0, 255);
    editor
        .dispatch(Edit::CelPaintPixels {
            layer: "L1".into(),
            frame: "F0".into(),
            points: vec![(3, 3)],
            color: red,
        })
        .unwrap();
    editor
        .dispatch(Edit::CelPaintPixels {
            layer: "L1".into(),
            frame: "F0".into(),
            points: vec![(4, 3)],
            color: blue,
        })
        .unwrap();
    editor
        .dispatch(Edit::CelTransformSelection {
            layer: "L1".into(),
            frame: "F0".into(),
            selection: SelectionMask::rect(IRect::new(3, 3, 2, 1)),
            target: IRect::new(3, 3, 2, 1),
            flip_x: true,
            flip_y: false,
            quarter: 0,
        })
        .unwrap();
    assert_eq!(pixel_at(&editor, "F0", 0, 0), blue);
    assert_eq!(pixel_at(&editor, "F0", 1, 0), red);
}

#[test]
fn crop_rejects_offsets_that_would_exceed_the_save_limit() {
    let mut editor = Editor::new(make_doc(4, 4));
    editor
        .dispatch(Edit::CelSetOffset {
            layer: "L1".into(),
            frame: "F0".into(),
            offset: IVec2::new(-pixel_core::document::MAX_CEL_OFFSET, 0),
        })
        .unwrap();
    let before = editor.document().hash();
    let result = editor.dispatch(Edit::CanvasCropToSelection {
        selection: SelectionMask::rect(IRect::new(3, 3, 1, 1)),
    });
    assert!(matches!(result, Err(Error::InvalidArgument(_))));
    assert_eq!(editor.document().canvas(), Size2::new(4, 4));
    assert_eq!(editor.document().hash(), before);
}

#[test]
fn canvas_resize_places_content_and_undoes() {
    let mut editor = Editor::new(make_doc(4, 4));
    let red = Color::rgb(255, 0, 0);
    editor
        .dispatch(Edit::CelPaintPixels {
            layer: "L1".into(),
            frame: "F0".into(),
            points: vec![(1, 1)],
            color: red,
        })
        .unwrap();
    editor
        .dispatch(Edit::CanvasResize {
            width: 8,
            height: 8,
            offset: IVec2::new(2, 2),
        })
        .unwrap();
    assert_eq!(editor.document().canvas(), Size2::new(8, 8));
    assert_eq!(pixel_at(&editor, "F0", 1, 1), red);
    assert_eq!(
        editor.document().cel("L1", "F0").unwrap().offset(),
        IVec2::new(2, 2)
    );

    editor.undo().unwrap();
    assert_eq!(editor.document().canvas(), Size2::new(4, 4));
    assert_eq!(pixel_at(&editor, "F0", 1, 1), red);
}

#[test]
fn canvas_trim_uses_transparent_content_bounds_and_undoes() {
    let mut editor = Editor::new(make_doc(8, 8));
    let red = Color::rgb(255, 0, 0);
    let blue = Color::rgb(0, 0, 255);
    editor
        .dispatch(Edit::CelPaintPixels {
            layer: "L1".into(),
            frame: "F0".into(),
            points: vec![(2, 2)],
            color: red,
        })
        .unwrap();
    editor
        .dispatch(Edit::CelPaintPixels {
            layer: "L1".into(),
            frame: "F0".into(),
            points: vec![(5, 5)],
            color: blue,
        })
        .unwrap();
    editor.dispatch(Edit::CanvasTrim {}).unwrap();
    assert_eq!(editor.document().canvas(), Size2::new(4, 4));
    assert_eq!(pixel_at(&editor, "F0", 0, 0), red);
    assert_eq!(pixel_at(&editor, "F0", 3, 3), blue);

    editor.undo().unwrap();
    assert_eq!(editor.document().canvas(), Size2::new(8, 8));
    assert_eq!(pixel_at(&editor, "F0", 2, 2), red);
    assert_eq!(pixel_at(&editor, "F0", 5, 5), blue);
}

#[test]
fn canvas_scale_uses_nearest_neighbour_and_undoes() {
    let mut editor = Editor::new(make_doc(4, 4));
    let red = Color::rgb(255, 0, 0);
    editor
        .dispatch(Edit::CelPaintPixels {
            layer: "L1".into(),
            frame: "F0".into(),
            points: vec![(1, 1)],
            color: red,
        })
        .unwrap();
    editor
        .dispatch(Edit::CanvasScale {
            numerator: 2,
            denominator: 1,
        })
        .unwrap();
    assert_eq!(editor.document().canvas(), Size2::new(8, 8));
    assert_eq!(pixel_at(&editor, "F0", 2, 2), red);
    assert_eq!(pixel_at(&editor, "F0", 3, 3), red);
    editor.undo().unwrap();
    assert_eq!(editor.document().canvas(), Size2::new(4, 4));
    assert_eq!(pixel_at(&editor, "F0", 1, 1), red);
}

#[test]
fn canvas_flip_and_rotate_transform_all_cels() {
    let mut editor = Editor::new(make_doc(4, 4));
    let red = Color::rgb(255, 0, 0);
    editor
        .dispatch(Edit::CelPaintPixels {
            layer: "L1".into(),
            frame: "F0".into(),
            points: vec![(0, 1)],
            color: red,
        })
        .unwrap();
    editor
        .dispatch(Edit::CanvasFlip { horizontal: true })
        .unwrap();
    assert_eq!(pixel_at(&editor, "F0", 3, 1), red);
    editor.undo().unwrap();
    assert_eq!(pixel_at(&editor, "F0", 0, 1), red);

    editor.dispatch(Edit::CanvasRotate { quarter: 1 }).unwrap();
    assert_eq!(editor.document().canvas(), Size2::new(4, 4));
    assert_eq!(pixel_at(&editor, "F0", 2, 0), red);
    editor.undo().unwrap();
    assert_eq!(pixel_at(&editor, "F0", 0, 1), red);
}

#[test]
fn canvas_ops_reject_locked_layers() {
    let mut editor = Editor::new(make_doc(4, 4));
    editor
        .dispatch(Edit::CelPaintPixels {
            layer: "L1".into(),
            frame: "F0".into(),
            points: vec![(1, 1)],
            color: Color::rgb(255, 0, 0),
        })
        .unwrap();
    editor
        .dispatch(Edit::LayerUpdate {
            id: "L1".into(),
            name: None,
            visible: None,
            locked: Some(true),
            opacity: None,
        })
        .unwrap();
    assert!(matches!(
        editor.dispatch(Edit::CanvasTrim {}),
        Err(Error::LayerLocked(_))
    ));
    assert!(matches!(
        editor.dispatch(Edit::CanvasFlip { horizontal: true }),
        Err(Error::LayerLocked(_))
    ));
    assert!(matches!(
        editor.dispatch(Edit::CanvasScale {
            numerator: 2,
            denominator: 1,
        }),
        Err(Error::LayerLocked(_))
    ));
    assert!(matches!(
        editor.dispatch(Edit::CanvasResize {
            width: 2,
            height: 2,
            offset: IVec2::ZERO,
        }),
        Err(Error::LayerLocked(_))
    ));
    assert!(matches!(
        editor.dispatch(Edit::CanvasResize {
            width: 8,
            height: 8,
            offset: IVec2::new(2, 2),
        }),
        Err(Error::LayerLocked(_))
    ));
}

#[test]
fn canvas_resize_shrink_crops_content_and_undoes() {
    let mut editor = Editor::new(make_doc(4, 4));
    let red = Color::rgb(255, 0, 0);
    editor
        .dispatch(Edit::CelPaintPixels {
            layer: "L1".into(),
            frame: "F0".into(),
            points: vec![(1, 1), (3, 3)],
            color: red,
        })
        .unwrap();
    editor
        .dispatch(Edit::CanvasResize {
            width: 2,
            height: 2,
            offset: IVec2::ZERO,
        })
        .unwrap();
    assert_eq!(editor.document().canvas(), Size2::new(2, 2));
    assert_eq!(editor.document().cel_image("L1", "F0").unwrap().width(), 2);
    assert_eq!(pixel_at(&editor, "F0", 1, 1), red);
    editor.undo().unwrap();
    assert_eq!(editor.document().canvas(), Size2::new(4, 4));
    assert_eq!(pixel_at(&editor, "F0", 3, 3), red);
}

#[test]
fn canvas_rotate_swaps_non_square_dimensions() {
    let mut editor = Editor::new(make_doc(4, 6));
    let red = Color::rgb(255, 0, 0);
    editor
        .dispatch(Edit::CelPaintPixels {
            layer: "L1".into(),
            frame: "F0".into(),
            points: vec![(0, 1)],
            color: red,
        })
        .unwrap();
    editor.dispatch(Edit::CanvasRotate { quarter: 1 }).unwrap();
    assert_eq!(editor.document().canvas(), Size2::new(6, 4));
    assert_eq!(pixel_at(&editor, "F0", 4, 0), red);
    editor.undo().unwrap();
    assert_eq!(editor.document().canvas(), Size2::new(4, 6));
    assert_eq!(pixel_at(&editor, "F0", 0, 1), red);
}

#[test]
fn canvas_half_scale_keeps_the_last_row_and_column() {
    let mut editor = Editor::new(make_doc(3, 3));
    let red = Color::rgb(255, 0, 0);
    editor
        .dispatch(Edit::CelPaintPixels {
            layer: "L1".into(),
            frame: "F0".into(),
            points: vec![(2, 2)],
            color: red,
        })
        .unwrap();
    editor
        .dispatch(Edit::CanvasScale {
            numerator: 1,
            denominator: 2,
        })
        .unwrap();
    assert_eq!(editor.document().canvas(), Size2::new(2, 2));
    assert_eq!(pixel_at(&editor, "F0", 1, 1), red);
}

#[test]
fn canvas_undo_does_not_roll_back_the_background() {
    let mut editor = Editor::new(make_doc(4, 4));
    editor
        .dispatch(Edit::CanvasResize {
            width: 8,
            height: 8,
            offset: IVec2::new(2, 2),
        })
        .unwrap();
    let red = Color::rgb(255, 0, 0);
    editor.set_background_color(red).unwrap();
    editor.undo().unwrap();
    assert_eq!(editor.document().canvas(), Size2::new(4, 4));
    assert_eq!(editor.document().background_color(), red);
}

// ---- layer.merge_down / layer.flatten (single wire commands) ----------

#[test]
fn layer_merge_down_dispatch_bakes_pixels_and_undoes_in_one_step() {
    let mut editor = Editor::new(make_two_layer_doc());
    let red = Color::rgb(255, 0, 0);
    let green = Color::rgb(0, 255, 0);
    editor
        .dispatch(Edit::CelPaintPixels {
            layer: "L1".into(),
            frame: "F0".into(),
            points: vec![(1, 1)],
            color: red,
        })
        .unwrap();
    editor
        .dispatch(Edit::CelPaintPixels {
            layer: "L2".into(),
            frame: "F0".into(),
            points: vec![(2, 2)],
            color: green,
        })
        .unwrap();
    let before_merge = editor.document().hash();

    editor
        .dispatch(Edit::LayerMergeDown { id: "L2".into() })
        .unwrap();
    assert_eq!(
        editor.document().layer_order(),
        vec!["L1".to_string()],
        "upper layer should be removed"
    );
    let image = editor.document().cel_image("L1", "F0").expect("merged cel");
    assert_eq!(image.get_pixel(1, 1).unwrap(), red);
    assert_eq!(image.get_pixel(2, 2).unwrap(), green);
    let merged_hash = editor.document().hash();

    editor.undo().unwrap();
    assert_eq!(editor.document().hash(), before_merge);
    assert_eq!(
        editor.document().layer_order(),
        vec!["L1".to_string(), "L2".to_string()]
    );

    editor.redo().unwrap();
    assert_eq!(editor.document().hash(), merged_hash);
}

#[test]
fn layer_merge_down_failure_leaves_document_untouched() {
    let mut editor = Editor::new(make_two_layer_doc());
    editor
        .dispatch(Edit::LayerUpdate {
            id: "L2".into(),
            name: None,
            visible: None,
            locked: Some(true),
            opacity: None,
        })
        .unwrap();
    let before_hash = editor.document().hash();
    let before_revision = editor.document().revision();

    let error = editor
        .dispatch(Edit::LayerMergeDown { id: "L2".into() })
        .unwrap_err();
    assert!(
        error
            .to_string()
            .contains("unlock both layers before merging"),
        "unexpected error: {error}"
    );
    assert_eq!(editor.document().hash(), before_hash);
    assert_eq!(editor.document().revision(), before_revision);
    assert_eq!(
        editor.document().layer_order(),
        vec!["L1".to_string(), "L2".to_string()]
    );
}

#[test]
fn layer_flatten_dispatch_composes_and_undoes_to_original_hash() {
    let mut editor = Editor::new(make_two_layer_doc());
    let red = Color::rgb(255, 0, 0);
    let green = Color::rgb(0, 255, 0);
    editor
        .dispatch(Edit::CelPaintPixels {
            layer: "L1".into(),
            frame: "F0".into(),
            points: vec![(1, 1)],
            color: red,
        })
        .unwrap();
    editor
        .dispatch(Edit::CelPaintPixels {
            layer: "L2".into(),
            frame: "F0".into(),
            points: vec![(2, 2)],
            color: green,
        })
        .unwrap();
    let before_flatten = editor.document().hash();

    editor.dispatch(Edit::LayerFlatten {}).unwrap();
    assert_eq!(editor.document().layers().len(), 1);
    let merged_id = editor.document().layers()[0].id().clone();
    let image = editor
        .document()
        .cel_image(&merged_id, "F0")
        .expect("flattened cel");
    assert_eq!(image.get_pixel(1, 1).unwrap(), red);
    assert_eq!(image.get_pixel(2, 2).unwrap(), green);
    let flattened_hash = editor.document().hash();

    editor.undo().unwrap();
    assert_eq!(editor.document().hash(), before_flatten);
    assert_eq!(
        editor.document().layer_order(),
        vec!["L1".to_string(), "L2".to_string()]
    );

    editor.redo().unwrap();
    assert_eq!(editor.document().hash(), flattened_hash);
}

#[test]
fn layer_flatten_failure_leaves_document_untouched() {
    let mut editor = Editor::new(make_doc(4, 4));
    let before_hash = editor.document().hash();
    let error = editor.dispatch(Edit::LayerFlatten {}).unwrap_err();
    assert!(
        error
            .to_string()
            .contains("flatten needs at least two layers"),
        "unexpected error: {error}"
    );
    assert_eq!(editor.document().hash(), before_hash);
    assert_eq!(editor.document().layers().len(), 1);
}
