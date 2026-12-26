//! Local-only MCP server for Pixweft.
//!
//! Transport is JSON-RPC 2.0 over Streamable HTTP `POST /mcp` on loopback
//! only. The server never accepts file paths from tools, never makes outbound
//! network requests and keeps its state in memory (no account, no cloud, no
//! model). See `docs/MCP.md` for the public contract.

#![deny(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

pub mod diff;

use std::collections::{HashMap, VecDeque};
use std::io::{self, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::time::{Duration, Instant};

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
use pixel_core::{
    wire, Cel, Document, Edit, Editor, Frame, IRect, Image, Layer, Palette, SelectionMask, Size2,
};
use pixel_qa::{build_qa, inspect_document};
use pixel_render::{composite_background, encode_png, render_frame};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

/// Maximum accepted HTTP body (1 MiB).
pub const DEFAULT_MAX_BODY: usize = 1024 * 1024;
/// Maximum HTTP header block size.
const MAX_HEADER_BYTES: usize = 16 * 1024;
/// Retained document snapshots for `document.diff`.
const MAX_SNAPSHOTS: usize = 16;
/// Approximate memory budget for retained snapshots (always keeps the newest
/// two so a default diff remains possible).
const MAX_SNAPSHOT_BYTES: usize = 128 * 1024 * 1024;
/// Confirmation tokens expire after this long.
const CONFIRM_TTL: Duration = Duration::from_secs(60);
/// Batch size (strictly greater) that requires a second confirmation.
const BATCH_CONFIRM_THRESHOLD: usize = 8;
/// Hard cap on one `transaction.apply` batch.
const MAX_BATCH_COMMANDS: usize = 64;
/// Socket read/write timeout.
const IO_TIMEOUT: Duration = Duration::from_secs(10);

/// MCP protocol revisions accepted by `initialize`.
pub const SUPPORTED_PROTOCOLS: &[&str] = &["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];

/// Command ids exposed as one-step tools (params passed directly).
pub const DIRECT_COMMANDS: &[&str] = &[
    "layer.add",
    "layer.update",
    "layer.remove",
    "frame.add",
    "frame.remove",
    "frame.set_duration",
    "cel.set_pixels",
    "cel.paint_pixels",
    "cel.stroke",
    "cel.fill_rect",
    "cel.flood_fill",
    "cel.clear_rect",
    "cel.move_selection",
    "palette.set",
    "palette.replace",
];

/// Startup configuration for [`serve`].
#[derive(Debug, Clone)]
pub struct ServerConfig {
    /// TCP port; `0` asks the OS for an ephemeral port.
    pub port: u16,
    /// Optional explicit bearer token (min 16 chars). Falls back to
    /// `PIXWEFT_MCP_TOKEN`, then random generation.
    pub token: Option<String>,
    /// Optional explicit first-connect code (min 8 chars). Falls back to
    /// `PIXWEFT_MCP_PAIR_CODE`, then random generation.
    pub pair_code: Option<String>,
    /// Optional project opened at startup (the only file input in the
    /// process; tools never take paths).
    pub project: Option<PathBuf>,
    /// Maximum HTTP body size.
    pub max_body: usize,
}

impl Default for ServerConfig {
    fn default() -> Self {
        ServerConfig {
            port: 0,
            token: None,
            pair_code: None,
            project: None,
            max_body: DEFAULT_MAX_BODY,
        }
    }
}

#[derive(Clone)]
struct Snapshot {
    revision: u64,
    document: Document,
}

struct PendingConfirmation {
    token: String,
    fingerprint: String,
    expires_at: Instant,
}

struct Session {
    editor: Editor,
    baseline_hash: String,
    snapshots: VecDeque<Snapshot>,
    pending: Option<PendingConfirmation>,
    confirmed: bool,
}

impl Session {
    fn from_document(document: Document) -> Self {
        let baseline_hash = document.hash();
        let revision = document.revision();
        let mut snapshots = VecDeque::new();
        snapshots.push_back(Snapshot {
            revision,
            document: document.clone(),
        });
        Session {
            editor: Editor::new(document),
            baseline_hash,
            snapshots,
            pending: None,
            confirmed: false,
        }
    }

    fn push_snapshot(&mut self) {
        let document = self.editor.document();
        let revision = document.revision();
        if let Some(last) = self.snapshots.back_mut() {
            if last.revision == revision {
                last.document = document.clone();
                return;
            }
        }
        self.snapshots.push_back(Snapshot {
            revision,
            document: document.clone(),
        });
        while self.snapshots.len() > MAX_SNAPSHOTS {
            self.snapshots.pop_front();
        }
        loop {
            if self.snapshots.len() <= 2 {
                break;
            }
            let estimated: usize = self
                .snapshots
                .iter()
                .map(|snapshot| snapshot.document.estimated_bytes())
                .sum();
            if estimated <= MAX_SNAPSHOT_BYTES {
                break;
            }
            self.snapshots.pop_front();
        }
    }

    fn dirty(&self) -> bool {
        self.editor.document().hash() != self.baseline_hash
    }

    fn current_revision(&self) -> u64 {
        self.editor.document().revision()
    }

    fn history_value(&self) -> Value {
        let status = self.editor.history_status();
        json!({ "undo": status.undo, "redo": status.redo, "bytes": status.bytes })
    }
}

struct ServerState {
    session: Session,
    tools: Vec<Value>,
}

#[derive(Debug)]
struct ToolError {
    code: &'static str,
    message: String,
    extra: Option<Value>,
}

impl ToolError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        ToolError {
            code,
            message: message.into(),
            extra: None,
        }
    }

    fn with_extra(mut self, extra: Value) -> Self {
        self.extra = Some(extra);
        self
    }

    fn to_payload(&self) -> Value {
        let mut error = json!({ "code": self.code, "message": self.message });
        if let Some(Value::Object(extra)) = &self.extra {
            if let Some(map) = error.as_object_mut() {
                for (key, value) in extra {
                    map.insert(key.clone(), value.clone());
                }
            }
        }
        json!({ "ok": false, "error": error })
    }
}

enum ToolOutput {
    Payload(Value),
    Image { meta: Value, png_base64: String },
}

fn tool_text_result(payload: &Value, is_error: bool) -> Value {
    let text = serde_json::to_string(payload).unwrap_or_else(|_| {
        "{\"ok\":false,\"error\":{\"code\":\"internal\",\"message\":\"serialize tool result\"}}"
            .to_string()
    });
    json!({
        "content": [{ "type": "text", "text": text }],
        "isError": is_error,
    })
}

