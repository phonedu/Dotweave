//! Serde models for the `.pxproj` `manifest.json` and `palette.json`.
//!
//! Field names and shapes follow `docs/ARCHITECTURE.md` /
//! Layer order in `layers` is bottom-to-top; `frames` is in document
//! order; each cel's `image` is the ZIP entry path of its canvas-sized RGBA8
//! PNG.

use pixel_core::Color;
use serde::de::{self, Deserialize, Deserializer, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Number};

use crate::error::PxprojError;

/// Current manifest schema version written by this build.
///
/// Version 1 files are migrated to 2 on open; v2 adds `backgroundColor`, v3
/// adds layer groups, v4 adds linked cels, v5 adds the optional `projectId`,
/// v6 adds the optional layer `color` label, v7 adds the layer/group `blend`,
/// v8 adds document tags. Each step is a pure function.
pub const SCHEMA_VERSION: u32 = 10;
/// Canonical color-mode string ( only supports `rgba8`).
pub const COLOR_MODE_RGBA8: &str = "rgba8";
/// Default `backgroundColor` (opaque white): used for new documents and when a
/// pre-background file is opened or migrated.
pub const DEFAULT_BACKGROUND_HEX: &str = "#ffffffff";
/// ZIP entry name of the manifest.
pub const MANIFEST_ENTRY: &str = "manifest.json";
/// ZIP entry name of the palette.
pub const PALETTE_ENTRY: &str = "palette.json";
/// Directory prefix for cel PNG entries.
pub const CELS_DIR: &str = "cels";

/// Optional author/license metadata (v10).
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
    /// `#RRGGBBAA`; missing in pre-background files, so it defaults to white.
    #[serde(default = "default_background_hex")]
    pub background_color: String,
    pub color_mode: String,
    pub layers: Vec<LayerEntry>,
    pub frames: Vec<FrameEntry>,
    /// Animation tags (v8); omitted when empty.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<TagEntry>,
    /// Author/license metadata (v10); omitted when unset.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<AuthorEntry>,
    pub cels: Vec<CelEntry>,
    pub palette: String,
    /// Stable project identity . Absent in v1–v4 files; omitted
    /// on save when the document has none.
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
    /// Parent group id (v3); absent means a top-level layer.
    #[serde(default)]
    pub group: Option<String>,
    /// True for a group node (v3; no cels).
    #[serde(default, rename = "isGroup")]
    pub is_group: bool,
    /// Optional color-label index (v6, `0..=7`); omitted when unset.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<u8>,
    /// Blend mode (v7); omitted when normal.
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

/// An animation tag (v8). `from`/`to` are stable frame ids, inclusive.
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
    /// Shared link-group id (v4); members point at the same image entry.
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
/// older file with a stray `name` field still opens (the value stays in extras).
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

/// Shared project-id rule (manifest header and the v4→v5 migration).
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

/// One migration step: upgrades a manifest of the version it is registered
/// for in place. Steps are pure functions and must not touch other versions.
type Migration = fn(&mut serde_json::Value) -> crate::error::Result<()>;

/// Migrations indexed by the version they upgrade *from*.
///
/// Every released version must have a step; a missing step is an error, never
/// a silent skip.
fn migration_for(from: u32) -> Option<Migration> {
    match from {
        1 => Some(migrate_1_to_2),
        2 => Some(migrate_2_to_3),
        3 => Some(migrate_3_to_4),
        4 => Some(migrate_4_to_5),
        5 => Some(migrate_5_to_6),
        6 => Some(migrate_6_to_7),
        7 => Some(migrate_7_to_8),
        8 => Some(migrate_8_to_9),
        9 => Some(migrate_9_to_10),
        _ => None,
    }
}

/// 7 → 8: tags are a v8 feature. v7 never defined the key, so a stray value is
/// dropped rather than trusted; real tags are validated on load.
fn migrate_8_to_9(_value: &mut serde_json::Value) -> crate::error::Result<()> {
    // v9 adds optional palette.json metadata only; the manifest is unchanged.
    Ok(())
}

/// 9 → 10: author/license metadata is optional; absence stays absent.
fn migrate_9_to_10(_value: &mut serde_json::Value) -> crate::error::Result<()> {
    Ok(())
}

fn migrate_7_to_8(value: &mut serde_json::Value) -> crate::error::Result<()> {
    if let Some(map) = value.as_object_mut() {
        map.remove("tags");
    }
    Ok(())
}

/// 6 → 7: layers gain an optional `blend` mode. v6 never defined the key, so a
/// stray value is dropped unless it names one of the supported modes.
fn migrate_6_to_7(value: &mut serde_json::Value) -> crate::error::Result<()> {
    if let Some(layers) = value
        .get_mut("layers")
        .and_then(serde_json::Value::as_array_mut)
    {
        for layer in layers {
            let Some(map) = layer.as_object_mut() else {
                continue;
            };
            let keep = map
                .get("blend")
                .and_then(serde_json::Value::as_str)
                .is_some_and(|blend| pixel_core::BlendMode::parse(blend).is_some());
            if !keep {
                map.remove("blend");
            }
        }
    }
    Ok(())
}

