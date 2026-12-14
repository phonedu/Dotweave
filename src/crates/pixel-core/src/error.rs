//! Structured error codes for the core model.
//!
//! The variants mirror the JSON `code` field used by the MCP layer and align
//! with `docs/ARCHITECTURE.md`

/// Error codes shared by model validation, commands, and (later) IO/MCP.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum Error {
    /// An argument was malformed or violates a documented invariant.
    #[error("invalid argument: {0}")]
    InvalidArgument(String),
    /// A referenced entity (layer/frame/cel/…) does not exist.
    #[error("not found: {0}")]
    NotFound(String),
    /// The operation targets a locked layer.
    #[error("layer locked: {0}")]
    LayerLocked(String),
    /// A coordinate/rect/region lies outside the canvas.
    #[error("out of bounds: {0}")]
    OutOfBounds(String),
    /// The requested change conflicts with current document state.
    #[error("conflict: {0}")]
    Conflict(String),
    /// An IO/format-level failure (used by later `pixel-io`).
    #[error("io error: {0}")]
    IO(String),
    /// An unexpected internal failure that should never happen.
    #[error("internal error: {0}")]
    Internal(String),
}
