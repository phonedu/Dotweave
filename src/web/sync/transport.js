// Native shell transport for sync providers.
//
// Desktop/Android shells expose one narrow Rust command (`sync_http_request`)
// so WebDAV requests bypass WebView CORS while keeping TLS verification on.
// The adapter mirrors the small part of `fetch` used by `webdav.js`:
// `{ ok, status, headers.get(), text(), arrayBuffer() }`.

const ALLOWED_METHODS = new Set(['GET', 'HEAD', 'PUT', 'DELETE', 'PROPFIND', 'MKCOL']);

function bytesFromBase64(text) {
  const binary = atob(String(text || ''));
  const out = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    out[index] = binary.charCodeAt(index);
  }
  return out;
}

function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return btoa(binary);
}

function toBytes(body) {
  if (body == null) return null;
  if (typeof body === 'string') return new TextEncoder().encode(body);
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  return new TextEncoder().encode(String(body));
}

function checkedUrl(raw) {
  let url;
  try {
    url = new URL(String(raw));
  } catch {
    throw new Error('WebDAV 地址无效');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('WebDAV 地址只支持 http:// 或 https://');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('WebDAV 地址不要包含账号密码、查询参数或锚点');
  }
  return url.toString();
}

/** Build a fetch-compatible adapter over the Tauri invoke bridge. */
export function createNativeFetch(invoke) {
  if (typeof invoke !== 'function') {
    throw new Error('原生传输不可用');
  }
  return async function nativeFetch(rawUrl, init = {}) {
    const method = String(init.method || 'GET').toUpperCase();
    if (!ALLOWED_METHODS.has(method)) {
      throw new Error('同步请求方法不受支持');
    }
    const url = checkedUrl(rawUrl);
    const headers = {};
    for (const [name, value] of Object.entries(init.headers || {})) {
      if (value == null) continue;
      headers[String(name)] = String(value);
    }
    const body = toBytes(init.body);
    const payload = await invoke('sync_http_request', {
      request: {
        method,
        url,
        headers,
        bodyBase64: body ? bytesToBase64(body) : '',
        timeoutMs: init.timeoutMs,
      },
    });
    const status = Number(payload?.status || 0);
    const responseHeaders = new Map(
      Object.entries(payload?.headers || {}).map(([name, value]) => [String(name).toLowerCase(), String(value)]),
    );
    const bytes = bytesFromBase64(payload?.bodyBase64);
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: {
        get(name) {
          return responseHeaders.get(String(name).toLowerCase()) ?? null;
        },
      },
      async text() {
        return new TextDecoder().decode(bytes);
      },
      async arrayBuffer() {
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      },
    };
  };
}