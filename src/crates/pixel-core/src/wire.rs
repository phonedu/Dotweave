//! Versioned JSON command envelope.
//!
//! Wire shape (one command):
//!
//! ```json
//! { "version": 1, "id": "cel.paint_pixels",
//!   "params": { "layer": "L1", "frame": "F0", "points": [[1, 1]],
//!               "color": { "r": 255, "g": 0, "b": 0, "a": 255 } } }
//! ```
//!
//! `expected_revision` is optional and sits at the envelope level; [`decode`]
//! returns it separately so the caller can pass it to
//! [`crate::Editor::dispatch_expecting`].
//!
//! Unknown extra envelope keys are ignored (forward compatibility); an unknown
//! `id`, an unsupported `version`, or malformed `params` is a structured
//! [`WireError`].

use serde_json::{json, Map, Value};

use crate::edit::{CommandEffect, Edit};
use crate::error::Error;

/// Error codes exposed by the wire layer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WireCode {
    /// Malformed envelope or invalid params.
    Invalid,
    /// `id` is not in [`Edit::IDS`].
    UnknownCommand,
    /// `version` is not the accepted version for this command id.
    UnsupportedVersion,
    /// `expected_revision` did not match, or a transaction conflict.
    Conflict,
    /// A referenced layer/frame/cel does not exist.
    NotFound,
}

impl WireCode {
    /// Stable string form used in the JSON result.
    pub fn as_str(self) -> &'static str {
        match self {
            WireCode::Invalid => "invalid",
            WireCode::UnknownCommand => "unknown_command",
            WireCode::UnsupportedVersion => "unsupported_version",
            WireCode::Conflict => "conflict",
            WireCode::NotFound => "not_found",
        }
    }
}

/// A structured command failure, serialized as
/// `{"ok":false,"error":{"code":…,"message":…}}`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireError {
    /// Machine-readable code.
    pub code: WireCode,
    /// Human-readable message.
    pub message: String,
}

impl WireError {
    /// Construct an error.
    pub fn new(code: WireCode, message: impl Into<String>) -> Self {
        WireError {
            code,
            message: message.into(),
        }
    }

    /// `invalid` shorthand.
    pub fn invalid(message: impl Into<String>) -> Self {
        Self::new(WireCode::Invalid, message)
    }
}

impl From<Error> for WireError {
    fn from(error: Error) -> Self {
        match error {
            Error::NotFound(message) => WireError::new(WireCode::NotFound, message),
            Error::Conflict(message) => WireError::new(WireCode::Conflict, message),
            // Locked/out-of-bounds/invalid are all caller-correctable argument
            // problems; internal/IO should not occur on the command path.
            other => WireError::new(WireCode::Invalid, other.to_string()),
        }
    }
}

/// A decoded command plus the envelope-level revision guard.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Decoded {
    /// The validated command.
    pub edit: Edit,
    /// Envelope `expected_revision`, when supplied.
    pub expected_revision: Option<u64>,
}

/// Encode one command as a JSON object.
pub fn encode(edit: &Edit, expected_revision: Option<u64>) -> Result<Value, WireError> {
    let mut value = serde_json::to_value(edit)
        .map_err(|error| WireError::invalid(format!("could not serialize command: {error}")))?;
    let Value::Object(ref mut map) = value else {
        return Err(WireError::invalid(
            "command did not serialize to a JSON object",
        ));
    };
    let version = edit.command_version().ok_or_else(|| {
        WireError::new(
            WireCode::UnknownCommand,
            format!("command `{}` has no registered version", edit.command_id()),
        )
    })?;
    map.insert("version".to_string(), Value::from(version));
    if let Some(revision) = expected_revision {
        map.insert("expected_revision".to_string(), Value::from(revision));
    }
    Ok(value)
}

/// Encode one command as a JSON string.
pub fn encode_json(edit: &Edit, expected_revision: Option<u64>) -> Result<String, WireError> {
    let value = encode(edit, expected_revision)?;
    serde_json::to_string(&value)
        .map_err(|error| WireError::invalid(format!("could not encode command: {error}")))
}

/// Decode and validate one command object.
pub fn decode(value: &Value) -> Result<Decoded, WireError> {
    let object = value
        .as_object()
        .ok_or_else(|| WireError::invalid("command must be a JSON object"))?;

    let id = object
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| WireError::invalid("missing string field `id`"))?;
    let Some(expected_version) = Edit::version_for_id(id) else {
        return Err(WireError::new(
            WireCode::UnknownCommand,
            format!("unknown command `{id}`"),
        ));
    };

    let version = object
        .get("version")
        .and_then(Value::as_u64)
        .ok_or_else(|| WireError::invalid("missing unsigned integer field `version`"))?;
    let accepted = u32::try_from(version)
        .ok()
        .is_some_and(|version| Edit::accepts_version(id, version));
    if !accepted {
        let accepted = if Edit::accepts_version(id, 1) && expected_version != 1 {
            format!("1 or {expected_version}")
        } else {
            expected_version.to_string()
        };
        return Err(WireError::new(
            WireCode::UnsupportedVersion,
            format!("command `{id}` accepts version {accepted}, got {version}"),
        ));
    }

    let params = object
        .get("params")
        .ok_or_else(|| WireError::invalid("missing field `params`"))?;
    if !params.is_object() {
        return Err(WireError::invalid("`params` must be a JSON object"));
    }

    let expected_revision = match object.get("expected_revision") {
        None | Some(Value::Null) => None,
        Some(value) => Some(value.as_u64().ok_or_else(|| {
            WireError::invalid("`expected_revision` must be an unsigned integer")
        })?),
    };

    // Deserialize only `{id, params}`; envelope keys (`version`,
    // `expected_revision`) are not command params.
    let mut compact = Map::new();
    compact.insert("id".to_string(), Value::String(id.to_string()));
    compact.insert("params".to_string(), params.clone());
    let mut edit: Edit = serde_json::from_value(Value::Object(compact))
        .map_err(|error| WireError::invalid(format!("invalid params for `{id}`: {error}")))?;
    // v1 predates BrushSpec.erase and the selection masks on move/clear/paste;
    // a v1 envelope must keep v1 semantics even if a forward-encoded payload
    // happens to carry those fields.
    if version == 1 {
        match &mut edit {
            Edit::CelStroke {
                brush, selection, ..
            } => {
                brush.erase = false;
                *selection = None;
            }
            Edit::CelMoveSelection { selection, .. }
            | Edit::CelClearRect { selection, .. }
            | Edit::CelPastePixels { selection, .. } => *selection = None,
            _ => {}
        }
    }

    Ok(Decoded {
        edit,
        expected_revision,
    })
}

/// Decode one command from a JSON string.
pub fn decode_json(json: &str) -> Result<Decoded, WireError> {
    let value: Value = serde_json::from_str(json)
        .map_err(|error| WireError::invalid(format!("invalid JSON: {error}")))?;
    decode(&value)
}

/// Success payload for a dispatched command.
pub fn effect_value(effect: &CommandEffect, revision: u64) -> Value {
    let changed = effect.changed.map(|rect| {
        json!({
            "x": rect.x,
            "y": rect.y,
            "width": rect.width,
            "height": rect.height,
        })
    });
    json!({
        "ok": true,
        "revision": revision,
        "changed": changed,
        "layers": effect.layer_ids,
        "frames": effect.frame_ids,
    })
}

/// Failure payload for any command-level rejection.
pub fn error_value(error: &WireError) -> Value {
    json!({
        "ok": false,
        "error": {
            "code": error.code.as_str(),
            "message": error.message,
        },
    })
}
