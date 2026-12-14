//! Tightly-packed RGBA8 pixel buffer.

use std::sync::Arc;

use crate::color::Color;
use crate::error::Error;
use crate::geom::{IRect, IVec2};

/// Largest side a cel image may have.
///
/// Cels grow when you paint outside them (Aseprite model), so the bound is a
/// memory guard rather than a design limit.
pub const MAX_CEL_DIM: u32 = 1024;

/// Largest total pixel count a cel image may have (4 MiB of RGBA).
pub const MAX_CEL_PIXELS: u32 = 1024 * 1024;

/// A tightly-packed RGBA8 pixel buffer. The invariant is
/// `data.len == width * height * 4`; construction validates this and never
/// panics on oversized dimensions.
///
/// The payload is behind an `Arc`: cloning an image is O(1), and the first
/// write after a clone copies the buffer (`Arc::make_mut`). Undo/redo snapshots
/// and `Document::clone` therefore share untouched pixels instead of copying
/// tens of MiB per operation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Image {
    width: u32,
    height: u32,
    data: Arc<Vec<u8>>,
}

impl Image {
    /// Validate dimensions and payload length. `data` must hold exactly
    /// `width * height * 4` bytes in RGBA order, otherwise
    /// [`Error::InvalidArgument`] is returned.
    pub fn new(width: u32, height: u32, data: Vec<u8>) -> Result<Self, Error> {
        let expected = Self::len_bytes(width, height)?;
        if data.len() != expected {
            return Err(Error::InvalidArgument(format!(
                "image data length {} != expected {} ({}x{}x4)",
                data.len(),
                expected,
                width,
                height
            )));
        }
        Ok(Image {
            width,
            height,
            data: Arc::new(data),
        })
    }

    /// A fully transparent image of the given size.
    pub fn transparent(width: u32, height: u32) -> Result<Self, Error> {
        let len = Self::len_bytes(width, height)?;
        Ok(Image {
            width,
            height,
            data: Arc::new(vec![0; len]),
        })
    }

    /// A solid image filled with `color`.
    pub fn filled(width: u32, height: u32, color: Color) -> Result<Self, Error> {
        let len = Self::len_bytes(width, height)?;
        let pixels = len / 4;
        let mut data = Vec::with_capacity(len);
        for _ in 0..pixels {
            data.extend_from_slice(&[color.r, color.g, color.b, color.a]);
        }
        Ok(Image {
            width,
            height,
            data: Arc::new(data),
        })
    }

    /// Internal infallible constructor for trusted callers (e.g. the default
    /// document) that already guarantee the payload length.
    pub(crate) fn new_unchecked(width: u32, height: u32, data: Vec<u8>) -> Self {
        Image {
            width,
            height,
            data: Arc::new(data),
        }
    }

    /// Image width in pixels.
    pub fn width(&self) -> u32 {
        self.width
    }

    /// Image height in pixels.
    pub fn height(&self) -> u32 {
        self.height
    }

    /// Raw RGBA8 payload (`width * height * 4` bytes).
    pub fn data(&self) -> &[u8] {
        self.data.as_slice()
    }

    /// True when the image has zero pixels (never produced by validated
    /// constructors, kept for completeness).
    pub fn is_empty(&self) -> bool {
        self.data.is_empty()
    }

    /// Read the pixel at `(x, y)`, or `None` when out of bounds.
    pub fn get_pixel(&self, x: u32, y: u32) -> Option<Color> {
        let idx = self.pixel_index(x, y)?;
        Some(Color {
            r: self.data[idx],
            g: self.data[idx + 1],
            b: self.data[idx + 2],
            a: self.data[idx + 3],
        })
    }

