//! GIMP Palette (`.gpl`) import.
//!
//! Format: a `GIMP Palette` header, optional `Name:` / `Columns:` /
//! `Channels:` (RGB or RGBA) lines, `#` comments, then one swatch per line:
//! `r g b [name]` (or `r g b a [name]` when `Channels: RGBA`). Swatch names
//! are read but not modelled: [`pixel_core::palette::Palette`] stores colors
//! only.
//!
//! Parsing is validate-then-return: no partial palette escapes on error, and
//! the 32-color cap is enforced here with a readable message.

use pixel_core::palette::{MAX_PALETTE_COLORS, MAX_PALETTE_COLUMNS, MAX_PALETTE_NAME_BYTES};
use pixel_core::Color;

use crate::error::{PxprojError, Result};

/// Parsed `.gpl` palette with optional GIMP metadata.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GplPalette {
    /// `Name:` value, trimmed; empty names become `None`.
    pub name: Option<String>,
    /// `Columns:` value in `1..=32`; other values are ignored.
    pub columns: Option<u8>,
    /// Swatches in file order.
    pub colors: Vec<Color>,
}

/// Parse a GIMP palette into colors only.
pub fn parse_gpl(text: &str) -> Result<Vec<Color>> {
    Ok(parse_gpl_with_meta(text)?.colors)
}

/// Parse a GIMP palette with `Name:` / `Columns:` metadata.
pub fn parse_gpl_with_meta(text: &str) -> Result<GplPalette> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut lines = text.lines();

    let header = loop {
        match lines.next() {
            Some(line) if line.trim().is_empty() => continue,
            Some(line) => break line.trim(),
            None => return Err(PxprojError::invalid_argument("empty .gpl file")),
        }
    };
    if header != "GIMP Palette" {
        return Err(PxprojError::invalid_argument(
            "not a GIMP palette: first line must be `GIMP Palette`",
        ));
    }

    let mut has_alpha = false;
    let mut name = None;
    let mut columns = None;
    let mut colors = Vec::new();

    for (offset, raw) in lines.enumerate() {
        let line_no = offset + 2;
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some((key, value)) = line.split_once(':') {
            let key = key.trim();
            // `r g b name:with-colon` is a swatch, not a header field.
            if !key.chars().any(char::is_whitespace) {
                match key.to_ascii_lowercase().as_str() {
                    "name" => {
                        let trimmed = value.trim();
                        if !trimmed.is_empty()
                            && trimmed.len() <= MAX_PALETTE_NAME_BYTES
                            && !trimmed.chars().any(char::is_control)
                        {
                            name = Some(trimmed.to_string());
                        }
                        continue;
                    }
                    "columns" => {
                        if let Ok(parsed) = value.trim().parse::<u8>() {
                            if (1..=MAX_PALETTE_COLUMNS).contains(&parsed) {
                                columns = Some(parsed);
                            }
                        }
                        continue;
                    }
                    "channels" => {
                        let value = value.trim().to_ascii_uppercase();
                        match value.as_str() {
                            "RGB" => has_alpha = false,
                            "RGBA" => has_alpha = true,
                            _ => {
                                return Err(invalid(
                                    line_no,
                                    format!(
                                        "unsupported Channels `{value}` (expected RGB or RGBA)"
                                    ),
                                ))
                            }
                        }
                        continue;
                    }
                    _ => return Err(invalid(line_no, format!("unknown header field `{key}`"))),
                }
            }
        }

        let mut parts = line.split_whitespace();
        let r = channel(parts.next(), line_no)?;
        let g = channel(parts.next(), line_no)?;
        let b = channel(parts.next(), line_no)?;
        let a = if has_alpha {
            channel(parts.next(), line_no)?
        } else {
            255
        };
        // Remaining tokens are the swatch name; ignored by the model.
        colors.push(Color::rgba(r, g, b, a));
    }

    if colors.is_empty() {
        return Err(PxprojError::invalid_argument("palette contains no colors"));
    }
    if colors.len() > MAX_PALETTE_COLORS {
        return Err(PxprojError::invalid_argument(format!(
            "palette has {} colors, max {MAX_PALETTE_COLORS}",
            colors.len()
        )));
    }
    Ok(GplPalette {
        name,
        columns,
        colors,
    })
}

