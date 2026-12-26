//! Canvas-space selection mask.
//!
//! The common case is an axis-aligned rectangle (`bits: None`). A future
//! ellipse/lasso/wand can supply a 1-bit mask over `bounds`; commands only use
//! [`SelectionMask::contains`], so they do not care which form it is.
//!
//! Selection is **session state**, not document state: it is carried by the
//! command that should be clipped, and is never saved in `.pxproj`.
//!
//! Commands carry the mask in canvas coordinates. The one exception is
//! `cel.clear_rect` v2, whose `rect` has always been in cel-image coordinates;
//! its mask uses the same image space so the two stay aligned.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::error::Error;
use crate::geom::IRect;
use crate::image::MAX_CEL_PIXELS;

/// A canvas-space selection. `bits` is a row-major 1-bit mask of
/// `bounds.width * bounds.height` pixels, hex-encoded; `None` means the whole
/// rectangle is selected.
///
/// Bit order: `index = (y - bounds.y) * width + (x - bounds.x)`, bit
/// `index % 8` of byte `index / 8`, least-significant bit first. The hex string
/// is that byte array (`ceil(pixels / 8) * 2` characters); padding bits in the
/// last byte are ignored.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SelectionMask {
    bounds: IRect,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    bits: Option<String>,
}

impl SelectionMask {
    /// A rectangular selection. Zero-area rects are not a selection; callers
    /// should treat them as "no selection" before constructing one.
    pub fn rect(bounds: IRect) -> Self {
        SelectionMask { bounds, bits: None }
    }

    /// A bit-mask selection. `bits` must be hex and cover `bounds` exactly.
    pub fn from_bits_hex(bounds: IRect, bits: impl Into<String>) -> Result<Self, Error> {
        let bits = bits.into();
        let mask = SelectionMask {
            bounds,
            bits: Some(bits),
        };
        mask.validate()?;
        Ok(mask)
    }

    /// Build a mask from canvas points. Returns `None` for an empty point set
    /// or points entirely outside `bounds`.
    ///
    /// `bounds` is normally the canvas (or the shape's bounding box). Points
    /// outside it are ignored. A mask that covers every pixel collapses to the
    /// rectangular form, so simple drags stay cheap to transmit.
    pub fn from_points(bounds: IRect, points: &[(i32, i32)]) -> Option<Self> {
        if bounds.width == 0 || bounds.height == 0 {
            return None;
        }
        let pixels = u64::from(bounds.width) * u64::from(bounds.height);
        if pixels == 0 || pixels > u64::from(MAX_CEL_PIXELS) {
            return None;
        }
        let mut bytes = vec![0u8; (pixels as usize).div_ceil(8)];
        let mut count = 0usize;
        for &(x, y) in points {
            let ix = i64::from(x) - i64::from(bounds.x);
            let iy = i64::from(y) - i64::from(bounds.y);
            if ix < 0 || iy < 0 || ix >= i64::from(bounds.width) || iy >= i64::from(bounds.height) {
                continue;
            }
            let index = iy as usize * bounds.width as usize + ix as usize;
            let byte = index / 8;
            let bit = 1u8 << (index % 8);
            if bytes[byte] & bit == 0 {
                bytes[byte] |= bit;
                count += 1;
            }
        }
        Self::from_bytes(bounds, bytes, count)
    }

    /// Filled ellipse inscribed in `bounds`.
    ///
    /// Uses an integer pixel-centre test (`4w²(y-c)² + 4h²(x-c)² ≤ w²h²`),
    /// so the result is symmetric.
    pub fn ellipse(bounds: IRect) -> Option<Self> {
        if bounds.width == 0 || bounds.height == 0 {
            return None;
        }
        let w = i64::from(bounds.width);
        let h = i64::from(bounds.height);
        let cx2 = 2 * i64::from(bounds.x) + w;
        let cy2 = 2 * i64::from(bounds.y) + h;
        let limit = w * w * h * h;
        let mut points = Vec::new();
        for y in bounds.y..bounds.y + bounds.height as i32 {
            let dy2 = 2 * i64::from(y) + 1 - cy2;
            for x in bounds.x..bounds.x + bounds.width as i32 {
                let dx2 = 2 * i64::from(x) + 1 - cx2;
                if dx2 * dx2 * h * h + dy2 * dy2 * w * w <= limit {
                    points.push((x, y));
                }
            }
        }
        Self::from_points(bounds, &points)
    }

