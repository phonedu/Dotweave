// WebDAV provider.
//
// One file per project under <remoteDir>/<key>.pxproj. Writes are conditional
// on the collection's ETag: create uses If-None-Match: * and update/delete use
// If-Match, so a stale baseline fails with 412 instead of overwriting. The
// directory hierarchy is created with MKCOL; listing uses PROPFIND Depth: 1.
// The provider never retries, logs credentials, or puts secrets in URLs.
//
// Browser/PWA boundary: cross-origin WebDAV needs the server to answer CORS
// preflights for PROPFIND/MKCOL/PUT/DELETE and allow the Authorization header.
// A self-signed certificate is rejected by browser/WebView TLS validation; it
// must be trusted by the OS/browser profile (or reached through a trusted
// reverse proxy). This provider deliberately does not disable TLS checks.

import {
  SYNC_MAX_BYTES,
  SYNC_REMOTE_DIR,
  SYNC_TIMEOUT_MS,
} from './config.js';
import { SYNC_ERROR, SyncError } from './provider.js';

const ID_RE = /^[A-Za-z0-9_-]{1,96}$/;

/** Abort a request that hangs; Safari without `AbortSignal.timeout` falls back. */
function timeoutSignal(ms) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(ms);
  }
  const controller = new AbortController();
  setTimeout(() => controller.abort(), ms);
  return controller.signal;
}

function encodeBasic(username, password) {
  const bytes = new TextEncoder().encode(`${username}:${password}`);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return `Basic ${btoa(binary)}`;
}

export function normalizeWebDavUrl(value) {
  const text = String(value || '').trim();
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new SyncError(SYNC_ERROR.INVALID, 'WebDAV 地址格式应为 http(s)://…');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new SyncError(SYNC_ERROR.INVALID, 'WebDAV 地址只支持 http:// 或 https://');
  }
  if (url.username || url.password) {
    throw new SyncError(SYNC_ERROR.INVALID, 'WebDAV 地址不要包含账号密码；请填写到用户名与密码栏');
  }
  if (url.search || url.hash) {
    throw new SyncError(SYNC_ERROR.INVALID, 'WebDAV 地址不要包含查询参数或锚点');
  }
  const pathname = url.pathname.replace(/\/+$/, '');
  return `${url.origin}${pathname}`;
}

function normalizeEtag(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  // Keep the server's token verbatim. Quoted ETags are standard, but some
  // servers (e.g. Nutstore) return bare tokens and reject a re-quoted If-Match.
  return raw;
}