/// 5 → 6: layers gain an optional `color` label (`0..=7`).
///
/// v5 never defined the key, so a stray value is dropped rather than trusted.
fn migrate_5_to_6(value: &mut serde_json::Value) -> crate::error::Result<()> {
    if let Some(layers) = value
        .get_mut("layers")
        .and_then(serde_json::Value::as_array_mut)
    {
        for layer in layers {
            let Some(map) = layer.as_object_mut() else {
                continue;
            };
            let keep = map
                .get("color")
                .and_then(serde_json::Value::as_u64)
                .is_some_and(|color| color <= 7);
            if !keep {
                map.remove("color");
            }
        }
    }
    Ok(())
}

/// 4 → 5: v5 adds the optional `projectId`.
///
/// A v4 file may already carry the future key. Like the other migrations, a
/// stray value from a version that never defined it must not make the file
/// unopenable: keep a valid id, drop anything else, and let the shell mint one.
fn migrate_4_to_5(value: &mut serde_json::Value) -> crate::error::Result<()> {
    if let Some(map) = value.as_object_mut() {
        let keep = map
            .get("projectId")
            .and_then(|value| value.as_str())
            .map(valid_project_id)
            .unwrap_or(false);
        if !keep {
            map.remove("projectId");
        }
    }
    Ok(())
}

/// 1 → 2: v2 adds `backgroundColor`; the rest is unchanged.
///
/// - absent → the default (opaque white);
/// - a valid `#RRGGBBAA` string → kept (a v1 file may already carry the future
///   field);
/// - anything else, including non-strings and malformed strings → replaced by
///   the default: it was never a valid v1 field, and a stray value must not
///   make an otherwise valid v1 project unopenable.
fn migrate_1_to_2(value: &mut serde_json::Value) -> crate::error::Result<()> {
    if let Some(map) = value.as_object_mut() {
        let keep_valid = map
            .get("backgroundColor")
            .and_then(serde_json::Value::as_str)
            .is_some_and(|hex| parse_hex_color(hex).is_ok());
        if !keep_valid {
            map.insert(
                "backgroundColor".to_string(),
                serde_json::Value::from(DEFAULT_BACKGROUND_HEX),
            );
        }
    }
    Ok(())
}

/// 2 → 3: layers gain `group` (parent id) and `isGroup`; both default to
/// top-level / normal layers, so an old project means exactly what it did.
///
/// v2 never defined these keys, so any stray value found there is replaced
/// with the v2 meaning (flat layer). Trusting it verbatim could make an old
/// file unopenable (a "group" with cels, or a dangling parent id).
fn migrate_2_to_3(value: &mut serde_json::Value) -> crate::error::Result<()> {
    if let Some(layers) = value
        .get_mut("layers")
        .and_then(serde_json::Value::as_array_mut)
    {
        for layer in layers {
            if let Some(map) = layer.as_object_mut() {
                map.insert("group".to_string(), serde_json::Value::Null);
                map.insert("isGroup".to_string(), serde_json::Value::Bool(false));
            }
        }
    }
    Ok(())
}

/// 3 → 4: cels gain `linkGroup`; absent/null means an independent cel. v3
/// never defined the key, so a stray value is replaced (same rationale as v2).
fn migrate_3_to_4(value: &mut serde_json::Value) -> crate::error::Result<()> {
    if let Some(cels) = value
        .get_mut("cels")
        .and_then(serde_json::Value::as_array_mut)
    {
        for cel in cels {
            if let Some(map) = cel.as_object_mut() {
                map.insert("linkGroup".to_string(), serde_json::Value::Null);
            }
        }
    }
    Ok(())
}

