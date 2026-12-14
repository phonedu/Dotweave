//! UI-independent tool geometry: pixel rectangles, brush squares, canvas
//! clipping, outline rasterizers, and in-progress stroke accumulation.
//!
//! Everything here operates on plain `i32`/`u32`/`Color` values so it can be
//! shared by the egui desktop shell and the wasm browser shell without pulling
//! in either UI toolkit. Pointer coordinates are converted to canvas pixels by
//! the caller at the boundary.

#![deny(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use pixel_core::Color;

/// A canvas-pixel rectangle (top-left + size).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PxRect {
    /// Left edge, in canvas pixels.
    pub x: i32,
    /// Top edge, in canvas pixels.
    pub y: i32,
    /// Width, in canvas pixels.
    pub w: u32,
    /// Height, in canvas pixels.
    pub h: u32,
}

/// The square brush rectangle centered on `(cx, cy)`.
///
/// Even sizes are biased up-left (`half = size / 2`), matching the reference
/// shell; changing this shifts every brush by one cell.
pub fn brush_rect(cx: i32, cy: i32, size: u32) -> PxRect {
    let half = (size as i32) / 2;
    PxRect {
        x: cx - half,
        y: cy - half,
        w: size,
        h: size,
    }
}

/// Clip a canvas-pixel rect to the canvas, returning `None` when empty.
pub fn clip_to_canvas(r: PxRect, cw: u32, ch: u32) -> Option<PxRect> {
    let x0 = r.x.max(0);
    let y0 = r.y.max(0);
    let x1 = (r.x + r.w as i32).min(cw as i32);
    let y1 = (r.y + r.h as i32).min(ch as i32);
    if x1 <= x0 || y1 <= y0 {
        None
    } else {
        Some(PxRect {
            x: x0,
            y: y0,
            w: (x1 - x0) as u32,
            h: (y1 - y0) as u32,
        })
    }
}

/// Bresenham line from `(x0, y0)` to `(x1, y1)`, inclusive, in canvas pixels.
pub fn line_points(x0: i32, y0: i32, x1: i32, y1: i32) -> Vec<(i32, i32)> {
    let mut out = Vec::new();
    let dx = (x1 - x0).abs();
    let dy = -(y1 - y0).abs();
    let sx = if x0 < x1 { 1 } else { -1 };
    let sy = if y0 < y1 { 1 } else { -1 };
    let mut err = dx + dy;
    let (mut x, mut y) = (x0, y0);
    loop {
        out.push((x, y));
        if x == x1 && y == y1 {
            break;
        }
        let e2 = 2 * err;
        if e2 >= dy {
            err += dy;
            x += sx;
        }
        if e2 <= dx {
            err += dx;
            y += sy;
        }
    }
    out
}

/// Perimeter points of the axis-aligned rectangle from `(x0, y0)` to
/// `(x1, y1)`, inclusive (both endpoints normalized), in canvas pixels.
pub fn rect_outline_points(x0: i32, y0: i32, x1: i32, y1: i32) -> Vec<(i32, i32)> {
    let (left, right) = if x0 <= x1 { (x0, x1) } else { (x1, x0) };
    let (top, bottom) = if y0 <= y1 { (y0, y1) } else { (y1, y0) };
    let mut out = Vec::new();
    for x in left..=right {
        out.push((x, top));
        out.push((x, bottom));
    }
    for y in (top + 1)..bottom {
        out.push((left, y));
        out.push((right, y));
    }
    out.sort_unstable();
    out.dedup();
    out
}