fn tool_output_result(output: ToolOutput) -> Value {
    match output {
        ToolOutput::Payload(payload) => tool_text_result(&payload, false),
        ToolOutput::Image { meta, png_base64 } => {
            let text = serde_json::to_string(&meta).unwrap_or_else(|_| "{\"ok\":true}".to_string());
            json!({
                "content": [
                    { "type": "image", "data": png_base64, "mimeType": "image/png" },
                    { "type": "text", "text": text },
                ],
                "isError": false,
            })
        }
    }
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

fn random_hex(bytes: usize) -> Result<String, String> {
    let mut buf = vec![0u8; bytes];
    getrandom::fill(&mut buf).map_err(|error| format!("random source unavailable: {error}"))?;
    Ok(hex_encode(&buf))
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex_encode(&hasher.finalize())
}

fn secure_eq(a: &str, b: &str) -> bool {
    let a = a.as_bytes();
    let b = b.as_bytes();
    let mut diff = a.len() ^ b.len();
    let max = a.len().max(b.len());
    for index in 0..max {
        let x = a.get(index).copied().unwrap_or(0);
        let y = b.get(index).copied().unwrap_or(0);
        diff |= (x ^ y) as usize;
    }
    diff == 0
}

fn canonical_json(value: &Value) -> String {
    match value {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let mut out = String::from("{");
            for (index, key) in keys.into_iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(key).unwrap_or_default());
                out.push(':');
                out.push_str(&canonical_json(&map[key]));
            }
            out.push('}');
            out
        }
        Value::Array(items) => {
            let mut out = String::from("[");
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                out.push_str(&canonical_json(item));
            }
            out.push(']');
            out
        }
        other => serde_json::to_string(other).unwrap_or_default(),
    }
}

fn confirmation_fingerprint(tool: &str, clean_args: &Map<String, Value>) -> String {
    let payload = json!({ "tool": tool, "args": Value::Object(clean_args.clone()) });
    sha256_hex(canonical_json(&payload).as_bytes())
}

/// Build the available MCP tool definitions in a stable order.
pub fn build_tool_definitions() -> Vec<Value> {
    let mut tools = Vec::new();
    tools.push(json!({
        "name": "document.create",
        "description": "Create a new blank document (transparent cel, one layer, one frame, default palette). Replacing a modified document requires a second confirmation.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "width": { "type": "integer", "minimum": 1, "maximum": 1024, "default": 64 },
                "height": { "type": "integer", "minimum": 1, "maximum": 1024, "default": 64 },
                "name": { "type": "string", "minLength": 1, "maxLength": 200, "default": "Untitled" },
                "confirm": { "type": "string", "description": "Confirmation token from a previous confirmation_required result." }
            },
            "additionalProperties": false
        }
    }));
    tools.push(json!({
        "name": "document.inspect",
        "description": "Inspect the current document: revision, hash, dirty flag, history, layers, frames, tags and palette. No arguments.",
        "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
    }));
    tools.push(json!({
        "name": "document.render",
        "description": "Render one frame to a PNG image content block plus text metadata. background=true composites the document background color.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "frame": { "type": "integer", "minimum": 0, "default": 0 },
                "scale": { "type": "integer", "enum": [1, 2, 4], "default": 1 },
                "background": { "type": "boolean", "default": false }
            },
            "additionalProperties": false
        }
    }));
    tools.push(json!({
        "name": "document.diff",
        "description": "Compare retained document snapshots (default: previous revision vs current), returning structural changes plus rendered-pixel changes per frame. Revisions older than the retained window are not available.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "fromRevision": { "type": "integer", "minimum": 1 },
                "toRevision": { "type": "integer", "minimum": 1 }
            },
            "additionalProperties": false
        }
    }));
    tools.push(json!({
        "name": "document.qa",
        "description": "Run the same read-only QA checks as `pixel-cli qa` and return the QA report (path is mcp://session).",
        "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
    }));
    tools.push(json!({
        "name": "document.export",
        "description": "Render one frame to PNG and return metadata plus pngBase64. Never writes files. background defaults to true (same as pixel-cli export).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "frame": { "type": "integer", "minimum": 0, "default": 0 },
                "scale": { "type": "integer", "enum": [1, 2, 4], "default": 1 },
                "background": { "type": "boolean", "default": true }
            },
            "additionalProperties": false
        }
    }));
    tools.push(json!({
        "name": "transaction.apply",
        "description": "Apply an array of versioned command envelopes atomically as one undo step. Any failure rolls back the whole batch. More than 8 commands requires a second confirmation.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "commands": {
                    "type": "array",
                    "minItems": 1,
                    "maxItems": MAX_BATCH_COMMANDS,
                    "items": { "type": "object" }
                },
                "confirm": { "type": "string", "description": "Confirmation token from a previous confirmation_required result." }
            },
            "required": ["commands"],
            "additionalProperties": false
        }
    }));
    tools.push(json!({
        "name": "history.undo",
        "description": "Undo one or more committed transactions. Fails without changing state when fewer steps are available.",
        "inputSchema": {
            "type": "object",
            "properties": { "steps": { "type": "integer", "minimum": 1, "maximum": 100, "default": 1 } },
            "additionalProperties": false
        }
    }));
    tools.push(json!({
        "name": "history.redo",
        "description": "Redo one or more undone transactions. Fails without changing state when fewer steps are available.",
        "inputSchema": {
            "type": "object",
            "properties": { "steps": { "type": "integer", "minimum": 1, "maximum": 100, "default": 1 } },
            "additionalProperties": false
        }
    }));
    tools.push(json!({
        "name": "selection.mask",
        "description": "Build a canvas-space selection mask (rectangle or ellipse) and return its serialized mask, pixel count and bounds.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "kind": { "type": "string", "enum": ["rect", "ellipse"] },
                "x": { "type": "integer" },
                "y": { "type": "integer" },
                "width": { "type": "integer", "minimum": 1, "maximum": 1024 },
                "height": { "type": "integer", "minimum": 1, "maximum": 1024 }
            },
            "required": ["kind", "x", "y", "width", "height"],
            "additionalProperties": false
        }
    }));

    let full_schema = pixel_core::schema::command_schema();
    let defs = full_schema.get("$defs").cloned();
    for command_id in DIRECT_COMMANDS {
        let Some(single) = pixel_core::schema::command_schema_for(command_id) else {
            continue;
        };
        let Some(branch) = single
            .get("oneOf")
            .and_then(Value::as_array)
            .and_then(|items| items.first())
        else {
            continue;
        };
        let Some(params_schema) = branch.get("properties").and_then(|p| p.get("params")) else {
            continue;
        };
        let mut properties = params_schema
            .get("properties")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        properties.insert(
            "expectedRevision".to_string(),
            json!({
                "type": "integer",
                "minimum": 1,
                "description": "Optional optimistic-concurrency guard (maps to the envelope expected_revision)."
            }),
        );
        let required = params_schema
            .get("required")
            .cloned()
            .unwrap_or_else(|| json!([]));
        let mut input_schema = json!({
            "type": "object",
            "properties": properties,
            "required": required,
            "additionalProperties": false,
        });
        if let Some(defs) = &defs {
            if let Some(obj) = input_schema.as_object_mut() {
                obj.insert("$defs".to_string(), defs.clone());
            }
        }
        let version = Edit::version_for_id(command_id).unwrap_or(1);
        let description = format!(
            "Dispatch command `{command_id}` (wire version {version}) as one undoable step. Arguments are the command params plus optional expectedRevision."
        );
        tools.push(json!({
            "name": command_id,
            "description": description,
            "inputSchema": input_schema,
        }));
    }
    tools
}