/// Migrate a raw manifest value up to [`SCHEMA_VERSION`].
///
/// A version newer than this build is rejected with a distinct message; a
/// version without a registered step is rejected rather than skipped.
pub(crate) fn migrate_manifest(
    mut value: serde_json::Value,
) -> crate::error::Result<serde_json::Value> {
    let mut version = declared_schema_version(&value)?;
    if version > SCHEMA_VERSION {
        return Err(PxprojError::invalid_argument(format!(
            "unsupported schemaVersion {version}: newer than this build ({SCHEMA_VERSION})"
        )));
    }
    while version < SCHEMA_VERSION {
        let step = migration_for(version).ok_or_else(|| {
            PxprojError::invalid_argument(format!(
                "no migration registered from schemaVersion {version}"
            ))
        })?;
        step(&mut value)?;
        version += 1;
        if let Some(map) = value.as_object_mut() {
            map.insert(
                "schemaVersion".to_string(),
                serde_json::Value::from(version),
            );
        }
    }
    Ok(value)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use super::*;

    #[test]
    fn migration_adds_default_background_when_missing() {
        let mut value = serde_json::json!({"schemaVersion": 1});
        migrate_1_to_2(&mut value).unwrap();
        assert_eq!(
            value["backgroundColor"],
            serde_json::json!(DEFAULT_BACKGROUND_HEX)
        );
    }

    #[test]
    fn migration_keeps_a_valid_background_and_replaces_everything_else() {
        let mut kept = serde_json::json!({
            "schemaVersion": 1,
            "backgroundColor": "#ff0000ff"
        });
        migrate_1_to_2(&mut kept).unwrap();
        assert_eq!(kept["backgroundColor"], serde_json::json!("#ff0000ff"));

        for bad in [
            serde_json::json!(null),
            serde_json::json!("white"),
            serde_json::json!("#fff"),
            serde_json::json!(7),
        ] {
            let mut replaced = serde_json::json!({
                "schemaVersion": 1,
                "backgroundColor": bad
            });
            migrate_1_to_2(&mut replaced).unwrap();
            assert_eq!(
                replaced["backgroundColor"],
                serde_json::json!(DEFAULT_BACKGROUND_HEX)
            );
        }
    }

    #[test]
    fn migration_2_to_3_ignores_stray_group_keys() {
        let mut value = serde_json::json!({
            "schemaVersion": 2,
            "layers": [
                {"id": "L1", "isGroup": true, "group": "missing", "future": 7}
            ]
        });
        migrate_2_to_3(&mut value).unwrap();
        assert_eq!(value["layers"][0]["group"], serde_json::Value::Null);
        assert_eq!(value["layers"][0]["isGroup"], serde_json::json!(false));
        assert_eq!(value["layers"][0]["future"], serde_json::json!(7));
    }

    #[test]
    fn migration_3_to_4_clears_stray_link_groups() {
        let mut value = serde_json::json!({
            "schemaVersion": 3,
            "cels": [{"id": "C0", "linkGroup": "K9", "future": 1}]
        });
        migrate_3_to_4(&mut value).unwrap();
        assert_eq!(value["cels"][0]["linkGroup"], serde_json::Value::Null);
        assert_eq!(value["cels"][0]["future"], serde_json::json!(1));
    }

    #[test]
    fn migration_7_to_8_drops_stray_tags() {
        let mut value = serde_json::json!({
            "schemaVersion": 7,
            "tags": [{"id": "T", "future": 1}],
            "keep": 7
        });
        migrate_7_to_8(&mut value).unwrap();
        assert!(value.get("tags").is_none());
        assert_eq!(value["keep"], serde_json::json!(7));
    }

    #[test]
    fn migration_4_to_5_keeps_a_valid_id_and_drops_a_stray_one() {
        let mut valid = serde_json::json!({
            "schemaVersion": 4,
            "name": "x",
            "projectId": "P-1",
            "futureField": true
        });
        migrate_4_to_5(&mut valid).unwrap();
        assert_eq!(valid["projectId"], serde_json::json!("P-1"));
        assert_eq!(valid["futureField"], serde_json::json!(true));

        for stray in [
            serde_json::json!(123),
            serde_json::json!("bad/id"),
            serde_json::json!(""),
            serde_json::Value::Null,
        ] {
            let mut value = serde_json::json!({
                "schemaVersion": 4,
                "projectId": stray,
                "futureField": 1
            });
            migrate_4_to_5(&mut value).unwrap();
            assert!(value.get("projectId").is_none());
            assert_eq!(value["futureField"], serde_json::json!(1));
        }
    }

    #[test]
    fn migration_5_to_6_keeps_valid_layer_colors_and_drops_stray_ones() {
        let mut value = serde_json::json!({
            "schemaVersion": 5,
            "layers": [
                {"id": "L1", "color": 3, "future": 1},
                {"id": "L2", "color": 8},
                {"id": "L3", "color": null},
                {"id": "L4"}
            ]
        });
        migrate_5_to_6(&mut value).unwrap();
        assert_eq!(value["layers"][0]["color"], serde_json::json!(3));
        assert_eq!(value["layers"][0]["future"], serde_json::json!(1));
        assert!(value["layers"][1].get("color").is_none());
        assert!(value["layers"][2].get("color").is_none());
        assert!(value["layers"][3].get("color").is_none());
    }

    #[test]
    fn migration_6_to_7_keeps_valid_blends_and_drops_stray_ones() {
        let mut value = serde_json::json!({
            "schemaVersion": 6,
            "layers": [
                {"id": "L1", "blend": "multiply", "future": 1},
                {"id": "L2", "blend": "erase"},
                {"id": "L3"}
            ]
        });
        migrate_6_to_7(&mut value).unwrap();
        assert_eq!(value["layers"][0]["blend"], serde_json::json!("multiply"));
        assert_eq!(value["layers"][0]["future"], serde_json::json!(1));
        assert!(value["layers"][1].get("blend").is_none());
        assert!(value["layers"][2].get("blend").is_none());
    }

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