    /// Filled polygon (even-odd rule). Vertices are pixel centres; the caller
    /// closes the path implicitly.
    ///
    /// Scanline fill: each row only tests edges, so cost is
    /// `height × vertices + filled pixels` instead of `area × vertices`.
    pub fn polygon(bounds: IRect, vertices: &[(i32, i32)]) -> Option<Self> {
        if vertices.len() < 3 || bounds.width == 0 || bounds.height == 0 {
            return None;
        }
        let mut points = Vec::new();
        let mut crossings = Vec::new();
        for y in bounds.y..bounds.y + bounds.height as i32 {
            let py = f64::from(y) + 0.5;
            crossings.clear();
            let mut previous = vertices.len() - 1;
            for current in 0..vertices.len() {
                let (xi, yi) = vertices[current];
                let (xj, yj) = vertices[previous];
                let xi = f64::from(xi) + 0.5;
                let yi = f64::from(yi) + 0.5;
                let xj = f64::from(xj) + 0.5;
                let yj = f64::from(yj) + 0.5;
                if (yi > py) != (yj > py) {
                    crossings.push((xj - xi) * (py - yi) / (yj - yi) + xi);
                }
                previous = current;
            }
            crossings.sort_by(f64::total_cmp);
            for index in (0..crossings.len().saturating_sub(1)).step_by(2) {
                let start = (crossings[index] - 0.5).ceil() as i32;
                let end = (crossings[index + 1] - 0.5).ceil() as i32 - 1;
                let from = start.max(bounds.x);
                let to = end.min(bounds.x + bounds.width as i32 - 1);
                for x in from..=to {
                    points.push((x, y));
                }
            }
        }
        Self::from_points(bounds, &points)
    }

    /// Union of two selections (canvas coordinates).
    pub fn union(&self, other: &Self) -> Option<Self> {
        let bounds = bounds_union(self.bounds, other.bounds)?;
        let mut bytes = vec![0u8; (bounds.width as usize * bounds.height as usize).div_ceil(8)];
        let mut count = 0usize;
        for y in bounds.y..bounds.y + bounds.height as i32 {
            for x in bounds.x..bounds.x + bounds.width as i32 {
                if self.contains(x, y) || other.contains(x, y) {
                    set_bit(&mut bytes, bounds, x, y);
                    count += 1;
                }
            }
        }
        Self::from_bytes(bounds, bytes, count)
    }

    /// Intersection of two selections; `None` when nothing overlaps.
    pub fn intersect(&self, other: &Self) -> Option<Self> {
        let bounds = bounds_intersection(self.bounds, other.bounds)?;
        let mut bytes = vec![0u8; (bounds.width as usize * bounds.height as usize).div_ceil(8)];
        let mut count = 0usize;
        for y in bounds.y..bounds.y + bounds.height as i32 {
            for x in bounds.x..bounds.x + bounds.width as i32 {
                if self.contains(x, y) && other.contains(x, y) {
                    set_bit(&mut bytes, bounds, x, y);
                    count += 1;
                }
            }
        }
        Self::from_bytes(bounds, bytes, count)
    }

    /// Remove `other` from this selection; `None` when nothing remains.
    pub fn subtract(&self, other: &Self) -> Option<Self> {
        let bounds = self.bounds;
        let mut bytes = vec![0u8; (bounds.width as usize * bounds.height as usize).div_ceil(8)];
        let mut count = 0usize;
        for y in bounds.y..bounds.y + bounds.height as i32 {
            for x in bounds.x..bounds.x + bounds.width as i32 {
                if self.contains(x, y) && !other.contains(x, y) {
                    set_bit(&mut bytes, bounds, x, y);
                    count += 1;
                }
            }
        }
        Self::from_bytes(bounds, bytes, count)
    }