function xmlText(value) {
  return String(value || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function firstTag(block, name) {
  const match = block.match(new RegExp(`<(?:[A-Za-z0-9_-]+:)?${name}\\b[^>]*>([\\s\\S]*?)<\\/(?:[A-Za-z0-9_-]+:)?${name}>`, 'i'));
  return match ? xmlText(match[1]).trim() : '';
}

/** Parse a WebDAV multistatus XML body without depending on DOMParser. */
export function parseWebDavList(xml, baseUrl) {
  const out = [];
  const responseRe = /<(?:[A-Za-z0-9_-]+:)?response\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?response>/gi;
  for (const match of String(xml || '').matchAll(responseRe)) {
    const block = match[1];
    if (/<(?:[A-Za-z0-9_-]+:)?collection\b/i.test(block)) continue;
    const href = firstTag(block, 'href');
    if (!href) continue;
    let pathname;
    try {
      pathname = new URL(href, baseUrl).pathname;
    } catch {
      continue;
    }
    let name;
    try {
      name = decodeURIComponent(pathname.slice(pathname.lastIndexOf('/') + 1));
    } catch {
      continue;
    }
    if (!name.endsWith('.pxproj')) continue;
    const key = name.slice(0, -'.pxproj'.length);
    if (!ID_RE.test(key)) continue;
    const sha = normalizeEtag(firstTag(block, 'getetag'));
    if (!sha) continue;
    const size = Number(firstTag(block, 'getcontentlength')) || 0;
    out.push({ id: key, key, name, sha, size });
  }
  out.sort((a, b) => a.key.localeCompare(b.key));
  return out;
}

function errorFor(status, action) {
  if (status === 401 || status === 403) {
    return new SyncError(SYNC_ERROR.AUTH, 'WebDAV 认证失败或无权访问');
  }
  if (status === 404) {
    return new SyncError(SYNC_ERROR.NOT_FOUND, '远端文件不存在');
  }
  if (status === 412) {
    return new SyncError(SYNC_ERROR.CONFLICT, '远端已更新，需要另存冲突副本');
  }
  if (status === 413) {
    return new SyncError(SYNC_ERROR.TOO_LARGE, '工程超过 WebDAV 单文件上限');
  }
  if (status === 429) {
    return new SyncError(SYNC_ERROR.REMOTE, 'WebDAV 请求过于频繁，请稍后再试');
  }
  return new SyncError(SYNC_ERROR.REMOTE, `WebDAV ${action} 失败（${status}）`);
}

export function createWebDavProvider({
  url,
  username,
  password,
  fetchImpl = globalThis.fetch,
  remoteDir = SYNC_REMOTE_DIR,
  maxBytes = SYNC_MAX_BYTES,
  timeoutMs = SYNC_TIMEOUT_MS,
} = {}) {
  const endpoint = normalizeWebDavUrl(url);
  if (!username || !password) {
    throw new SyncError(SYNC_ERROR.AUTH, '缺少 WebDAV 用户名或密码');
  }
  if (typeof fetchImpl !== 'function') {
    throw new SyncError(SYNC_ERROR.NETWORK, '当前环境没有 fetch');
  }
  const dir = String(remoteDir || SYNC_REMOTE_DIR).replace(/^\/+|\/+$/g, '') || SYNC_REMOTE_DIR;
  const segments = dir.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new SyncError(SYNC_ERROR.INVALID, '远端目录不能包含空段、. 或 ..');
  }
  const dirPath = `${endpoint}/${segments.map(encodeURIComponent).join('/')}`;
  const auth = encodeBasic(username, password);
  // Track MKCOL progress per prefix so a nested directory is created once.
  const readyDirs = new Set();

  async function request(target, init = {}) {
    try {
      return await fetchImpl(target, {
        ...init,
        signal: init.signal || timeoutSignal(timeoutMs),
        headers: {
          authorization: auth,
          ...(init.headers || {}),
        },
      });
    } catch (cause) {
      throw new SyncError(SYNC_ERROR.NETWORK, '无法连接 WebDAV（请检查地址、网络、CORS 或 HTTPS 证书）', { cause });
    }
  }

  function fileUrl(key) {
    if (!ID_RE.test(key)) throw new SyncError(SYNC_ERROR.REMOTE, '同步 key 含非法字符');
    return `${dirPath}/${encodeURIComponent(`${key}.pxproj`)}`;
  }

  async function ensureDir() {
    let prefix = endpoint;
    for (const segment of segments) {
      prefix = `${prefix}/${encodeURIComponent(segment)}`;
      if (readyDirs.has(prefix)) continue;
      const res = await request(prefix, { method: 'MKCOL' });
      // 405/301 mean the collection already exists; 409 means a parent is
      // missing, which should not happen because we create parents in order.
      if (res.ok || res.status === 405 || res.status === 301) {
        readyDirs.add(prefix);
        continue;
      }
      readyDirs.clear();
      throw errorFor(res.status, '创建目录');
    }
  }

  async function list() {
    const res = await request(dirPath, {
      method: 'PROPFIND',
      headers: {
        Depth: '1',
        'content-type': 'application/xml; charset=utf-8',
      },
      body: '<?xml version="1.0" encoding="utf-8"?>'
        + '<d:propfind xmlns:d="DAV:"><d:prop>'
        + '<d:resourcetype/><d:getetag/><d:getcontentlength/>'
        + '</d:prop></d:propfind>',
    });
    // A fresh WebDAV directory may not exist until the first write. If it was
    // removed since our last write, forget MKCOL progress so the next write
    // creates the hierarchy again.
    if (res.status === 404) {
      readyDirs.clear();
      return [];
    }
    if (!res.ok) throw errorFor(res.status, '列目录');
    const xml = await res.text();
    return parseWebDavList(xml, endpoint);
  }

  async function get(key) {
    const target = fileUrl(key);
    const head = await request(target, { method: 'HEAD' });
    if (!head.ok) throw errorFor(head.status, '读取');
    const declared = Number(head.headers.get('content-length') || 0);
    if (declared > maxBytes) {
      throw new SyncError(SYNC_ERROR.TOO_LARGE, `工程超过 ${maxBytes} 字节`);
    }
    const res = await request(target, { method: 'GET' });
    if (!res.ok) throw errorFor(res.status, '读取');
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length > maxBytes) {
      throw new SyncError(SYNC_ERROR.TOO_LARGE, `工程超过 ${maxBytes} 字节`);
    }
    const sha = normalizeEtag(res.headers.get('etag') || head.headers.get('etag'));
    if (!sha) {
      throw new SyncError(SYNC_ERROR.REMOTE, 'WebDAV 未返回 ETag，无法安全条件写');
    }
    return { bytes, sha, size: bytes.length };
  }

  async function put(key, bytes, sha) {
    if (!bytes || typeof bytes.length !== 'number') {
      throw new SyncError(SYNC_ERROR.REMOTE, '工程内容为空');
    }
    if (bytes.length > maxBytes) {
      throw new SyncError(SYNC_ERROR.TOO_LARGE, `工程超过 ${maxBytes} 字节`);
    }
    await ensureDir();
    const target = fileUrl(key);
    const headers = { 'content-type': 'application/octet-stream' };
    if (sha) headers['If-Match'] = sha;
    else headers['If-None-Match'] = '*';
    const res = await request(target, { method: 'PUT', headers, body: bytes });
    if (!res.ok) {
      // 409 usually means a cached parent collection disappeared; let the
      // next attempt run MKCOL again instead of failing forever.
      if (res.status === 409) readyDirs.clear();
      throw errorFor(res.status, sha ? '更新' : '创建');
    }
    let etag = normalizeEtag(res.headers.get('etag'));
    if (!etag) {
      const head = await request(target, { method: 'HEAD' });
      if (!head.ok) throw errorFor(head.status, '读取');
      etag = normalizeEtag(head.headers.get('etag'));
    }
    // Some servers (e.g. Nutstore) omit ETag on PUT and HEAD but return it
    // from PROPFIND; read the collection once so the baseline is still safe.
    if (!etag) {
      const listed = await list();
      etag = listed.find((item) => item.key === key)?.sha || null;
    }
    return { sha: etag || null };
  }

  async function remove(key, sha) {
    if (!sha) throw new SyncError(SYNC_ERROR.CONFLICT, '删除远端文件需要 ETag');
    const res = await request(fileUrl(key), {
      method: 'DELETE',
      headers: { 'If-Match': sha },
    });
    if (res.status === 404) return;
    if (!res.ok) throw errorFor(res.status, '删除');
  }

  async function probe() {
    await list();
    return { ok: true };
  }

  const capabilities = Object.freeze({
    conditionalWrite: true,
    list: true,
    remove: true,
    maxBytes,
    provider: 'webdav',
  });

  return { list, get, put, remove, probe, capabilities, url: endpoint, dir };
}