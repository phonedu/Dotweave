//! Palette (color swatches). Palettes are swatch lists, not indexed color.

use crate::color::Color;
use crate::error::Error;

/// Maximum number of color swatches in a palette.
pub const MAX_PALETTE_COLORS: usize = 32;
/// Longest palette name kept from a `.gpl`/`palette.json`.
pub const MAX_PALETTE_NAME_BYTES: usize = 128;
/// Largest GIMP palette column count accepted.
pub const MAX_PALETTE_COLUMNS: u8 = 32;

/// The fixed, deterministic default 16-color palette used by
/// [`Document::default`](crate::document::Document::default).
///
/// Index `0` is fully transparent; the remaining entries are opaque swatches
/// suitable for a small sprite workflow. The exact values are part of the
/// documented contract so that default documents hash deterministically.
pub fn default_palette() -> Vec<Color> {
    vec![
        Color::rgba(0x00, 0x00, 0x00, 0x00), // transparent
        Color::rgba(0xff, 0xff, 0xff, 0xff), // white
        Color::rgba(0x00, 0x00, 0x00, 0xff), // black
        Color::rgba(0x80, 0x80, 0x80, 0xff), // gray
        Color::rgba(0x8a, 0x2b, 0x2b, 0xff), // dark red
        Color::rgba(0xff, 0x00, 0x00, 0xff), // red
        Color::rgba(0xff, 0x80, 0x00, 0xff), // orange
        Color::rgba(0xff, 0xff, 0x00, 0xff), // yellow
        Color::rgba(0x00, 0x80, 0x00, 0xff), // green
        Color::rgba(0x00, 0xff, 0x00, 0xff), // bright green
        Color::rgba(0x00, 0x80, 0x80, 0xff), // teal
        Color::rgba(0x00, 0xff, 0xff, 0xff), // cyan
        Color::rgba(0x00, 0x00, 0x80, 0xff), // navy
        Color::rgba(0x00, 0x00, 0xff, 0xff), // blue
        Color::rgba(0x80, 0x00, 0x80, 0xff), // purple
        Color::rgba(0xff, 0x00, 0xff, 0xff), // magenta
    ]
}

/// A list of color swatches. Changing a swatch never remaps existing pixels
/// (palettes are swatch lists, not indexed color).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Palette {
    colors: Vec<Color>,
    name: Option<String>,
    columns: Option<u8>,
}

impl Palette {
    /// Validate and construct a palette. More than
    /// [`MAX_PALETTE_COLORS`] colors yields [`Error::InvalidArgument`].
    pub fn new(colors: Vec<Color>) -> Result<Self, Error> {
        if colors.len() > MAX_PALETTE_COLORS {
            return Err(Error::InvalidArgument(format!(
                "palette has {} colors, max {}",
                colors.len(),
                MAX_PALETTE_COLORS
            )));
        }
        Ok(Palette {
            colors,
            name: None,
            columns: None,
        })
    }

    /// Validate and construct a palette with optional `.gpl` metadata.
    pub fn with_meta(
        colors: Vec<Color>,
        name: Option<String>,
        columns: Option<u8>,
    ) -> Result<Self, Error> {
        let mut palette = Palette::new(colors)?;
        palette.set_meta(name, columns)?;
        Ok(palette)
    }

    /// Optional palette name from `.gpl` / `palette.json`.
    pub fn name(&self) -> Option<&str> {
        self.name.as_deref()
    }

    /// Optional GIMP column count (1..=32).
    pub fn columns(&self) -> Option<u8> {
        self.columns
    }

