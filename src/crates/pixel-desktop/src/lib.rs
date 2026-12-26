//! Tauri v2 shell for the existing Web/PWA editor (desktop + Android).
//!
//! The web shell is served from `src/web` and keeps using the WASM core. File
//! I/O is deliberately limited to two commands: one native open dialog that
//! returns the chosen bytes, and one native save dialog that writes atomically.
//! No filesystem plugin or arbitrary path access is exposed to the webview.
//! On Android the dialog plugin returns `content://` URIs, which are read and
//! written through the Android content resolver instead of filesystem paths.

use std::borrow::Cow;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use base64::Engine;
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::WebviewWindow;
use tauri_plugin_dialog::DialogExt;

#[cfg(target_os = "android")]
mod android;

/// Largest file the open dialog will read; matches the `.pxproj` container cap.
const MAX_OPEN_BYTES: u64 = pixel_io::limits::MAX_ARCHIVE_BYTES;
/// Folder import limits: at most 512 `.pxproj` files and 512 MiB total bytes.
/// Each file is still bounded by `MAX_OPEN_BYTES`.
const MAX_FOLDER_FILES: usize = 512;
const MAX_FOLDER_TOTAL_BYTES: u64 = 512 * 1024 * 1024;
const MAX_FOLDER_DEPTH: usize = 32;
/// Largest payload the save command accepts (desktop and Android fallback).
const MAX_SAVE_BYTES: usize = pixel_io::limits::MAX_ARCHIVE_BYTES as usize;

/// Serializable outcome of a save-dialog write.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveResult {
    saved: bool,
    file_name: String,
    bytes: usize,
}