    /// Invert inside `canvas`. Pixels outside the old bounds become selected.
    pub fn invert(&self, canvas: IRect) -> Option<Self> {
        if canvas.width == 0 || canvas.height == 0 {
            return None;
        }
        let mut bytes = vec![0u8; (canvas.width as usize * canvas.height as usize).div_ceil(8)];
        let mut count = 0usize;
        for y in canvas.y..canvas.y + canvas.height as i32 {
            for x in canvas.x..canvas.x + canvas.width as i32 {
                if !self.contains(x, y) {
                    set_bit(&mut bytes, canvas, x, y);
                    count += 1;
                }
            }
        }
        Self::from_bytes(canvas, bytes, count)
    }

    /// Shift the selection without clipping. Use [`Self::cropped`] afterwards
    /// to keep it inside the canvas.
    pub fn translated(&self, dx: i32, dy: i32) -> Option<Self> {
        let bounds = IRect::new(
            self.bounds.x.checked_add(dx)?,
            self.bounds.y.checked_add(dy)?,
            self.bounds.width,
            self.bounds.height,
        );
        Some(SelectionMask {
            bounds,
            bits: self.bits.clone(),
        })
    }

    /// Keep only the part inside `canvas`, shifting bits as needed.
    pub fn cropped(&self, canvas: IRect) -> Option<Self> {
        let bounds = bounds_intersection(self.bounds, canvas)?;
        let mut bytes = vec![0u8; (bounds.width as usize * bounds.height as usize).div_ceil(8)];
        let mut count = 0usize;
        for y in bounds.y..bounds.y + bounds.height as i32 {
            for x in bounds.x..bounds.x + bounds.width as i32 {
                if self.contains(x, y) {
                    set_bit(&mut bytes, bounds, x, y);
                    count += 1;
                }
            }
        }
        Self::from_bytes(bounds, bytes, count)
    }

    /// Number of selected pixels.
    pub fn count(&self) -> usize {
        if self.bits.is_none() {
            return self.bounds.width as usize * self.bounds.height as usize;
        }
        let mut count = 0usize;
        for y in self.bounds.y..self.bounds.y + self.bounds.height as i32 {
            for x in self.bounds.x..self.bounds.x + self.bounds.width as i32 {
                if self.contains(x, y) {
                    count += 1;
                }
            }
        }
        count
    }

    /// True when no pixel is selected.
    pub fn is_empty(&self) -> bool {
        if self.bits.is_none() {
            return self.bounds.width == 0 || self.bounds.height == 0;
        }
        for y in self.bounds.y..self.bounds.y + self.bounds.height as i32 {
            for x in self.bounds.x..self.bounds.x + self.bounds.width as i32 {
                if self.contains(x, y) {
                    return false;
                }
            }
        }
        true
    }

    /// Compact form used by the shell: `(bounds, hex bits)`, bits `None` for a
    /// full rectangle.
    pub fn parts(&self) -> (IRect, Option<&str>) {
        (self.bounds, self.bits.as_deref())
    }

    /// Bytes the hex payload occupies in a history record (0 for a rectangle).
    pub fn payload_bytes(&self) -> usize {
        self.bits.as_ref().map_or(0, String::len)
    }

    /// Canvas point a target pixel samples from after flips, quarter turns
    /// (clockwise) and nearest-neighbour scaling into `target`.
    ///
    /// The forward order is flip → rotate → scale; this is the inverse.
    pub fn map_target_point(
        &self,
        target: IRect,
        flip_x: bool,
        flip_y: bool,
        quarter: u8,
        tx: i32,
        ty: i32,
    ) -> Option<(i32, i32)> {
        let w = self.bounds.width as i32;
        let h = self.bounds.height as i32;
        if w == 0 || h == 0 || target.width == 0 || target.height == 0 {
            return None;
        }
        let quarter = quarter % 4;
        let (oriented_w, oriented_h) = if quarter % 2 == 1 { (h, w) } else { (w, h) };
        let local_x = i64::from(tx) - i64::from(target.x);
        let local_y = i64::from(ty) - i64::from(target.y);
        if local_x < 0
            || local_y < 0
            || local_x >= i64::from(target.width)
            || local_y >= i64::from(target.height)
        {
            return None;
        }
        let ox = (local_x * i64::from(oriented_w) / i64::from(target.width)) as i32;
        let oy = (local_y * i64::from(oriented_h) / i64::from(target.height)) as i32;
        let (sx, sy) = match quarter {
            1 => (oy, h - 1 - ox),
            2 => (w - 1 - ox, h - 1 - oy),
            3 => (w - 1 - oy, ox),
            _ => (ox, oy),
        };
        let sx = if flip_x { w - 1 - sx } else { sx };
        let sy = if flip_y { h - 1 - sy } else { sy };
        Some((self.bounds.x + sx, self.bounds.y + sy))
    }

