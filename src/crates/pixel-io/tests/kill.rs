//! Process-kill atomicity for `.pxproj` saves .
//!
//! The parent starts a child test process that saves a large project in a
//! loop, kills it at a random moment, then asserts the target file still
//! parses and is either the old or the new document. A killed writer must
//! never leave a truncated project behind.
//!
//! Run explicitly (it is slow and ignored by default):
//! `cargo test -p pixel-io --test kill -- --ignored --nocapture`

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use pixel_core::{Cel, Color, Document, Frame, Image, Layer, Palette, Size2};
use pixel_io::{from_bytes, save, to_bytes};

const SIDE: usize = 256;
const LAYERS: usize = 16;
const KILLS: usize = 40;

fn temp_dir() -> PathBuf {
    let n = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("pxio_kill_{}_{}", std::process::id(), n));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

/// A large, poorly compressible document so each save spends real time in
/// PNG encoding, temp write and rename.
fn build_doc(seed: u32) -> Document {
    let mut doc = Document::new(Size2::new(SIDE as u32, SIDE as u32), "kill").unwrap();
    doc.add_frame(Frame::new("F0").unwrap()).unwrap();
    let mut palette = Palette::new(vec![Color::rgba(0, 0, 0, 255)]).unwrap();
    palette.set(0, Color::rgba(255, 255, 255, 255)).unwrap();
    doc.set_palette(palette).unwrap();

    for layer in 0..LAYERS {
        let id = format!("L{layer}");
        doc.add_layer(Layer::new(id.clone(), format!("Layer {layer}")).unwrap())
            .unwrap();
        let mut data = vec![0u8; SIDE * SIDE * 4];
        let (pixels, _) = data.as_chunks_mut::<4>();
        for (i, px) in pixels.iter_mut().enumerate() {
            let x = i as u32;
            px[0] = x
                .wrapping_mul(31)
                .wrapping_add(seed)
                .wrapping_add(layer as u32 * 7) as u8;
            px[1] = x.wrapping_mul(17).wrapping_add(seed * 3) as u8;
            px[2] = (x ^ seed) as u8;
            px[3] = 255;
        }
        let img = Image::new(SIDE as u32, SIDE as u32, data).unwrap();
        doc.add_cel(Cel::new(format!("C{layer}"), id, "F0", img).unwrap())
            .unwrap();
    }
    doc
}

/// Child side: save forever until the parent kills this process.
#[test]
#[ignore = "child worker for process_kill_during_save_keeps_a_complete_project"]
fn kill_worker_saves_in_a_loop() {
    let Ok(target) = std::env::var("PXIO_KILL_TARGET") else {
        return;
    };
    let source = std::env::var("PXIO_KILL_DOC").unwrap();
    let doc = from_bytes(&fs::read(source).unwrap()).unwrap();
    loop {
        save(&doc, Path::new(&target)).unwrap();
    }
}

#[test]
#[ignore = "process-kill acceptance: run with --ignored"]
fn process_kill_during_save_keeps_a_complete_project() {
    let dir = temp_dir();
    let target = dir.join("kill.pxproj");
    let doc_a = build_doc(1);
    let doc_b = build_doc(200);
    let hash_a = doc_a.hash();
    let hash_b = doc_b.hash();

    save(&doc_a, &target).unwrap();
    let b_path = dir.join("b.pxproj");
    fs::write(&b_path, to_bytes(&doc_b).unwrap()).unwrap();
    assert_ne!(hash_a, hash_b);

    let mut saw_old = 0usize;
    let mut saw_new = 0usize;
    let mut mid_write = 0usize;
    let exe = std::env::current_exe().unwrap();
    let mut rng = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos() as u64
        | 1;

    for i in 0..KILLS {
        // Every round starts from the old document: a kill before the child's
        // first save must leave A, not a B left over from an earlier round.
        save(&doc_a, &target).unwrap();
        rng = rng.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1);
        // 1..600 ms: covers before the first save and after later saves.
        let delay = 1 + (rng >> 33) % 600;

        let mut child = Command::new(&exe)
            .args([
                "--ignored",
                "--exact",
                "kill_worker_saves_in_a_loop",
                "--nocapture",
                "--test-threads=1",
            ])
            .env("PXIO_KILL_TARGET", &target)
            .env("PXIO_KILL_DOC", &b_path)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();

        std::thread::sleep(Duration::from_millis(delay));
        let _ = child.kill();
        let _ = child.wait();

        let data = fs::read(&target).unwrap_or_else(|e| panic!("iteration {i}: target gone: {e}"));
        let loaded = from_bytes(&data)
            .unwrap_or_else(|e| panic!("iteration {i}: target corrupt after kill: {e}"));
        let hash = loaded.hash();
        assert!(
            hash == hash_a || hash == hash_b,
            "iteration {i}: loaded neither the old nor the new document"
        );
        if hash == hash_a {
            saw_old += 1;
        } else {
            saw_new += 1;
        }
        // A killed writer leaves its temp file only if it died between
        // create_temp and rename, i.e. mid-write.
        let mut leftover = false;
        for entry in fs::read_dir(&dir).unwrap().flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') && name.ends_with(".tmp") {
                leftover = true;
                let _ = fs::remove_file(entry.path());
            }
        }
        if leftover {
            mid_write += 1;
        }
    }

    println!("kills={KILLS} old={saw_old} new={saw_new} mid_write={mid_write} (all parsed)");
    assert!(
        saw_new > 0,
        "no kill window ever landed after a completed save; widen the delays"
    );
    let _ = fs::remove_dir_all(&dir);
}

