// Reusable in-memory/fake transport helpers for sync tests.
//
// Nothing here touches real projects, real credentials or the network:
// - createMemoryStorage: localStorage-compatible Map storage for device state
// - createMemoryProvider: provider contract implementation with conditional writes
// - createFakeGiteeServer: Gitee Contents API fake for controller/device flows
// - createFakeWebDavServer: minimal WebDAV server for future provider tests
//
// Tests import these helpers directly; scripts/sync-matrix.test.mjs is the
// reference usage and future providers should extend it rather than copy.

import { SYNC_ERROR, SyncError } from '../src/web/sync/provider.js';

export function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    failKeys: new Set(),
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      if (this.failKeys.has(key)) throw new Error('storage quota exceeded');
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
    dump() {
      return Object.fromEntries(map);
    },
  };
}

export function bytesOf(value) {
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
  }
  return new TextEncoder().encode(String(value));
}

export function encodeBase64(bytes) {
  return Buffer.from(bytes).toString('base64');
}

export function jsonResponse(status, body = {}, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

export async function withFetch(handler, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

/** In-memory provider implementing the sync provider contract. */
export function createMemoryProvider({ maxBytes = 2 * 1024 * 1024, files = {} } = {}) {
  const store = new Map();
  let nextSha = 1;
  let offline = false;
  const calls = [];
  for (const [key, value] of Object.entries(files)) {
    const bytes = bytesOf(value.bytes ?? value);
    store.set(key, { bytes, sha: value.sha || `mem-${nextSha++}` });
  }

  function ensureOnline() {
    if (offline) throw new SyncError(SYNC_ERROR.NETWORK, '网络不可用');
  }

  function validateKey(key) {
    if (typeof key !== 'string' || !/^[A-Za-z0-9._/-]+$/.test(key) || key.split('/').includes('..')) {
      throw new SyncError(SYNC_ERROR.REMOTE, '同步 key 含非法字符');
    }
  }

  async function list() {
    calls.push({ method: 'list' });
    ensureOnline();
    return [...store.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, entry]) => ({
        id: key,
        key,
        name: key,
        sha: entry.sha,
        size: entry.bytes.length,
      }));
  }

  async function get(key) {
    calls.push({ method: 'get', key });
    ensureOnline();
    validateKey(key);
    const entry = store.get(key);
    if (!entry) throw new SyncError(SYNC_ERROR.NOT_FOUND, '远端文件不存在');
    return { bytes: new Uint8Array(entry.bytes), sha: entry.sha, size: entry.bytes.length };
  }

  async function put(key, bytes, expectedSha = null) {
    calls.push({ method: 'put', key, expectedSha });
    ensureOnline();
    validateKey(key);
    if (!bytes || typeof bytes.length !== 'number') {
      throw new SyncError(SYNC_ERROR.REMOTE, '工程内容为空');
    }
    if (bytes.length > maxBytes) {
      throw new SyncError(SYNC_ERROR.TOO_LARGE, `工程超过 ${maxBytes} 字节`);
    }
    const existing = store.get(key);
    if (expectedSha === null || expectedSha === undefined) {
      if (existing) throw new SyncError(SYNC_ERROR.CONFLICT, '远端已存在，需要先读取');
    } else if (!existing || existing.sha !== expectedSha) {
      throw new SyncError(SYNC_ERROR.CONFLICT, '远端已更新，需要另存冲突副本');
    }
    const sha = `mem-${nextSha++}`;
    store.set(key, { bytes: bytesOf(bytes), sha });
    return { sha };
  }

  async function remove(key, sha) {
    calls.push({ method: 'remove', key, sha });
    ensureOnline();
    validateKey(key);
    if (!sha) throw new SyncError(SYNC_ERROR.CONFLICT, '删除远端文件需要 sha');
    const existing = store.get(key);
    if (!existing) return;
    if (existing.sha !== sha) throw new SyncError(SYNC_ERROR.CONFLICT, '远端已更新');
    store.delete(key);
  }

  async function probe() {
    calls.push({ method: 'probe' });
    ensureOnline();
    return { ok: true };
  }

  return {
    list,
    get,
    put,
    remove,
    probe,
    capabilities: Object.freeze({
      conditionalWrite: true,
      list: true,
      remove: true,
      maxBytes,
      provider: 'memory',
    }),
    calls,
    setOffline(value) { offline = Boolean(value); },
    keys() { return [...store.keys()].sort(); },
    raw(key) {
      const entry = store.get(key);
      return entry ? { bytes: new Uint8Array(entry.bytes), sha: entry.sha } : null;
    },
  };
}