fn blank_document(width: u32, height: u32, name: &str) -> Result<Document, ToolError> {
    if !(1..=1024).contains(&width) || !(1..=1024).contains(&height) {
        return Err(ToolError::new(
            "invalid",
            "width and height must be between 1 and 1024",
        ));
    }
    if name.trim().is_empty() || name.len() > 200 {
        return Err(ToolError::new(
            "invalid",
            "name must be non-empty and at most 200 bytes",
        ));
    }
    let mut doc = Document::new(Size2::new(width, height), name)
        .map_err(|error| ToolError::new("invalid", error.to_string()))?;
    doc.add_layer(
        Layer::new("L1", "Layer 1").map_err(|e| ToolError::new("invalid", e.to_string()))?,
    )
    .map_err(|e| ToolError::new("invalid", e.to_string()))?;
    doc.add_frame(Frame::new("F0").map_err(|e| ToolError::new("invalid", e.to_string()))?)
        .map_err(|e| ToolError::new("invalid", e.to_string()))?;
    let image =
        Image::transparent(width, height).map_err(|e| ToolError::new("invalid", e.to_string()))?;
    doc.add_cel(
        Cel::new("C0", "L1", "F0", image).map_err(|e| ToolError::new("invalid", e.to_string()))?,
    )
    .map_err(|e| ToolError::new("invalid", e.to_string()))?;
    doc.set_palette(Palette::default())
        .map_err(|e| ToolError::new("invalid", e.to_string()))?;
    Ok(doc)
}

fn args_object(arguments: Option<&Value>) -> Result<Map<String, Value>, ToolError> {
    match arguments {
        None | Some(Value::Null) => Ok(Map::new()),
        Some(Value::Object(map)) => Ok(map.clone()),
        Some(_) => Err(ToolError::new("invalid", "arguments must be a JSON object")),
    }
}

fn ensure_allowed(args: &Map<String, Value>, allowed: &[&str]) -> Result<(), ToolError> {
    for key in args.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(ToolError::new(
                "invalid",
                format!("unknown argument `{key}`"),
            ));
        }
    }
    Ok(())
}

fn opt_u32(args: &Map<String, Value>, key: &str, default: u32) -> Result<u32, ToolError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(default),
        Some(value) => {
            let number = value.as_u64().ok_or_else(|| {
                ToolError::new("invalid", format!("`{key}` must be a non-negative integer"))
            })?;
            u32::try_from(number)
                .map_err(|_| ToolError::new("invalid", format!("`{key}` is out of range")))
        }
    }
}

fn opt_u64(args: &Map<String, Value>, key: &str) -> Result<Option<u64>, ToolError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => value.as_u64().map(Some).ok_or_else(|| {
            ToolError::new("invalid", format!("`{key}` must be a positive integer"))
        }),
    }
}

fn opt_bool(args: &Map<String, Value>, key: &str, default: bool) -> Result<bool, ToolError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(default),
        Some(Value::Bool(value)) => Ok(*value),
        Some(_) => Err(ToolError::new(
            "invalid",
            format!("`{key}` must be a boolean"),
        )),
    }
}

fn req_i32(args: &Map<String, Value>, key: &str) -> Result<i32, ToolError> {
    match args.get(key) {
        Some(value) => {
            let number = value
                .as_i64()
                .ok_or_else(|| ToolError::new("invalid", format!("`{key}` must be an integer")))?;
            i32::try_from(number)
                .map_err(|_| ToolError::new("invalid", format!("`{key}` is out of range")))
        }
        None => Err(ToolError::new(
            "invalid",
            format!("missing required argument `{key}`"),
        )),
    }
}

fn req_dim(args: &Map<String, Value>, key: &str) -> Result<u32, ToolError> {
    match args.get(key) {
        Some(value) => {
            let number = value
                .as_u64()
                .ok_or_else(|| ToolError::new("invalid", format!("`{key}` must be an integer")))?;
            let value = u32::try_from(number)
                .map_err(|_| ToolError::new("invalid", format!("`{key}` is out of range")))?;
            if !(1..=1024).contains(&value) {
                return Err(ToolError::new(
                    "invalid",
                    format!("`{key}` must be between 1 and 1024"),
                ));
            }
            Ok(value)
        }
        None => Err(ToolError::new(
            "invalid",
            format!("missing required argument `{key}`"),
        )),
    }
}

fn req_str<'a>(args: &'a Map<String, Value>, key: &str) -> Result<&'a str, ToolError> {
    match args.get(key) {
        Some(Value::String(value)) => Ok(value),
        Some(_) => Err(ToolError::new(
            "invalid",
            format!("`{key}` must be a string"),
        )),
        None => Err(ToolError::new(
            "invalid",
            format!("missing required argument `{key}`"),
        )),
    }
}

/// Check confirmation requirements. Returns `Ok(clean_args)` on proceed, or
/// `Err(tool payload)` when confirmation is required/invalid.
fn enforce_confirmation(
    session: &mut Session,
    tool: &str,
    args: &Map<String, Value>,
    needed: bool,
) -> Result<Map<String, Value>, Value> {
    let mut clean = args.clone();
    let confirm = clean.remove("confirm");
    if !needed {
        return Ok(clean);
    }
    let fingerprint = confirmation_fingerprint(tool, &clean);
    match confirm {
        Some(Value::String(token)) => {
            let Some(pending) = session.pending.as_ref() else {
                return Err(ToolError::new(
                    "confirmation_invalid",
                    "no confirmation is pending; call the tool without confirm first",
                )
                .to_payload());
            };
            if Instant::now() > pending.expires_at {
                session.pending = None;
                return Err(ToolError::new(
                    "confirmation_expired",
                    "the confirmation token expired; call the tool again",
                )
                .to_payload());
            }
            if !secure_eq(&pending.token, &token) || pending.fingerprint != fingerprint {
                return Err(ToolError::new(
                    "confirmation_invalid",
                    "confirmation token does not match this operation",
                )
                .to_payload());
            }
            session.pending = None;
            return Ok(clean);
        }
        Some(Value::Null) | None => {}
        Some(_) => {
            return Err(
                ToolError::new("confirmation_invalid", "`confirm` must be a string").to_payload(),
            );
        }
    }
    let token = match random_hex(16) {
        Ok(token) => token,
        Err(error) => {
            return Err(ToolError::new("internal", error).to_payload());
        }
    };
    session.pending = Some(PendingConfirmation {
        token: token.clone(),
        fingerprint,
        expires_at: Instant::now() + CONFIRM_TTL,
    });
    let payload = ToolError::new(
        "confirmation_required",
        "this operation needs a second confirmation; retry the same arguments plus confirm",
    )
    .with_extra(
        json!({ "confirmationToken": token, "expiresInMs": CONFIRM_TTL.as_millis() as u64 }),
    )
    .to_payload();
    Err(payload)
}