/// A killed writer leaves a partial `.<name>.<pid>.<n>.tmp` next to the
/// project. Reads must ignore it and a later save must still replace the
/// target cleanly (deterministic stand-in for a kill during write).
#[test]
fn leftover_temp_file_does_not_affect_reads_or_saves() {
    let dir = temp_dir();
    let target = dir.join("hero.pxproj");
    let doc_a = build_doc(3);
    let doc_b = build_doc(9);
    save(&doc_a, &target).unwrap();

    let temp = dir.join(".hero.pxproj.999.0.tmp");
    fs::write(&temp, b"partial junk from a killed writer").unwrap();

    let loaded = from_bytes(&fs::read(&target).unwrap()).unwrap();
    assert_eq!(loaded.hash(), doc_a.hash());

    save(&doc_b, &target).unwrap();
    let loaded = from_bytes(&fs::read(&target).unwrap()).unwrap();
    assert_eq!(loaded.hash(), doc_b.hash());
    assert!(temp.exists(), "save must not reuse or read the stale temp");

    let _ = fs::remove_dir_all(&dir);
}

/// Child side: `save` exits through the debug-only mid-write hook.
#[test]
#[ignore = "child worker for mid_write_abort_keeps_the_previous_project"]
fn mid_write_abort_worker() {
    let Ok(target) = std::env::var("PXIO_ABORT_TARGET") else {
        return;
    };
    let source = std::env::var("PXIO_ABORT_DOC").unwrap();
    let doc = from_bytes(&fs::read(source).unwrap()).unwrap();
    save(&doc, Path::new(&target)).unwrap();
    panic!("fault injection did not fire");
}

/// Deterministic mid-write window: the child writes a prefix of the temp file
/// and exits before rename. The target must still be the old project, exactly
/// one partial temp file is left, and the next save replaces the target.
#[test]
fn mid_write_abort_keeps_the_previous_project() {
    if !cfg!(debug_assertions) {
        // The hook is compiled out of release builds.
        return;
    }
    let dir = temp_dir();
    let target = dir.join("mid.pxproj");
    let doc_a = build_doc(4);
    let doc_b = build_doc(77);
    save(&doc_a, &target).unwrap();
    let hash_a = doc_a.hash();

    let b_path = dir.join("b.pxproj");
    fs::write(&b_path, to_bytes(&doc_b).unwrap()).unwrap();
    let full_len = to_bytes(&doc_b).unwrap().len();

    let exe = std::env::current_exe().unwrap();
    let status = Command::new(&exe)
        .args([
            "--ignored",
            "--exact",
            "mid_write_abort_worker",
            "--nocapture",
            "--test-threads=1",
        ])
        .env("PXIO_ABORT_TARGET", &target)
        .env("PXIO_ABORT_DOC", &b_path)
        .env("PIXEL_IO_TEST_ABORT_AFTER", "1024")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .unwrap();
    assert_eq!(
        status.code(),
        Some(99),
        "worker should exit through the mid-write hook"
    );

    // The target is untouched and still parses as the old document.
    let loaded = from_bytes(&fs::read(&target).unwrap()).unwrap();
    assert_eq!(loaded.hash(), hash_a);

    // Exactly one partial temp file remains; it is shorter than a full save.
    let temps: Vec<PathBuf> = fs::read_dir(&dir)
        .unwrap()
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.to_string_lossy().ends_with(".tmp"))
        .collect();
    assert_eq!(temps.len(), 1, "expected one leftover temp file");
    let partial_len = fs::metadata(&temps[0]).unwrap().len();
    assert!(
        partial_len < full_len as u64,
        "temp file should be a partial write, got {partial_len} of {full_len}"
    );

    // The next save still replaces the target and ignores the stale temp.
    save(&doc_b, &target).unwrap();
    let loaded = from_bytes(&fs::read(&target).unwrap()).unwrap();
    assert_eq!(loaded.hash(), doc_b.hash());

    let _ = fs::remove_dir_all(&dir);
}