    /// Write the pixel at `(x, y)`, or return [`Error::OutOfBounds`].
    pub fn set_pixel(&mut self, x: u32, y: u32, color: Color) -> Result<(), Error> {
        let idx = self.pixel_index(x, y).ok_or_else(|| {
            Error::OutOfBounds(format!(
                "pixel ({}, {}) outside {}x{}",
                x, y, self.width, self.height
            ))
        })?;
        let data = Arc::make_mut(&mut self.data);
        data[idx] = color.r;
        data[idx + 1] = color.g;
        data[idx + 2] = color.b;
        data[idx + 3] = color.a;
        Ok(())
    }

    /// Copy a region of tightly-packed RGBA bytes into the image.
    ///
    /// `(x, y)` is the top-left corner; `rgba` must hold exactly
    /// `width * height * 4` bytes, otherwise [`Error::InvalidArgument`] is
    /// returned. The region must lie fully within the image, otherwise
    /// [`Error::OutOfBounds`] is returned.
    pub fn write_region(
        &mut self,
        x: u32,
        y: u32,
        width: u32,
        height: u32,
        rgba: &[u8],
    ) -> Result<(), Error> {
        self.validate_region(x, y, width, height)?;
        let expected = (width as usize)
            .checked_mul(height as usize)
            .and_then(|v| v.checked_mul(4))
            .ok_or_else(|| {
                Error::InvalidArgument(format!("region {}x{} overflows byte length", width, height))
            })?;
        if rgba.len() != expected {
            return Err(Error::InvalidArgument(format!(
                "region data length {} != expected {} ({}x{}x4)",
                rgba.len(),
                expected,
                width,
                height
            )));
        }
        let data = Arc::make_mut(&mut self.data);
        for row in 0..height as usize {
            let src = row * width as usize * 4;
            let dst = ((y as usize + row) * self.width as usize + x as usize) * 4;
            let len = width as usize * 4;
            data[dst..dst + len].copy_from_slice(&rgba[src..src + len]);
        }
        Ok(())
    }

    /// Copy `src` into this image with its top-left at `(dx, dy)`, clipping to
    /// this image's bounds.
    ///
    /// Used when a cel image is re-framed: the old pixels are blitted into the
    /// larger buffer at their new relative position.
    pub fn blit(&mut self, src: &Image, dx: i32, dy: i32) {
        let x0 = dx.max(0);
        let y0 = dy.max(0);
        let x1 = (dx as i64 + src.width as i64).min(self.width as i64) as i32;
        let y1 = (dy as i64 + src.height as i64).min(self.height as i64) as i32;
        if x1 <= x0 || y1 <= y0 {
            return;
        }
        let width = (x1 - x0) as usize;
        let src_data = src.data.as_slice();
        let data = Arc::make_mut(&mut self.data);
        for y in y0..y1 {
            let sy = (y - dy) as usize;
            let sx = (x0 - dx) as usize;
            let src_off = (sy * src.width as usize + sx) * 4;
            let dst_off = (y as usize * self.width as usize + x0 as usize) * 4;
            data[dst_off..dst_off + width * 4]
                .copy_from_slice(&src_data[src_off..src_off + width * 4]);
        }
    }

    /// Fill a region with a solid color.    ///
    /// The region must lie fully within the image, otherwise
    /// [`Error::OutOfBounds`] is returned.
    pub fn fill_region(
        &mut self,
        x: u32,
        y: u32,
        width: u32,
        height: u32,
        color: Color,
    ) -> Result<(), Error> {
        self.validate_region(x, y, width, height)?;
        let data = Arc::make_mut(&mut self.data);
        for row in 0..height as usize {
            let start = ((y as usize + row) * self.width as usize + x as usize) * 4;
            for px in 0..width as usize {
                let i = start + px * 4;
                data[i] = color.r;
                data[i + 1] = color.g;
                data[i + 2] = color.b;
                data[i + 3] = color.a;
            }
        }
        Ok(())
    }