    /// The transformed mask over `target` (same flips/rotation/scale).
    pub fn transformed(
        &self,
        target: IRect,
        flip_x: bool,
        flip_y: bool,
        quarter: u8,
    ) -> Option<Self> {
        if target.width == 0 || target.height == 0 {
            return None;
        }
        let mut points = Vec::new();
        for y in target.y..target.y + target.height as i32 {
            for x in target.x..target.x + target.width as i32 {
                if let Some((sx, sy)) = self.map_target_point(target, flip_x, flip_y, quarter, x, y)
                {
                    if self.contains(sx, sy) {
                        points.push((x, y));
                    }
                }
            }
        }
        Self::from_points(target, &points)
    }

    fn from_bytes(bounds: IRect, bytes: Vec<u8>, count: usize) -> Option<Self> {
        if count == 0 {
            return None;
        }
        let pixels = bounds.width as usize * bounds.height as usize;
        if count == pixels {
            return Some(SelectionMask { bounds, bits: None });
        }
        Some(SelectionMask {
            bounds,
            bits: Some(hex_encode(&bytes)),
        })
    }

    /// Selection bounds in canvas pixels.
    pub fn bounds(&self) -> IRect {
        self.bounds
    }

    /// True when `(x, y)` is inside the selection.
    pub fn contains(&self, x: i32, y: i32) -> bool {
        let Some(ix) = x
            .checked_sub(self.bounds.x)
            .and_then(|value| u32::try_from(value).ok())
        else {
            return false;
        };
        let Some(iy) = y
            .checked_sub(self.bounds.y)
            .and_then(|value| u32::try_from(value).ok())
        else {
            return false;
        };
        if ix >= self.bounds.width || iy >= self.bounds.height {
            return false;
        }
        let Some(bits) = &self.bits else {
            return true;
        };
        let index = iy as usize * self.bounds.width as usize + ix as usize;
        bit_is_set(bits, index)
    }

    /// Keep only the points inside the mask.
    pub fn filter_points<'a>(
        &self,
        points: impl IntoIterator<Item = &'a (i32, i32)>,
    ) -> Vec<(i32, i32)> {
        points
            .into_iter()
            .copied()
            .filter(|(x, y)| self.contains(*x, *y))
            .collect()
    }

    /// Validate the bounds and bit payload (area, length, hex digits).
    pub fn validate(&self) -> Result<(), Error> {
        let pixels = u64::from(self.bounds.width).saturating_mul(u64::from(self.bounds.height));
        if pixels > u64::from(MAX_CEL_PIXELS) {
            return Err(Error::InvalidArgument(format!(
                "selection area {pixels} exceeds {MAX_CEL_PIXELS}"
            )));
        }
        let Some(bits) = &self.bits else {
            return Ok(());
        };
        if !bits.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err(Error::InvalidArgument(
                "selection bits must be hex".to_string(),
            ));
        }
        let pixels = pixels as usize;
        let expected = pixels.div_ceil(8) * 2;
        if bits.len() != expected {
            return Err(Error::InvalidArgument(format!(
                "selection bits length {} != expected {expected}",
                bits.len()
            )));
        }
        Ok(())
    }
}

fn bounds_union(a: IRect, b: IRect) -> Option<IRect> {
    let x = a.x.min(b.x);
    let y = a.y.min(b.y);
    let right = (i64::from(a.x) + i64::from(a.width)).max(i64::from(b.x) + i64::from(b.width));
    let bottom = (i64::from(a.y) + i64::from(a.height)).max(i64::from(b.y) + i64::from(b.height));
    let width = u32::try_from(right - i64::from(x)).ok()?;
    let height = u32::try_from(bottom - i64::from(y)).ok()?;
    Some(IRect::new(x, y, width, height))
}

