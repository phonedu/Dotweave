//! Core document model, command bus, and history for the Pixel Editor.
//!
//! Keeps this crate free of UI/IO/MCP dependencies. See
//! `docs/ARCHITECTURE.md`
//!
//! # No-panic rule
//!
//! User input, file parsing, and boundary conditions return [`Result`] with a
//! structured [`Error`] code. This crate denies `unwrap`/`expect`/`panic`
//! outside of test code.

#![deny(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

pub mod blend;
pub mod brush;
pub mod color;
pub mod command;
pub mod composite;
pub mod document;
pub mod edit;
pub mod editor;
pub mod error;
pub mod fill;
pub mod geom;
pub mod hash;
pub mod history;
pub mod image;
pub mod palette;
pub mod schema;
pub mod selection;
pub mod wire;

pub use blend::BlendMode;
pub use brush::{BrushShape, BrushSpec};
pub use color::{Color, ColorMode};
pub use command::{
    apply_inverse, flood_fill_points, flood_fill_points_from_canvas, EditRecord, Inverse,
};
pub use document::{Cel, Document, Frame, Layer, Tag, TagDirection, MAX_LAYERS};
pub use edit::{CommandEffect, Edit, MAX_COMMAND_VERSION};
pub use editor::Editor;
pub use error::Error;
pub use fill::FillSpec;
pub use geom::{IRect, IVec2, Size2};
pub use history::{History, HistoryStatus, Transaction};
pub use image::Image;
pub use image::{grown_to_cover, MAX_CEL_DIM, MAX_CEL_PIXELS};
pub use palette::Palette;
pub use selection::SelectionMask;

/// Stable, human-readable layer identifier (e.g. `"L1"`).
pub type LayerId = String;
/// Stable, human-readable frame identifier (e.g. `"F0"`).
pub type FrameId = String;
/// Stable, human-readable cel identifier (e.g. `"C0"`).
pub type CelId = String;

/// Result alias used throughout the crate.
pub type Result<T> = std::result::Result<T, Error>;
