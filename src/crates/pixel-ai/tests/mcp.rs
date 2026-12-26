//! Real-binary protocol, security and workflow tests for `pixel-ai`.
//!
//! Every test spawns the compiled binary on `127.0.0.1:0`, parses the startup
//! JSON line and talks raw HTTP/1.1 over TcpStream (no extra client deps).

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::process::{Child, Command, Stdio};
use std::time::Duration;

use serde_json::{json, Value};

const TOKEN: &str = "test-token-0123456789abcdef";
const PAIR: &str = "testpair1234";

struct TestServer {
    child: Child,
    port: u16,
    startup: Value,
}

impl Drop for TestServer {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn start_server(extra_args: &[&str]) -> TestServer {
    let mut command = Command::new(env!("CARGO_BIN_EXE_pixel-ai"));
    command
        .args(["--port", "0", "--token", TOKEN, "--pair-code", PAIR])
        .args(extra_args)
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = command.spawn().expect("spawn pixel-ai");
    let stdout = child.stdout.take().expect("piped stdout");
    let mut reader = BufReader::new(stdout);
    let mut line = String::new();
    reader.read_line(&mut line).expect("read startup JSON");
    let startup: Value = serde_json::from_str(line.trim()).expect("startup JSON");
    let port = startup["port"].as_u64().expect("startup port") as u16;
    TestServer {
        child,
        port,
        startup,
    }
}

struct Resp {
    status: u16,
    headers: HashMap<String, String>,
    raw_body: String,
    body: Option<Value>,
}

fn http_raw(port: u16, method: &str, path: &str, headers: &[(&str, String)], body: &[u8]) -> Resp {
    let mut request = format!("{method} {path} HTTP/1.1\r\n");
    for (key, value) in headers {
        request.push_str(key);
        request.push_str(": ");
        request.push_str(value);
        request.push_str("\r\n");
    }
    request.push_str("\r\n");
    let mut bytes = request.into_bytes();
    bytes.extend_from_slice(body);
    let mut stream = TcpStream::connect(("127.0.0.1", port)).expect("connect");
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .expect("timeout");
    stream.write_all(&bytes).expect("write request");
    stream.flush().expect("flush");
    let mut response = Vec::new();
    stream.read_to_end(&mut response).expect("read response");
    let text = String::from_utf8_lossy(&response).into_owned();
    let (head, raw_body) = text
        .split_once("\r\n\r\n")
        .map(|(head, body)| (head.to_string(), body.to_string()))
        .unwrap_or((text.clone(), String::new()));
    let mut lines = head.lines();
    let status_line = lines.next().unwrap_or("");
    let status = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse::<u16>().ok())
        .expect("status code");
    let mut parsed_headers = HashMap::new();
    for line in lines {
        if let Some((key, value)) = line.split_once(':') {
            parsed_headers.insert(key.trim().to_ascii_lowercase(), value.trim().to_string());
        }
    }
    let body_json = if raw_body.is_empty() {
        None
    } else {
        serde_json::from_str(&raw_body).ok()
    };
    Resp {
        status,
        headers: parsed_headers,
        raw_body,
        body: body_json,
    }
}

fn post_rpc_with(
    server: &TestServer,
    message: &Value,
    token: Option<&str>,
    confirm: Option<&str>,
    host: Option<String>,
    origin: Option<&str>,
    content_type: &str,
) -> Resp {
    let body = serde_json::to_vec(message).expect("serialize request");
    let mut headers: Vec<(&str, String)> = vec![
        (
            "Host",
            host.unwrap_or_else(|| format!("127.0.0.1:{}", server.port)),
        ),
        ("Content-Type", content_type.to_string()),
        ("Content-Length", body.len().to_string()),
    ];
    if let Some(token) = token {
        headers.push(("Authorization", format!("Bearer {token}")));
    }
    if let Some(confirm) = confirm {
        headers.push(("X-Pixweft-Confirm", confirm.to_string()));
    }
    if let Some(origin) = origin {
        headers.push(("Origin", origin.to_string()));
    }
    http_raw(server.port, "POST", "/mcp", &headers, &body)
}

fn post_rpc(server: &TestServer, message: &Value) -> Resp {
    post_rpc_with(
        server,
        message,
        Some(TOKEN),
        None,
        None,
        None,
        "application/json",
    )
}

