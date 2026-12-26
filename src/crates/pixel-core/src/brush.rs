//! Brush geometry and stroke parameters that travel with a command.
//!
//! The shell may still expand brush squares for preview, but the command bus
//! expands the submitted center points itself so scripts/replays get the same
//! result without reimplementing the geometry.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::error::Error;

/// Largest brush side accepted by a command.
pub const MAX_BRUSH_SIZE: u32 = 64;

/// Brush footprint.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum BrushShape {
    /// Axis-aligned square (the historical brush).
    Square,
    /// Round footprint inside the same square bounds.
    Circle,
}

/// Brush parameters carried by `cel.stroke`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct BrushSpec {
    /// Brush side in canvas pixels, `1..=64`.
    #[schemars(range(min = 1, max = 64))]
    pub size: u32,
    /// Footprint shape.
    pub shape: BrushShape,
    /// Stroke opacity `0..=255`. Paint multiplies the command colour alpha by
    /// this; erase uses it as strength (see `erase`).
    #[schemars(range(min = 0, max = 255))]
    pub opacity: u8,
    /// Erase mode. When true the command computes
    /// `a' = round(a * (255 - opacity) / 255)` per covered pixel instead of painting
    /// `color`; RGB is preserved.
    #[serde(default)]
    pub erase: bool,
}

impl Default for BrushSpec {
    fn default() -> Self {
        BrushSpec {
            size: 1,
            shape: BrushShape::Square,
            opacity: 255,
            erase: false,
        }
    }
}

impl BrushSpec {
    /// Validate the size range.
    pub fn validate(&self) -> Result<(), Error> {
        if !(1..=MAX_BRUSH_SIZE).contains(&self.size) {
            return Err(Error::InvalidArgument(format!(
                "brush size {} out of range (1..={MAX_BRUSH_SIZE})",
                self.size
            )));
        }
        Ok(())
    }

    /// Expand center points into every covered pixel (sorted, de-duplicated).
    pub fn expand(&self, points: &[(i32, i32)]) -> Result<Vec<(i32, i32)>, Error> {
        self.validate()?;
        let size = self.size as i32;
        let half = size / 2;
        let mut out = Vec::new();
        for &(cx, cy) in points {
            for oy in -half..=size - 1 - half {
                for ox in -half..=size - 1 - half {
                    let inside = match self.shape {
                        BrushShape::Square => true,
                        BrushShape::Circle => {
                            // Pixel centers relative to the bounding-box center.
                            let center = (size as f64 - 1.0) / 2.0 - half as f64;
                            let radius = half as f64;
                            let dx = ox as f64 - center;
                            let dy = oy as f64 - center;
                            dx * dx + dy * dy <= radius * radius
                        }
                    };
                    if inside {
                        let x = i64::from(cx) + i64::from(ox);
                        let y = i64::from(cy) + i64::from(oy);
                        let x = i32::try_from(x).map_err(|_| {
                            Error::OutOfBounds("brush stroke x overflow".to_string())
                        })?;
                        let y = i32::try_from(y).map_err(|_| {
                            Error::OutOfBounds("brush stroke y overflow".to_string())
                        })?;
                        out.push((x, y));
                    }
                }
            }
        }
        out.sort_unstable();
        out.dedup();
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use super::*;

    #[test]
    fn square_brush_matches_the_historical_anchor() {
        let brush = BrushSpec {
            size: 2,
            shape: BrushShape::Square,
            opacity: 255,
            erase: false,
        };
        assert_eq!(
            brush.expand(&[(1, 1)]).unwrap(),
            vec![(0, 0), (0, 1), (1, 0), (1, 1)]
        );
        assert_eq!(
            BrushSpec::default().expand(&[(5, 5)]).unwrap(),
            vec![(5, 5)]
        );
    }

    #[test]
    fn square_brush_size_three_is_centered() {
        let brush = BrushSpec {
            size: 3,
            shape: BrushShape::Square,
            opacity: 255,
            erase: false,
        };
        let points = brush.expand(&[(0, 0)]).unwrap();
        assert_eq!(points.len(), 9);
        assert!(points.contains(&(-1, -1)) && points.contains(&(1, 1)));
    }

    #[test]
    fn square_brush_covers_even_sizes_and_dedups() {
        let brush = BrushSpec {
            size: 4,
            shape: BrushShape::Square,
            opacity: 255,
            erase: false,
        };
        let points = brush.expand(&[(0, 0), (0, 0)]).unwrap();
        assert_eq!(points.len(), 16);
        assert!(points.contains(&(-2, -2)));
        assert!(points.contains(&(1, 1)));
        assert!(points
            .iter()
            .all(|(x, y)| (-2..=1).contains(x) && (-2..=1).contains(y)));
    }

    #[test]
    fn circle_brush_five_is_a_diamond() {
        let brush = BrushSpec {
            size: 5,
            shape: BrushShape::Circle,
            opacity: 255,
            erase: false,
        };
        assert_eq!(brush.expand(&[(0, 0)]).unwrap().len(), 13);
    }

    #[test]
    fn circle_brush_drops_corners() {
        let brush = BrushSpec {
            size: 3,
            shape: BrushShape::Circle,
            opacity: 255,
            erase: false,
        };
        let points = brush.expand(&[(0, 0)]).unwrap();
        assert_eq!(points.len(), 5, "3×3 circle should be the plus shape");
        assert!(!points.contains(&(-1, -1)));
        assert!(points.contains(&(0, 0)));
    }

    #[test]
    fn brush_expansion_rejects_coordinate_overflow() {
        assert!(BrushSpec {
            size: 3,
            ..BrushSpec::default()
        }
        .expand(&[(i32::MAX, 0)])
        .is_err());
    }

    #[test]
    fn brush_size_is_bounded() {
        for size in [0, MAX_BRUSH_SIZE + 1] {
            assert!(BrushSpec {
                size,
                shape: BrushShape::Square,
                opacity: 255,
                erase: false,
            }
            .validate()
            .is_err());
        }
        assert!(BrushSpec {
            size: MAX_BRUSH_SIZE,
            ..BrushSpec::default()
        }
        .validate()
        .is_ok());
    }

    #[test]
    fn erase_defaults_to_false_for_v1_payloads() {
        let brush: BrushSpec =
            serde_json::from_str(r#"{"size":1,"shape":"square","opacity":255}"#).unwrap();
        assert!(!brush.erase);
        let value = serde_json::to_value(BrushSpec {
            erase: true,
            ..BrushSpec::default()
        })
        .unwrap();
        assert_eq!(value["erase"], true);
    }
}