fn dialog_filter(kind: &str) -> (&'static str, &'static [&'static str]) {
    match kind {
        "png" => ("PNG image", &["png"]),
        "project" => ("Project files", &["pxproj", "zip"]),
        "import" => (
            "Projects, PNG and Aseprite",
            &["pxproj", "zip", "png", "aseprite"],
        ),
        "image" => ("Images", &["png", "jpg", "jpeg", "webp"]),
        "json" => ("JSON", &["json"]),
        "gpl" => ("GIMP palette", &["gpl"]),
        _ => ("All files", &["*"]),
    }
}

/// Android maps extension filters to MIME types; `.pxproj` and `.aseprite` have
/// no standard MIME type, so the document picker hides those files. Generic
/// project/import pickers therefore stay unfiltered on Android; desktop always
/// applies the extension filter.
fn dialog_filter_for_platform(
    kind: &str,
    android: bool,
) -> Option<(&'static str, &'static [&'static str])> {
    if android && matches!(kind, "import" | "project") {
        None
    } else {
        Some(dialog_filter(kind))
    }
}

fn sanitize_file_name(raw: &str) -> String {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or(raw);
    let cleaned: String = base
        .chars()
        .filter(|c| !c.is_control() && !matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*'))
        .take(160)
        .collect();
    let cleaned = cleaned.trim().trim_matches('.').to_string();
    if cleaned.is_empty() {
        "export.bin".to_string()
    } else {
        cleaned
    }
}

fn percent_decode(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            let hi = (bytes[index + 1] as char).to_digit(16);
            let lo = (bytes[index + 2] as char).to_digit(16);
            if let (Some(hi), Some(lo)) = (hi, lo) {
                out.push(((hi << 4) | lo) as u8);
                index += 3;
                continue;
            }
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn frame_opened_file(name: &str, bytes: &[u8]) -> Result<Vec<u8>, String> {
    let name_bytes = name.as_bytes();
    let name_len = u32::try_from(name_bytes.len()).map_err(|_| "文件名过长".to_string())?;
    let mut out = Vec::with_capacity(4 + name_bytes.len() + bytes.len());
    out.extend_from_slice(&name_len.to_le_bytes());
    out.extend_from_slice(name_bytes);
    out.extend_from_slice(bytes);
    Ok(out)
}

#[cfg(test)]
fn parse_opened_file(framed: &[u8]) -> Option<(String, &[u8])> {
    let header = framed.get(..4)?;
    let name_len = u32::from_le_bytes([header[0], header[1], header[2], header[3]]) as usize;
    let name = framed.get(4..4 + name_len)?;
    let data = framed.get(4 + name_len..)?;
    Some((String::from_utf8_lossy(name).into_owned(), data))
}

fn frame_opened_folder(files: &[(String, Vec<u8>)]) -> Result<Vec<u8>, String> {
    let count = u32::try_from(files.len()).map_err(|_| "文件数量过多".to_string())?;
    let mut out = Vec::new();
    out.extend_from_slice(&count.to_le_bytes());
    for (name, data) in files {
        let name_bytes = name.as_bytes();
        let name_len = u32::try_from(name_bytes.len()).map_err(|_| "文件名过长".to_string())?;
        let data_len = u32::try_from(data.len()).map_err(|_| "文件过大".to_string())?;
        out.extend_from_slice(&name_len.to_le_bytes());
        out.extend_from_slice(name_bytes);
        out.extend_from_slice(&data_len.to_le_bytes());
        out.extend_from_slice(data);
    }
    Ok(out)
}

#[cfg(test)]
fn parse_opened_folder(framed: &[u8]) -> Option<Vec<(String, Vec<u8>)>> {
    let count = u32::from_le_bytes(framed.get(..4)?.try_into().ok()?) as usize;
    let mut at = 4usize;
    let mut files = Vec::with_capacity(count);
    for _ in 0..count {
        let name_len = u32::from_le_bytes(framed.get(at..at + 4)?.try_into().ok()?) as usize;
        at += 4;
        let name = String::from_utf8_lossy(framed.get(at..at + name_len)?).into_owned();
        at += name_len;
        let data_len = u32::from_le_bytes(framed.get(at..at + 4)?.try_into().ok()?) as usize;
        at += 4;
        let data = framed.get(at..at + data_len)?.to_vec();
        at += data_len;
        files.push((name, data));
    }
    if at != framed.len() {
        return None;
    }
    Some(files)
}

fn collect_pxproj_files(
    dir: &Path,
    prefix: &str,
    depth: usize,
    out: &mut Vec<PathBuf>,
) -> Result<(), String> {
    if depth > MAX_FOLDER_DEPTH {
        return Ok(());
    }
    let entries = fs::read_dir(dir).map_err(|e| format!("无法读取文件夹：{e}"))?;
    let mut names = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|e| format!("无法读取文件夹条目：{e}"))?;
        names.push(entry.file_name().to_string_lossy().into_owned());
    }
    names.sort();
    for name in names {
        let path = dir.join(&name);
        let meta = match fs::symlink_metadata(&path) {
            Ok(meta) => meta,
            Err(_) => continue,
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        let rel = if prefix.is_empty() {
            name.clone()
        } else {
            format!("{prefix}/{name}")
        };
        if meta.is_dir() {
            collect_pxproj_files(&path, &rel, depth + 1, out)?;
        } else if meta.is_file()
            && name.to_ascii_lowercase().ends_with(".pxproj")
            && !name.starts_with("._")
            && !rel.split('/').any(|part| part == "__MACOSX")
        {
            if out.len() >= MAX_FOLDER_FILES {
                return Err(format!("文件夹中的工程数量超过上限（{MAX_FOLDER_FILES}）"));
            }
            out.push(path);
        }
    }
    Ok(())
}

fn read_pxproj_folder(root: &Path) -> Result<Vec<(String, Vec<u8>)>, String> {
    let mut paths = Vec::new();
    collect_pxproj_files(root, "", 0, &mut paths)?;
    let mut files = Vec::with_capacity(paths.len());
    let mut total: u64 = 0;
    for path in paths {
        let rel = path
            .strip_prefix(root)
            .map_err(|_| "无法计算相对路径".to_string())?
            .to_string_lossy()
            .replace('\\', "/");
        let mut file = fs::File::open(&path).map_err(|e| format!("无法打开 {rel}：{e}"))?;
        let mut bytes = Vec::new();
        let mut limited = (&mut file).take(MAX_OPEN_BYTES + 1);
        limited
            .read_to_end(&mut bytes)
            .map_err(|e| format!("无法读取 {rel}：{e}"))?;
        if bytes.len() as u64 > MAX_OPEN_BYTES {
            return Err(format!("{rel} 超过文件大小上限"));
        }
        total = total.saturating_add(bytes.len() as u64);
        if total > MAX_FOLDER_TOTAL_BYTES {
            return Err("文件夹内工程总量超过上限".to_string());
        }
        files.push((rel, bytes));
    }
    Ok(files)
}

fn resolve_save_path(path: PathBuf, suggested: &str) -> Result<PathBuf, String> {
    if path.extension().is_some() {
        return Ok(path);
    }
    let Some(ext) = Path::new(suggested).extension().and_then(|e| e.to_str()) else {
        return Ok(path);
    };
    if ext.is_empty() {
        return Ok(path);
    }
    let mut candidate = path;
    candidate.set_extension(ext);
    if candidate.exists() {
        return Err(format!(
            "目标 {} 已存在；请直接选择要覆盖的文件或输入完整文件名",
            candidate.display()
        ));
    }
    Ok(candidate)
}

fn dialog_filter_for_name(file_name: &str) -> (&'static str, &'static [&'static str]) {
    let ext = Path::new(file_name)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase());
    match ext.as_deref() {
        Some("pxproj") => ("Project files", &["pxproj"]),
        Some("png") => ("PNG image", &["png"]),
        Some("gif") => ("GIF image", &["gif"]),
        Some("apng") => ("Animated PNG", &["apng"]),
        Some("json") => ("JSON", &["json"]),
        Some("zip") => ("ZIP archive", &["zip"]),
        Some("gpl") => ("GIMP palette", &["gpl"]),
        _ => ("All files", &["*"]),
    }
}

fn read_local_file(path: &Path) -> Result<(String, Vec<u8>), String> {
    let pre = fs::metadata(path).map_err(|e| format!("读取文件失败：{e}"))?;
    if !pre.is_file() {
        return Err("只能打开普通文件".to_string());
    }
    #[cfg(unix)]
    let file = {
        use std::os::unix::fs::OpenOptionsExt;
        fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NONBLOCK)
            .open(path)
            .map_err(|e| format!("读取文件失败：{e}"))?
    };
    #[cfg(not(unix))]
    let file = fs::File::open(path).map_err(|e| format!("读取文件失败：{e}"))?;
    let meta = file
        .metadata()
        .map_err(|e| format!("无法读取文件信息：{e}"))?;
    if !meta.is_file() {
        return Err("只能打开普通文件".to_string());
    }
    if meta.len() > MAX_OPEN_BYTES {
        return Err(format!(
            "文件过大（{} 字节，超过 {} MiB）",
            meta.len(),
            MAX_OPEN_BYTES / (1024 * 1024)
        ));
    }
    let mut bytes = Vec::new();
    file.take(MAX_OPEN_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("读取文件失败：{e}"))?;
    if bytes.len() as u64 > MAX_OPEN_BYTES {
        return Err(format!(
            "文件过大（超过 {} MiB）",
            MAX_OPEN_BYTES / (1024 * 1024)
        ));
    }
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| "文件名无效".to_string())?
        .to_string();
    Ok((name, bytes))
}

/// Open a native file dialog and return `[u32 name length][name][bytes]` as one
/// raw IPC response. An empty response means the user cancelled.
#[tauri::command]
async fn desktop_open_file(window: WebviewWindow, kind: String) -> Result<Response, String> {
    let dialog = window.dialog().file();
    #[cfg(desktop)]
    let dialog = dialog.set_parent(&window);
    let dialog = match dialog_filter_for_platform(&kind, cfg!(target_os = "android")) {
        Some((label, extensions)) => dialog.add_filter(label, extensions),
        None => dialog,
    };
    let picked = dialog.set_title("打开").blocking_pick_file();
    let Some(file) = picked else {
        return Ok(Response::new(Vec::new()));
    };
    #[cfg(target_os = "android")]
    if let tauri_plugin_dialog::FilePath::Url(url) = &file {
        if url.scheme() == "content" {
            let (name, bytes) = android::read_uri(&window, url.as_str())?;
            let framed = frame_opened_file(&name, &bytes)?;
            return Ok(Response::new(framed));
        }
    }
    let path = file
        .into_path()
        .map_err(|e| format!("无法读取文件路径：{e}"))?;
    let (name, bytes) = read_local_file(&path)?;
    let framed = frame_opened_file(&name, &bytes)?;
    Ok(Response::new(framed))
}

/// Pick a folder on desktop and return every `.pxproj` inside it (recursive,
/// no symlinks) framed as `[u32 count]` followed by
/// `[u32 name_len][name][u32 data_len][data]` entries. On Android the web layer
/// uses the SAF tree picker bridge instead.
#[tauri::command]
async fn desktop_open_folder(window: WebviewWindow) -> Result<Response, String> {
    #[cfg(desktop)]
    {
        let picked = window
            .dialog()
            .file()
            .set_parent(&window)
            .set_title("选择包含工程的文件夹")
            .blocking_pick_folder();
        let Some(folder) = picked else {
            return Ok(Response::new(Vec::new()));
        };
        let dir = folder
            .into_path()
            .map_err(|e| format!("无法读取文件夹路径：{e}"))?;
        let files = read_pxproj_folder(&dir)?;
        Ok(Response::new(frame_opened_folder(&files)?))
    }
    #[cfg(not(desktop))]
    {
        let _ = window;
        Err("当前平台不支持原生目录选择".to_string())
    }
}

/// Save raw request bytes to a user-chosen path using the shell's atomic write.
/// Desktop passes raw binary plus a URL-encoded `x-filename` header; Android
/// passes `{ filename, data: base64 }` JSON because its IPC bridge has no raw
/// request body. The path or content URI always comes from the native dialog.
#[tauri::command]
async fn desktop_save_file(
    window: WebviewWindow,
    request: Request<'_>,
) -> Result<SaveResult, String> {
    let (payload, raw_name): (Cow<'_, [u8]>, String) = match request.body() {
        InvokeBody::Raw(bytes) => {
            let header = request
                .headers()
                .get("x-filename")
                .and_then(|value| value.to_str().ok())
                .ok_or_else(|| "缺少文件名".to_string())?;
            (Cow::Borrowed(bytes.as_slice()), percent_decode(header))
        }
        InvokeBody::Json(value) => {
            let name = value
                .get("filename")
                .and_then(|item| item.as_str())
                .ok_or_else(|| "缺少文件名".to_string())?;
            let encoded = value
                .get("data")
                .and_then(|item| item.as_str())
                .ok_or_else(|| "缺少保存内容".to_string())?;
            let max_encoded = MAX_SAVE_BYTES.div_ceil(3) * 4;
            if encoded.len() > max_encoded {
                return Err(format!(
                    "保存内容过大（超过 {} MiB）",
                    MAX_SAVE_BYTES / (1024 * 1024)
                ));
            }
            let decoded = base64::engine::general_purpose::STANDARD
                .decode(encoded)
                .map_err(|e| format!("保存内容编码无效：{e}"))?;
            if decoded.len() > MAX_SAVE_BYTES {
                return Err(format!(
                    "保存内容过大（超过 {} MiB）",
                    MAX_SAVE_BYTES / (1024 * 1024)
                ));
            }
            (Cow::Owned(decoded), name.to_string())
        }
    };
    if payload.len() > MAX_SAVE_BYTES {
        return Err(format!(
            "保存内容过大（超过 {} MiB）",
            MAX_SAVE_BYTES / (1024 * 1024)
        ));
    }
    let suggested = sanitize_file_name(&raw_name);
    let bytes = payload.as_ref();
    let (label, extensions) = dialog_filter_for_name(&suggested);
    let dialog = window.dialog().file();
    #[cfg(desktop)]
    let dialog = dialog.set_parent(&window);
    let picked = dialog
        .set_title("保存")
        .set_file_name(&suggested)
        .add_filter(label, extensions)
        .blocking_save_file();
    let Some(file) = picked else {
        return Ok(SaveResult {
            saved: false,
            file_name: suggested,
            bytes: bytes.len(),
        });
    };
    #[cfg(target_os = "android")]
    if let tauri_plugin_dialog::FilePath::Url(url) = &file {
        if url.scheme() == "content" {
            let len = payload.len();
            let owned = match payload {
                Cow::Borrowed(data) => data.to_vec(),
                Cow::Owned(data) => data,
            };
            android::write_uri(&window, url.as_str(), owned)?;
            return Ok(SaveResult {
                saved: true,
                file_name: suggested,
                bytes: len,
            });
        }
    }
    let path = file
        .into_path()
        .map_err(|e| format!("无法读取保存路径：{e}"))?;
    let path = resolve_save_path(path, &suggested)?;
    pixel_io::write_atomic(&path, bytes).map_err(|e| format!("写入失败：{e}"))?;
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(&suggested)
        .to_string();
    Ok(SaveResult {
        saved: true,
        file_name,
        bytes: bytes.len(),
    })
}

/// Largest `.pxproj` a sync request may upload or download.
const MAX_SYNC_BODY_BYTES: usize = 2 * 1024 * 1024;
/// Small allowance for WebDAV XML listings on top of a project payload.
const MAX_SYNC_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
const DEFAULT_SYNC_TIMEOUT_MS: u64 = 15_000;
const MAX_SYNC_TIMEOUT_MS: u64 = 60_000;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncHttpRequest {
    method: String,
    url: String,
    #[serde(default)]
    headers: std::collections::BTreeMap<String, String>,
    /// Base64-encoded request body; required for PUT and optional otherwise.
    #[serde(default)]
    body_base64: String,
    #[serde(default)]
    timeout_ms: Option<u64>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct SyncHttpResponse {
    status: u16,
    headers: std::collections::BTreeMap<String, String>,
    /// Base64-encoded response bytes.
    body_base64: String,
}

/// Only the methods and headers the sync providers actually need. This keeps
/// the native transport narrower than a general HTTP proxy.
fn validate_sync_method(method: &str) -> Result<reqwest::Method, String> {
    let upper = method.trim().to_ascii_uppercase();
    if !matches!(
        upper.as_str(),
        "GET" | "HEAD" | "PUT" | "DELETE" | "PROPFIND" | "MKCOL"
    ) {
        return Err("同步请求方法不受支持".to_string());
    }
    reqwest::Method::from_bytes(upper.as_bytes()).map_err(|_| "同步请求方法无效".to_string())
}

fn validate_sync_url(raw: &str) -> Result<reqwest::Url, String> {
    let url = reqwest::Url::parse(raw.trim()).map_err(|_| "WebDAV 地址无效".to_string())?;
    if url.scheme() != "http" && url.scheme() != "https" {
        return Err("WebDAV 地址只支持 http:// 或 https://".to_string());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("WebDAV 地址不要包含账号密码".to_string());
    }
    if url.query().is_some() || url.fragment().is_some() {
        return Err("WebDAV 地址不要包含查询参数或锚点".to_string());
    }
    Ok(url)
}

fn validate_sync_headers(
    headers: &std::collections::BTreeMap<String, String>,
) -> Result<std::collections::BTreeMap<String, String>, String> {
    let mut out = std::collections::BTreeMap::new();
    for (name, value) in headers {
        let lower = name.trim().to_ascii_lowercase();
        let allowed = matches!(
            lower.as_str(),
            "authorization" | "depth" | "content-type" | "if-match" | "if-none-match" | "accept"
        );
        if !allowed {
            return Err("同步请求包含不允许的请求头".to_string());
        }
        if value.contains('\r') || value.contains('\n') || value.contains('\0') {
            return Err("同步请求头包含非法字符".to_string());
        }
        if lower == "authorization" && !value.starts_with("Basic ") {
            return Err("同步请求只支持 Basic 认证头".to_string());
        }
        out.insert(lower, value.clone());
    }
    Ok(out)
}

fn decode_sync_body(body_base64: &str) -> Result<Vec<u8>, String> {
    if body_base64.is_empty() {
        return Ok(Vec::new());
    }
    let max_encoded = MAX_SYNC_BODY_BYTES.div_ceil(3) * 4;
    if body_base64.len() > max_encoded + 4 {
        return Err(format!(
            "同步请求内容过大（超过 {} MiB）",
            MAX_SYNC_BODY_BYTES / (1024 * 1024)
        ));
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(body_base64)
        .map_err(|_| "同步请求内容编码无效".to_string())?;
    if bytes.len() > MAX_SYNC_BODY_BYTES {
        return Err(format!(
            "同步请求内容过大（超过 {} MiB）",
            MAX_SYNC_BODY_BYTES / (1024 * 1024)
        ));
    }
    Ok(bytes)
}

#[cfg(target_os = "android")]
fn sync_http_client() -> Result<reqwest::Client, String> {
    let provider = std::sync::Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let mut roots = rustls::RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let tls = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|_| "无法初始化同步网络客户端".to_string())?
        .with_root_certificates(roots)
        .with_no_client_auth();
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .use_preconfigured_tls(tls)
        .build()
        .map_err(|_| "无法初始化同步网络客户端".to_string())
}

#[cfg(not(target_os = "android"))]
fn sync_http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "无法初始化同步网络客户端".to_string())
}

