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
    let (label, extensions) = dialog_filter(&kind);
    let dialog = window.dialog().file();
    #[cfg(desktop)]
    let dialog = dialog.set_parent(&window).add_filter(label, extensions);
    // Android maps extensions to MIME types; `.pxproj` and `.aseprite` have no
    // standard MIME type, so the document picker would hide those files.
    // Leave generic project/import pickers unfiltered there so every file is selectable.
    #[cfg(target_os = "android")]
    let dialog = if kind == "import" || kind == "project" {
        dialog
    } else {
        dialog.add_filter(label, extensions)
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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let result = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            desktop_open_file,
            desktop_save_file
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