    /// Set/clear `.gpl` metadata. Empty names become `None`.
    pub fn set_meta(&mut self, name: Option<String>, columns: Option<u8>) -> Result<(), Error> {
        let name = name.and_then(|name| {
            let trimmed = name.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        });
        if let Some(name) = &name {
            if name.len() > MAX_PALETTE_NAME_BYTES {
                return Err(Error::InvalidArgument(format!(
                    "palette name is longer than {MAX_PALETTE_NAME_BYTES} bytes"
                )));
            }
            if name.chars().any(char::is_control) {
                return Err(Error::InvalidArgument(
                    "palette name must not contain control characters".to_string(),
                ));
            }
        }
        if let Some(columns) = columns {
            if !(1..=MAX_PALETTE_COLUMNS).contains(&columns) {
                return Err(Error::InvalidArgument(format!(
                    "palette columns {columns} out of range (1..={MAX_PALETTE_COLUMNS})"
                )));
            }
        }
        self.name = name;
        self.columns = columns;
        Ok(())
    }

    /// An empty palette (valid, zero swatches).
    pub fn empty() -> Self {
        Palette {
            colors: Vec::new(),
            name: None,
            columns: None,
        }
    }

    /// Swatches in document order.
    pub fn colors(&self) -> &[Color] {
        &self.colors
    }

    /// Number of swatches.
    pub fn len(&self) -> usize {
        self.colors.len()
    }

    /// True when there are no swatches.
    pub fn is_empty(&self) -> bool {
        self.colors.is_empty()
    }

    /// Swatch at `index`, if any.
    pub fn get(&self, index: usize) -> Option<Color> {
        self.colors.get(index).copied()
    }

    /// Set an existing swatch, or append when `index == len` (under the cap).
    /// Any other `index` returns [`Error::OutOfBounds`], matching the
    /// `palette_set` command semantics in the spec
    pub fn set(&mut self, index: usize, color: Color) -> Result<(), Error> {
        if index < self.colors.len() {
            self.colors[index] = color;
            Ok(())
        } else if index == self.colors.len() {
            if self.colors.len() >= MAX_PALETTE_COLORS {
                return Err(Error::OutOfBounds(format!(
                    "palette full at {} colors",
                    MAX_PALETTE_COLORS
                )));
            }
            self.colors.push(color);
            Ok(())
        } else {
            Err(Error::OutOfBounds(format!(
                "palette index {} out of range (len {})",
                index,
                self.colors.len()
            )))
        }
    }

    /// Insert a swatch at `index` (`0..=len`). A full palette is rejected.
    pub fn insert(&mut self, index: usize, color: Color) -> Result<(), Error> {
        if self.colors.len() >= MAX_PALETTE_COLORS {
            return Err(Error::OutOfBounds(format!(
                "palette full at {} colors",
                MAX_PALETTE_COLORS
            )));
        }
        if index > self.colors.len() {
            return Err(Error::OutOfBounds(format!(
                "palette index {} out of range (len {})",
                index,
                self.colors.len()
            )));
        }
        self.colors.insert(index, color);
        Ok(())
    }

    /// Remove and return the swatch at `index`.
    pub fn remove(&mut self, index: usize) -> Result<Color, Error> {
        if index >= self.colors.len() {
            return Err(Error::OutOfBounds(format!(
                "palette index {} out of range (len {})",
                index,
                self.colors.len()
            )));
        }
        Ok(self.colors.remove(index))
    }

    /// Move the swatch at `from` to final position `to`.
    pub fn move_to(&mut self, from: usize, to: usize) -> Result<(), Error> {
        let len = self.colors.len();
        if from >= len || to >= len {
            return Err(Error::OutOfBounds(format!(
                "palette move {from}->{to} out of range (len {len})"
            )));
        }
        if from == to {
            return Ok(());
        }
        let color = self.colors.remove(from);
        self.colors.insert(to, color);
        Ok(())
    }

    /// Replace every swatch. Validation happens before mutation, so a rejected
    /// palette leaves the current one untouched.
    pub fn replace(&mut self, colors: Vec<Color>) -> Result<(), Error> {
        let next = Palette::new(colors)?;
        *self = next;
        Ok(())
    }
}

