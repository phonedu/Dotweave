//! Serde models for the `.pxproj` `manifest.json` and `palette.json`.
//!
//! Field names and shapes follow `docs/ARCHITECTURE.md` and `docs/FORMAT.md`.
//! Layer order in `layers` is bottom-to-top; `frames` is in document
//! order; each cel's `image` is the ZIP entry path of its canvas-sized RGBA8
//! PNG.

use pixel_core::Color;
use serde::de::{self, Deserialize, Deserializer, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Number};

use crate::error::PxprojError;

/// Current manifest schema version written by this build.
///
/// The public baseline is schema version 10, frozen for the 0.1.0 release.
/// Older development schemas (v1–v9) and future versions are rejected
/// explicitly; any future schema bump requires a real migration plus old-file
/// tests.
pub const SCHEMA_VERSION: u32 = 10;
/// Canonical color-mode string (only supports `rgba8`).
pub const COLOR_MODE_RGBA8: &str = "rgba8";
/// Default `backgroundColor` (opaque white): used for new documents.
pub const DEFAULT_BACKGROUND_HEX: &str = "#ffffffff";
/// ZIP entry name of the manifest.
pub const MANIFEST_ENTRY: &str = "manifest.json";
/// ZIP entry name of the palette.
pub const PALETTE_ENTRY: &str = "palette.json";
/// Directory prefix for cel PNG entries.
pub const CELS_DIR: &str = "cels";

/// Optional author/license metadata.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthorEntry {
    #[serde(default)]
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handle: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub homepage: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub license: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub copyright: Option<String>,
}

/// The top-level `manifest.json` document.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub schema_version: u32,
    pub name: String,
    pub canvas: Canvas,
    /// `#RRGGBBAA`; defaults to opaque white when omitted.
    #[serde(default = "default_background_hex")]
    pub background_color: String,
    pub color_mode: String,
    pub layers: Vec<LayerEntry>,
    pub frames: Vec<FrameEntry>,
    /// Animation tags; omitted when empty.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<TagEntry>,
    /// Author/license metadata; omitted when unset.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<AuthorEntry>,
    pub cels: Vec<CelEntry>,
    pub palette: String,
    /// Stable project identity; omitted on save when the document has none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
}

/// Canvas dimensions in pixels.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Canvas {
    pub width: u32,
    pub height: u32,
}

/// A single layer entry.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct LayerEntry {
    pub id: String,
    pub name: String,
    pub visible: bool,
    pub locked: bool,
    pub opacity: u8,
    /// Parent group id; absent means a top-level layer.
    #[serde(default)]
    pub group: Option<String>,
    /// True for a group node (no cels).
    #[serde(default, rename = "isGroup")]
    pub is_group: bool,
    /// Optional color-label index (`0..=7`); omitted when unset.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<u8>,
    /// Blend mode; omitted when normal.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blend: Option<String>,
}

/// A single frame entry.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameEntry {
    pub id: String,
    pub duration_ms: u32,
}

/// An animation tag. `from`/`to` are stable frame ids, inclusive.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct TagEntry {
    pub id: String,
    pub name: String,
    pub from: String,
    pub to: String,
    /// `#RRGGBBAA`.
    pub color: String,
    /// `forward`, `reverse`, `ping_pong`, `ping_pong_reverse`.
    pub direction: String,
}

/// A single cel entry. `offset` is `[x, y]` and `image` is the ZIP entry path.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct CelEntry {
    pub id: String,
    pub layer: String,
    pub frame: String,
    pub offset: [i32; 2],
    pub image: String,
    /// Shared link-group id; members point at the same image entry.
    #[serde(default, rename = "linkGroup")]
    pub link_group: Option<String>,
}

/// The `palette.json` document: a list of `#RRGGBBAA` swatches plus optional
/// `.gpl` metadata (`name`, `columns`).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct PaletteFile {
    pub colors: Vec<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_optional_string_lenient"
    )]
    pub name: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_optional_u8_lenient"
    )]
    pub columns: Option<u8>,
}