fn invalid(line_no: usize, message: impl std::fmt::Display) -> PxprojError {
    PxprojError::invalid_argument(format!("line {line_no}: {message}"))
}

fn channel(token: Option<&str>, line_no: usize) -> Result<u8> {
    let Some(token) = token else {
        return Err(invalid(line_no, "expected `r g b` channels"));
    };
    let value: u16 = token
        .parse()
        .map_err(|_| invalid(line_no, format!("`{token}` is not a channel value")))?;
    u8::try_from(value).map_err(|_| invalid(line_no, format!("channel `{value}` outside 0..=255")))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use super::*;

    #[test]
    fn keeps_valid_name_and_columns_metadata() {
        let parsed = parse_gpl_with_meta(
            "GIMP Palette
Name: Demo
Columns: 8
#
255 0 0 Red
",
        )
        .unwrap();
        assert_eq!(parsed.name.as_deref(), Some("Demo"));
        assert_eq!(parsed.columns, Some(8));
        assert_eq!(parsed.colors.len(), 1);
    }

    #[test]
    fn ignores_oversized_or_invalid_metadata() {
        let long = "x".repeat(129);
        let text = format!(
            "GIMP Palette
Name: {long}
Columns: 33
#
255 0 0 Red
"
        );
        let parsed = parse_gpl_with_meta(&text).unwrap();
        assert_eq!(parsed.name, None);
        assert_eq!(parsed.columns, None);
        assert_eq!(parsed.colors.len(), 1, "valid colors must still import");
    }

    #[test]
    fn parses_rgb_with_comments_and_crlf() {
        let text = "GIMP Palette\r\n\
                    Name: Demo\r\n\
                    Columns: 8\r\n\
                    #\r\n\
                    # a comment\r\n\
                    255 0 0 Red\r\n\
                    0 255 0  Green with spaces\r\n";
        let colors = parse_gpl(text).unwrap();
        assert_eq!(colors, vec![Color::rgb(255, 0, 0), Color::rgb(0, 255, 0)]);
    }

    #[test]
    fn parses_rgba_when_declared() {
        let text = "GIMP Palette\nChannels: RGBA\n1 2 3 4 Transparent\n";
        assert_eq!(parse_gpl(text).unwrap(), vec![Color::rgba(1, 2, 3, 4)]);
    }

    #[test]
    fn strips_a_utf8_bom() {
        let text = "\u{feff}GIMP Palette\n1 2 3\n";
        assert_eq!(parse_gpl(text).unwrap(), vec![Color::rgb(1, 2, 3)]);
    }

    #[test]
    fn rejects_a_missing_header() {
        assert!(parse_gpl("# note\n1 2 3\n").is_err());
        assert!(parse_gpl("").is_err());
    }

    #[test]
    fn rejects_bad_channels_with_a_line_number() {
        let error = parse_gpl("GIMP Palette\n1 2 300\n")
            .unwrap_err()
            .to_string();
        assert!(error.contains("line 2"), "{error}");
        assert!(error.contains("300"), "{error}");

        let error = parse_gpl("GIMP Palette\n1 2\n").unwrap_err().to_string();
        assert!(error.contains("line 2"), "{error}");
    }

    #[test]
    fn rejects_more_than_32_colors() {
        let mut text = String::from("GIMP Palette\n");
        for i in 0..33 {
            text.push_str(&format!("0 0 {i}\n"));
        }
        let error = parse_gpl(&text).unwrap_err().to_string();
        assert!(error.contains("33 colors"), "{error}");
    }

    #[test]
    fn rejects_an_empty_palette() {
        let error = parse_gpl("GIMP Palette\n#\n").unwrap_err().to_string();
        assert!(error.contains("no colors"), "{error}");
    }
}