/// Outline points of the ellipse inscribed in the bounding box from
/// `(x0, y0)` to `(x1, y1)`, using the integer midpoint ellipse algorithm.
pub fn ellipse_outline_points(x0: i32, y0: i32, x1: i32, y1: i32) -> Vec<(i32, i32)> {
    let (left, right) = if x0 <= x1 { (x0, x1) } else { (x1, x0) };
    let (top, bottom) = if y0 <= y1 { (y0, y1) } else { (y1, y0) };
    let cx = (left + right) / 2;
    let cy = (top + bottom) / 2;
    let rx = (right - left) / 2;
    let ry = (bottom - top) / 2;

    // Degenerate cases collapse to a point or a line.
    if rx == 0 && ry == 0 {
        return vec![(cx, cy)];
    }
    if rx == 0 {
        return (top..=bottom).map(|y| (cx, y)).collect();
    }
    if ry == 0 {
        return (left..=right).map(|x| (x, cy)).collect();
    }

    let mut pts = Vec::new();
    let plot = |x: i32, y: i32, pts: &mut Vec<(i32, i32)>| {
        pts.push((cx + x, cy + y));
        pts.push((cx - x, cy + y));
        pts.push((cx + x, cy - y));
        pts.push((cx - x, cy - y));
    };

    let rx2 = (rx as i64) * (rx as i64);
    let ry2 = (ry as i64) * (ry as i64);
    let two_rx2 = 2 * rx2;
    let two_ry2 = 2 * ry2;

    // Region 1 (slope < 1).
    let (mut x, mut y) = (0i32, ry);
    let mut px = 0i64;
    let mut py = two_rx2 * (y as i64);
    plot(x, y, &mut pts);
    let mut p = ry2 - rx2 * (ry as i64) + rx2 / 4;
    while px < py {
        x += 1;
        px += two_ry2;
        if p < 0 {
            p += ry2 + px;
        } else {
            y -= 1;
            py -= two_rx2;
            p += ry2 + px - py;
        }
        plot(x, y, &mut pts);
    }

    // Region 2 (slope >= 1).
    p = ry2 * (x as i64 + 1) * (x as i64 + 1) + rx2 * (y as i64 - 1) * (y as i64 - 1) - rx2 * ry2;
    while y > 0 {
        y -= 1;
        py -= two_rx2;
        if p > 0 {
            p += rx2 - py;
        } else {
            x += 1;
            px += two_ry2;
            p += rx2 - py + px;
        }
        plot(x, y, &mut pts);
    }

    pts.sort_unstable();
    pts.dedup();
    pts
}

/// Expand every point into a centered `size`×`size` brush square, deduplicated.
pub fn thicken(points: &[(i32, i32)], size: u32) -> Vec<(i32, i32)> {
    let mut out = Vec::new();
    for &(x, y) in points {
        let r = brush_rect(x, y, size);
        for yy in r.y..r.y + r.h as i32 {
            for xx in r.x..r.x + r.w as i32 {
                out.push((xx, yy));
            }
        }
    }
    out.sort_unstable();
    out.dedup();
    out
}

/// Normalize two drag corners into a top-left + size rectangle (inclusive
/// endpoints), without clipping to the canvas.
pub fn normalize_rect(p0: (i32, i32), p1: (i32, i32)) -> PxRect {
    let x0 = p0.0.min(p1.0);
    let y0 = p0.1.min(p1.1);
    let x1 = p0.0.max(p1.0);
    let y1 = p0.1.max(p1.1);
    PxRect {
        x: x0,
        y: y0,
        w: (x1 - x0 + 1) as u32,
        h: (y1 - y0 + 1) as u32,
    }
}

/// Clamp a selection rectangle to the canvas, returning `None` when it lies
/// entirely outside.
pub fn clamp_selection_rect(r: PxRect, cw: u32, ch: u32) -> Option<PxRect> {
    clip_to_canvas(r, cw, ch)
}

/// Whether canvas point `(x, y)` lies inside `selection` (inclusive bounds).
pub fn selection_contains(selection: PxRect, x: i32, y: i32) -> bool {
    if selection.w == 0 || selection.h == 0 {
        return false;
    }
    let x1 = selection.x as i64 + selection.w as i64;
    let y1 = selection.y as i64 + selection.h as i64;
    (x as i64) >= selection.x as i64
        && (y as i64) >= selection.y as i64
        && (x as i64) < x1
        && (y as i64) < y1
}

/// Intersection of two canvas rects, or `None` when they do not overlap.
pub fn intersect_rect(a: PxRect, b: PxRect) -> Option<PxRect> {
    let x0 = a.x.max(b.x);
    let y0 = a.y.max(b.y);
    let x1 = (i64::from(a.x) + i64::from(a.w)).min(i64::from(b.x) + i64::from(b.w));
    let y1 = (i64::from(a.y) + i64::from(a.h)).min(i64::from(b.y) + i64::from(b.h));
    if x1 <= i64::from(x0) || y1 <= i64::from(y0) {
        return None;
    }
    Some(PxRect {
        x: x0,
        y: y0,
        w: (x1 - i64::from(x0)) as u32,
        h: (y1 - i64::from(y0)) as u32,
    })
}