    /// Read a region of tightly-packed RGBA bytes from the image.
    ///
    /// The region must lie fully within the image, otherwise
    /// [`Error::OutOfBounds`] is returned.
    pub fn read_region(&self, x: u32, y: u32, width: u32, height: u32) -> Result<Vec<u8>, Error> {
        self.validate_region(x, y, width, height)?;
        let mut out = Vec::with_capacity(width as usize * height as usize * 4);
        for row in 0..height as usize {
            let start = ((y as usize + row) * self.width as usize + x as usize) * 4;
            out.extend_from_slice(&self.data[start..start + width as usize * 4]);
        }
        Ok(out)
    }

    fn validate_region(&self, x: u32, y: u32, width: u32, height: u32) -> Result<(), Error> {
        let x_end = x
            .checked_add(width)
            .ok_or_else(|| Error::OutOfBounds("region x overflow".to_string()))?;
        let y_end = y
            .checked_add(height)
            .ok_or_else(|| Error::OutOfBounds("region y overflow".to_string()))?;
        if x_end > self.width || y_end > self.height {
            return Err(Error::OutOfBounds(format!(
                "region ({}..{}, {}..{}) outside {}x{}",
                x, x_end, y, y_end, self.width, self.height
            )));
        }
        Ok(())
    }

    fn pixel_index(&self, x: u32, y: u32) -> Option<usize> {
        if x >= self.width || y >= self.height {
            return None;
        }
        Some((y as usize * self.width as usize + x as usize) * 4)
    }

    fn len_bytes(width: u32, height: u32) -> Result<usize, Error> {
        (width as usize)
            .checked_mul(height as usize)
            .and_then(|v| v.checked_mul(4))
            .ok_or_else(|| {
                Error::InvalidArgument(format!(
                    "image dimensions {}x{} overflow byte length",
                    width, height
                ))
            })
    }
}

