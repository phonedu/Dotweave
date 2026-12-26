//! Geometry primitives used by the document model.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

/// 2D canvas size in pixels.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct Size2 {
    /// Width in pixels.
    pub width: u32,
    /// Height in pixels.
    pub height: u32,
}

impl Size2 {
    /// Construct a size.
    pub const fn new(width: u32, height: u32) -> Self {
        Size2 { width, height }
    }
}

/// 2D integer vector, used for cel offsets and canvas coordinates.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize, JsonSchema)]
pub struct IVec2 {
    /// Horizontal component.
    pub x: i32,
    /// Vertical component.
    pub y: i32,
}

impl IVec2 {
    /// The zero vector.
    pub const ZERO: IVec2 = IVec2 { x: 0, y: 0 };

    /// Construct a vector.
    pub const fn new(x: i32, y: i32) -> Self {
        IVec2 { x, y }
    }
}

/// Axis-aligned integer rectangle. `(x, y)` is the top-left corner.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
pub struct IRect {
    /// Left edge.
    pub x: i32,
    /// Top edge.
    pub y: i32,
    /// Width in pixels.
    pub width: u32,
    /// Height in pixels.
    pub height: u32,
}

impl IRect {
    /// Construct a rectangle.
    pub const fn new(x: i32, y: i32, width: u32, height: u32) -> Self {
        IRect {
            x,
            y,
            width,
            height,
        }
    }
}