fn initialize(server: &TestServer) -> Value {
    let response = post_rpc_with(
        server,
        &json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-06-18",
                "capabilities": {},
                "clientInfo": { "name": "pixel-ai-tests", "version": "0.1.0" }
            }
        }),
        Some(TOKEN),
        Some(PAIR),
        None,
        None,
        "application/json",
    );
    assert_eq!(
        response.status, 200,
        "initialize response: {:?}",
        response.raw_body
    );
    let body = response.body.expect("initialize JSON");
    assert_eq!(body["result"]["serverInfo"]["name"], "pixel-ai");
    body
}

fn rpc(server: &TestServer, method: &str, params: Value) -> Value {
    let response = post_rpc(
        server,
        &json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params }),
    );
    assert_eq!(response.status, 200, "RPC status: {}", response.raw_body);
    response.body.expect("RPC JSON body")
}

fn call_tool(server: &TestServer, name: &str, arguments: Value) -> Value {
    let body = rpc(
        server,
        "tools/call",
        json!({ "name": name, "arguments": arguments }),
    );
    assert!(body.get("error").is_none(), "tool call RPC error: {body}");
    body["result"].clone()
}

fn parse_text(result: &Value) -> Value {
    let text = result["content"]
        .as_array()
        .expect("content array")
        .iter()
        .find(|item| item["type"] == "text")
        .and_then(|item| item["text"].as_str())
        .expect("text content");
    serde_json::from_str(text).expect("tool text JSON")
}

fn tool(server: &TestServer, name: &str, arguments: Value) -> (bool, Value) {
    let result = call_tool(server, name, arguments);
    let is_error = result["isError"].as_bool().expect("isError bool");
    (is_error, parse_text(&result))
}

#[test]
fn startup_reports_loopback_url_and_credentials() {
    let server = start_server(&[]);
    assert_eq!(server.startup["ok"], true);
    assert_eq!(server.startup["host"], "127.0.0.1");
    assert_eq!(server.startup["port"].as_u64(), Some(server.port as u64));
    assert_eq!(
        server.startup["url"],
        format!("http://127.0.0.1:{}/mcp", server.port)
    );
    assert_eq!(server.startup["token"], TOKEN);
    assert_eq!(server.startup["pairCode"], PAIR);
    assert_eq!(server.startup["tools"], 25);
    let protocols = server.startup["protocols"].as_array().expect("protocols");
    assert!(protocols.iter().any(|p| p == "2025-06-18"));
}

