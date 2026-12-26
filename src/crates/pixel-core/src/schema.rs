//! Machine-readable JSON Schema for the wire command envelope.
//!
//! Derived from [`Edit`] and [`Edit::COMMAND_VERSIONS`] so external consumers
//! (CLI, MCP, AI tooling) cannot drift from the command registry. The schema
//! describes the full envelope (`version`, `id`, `params`, optional
//! `expected_revision`); unknown envelope and params keys are still ignored by
//! the wire decoder for forward compatibility.

use std::collections::BTreeSet;

use schemars::schema_for;
use serde_json::{json, Map, Value};

use crate::edit::Edit;

/// JSON Schema dialect emitted by this module.
pub const DIALECT: &str = "https://json-schema.org/draft/2020-12/schema";

/// Build the command envelope schema covering every registered command.
pub fn command_schema() -> Value {
    let raw = serde_json::to_value(schema_for!(Edit)).unwrap_or(Value::Null);
    let mut root = match raw {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    let raw_variants = root
        .remove("oneOf")
        .and_then(|value| value.as_array().cloned())
        .unwrap_or_default();
    let definitions = root
        .remove("definitions")
        .unwrap_or_else(|| Value::Object(Map::new()));

    let mut variants = Vec::with_capacity(Edit::COMMAND_VERSIONS.len());
    for &(id, current_version) in Edit::COMMAND_VERSIONS {
        let Some(mut branch) = raw_variants
            .iter()
            .find(|variant| variant_id(variant) == Some(id))
            .cloned()
        else {
            continue;
        };
        augment_variant(&mut branch, id, current_version);
        variants.push(branch);
    }

    let mut output = Map::new();
    output.insert("$schema".to_string(), json!(DIALECT));
    output.insert("title".to_string(), json!("Pixweft command envelope"));
    output.insert(
        "description".to_string(),
        json!(
            "A wire command accepted by Pixweft. `version` must be accepted for the selected `id`; `expected_revision` is optional. Unknown extra keys are ignored by the wire decoder."
        ),
    );
    output.insert("type".to_string(), json!("object"));
    output.insert("oneOf".to_string(), Value::Array(variants));
    output.insert("$defs".to_string(), definitions);
    let mut output = Value::Object(output);
    rewrite_refs(&mut output);
    normalize_whole_numbers(&mut output);
    output
}

/// Build a schema restricted to one registered command id.
///
/// Returns `None` for an unknown command id. Shared definitions are pruned to
/// those reachable from the selected command.
pub fn command_schema_for(command_id: &str) -> Option<Value> {
    let schema = command_schema();
    let branch = schema
        .get("oneOf")
        .and_then(Value::as_array)
        .and_then(|variants| {
            variants
                .iter()
                .find(|variant| variant_id(variant) == Some(command_id))
                .cloned()
        })?;

    let mut needed = BTreeSet::new();
    collect_refs(&branch, &mut needed);
    let all_defs = schema.get("$defs").and_then(Value::as_object);
    let mut filtered_defs = Map::new();
    let mut pending: Vec<String> = needed.iter().cloned().collect();
    let mut seen = BTreeSet::new();
    while let Some(name) = pending.pop() {
        if !seen.insert(name.clone()) {
            continue;
        }
        let Some(definition) = all_defs.and_then(|defs| defs.get(&name)) else {
            continue;
        };
        collect_refs(definition, &mut needed);
        for reference in &needed {
            if !seen.contains(reference) {
                pending.push(reference.clone());
            }
        }
        filtered_defs.insert(name, definition.clone());
    }

    let mut output = Map::new();
    output.insert("$schema".to_string(), json!(DIALECT));
    output.insert(
        "title".to_string(),
        json!(format!("Pixweft command: {command_id}")),
    );
    output.insert(
        "description".to_string(),
        json!(
            "A wire command accepted by Pixweft. `version` must be accepted for the selected `id`; `expected_revision` is optional. Unknown extra keys are ignored by the wire decoder."
        ),
    );
    output.insert("type".to_string(), json!("object"));
    output.insert("oneOf".to_string(), Value::Array(vec![branch]));
    if !filtered_defs.is_empty() {
        output.insert("$defs".to_string(), Value::Object(filtered_defs));
    }
    let mut output = Value::Object(output);
    rewrite_refs(&mut output);
    Some(output)
}

fn variant_id(variant: &Value) -> Option<&str> {
    variant
        .pointer("/properties/id/enum/0")
        .and_then(Value::as_str)
}

fn augment_variant(variant: &mut Value, id: &str, current_version: u32) {
    let Value::Object(object) = variant else {
        return;
    };
    object.insert("title".to_string(), json!(id));

    let mut properties = object
        .get("properties")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let mut accepted_versions = Vec::new();
    let max_version = current_version.max(1);
    for version in 1..=max_version {
        if Edit::accepts_version(id, version) {
            accepted_versions.push(version);
        }
    }
    properties.insert(
        "version".to_string(),
        json!({
            "type": "integer",
            "enum": accepted_versions,
            "description": "Wire version accepted for this command id."
        }),
    );
    properties.insert(
        "expected_revision".to_string(),
        json!({
            "type": ["integer", "null"],
            "minimum": 0,
            "description": "Optional optimistic-concurrency guard; null is treated as absent."
        }),
    );
    object.insert("properties".to_string(), Value::Object(properties));

    let mut required = object
        .get("required")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if !required
        .iter()
        .any(|field| field.as_str() == Some("version"))
    {
        required.push(Value::String("version".to_string()));
    }
    object.insert("required".to_string(), Value::Array(required));
}

fn normalize_whole_numbers(value: &mut Value) {
    match value {
        Value::Number(number) => {
            if let Some(float) = number.as_f64() {
                if float.is_finite()
                    && float.fract() == 0.0
                    && float >= i64::MIN as f64
                    && float <= i64::MAX as f64
                {
                    *number = serde_json::Number::from(float as i64);
                }
            }
        }
        Value::Object(map) => {
            for child in map.values_mut() {
                normalize_whole_numbers(child);
            }
        }
        Value::Array(items) => {
            for item in items {
                normalize_whole_numbers(item);
            }
        }
        _ => {}
    }
}

fn rewrite_refs(value: &mut Value) {
    match value {
        Value::Object(map) => {
            if let Some(Value::String(reference)) = map.get_mut("$ref") {
                if let Some(name) = reference.strip_prefix("#/definitions/") {
                    *reference = format!("#/$defs/{name}");
                }
            }
            for child in map.values_mut() {
                rewrite_refs(child);
            }
        }
        Value::Array(items) => {
            for item in items {
                rewrite_refs(item);
            }
        }
        _ => {}
    }
}

fn collect_refs(value: &Value, out: &mut BTreeSet<String>) {
    match value {
        Value::Object(map) => {
            if let Some(Value::String(reference)) = map.get("$ref") {
                if let Some(name) = reference.strip_prefix("#/$defs/") {
                    out.insert(name.to_string());
                }
            }
            for child in map.values() {
                collect_refs(child, out);
            }
        }
        Value::Array(items) => {
            for item in items {
                collect_refs(item, out);
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use super::*;
    use crate::brush::BrushShape;
    use crate::wire;
    use crate::{BrushSpec, Color, Edit};

    fn matches_type(kind: &str, value: &Value) -> bool {
        match kind {
            "object" => value.is_object(),
            "array" => value.is_array(),
            "string" => value.is_string(),
            "boolean" => value.is_boolean(),
            "null" => value.is_null(),
            "integer" => value.is_i64() || value.is_u64(),
            "number" => value.is_number(),
            _ => false,
        }
    }

    fn validate_with(schema: &Value, value: &Value) -> Result<(), String> {
        let defs = schema.get("$defs").and_then(Value::as_object);
        validate_node(schema, value, defs)
    }

    fn validate_node(
        schema: &Value,
        value: &Value,
        defs: Option<&Map<String, Value>>,
    ) -> Result<(), String> {
        if let Some(reference) = schema.get("$ref").and_then(Value::as_str) {
            let name = reference
                .strip_prefix("#/$defs/")
                .ok_or_else(|| format!("unsupported ref {reference}"))?;
            let definition = defs
                .and_then(|map| map.get(name))
                .ok_or_else(|| format!("missing definition {name}"))?;
            return validate_node(definition, value, defs);
        }
        if let Some(branches) = schema.get("oneOf").and_then(Value::as_array) {
            let matches = branches
                .iter()
                .filter(|branch| validate_node(branch, value, defs).is_ok())
                .count();
            if matches == 1 {
                return Ok(());
            }
            return Err(format!("oneOf matched {matches} branches"));
        }
        if let Some(branches) = schema.get("anyOf").and_then(Value::as_array) {
            if branches
                .iter()
                .any(|branch| validate_node(branch, value, defs).is_ok())
            {
                return Ok(());
            }
            return Err("anyOf matched no branch".to_string());
        }
        if let Some(all) = schema.get("allOf").and_then(Value::as_array) {
            for branch in all {
                validate_node(branch, value, defs)?;
            }
        }
        if let Some(expected) = schema.get("enum").and_then(Value::as_array) {
            if !expected.iter().any(|candidate| candidate == value) {
                return Err(format!("{value} not in enum {expected:?}"));
            }
        }
        if let Some(expected) = schema.get("const") {
            if value != expected {
                return Err(format!("{value} != const {expected}"));
            }
        }
        if let Some(types) = schema.get("type") {
            let type_list: Vec<&str> = match types {
                Value::String(text) => vec![text.as_str()],
                Value::Array(items) => items.iter().filter_map(Value::as_str).collect(),
                _ => return Err("invalid type keyword".to_string()),
            };
            if !type_list.iter().any(|kind| matches_type(kind, value)) {
                return Err(format!("{value} is not {type_list:?}"));
            }
        }
        if let Some(number) = value.as_f64() {
            if let Some(minimum) = schema.get("minimum").and_then(Value::as_f64) {
                if number < minimum {
                    return Err(format!("{number} < minimum {minimum}"));
                }
            }
            if let Some(maximum) = schema.get("maximum").and_then(Value::as_f64) {
                if number > maximum {
                    return Err(format!("{number} > maximum {maximum}"));
                }
            }
        }
        if let Some(object) = value.as_object() {
            if let Some(required) = schema.get("required").and_then(Value::as_array) {
                for field in required.iter().filter_map(Value::as_str) {
                    if !object.contains_key(field) {
                        return Err(format!("missing required field {field}"));
                    }
                }
            }
            if let Some(properties) = schema.get("properties").and_then(Value::as_object) {
                for (field, child) in object {
                    if let Some(child_schema) = properties.get(field) {
                        validate_node(child_schema, child, defs)
                            .map_err(|error| format!("{field}: {error}"))?;
                    }
                }
            }
        }
        if let Some(array) = value.as_array() {
            if let Some(max_items) = schema.get("maxItems").and_then(Value::as_u64) {
                if array.len() as u64 > max_items {
                    return Err(format!("array longer than {max_items}"));
                }
            }
            if let Some(min_items) = schema.get("minItems").and_then(Value::as_u64) {
                if (array.len() as u64) < min_items {
                    return Err(format!("array shorter than {min_items}"));
                }
            }
            if let Some(items) = schema.get("items") {
                for (index, item) in array.iter().enumerate() {
                    validate_node(items, item, defs)
                        .map_err(|error| format!("[{index}]: {error}"))?;
                }
            }
        }
        Ok(())
    }

    #[test]
    fn schema_covers_registry_order_and_versions() {
        let schema = command_schema();
        assert_eq!(schema["$schema"], DIALECT);
        assert_eq!(schema["type"], "object");
        let branches = schema["oneOf"].as_array().unwrap();
        assert_eq!(branches.len(), Edit::IDS.len());
        assert_eq!(branches.len(), Edit::COMMAND_VERSIONS.len());

        for (branch, id) in branches.iter().zip(Edit::IDS.iter()) {
            assert_eq!(variant_id(branch), Some(*id));
            let required = branch["required"].as_array().unwrap();
            for field in ["id", "version", "params"] {
                assert!(required.iter().any(|item| item.as_str() == Some(field)));
            }
            let properties = branch["properties"].as_object().unwrap();
            assert!(properties.contains_key("expected_revision"));
            let versions = properties["version"]["enum"].as_array().unwrap();
            let expected: Vec<u64> = (1..=2u32)
                .filter(|version| Edit::accepts_version(id, *version))
                .map(u64::from)
                .collect();
            let actual: Vec<u64> = versions
                .iter()
                .map(|value| value.as_u64().unwrap())
                .collect();
            assert_eq!(actual, expected, "version enum for {id}");
            assert_eq!(
                properties["params"]["type"], "object",
                "params must be an object for {id}"
            );
        }
        assert_eq!(schema["oneOf"][0]["title"], "layer.add");
    }

    #[test]
    fn filtered_schema_prunes_definitions_and_rejects_unknown_ids() {
        let all = command_schema();
        assert!(all["$defs"].get("SelectionMask").is_some());
        assert!(command_schema_for("no.such.command").is_none());

        let stroke = command_schema_for("cel.stroke").unwrap();
        assert_eq!(stroke["oneOf"].as_array().unwrap().len(), 1);
        assert_eq!(variant_id(&stroke["oneOf"][0]), Some("cel.stroke"));
        assert!(stroke["$defs"].get("Color").is_some());
        assert!(stroke["$defs"].get("BrushSpec").is_some());
        assert!(stroke["$defs"].get("SelectionMask").is_some());
        assert!(stroke["$defs"].get("IRect").is_some());
        assert!(stroke["$defs"].get("BlendMode").is_none());

        let flatten = command_schema_for("layer.flatten").unwrap();
        assert!(flatten.get("$defs").is_none());
        assert_eq!(flatten["oneOf"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn schema_accepts_encoded_commands_and_rejects_bad_ones() {
        let schema = command_schema();

        let stroke = wire::encode(
            &Edit::CelStroke {
                layer: "L1".to_string(),
                frame: "F0".to_string(),
                points: vec![(1, 2), (3, 4)],
                color: Color::rgba(255, 0, 0, 255),
                brush: BrushSpec {
                    size: 64,
                    shape: BrushShape::Circle,
                    opacity: 255,
                    erase: false,
                },
                selection: None,
            },
            Some(7),
        )
        .unwrap();
        validate_with(&schema, &stroke).unwrap();

        let duration = wire::encode(
            &Edit::FrameSetDuration {
                id: "F0".to_string(),
                duration_ms: 60_000,
            },
            None,
        )
        .unwrap();
        validate_with(&schema, &duration).unwrap();

        let palette = wire::encode(
            &Edit::PaletteReplace {
                colors: vec![Color::rgba(1, 2, 3, 4); 32],
            },
            None,
        )
        .unwrap();
        validate_with(&schema, &palette).unwrap();

        let legacy_layer_add = json!({
            "version": 1,
            "id": "layer.add",
            "params": {"name": "Sketch"}
        });
        assert!(wire::decode(&legacy_layer_add).is_ok());
        validate_with(&schema, &legacy_layer_add).unwrap();

        let mut bad_version = stroke.clone();
        bad_version["version"] = json!(3);
        assert!(validate_with(&schema, &bad_version).is_err());

        let mut missing_version = stroke.clone();
        missing_version.as_object_mut().unwrap().remove("version");
        assert!(validate_with(&schema, &missing_version).is_err());

        let mut unknown_id = stroke.clone();
        unknown_id["id"] = json!("cel.nope");
        assert!(validate_with(&schema, &unknown_id).is_err());

        let mut bad_brush = stroke.clone();
        bad_brush["params"]["brush"]["size"] = json!(65);
        assert!(validate_with(&schema, &bad_brush).is_err());

        let mut bad_quarter = wire::encode(&Edit::CanvasRotate { quarter: 4 }, None).unwrap();
        assert!(validate_with(&schema, &bad_quarter).is_err());
        bad_quarter["params"]["quarter"] = json!(3);
        validate_with(&schema, &bad_quarter).unwrap();

        let mut bad_duration = duration.clone();
        bad_duration["params"]["duration_ms"] = json!(0);
        assert!(validate_with(&schema, &bad_duration).is_err());

        let mut too_many_colors = palette.clone();
        too_many_colors["params"]["colors"] =
            Value::Array(vec![json!({"r":0,"g":0,"b":0,"a":255}); 33]);
        assert!(validate_with(&schema, &too_many_colors).is_err());

        let mut bad_color = wire::encode(
            &Edit::LayerSetColor {
                id: "L1".into(),
                color: Some(8),
            },
            None,
        )
        .unwrap();
        assert!(validate_with(&schema, &bad_color).is_err());
        bad_color["params"]["color"] = json!(7);
        validate_with(&schema, &bad_color).unwrap();

        let bad_params = json!({
            "version": 2,
            "id": "frame.set_duration",
            "params": {"id": "F0"}
        });
        assert!(wire::decode(&bad_params).is_err());
        assert!(validate_with(&schema, &bad_params).is_err());
    }
}
