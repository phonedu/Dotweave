// GitHub Contents API provider.
//
// One file per project: projects/<id>.pxproj, the same key convention as the
// Gitee provider so the sync core stays provider agnostic. Writes are
// conditional on the file blob sha; GitHub answers a stale sha with 409 and a
// missing parent directory with 404. The provider never logs the token and
// never retries.

import {
  SYNC_GITHUB_API_BASE,
  SYNC_MAX_BYTES,
  SYNC_REMOTE_DIR,
  SYNC_TIMEOUT_MS,
} from './config.js';
import { SYNC_ERROR, SyncError } from './provider.js';

// Matches the core/manifest project-id rule.
const ID_RE = /^[A-Za-z0-9_-]{1,96}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** Abort a request that hangs; Safari without `AbortSignal.timeout` falls back. */
function timeoutSignal(ms) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(ms);
  }
  const controller = new AbortController();
  setTimeout(() => controller.abort(), ms);
  return controller.signal;
}

function encodeBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function decodeBase64(text) {
  // GitHub wraps base64 at 60 characters; the whitespace is not content.
  const binary = atob(String(text).replace(/\s/g, ''));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

function repoPath(repo) {
  return repo.split('/').map(encodeURIComponent).join('/');
}

function errorFor(status, action) {
  if (status === 401) {
    return new SyncError(SYNC_ERROR.AUTH, 'GitHub 令牌无效或已过期');
  }
  if (status === 403) {
    // GitHub answers a missing scope and a rate limit with 403 as well.
    return new SyncError(SYNC_ERROR.AUTH, 'GitHub 拒绝访问（令牌权限不足或请求过于频繁）');
  }
  if (status === 404) {
    return new SyncError(SYNC_ERROR.NOT_FOUND, '远端文件不存在');
  }
  if (status === 409 || status === 422) {
    return new SyncError(SYNC_ERROR.CONFLICT, '远端已更新，需要另存冲突副本');
  }
  if (status === 413) {
    return new SyncError(SYNC_ERROR.TOO_LARGE, '工程超过 GitHub 单文件上限');
  }
  if (status === 429) {
    return new SyncError(SYNC_ERROR.REMOTE, 'GitHub 请求过于频繁，请稍后再试');
  }
  return new SyncError(SYNC_ERROR.REMOTE, `GitHub ${action} 失败（${status}）`);
}

export function createGithubProvider({
  repo,
  token,
  base = SYNC_GITHUB_API_BASE,
  fetchImpl = globalThis.fetch,
  remoteDir = SYNC_REMOTE_DIR,
  maxBytes = SYNC_MAX_BYTES,
  timeoutMs = SYNC_TIMEOUT_MS,
} = {}) {
  if (!REPO_RE.test(repo || '')) {
    throw new SyncError(SYNC_ERROR.AUTH, '仓库格式应为 owner/name');
  }
  if (!token) throw new SyncError(SYNC_ERROR.AUTH, '缺少访问令牌');
  if (typeof fetchImpl !== 'function') {
    throw new SyncError(SYNC_ERROR.NETWORK, '当前环境没有 fetch');
  }

  const root = `${base}/repos/${repoPath(repo)}/contents`;
  const dirUrl = `${root}/${encodeURIComponent(remoteDir)}`;
  const auth = {
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
  };
  // The Contents API does not create parent directories: the first write into
  // a fresh repository needs a placeholder file to create projects/.
  let dirReady = false;

  async function request(url, init = {}) {
    try {
      return await fetchImpl(url, {
        ...init,
        signal: init.signal || timeoutSignal(timeoutMs),
        headers: { ...auth, ...(init.headers || {}) },
      });
    } catch (cause) {
      throw new SyncError(SYNC_ERROR.NETWORK, '无法连接 GitHub', { cause });
    }
  }

  function fileUrl(key) {
    if (!ID_RE.test(key)) throw new SyncError(SYNC_ERROR.REMOTE, '同步 key 含非法字符');
    return `${dirUrl}/${encodeURIComponent(`${key}.pxproj`)}`;
  }

  /** Create the remote directory once; a failure is not fatal for the sync. */
  async function ensureDir() {
    if (dirReady) return;
    dirReady = true;
    const res = await request(`${dirUrl}/.keep`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        message: 'sync: create directory',
        content: '',
      }),
    });
    // 409/422 mean the file is already there, which is exactly what we want.
    if (!res.ok && res.status !== 409 && res.status !== 422) dirReady = false;
  }

  async function list() {
    const res = await request(dirUrl, { headers: { accept: 'application/vnd.github+json' } });
    // A fresh repository has no projects/ directory yet: treat it as empty.
    if (res.status === 404) return [];
    if (!res.ok) throw errorFor(res.status, '列目录');
    const body = await res.json();
    if (!Array.isArray(body)) return [];
    return body
      .filter((item) => item && item.type === 'file' && String(item.name).endsWith('.pxproj'))
      .map((item) => ({
        id: String(item.name).slice(0, -'.pxproj'.length),
        key: String(item.name).slice(0, -'.pxproj'.length),
        name: item.name,
        sha: item.sha,
        size: item.size,
      }));
  }

  async function get(key) {
    const res = await request(fileUrl(key), { headers: { accept: 'application/vnd.github+json' } });
    if (!res.ok) throw errorFor(res.status, '读取');
    const body = await res.json();
    if (!body || typeof body !== 'object' || body.type !== 'file') {
      throw new SyncError(SYNC_ERROR.NOT_FOUND, '远端文件不存在');
    }
    let bytes = null;
    if (typeof body.content === 'string' && body.content && body.encoding !== 'none') {
      bytes = decodeBase64(body.content);
    }
    if (!bytes || bytes.length === 0) {
      // GitHub omits the content of files above 1 MiB; the blob API still
      // serves them, and a project may be up to 2 MiB.
      const blob = await request(`${base}/repos/${repoPath(repo)}/git/blobs/${body.sha}`, {
        headers: { accept: 'application/vnd.github+json' },
      });
      if (!blob.ok) throw errorFor(blob.status, '读取');
      const blobBody = await blob.json();
      if (typeof blobBody.content !== 'string') {
        throw new SyncError(SYNC_ERROR.REMOTE, 'GitHub 未返回文件内容');
      }
      bytes = decodeBase64(blobBody.content);
    }
    if (bytes.length > maxBytes) {
      throw new SyncError(SYNC_ERROR.TOO_LARGE, `工程超过 ${maxBytes} 字节`);
    }
    return { bytes, sha: body.sha, size: body.size || bytes.length };
  }

  async function put(key, bytes, sha) {
    if (!bytes || typeof bytes.length !== 'number') {
      throw new SyncError(SYNC_ERROR.REMOTE, '工程内容为空');
    }
    if (bytes.length > maxBytes) {
      throw new SyncError(SYNC_ERROR.TOO_LARGE, `工程超过 ${maxBytes} 字节`);
    }
    await ensureDir();
    const payload = {
      message: sha ? `sync: update ${key}` : `sync: add ${key}`,
      content: encodeBase64(bytes),
    };
    if (sha) payload.sha = sha;
    const res = await request(fileUrl(key), {
      method: 'PUT',
      headers: { 'content-type': 'application/json', accept: 'application/vnd.github+json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) throw errorFor(res.status, sha ? '更新' : '创建');
    const body = await res.json().catch(() => ({}));
    return { sha: body.content?.sha || body.sha || null };
  }

  async function remove(key, sha) {
    if (!sha) throw new SyncError(SYNC_ERROR.CONFLICT, '删除远端文件需要 sha');
    const res = await request(fileUrl(key), {
      method: 'DELETE',
      headers: { 'content-type': 'application/json', accept: 'application/vnd.github+json' },
      body: JSON.stringify({ message: `sync: remove ${key}`, sha }),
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
    provider: 'github',
  });

  return { list, get, put, remove, probe, capabilities, repo, dir: remoteDir };
}