fn bounds_intersection(a: IRect, b: IRect) -> Option<IRect> {
    let x = a.x.max(b.x);
    let y = a.y.max(b.y);
    let right = (i64::from(a.x) + i64::from(a.width)).min(i64::from(b.x) + i64::from(b.width));
    let bottom = (i64::from(a.y) + i64::from(a.height)).min(i64::from(b.y) + i64::from(b.height));
    if right <= i64::from(x) || bottom <= i64::from(y) {
        return None;
    }
    Some(IRect::new(
        x,
        y,
        u32::try_from(right - i64::from(x)).ok()?,
        u32::try_from(bottom - i64::from(y)).ok()?,
    ))
}

fn set_bit(bytes: &mut [u8], bounds: IRect, x: i32, y: i32) {
    let ix = (x - bounds.x) as usize;
    let iy = (y - bounds.y) as usize;
    let index = iy * bounds.width as usize + ix;
    bytes[index / 8] |= 1 << (index % 8);
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

fn bit_is_set(bits: &str, index: usize) -> bool {
    let byte_index = index / 8;
    let bytes = bits.as_bytes();
    let Some(pair) = bytes.get(byte_index * 2..byte_index * 2 + 2) else {
        return false;
    };
    let byte = (hex_value(pair[0]) << 4) | hex_value(pair[1]);
    byte & (1 << (index % 8)) != 0
}

fn hex_value(byte: u8) -> u8 {
    match byte {
        b'0'..=b'9' => byte - b'0',
        b'a'..=b'f' => byte - b'a' + 10,
        b'A'..=b'F' => byte - b'A' + 10,
        _ => 0,
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use super::*;

    #[test]
    fn rect_mask_contains_only_its_bounds() {
        let mask = SelectionMask::rect(IRect::new(2, 3, 2, 2));
        assert!(mask.contains(2, 3));
        assert!(mask.contains(3, 4));
        assert!(!mask.contains(1, 3));
        assert!(!mask.contains(4, 4));
        assert!(!mask.contains(2, 5));
        assert_eq!(
            mask.filter_points(&[(1, 3), (2, 3), (3, 4), (4, 5)]),
            vec![(2, 3), (3, 4)]
        );
    }

    #[test]
    fn bit_mask_reads_hex_bits() {
        // 2×2; only the top-left pixel is selected.
        let mask = SelectionMask::from_bits_hex(IRect::new(0, 0, 2, 2), "01").unwrap();
        assert!(mask.contains(0, 0));
        assert!(!mask.contains(1, 0));
        assert!(!mask.contains(0, 1));
        assert!(!mask.contains(1, 1));
    }

    #[test]
    fn bit_mask_uses_row_major_lsb_first_and_crosses_bytes() {
        // 3×2; select (0,1) index 3 and (2,1) index 5 -> 0b0010_1000 = 0x28.
        let mask = SelectionMask::from_bits_hex(IRect::new(0, 0, 3, 2), "28").unwrap();
        assert!(!mask.contains(0, 0));
        assert!(!mask.contains(1, 1));
        assert!(mask.contains(0, 1));
        assert!(mask.contains(2, 1));
    }

    #[test]
    fn bit_mask_rejects_bad_payloads() {
        assert!(SelectionMask::from_bits_hex(IRect::new(0, 0, 2, 2), "0").is_err());
        assert!(SelectionMask::from_bits_hex(IRect::new(0, 0, 2, 2), "zz").is_err());
    }

    #[test]
    fn mask_round_trips_through_json() {
        let mask = SelectionMask::rect(IRect::new(1, 2, 3, 4));
        let json = serde_json::to_string(&mask).unwrap();
        assert_eq!(serde_json::from_str::<SelectionMask>(&json).unwrap(), mask);

        let bits = SelectionMask::from_bits_hex(IRect::new(0, 0, 2, 2), "01").unwrap();
        let json = serde_json::to_string(&bits).unwrap();
        assert_eq!(serde_json::from_str::<SelectionMask>(&json).unwrap(), bits);
    }

    #[test]
    fn from_points_ignores_outside_points_and_collapses_full_rects() {
        let bounds = IRect::new(2, 2, 2, 2);
        let full = SelectionMask::from_points(bounds, &[(2, 2), (3, 2), (2, 3), (3, 3)]).unwrap();
        assert_eq!(full.parts().1, None);
        assert_eq!(full.count(), 4);

        let partial = SelectionMask::from_points(bounds, &[(2, 2), (9, 9)]).unwrap();
        assert_eq!(partial.parts().0, bounds);
        assert_eq!(partial.count(), 1);
        assert!(partial.contains(2, 2));
        assert!(!partial.contains(3, 2));
        assert!(SelectionMask::from_points(bounds, &[]).is_none());
    }

    #[test]
    fn ellipse_is_symmetric_and_excludes_corners() {
        let bounds = IRect::new(0, 0, 5, 5);
        let mask = SelectionMask::ellipse(bounds).unwrap();
        assert!(mask.contains(2, 2));
        assert!(mask.contains(2, 0));
        assert!(mask.contains(0, 2));
        assert!(!mask.contains(0, 0));
        assert!(!mask.contains(4, 0));
        assert!(!mask.contains(0, 4));
        assert!(!mask.contains(4, 4));
        for y in 0..5 {
            for x in 0..5 {
                assert_eq!(mask.contains(x, y), mask.contains(4 - x, y));
                assert_eq!(mask.contains(x, y), mask.contains(x, 4 - y));
            }
        }
    }

    #[test]
    fn polygon_fills_even_odd_interior() {
        // Triangle (1,1), (5,1), (3,5): row 2 has interior pixels, row 0 none.
        let mask =
            SelectionMask::polygon(IRect::new(0, 0, 7, 7), &[(1, 1), (5, 1), (3, 5)]).unwrap();
        assert!(!mask.contains(0, 0));
        assert!(!mask.contains(3, 0));
        assert!(mask.contains(3, 2));
        assert!(!mask.contains(1, 2));
        assert!(!mask.contains(5, 4));
    }

    #[test]
    fn set_operations_combine_and_clip_selections() {
        let left = SelectionMask::rect(IRect::new(0, 0, 3, 3));
        let right = SelectionMask::rect(IRect::new(2, 2, 3, 3));

        let union = left.union(&right).unwrap();
        assert_eq!(union.bounds(), IRect::new(0, 0, 5, 5));
        assert!(union.contains(0, 0) && union.contains(4, 4) && union.contains(2, 2));
        assert!(!union.contains(4, 0));

        let intersection = left.intersect(&right).unwrap();
        assert_eq!(intersection.bounds(), IRect::new(2, 2, 1, 1));
        assert!(intersection.contains(2, 2));

        let subtracted = left.subtract(&right).unwrap();
        assert!(subtracted.contains(1, 1));
        assert!(!subtracted.contains(2, 2));
        assert_eq!(subtracted.count(), 8);

        let inverted = subtracted.invert(IRect::new(0, 0, 3, 3)).unwrap();
        assert_eq!(inverted.count(), 1);
        assert!(inverted.contains(2, 2));

        let translated = left.translated(2, 1).unwrap();
        assert_eq!(translated.bounds(), IRect::new(2, 1, 3, 3));
        let cropped = translated.cropped(IRect::new(0, 0, 4, 3)).unwrap();
        assert_eq!(cropped.bounds(), IRect::new(2, 1, 2, 2));
        assert_eq!(cropped.count(), 4);
    }
}

#[cfg(test)]
mod transform_tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use super::*;

    #[test]
    fn transform_mapping_flips_rotates_and_scales() {
        // 2×1 selection with only the left pixel selected.
        let mask = SelectionMask::from_points(IRect::new(0, 0, 2, 1), &[(0, 0)]).unwrap();

        let flipped = mask
            .transformed(IRect::new(0, 0, 2, 1), true, false, 0)
            .unwrap();
        assert!(flipped.contains(1, 0));
        assert!(!flipped.contains(0, 0));

        // 90° clockwise: 2×1 becomes 1×2; the selected pixel stays top-left.
        let rotated = mask
            .transformed(IRect::new(0, 0, 1, 2), false, false, 1)
            .unwrap();
        assert!(rotated.contains(0, 0));
        assert!(!rotated.contains(0, 1));

        // 2× nearest-neighbour scale: both left target pixels sample (0,0).
        let scaled = mask
            .transformed(IRect::new(0, 0, 4, 2), false, false, 0)
            .unwrap();
        assert!(scaled.contains(0, 0));
        assert!(scaled.contains(1, 0));
        assert!(!scaled.contains(2, 0));
        assert!(scaled.contains(0, 1));
        assert!(!scaled.contains(2, 1));
    }
}
