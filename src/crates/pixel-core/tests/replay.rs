//! Deterministic command-sequence replay .
//!
//! The same script must produce the same canonical hash, undo everything back
//! to the start, and redo back to the end. This is the core of the "replay
//! twice → identical pixels" gate in `docs/ARCHITECTURE.md`.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use pixel_core::{Cel, Color, Document, Edit, Editor, Frame, IRect, Image, Layer, Palette, Size2};

fn fresh() -> Document {
    let mut doc = Document::new(Size2::new(16, 16), "replay").unwrap();
    doc.add_frame(Frame::new("F0").unwrap()).unwrap();
    doc.add_layer(Layer::new("L1", "Layer 1").unwrap()).unwrap();
    doc.add_cel(Cel::new("C0", "L1", "F0", Image::transparent(16, 16).unwrap()).unwrap())
        .unwrap();
    doc.set_palette(Palette::default()).unwrap();
    doc
}

/// One script touching every MVP command family: layers, pixels, fill,
/// geometry, selection move, palette and frames.
fn script() -> Vec<Edit> {
    vec![
        Edit::LayerAdd {
            id: None,
            name: Some("Ink".to_string()),
            index: None,
        },
        Edit::LayerUpdate {
            id: "L1".to_string(),
            name: Some("Base".to_string()),
            visible: Some(true),
            locked: Some(false),
            opacity: Some(200),
        },
        Edit::CelPaintPixels {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            points: vec![(1, 1), (2, 1)],
            color: Color::rgb(255, 0, 0),
        },
        Edit::CelFillRect {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            rect: IRect::new(0, 0, 4, 4),
            color: Color::rgb(0, 0, 255),
        },
        Edit::CelFloodFill {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            x: 15,
            y: 15,
            color: Color::rgb(0, 255, 0),
            contiguous: true,
            tolerance: 0,
        },
        Edit::CelClearRect {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            rect: IRect::new(2, 2, 2, 2),
            selection: None,
        },
        Edit::CelSetOffset {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            offset: pixel_core::IVec2::new(2, -1),
        },
        Edit::CelMoveSelection {
            layer: "L1".to_string(),
            frame: "F0".to_string(),
            rect: IRect::new(1, 1, 3, 3),
            dx: 1,
            dy: 0,
            selection: None,
        },
        Edit::PaletteSet {
            index: 0,
            color: Color::rgba(9, 8, 7, 6),
        },
        Edit::FrameAdd {
            id: None,
            after: None,
            duplicate: false,
        },
        Edit::CelFillRect {
            layer: "L1".to_string(),
            frame: "F1".to_string(),
            rect: IRect::new(0, 0, 16, 16),
            color: Color::rgb(10, 10, 10),
        },
    ]
}

fn run(edits: &[Edit]) -> String {
    let mut editor = Editor::new(fresh());
    for edit in edits {
        editor.dispatch(edit.clone()).unwrap();
    }
    editor.document().hash()
}

#[test]
fn replaying_the_same_script_twice_hashes_identically() {
    let edits = script();
    assert_eq!(run(&edits), run(&edits));
}

#[test]
fn undo_all_returns_to_the_start_and_redo_all_to_the_end() {
    let edits = script();
    let start = fresh().hash();
    let mut editor = Editor::new(fresh());
    for edit in &edits {
        editor.dispatch(edit.clone()).unwrap();
    }
    let end = editor.document().hash();
    assert_ne!(start, end, "the script must change the document");

    for _ in 0..edits.len() {
        assert!(editor.undo().unwrap() > 0);
    }
    assert_eq!(editor.document().hash(), start);
    assert_eq!(editor.history_status().undo, 0);

    for _ in 0..edits.len() {
        assert!(editor.redo().unwrap() > 0);
    }
    assert_eq!(editor.document().hash(), end);
    assert_eq!(editor.history_status().redo, 0);
}

#[test]
fn partial_undo_then_redo_reaches_the_same_end() {
    let edits = script();
    let end = run(&edits);

    let mut editor = Editor::new(fresh());
    for edit in &edits {
        editor.dispatch(edit.clone()).unwrap();
    }
    for _ in 0..4 {
        editor.undo().unwrap();
    }
    for _ in 0..4 {
        editor.redo().unwrap();
    }
    assert_eq!(editor.document().hash(), end);
}