/// Keep only the points inside `selection`, preserving order and duplicates.
///
/// This is the clipping used by the pencil, eraser, and shape tools so a
/// selection never lets a stroke land outside it.
pub fn clip_points_to_selection(points: &[(i32, i32)], selection: PxRect) -> Vec<(i32, i32)> {
    points
        .iter()
        .copied()
        .filter(|&(x, y)| selection_contains(selection, x, y))
        .collect()
}

/// An in-progress paint stroke.
///
/// Accumulated while the pointer is down and committed as a single
/// `Edit::CelSetPixels` on release, so a whole stroke is one undo step. Shared
/// by the pencil, the eraser (transparent color), and the outline tools (whose
/// outline points are fed in as `pixels`).
#[derive(Debug, Clone)]
pub struct Stroke {
    /// Target layer id.
    pub layer: String,
    /// Target frame id.
    pub frame: String,
    /// Paint color (RGBA).
    pub color: Color,
    /// Canvas pixel coordinates painted so far (already clipped to the canvas).
    pub pixels: Vec<(i32, i32)>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn line_points_cover_endpoints() {
        assert_eq!(
            line_points(0, 0, 3, 0),
            vec![(0, 0), (1, 0), (2, 0), (3, 0)]
        );
        assert_eq!(
            line_points(0, 0, 0, 3),
            vec![(0, 0), (0, 1), (0, 2), (0, 3)]
        );
        assert_eq!(line_points(0, 0, 2, 2), vec![(0, 0), (1, 1), (2, 2)]);
        assert_eq!(
            line_points(3, 0, 0, 0),
            vec![(3, 0), (2, 0), (1, 0), (0, 0)]
        );
    }

    #[test]
    fn rect_outline_points_are_perimeter() {
        assert_eq!(
            rect_outline_points(0, 0, 2, 2),
            vec![
                (0, 0),
                (0, 1),
                (0, 2),
                (1, 0),
                (1, 2),
                (2, 0),
                (2, 1),
                (2, 2)
            ]
        );
        assert_eq!(rect_outline_points(5, 5, 5, 5), vec![(5, 5)]);
        assert_eq!(
            rect_outline_points(2, 2, 0, 0),
            rect_outline_points(0, 0, 2, 2)
        );
    }

    #[test]
    fn ellipse_outline_points_satisfy_implicit_equation() {
        let pts = ellipse_outline_points(0, 0, 10, 6);
        assert!(!pts.is_empty());
        let cx = 5.0;
        let cy = 3.0;
        let rx = 5.0;
        let ry = 3.0;
        for &(x, y) in &pts {
            let dx = (x as f64 - cx) / rx;
            let dy = (y as f64 - cy) / ry;
            let value = (dx * dx + dy * dy - 1.0).abs();
            assert!(value < 0.25, "point ({x},{y}) deviates by {value}");
        }
        for &(x, y) in &pts {
            for &(mx, my) in &[(x, y), (x, 6 - y), (10 - x, y), (10 - x, 6 - y)] {
                assert!(pts.contains(&(mx, my)), "missing mirror ({mx},{my})");
            }
        }
    }

    #[test]
    fn ellipse_degrades_to_line_and_point() {
        assert_eq!(ellipse_outline_points(4, 4, 4, 4), vec![(4, 4)]);
        assert_eq!(
            ellipse_outline_points(0, 2, 0, 4),
            vec![(0, 2), (0, 3), (0, 4)]
        );
        assert_eq!(
            ellipse_outline_points(1, 3, 3, 3),
            vec![(1, 3), (2, 3), (3, 3)]
        );
    }

    #[test]
    fn thicken_expands_to_brush_squares_and_dedups() {
        assert_eq!(thicken(&[(0, 0)], 1), vec![(0, 0)]);
        assert_eq!(thicken(&[(1, 1)], 2), vec![(0, 0), (0, 1), (1, 0), (1, 1)]);
        assert_eq!(thicken(&[(0, 0), (1, 0)], 2).len(), 6);
    }

