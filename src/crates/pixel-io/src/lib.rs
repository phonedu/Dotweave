//! `.pxproj` project container, `.aseprite` read-only parser, and PNG helpers.
//!
//! manifest.json + palette.json + cels/*.png inside a ZIP.
//!
//! See `docs/ARCHITECTURE.md` for the container contract.
//! No path in this crate panics on malformed input; all failures surface as
//! [`PxprojError::IO`] or [`PxprojError::InvalidArgument`], or as a typed
//! [`AsepriteError`] for the read-only `.aseprite` parser.

#![deny(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

pub mod aseprite;
pub mod aseprite_import;
pub mod error;
pub mod gpl;
pub mod limits;
pub mod manifest;
pub mod png;
pub mod project;
pub mod watermark;

pub use aseprite::{
    parse as parse_aseprite, AsepriteCel, AsepriteCelData, AsepriteChunk, AsepriteColorProfile,
    AsepriteDepth, AsepriteError, AsepriteFile, AsepriteFrame, AsepriteHeader, AsepriteLayer,
    AsepriteOldPalette, AsepritePalette, AsepritePaletteEntry, AsepriteTag, AsepriteUserData,
};
pub use aseprite_import::{
    aseprite_to_document, import_aseprite, AsepriteImport, ImportLossItem, ImportLossReport,
    ImportLossSeverity,
};
pub use error::{PxprojError, Result};
pub use gpl::{parse_gpl, parse_gpl_with_meta, GplPalette};
pub use manifest::{
    color_to_hex, parse_hex_color, Canvas, CelEntry, FrameEntry, LayerEntry, Manifest, PaletteFile,
};
pub use png::{
    add_gif_comment, decode_png_any_to_rgba8, decode_rgba8, encode_rgba8, insert_png_text,
};
pub use project::{from_bytes, open, save, to_bytes, write_atomic};
pub use watermark::{embed_trace, extract_trace, validate_trace_id, verify_png_trace};