fn with_history(session: &Session, mut payload: Value) -> Value {
    if let Some(map) = payload.as_object_mut() {
        map.insert("revision".to_string(), json!(session.current_revision()));
        map.insert(
            "documentHash".to_string(),
            json!(session.editor.document().hash()),
        );
        map.insert("dirty".to_string(), json!(session.dirty()));
        map.insert("history".to_string(), session.history_value());
    }
    payload
}

fn make_selection(session: &Session, args: &Map<String, Value>, kind: &str) -> Value {
    let doc = session.editor.document();
    let x = args.get("x").and_then(Value::as_i64).unwrap_or(0) as i32;
    let y = args.get("y").and_then(Value::as_i64).unwrap_or(0) as i32;
    let width = args.get("width").and_then(Value::as_u64).unwrap_or(1) as u32;
    let height = args.get("height").and_then(Value::as_u64).unwrap_or(1) as u32;
    let rect = IRect::new(x, y, width, height);
    let mask = if kind == "ellipse" {
        SelectionMask::ellipse(rect)
    } else {
        Some(SelectionMask::rect(rect))
    };
    let Some(mask) = mask else {
        return json!({
            "ok": false,
            "error": { "code": "invalid", "message": "empty selection rectangle" }
        });
    };
    if let Err(error) = mask.validate() {
        return json!({
            "ok": false,
            "error": { "code": "invalid", "message": error.to_string() }
        });
    }
    let mask_value = serde_json::to_value(&mask).unwrap_or(Value::Null);
    json!({
        "ok": true,
        "width": doc.canvas().width,
        "height": doc.canvas().height,
        "mask": mask_value,
        "count": mask.count(),
        "bounds": {
            "x": mask.bounds().x,
            "y": mask.bounds().y,
            "width": mask.bounds().width,
            "height": mask.bounds().height,
        },
        "empty": mask.is_empty(),
    })
}

fn render_png(
    session: &Session,
    args: &Map<String, Value>,
    default_background: bool,
) -> Result<(u32, u32, pixel_render::PngOutput, u32), ToolError> {
    let doc = session.editor.document();
    let frame = opt_u32(args, "frame", 0)?;
    let scale = opt_u32(args, "scale", 1)?;
    let background = opt_bool(args, "background", default_background)?;
    if !matches!(scale, 1 | 2 | 4) {
        return Err(ToolError::new("invalid", "scale must be 1, 2 or 4"));
    }
    let frame_index = frame as usize;
    if frame_index >= doc.frames().len() {
        return Err(ToolError::new(
            "invalid",
            format!(
                "frame {frame_index} is out of range (document has {} frames)",
                doc.frames().len()
            ),
        ));
    }
    let mut rgba = render_frame(doc, frame_index, false, scale)
        .map_err(|error| ToolError::new("render_error", error.to_string()))?;
    if background {
        rgba = composite_background(&rgba, doc.background_color());
    }
    let width = doc.canvas().width * scale;
    let height = doc.canvas().height * scale;
    let png = encode_png(width, height, &rgba)
        .map_err(|error| ToolError::new("render_error", error.to_string()))?;
    Ok((width, height, png, frame))
}

fn call_tool(state: &mut ServerState, name: &str, arguments: Option<&Value>) -> Value {
    match call_tool_inner(&mut state.session, name, arguments) {
        Ok(output) => tool_output_result(output),
        Err(error) => tool_text_result(&error.to_payload(), true),
    }
}

