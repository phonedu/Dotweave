//! Android SAF content-URI bridge.
//!
//! The dialog plugin returns `content://` URIs on Android. JNI handling runs on
//! a dedicated Rust thread attached to the JVM so large reads/writes never block
//! the Android UI thread. Every JNI exception is cleared before returning and
//! cursor/stream close errors are propagated.

use std::sync::mpsc;
use std::time::Duration;

use jni::objects::{GlobalRef, JObject, JString, JValue};
use jni::JNIEnv;
use tauri::WebviewWindow;

use crate::{sanitize_file_name, MAX_OPEN_BYTES};

fn jni_failure(error: jni::errors::Error) -> String {
    format!("Android 文件访问失败：{error}")
}

fn clear_exception(env: &mut JNIEnv<'_>) {
    let _ = env.exception_clear();
}

fn jni_uri<'a>(env: &mut JNIEnv<'a>, uri: &str) -> Result<JObject<'a>, String> {
    let uri_string = env.new_string(uri).map_err(jni_failure)?;
    let uri_object: JObject = uri_string.into();
    let parsed = env
        .call_static_method(
            "android/net/Uri",
            "parse",
            "(Ljava/lang/String;)Landroid/net/Uri;",
            &[JValue::Object(&uri_object)],
        )
        .map_err(jni_failure)?
        .l()
        .map_err(jni_failure)?;
    if parsed.is_null() {
        return Err("无效的文件 URI".to_string());
    }
    Ok(parsed)
}

fn jni_close(env: &mut JNIEnv<'_>, object: &JObject<'_>, what: &str) -> Result<(), String> {
    match env.call_method(object, "close", "()V", &[]) {
        Ok(_) => Ok(()),
        Err(error) => {
            clear_exception(env);
            Err(format!("关闭{what}失败：{error}"))
        }
    }
}

fn query_display_name(
    env: &mut JNIEnv<'_>,
    resolver: &JObject<'_>,
    uri_object: &JObject<'_>,
) -> Result<Option<String>, String> {
    let null = JObject::null();
    let cursor = match env.call_method(
        resolver,
        "query",
        "(Landroid/net/Uri;[Ljava/lang/String;Ljava/lang/String;[Ljava/lang/String;Ljava/lang/String;)Landroid/database/Cursor;",
        &[
            JValue::Object(uri_object),
            JValue::Object(&null),
            JValue::Object(&null),
            JValue::Object(&null),
            JValue::Object(&null),
        ],
    ) {
        Ok(value) => value.l().map_err(jni_failure)?,
        Err(error) => {
            clear_exception(env);
            return Err(jni_failure(error));
        }
    };
    if cursor.is_null() {
        return Ok(None);
    }
    let inner = (|| -> Result<Option<String>, String> {
        let moved = env
            .call_method(&cursor, "moveToFirst", "()Z", &[])
            .map_err(jni_failure)?
            .z()
            .map_err(jni_failure)?;
        if !moved {
            return Ok(None);
        }
        let key = env.new_string("_display_name").map_err(jni_failure)?;
        let key_object: JObject = key.into();
        let column = env
            .call_method(
                &cursor,
                "getColumnIndex",
                "(Ljava/lang/String;)I",
                &[JValue::Object(&key_object)],
            )
            .map_err(jni_failure)?
            .i()
            .map_err(jni_failure)?;
        if column < 0 {
            return Ok(None);
        }
        let value = env
            .call_method(
                &cursor,
                "getString",
                "(I)Ljava/lang/String;",
                &[JValue::Int(column)],
            )
            .map_err(jni_failure)?
            .l()
            .map_err(jni_failure)?;
        if value.is_null() {
            return Ok(None);
        }
        let value_string = JString::from(value);
        let text = env.get_string(&value_string).map_err(jni_failure)?;
        let text: String = text.into();
        if text.trim().is_empty() {
            Ok(None)
        } else {
            Ok(Some(text))
        }
    })();
    if inner.is_err() {
        clear_exception(env);
    }
    let closed = jni_close(env, &cursor, "文件游标");
    match (inner, closed) {
        (Err(error), _) => Err(error),
        (Ok(_), Err(error)) => Err(error),
        (Ok(value), Ok(())) => Ok(value),
    }
}