/// Accept a string/`null` as metadata; other JSON types become `None` so an
/// input with a stray `name` field still opens (the value stays in extras).
fn deserialize_optional_string_lenient<'de, D>(
    deserializer: D,
) -> std::result::Result<Option<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = Option::<serde_json::Value>::deserialize(deserializer)?;
    Ok(match value {
        Some(serde_json::Value::String(text)) => Some(text),
        _ => None,
    })
}

/// Accept a 0..=255 integer as columns; other JSON types become `None`.
fn deserialize_optional_u8_lenient<'de, D>(
    deserializer: D,
) -> std::result::Result<Option<u8>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = Option::<serde_json::Value>::deserialize(deserializer)?;
    Ok(match value {
        Some(serde_json::Value::Number(number)) => {
            number.as_u64().and_then(|value| u8::try_from(value).ok())
        }
        _ => None,
    })
}

fn default_background_hex() -> String {
    DEFAULT_BACKGROUND_HEX.to_string()
}

/// Format a color as `#RRGGBBAA`.
pub fn color_to_hex(color: Color) -> String {
    format!(
        "#{:02x}{:02x}{:02x}{:02x}",
        color.r, color.g, color.b, color.a
    )
}

/// Parse a `#RRGGBBAA` color. Returns an error string suitable for
/// [`PxprojError::InvalidArgument`] on malformed input.
pub fn parse_hex_color(s: &str) -> std::result::Result<Color, String> {
    let hex = s
        .strip_prefix('#')
        .ok_or_else(|| format!("color '{s}' must start with '#'"))?;
    if hex.len() != 8 {
        return Err(format!("color '{s}' must be #RRGGBBAA (8 hex digits)"));
    }
    let value = u32::from_str_radix(hex, 16)
        .map_err(|_| format!("color '{s}' is not valid hexadecimal"))?;
    Ok(Color::rgba(
        ((value >> 24) & 0xff) as u8,
        ((value >> 16) & 0xff) as u8,
        ((value >> 8) & 0xff) as u8,
        (value & 0xff) as u8,
    ))
}

/// Validate the scalar manifest fields that `pixel-core` cannot check itself:
/// schema version and color mode.
pub(crate) fn validate_manifest_header(manifest: &Manifest) -> crate::error::Result<()> {
    if manifest.schema_version != SCHEMA_VERSION {
        return Err(PxprojError::invalid_argument(format!(
            "unsupported schemaVersion {} (expected {})",
            manifest.schema_version, SCHEMA_VERSION
        )));
    }
    if manifest.color_mode != COLOR_MODE_RGBA8 {
        return Err(PxprojError::invalid_argument(format!(
            "unsupported colorMode {:?} (expected {:?})",
            manifest.color_mode, COLOR_MODE_RGBA8
        )));
    }
    if let Some(id) = &manifest.project_id {
        if !valid_project_id(id) {
            return Err(PxprojError::invalid_argument(format!(
                "invalid projectId {id:?} (must match [A-Za-z0-9_-]{{1,64}})"
            )));
        }
    }
    Ok(())
}

/// Shared project-id rule (manifest header).
fn valid_project_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// The `schemaVersion` declared by a raw manifest value.
pub(crate) fn declared_schema_version(value: &serde_json::Value) -> crate::error::Result<u32> {
    let Some(raw) = value.get("schemaVersion") else {
        return Err(PxprojError::invalid_argument(
            "manifest is missing schemaVersion",
        ));
    };
    let Some(number) = raw.as_u64() else {
        return Err(PxprojError::invalid_argument(format!(
            "invalid schemaVersion {raw}: expected a non-negative integer"
        )));
    };
    u32::try_from(number)
        .map_err(|_| PxprojError::invalid_argument(format!("unsupported schemaVersion {number}")))
}