fn call_tool_inner(
    session: &mut Session,
    name: &str,
    arguments: Option<&Value>,
) -> Result<ToolOutput, ToolError> {
    let raw = args_object(arguments)?;
    if name.starts_with("document.")
        || name.starts_with("history.")
        || name == "transaction.apply"
        || name == "selection.mask"
    {
        // handled below
    }
    match name {
        "document.create" => {
            ensure_allowed(&raw, &["width", "height", "name", "confirm"])?;
            let width = opt_u32(&raw, "width", 64)?;
            let height = opt_u32(&raw, "height", 64)?;
            let name = match raw.get("name") {
                None | Some(Value::Null) => "Untitled".to_string(),
                Some(Value::String(value)) => value.clone(),
                Some(_) => return Err(ToolError::new("invalid", "`name` must be a string")),
            };
            // Validate before asking for confirmation.
            let _ = blank_document(width, height, &name)?;
            let clean = enforce_confirmation(session, "document.create", &raw, session.dirty())
                .map_err(payload_to_tool_error)?;
            let width = opt_u32(&clean, "width", 64)?;
            let height = opt_u32(&clean, "height", 64)?;
            let name = match clean.get("name") {
                None | Some(Value::Null) => "Untitled".to_string(),
                Some(Value::String(value)) => value.clone(),
                Some(_) => return Err(ToolError::new("invalid", "`name` must be a string")),
            };
            let document = blank_document(width, height, &name)?;
            let baseline = document.hash();
            let revision = document.revision();
            session.editor = Editor::new(document.clone());
            session.baseline_hash = baseline.clone();
            session.snapshots.clear();
            session.snapshots.push_back(Snapshot {
                revision,
                document: document.clone(),
            });
            session.pending = None;
            let mut payload = json!({
                "ok": true,
                "created": true,
                "revision": revision,
                "documentHash": baseline,
                "dirty": false,
                "history": session.history_value(),
                "document": inspect_document("mcp://session", &document),
            });
            payload["baselineHash"] = json!(session.baseline_hash);
            Ok(ToolOutput::Payload(payload))
        }
        "document.inspect" => {
            ensure_allowed(&raw, &[])?;
            let doc = session.editor.document();
            let tags: Vec<Value> = doc
                .tags()
                .iter()
                .map(|tag| {
                    json!({
                        "id": tag.id(),
                        "name": tag.name(),
                        "from": tag.from(),
                        "to": tag.to(),
                        "color": tag.color(),
                        "direction": tag.direction().as_str(),
                    })
                })
                .collect();
            let payload = with_history(
                session,
                json!({
                    "ok": true,
                    "baselineHash": session.baseline_hash,
                    "snapshotRevisions": session.snapshots.iter().map(|s| s.revision).collect::<Vec<_>>(),
                    "document": inspect_document("mcp://session", doc),
                    "tags": tags,
                    "palette": { "colors": doc.palette().colors() },
                }),
            );
            Ok(ToolOutput::Payload(payload))
        }
        "document.render" => {
            ensure_allowed(&raw, &["frame", "scale", "background"])?;
            let (width, height, png, frame) = render_png(session, &raw, false)?;
            let meta = json!({
                "ok": true,
                "frame": frame,
                "scale": opt_u32(&raw, "scale", 1)?,
                "background": opt_bool(&raw, "background", false)?,
                "width": width,
                "height": height,
                "bytes": png.bytes.len(),
                "pixelHash": png.pixel_hash,
                "revision": session.current_revision(),
            });
            Ok(ToolOutput::Image {
                meta,
                png_base64: BASE64.encode(&png.bytes),
            })
        }
        "document.export" => {
            ensure_allowed(&raw, &["frame", "scale", "background"])?;
            let (width, height, png, frame) = render_png(session, &raw, true)?;
            let payload = json!({
                "ok": true,
                "frame": frame,
                "scale": opt_u32(&raw, "scale", 1)?,
                "background": opt_bool(&raw, "background", true)?,
                "width": width,
                "height": height,
                "bytes": png.bytes.len(),
                "pixelHash": png.pixel_hash,
                "pngBase64": BASE64.encode(&png.bytes),
                "revision": session.current_revision(),
            });
            Ok(ToolOutput::Payload(payload))
        }
        "document.diff" => {
            ensure_allowed(&raw, &["fromRevision", "toRevision"])?;
            let from_rev = opt_u64(&raw, "fromRevision")?;
            let to_rev = opt_u64(&raw, "toRevision")?;
            if let Some(rev) = from_rev {
                if rev == 0 {
                    return Err(ToolError::new("invalid", "fromRevision must be >= 1"));
                }
            }
            if let Some(rev) = to_rev {
                if rev == 0 {
                    return Err(ToolError::new("invalid", "toRevision must be >= 1"));
                }
            }
            let snapshots: Vec<&Snapshot> = session.snapshots.iter().collect();
            if snapshots.is_empty() {
                return Err(ToolError::new("internal", "no snapshots retained"));
            }
            let (from, to) = match (from_rev, to_rev) {
                (None, None) => {
                    if snapshots.len() < 2 {
                        return Err(ToolError::new(
                            "no_previous_revision",
                            "no previous revision is retained for diff",
                        ));
                    }
                    (
                        snapshots[snapshots.len() - 2],
                        snapshots[snapshots.len() - 1],
                    )
                }
                (Some(from), None) => {
                    let from_snapshot = snapshots
                        .iter()
                        .find(|s| s.revision == from)
                        .copied()
                        .ok_or_else(|| {
                            ToolError::new("not_found", format!("revision {from} is not retained"))
                        })?;
                    (from_snapshot, snapshots[snapshots.len() - 1])
                }
                (None, Some(to)) => {
                    let to_index =
                        snapshots
                            .iter()
                            .position(|s| s.revision == to)
                            .ok_or_else(|| {
                                ToolError::new(
                                    "not_found",
                                    format!("revision {to} is not retained"),
                                )
                            })?;
                    if to_index == 0 {
                        return Err(ToolError::new(
                            "no_previous_revision",
                            format!("no snapshot precedes revision {to}"),
                        ));
                    }
                    (snapshots[to_index - 1], snapshots[to_index])
                }
                (Some(from), Some(to)) => {
                    let from_snapshot = snapshots
                        .iter()
                        .find(|s| s.revision == from)
                        .copied()
                        .ok_or_else(|| {
                            ToolError::new("not_found", format!("revision {from} is not retained"))
                        })?;
                    let to_snapshot = snapshots
                        .iter()
                        .find(|s| s.revision == to)
                        .copied()
                        .ok_or_else(|| {
                            ToolError::new("not_found", format!("revision {to} is not retained"))
                        })?;
                    (from_snapshot, to_snapshot)
                }
            };
            let value = diff::diff_documents(&from.document, &to.document)
                .map_err(|message| ToolError::new("render_error", message))?;
            Ok(ToolOutput::Payload(value))
        }
        "document.qa" => {
            ensure_allowed(&raw, &[])?;
            let report = build_qa("mcp://session", session.editor.document());
            let payload = serde_json::to_value(&report)
                .map_err(|error| ToolError::new("internal", error.to_string()))?;
            Ok(ToolOutput::Payload(payload))
        }
        "transaction.apply" => {
            ensure_allowed(&raw, &["commands", "confirm"])?;
            let commands = match raw.get("commands") {
                Some(Value::Array(items)) => items.clone(),
                Some(_) => return Err(ToolError::new("invalid", "`commands` must be an array")),
                None => {
                    return Err(ToolError::new(
                        "invalid",
                        "missing required argument `commands`",
                    ))
                }
            };
            if commands.is_empty() {
                return Err(ToolError::new("invalid", "`commands` must not be empty"));
            }
            if commands.len() > MAX_BATCH_COMMANDS {
                return Err(ToolError::new(
                    "invalid",
                    format!("`commands` must contain at most {MAX_BATCH_COMMANDS} items"),
                ));
            }
            let needs_confirm = commands.len() > BATCH_CONFIRM_THRESHOLD;
            let clean = enforce_confirmation(session, "transaction.apply", &raw, needs_confirm)
                .map_err(payload_to_tool_error)?;
            let commands = match clean.get("commands") {
                Some(Value::Array(items)) => items.clone(),
                _ => return Err(ToolError::new("invalid", "`commands` must be an array")),
            };
            let mut decoded = Vec::with_capacity(commands.len());
            for (index, item) in commands.iter().enumerate() {
                match wire::decode(item) {
                    Ok(value) => decoded.push(value),
                    Err(error) => {
                        return Err(ToolError::new(
                            error.code.as_str(),
                            format!("commands[{index}]: {}", error.message),
                        ));
                    }
                }
            }
            let tx_id = session
                .editor
                .transaction_begin(Some("mcp transaction".to_string()))
                .map_err(|error| {
                    let wire_error = wire::WireError::from(error);
                    ToolError::new(wire_error.code.as_str(), wire_error.message)
                })?;
            for (index, command) in decoded.iter().enumerate() {
                let result = match command.expected_revision {
                    Some(expected) => session
                        .editor
                        .dispatch_expecting(command.edit.clone(), expected),
                    None => session.editor.dispatch(command.edit.clone()),
                };
                if let Err(error) = result {
                    let rollback = session.editor.transaction_rollback();
                    let wire_error = wire::WireError::from(error);
                    let mut message = format!("commands[{index}]: {}", wire_error.message);
                    if rollback.is_err() {
                        message.push_str(" (rollback reported an error)");
                    }
                    return Err(ToolError::new(wire_error.code.as_str(), message));
                }
            }
            let (transaction_id, revision) =
                session.editor.transaction_commit().map_err(|error| {
                    let wire_error = wire::WireError::from(error);
                    ToolError::new(wire_error.code.as_str(), wire_error.message)
                })?;
            session.push_snapshot();
            let mut payload = with_history(
                session,
                json!({
                    "ok": true,
                    "applied": decoded.len(),
                    "transactionId": transaction_id,
                    "revision": revision,
                }),
            );
            payload["transactionId"] = json!(tx_id);
            Ok(ToolOutput::Payload(payload))
        }
        "history.undo" | "history.redo" => {
            ensure_allowed(&raw, &["steps"])?;
            let steps = opt_u32(&raw, "steps", 1)?;
            if steps == 0 || steps > 100 {
                return Err(ToolError::new(
                    "invalid",
                    "`steps` must be between 1 and 100",
                ));
            }
            let status = session.editor.history_status();
            let available = if name == "history.undo" {
                status.undo
            } else {
                status.redo
            };
            if (steps as usize) > available {
                return Err(ToolError::new(
                    "conflict",
                    format!(
                        "cannot {} {steps} step(s); only {available} available",
                        if name == "history.undo" {
                            "undo"
                        } else {
                            "redo"
                        }
                    ),
                ));
            }
            let mut done = 0u32;
            for _ in 0..steps {
                let result = if name == "history.undo" {
                    session.editor.undo()
                } else {
                    session.editor.redo()
                };
                match result {
                    Ok(_) => done += 1,
                    Err(error) => {
                        let wire_error = wire::WireError::from(error);
                        return Err(ToolError::new(wire_error.code.as_str(), wire_error.message));
                    }
                }
            }
            session.push_snapshot();
            let payload = with_history(
                session,
                json!({
                    "ok": true,
                    if name == "history.undo" { "undone" } else { "redone" }: done,
                }),
            );
            Ok(ToolOutput::Payload(payload))
        }
        "selection.mask" => {
            ensure_allowed(&raw, &["kind", "x", "y", "width", "height"])?;
            let kind = req_str(&raw, "kind")?;
            if !matches!(kind, "rect" | "ellipse") {
                return Err(ToolError::new(
                    "invalid",
                    "`kind` must be `rect` or `ellipse`",
                ));
            }
            let _x = req_i32(&raw, "x")?;
            let _y = req_i32(&raw, "y")?;
            let _w = req_dim(&raw, "width")?;
            let _h = req_dim(&raw, "height")?;
            let payload = make_selection(session, &raw, kind);
            if payload.get("ok") == Some(&Value::Bool(false)) {
                return Err(ToolError::new(
                    "invalid",
                    payload
                        .get("error")
                        .and_then(|e| e.get("message"))
                        .and_then(Value::as_str)
                        .unwrap_or("invalid selection"),
                ));
            }
            Ok(ToolOutput::Payload(payload))
        }
        command_id if DIRECT_COMMANDS.contains(&command_id) => {
            let allowed = direct_command_allowed_args(command_id);
            let mut clean = raw.clone();
            for key in clean.keys() {
                if !allowed.iter().any(|allowed_key| allowed_key == key) {
                    return Err(ToolError::new(
                        "invalid",
                        format!("unknown argument `{key}` for `{command_id}`"),
                    ));
                }
            }
            let expected_revision = match clean.remove("expectedRevision") {
                None | Some(Value::Null) => None,
                Some(value) => Some(value.as_u64().filter(|v| *v >= 1).ok_or_else(|| {
                    ToolError::new("invalid", "expectedRevision must be an integer >= 1")
                })?),
            };
            let version = Edit::version_for_id(command_id)
                .ok_or_else(|| ToolError::new("unknown_command", "command is not registered"))?;
            let mut envelope = json!({
                "id": command_id,
                "version": version,
                "params": Value::Object(clean),
            });
            if let Some(expected) = expected_revision {
                envelope["expected_revision"] = json!(expected);
            }
            let decoded = wire::decode(&envelope)
                .map_err(|error| ToolError::new(error.code.as_str(), error.message))?;
            let result = match decoded.expected_revision {
                Some(expected) => session.editor.dispatch_expecting(decoded.edit, expected),
                None => session.editor.dispatch(decoded.edit),
            };
            match result {
                Ok(effect) => {
                    session.push_snapshot();
                    let mut payload = wire::effect_value(&effect, session.current_revision());
                    payload["documentHash"] = json!(session.editor.document().hash());
                    payload["dirty"] = json!(session.dirty());
                    payload["history"] = session.history_value();
                    Ok(ToolOutput::Payload(payload))
                }
                Err(error) => {
                    let wire_error = wire::WireError::from(error);
                    Err(ToolError::new(wire_error.code.as_str(), wire_error.message))
                }
            }
        }
        other => Err(ToolError::new(
            "unknown_tool",
            format!("unknown tool `{other}`"),
        )),
    }
}