impl Default for Palette {
    fn default() -> Self {
        Palette {
            colors: default_palette(),
            name: None,
            columns: None,
        }
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use super::*;

    #[test]
    fn rejects_more_than_32_colors() {
        let colors: Vec<Color> = (0..33).map(|i| Color::rgba(i as u8, 0, 0, 255)).collect();
        assert!(matches!(
            Palette::new(colors),
            Err(Error::InvalidArgument(_))
        ));
    }

    #[test]
    fn accepts_exactly_32_colors() {
        let colors: Vec<Color> = (0..32).map(|i| Color::rgba(i as u8, 0, 0, 255)).collect();
        assert!(Palette::new(colors).is_ok());
    }

    #[test]
    fn default_palette_has_16_known_colors() {
        let p = Palette::default();
        assert_eq!(p.len(), 16);
        assert_eq!(p.get(0), Some(Color::rgba(0x00, 0x00, 0x00, 0x00)));
        assert_eq!(p.get(1), Some(Color::rgba(0xff, 0xff, 0xff, 0xff)));
        assert_eq!(p.get(2), Some(Color::rgba(0x00, 0x00, 0x00, 0xff)));
        assert_eq!(p.get(15), Some(Color::rgba(0xff, 0x00, 0xff, 0xff)));
    }

    #[test]
    fn insert_remove_and_move_keep_order() {
        let mut p = Palette::new(vec![
            Color::rgb(1, 0, 0),
            Color::rgb(2, 0, 0),
            Color::rgb(3, 0, 0),
        ])
        .unwrap();

        p.insert(1, Color::rgb(9, 0, 0)).unwrap();
        assert_eq!(
            p.colors(),
            &[
                Color::rgb(1, 0, 0),
                Color::rgb(9, 0, 0),
                Color::rgb(2, 0, 0),
                Color::rgb(3, 0, 0)
            ]
        );

        assert_eq!(p.remove(1).unwrap(), Color::rgb(9, 0, 0));
        assert_eq!(p.len(), 3);

        p.move_to(0, 2).unwrap();
        assert_eq!(
            p.colors(),
            &[
                Color::rgb(2, 0, 0),
                Color::rgb(3, 0, 0),
                Color::rgb(1, 0, 0)
            ]
        );
        p.move_to(2, 0).unwrap();
        assert_eq!(p.get(0), Some(Color::rgb(1, 0, 0)));
    }

    #[test]
    fn palette_ops_reject_out_of_range_and_full() {
        let mut p = Palette::empty();
        assert!(matches!(
            p.insert(1, Color::rgb(1, 2, 3)),
            Err(Error::OutOfBounds(_))
        ));
        assert!(matches!(p.remove(0), Err(Error::OutOfBounds(_))));

        let colors: Vec<Color> = (0..MAX_PALETTE_COLORS)
            .map(|i| Color::rgba(i as u8, 0, 0, 255))
            .collect();
        let mut full = Palette::new(colors).unwrap();
        assert!(matches!(
            full.insert(0, Color::rgb(1, 2, 3)),
            Err(Error::OutOfBounds(_))
        ));
    }

    #[test]
    fn replace_is_validate_then_apply() {
        let mut p = Palette::new(vec![Color::rgb(1, 2, 3)]).unwrap();
        let too_many: Vec<Color> = (0..=MAX_PALETTE_COLORS)
            .map(|i| Color::rgba(i as u8, 0, 0, 255))
            .collect();
        assert!(p.replace(too_many).is_err());
        assert_eq!(p.colors(), &[Color::rgb(1, 2, 3)]);

        p.replace(vec![Color::rgb(4, 5, 6), Color::rgb(7, 8, 9)])
            .unwrap();
        assert_eq!(p.len(), 2);
    }

    #[test]
    fn set_updates_appends_and_rejects_oob() {
        let mut p = Palette::new(vec![Color::rgb(1, 2, 3)]).unwrap();
        assert!(p.set(0, Color::rgb(9, 9, 9)).is_ok());
        assert_eq!(p.get(0), Some(Color::rgb(9, 9, 9)));
        assert!(p.set(1, Color::rgb(4, 5, 6)).is_ok());
        assert_eq!(p.len(), 2);
        assert!(matches!(
            p.set(99, Color::rgb(0, 0, 0)),
            Err(Error::OutOfBounds(_))
        ));
    }
}
