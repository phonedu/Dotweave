//! Flood-fill parameters.

use serde::{Deserialize, Serialize};

/// Flood-fill matching options carried by `cel.flood_fill`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct FillSpec {
    /// 4-connected region only; `false` scans the whole image.
    pub contiguous: bool,
    /// Per-channel RGBA tolerance (`0` = exact).
    pub tolerance: u8,
}

impl Default for FillSpec {
    fn default() -> Self {
        FillSpec {
            contiguous: true,
            tolerance: 0,
        }
    }
}