    #[test]
    fn normalize_rect_orders_corners() {
        assert_eq!(
            normalize_rect((5, 7), (2, 3)),
            PxRect {
                x: 2,
                y: 3,
                w: 4,
                h: 5
            }
        );
        assert_eq!(
            normalize_rect((2, 3), (2, 3)),
            PxRect {
                x: 2,
                y: 3,
                w: 1,
                h: 1
            }
        );
    }

    #[test]
    fn selection_contains_edges_and_clipping() {
        let sel = PxRect {
            x: 2,
            y: 3,
            w: 4,
            h: 2,
        };
        // Inclusive top-left, exclusive bottom-right.
        assert!(selection_contains(sel, 2, 3));
        assert!(selection_contains(sel, 5, 4));
        assert!(!selection_contains(sel, 6, 4));
        assert!(!selection_contains(sel, 2, 5));
        assert!(!selection_contains(sel, 1, 3));
        // Empty selection contains nothing.
        assert!(!selection_contains(
            PxRect {
                x: 0,
                y: 0,
                w: 0,
                h: 0
            },
            0,
            0
        ));

        let points = [(1, 3), (2, 3), (5, 4), (6, 4), (3, 4), (3, 4)];
        assert_eq!(
            clip_points_to_selection(&points, sel),
            vec![(2, 3), (5, 4), (3, 4), (3, 4)]
        );
        assert!(clip_points_to_selection(
            &points,
            PxRect {
                x: 0,
                y: 0,
                w: 0,
                h: 0
            }
        )
        .is_empty());
    }

    #[test]
    fn intersect_rect_handles_overlap_and_disjoint() {
        let a = PxRect {
            x: 0,
            y: 0,
            w: 4,
            h: 4,
        };
        assert_eq!(
            intersect_rect(
                a,
                PxRect {
                    x: 2,
                    y: 2,
                    w: 4,
                    h: 4
                }
            ),
            Some(PxRect {
                x: 2,
                y: 2,
                w: 2,
                h: 2
            })
        );
        assert_eq!(
            intersect_rect(
                a,
                PxRect {
                    x: 4,
                    y: 0,
                    w: 2,
                    h: 2
                }
            ),
            None
        );
        assert_eq!(
            intersect_rect(
                a,
                PxRect {
                    x: -3,
                    y: -3,
                    w: 2,
                    h: 2
                }
            ),
            None
        );
    }

    #[test]
    fn clamp_selection_rect_clips_and_rejects() {
        assert_eq!(
            clamp_selection_rect(
                PxRect {
                    x: -3,
                    y: 1,
                    w: 6,
                    h: 4
                },
                4,
                4
            ),
            Some(PxRect {
                x: 0,
                y: 1,
                w: 3,
                h: 3
            })
        );
        assert_eq!(
            clamp_selection_rect(
                PxRect {
                    x: 10,
                    y: 10,
                    w: 2,
                    h: 2
                },
                4,
                4
            ),
            None
        );
    }

    #[test]
    fn brush_rect_is_centered_square() {
        assert_eq!(
            brush_rect(5, 5, 1),
            PxRect {
                x: 5,
                y: 5,
                w: 1,
                h: 1
            }
        );
        assert_eq!(
            brush_rect(5, 5, 2),
            PxRect {
                x: 4,
                y: 4,
                w: 2,
                h: 2
            }
        );
        assert_eq!(
            brush_rect(5, 5, 4),
            PxRect {
                x: 3,
                y: 3,
                w: 4,
                h: 4
            }
        );
    }

    #[test]
    fn clip_to_canvas_trims_and_rejects_empty() {
        assert_eq!(
            clip_to_canvas(
                PxRect {
                    x: -2,
                    y: 1,
                    w: 4,
                    h: 3
                },
                4,
                4
            ),
            Some(PxRect {
                x: 0,
                y: 1,
                w: 2,
                h: 3
            })
        );
        assert_eq!(
            clip_to_canvas(
                PxRect {
                    x: -4,
                    y: 0,
                    w: 2,
                    h: 2
                },
                4,
                4
            ),
            None
        );
        assert_eq!(
            clip_to_canvas(
                PxRect {
                    x: 3,
                    y: 3,
                    w: 4,
                    h: 4
                },
                4,
                4
            ),
            Some(PxRect {
                x: 3,
                y: 3,
                w: 1,
                h: 1
            })
        );
    }
}
