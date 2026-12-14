//! Performance: single-command latency.
//!
//! The fixture is the worst case (64×64 canvas, 16 layers, 16 frames =
//! 256 cels of 16 KiB each). The threshold is only asserted in release builds
//! (`cargo test --release`); debug builds skip so `cargo test --workspace`
//! stays fast and non-flaky. See
//! `docs/ARCHITECTURE.md` for the methodology.

use pixel_core::{
    color::Color,
    document::Document,
    edit::Edit,
    editor::Editor,
    geom::{IRect, Size2},
    image::Image,
    Cel, Frame, Layer,
};

/// 64×64, 16 layers, 16 frames, every cel filled with an opaque color.
fn full_fixture() -> Document {
    let mut doc = Document::new(Size2::new(64, 64), "perf").unwrap();
    for i in 1..=16 {
        doc.add_layer(Layer::new(format!("L{i}"), format!("Layer {i}")).unwrap())
            .unwrap();
    }
    for f in 0..16 {
        doc.add_frame(Frame::new(format!("F{f}")).unwrap()).unwrap();
    }
    for li in 1..=16 {
        for fi in 0..16 {
            // li*15 in 15..=240, fi*16 in 0..=240: both fit in u8.
            let color = Color::rgba((li * 15) as u8, (fi * 16) as u8, 200, 255);
            let image = Image::filled(64, 64, color).unwrap();
            doc.add_cel(
                Cel::new(
                    format!("C{li}_{fi}"),
                    format!("L{li}"),
                    format!("F{fi}"),
                    image,
                )
                .unwrap(),
            )
            .unwrap();
        }
    }
    doc
}

/// 256×256, 32 layers, one frame: the MVP performance target.
fn mvp_fixture() -> Document {
    let mut doc = Document::new(Size2::new(256, 256), "mvp").unwrap();
    doc.add_frame(Frame::new("F0").unwrap()).unwrap();
    for i in 1..=32 {
        doc.add_layer(Layer::new(format!("L{i}"), format!("Layer {i}")).unwrap())
            .unwrap();
        let image = Image::filled(256, 256, Color::rgba(i as u8, 0, 0, 255)).unwrap();
        doc.add_cel(Cel::new(format!("C{i}"), format!("L{i}"), "F0", image).unwrap())
            .unwrap();
    }
    doc
}

/// Warm up once, then return the minimum of `samples` timed runs.
fn best_of(mut f: impl FnMut(), samples: u32) -> std::time::Duration {
    f(); // warm-up
    let mut best = std::time::Duration::from_secs(60 * 60 * 24);
    for _ in 0..samples {
        let start = std::time::Instant::now();
        f();
        best = best.min(start.elapsed());
    }
    best
}

#[test]
fn single_command_latency() {
    if cfg!(debug_assertions) {
        eprintln!("debug build: skipping §11 single-command threshold assert");
        return;
    }

    let samples = 32;
    let mut editor = Editor::new(full_fixture());

    let best = best_of(
        || {
            editor
                .dispatch(Edit::CelFillRect {
                    layer: "L1".into(),
                    frame: "F0".into(),
                    rect: IRect::new(0, 0, 64, 64),
                    color: Color::rgba(0xde, 0xad, 0xbe, 0xef),
                })
                .unwrap();
        },
        samples,
    );

    eprintln!("single_command_latency best of {samples}: {best:?}");
    assert!(
        best < std::time::Duration::from_millis(16),
        "single command {best:?} >= 16 ms (§11)"
    );
}

#[test]
fn single_command_latency_256_32() {
    if cfg!(debug_assertions) {
        eprintln!("debug build: skipping 256x32 single-command threshold assert");
        return;
    }

    let samples = 16;
    let mut editor = Editor::new(mvp_fixture());
    let best = best_of(
        || {
            editor
                .dispatch(Edit::CelFillRect {
                    layer: "L1".into(),
                    frame: "F0".into(),
                    rect: IRect::new(0, 0, 256, 256),
                    color: Color::rgba(1, 2, 3, 255),
                })
                .unwrap();
        },
        samples,
    );

    eprintln!("single_command_256x32 best of {samples}: {best:?}");
    assert!(
        best < std::time::Duration::from_millis(16),
        "256x32 single command {best:?} >= 16 ms"
    );
}

/// 1024×1024, 64 layers, one frame: the performance target (≈256 MiB of cels).
fn large_fixture() -> Document {
    let mut doc = Document::new(Size2::new(1024, 1024), "large").unwrap();
    doc.add_frame(Frame::new("F0").unwrap()).unwrap();
    for i in 1..=64u32 {
        doc.add_layer(Layer::new(format!("L{i}"), format!("Layer {i}")).unwrap())
            .unwrap();
        let image = Image::filled(1024, 1024, Color::rgba(i as u8, 0, 0, 255)).unwrap();
        doc.add_cel(Cel::new(format!("C{i}"), format!("L{i}"), "F0", image).unwrap())
            .unwrap();
    }
    doc
}

#[test]
fn single_paint_latency_1024_64() {
    if cfg!(debug_assertions) {
        eprintln!("debug build: skipping 1024x64 paint threshold assert");
        return;
    }

    let mut editor = Editor::new(large_fixture());
    let samples = 32;
    let best = best_of(
        || {
            editor
                .dispatch(Edit::CelPaintPixels {
                    layer: "L1".into(),
                    frame: "F0".into(),
                    points: vec![(512, 512)],
                    color: Color::rgba(9, 8, 7, 255),
                })
                .unwrap();
        },
        samples,
    );

    eprintln!("single_paint_1024_64 best of {samples}: {best:?}");
    assert!(
        best < std::time::Duration::from_millis(16),
        "1024x64 paint {best:?} >= 16 ms"
    );
}
