//! Layer blend modes. These are separable RGB blends; alpha compositing is
//! handled by the renderer with the same formulas for canvas, PNG and export.

use serde::{Deserialize, Serialize};

/// Supported layer/group blend modes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BlendMode {
    #[default]
    Normal,
    Multiply,
    Screen,
    Overlay,
    Darken,
    Lighten,
}

impl BlendMode {
    /// Every mode accepted by the wire format and UI, in display order.
    pub const ALL: [BlendMode; 6] = [
        BlendMode::Normal,
        BlendMode::Multiply,
        BlendMode::Screen,
        BlendMode::Overlay,
        BlendMode::Darken,
        BlendMode::Lighten,
    ];

    /// Stable wire/`.pxproj` name.
    pub fn as_str(self) -> &'static str {
        match self {
            BlendMode::Normal => "normal",
            BlendMode::Multiply => "multiply",
            BlendMode::Screen => "screen",
            BlendMode::Overlay => "overlay",
            BlendMode::Darken => "darken",
            BlendMode::Lighten => "lighten",
        }
    }

    /// Parse a wire/`.pxproj` name; unknown values are rejected by callers.
    pub fn parse(value: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|mode| mode.as_str() == value)
    }

    /// Blend one straight-alpha RGB pair (0–255 per channel).
    pub fn blend(self, backdrop: [u8; 3], source: [u8; 3]) -> [u8; 3] {
        let mut out = [0u8; 3];
        for channel in 0..3 {
            let b = u32::from(backdrop[channel]);
            let s = u32::from(source[channel]);
            out[channel] = match self {
                BlendMode::Normal => s as u8,
                BlendMode::Multiply => (b * s / 255) as u8,
                BlendMode::Screen => (255 - (255 - b) * (255 - s) / 255) as u8,
                BlendMode::Overlay => {
                    if b <= 127 {
                        (2 * b * s / 255) as u8
                    } else {
                        (255 - 2 * (255 - b) * (255 - s) / 255) as u8
                    }
                }
                BlendMode::Darken => b.min(s) as u8,
                BlendMode::Lighten => b.max(s) as u8,
            };
        }
        out
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use super::*;

    #[test]
    fn names_round_trip_and_unknown_is_rejected() {
        for mode in BlendMode::ALL {
            assert_eq!(BlendMode::parse(mode.as_str()), Some(mode));
        }
        assert_eq!(BlendMode::parse("erase"), None);
        assert_eq!(BlendMode::parse(""), None);
    }

    #[test]
    fn separable_blends_are_deterministic() {
        assert_eq!(
            BlendMode::Normal.blend([10, 20, 30], [200, 100, 50]),
            [200, 100, 50]
        );
        assert_eq!(
            BlendMode::Multiply.blend([255, 128, 0], [128, 128, 255]),
            [128, 64, 0]
        );
        assert_eq!(
            BlendMode::Screen.blend([255, 128, 0], [128, 128, 255]),
            [255, 192, 255]
        );
        assert_eq!(
            BlendMode::Overlay.blend([64, 194, 255], [128, 128, 128]),
            [64, 195, 255]
        );
        assert_eq!(
            BlendMode::Darken.blend([10, 200, 30], [100, 20, 30]),
            [10, 20, 30]
        );
        assert_eq!(
            BlendMode::Lighten.blend([10, 200, 30], [100, 20, 30]),
            [100, 200, 30]
        );
    }
}