#[test]
fn protocol_initialize_list_call_ping_notifications_and_errors() {
    let server = start_server(&[]);

    // Not confirmed yet: a normal request is rejected even with a valid token.
    let unconfirmed = post_rpc(
        &server,
        &json!({ "jsonrpc": "2.0", "id": 7, "method": "ping" }),
    );
    assert_eq!(unconfirmed.status, 403);
    assert_eq!(unconfirmed.body.unwrap()["error"]["code"], -32001);

    // Wrong protocol version cannot confirm the session.
    let bad_version = post_rpc_with(
        &server,
        &json!({
            "jsonrpc": "2.0", "id": 8, "method": "initialize",
            "params": { "protocolVersion": "1999-01-01" }
        }),
        Some(TOKEN),
        Some(PAIR),
        None,
        None,
        "application/json",
    );
    assert_eq!(bad_version.status, 200);
    assert_eq!(bad_version.body.unwrap()["error"]["code"], -32602);

    let initialized = initialize(&server);
    let result = &initialized["result"];
    assert_eq!(result["protocolVersion"], "2025-06-18");
    assert_eq!(result["capabilities"]["tools"]["listChanged"], false);
    assert_eq!(result["serverInfo"]["name"], "pixel-ai");

    // initialized notification -> 202 with empty body.
    let notification = post_rpc(
        &server,
        &json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
    );
    assert_eq!(notification.status, 202);
    assert!(notification.raw_body.is_empty());

    // Unknown notifications are harmless and still 202.
    let other_notification = post_rpc(
        &server,
        &json!({ "jsonrpc": "2.0", "method": "notifications/progress", "params": {} }),
    );
    assert_eq!(other_notification.status, 202);

    let ping = rpc(&server, "ping", json!({}));
    assert_eq!(ping["result"], json!({}));

    let listed = rpc(&server, "tools/list", json!({}));
    let tools = listed["result"]["tools"].as_array().expect("tools array");
    assert_eq!(tools.len(), 25);
    let names: Vec<&str> = tools
        .iter()
        .map(|tool| tool["name"].as_str().expect("tool name"))
        .collect();
    for expected in [
        "document.create",
        "document.inspect",
        "document.render",
        "document.diff",
        "document.qa",
        "document.export",
        "transaction.apply",
        "history.undo",
        "history.redo",
        "selection.mask",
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
    ] {
        assert!(names.contains(&expected), "missing tool {expected}");
    }
    let mut unique = names.clone();
    unique.sort_unstable();
    unique.dedup();
    assert_eq!(unique.len(), names.len(), "duplicate tool names");
    for tool in tools {
        assert_eq!(tool["inputSchema"]["type"], "object");
        assert!(tool.get("description").and_then(Value::as_str).is_some());
    }
    // Direct command schemas carry the shared definitions.
    let stroke = tools
        .iter()
        .find(|t| t["name"] == "cel.stroke")
        .expect("cel.stroke");
    assert!(stroke["inputSchema"]["properties"].get("points").is_some());
    assert!(stroke["inputSchema"].get("$defs").is_some());

    let (is_error, inspect) = tool(&server, "document.inspect", json!({}));
    assert!(!is_error);
    assert_eq!(inspect["ok"], true);
    assert_eq!(inspect["revision"], 1);
    assert_eq!(inspect["document"]["canvas"]["width"], 64);
    assert_eq!(inspect["document"]["canvas"]["height"], 64);
    assert_eq!(inspect["document"]["layerCount"], 1);
    assert_eq!(inspect["document"]["frameCount"], 1);
    assert_eq!(inspect["history"]["undo"], 0);

    // Unknown tool -> JSON-RPC invalid params error.
    let unknown_tool = rpc(
        &server,
        "tools/call",
        json!({ "name": "document.nope", "arguments": {} }),
    );
    assert_eq!(unknown_tool["error"]["code"], -32602);

    // Unknown method -> -32601.
    let unknown_method = rpc(&server, "resources/list", json!({}));
    assert_eq!(unknown_method["error"]["code"], -32601);

    // Wrong jsonrpc version -> -32600.
    let bad_request = post_rpc(
        &server,
        &json!({ "jsonrpc": "1.0", "id": 2, "method": "ping" }),
    );
    assert_eq!(bad_request.status, 200);
    assert_eq!(bad_request.body.unwrap()["error"]["code"], -32600);

    // Malformed JSON -> HTTP 400 + -32700.
    let body = b"{not json";
    let malformed = http_raw(
        server.port,
        "POST",
        "/mcp",
        &[
            ("Host", format!("127.0.0.1:{}", server.port)),
            ("Content-Type", "application/json".to_string()),
            ("Content-Length", body.len().to_string()),
            ("Authorization", format!("Bearer {TOKEN}")),
        ],
        body,
    );
    assert_eq!(malformed.status, 400);
    assert_eq!(malformed.body.unwrap()["error"]["code"], -32700);
}

