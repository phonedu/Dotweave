//! Performance: full-frame composite and PNG export.
//!
//! The fixture is the worst case (64×64 canvas, 16 layers, 16 frames =
//! 256 cels of 16 KiB each). Thresholds are only asserted in release builds
//! (`cargo test --release`); debug builds skip so `cargo test --workspace`
//! stays fast and non-flaky. See
//! `docs/ARCHITECTURE.md` for the methodology.

use pixel_core::{
    color::Color, document::Document, geom::IRect, geom::Size2, image::Image, Cel, Frame, Layer,
};
use pixel_render::{encode_png, render_frame, render_rect};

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
fn composite_latency() {
    if cfg!(debug_assertions) {
        eprintln!("debug build: skipping §11 composite threshold assert");
        return;
    }

    let doc = full_fixture();
    let samples = 64;

    let best = best_of(
        || {
            let rgba = render_frame(&doc, 0, false, 1).unwrap();
            assert_eq!(rgba.len(), 64 * 64 * 4);
        },
        samples,
    );

    eprintln!("composite_latency best of {samples}: {best:?}");
    assert!(
        best < std::time::Duration::from_millis(2),
        "composite {best:?} >= 2 ms (§11)"
    );
}

#[test]
fn png_export_latency() {
    if cfg!(debug_assertions) {
        eprintln!("debug build: skipping §11 PNG-export threshold assert");
        return;
    }

    let doc = full_fixture();
    let samples = 64;

    let best = best_of(
        || {
            let rgba = render_frame(&doc, 0, false, 1).unwrap();
            let out = encode_png(64, 64, &rgba).unwrap();
            assert!(!out.bytes.is_empty());
        },
        samples,
    );

    eprintln!("png_export_latency best of {samples}: {best:?}");
    assert!(
        best < std::time::Duration::from_millis(100),
        "PNG export {best:?} >= 100 ms (§11)"
    );
}

#[test]
fn composite_latency_256_32() {
    if cfg!(debug_assertions) {
        eprintln!("debug build: skipping 256x32 composite threshold assert");
        return;
    }

    let doc = mvp_fixture();
    let samples = 32;
    let best = best_of(
        || {
            let rgba = render_frame(&doc, 0, false, 1).unwrap();
            assert_eq!(rgba.len(), 256 * 256 * 4);
        },
        samples,
    );

    eprintln!("composite_256x32 best of {samples}: {best:?}");
    assert!(
        best < std::time::Duration::from_millis(16),
        "256x32 composite {best:?} >= 16 ms"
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
fn dirty_composite_1024_64() {
    if cfg!(debug_assertions) {
        eprintln!("debug build: skipping 1024x64 dirty-composite threshold assert");
        return;
    }

    let doc = large_fixture();
    let samples = 64;
    let best = best_of(
        || {
            let rgba = render_rect(&doc, 0, IRect::new(500, 500, 16, 16), false).unwrap();
            assert_eq!(rgba.len(), 16 * 16 * 4);
        },
        samples,
    );

    eprintln!("dirty_composite_1024_64 best of {samples}: {best:?}");
    assert!(
        best < std::time::Duration::from_millis(16),
        "1024x64 dirty composite {best:?} >= 16 ms"
    );
}

/// Full-frame composite at the new limit is recorded, not asserted: 64 full
/// layers are a frame-switch/playback cost, while edits use the dirty path.
#[test]
fn full_composite_1024_64_recorded() {
    if cfg!(debug_assertions) {
        eprintln!("debug build: skipping 1024x64 full-composite record");
        return;
    }

    let doc = large_fixture();
    let best = best_of(
        || {
            let rgba = render_frame(&doc, 0, false, 1).unwrap();
            assert_eq!(rgba.len(), 1024 * 1024 * 4);
        },
        2,
    );

    eprintln!("full_composite_1024_64 best of 2: {best:?}");
}