fn payload_to_tool_error(payload: Value) -> ToolError {
    let code = payload
        .get("error")
        .and_then(|error| error.get("code"))
        .and_then(Value::as_str)
        .unwrap_or("confirmation_invalid");
    let message = payload
        .get("error")
        .and_then(|error| error.get("message"))
        .and_then(Value::as_str)
        .unwrap_or("confirmation error");
    let extra = payload
        .get("error")
        .and_then(Value::as_object)
        .map(|object| {
            let mut extra = Map::new();
            for key in ["confirmationToken", "expiresInMs"] {
                if let Some(value) = object.get(key) {
                    extra.insert(key.to_string(), value.clone());
                }
            }
            Value::Object(extra)
        });
    let mut error = ToolError::new(
        match code {
            "confirmation_required" => "confirmation_required",
            "confirmation_expired" => "confirmation_expired",
            "internal" => "internal",
            _ => "confirmation_invalid",
        },
        message,
    );
    if let Some(extra) = extra {
        error = error.with_extra(extra);
    }
    error
}

fn direct_command_allowed_args(command_id: &str) -> Vec<String> {
    let mut allowed: Vec<String> = Vec::new();
    if let Some(single) = pixel_core::schema::command_schema_for(command_id) {
        if let Some(branch) = single
            .get("oneOf")
            .and_then(Value::as_array)
            .and_then(|items| items.first())
        {
            if let Some(properties) = branch
                .get("properties")
                .and_then(|p| p.get("params"))
                .and_then(|p| p.get("properties"))
                .and_then(Value::as_object)
            {
                allowed.extend(properties.keys().cloned());
            }
        }
    }
    allowed.push("expectedRevision".to_string());
    allowed
}

fn rpc_error(id: Value, code: i64, message: impl Into<String>) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": code, "message": message.into() }
    })
}