/// Run one WebDAV request from the Rust side so desktop/Android shells are not
/// subject to WebView CORS. TLS verification stays on and redirects are not
/// followed automatically (so credentials never travel to another origin).
/// Errors never echo URLs, headers or bodies.
#[tauri::command]
async fn sync_http_request(request: SyncHttpRequest) -> Result<SyncHttpResponse, String> {
    let method = validate_sync_method(&request.method)?;
    let url = validate_sync_url(&request.url)?;
    let headers = validate_sync_headers(&request.headers)?;
    let body = decode_sync_body(&request.body_base64)?;
    if method == reqwest::Method::PUT && body.len() > MAX_SYNC_BODY_BYTES {
        return Err("同步请求内容过大".to_string());
    }
    let timeout_ms = request
        .timeout_ms
        .unwrap_or(DEFAULT_SYNC_TIMEOUT_MS)
        .clamp(1_000, MAX_SYNC_TIMEOUT_MS);
    let client = sync_http_client()?;
    let mut builder = client
        .request(method.clone(), url)
        .timeout(std::time::Duration::from_millis(timeout_ms));
    for (name, value) in headers {
        builder = builder.header(name.as_str(), value);
    }
    if method != reqwest::Method::GET && method != reqwest::Method::HEAD && !body.is_empty() {
        builder = builder.body(body);
    }
    let response = builder
        .send()
        .await
        .map_err(|_| "同步请求失败（请检查网络或 HTTPS 证书）".to_string())?;
    let status = response.status().as_u16();
    if let Some(length) = response.content_length() {
        if length > MAX_SYNC_RESPONSE_BYTES as u64 {
            return Err("同步响应过大".to_string());
        }
    }
    let mut out_headers = std::collections::BTreeMap::new();
    for name in ["etag", "content-length", "content-type"] {
        if let Some(value) = response.headers().get(name) {
            if let Ok(text) = value.to_str() {
                out_headers.insert(name.to_string(), text.to_string());
            }
        }
    }
    let bytes = response
        .bytes()
        .await
        .map_err(|_| "读取同步响应失败".to_string())?;
    if bytes.len() > MAX_SYNC_RESPONSE_BYTES {
        return Err("同步响应过大".to_string());
    }
    Ok(SyncHttpResponse {
        status,
        headers: out_headers,
        body_base64: base64::engine::general_purpose::STANDARD.encode(&bytes),
    })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let result = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            desktop_open_file,
            desktop_open_folder,
            desktop_save_file,
            sync_http_request
        ])
        .run(tauri::generate_context!());
    if let Err(error) = result {
        eprintln!("desktop shell failed: {error}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used)]

    use super::*;

    #[test]
    fn opened_file_framing_round_trips_names_and_bytes() {
        let framed = frame_opened_file("图.pxproj", &[1, 2, 3]).unwrap();
        let (name, data) = parse_opened_file(&framed).unwrap();
        assert_eq!(name, "图.pxproj");
        assert_eq!(data, &[1, 2, 3]);
        assert!(parse_opened_file(&[]).is_none());
        assert!(parse_opened_file(&[5, 0, 0, 0]).is_none());
    }

    #[test]
    fn import_dialog_filter_accepts_projects_png_and_aseprite() {
        let (_, extensions) = dialog_filter("import");
        for expected in ["pxproj", "zip", "png", "aseprite"] {
            assert!(
                extensions.contains(&expected),
                "missing import extension {expected}"
            );
        }
        let (_, project) = dialog_filter("project");
        assert_eq!(project, &["pxproj", "zip"]);
    }

    #[test]
    fn generic_pickers_skip_extension_filters_on_android_only() {
        assert!(dialog_filter_for_platform("import", true).is_none());
        assert!(dialog_filter_for_platform("project", true).is_none());
        assert_eq!(
            dialog_filter_for_platform("png", true),
            Some(dialog_filter("png"))
        );
        assert_eq!(
            dialog_filter_for_platform("import", false),
            Some(dialog_filter("import"))
        );
        assert_eq!(
            dialog_filter_for_platform("project", false),
            Some(dialog_filter("project"))
        );
    }

    #[test]
    fn folder_scan_frames_pxproj_files_recursively_and_skips_others() {
        let root = std::env::temp_dir().join(format!("pixweft-folder-{}", std::process::id()));
        let nested = root.join("nested");
        fs::create_dir_all(&nested).unwrap();
        fs::write(root.join("one.pxproj"), b"one").unwrap();
        fs::write(root.join("ignored.txt"), b"txt").unwrap();
        fs::write(nested.join("two.PXPROJ"), b"two").unwrap();
        fs::write(nested.join("._metadata.pxproj"), b"meta").unwrap();
        let files = read_pxproj_folder(&root).unwrap();
        assert_eq!(
            files
                .iter()
                .map(|(name, _)| name.as_str())
                .collect::<Vec<_>>(),
            vec!["nested/two.PXPROJ", "one.pxproj"]
        );
        let framed = frame_opened_folder(&files).unwrap();
        let parsed = parse_opened_folder(&framed).unwrap();
        assert_eq!(parsed, files);
        assert!(parse_opened_folder(&framed[..framed.len() - 1]).is_none());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn percent_decoding_handles_utf8_and_literal_text() {
        assert_eq!(percent_decode("a%20b%2F%E5%9B%BE.png"), "a b/图.png");
        assert_eq!(percent_decode("plain-100%.png"), "plain-100%.png");
    }

    #[test]
    fn save_names_strip_directories_and_control_characters() {
        assert_eq!(sanitize_file_name("../a/b\\c.png"), "c.png");
        assert_eq!(sanitize_file_name("bad\u{0}name.txt"), "badname.txt");
        assert_eq!(sanitize_file_name(".."), "export.bin");
    }

    #[test]
    fn sync_transport_only_accepts_dav_methods_and_safe_urls() {
        assert!(validate_sync_method("PROPFIND").is_ok());
        assert!(validate_sync_method("MKCOL").is_ok());
        assert!(validate_sync_method("POST").is_err());
        assert!(validate_sync_url("https://dav.example.com/dav/").is_ok());
        assert!(validate_sync_url("http://127.0.0.1:8080/dav").is_ok());
        assert!(validate_sync_url("file:///etc/passwd").is_err());
        assert!(validate_sync_url("https://user:pass@dav.example.com/dav").is_err());
        assert!(validate_sync_url("https://dav.example.com/dav?token=x").is_err());
        assert!(validate_sync_url("https://dav.example.com/dav#x").is_err());
    }

    #[test]
    fn sync_transport_header_allowlist_rejects_smuggling_and_non_basic_auth() {
        let mut headers = std::collections::BTreeMap::new();
        headers.insert("Authorization".to_string(), "Basic abc".to_string());
        headers.insert("depth".to_string(), "1".to_string());
        headers.insert("If-Match".to_string(), "\"e1\"".to_string());
        assert_eq!(validate_sync_headers(&headers).unwrap().len(), 3);

        let mut bad = std::collections::BTreeMap::new();
        bad.insert("Host".to_string(), "evil.example".to_string());
        assert!(validate_sync_headers(&bad).is_err());

        let mut bearer = std::collections::BTreeMap::new();
        bearer.insert("Authorization".to_string(), "Bearer x".to_string());
        assert!(validate_sync_headers(&bearer).is_err());

        let mut crlf = std::collections::BTreeMap::new();
        crlf.insert("If-Match".to_string(), "\"a\"\r\nHost: evil".to_string());
        assert!(validate_sync_headers(&crlf).is_err());
    }

    #[test]
    fn sync_transport_body_is_base64_and_size_bounded() {
        assert_eq!(decode_sync_body("").unwrap(), Vec::<u8>::new());
        let encoded = base64::engine::general_purpose::STANDARD.encode([1u8, 2, 3]);
        assert_eq!(decode_sync_body(&encoded).unwrap(), vec![1, 2, 3]);
        assert!(decode_sync_body("not base64!").is_err());
        let huge = "A".repeat((MAX_SYNC_BODY_BYTES.div_ceil(3) * 4) + 16);
        assert!(decode_sync_body(&huge).is_err());
    }

    #[test]
    fn sync_transport_performs_conditional_put_and_maps_response() {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut raw = Vec::new();
            let mut buf = [0u8; 1024];
            loop {
                let n = stream.read(&mut buf).unwrap();
                raw.extend_from_slice(&buf[..n]);
                if raw.windows(4).any(|w| w == b"\r\n\r\n") && n == 0 {
                    break;
                }
                if raw.windows(4).any(|w| w == b"\r\n\r\n") {
                    let text = String::from_utf8_lossy(&raw).to_string();
                    if let Some(pos) = text.find("\r\n\r\n") {
                        let head = &text[..pos];
                        let length = head
                            .lines()
                            .find_map(|line| {
                                line.to_ascii_lowercase()
                                    .strip_prefix("content-length:")
                                    .and_then(|v| v.trim().parse::<usize>().ok())
                            })
                            .unwrap_or(0);
                        if raw.len() >= pos + 4 + length {
                            break;
                        }
                    }
                }
            }
            let text = String::from_utf8_lossy(&raw).to_string();
            assert!(text.starts_with("PUT /dav/projects/p-1.pxproj HTTP/1.1"));
            assert!(text.to_ascii_lowercase().contains("if-none-match: *"));
            let response = "HTTP/1.1 201 Created\r\nETag: \"dav-1\"\r\nContent-Length: 7\r\nConnection: close\r\n\r\ncreated";
            stream.write_all(response.as_bytes()).unwrap();
        });
        let encoded = base64::engine::general_purpose::STANDARD.encode(b"hello");
        let mut headers = std::collections::BTreeMap::new();
        headers.insert("If-None-Match".to_string(), "*".to_string());
        headers.insert(
            "Content-Type".to_string(),
            "application/octet-stream".to_string(),
        );
        let response = tauri::async_runtime::block_on(sync_http_request(SyncHttpRequest {
            method: "PUT".to_string(),
            url: format!("http://{addr}/dav/projects/p-1.pxproj"),
            headers,
            body_base64: encoded,
            timeout_ms: Some(5_000),
        }))
        .unwrap();
        server.join().unwrap();
        assert_eq!(response.status, 201);
        assert_eq!(
            response.headers.get("etag").map(String::as_str),
            Some("\"dav-1\"")
        );
        assert_eq!(
            base64::engine::general_purpose::STANDARD
                .decode(&response.body_base64)
                .unwrap(),
            b"created"
        );
    }

    #[test]
    fn missing_extension_gets_the_suggested_one_without_silent_overwrite() {
        let dir = std::env::temp_dir();
        let unique = format!("pixel-desktop-test-{}", std::process::id());
        let bare = dir.join(&unique);
        let with_ext = dir.join(format!("{unique}.pxproj"));
        let _ = fs::remove_file(&with_ext);
        assert_eq!(
            resolve_save_path(bare.clone(), "drawing.pxproj").unwrap(),
            with_ext
        );
        let kept = resolve_save_path(PathBuf::from("drawing.png"), "drawing.pxproj");
        assert_eq!(kept.unwrap(), PathBuf::from("drawing.png"));
        fs::write(&with_ext, b"existing").unwrap();
        let err = resolve_save_path(bare, "drawing.pxproj").unwrap_err();
        assert!(err.contains("已存在"));
        let _ = fs::remove_file(&with_ext);
    }
}
