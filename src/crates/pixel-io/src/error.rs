//! Structured error type for `.pxproj` project IO.
//!
//! Mirrors the two failure families the format spec assigns to the
//! project format: [`PxprojError::IO`] for unreadable containers / files and
//! undecodable PNG data, and [`PxprojError::InvalidArgument`] for anything that
//! is well-formed enough to read but violates a documented invariant.

use std::fmt;

/// Errors produced while reading or writing a `.pxproj` project.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum PxprojError {
    /// The container/file could not be read or written, or embedded PNG data
    /// could not be decoded.
    #[error("io error: {0}")]
    IO(String),
    /// A value in the project violates a documented invariant
    /// (schema version, color mode, references, sizes, caps, color format).
    #[error("invalid argument: {0}")]
    InvalidArgument(String),
}

impl PxprojError {
    /// Construct an [`PxprojError::InvalidArgument`] from a displayable value.
    pub fn invalid_argument(msg: impl fmt::Display) -> Self {
        PxprojError::InvalidArgument(msg.to_string())
    }

    /// Construct an [`PxprojError::IO`] from a displayable value.
    pub fn io(msg: impl fmt::Display) -> Self {
        PxprojError::IO(msg.to_string())
    }
}

/// Result alias used by `pixel-io`.
pub type Result<T> = std::result::Result<T, PxprojError>;