fn rpc_result(id: Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

struct HttpOutcome {
    status: u16,
    body: Option<Value>,
    extra_headers: Vec<(&'static str, &'static str)>,
}

impl HttpOutcome {
    fn ok(value: Value) -> Self {
        HttpOutcome {
            status: 200,
            body: Some(value),
            extra_headers: Vec::new(),
        }
    }

    fn accepted() -> Self {
        HttpOutcome {
            status: 202,
            body: None,
            extra_headers: Vec::new(),
        }
    }

    fn error(status: u16, code: i64, message: &str) -> Self {
        HttpOutcome {
            status,
            body: Some(rpc_error(Value::Null, code, message)),
            extra_headers: Vec::new(),
        }
    }

    fn with_header(mut self, key: &'static str, value: &'static str) -> Self {
        self.extra_headers.push((key, value));
        self
    }
}

fn handle_rpc(
    state: &mut ServerState,
    confirm_header: &str,
    pair_code: &str,
    message: Value,
) -> HttpOutcome {
    let Some(request) = message.as_object() else {
        return HttpOutcome::ok(rpc_error(Value::Null, -32600, "invalid request"));
    };
    let id_present = request.contains_key("id");
    let id = request.get("id").cloned().unwrap_or(Value::Null);
    if !matches!(id, Value::Null | Value::String(_) | Value::Number(_)) {
        return HttpOutcome::ok(rpc_error(Value::Null, -32600, "invalid request id"));
    }
    if request.get("jsonrpc") != Some(&Value::String("2.0".to_string())) {
        return HttpOutcome::ok(rpc_error(id, -32600, "jsonrpc must be \"2.0\""));
    }
    let Some(method) = request.get("method").and_then(Value::as_str) else {
        return HttpOutcome::ok(rpc_error(id, -32600, "missing method"));
    };
    if !id_present {
        if !state.session.confirmed {
            return HttpOutcome::error(
                403,
                -32001,
                "server not confirmed: send initialize with X-Pixweft-Confirm first",
            );
        }
        // Notifications never receive a JSON-RPC response.
        return HttpOutcome::accepted();
    }
    if !state.session.confirmed {
        if method != "initialize" {
            return HttpOutcome::error(
                403,
                -32001,
                "server not confirmed: send initialize with X-Pixweft-Confirm first",
            );
        }
        if !secure_eq(confirm_header, pair_code) {
            return HttpOutcome::error(403, -32001, "invalid or missing X-Pixweft-Confirm header");
        }
    }
    let params = request.get("params").cloned().unwrap_or(Value::Null);
    match method {
        "initialize" => {
            let Some(params_obj) = params.as_object() else {
                return HttpOutcome::ok(rpc_error(
                    id,
                    -32602,
                    "initialize params must be an object",
                ));
            };
            let Some(version) = params_obj.get("protocolVersion").and_then(Value::as_str) else {
                return HttpOutcome::ok(rpc_error(
                    id,
                    -32602,
                    "initialize requires protocolVersion",
                ));
            };
            if !SUPPORTED_PROTOCOLS.contains(&version) {
                return HttpOutcome::ok(rpc_error(id, -32602, "unsupported protocol version"));
            }
            if !state.session.confirmed {
                state.session.confirmed = true;
            }
            HttpOutcome::ok(rpc_result(
                id,
                json!({
                    "protocolVersion": version,
                    "capabilities": { "tools": { "listChanged": false } },
                    "serverInfo": { "name": "pixel-ai", "version": env!("CARGO_PKG_VERSION") },
                    "instructions": "Local-only Pixweft MCP server. Tools operate on the in-memory document; no paths, network or accounts."
                }),
            ))
        }
        method if method.starts_with("notifications/") => HttpOutcome::accepted(),
        "ping" => HttpOutcome::ok(rpc_result(id, json!({}))),
        "tools/list" => HttpOutcome::ok(rpc_result(id, json!({ "tools": state.tools }))),
        "tools/call" => {
            let Some(params_obj) = params.as_object() else {
                return HttpOutcome::ok(rpc_error(
                    id,
                    -32602,
                    "tools/call params must be an object",
                ));
            };
            let Some(name) = params_obj.get("name").and_then(Value::as_str) else {
                return HttpOutcome::ok(rpc_error(id, -32602, "tools/call requires a string name"));
            };
            if !state
                .tools
                .iter()
                .any(|tool| tool.get("name").and_then(Value::as_str) == Some(name))
            {
                return HttpOutcome::ok(rpc_error(id, -32602, format!("unknown tool `{name}`")));
            }
            let arguments = params_obj.get("arguments");
            let result = call_tool(state, name, arguments);
            HttpOutcome::ok(rpc_result(id, result))
        }
        _ => HttpOutcome::ok(rpc_error(id, -32601, "method not found")),
    }
}

fn write_response(stream: &mut TcpStream, mut outcome: HttpOutcome) -> io::Result<()> {
    let (status, reason) = match outcome.status {
        200 => (200u16, "OK"),
        202 => (202u16, "Accepted"),
        400 => (400u16, "Bad Request"),
        401 => (401u16, "Unauthorized"),
        403 => (403u16, "Forbidden"),
        404 => (404u16, "Not Found"),
        405 => (405u16, "Method Not Allowed"),
        408 => (408u16, "Request Timeout"),
        411 => (411u16, "Length Required"),
        413 => (413u16, "Payload Too Large"),
        415 => (415u16, "Unsupported Media Type"),
        431 => (431u16, "Request Header Fields Too Large"),
        _ => (outcome.status, "Error"),
    };
    let body = match outcome.body.take() {
        Some(value) => serde_json::to_vec(&value).unwrap_or_else(|_| b"{}".to_vec()),
        None => Vec::new(),
    };
    let mut head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n",
        body.len()
    );
    for (key, value) in outcome.extra_headers {
        head.push_str(key);
        head.push_str(": ");
        head.push_str(value);
        head.push_str("\r\n");
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes())?;
    stream.write_all(&body)?;
    stream.flush()
}

fn find_header_end(buffer: &[u8]) -> Option<usize> {
    buffer.windows(4).position(|window| window == b"\r\n\r\n")
}

fn parse_head(head: &[u8]) -> Result<(String, String, HashMap<String, String>), String> {
    let text = std::str::from_utf8(head).map_err(|_| "headers are not UTF-8".to_string())?;
    let mut lines = text.split("\r\n");
    let request_line = lines.next().ok_or_else(|| "empty request".to_string())?;
    let mut parts = request_line.split(' ');
    let method = parts.next().unwrap_or("").to_string();
    let target = parts.next().unwrap_or("").to_string();
    let version = parts.next().unwrap_or("");
    if method.is_empty()
        || target.is_empty()
        || !version.starts_with("HTTP/1.")
        || parts.next().is_some()
    {
        return Err("malformed request line".to_string());
    }
    let mut headers = HashMap::new();
    for line in lines {
        if line.is_empty() {
            continue;
        }
        let Some((name, value)) = line.split_once(':') else {
            return Err("malformed header".to_string());
        };
        let key = name.trim().to_ascii_lowercase();
        if key.is_empty() {
            return Err("empty header name".to_string());
        }
        let value = value.trim().to_string();
        if headers.insert(key.clone(), value).is_some() {
            return Err(format!("duplicate header `{key}`"));
        }
    }
    Ok((method, target, headers))
}