/// Expand `(image, offset)` so it also covers `need` (a rectangle in canvas
/// coordinates), keeping existing pixels at the same canvas position.
///
/// Returns `Ok(None)` when the image already covers `need`. The new image's
/// origin is the union's top-left, and `offset` is updated to match — so the
/// caller only has to replace both values.
///
/// This is what lets cels behave like Aseprite's: painting outside a moved cel
/// grows the cel instead of silently dropping the pixels.
pub fn grown_to_cover(
    image: &Image,
    offset: IVec2,
    need: IRect,
) -> Result<Option<(Image, IVec2)>, Error> {
    let cur_x = offset.x as i64;
    let cur_y = offset.y as i64;
    let cur_right = cur_x + image.width() as i64;
    let cur_bottom = cur_y + image.height() as i64;

    let need_x = need.x as i64;
    let need_y = need.y as i64;
    let need_right = need_x + need.width as i64;
    let need_bottom = need_y + need.height as i64;

    let x0 = cur_x.min(need_x);
    let y0 = cur_y.min(need_y);
    let x1 = cur_right.max(need_right);
    let y1 = cur_bottom.max(need_bottom);

    if x0 == cur_x && y0 == cur_y && x1 == cur_right && y1 == cur_bottom {
        return Ok(None);
    }

    let width = u32::try_from(x1 - x0)
        .map_err(|_| Error::OutOfBounds(format!("cel width {} too large", x1 - x0)))?;
    let height = u32::try_from(y1 - y0)
        .map_err(|_| Error::OutOfBounds(format!("cel height {} too large", y1 - y0)))?;
    if width > MAX_CEL_DIM || height > MAX_CEL_DIM {
        return Err(Error::OutOfBounds(format!(
            "cel image {width}x{height} exceeds the {MAX_CEL_DIM}px limit"
        )));
    }
    if width.saturating_mul(height) > MAX_CEL_PIXELS {
        return Err(Error::OutOfBounds(format!(
            "cel image {width}x{height} exceeds the {MAX_CEL_PIXELS}px limit"
        )));
    }

    let mut grown = Image::transparent(width, height)?;
    let dx = i32::try_from(cur_x - x0)
        .map_err(|_| Error::OutOfBounds("cel origin out of range".to_string()))?;
    let dy = i32::try_from(cur_y - y0)
        .map_err(|_| Error::OutOfBounds("cel origin out of range".to_string()))?;
    grown.blit(image, dx, dy);
    let origin_x =
        i32::try_from(x0).map_err(|_| Error::OutOfBounds("cel origin out of range".to_string()))?;
    let origin_y =
        i32::try_from(y0).map_err(|_| Error::OutOfBounds("cel origin out of range".to_string()))?;
    Ok(Some((grown, IVec2::new(origin_x, origin_y))))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use super::*;

    #[test]
    fn rejects_wrong_payload_length() {
        assert!(matches!(
            Image::new(2, 2, vec![0u8; 15]),
            Err(Error::InvalidArgument(_))
        ));
        assert!(Image::new(2, 2, vec![0u8; 16]).is_ok());
    }

    #[test]
    fn pixel_get_set_roundtrip_and_bounds() {
        let mut img = Image::transparent(2, 2).unwrap();
        assert!(img.set_pixel(2, 0, Color::rgb(1, 2, 3)).is_err());
        assert!(img.set_pixel(0, 0, Color::rgb(1, 2, 3)).is_ok());
        assert_eq!(img.get_pixel(0, 0), Some(Color::rgb(1, 2, 3)));
        assert_eq!(img.get_pixel(2, 0), None);
    }

    #[test]
    fn transparent_image_is_zeroed() {
        let img = Image::transparent(4, 4).unwrap();
        assert_eq!(img.data().len(), 64);
        assert!(img.data().iter().all(|&b| b == 0));
    }

    #[test]
    fn clone_shares_pixels_until_one_side_writes() {
        let mut base = Image::filled(2, 2, Color::rgb(1, 2, 3)).unwrap();
        base.set_pixel(0, 0, Color::rgb(9, 9, 9)).unwrap();

        // Each case starts from a fresh clone pair: the previous case already
        // split the buffer, so reusing it would not exercise COW.
        let mut a = base.clone();
        let b = base.clone();
        a.set_pixel(1, 0, Color::rgb(4, 5, 6)).unwrap();
        assert_eq!(b.get_pixel(1, 0), Some(Color::rgb(1, 2, 3)));

        let mut a = base.clone();
        let b = base.clone();
        a.write_region(1, 1, 1, 1, &[10, 11, 12, 255]).unwrap();
        assert_eq!(b.get_pixel(1, 1), Some(Color::rgb(1, 2, 3)));
        assert_eq!(a.get_pixel(1, 1), Some(Color::rgb(10, 11, 12)));

        let mut a = base.clone();
        let b = base.clone();
        a.fill_region(0, 1, 2, 1, Color::rgb(7, 7, 7)).unwrap();
        assert_eq!(b.get_pixel(0, 1), Some(Color::rgb(1, 2, 3)));

        // blit source and destination share one Arc here; make_mut must copy
        // before reading the source buffer.
        let mut a = base.clone();
        let b = base.clone();
        a.blit(&b, 1, 1);
        assert_eq!(b.get_pixel(1, 1), Some(Color::rgb(1, 2, 3)));
        assert_eq!(a.get_pixel(1, 1), Some(Color::rgb(9, 9, 9)));
    }

    #[test]
    fn region_read_write_roundtrip_and_bounds() {
        let mut img = Image::transparent(4, 4).unwrap();
        let rgba = vec![1u8, 2, 3, 4, 5, 6, 7, 8];
        img.write_region(1, 1, 2, 1, &rgba).unwrap();
        assert_eq!(img.read_region(1, 1, 2, 1).unwrap(), rgba);
        assert_eq!(img.get_pixel(1, 1), Some(Color::rgba(1, 2, 3, 4)));
        assert_eq!(img.get_pixel(2, 1), Some(Color::rgba(5, 6, 7, 8)));
        assert_eq!(img.get_pixel(3, 1), Some(Color::TRANSPARENT));

        // out-of-bounds region
        assert!(matches!(
            img.write_region(3, 1, 2, 1, &rgba),
            Err(Error::OutOfBounds(_))
        ));
        assert!(matches!(
            img.read_region(0, 3, 4, 2),
            Err(Error::OutOfBounds(_))
        ));
        // wrong payload length
        assert!(matches!(
            img.write_region(0, 0, 2, 2, &[0u8; 15]),
            Err(Error::InvalidArgument(_))
        ));
    }

    #[test]
    fn fill_region_writes_solid_color() {
        let mut img = Image::transparent(4, 4).unwrap();
        img.fill_region(0, 0, 2, 2, Color::rgb(9, 8, 7)).unwrap();
        assert_eq!(img.get_pixel(0, 0), Some(Color::rgb(9, 8, 7)));
        assert_eq!(img.get_pixel(1, 1), Some(Color::rgb(9, 8, 7)));
        assert_eq!(img.get_pixel(2, 2), Some(Color::TRANSPARENT));
    }

    #[test]
    fn blit_places_source_at_offset_and_clips() {
        let mut dst = Image::transparent(4, 4).unwrap();
        let mut src = Image::transparent(2, 2).unwrap();
        src.set_pixel(0, 0, Color::rgb(1, 1, 1)).unwrap();
        src.set_pixel(1, 1, Color::rgb(2, 2, 2)).unwrap();

        dst.blit(&src, 1, 2);
        assert_eq!(dst.get_pixel(1, 2), Some(Color::rgb(1, 1, 1)));
        assert_eq!(dst.get_pixel(2, 3), Some(Color::rgb(2, 2, 2)));

        // Partially outside: only the overlapping part lands.
        let mut edge = Image::transparent(4, 4).unwrap();
        edge.blit(&src, 3, 3);
        assert_eq!(edge.get_pixel(3, 3), Some(Color::rgb(1, 1, 1)));
        assert_eq!(edge.get_pixel(0, 0), Some(Color::TRANSPARENT));
        // src(1,1) would land at (4,4), outside -> dropped.
        assert_eq!(edge.get_pixel(3, 3), Some(Color::rgb(1, 1, 1)));

        // Fully outside: no-op.
        let mut none = Image::transparent(2, 2).unwrap();
        none.blit(&src, 9, 9);
        assert_eq!(none.get_pixel(0, 0), Some(Color::TRANSPARENT));
    }

    #[test]
    fn grown_to_cover_returns_none_when_already_covered() {
        let img = Image::transparent(4, 4).unwrap();
        let need = IRect::new(1, 1, 2, 2);
        assert_eq!(grown_to_cover(&img, IVec2::ZERO, need).unwrap(), None);
    }

    #[test]
    fn grown_to_cover_keeps_pixels_at_the_same_canvas_position() {
        let mut img = Image::transparent(4, 4).unwrap();
        img.set_pixel(1, 1, Color::rgb(7, 7, 7)).unwrap();

        // Image sits at (0,0) 4x4; grow upwards/leftwards to cover (-2,-1,4,4).
        let need = IRect::new(-2, -1, 4, 4);
        let (grown, origin) = grown_to_cover(&img, IVec2::ZERO, need).unwrap().unwrap();

        assert_eq!(origin, IVec2::new(-2, -1));
        assert_eq!((grown.width(), grown.height()), (6, 5));
        // The old pixel (1,1) in canvas space is now at image (3, 2).
        assert_eq!(grown.get_pixel(3, 2), Some(Color::rgb(7, 7, 7)));
        // Everything else is transparent.
        assert_eq!(grown.get_pixel(0, 0), Some(Color::TRANSPARENT));
    }

    #[test]
    fn grown_to_cover_respects_the_size_limit() {
        let img = Image::transparent(4, 4).unwrap();
        let huge = IRect::new(0, 0, MAX_CEL_DIM + 10, 1);
        assert!(matches!(
            grown_to_cover(&img, IVec2::ZERO, huge),
            Err(Error::OutOfBounds(_))
        ));
    }
}