/** Fake Gitee Contents API server (shared by one or more simulated devices). */
export function createFakeGiteeServer({ maxBytes = 2 * 1024 * 1024 } = {}) {
  const files = new Map();
  const calls = [];
  let nextSha = 1;
  let offline = false;
  const keyOf = (repo, key) => `${repo}:${key}`;

  function fail(status, message) {
    return jsonResponse(status, { message });
  }

  const fetchImpl = async (url, init = {}) => {
    const method = init.method || 'GET';
    const pathname = new URL(url).pathname;
    calls.push({ method, url, pathname, body: init.body });
    if (offline) throw new TypeError('Failed to fetch');
    const marker = '/contents/';
    const at = pathname.indexOf(marker);
    if (at < 0 || !pathname.includes('/repos/')) return fail(404, 'not found');
    const reposAt = pathname.indexOf('/repos/');
    const repo = decodeURIComponent(pathname.slice(reposAt + '/repos/'.length, at));
    const rest = decodeURIComponent(pathname.slice(at + marker.length));
    if (rest === 'projects') {
      if (method !== 'GET') return fail(405, 'method not allowed');
      const rows = [];
      for (const [mapKey, entry] of files) {
        if (!mapKey.startsWith(`${repo}:`)) continue;
        const key = mapKey.slice(repo.length + 1);
        rows.push({
          type: 'file',
          name: `${key}.pxproj`,
          sha: entry.sha,
          size: entry.bytes.length,
        });
      }
      return jsonResponse(200, rows);
    }
    const inDir = rest.startsWith('projects/') ? rest.slice('projects/'.length) : rest;
    const key = inDir.endsWith('.pxproj') ? inDir.slice(0, -'.pxproj'.length) : inDir;
    if (!key || key.includes('/')) return fail(404, 'not found');
    const mapKey = keyOf(repo, key);
    if (method === 'GET') {
      const entry = files.get(mapKey);
      if (!entry) return fail(404, 'not found');
      return jsonResponse(200, {
        content: encodeBase64(entry.bytes),
        sha: entry.sha,
        size: entry.bytes.length,
      });
    }
    if (method === 'POST' || method === 'PUT') {
      let payload;
      try {
        payload = JSON.parse(init.body || '{}');
      } catch {
        return fail(400, 'invalid json');
      }
      if (typeof payload.content !== 'string') return fail(400, 'missing content');
      const bytes = bytesOf(Buffer.from(payload.content, 'base64'));
      if (bytes.length > maxBytes) return fail(413, 'too large');
      const existing = files.get(mapKey);
      if (method === 'POST') {
        if (existing) return fail(422, 'file already exists');
      } else if (!existing || !payload.sha || existing.sha !== payload.sha) {
        return fail(400, 'stale sha');
      }
      const sha = `gitee-sha-${nextSha++}`;
      files.set(mapKey, { bytes, sha });
      return jsonResponse(method === 'POST' ? 201 : 200, { sha });
    }
    if (method === 'DELETE') {
      let payload;
      try {
        payload = JSON.parse(init.body || '{}');
      } catch {
        return fail(400, 'invalid json');
      }
      const existing = files.get(mapKey);
      if (!existing) return fail(404, 'not found');
      if (!payload.sha || existing.sha !== payload.sha) return fail(400, 'stale sha');
      files.delete(mapKey);
      return jsonResponse(200, {});
    }
    return fail(405, 'method not allowed');
  };

  return {
    fetchImpl,
    files,
    calls,
    setOffline(value) { offline = Boolean(value); },
    putFile(repo, key, bytes, sha = `gitee-sha-${nextSha++}`) {
      files.set(keyOf(repo, key), { bytes: bytesOf(bytes), sha });
      return sha;
    },
    getFile(repo, key) {
      const entry = files.get(keyOf(repo, key));
      return entry ? { bytes: new Uint8Array(entry.bytes), sha: entry.sha } : null;
    },
    keys(repo) {
      return [...files.keys()]
        .filter((mapKey) => mapKey.startsWith(`${repo}:`))
        .map((mapKey) => mapKey.slice(repo.length + 1))
        .sort();
    },
  };
}