fn read_stream(env: &mut JNIEnv<'_>, stream: &JObject<'_>) -> Result<Vec<u8>, String> {
    let buffer = env.new_byte_array(16 * 1024).map_err(jni_failure)?;
    let mut bytes = Vec::new();
    let mut empty_reads = 0u32;
    loop {
        let read = env
            .call_method(stream, "read", "([B)I", &[JValue::Object(&buffer)])
            .map_err(jni_failure)?
            .i()
            .map_err(jni_failure)?;
        if read < 0 {
            break;
        }
        if read == 0 {
            empty_reads += 1;
            if empty_reads > 8 {
                return Err("读取文件停滞".to_string());
            }
            continue;
        }
        empty_reads = 0;
        let mut chunk = vec![0i8; read as usize];
        env.get_byte_array_region(&buffer, 0, &mut chunk)
            .map_err(jni_failure)?;
        bytes.extend(chunk.into_iter().map(|byte| byte as u8));
        if bytes.len() as u64 > MAX_OPEN_BYTES {
            return Err(format!(
                "文件过大（超过 {} MiB）",
                MAX_OPEN_BYTES / (1024 * 1024)
            ));
        }
    }
    Ok(bytes)
}

fn read_content_uri(
    env: &mut JNIEnv<'_>,
    activity: &JObject<'_>,
    uri: &str,
) -> Result<(String, Vec<u8>), String> {
    let uri_object = jni_uri(env, uri)?;
    let resolver = env
        .call_method(
            activity,
            "getContentResolver",
            "()Landroid/content/ContentResolver;",
            &[],
        )
        .map_err(jni_failure)?
        .l()
        .map_err(jni_failure)?;
    let name = sanitize_file_name(
        &query_display_name(env, &resolver, &uri_object)?.unwrap_or_else(|| "file".to_string()),
    );
    let stream = match env.call_method(
        &resolver,
        "openInputStream",
        "(Landroid/net/Uri;)Ljava/io/InputStream;",
        &[JValue::Object(&uri_object)],
    ) {
        Ok(value) => value.l().map_err(jni_failure)?,
        Err(error) => {
            clear_exception(env);
            return Err(jni_failure(error));
        }
    };
    if stream.is_null() {
        return Err("无法打开所选文件".to_string());
    }
    let read_result = read_stream(env, &stream);
    if read_result.is_err() {
        clear_exception(env);
    }
    let close_result = jni_close(env, &stream, "文件流");
    match (read_result, close_result) {
        (Err(error), _) => Err(error),
        (Ok(_), Err(error)) => Err(error),
        (Ok(bytes), Ok(())) => Ok((name, bytes)),
    }
}

fn write_stream(env: &mut JNIEnv<'_>, stream: &JObject<'_>, bytes: &[u8]) -> Result<(), String> {
    let buffer = env.new_byte_array(16 * 1024).map_err(jni_failure)?;
    for chunk in bytes.chunks(16 * 1024) {
        let signed: Vec<i8> = chunk.iter().map(|byte| *byte as i8).collect();
        env.set_byte_array_region(&buffer, 0, &signed)
            .map_err(jni_failure)?;
        env.call_method(
            stream,
            "write",
            "([BII)V",
            &[
                JValue::Object(&buffer),
                JValue::Int(0),
                JValue::Int(chunk.len() as i32),
            ],
        )
        .map_err(jni_failure)?;
    }
    Ok(())
}