#[test]
fn security_token_host_origin_confirm_transport_and_body_limit() {
    let server = start_server(&[]);
    let init_request = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": { "protocolVersion": "2025-06-18" }
    });

    // Missing token -> 401.
    let no_token = post_rpc_with(
        &server,
        &init_request,
        None,
        Some(PAIR),
        None,
        None,
        "application/json",
    );
    assert_eq!(no_token.status, 401);

    // Wrong token -> 401.
    let bad_token = post_rpc_with(
        &server,
        &init_request,
        Some("wrong-token-0123456789"),
        Some(PAIR),
        None,
        None,
        "application/json",
    );
    assert_eq!(bad_token.status, 401);

    // Missing confirm header -> 403.
    let no_confirm = post_rpc_with(
        &server,
        &init_request,
        Some(TOKEN),
        None,
        None,
        None,
        "application/json",
    );
    assert_eq!(no_confirm.status, 403);
    assert_eq!(no_confirm.body.unwrap()["error"]["code"], -32001);

    // Wrong confirm header -> 403.
    let bad_confirm = post_rpc_with(
        &server,
        &init_request,
        Some(TOKEN),
        Some("wrongpair123"),
        None,
        None,
        "application/json",
    );
    assert_eq!(bad_confirm.status, 403);

    // Wrong Host -> 403.
    let bad_host = post_rpc_with(
        &server,
        &init_request,
        Some(TOKEN),
        Some(PAIR),
        Some("evil.example".to_string()),
        None,
        "application/json",
    );
    assert_eq!(bad_host.status, 403);

    // Wrong Origin -> 403.
    let bad_origin = post_rpc_with(
        &server,
        &init_request,
        Some(TOKEN),
        Some(PAIR),
        None,
        Some("http://evil.example"),
        "application/json",
    );
    assert_eq!(bad_origin.status, 403);

    // Wrong content type -> 415.
    let bad_content_type = post_rpc_with(
        &server,
        &init_request,
        Some(TOKEN),
        Some(PAIR),
        None,
        None,
        "text/plain",
    );
    assert_eq!(bad_content_type.status, 415);

    // GET -> 405 with Allow, wrong path -> 404.
    let get = http_raw(
        server.port,
        "GET",
        "/mcp",
        &[("Host", format!("127.0.0.1:{}", server.port))],
        b"",
    );
    assert_eq!(get.status, 405);
    assert_eq!(get.headers.get("allow").map(String::as_str), Some("POST"));
    let wrong_path = http_raw(
        server.port,
        "POST",
        "/nope",
        &[
            ("Host", format!("127.0.0.1:{}", server.port)),
            ("Content-Type", "application/json".to_string()),
            ("Content-Length", "2".to_string()),
            ("Authorization", format!("Bearer {TOKEN}")),
        ],
        b"{}",
    );
    assert_eq!(wrong_path.status, 404);

    // Oversized body is rejected before reading, based on Content-Length.
    let too_large = http_raw(
        server.port,
        "POST",
        "/mcp",
        &[
            ("Host", format!("127.0.0.1:{}", server.port)),
            ("Content-Type", "application/json".to_string()),
            ("Content-Length", (1024 * 1024 + 1).to_string()),
            ("Authorization", format!("Bearer {TOKEN}")),
            ("X-Pixweft-Confirm", PAIR.to_string()),
        ],
        b"",
    );
    assert_eq!(too_large.status, 413);

    // Valid Host=localhost and matching Origin are accepted.
    let localhost_host = format!("localhost:{}", server.port);
    let localhost_origin = format!("http://localhost:{}", server.port);
    let ok = post_rpc_with(
        &server,
        &init_request,
        Some(TOKEN),
        Some(PAIR),
        Some(localhost_host),
        Some(&localhost_origin),
        "application/json; charset=utf-8",
    );
    assert_eq!(ok.status, 200, "response: {}", ok.raw_body);
    assert_eq!(ok.body.unwrap()["result"]["protocolVersion"], "2025-06-18");

    // X-Pixweft-Token is an accepted alternative to Authorization.
    let body = b"{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"ping\"}";
    let alternate = http_raw(
        server.port,
        "POST",
        "/mcp",
        &[
            ("Host", format!("127.0.0.1:{}", server.port)),
            ("Content-Type", "application/json".to_string()),
            ("Content-Length", body.len().to_string()),
            ("X-Pixweft-Token", TOKEN.to_string()),
        ],
        body,
    );
    assert_eq!(alternate.status, 200);
    assert_eq!(alternate.body.unwrap()["result"], json!({}));
}