fn handle_connection(
    stream: &mut TcpStream,
    state: &mut ServerState,
    config: &ServerConfig,
    token: &str,
    pair_code: &str,
    port: u16,
) {
    let _ = stream.set_read_timeout(Some(IO_TIMEOUT));
    let _ = stream.set_write_timeout(Some(IO_TIMEOUT));
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 2048];
    let header_end = loop {
        if let Some(index) = find_header_end(&buffer) {
            break index;
        }
        if buffer.len() > MAX_HEADER_BYTES {
            let _ = write_response(
                stream,
                HttpOutcome::error(431, -32600, "request headers too large"),
            );
            return;
        }
        match stream.read(&mut chunk) {
            Ok(0) => return,
            Ok(n) => buffer.extend_from_slice(&chunk[..n]),
            Err(_) => return,
        }
    };
    let leftover = buffer[header_end + 4..].to_vec();
    let (method, target, headers) = match parse_head(&buffer[..header_end]) {
        Ok(value) => value,
        Err(message) => {
            let _ = write_response(stream, HttpOutcome::error(400, -32600, &message));
            return;
        }
    };
    let host_ok = headers
        .get("host")
        .map(|host| host == &format!("127.0.0.1:{port}") || host == &format!("localhost:{port}"))
        .unwrap_or(false);
    if !host_ok {
        let _ = write_response(
            stream,
            HttpOutcome::error(403, -32003, "invalid Host header"),
        );
        return;
    }
    if let Some(origin) = headers.get("origin") {
        let ok = origin == &format!("http://127.0.0.1:{port}")
            || origin == &format!("http://localhost:{port}");
        if !ok {
            let _ = write_response(
                stream,
                HttpOutcome::error(403, -32004, "invalid Origin header"),
            );
            return;
        }
    }
    if target != "/mcp" {
        let _ = write_response(stream, HttpOutcome::error(404, -32600, "not found"));
        return;
    }
    if method != "POST" {
        let _ = write_response(
            stream,
            HttpOutcome::error(405, -32600, "method not allowed").with_header("Allow", "POST"),
        );
        return;
    }
    if headers.contains_key("transfer-encoding") {
        let _ = write_response(
            stream,
            HttpOutcome::error(400, -32600, "transfer-encoding is not supported"),
        );
        return;
    }
    let content_type_ok = headers
        .get("content-type")
        .map(|value| {
            value
                .split(';')
                .next()
                .unwrap_or("")
                .trim()
                .eq_ignore_ascii_case("application/json")
        })
        .unwrap_or(false);
    if !content_type_ok {
        let _ = write_response(
            stream,
            HttpOutcome::error(415, -32600, "Content-Type must be application/json"),
        );
        return;
    }
    let auth_ok = headers
        .get("authorization")
        .map(|value| {
            let (scheme, rest) = value.split_once(' ').unwrap_or(("", ""));
            scheme.eq_ignore_ascii_case("bearer") && secure_eq(rest.trim(), token)
        })
        .unwrap_or(false)
        || headers
            .get("x-pixweft-token")
            .map(|value| secure_eq(value, token))
            .unwrap_or(false);
    if !auth_ok {
        let _ = write_response(
            stream,
            HttpOutcome::error(401, -32002, "missing or invalid token")
                .with_header("WWW-Authenticate", "Bearer"),
        );
        return;
    }
    let Some(content_length_value) = headers.get("content-length") else {
        let _ = write_response(
            stream,
            HttpOutcome::error(411, -32600, "Content-Length required"),
        );
        return;
    };
    let Ok(content_length) = content_length_value.parse::<usize>() else {
        let _ = write_response(
            stream,
            HttpOutcome::error(400, -32600, "invalid Content-Length"),
        );
        return;
    };
    if content_length > config.max_body {
        let _ = write_response(
            stream,
            HttpOutcome::error(413, -32005, "request body exceeds the limit"),
        );
        // Send the 413 first, then drain a bounded amount of the body so a
        // normal HTTP client (fetch/curl) reads the response instead of a
        // connection reset caused by closing with unread request bytes.
        let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
        let mut remaining = content_length
            .saturating_sub(leftover.len())
            .min(4 * 1024 * 1024);
        let mut scratch = [0u8; 8192];
        while remaining > 0 {
            let want = remaining.min(scratch.len());
            match stream.read(&mut scratch[..want]) {
                Ok(0) | Err(_) => break,
                Ok(n) => remaining -= n,
            }
        }
        return;
    }
    if leftover.len() > content_length {
        let _ = write_response(
            stream,
            HttpOutcome::error(400, -32600, "unexpected trailing body bytes"),
        );
        return;
    }
    let mut body = leftover;
    while body.len() < content_length {
        let remaining = content_length - body.len();
        let mut part = vec![0u8; remaining.min(8192)];
        match stream.read(&mut part) {
            Ok(0) => break,
            Ok(n) => body.extend_from_slice(&part[..n]),
            Err(_) => {
                let _ = write_response(stream, HttpOutcome::error(408, -32600, "request timeout"));
                return;
            }
        }
    }
    if body.len() != content_length {
        let _ = write_response(
            stream,
            HttpOutcome::error(400, -32600, "incomplete request body"),
        );
        return;
    }
    let Ok(message) = serde_json::from_slice::<Value>(&body) else {
        let _ = write_response(stream, HttpOutcome::error(400, -32700, "parse error"));
        return;
    };
    let confirm_header = headers
        .get("x-pixweft-confirm")
        .map(String::as_str)
        .unwrap_or("");
    let outcome = handle_rpc(state, confirm_header, pair_code, message);
    let _ = write_response(stream, outcome);
}

/// Start the server. Prints one startup JSON line to stdout and then serves
/// forever (one request per connection, loopback only).
pub fn serve(config: ServerConfig) -> Result<(), String> {
    let token = match config.token.clone() {
        Some(token) => token,
        None => match std::env::var("PIXWEFT_MCP_TOKEN") {
            Ok(token) if !token.is_empty() => token,
            _ => random_hex(32)?,
        },
    };
    if token.len() < 16 {
        return Err("token must be at least 16 characters".to_string());
    }
    if token.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("token must not contain whitespace or control characters".to_string());
    }
    let pair_code = match config.pair_code.clone() {
        Some(code) => code,
        None => match std::env::var("PIXWEFT_MCP_PAIR_CODE") {
            Ok(code) if !code.is_empty() => code,
            _ => random_hex(8)?,
        },
    };
    if pair_code.len() < 8 {
        return Err("pair code must be at least 8 characters".to_string());
    }
    if pair_code
        .chars()
        .any(|c| c.is_whitespace() || c.is_control())
    {
        return Err("pair code must not contain whitespace or control characters".to_string());
    }
    let document = match &config.project {
        Some(path) => pixel_io::open(path)
            .map_err(|error| format!("cannot open project {}: {error}", path.display()))?,
        None => blank_document(64, 64, "Untitled")
            .map_err(|error| format!("cannot create default document: {}", error.message))?,
    };
    let listener = TcpListener::bind(("127.0.0.1", config.port))
        .map_err(|error| format!("cannot bind 127.0.0.1:{}: {error}", config.port))?;
    let port = listener
        .local_addr()
        .map_err(|error| format!("cannot read local address: {error}"))?
        .port();
    let tools = build_tool_definitions();
    let mut state = ServerState {
        session: Session::from_document(document),
        tools,
    };
    let startup = json!({
        "ok": true,
        "url": format!("http://127.0.0.1:{port}/mcp"),
        "host": "127.0.0.1",
        "port": port,
        "token": token,
        "pairCode": pair_code,
        "protocols": SUPPORTED_PROTOCOLS,
        "tools": state.tools.len(),
    });
    let stdout = io::stdout();
    let mut lock = stdout.lock();
    writeln!(lock, "{startup}").map_err(|error| format!("cannot print startup JSON: {error}"))?;
    lock.flush()
        .map_err(|error| format!("cannot flush startup JSON: {error}"))?;
    drop(lock);
    for incoming in listener.incoming() {
        let mut stream = match incoming {
            Ok(stream) => stream,
            Err(_) => continue,
        };
        // Belt-and-braces: only accept loopback peers.
        match stream.peer_addr() {
            Ok(addr) if addr.ip().is_loopback() => {}
            _ => continue,
        }
        handle_connection(&mut stream, &mut state, &config, &token, &pair_code, port);
    }
    Ok(())
}