fn write_content_uri(
    env: &mut JNIEnv<'_>,
    activity: &JObject<'_>,
    uri: &str,
    bytes: &[u8],
) -> Result<(), String> {
    let uri_object = jni_uri(env, uri)?;
    let resolver = env
        .call_method(
            activity,
            "getContentResolver",
            "()Landroid/content/ContentResolver;",
            &[],
        )
        .map_err(jni_failure)?
        .l()
        .map_err(jni_failure)?;
    let mode = env.new_string("wt").map_err(jni_failure)?;
    let mode_object: JObject = mode.into();
    let stream = match env.call_method(
        &resolver,
        "openOutputStream",
        "(Landroid/net/Uri;Ljava/lang/String;)Ljava/io/OutputStream;",
        &[JValue::Object(&uri_object), JValue::Object(&mode_object)],
    ) {
        Ok(value) => value.l().map_err(jni_failure)?,
        Err(error) => {
            clear_exception(env);
            return Err(jni_failure(error));
        }
    };
    if stream.is_null() {
        return Err("无法写入所选文件".to_string());
    }
    let write_result = write_stream(env, &stream, bytes);
    if write_result.is_err() {
        clear_exception(env);
        let _ = jni_close(env, &stream, "文件流");
        return write_result;
    }
    let mut finish_error = None;
    if let Err(error) = env.call_method(&stream, "flush", "()V", &[]) {
        clear_exception(env);
        finish_error = Some(format!("刷新文件失败：{error}"));
    }
    if let Err(error) = env.call_method(&stream, "close", "()V", &[]) {
        clear_exception(env);
        if finish_error.is_none() {
            finish_error = Some(format!("关闭文件失败：{error}"));
        }
    }
    match finish_error {
        Some(error) => Err(error),
        None => Ok(()),
    }
}

fn attach(vm: &jni::JavaVM) -> Result<jni::AttachGuard<'_>, String> {
    vm.attach_current_thread().map_err(jni_failure)
}

fn global_activity(env: &mut JNIEnv<'_>, activity: &JObject<'_>) -> Result<GlobalRef, String> {
    env.new_global_ref(activity).map_err(jni_failure)
}

pub(crate) fn read_uri(window: &WebviewWindow, uri: &str) -> Result<(String, Vec<u8>), String> {
    let (tx, rx) = mpsc::channel();
    let uri = uri.to_string();
    let dispatch = window.with_webview(move |webview| {
        webview.jni_handle().exec(move |env, activity, _| {
            let setup = env.get_java_vm().map_err(jni_failure).and_then(|vm| {
                let activity = global_activity(env, activity)?;
                Ok((vm, activity))
            });
            match setup {
                Ok((vm, activity)) => {
                    std::thread::spawn(move || {
                        let result = attach(&vm).and_then(|mut guard| {
                            let env: &mut JNIEnv<'_> = &mut guard;
                            let result = read_content_uri(env, activity.as_obj(), &uri);
                            if result.is_err() {
                                clear_exception(env);
                            }
                            result
                        });
                        let _ = tx.send(result);
                    });
                }
                Err(error) => {
                    clear_exception(env);
                    let _ = tx.send(Err(error));
                }
            }
        });
    });
    if let Err(error) = dispatch {
        return Err(format!("无法调度 Android 文件读取：{error}"));
    }
    rx.recv_timeout(Duration::from_secs(120))
        .map_err(|_| "Android 文件读取超时".to_string())?
}

pub(crate) fn write_uri(window: &WebviewWindow, uri: &str, bytes: Vec<u8>) -> Result<(), String> {
    let (tx, rx) = mpsc::channel();
    let uri = uri.to_string();
    let dispatch = window.with_webview(move |webview| {
        webview.jni_handle().exec(move |env, activity, _| {
            let setup = env.get_java_vm().map_err(jni_failure).and_then(|vm| {
                let activity = global_activity(env, activity)?;
                Ok((vm, activity))
            });
            match setup {
                Ok((vm, activity)) => {
                    std::thread::spawn(move || {
                        let result = attach(&vm).and_then(|mut guard| {
                            let env: &mut JNIEnv<'_> = &mut guard;
                            let result = write_content_uri(env, activity.as_obj(), &uri, &bytes);
                            if result.is_err() {
                                clear_exception(env);
                            }
                            result
                        });
                        let _ = tx.send(result);
                    });
                }
                Err(error) => {
                    clear_exception(env);
                    let _ = tx.send(Err(error));
                }
            }
        });
    });
    if let Err(error) = dispatch {
        return Err(format!("无法调度 Android 文件保存：{error}"));
    }
    rx.recv_timeout(Duration::from_secs(120))
        .map_err(|_| "Android 文件保存超时".to_string())?
}