/** Fake WebDAV server with If-Match / If-None-Match / MKCOL / PROPFIND basics. */
export function createFakeWebDavServer({ prefix = '/dav', maxBytes = 2 * 1024 * 1024 } = {}) {
  const files = new Map();
  const dirs = new Set([prefix]);
  const calls = [];
  let nextEtag = 1;
  let offline = false;

  function parentOf(pathname) {
    const at = pathname.lastIndexOf('/');
    return at <= 0 ? '/' : pathname.slice(0, at);
  }

  function unquote(value) {
    const text = String(value || '').trim();
    return text.startsWith('W/') ? text.slice(2).replace(/^"|"$/g, '') : text.replace(/^"|"$/g, '');
  }

  function header(init, name) {
    const headers = init.headers || {};
    if (headers instanceof Headers) return headers.get(name);
    const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
    return key ? headers[key] : null;
  }

  const fetchImpl = async (input, init = {}) => {
    const url = new URL(String(input), 'http://dav.test');
    const pathname = decodeURIComponent(url.pathname);
    const method = (init.method || 'GET').toUpperCase();
    calls.push({ method, pathname, headers: init.headers || {} });
    if (offline) throw new TypeError('Failed to fetch');
    if (!pathname.startsWith(prefix)) return new Response('not found', { status: 404 });
    if (pathname.split('/').includes('..')) return new Response('forbidden', { status: 403 });
    if (method === 'OPTIONS') {
      return new Response(null, {
        status: 200,
        headers: { DAV: '1,2', Allow: 'OPTIONS, GET, HEAD, PUT, DELETE, MKCOL, PROPFIND' },
      });
    }
    if (method === 'MKCOL') {
      if (files.has(pathname) || dirs.has(pathname)) return new Response(null, { status: 405 });
      const parent = parentOf(pathname);
      if (!dirs.has(parent)) return new Response(null, { status: 409 });
      dirs.add(pathname);
      return new Response(null, { status: 201 });
    }
    if (method === 'PUT') {
      const parent = parentOf(pathname);
      if (!dirs.has(parent)) return new Response(null, { status: 409 });
      const bytes = bytesOf(init.body ?? '');
      if (bytes.length > maxBytes) return new Response(null, { status: 413 });
      const existing = files.get(pathname);
      const ifNone = header(init, 'if-none-match');
      const ifMatch = header(init, 'if-match');
      if (ifNone === '*' && existing) return new Response(null, { status: 412 });
      if (ifMatch && (!existing || unquote(ifMatch) !== existing.etag)) {
        return new Response(null, { status: 412 });
      }
      const etag = `dav-${nextEtag++}`;
      files.set(pathname, { bytes, etag });
      return new Response(null, {
        status: existing ? 204 : 201,
        headers: { ETag: `"${etag}"` },
      });
    }
    if (method === 'GET' || method === 'HEAD') {
      if (dirs.has(pathname) && !files.has(pathname)) {
        return new Response(null, { status: pathname.endsWith('/') ? 200 : 301 });
      }
      const entry = files.get(pathname);
      if (!entry) return new Response(null, { status: 404 });
      const headers = {
        ETag: `"${entry.etag}"`,
        'Content-Length': String(entry.bytes.length),
        'Content-Type': 'application/octet-stream',
      };
      return new Response(method === 'HEAD' ? null : Buffer.from(entry.bytes), { status: 200, headers });
    }
    if (method === 'DELETE') {
      const existing = files.get(pathname);
      if (!existing) return new Response(null, { status: 404 });
      const ifMatch = header(init, 'if-match');
      if (ifMatch && unquote(ifMatch) !== existing.etag) return new Response(null, { status: 412 });
      files.delete(pathname);
      return new Response(null, { status: 204 });
    }
    if (method === 'PROPFIND') {
      if (files.has(pathname)) {
        const entry = files.get(pathname);
        const xml = `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>${pathname}</d:href><d:propstat><d:prop><d:getetag>"${entry.etag}"</d:getetag><d:getcontentlength>${entry.bytes.length}</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`;
        return new Response(xml, { status: 207, headers: { 'content-type': 'application/xml' } });
      }
      if (!dirs.has(pathname)) return new Response(null, { status: 404 });
      const depth = String(header(init, 'depth') ?? '1');
      const entries = depth === '0'
        ? [{ href: pathname, dir: true }]
        : [
            { href: pathname, dir: true },
            ...[...dirs].filter((dir) => dir !== pathname && parentOf(dir) === pathname)
              .map((dir) => ({ href: dir, dir: true })),
            ...[...files.entries()].filter(([path]) => parentOf(path) === pathname)
              .map(([path, entry]) => ({ href: path, dir: false, etag: entry.etag, size: entry.bytes.length })),
          ];
      const responses = entries.map((entry) => {
        if (entry.dir) {
          return `<d:response><d:href>${entry.href}</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
        }
        return `<d:response><d:href>${entry.href}</d:href><d:propstat><d:prop><d:getetag>"${entry.etag}"</d:getetag><d:getcontentlength>${entry.size}</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
      }).join('');
      const xml = `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${responses}</d:multistatus>`;
      return new Response(xml, { status: 207, headers: { 'content-type': 'application/xml' } });
    }
    return new Response(null, { status: 405 });
  };

  return {
    fetchImpl,
    files,
    dirs,
    calls,
    setOffline(value) { offline = Boolean(value); },
    putFile(pathname, value, etag = `dav-${nextEtag++}`) {
      dirs.add(parentOf(pathname));
      files.set(pathname, { bytes: bytesOf(value), etag });
      return etag;
    },
  };
}

/** Fake GitHub Contents API server (shared by one or more simulated devices). */
export function createFakeGitHubServer({ maxBytes = 2 * 1024 * 1024 } = {}) {
  const files = new Map();
  const dirs = new Set();
  const calls = [];
  let nextSha = 1;
  let offline = false;
  const keyOf = (repo, key) => `${repo}:${key}`;
  // GitHub wraps base64 payloads at 60 characters.
  const wrapped = (bytes) => encodeBase64(bytes).replace(/(.{60})/g, '$1\n');

  const fetchImpl = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const pathname = new URL(url).pathname;
    calls.push({ method, pathname, headers: init.headers || {} });
    if (offline) throw new TypeError('Failed to fetch');

    const blobAt = pathname.indexOf('/git/blobs/');
    if (blobAt >= 0) {
      if (method !== 'GET') return jsonResponse(405, { message: 'method not allowed' });
      const sha = decodeURIComponent(pathname.slice(blobAt + '/git/blobs/'.length));
      for (const entry of files.values()) {
        if (entry.sha === sha) {
          return jsonResponse(200, {
            sha,
            content: wrapped(entry.bytes),
            encoding: 'base64',
            size: entry.bytes.length,
          });
        }
      }
      return jsonResponse(404, { message: 'Not Found' });
    }

    const at = pathname.indexOf('/contents/');
    if (at < 0 || !pathname.includes('/repos/')) {
      return jsonResponse(404, { message: 'Not Found' });
    }
    const reposAt = pathname.indexOf('/repos/');
    const repo = decodeURIComponent(pathname.slice(reposAt + '/repos/'.length, at));
    const rest = decodeURIComponent(pathname.slice(at + '/contents/'.length));
    const parts = rest.split('/').filter(Boolean);
    const name = parts[parts.length - 1] || '';
    const dir = parts.slice(0, -1).join('/');

    if (method === 'GET') {
      if (!name.endsWith('.pxproj')) {
        // Directory listing; a missing directory is a 404 like the real API.
        if (!dirs.has(rest)) return jsonResponse(404, { message: 'Not Found' });
        const rows = [];
        for (const [mapKey, entry] of files) {
          if (!mapKey.startsWith(`${repo}:`)) continue;
          const key = mapKey.slice(repo.length + 1);
          if (key.includes('/')) continue;
          rows.push({ type: 'file', name: `${key}.pxproj`, sha: entry.sha, size: entry.bytes.length });
        }
        return jsonResponse(200, rows);
      }
      const key = name.slice(0, -'.pxproj'.length);
      const entry = files.get(keyOf(repo, key));
      if (!entry) return jsonResponse(404, { message: 'Not Found' });
      if (entry.bytes.length > 1024 * 1024) {
        // Real GitHub omits the content of files above 1 MiB.
        return jsonResponse(200, {
          type: 'file',
          name: `${key}.pxproj`,
          sha: entry.sha,
          size: entry.bytes.length,
          encoding: 'none',
          content: '',
        });
      }
      return jsonResponse(200, {
        type: 'file',
        name: `${key}.pxproj`,
        sha: entry.sha,
        size: entry.bytes.length,
        encoding: 'base64',
        content: wrapped(entry.bytes),
      });
    }

    if (method === 'PUT') {
      let payload;
      try {
        payload = JSON.parse(init.body || '{}');
      } catch {
        return jsonResponse(400, { message: 'invalid json' });
      }
      if (name === '.keep') {
        // The placeholder file creates the directory the API does not create.
        dirs.add(dir);
        return jsonResponse(201, { content: { path: rest, sha: `gh-sha-${nextSha++}` } });
      }
      if (!name.endsWith('.pxproj')) {
        return jsonResponse(422, { message: 'invalid path' });
      }
      const key = name.slice(0, -'.pxproj'.length);
      const mapKey = keyOf(repo, key);
      const existing = files.get(mapKey);
      if (existing && (!payload.sha || existing.sha !== payload.sha)) {
        return jsonResponse(409, { message: 'sha does not match' });
      }
      const bytes = bytesOf(Buffer.from(payload.content || '', 'base64'));
      if (bytes.length > maxBytes) return jsonResponse(413, { message: 'too large' });
      const sha = `gh-sha-${nextSha++}`;
      files.set(mapKey, { bytes, sha });
      return jsonResponse(existing ? 200 : 201, { content: { path: rest, sha } });
    }

    if (method === 'DELETE') {
      let payload;
      try {
        payload = JSON.parse(init.body || '{}');
      } catch {
        return jsonResponse(400, { message: 'invalid json' });
      }
      const key = name.slice(0, -'.pxproj'.length);
      const mapKey = keyOf(repo, key);
      const existing = files.get(mapKey);
      if (!existing) return jsonResponse(404, { message: 'Not Found' });
      if (!payload.sha || existing.sha !== payload.sha) {
        return jsonResponse(409, { message: 'sha does not match' });
      }
      files.delete(mapKey);
      return jsonResponse(200, {});
    }

    return jsonResponse(405, { message: 'method not allowed' });
  };

  return {
    fetchImpl,
    files,
    dirs,
    calls,
    setOffline(value) { offline = Boolean(value); },
    putFile(repo, key, bytes, sha = `gh-sha-${nextSha++}`) {
      files.set(keyOf(repo, key), { bytes: bytesOf(bytes), sha });
    },
    getFile(repo, key) {
      const entry = files.get(keyOf(repo, key));
      return entry ? { bytes: entry.bytes, sha: entry.sha } : null;
    },
    keys(repo) {
      return [...files.keys()]
        .filter((mapKey) => mapKey.startsWith(`${repo}:`))
        .map((mapKey) => mapKey.slice(repo.length + 1))
        .sort();
    },
  };
}