#[test]
fn full_workflow_create_draw_diff_undo_export_and_qa() {
    let server = start_server(&[]);
    initialize(&server);

    // Fresh document has no previous revision to diff against.
    let (is_error, no_diff) = tool(&server, "document.diff", json!({}));
    assert!(is_error);
    assert_eq!(no_diff["error"]["code"], "no_previous_revision");

    let (is_error, created) = tool(
        &server,
        "document.create",
        json!({ "width": 16, "height": 16, "name": "demo" }),
    );
    assert!(!is_error, "create failed: {created}");
    assert_eq!(created["ok"], true);
    assert_eq!(created["revision"], 1);
    assert_eq!(created["dirty"], false);
    assert_eq!(created["document"]["canvas"]["width"], 16);
    assert_eq!(created["document"]["name"], "demo");
    let created_hash = created["documentHash"].as_str().unwrap().to_string();

    let (is_error, painted) = tool(
        &server,
        "cel.paint_pixels",
        json!({
            "layer": "L1",
            "frame": "F0",
            "points": [[2, 3]],
            "color": { "r": 255, "g": 0, "b": 0, "a": 255 }
        }),
    );
    assert!(!is_error, "paint failed: {painted}");
    assert_eq!(painted["ok"], true);
    assert_eq!(painted["revision"], 2);
    assert_eq!(
        painted["changed"],
        json!({ "x": 2, "y": 3, "width": 1, "height": 1 })
    );

    let (_, inspected) = tool(&server, "document.inspect", json!({}));
    assert_eq!(inspected["revision"], 2);
    assert_eq!(inspected["dirty"], true);
    assert_eq!(inspected["history"]["undo"], 1);
    assert_eq!(inspected["document"]["layerCount"], 1);
    assert_ne!(inspected["documentHash"], created_hash);

    let (is_error, diff) = tool(&server, "document.diff", json!({}));
    assert!(!is_error, "diff failed: {diff}");
    assert_eq!(diff["identical"], false);
    assert_eq!(diff["fromRevision"], 1);
    assert_eq!(diff["toRevision"], 2);
    assert_eq!(diff["pixels"]["comparable"], true);
    assert_eq!(diff["pixels"]["totalChangedPixels"], 1);
    assert_eq!(
        diff["pixels"]["bounds"],
        json!({ "x": 2, "y": 3, "width": 1, "height": 1 })
    );
    assert_eq!(diff["pixels"]["changedFrames"][0]["changedPixels"], 1);

    let rendered = call_tool(
        &server,
        "document.render",
        json!({ "frame": 0, "scale": 1 }),
    );
    assert_eq!(rendered["isError"], false);
    let content = rendered["content"].as_array().unwrap();
    assert_eq!(content[0]["type"], "image");
    assert_eq!(content[0]["mimeType"], "image/png");
    assert!(!content[0]["data"].as_str().unwrap().is_empty());
    let render_meta = parse_text(&rendered);
    assert_eq!(render_meta["width"], 16);
    assert_eq!(render_meta["height"], 16);
    assert!(render_meta["pixelHash"].as_str().is_some());

    let (is_error, exported) = tool(
        &server,
        "document.export",
        json!({ "frame": 0, "scale": 2 }),
    );
    assert!(!is_error, "export failed: {exported}");
    assert_eq!(exported["width"], 32);
    assert_eq!(exported["height"], 32);
    assert_eq!(exported["background"], true);
    let png_b64 = exported["pngBase64"].as_str().unwrap();
    use base64::Engine as _;
    let png = base64::engine::general_purpose::STANDARD
        .decode(png_b64)
        .expect("valid base64");
    assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");

    let (is_error, qa) = tool(&server, "document.qa", json!({}));
    assert!(!is_error, "qa failed: {qa}");
    assert_eq!(qa["ok"], true);
    assert_eq!(qa["path"], "mcp://session");
    assert_eq!(qa["document"]["canvas"]["width"], 16);
    assert_eq!(qa["checks"].as_array().unwrap().len(), 6);
    let check_ids: Vec<&str> = qa["checks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|check| check["id"].as_str().unwrap())
        .collect();
    assert_eq!(
        check_ids,
        ["canvas", "layers", "frames", "cels", "tags", "render"]
    );
    assert_eq!(qa["frameStats"][0]["nonTransparentPixels"], 1);
    assert_eq!(qa["frameStats"][0]["opaquePixels"], 1);
    assert_eq!(qa["frameStats"][0]["empty"], false);

    // Undo returns to the created hash (undo bumps revision to 3).
    let (is_error, undone) = tool(&server, "history.undo", json!({}));
    assert!(!is_error, "undo failed: {undone}");
    assert_eq!(undone["undone"], 1);
    assert_eq!(undone["revision"], 3);
    assert_eq!(undone["documentHash"], created_hash);
    assert_eq!(undone["dirty"], false);
    assert_eq!(undone["history"]["undo"], 0);
    assert_eq!(undone["history"]["redo"], 1);

    let (_, after_undo) = tool(&server, "document.inspect", json!({}));
    assert_eq!(after_undo["documentHash"], created_hash);

    // Redo reapplies the paint; a second redo fails cleanly.
    let (is_error, redone) = tool(&server, "history.redo", json!({}));
    assert!(!is_error, "redo failed: {redone}");
    assert_eq!(redone["redone"], 1);
    assert_eq!(redone["dirty"], true);
    assert_eq!(redone["history"]["undo"], 1);
    assert_eq!(redone["history"]["redo"], 0);
    let painted_hash = redone["documentHash"].as_str().unwrap().to_string();
    let (is_error, second_redo) = tool(&server, "history.redo", json!({}));
    assert!(is_error);
    assert_eq!(second_redo["error"]["code"], "conflict");

    // Explicit revision range diff still finds retained snapshots 1 -> 2.
    let (is_error, ranged) = tool(
        &server,
        "document.diff",
        json!({ "fromRevision": 1, "toRevision": 2 }),
    );
    assert!(!is_error, "ranged diff failed: {ranged}");
    assert_eq!(ranged["pixels"]["totalChangedPixels"], 1);
    assert_eq!(ranged["fromHash"], created_hash);
    assert_eq!(ranged["toHash"], painted_hash);

    let (is_error, old_missing) = tool(&server, "document.diff", json!({ "fromRevision": 999 }));
    assert!(is_error);
    assert_eq!(old_missing["error"]["code"], "not_found");
}

#[test]
fn transaction_apply_is_atomic_and_undo_restores_initial_hash() {
    let server = start_server(&[]);
    initialize(&server);
    let (_, created) = tool(
        &server,
        "document.create",
        json!({ "width": 8, "height": 8, "name": "batch" }),
    );
    let initial_hash = created["documentHash"].as_str().unwrap().to_string();

    let commands = json!([
        {
            "id": "layer.add", "version": 1,
            "params": { "id": "L2", "name": "Second", "index": null }
        },
        {
            "id": "cel.paint_pixels", "version": 1,
            "params": {
                "layer": "L1", "frame": "F0",
                "points": [[0, 0], [1, 0]],
                "color": { "r": 0, "g": 255, "b": 0, "a": 255 }
            }
        }
    ]);
    let (is_error, applied) = tool(
        &server,
        "transaction.apply",
        json!({ "commands": commands }),
    );
    assert!(!is_error, "apply failed: {applied}");
    assert_eq!(applied["ok"], true);
    assert_eq!(applied["applied"], 2);
    assert_eq!(applied["revision"], 2);
    let applied_hash = applied["documentHash"].as_str().unwrap().to_string();
    assert_ne!(applied_hash, initial_hash);

    let (_, inspected) = tool(&server, "document.inspect", json!({}));
    assert_eq!(inspected["document"]["layerCount"], 2);
    assert_eq!(inspected["history"]["undo"], 1);

    // One undo reverses both commands and restores the exact initial hash.
    let (is_error, undone) = tool(&server, "history.undo", json!({}));
    assert!(!is_error, "undo failed: {undone}");
    assert_eq!(undone["documentHash"], initial_hash);
    let (_, after_undo) = tool(&server, "document.inspect", json!({}));
    assert_eq!(after_undo["document"]["layerCount"], 1);
    assert_eq!(after_undo["documentHash"], initial_hash);

    let (_, redone) = tool(&server, "history.redo", json!({}));
    assert_eq!(redone["documentHash"], applied_hash);

    // Failed batch rolls back the first command and leaves state untouched.
    let bad_commands = json!([
        {
            "id": "cel.paint_pixels", "version": 1,
            "params": {
                "layer": "L1", "frame": "F0",
                "points": [[5, 5]],
                "color": { "r": 0, "g": 0, "b": 255, "a": 255 }
            }
        },
        { "id": "layer.remove", "version": 1, "params": { "id": "NOPE" } }
    ]);
    let (is_error, failed) = tool(
        &server,
        "transaction.apply",
        json!({ "commands": bad_commands }),
    );
    assert!(is_error);
    assert_eq!(failed["error"]["code"], "not_found");
    let (_, after_failed) = tool(&server, "document.inspect", json!({}));
    assert_eq!(after_failed["documentHash"], applied_hash);
    assert_eq!(after_failed["revision"], redone["revision"]);
    assert_eq!(after_failed["history"]["undo"], 1);

    // Non-atomic guards: malformed command is rejected before touching state.
    let malformed = json!([{ "id": "cel.paint_pixels", "version": 99, "params": {} }]);
    let (is_error, rejected) = tool(
        &server,
        "transaction.apply",
        json!({ "commands": malformed }),
    );
    assert!(is_error);
    assert_eq!(rejected["error"]["code"], "unsupported_version");
    let (_, unchanged) = tool(&server, "document.inspect", json!({}));
    assert_eq!(unchanged["documentHash"], applied_hash);
}

#[test]
fn destructive_and_batch_operations_require_confirmation() {
    let server = start_server(&[]);
    initialize(&server);
    let (_, created) = tool(
        &server,
        "document.create",
        json!({ "width": 8, "height": 8, "name": "first" }),
    );
    assert_eq!(created["dirty"], false);
    let (is_error, painted) = tool(
        &server,
        "cel.paint_pixels",
        json!({
            "layer": "L1", "frame": "F0", "points": [[0, 0]],
            "color": { "r": 1, "g": 2, "b": 3, "a": 255 }
        }),
    );
    assert!(!is_error, "paint failed: {painted}");
    let dirty_hash = painted["documentHash"].as_str().unwrap().to_string();

    // Replacing a dirty document needs confirmation.
    let create_args = json!({ "width": 10, "height": 10, "name": "second" });
    let (is_error, required) = tool(&server, "document.create", create_args.clone());
    assert!(is_error);
    assert_eq!(required["error"]["code"], "confirmation_required");
    let token = required["error"]["confirmationToken"]
        .as_str()
        .expect("confirmationToken")
        .to_string();
    assert!(required["error"]["expiresInMs"].as_u64().unwrap() > 0);

    // State is untouched while waiting for confirmation.
    let (_, still) = tool(&server, "document.inspect", json!({}));
    assert_eq!(still["documentHash"], dirty_hash);
    assert_eq!(still["document"]["name"], "first");

    // Wrong token is rejected.
    let (is_error, wrong) = tool(
        &server,
        "document.create",
        json!({ "width": 10, "height": 10, "name": "second", "confirm": "bad-token" }),
    );
    assert!(is_error);
    assert_eq!(wrong["error"]["code"], "confirmation_invalid");

    // Changed arguments do not match the pending fingerprint.
    let (is_error, mismatch) = tool(
        &server,
        "document.create",
        json!({ "width": 12, "height": 10, "name": "second", "confirm": token }),
    );
    assert!(is_error);
    assert_eq!(mismatch["error"]["code"], "confirmation_invalid");

    // Exact same arguments + token succeeds.
    let confirmed_args = json!({ "width": 10, "height": 10, "name": "second", "confirm": token });
    let (is_error, replaced) = tool(&server, "document.create", confirmed_args);
    assert!(!is_error, "confirmed create failed: {replaced}");
    assert_eq!(replaced["document"]["canvas"]["width"], 10);
    assert_eq!(replaced["dirty"], false);

    // Token was consumed; reusing it fails.
    let (is_error, _) = tool(
        &server,
        "cel.paint_pixels",
        json!({
            "layer": "L1", "frame": "F0", "points": [[0, 0]],
            "color": { "r": 9, "g": 9, "b": 9, "a": 255 }
        }),
    );
    assert!(!is_error);
    let (is_error, reused) = tool(
        &server,
        "document.create",
        json!({ "width": 11, "height": 11, "name": "third", "confirm": token }),
    );
    assert!(is_error);
    assert_eq!(reused["error"]["code"], "confirmation_invalid");

    // Batch of 9 needs confirmation; 8 does not.
    let command = |x: i64| {
        json!({
            "id": "cel.paint_pixels", "version": 1,
            "params": {
                "layer": "L1", "frame": "F0", "points": [[x, 0]],
                "color": { "r": 40, "g": 50, "b": 60, "a": 255 }
            }
        })
    };
    let eight: Vec<Value> = (0..8).map(command).collect();
    let (is_error, applied_eight) =
        tool(&server, "transaction.apply", json!({ "commands": eight }));
    assert!(!is_error, "8-command batch failed: {applied_eight}");
    assert_eq!(applied_eight["applied"], 8);
    let before_nine = applied_eight["documentHash"].as_str().unwrap().to_string();

    let nine: Vec<Value> = (0..9).map(|x| command(x + 1)).collect();
    let (is_error, batch_required) =
        tool(&server, "transaction.apply", json!({ "commands": nine }));
    assert!(is_error);
    assert_eq!(batch_required["error"]["code"], "confirmation_required");
    let batch_token = batch_required["error"]["confirmationToken"]
        .as_str()
        .unwrap()
        .to_string();
    let (_, unchanged_batch) = tool(&server, "document.inspect", json!({}));
    assert_eq!(unchanged_batch["documentHash"], before_nine);

    let (is_error, applied_nine) = tool(
        &server,
        "transaction.apply",
        json!({ "commands": nine, "confirm": batch_token }),
    );
    assert!(!is_error, "confirmed batch failed: {applied_nine}");
    assert_eq!(applied_nine["applied"], 9);
    assert_eq!(applied_nine["history"]["undo"], 3);
}

#[test]
fn selection_mask_expected_revision_and_no_path_arguments() {
    let server = start_server(&[]);
    initialize(&server);
    let (_, created) = tool(
        &server,
        "document.create",
        json!({ "width": 8, "height": 8, "name": "sel" }),
    );
    let created_hash = created["documentHash"].as_str().unwrap().to_string();

    let (is_error, rect) = tool(
        &server,
        "selection.mask",
        json!({ "kind": "rect", "x": 1, "y": 2, "width": 3, "height": 2 }),
    );
    assert!(!is_error, "selection failed: {rect}");
    assert_eq!(rect["count"], 6);
    assert_eq!(rect["empty"], false);
    assert_eq!(
        rect["bounds"],
        json!({ "x": 1, "y": 2, "width": 3, "height": 2 })
    );
    assert_eq!(rect["mask"]["bounds"]["width"], 3);
    assert!(rect["mask"].get("bits").is_none());

    let (is_error, ellipse) = tool(
        &server,
        "selection.mask",
        json!({ "kind": "ellipse", "x": 0, "y": 0, "width": 5, "height": 5 }),
    );
    assert!(!is_error, "ellipse failed: {ellipse}");
    assert!(ellipse["count"].as_u64().unwrap() > 0);
    assert!(ellipse["mask"]["bits"].as_str().is_some());

    // Bad selection inputs are tool errors, not protocol errors.
    let (is_error, zero) = tool(
        &server,
        "selection.mask",
        json!({ "kind": "rect", "x": 0, "y": 0, "width": 0, "height": 2 }),
    );
    assert!(is_error);
    assert_eq!(zero["error"]["code"], "invalid");
    let (is_error, extra) = tool(
        &server,
        "selection.mask",
        json!({ "kind": "rect", "x": 0, "y": 0, "width": 2, "height": 2, "path": "x" }),
    );
    assert!(is_error);
    assert_eq!(extra["error"]["code"], "invalid");

    // expectedRevision mismatch rejects without changing the hash.
    let (is_error, conflict) = tool(
        &server,
        "cel.paint_pixels",
        json!({
            "layer": "L1", "frame": "F0", "points": [[1, 1]],
            "color": { "r": 1, "g": 1, "b": 1, "a": 255 },
            "expectedRevision": 99
        }),
    );
    assert!(is_error);
    assert_eq!(conflict["error"]["code"], "conflict");
    let (_, unchanged) = tool(&server, "document.inspect", json!({}));
    assert_eq!(unchanged["documentHash"], created_hash);
    assert_eq!(unchanged["revision"], 1);

    let (is_error, ok) = tool(
        &server,
        "cel.paint_pixels",
        json!({
            "layer": "L1", "frame": "F0", "points": [[1, 1]],
            "color": { "r": 1, "g": 1, "b": 1, "a": 255 },
            "expectedRevision": 1
        }),
    );
    assert!(!is_error, "paint with expectedRevision failed: {ok}");
    assert_eq!(ok["revision"], 2);

    // Tools never accept file paths.
    for (name, args) in [
        ("document.export", json!({ "path": "out.png" })),
        ("document.inspect", json!({ "path": "a.pxproj" })),
        (
            "cel.paint_pixels",
            json!({
                "layer": "L1", "frame": "F0", "points": [[0, 0]],
                "color": { "r": 1, "g": 1, "b": 1, "a": 255 },
                "path": "a.pxproj"
            }),
        ),
    ] {
        let (is_error, rejected) = tool(&server, name, args);
        assert!(is_error, "{name} should reject path argument");
        assert_eq!(rejected["error"]["code"], "invalid");
    }
}

#[test]
fn opens_project_from_startup_flag_only() {
    let fixture = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../pixel-io/tests/fixtures/pxproj/frames_tags_animation.pxproj"
    );
    let server = start_server(&["--project", fixture]);
    initialize(&server);
    let (is_error, inspect) = tool(&server, "document.inspect", json!({}));
    assert!(!is_error, "inspect failed: {inspect}");
    assert_eq!(inspect["document"]["frameCount"], 4);
    assert_eq!(inspect["revision"], 1);
    assert_eq!(inspect["dirty"], false);

    let (is_error, qa) = tool(&server, "document.qa", json!({}));
    assert!(!is_error, "qa failed: {qa}");
    assert_eq!(qa["ok"], true);
    assert_eq!(qa["frameStats"].as_array().unwrap().len(), 4);

    let (is_error, exported) = tool(&server, "document.export", json!({ "frame": 1 }));
    assert!(!is_error, "export failed: {exported}");
    assert!(exported["bytes"].as_u64().unwrap() > 0);
    assert_eq!(exported["width"], inspect["document"]["canvas"]["width"]);
}
