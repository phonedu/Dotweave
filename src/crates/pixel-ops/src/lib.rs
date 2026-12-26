//! Compatibility exports for the compositor primitives.
//!
//! The implementation lives in `pixel-core::composite` so commands such as
//! `layer.merge_down` and `layer.flatten` can compose layers without a crate
//! cycle. Existing renderer/export callers keep using `pixel_ops::*`.

pub use pixel_core::composite::*;
