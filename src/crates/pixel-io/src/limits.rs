//! Resource limits applied when reading a `.pxproj` container.
//!
//! Every number is derived from the `pixel-core` document caps so that every
//! single-frame document the MVP produces (canvas ≤1024×1024, ≤64 layers)
//! stays readable, while a hostile container is rejected before it can
//! allocate or decompress without bound (see `docs/FORMAT.md` and `docs/LIMITS.md`):
//!
//! - canvas ≤ 1024×1024, layers ≤ 64, frames ≤ 64, cel ≤ 1024×1024
//!   (`pixel_core::{MAX_CANVAS, MAX_LAYERS, MAX_FRAMES, MAX_CEL_PIXELS}`).
//! - A cel PNG is at most `1024 * 1024 * 4` bytes of pixel data plus PNG
//!   filter/deflate overhead, i.e. just over 4 MiB; an 8 MiB per-entry cap
//!   leaves ~2× headroom.
//!
//! The same caps apply before saving: `to_bytes` builds the ZIP in memory and
//! rejects documents whose entries, declared sizes or decoded pixel totals would
//! exceed the documented read budget, so a saved file stays readable by this build.
//!
//! ZIP64 containers are refused outright. This writer never emits them, and
//! the limits above admit no archive that needs them; refusing avoids trusting
//! the 64-bit entry count that `zip` preallocates from before any check runs.

/// Maximum number of ZIP entries accepted in one container.
///
/// A valid document holds at most `MAX_LAYERS * MAX_FRAMES` cels (4096) plus
/// `manifest.json` and `palette.json`; 8192 leaves room for future auxiliary
/// entries (thumbnails, metadata) without allowing entry-count floods.
pub const MAX_ZIP_ENTRIES: usize = 8192;

/// Maximum compressed size of a single ZIP entry (8 MiB).
///
/// The largest legitimate entry is a cel PNG, which is at most ~4.2 MiB even
/// for a fully incompressible 1024×1024 image.
pub const MAX_ENTRY_COMPRESSED_BYTES: u64 = 8 * 1024 * 1024;

/// Maximum uncompressed size of a single ZIP entry (8 MiB).
///
/// Same derivation as [`MAX_ENTRY_COMPRESSED_BYTES`]; PNG data is effectively
/// incompressible at worst case, so both caps are the same.
pub const MAX_ENTRY_BYTES: u64 = 8 * 1024 * 1024;

/// Maximum width or height of a PNG accepted by `decode_rgba8` (1024).
///
/// Aligned with `pixel_core::MAX_CEL_DIM`: a cel image may not exceed it.
pub const MAX_PNG_DIM: u32 = pixel_core::MAX_CEL_DIM;

/// Maximum pixel count of a PNG accepted by `decode_rgba8` (1,048,576).
///
/// Aligned with `pixel_core::MAX_CEL_PIXELS`; checked before the RGBA output
/// buffer is allocated.
pub const MAX_PNG_PIXELS: u64 = pixel_core::MAX_CEL_PIXELS as u64;

/// Maximum compressed size of a PNG handed to `decode_rgba8` (8 MiB).
///
/// The same bound as a ZIP entry; a 1024×1024 RGBA PNG is ≈4.2 MiB at worst.
/// In the `.pxproj` path the entry limit already enforces this.
pub const MAX_PNG_INPUT_BYTES: u64 = MAX_ENTRY_BYTES;

/// Maximum total compressed and uncompressed bytes read from one container
/// (288 MiB).
///
/// Covers 64 layers × 1 frame of 1024×1024 cels (256 MiB decoded) plus
/// manifest/palette and deflate overhead. Multi-frame documents at full cel
/// size still hit the budget: 64 frames × 1024² would be ≈16 GiB.
/// This boundary is recorded in `docs/LIMITS.md`.
pub const MAX_TOTAL_UNCOMPRESSED_BYTES: u64 = 288 * 1024 * 1024;

/// Maximum total decoded pixel bytes retained across all cels (288 MiB).
///
/// Entry bytes cannot bound this: a solid-colour 1024×1024 PNG compresses to a
/// few KiB but decodes to 4 MiB. 288 MiB admits 64 full-size cels (256 MiB),
/// which is the 64-layer single-frame target; multi-frame documents trade
/// canvas size or cel coverage against the same budget.
pub const MAX_TOTAL_DECODED_BYTES: u64 = 288 * 1024 * 1024;

/// Maximum uncompressed size of `manifest.json` (1 MiB).
///
/// A 2048-cel manifest is ≈270 KiB; 1 MiB leaves room for future fields.
/// Document and layer names are unbounded in `pixel-core`, so a manifest with
/// very long names can exceed this and be refused on open.
pub const MAX_MANIFEST_BYTES: u64 = 1024 * 1024;

/// Maximum uncompressed size of `palette.json` (64 KiB).
///
/// The palette is capped at 32 `#RRGGBBAA` strings (≈450 bytes); 64 KiB is
/// far above anything a valid document needs.
pub const MAX_PALETTE_BYTES: u64 = 64 * 1024;

/// Maximum compressed size of the whole `.pxproj` container (288 MiB).
///
/// Bounds the initial read in `open` (and the in-memory buffer passed to
/// `from_bytes`). Deflate output cannot meaningfully exceed the decompressed
/// budget, so this rejects only archives whose unreferenced entries alone are
/// enormous.
pub const MAX_ARCHIVE_BYTES: u64 = 288 * 1024 * 1024;

/// Maximum byte length of a ZIP entry name (256).
///
/// The longest name this implementation writes is `cels/<64-char id>_<digits>.png`
/// (≈80 bytes).
pub const MAX_ENTRY_NAME_BYTES: usize = 256;

// `.aseprite` read-only import limits (ADR-068). The file-size cap reuses
// `MAX_ARCHIVE_BYTES`; canvas/cel limits reuse the `.pxproj` limits.

/// Maximum frames accepted in one `.aseprite` file (64).
pub const MAX_ASEPRITE_FRAMES: usize = pixel_core::document::MAX_FRAMES;

/// Maximum layers (including groups) declared in one frame (64).
pub const MAX_ASEPRITE_LAYERS: usize = pixel_core::document::MAX_LAYERS;

/// Maximum layer-group nesting depth (8).
pub const MAX_ASEPRITE_GROUP_DEPTH: usize = pixel_core::document::MAX_GROUP_DEPTH;

/// Maximum chunks accepted in a single frame (1024).
pub const MAX_ASEPRITE_CHUNKS_PER_FRAME: usize = 1024;

/// Maximum chunks accepted across all frames (16384).
pub const MAX_ASEPRITE_TOTAL_CHUNKS: usize = 16384;

/// Maximum cel chunks accepted across all frames (64 frames × 64 layers).
pub const MAX_ASEPRITE_CELS: usize = MAX_ASEPRITE_FRAMES * MAX_ASEPRITE_LAYERS;

/// Maximum palette entries parsed from one palette chunk (4096).
///
/// Aseprite indexes palettes with one byte (≤256 colors); 4096 leaves room
/// for newer files while bounding allocation from a hostile count field.
pub const MAX_ASEPRITE_PALETTE_ENTRIES: usize = 4096;
