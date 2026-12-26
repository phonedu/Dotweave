//! Color and color-mode types.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

/// An 8-bit RGBA color. `a == 0` means fully transparent; export preserves
/// alpha.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize, JsonSchema)]
pub struct Color {
    /// Red channel, `0..=255`.
    #[schemars(range(min = 0, max = 255))]
    pub r: u8,
    /// Green channel, `0..=255`.
    #[schemars(range(min = 0, max = 255))]
    pub g: u8,
    /// Blue channel, `0..=255`.
    #[schemars(range(min = 0, max = 255))]
    pub b: u8,
    /// Alpha channel, `0..=255`; `0` = transparent.
    #[schemars(range(min = 0, max = 255))]
    pub a: u8,
}

impl Color {
    /// Fully transparent black.
    pub const TRANSPARENT: Color = Color {
        r: 0,
        g: 0,
        b: 0,
        a: 0,
    };

    /// Construct an RGBA color.
    pub const fn rgba(r: u8, g: u8, b: u8, a: u8) -> Self {
        Color { r, g, b, a }
    }

    /// Construct a fully opaque color.
    pub const fn rgb(r: u8, g: u8, b: u8) -> Self {
        Color { r, g, b, a: 255 }
    }
}

/// Supported color modes. Currently only implements [`ColorMode::Rgba8`]; `Gray8` and
/// `Indexed8` is not implemented yet.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ColorMode {
    /// 8 bits per RGBA channel.
    Rgba8,
}