/// Parse a manifest JSON document, rejecting duplicate object keys at any
/// depth.
///
/// `serde_json::Value` keeps the last duplicate silently, which would let a
/// manifest declare a future `schemaVersion` and then a safe-looking one after
/// it; the version gate must not depend on which duplicate wins.
///
/// Assumes `serde_json`'s default features (no `arbitrary_precision`, which
/// would expose numbers as a private map through `deserialize_any`).
pub(crate) fn parse_json_strict(data: &[u8]) -> crate::error::Result<serde_json::Value> {
    let mut deserializer = serde_json::Deserializer::from_slice(data);
    let value = StrictValue::deserialize(&mut deserializer)
        .map_err(|e| PxprojError::invalid_argument(format!("manifest JSON: {e}")))?
        .0;
    deserializer
        .end()
        .map_err(|e| PxprojError::invalid_argument(format!("manifest JSON: {e}")))?;
    Ok(value)
}

/// A JSON value that refuses duplicate object keys while deserializing.
struct StrictValue(serde_json::Value);

impl<'de> Deserialize<'de> for StrictValue {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> std::result::Result<Self, D::Error> {
        deserializer.deserialize_any(StrictVisitor).map(StrictValue)
    }
}

struct StrictVisitor;

impl<'de> Visitor<'de> for StrictVisitor {
    type Value = serde_json::Value;

    fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
        formatter.write_str("a JSON value")
    }

    fn visit_bool<E>(self, value: bool) -> std::result::Result<Self::Value, E> {
        Ok(serde_json::Value::Bool(value))
    }

    fn visit_i64<E>(self, value: i64) -> std::result::Result<Self::Value, E> {
        Ok(serde_json::Value::Number(value.into()))
    }

    fn visit_u64<E>(self, value: u64) -> std::result::Result<Self::Value, E> {
        Ok(serde_json::Value::Number(value.into()))
    }

    fn visit_f64<E: de::Error>(self, value: f64) -> std::result::Result<Self::Value, E> {
        Number::from_f64(value)
            .map(serde_json::Value::Number)
            .ok_or_else(|| E::custom("non-finite JSON number"))
    }

    fn visit_str<E: de::Error>(self, value: &str) -> std::result::Result<Self::Value, E> {
        Ok(serde_json::Value::String(value.to_string()))
    }

    fn visit_string<E>(self, value: String) -> std::result::Result<Self::Value, E> {
        Ok(serde_json::Value::String(value))
    }

    fn visit_unit<E>(self) -> std::result::Result<Self::Value, E> {
        Ok(serde_json::Value::Null)
    }

    fn visit_none<E>(self) -> std::result::Result<Self::Value, E> {
        Ok(serde_json::Value::Null)
    }

    fn visit_seq<A: SeqAccess<'de>>(
        self,
        mut seq: A,
    ) -> std::result::Result<Self::Value, A::Error> {
        let mut items = Vec::new();
        while let Some(item) = seq.next_element::<StrictValue>()? {
            items.push(item.0);
        }
        Ok(serde_json::Value::Array(items))
    }

    fn visit_map<A: MapAccess<'de>>(
        self,
        mut map: A,
    ) -> std::result::Result<Self::Value, A::Error> {
        let mut out = Map::new();
        while let Some((key, value)) = map.next_entry::<String, StrictValue>()? {
            if out.contains_key(&key) {
                return Err(de::Error::custom(format!("duplicate field `{key}`")));
            }
            out.insert(key, value.0);
        }
        Ok(serde_json::Value::Object(out))
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use super::*;

    #[test]
    fn rejects_a_malformed_project_id() {
        let valid = serde_json::json!({
            "schemaVersion": SCHEMA_VERSION,
            "name": "x",
            "canvas": {"width": 8, "height": 8},
            "backgroundColor": DEFAULT_BACKGROUND_HEX,
            "colorMode": COLOR_MODE_RGBA8,
            "layers": [],
            "frames": [],
            "cels": [],
            "palette": "palette.json",
            "projectId": "P-ok_1"
        });
        let manifest: Manifest = serde_json::from_value(valid.clone()).unwrap();
        assert!(validate_manifest_header(&manifest).is_ok());

        let mut bad = valid;
        bad["projectId"] = serde_json::json!("bad/id");
        let manifest: Manifest = serde_json::from_value(bad).unwrap();
        assert!(validate_manifest_header(&manifest).is_err());
    }
}
