// Public sync module surface .
//
// Glue-free on purpose: this module moves bytes and reports status. The editor
// decides when to push/pull and how to apply a pulled document. Every failure
// becomes a status value; nothing here throws into the editing path.

import {
  SYNC_ENABLED,
  SYNC_PROVIDER,
  SYNC_MAX_BYTES,
  SYNC_CRED_KEY,
  SYNC_STATE_KEY,
  SYNC_PUSH_DEBOUNCE_MS,
  SYNC_PUSH_MIN_INTERVAL_MS,
} from './config.js';
import { createGiteeProvider } from './gitee.js';
import { SYNC_ERROR, SyncError, isSyncError } from './provider.js';

let listener = null;
let syncStatus = { phase: 'idle', message: '', at: 0 };
let pushTimer = 0;
let lastPushAt = 0;
let pendingJob = null;

function setStatus(phase, message = '') {
  syncStatus = { phase, message, at: Date.now() };
  if (listener) {
    try {
      listener({ ...syncStatus });
    } catch {
      /* listeners never break sync */
    }
  }
}

export function setStatusListener(fn) {
  listener = fn;
}

export function getStatus() {
  return { ...syncStatus };
}

function storageOrNull(storage) {
  if (storage) return storage;
  try {
    return globalThis.localStorage || null;
  } catch {
    return null;
  }
}

export function loadCredentials(storage) {
  const box = storageOrNull(storage);
  if (!box) return null;
  try {
    const raw = box.getItem(SYNC_CRED_KEY);
    if (!raw) return null;
    const cred = JSON.parse(raw);
    if (!cred || !cred.repo || !cred.token) return null;
    return { repo: cred.repo, token: cred.token };
  } catch {
    return null;
  }
}

export function saveCredentials(cred, storage) {
  const box = storageOrNull(storage);
  if (!box) throw new SyncError(SYNC_ERROR.AUTH, '当前环境无法保存凭据');
  if (!cred || !cred.repo || !cred.token) {
    throw new SyncError(SYNC_ERROR.AUTH, '仓库与 token 都必须填写');
  }
  let previous = null;
  try {
    previous = JSON.parse(box.getItem(SYNC_CRED_KEY) || 'null');
  } catch { /* ignore */ }
  box.setItem(SYNC_CRED_KEY, JSON.stringify({ repo: cred.repo, token: cred.token }));
  if (previous && previous.repo !== cred.repo) box.removeItem(SYNC_STATE_KEY);
  setStatus('idle');
}

export function clearCredentials(storage) {
  const box = storageOrNull(storage);
  if (!box) return;
  box.removeItem(SYNC_CRED_KEY);
  box.removeItem(SYNC_STATE_KEY);
  setStatus('unconfigured');
}

export function loadSyncState(storage) {
  const box = storageOrNull(storage);
  if (!box) return {};
  try {
    const raw = box.getItem(SYNC_STATE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function saveSyncState(state, storage) {
  const box = storageOrNull(storage);
  if (!box) return false;
  try {
    box.setItem(SYNC_STATE_KEY, JSON.stringify(state || {}));
    return true;
  } catch {
    // Quota/private mode: the project itself is still saved; callers that
    // depend on the baseline (import) surface the failure.
    return false;
  }
}

function remember(projectId, value, storage) {
  const all = loadSyncState(storage);
  all[projectId] = { ...value, projectId };
  return saveSyncState(all, storage);
}

/**
 * Sync state for a project, keyed by stable projectId .
 *
 * Pre-v5 state was keyed by `remoteKey(name)` and did not store the key. On
 * first use, migrate such an entry to the projectId and keep its remote key,
 * so a rename never creates a second file. Returns `{ key, entry }`; `entry`
 * is null when this project has never synced.
 */
function stateFor(projectId, name, hash, storage) {
  const all = loadSyncState(storage);
  const direct = all[projectId];
  if (direct) return { key: direct.key || projectId, entry: direct, all };

  const legacyNameKey = remoteKey(name);
  let storedKey = null;
  let legacy = all[legacyNameKey] || null;
  if (legacy) storedKey = legacyNameKey;
  if (!legacy) {
    for (const [key, value] of Object.entries(all)) {
      if (value && value.name === name && !value.projectId) {
        legacy = value;
        storedKey = key;
        break;
      }
    }
  }
  // A name match alone is not identity: only migrate when the bytes are the
  // same. Otherwise a new "Untitled" would inherit another project's state and
  // overwrite its remote file.
  if (!legacy || !hash || legacy.hash !== hash) {
    return { key: projectId, entry: null, all };
  }

  const entry = {
    ...legacy,
    key: legacy.key || storedKey,
    projectId,
    name,
  };
  delete all[storedKey];
  all[projectId] = entry;
  saveSyncState(all, storage);
  return { key: entry.key, entry, all };
}

export function conflictId(key, device = 'device') {
  const safeDevice = String(device).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 16) || 'device';
  return `${key}-conflict-${safeDevice}`;
}

export function deviceId(storage) {
  const box = storageOrNull(storage);
  if (!box) return 'device';
  const key = 'pixeltool:sync:device';
  try {
    let id = box.getItem(key);
    if (!id) {
      id = (crypto.randomUUID ? crypto.randomUUID() : `d-${Date.now().toString(36)}`).slice(0, 16);
      box.setItem(key, id);
    }
    return id;
  } catch {
    return 'device';
  }
}

/** Legacy remote key = base64url(name). New syncs use the stable projectId;
 *  this helper only finds pre-v5 files so they can be adopted. */
export function remoteKey(name) {
  const text = String(name || 'Untitled').slice(0, 48);
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return (btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') || 'untitled').slice(0, 64);
}

export async function hashBytes(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

function providerFrom(cred) {
  if (!cred) throw new SyncError(SYNC_ERROR.AUTH, '未配置 Gitee 仓库与 token');
  if (SYNC_PROVIDER !== 'gitee') {
    throw new SyncError(SYNC_ERROR.REMOTE, `未知同步提供方：${SYNC_PROVIDER}`);
  }
  return createGiteeProvider({ repo: cred.repo, token: cred.token });
}

async function getRemote(provider, key) {
  try {
    return await provider.get(key);
  } catch (error) {
    if (isSyncError(error) && error.code === SYNC_ERROR.NOT_FOUND) return null;
    throw error;
  }
}

async function uploadConflict(provider, key, bytes, device) {
  const conflictKey = conflictId(key, device);
  const existing = await getRemote(provider, conflictKey);
  const out = existing
    ? await provider.put(conflictKey, bytes, existing.sha)
    : await provider.put(conflictKey, bytes, null);
  return { key: conflictKey, sha: out.sha };
}

function describe(error) {
  if (isSyncError(error)) return error.message;
  return '同步失败';
}

export function configured(storage) {
  return SYNC_ENABLED && Boolean(loadCredentials(storage));
}

export function configStatus(storage) {
  return {
    enabled: SYNC_ENABLED,
    configured: Boolean(loadCredentials(storage)),
    provider: SYNC_PROVIDER,
    maxBytes: SYNC_MAX_BYTES,
    phase: syncStatus.phase,
  };
}

/** List remote `projects/*.pxproj` files . Never throws into the shell. */
export async function listRemote({ storage } = {}) {
  if (!configured(storage)) {
    return { ok: false, action: 'disabled', message: '未配置 Gitee 仓库与 token' };
  }
  try {
    const provider = providerFrom(loadCredentials(storage));
    setStatus('syncing', '正在读取云端列表');
    const files = await provider.list();
    setStatus('idle');
    return { ok: true, files };
  } catch (error) {
    setStatus('error', describe(error));
    return { ok: false, action: 'error', message: describe(error) };
  }
}

/** Download one remote project by key. */
export async function fetchRemote(key, { storage } = {}) {
  if (!configured(storage)) {
    return { ok: false, action: 'disabled', message: '未配置 Gitee 仓库与 token' };
  }
  try {
    const provider = providerFrom(loadCredentials(storage));
    setStatus('syncing', '正在下载云端工程');
    const remote = await provider.get(key);
    const hash = await hashBytes(remote.bytes);
    setStatus('idle');
    return { ok: true, bytes: remote.bytes, sha: remote.sha, hash };
  } catch (error) {
    setStatus('error', describe(error));
    return { ok: false, action: 'error', message: describe(error) };
  }
}

/** Mark a freshly imported remote as the synced baseline for this project.
 *  Returns false when the baseline could not be persisted. */
export function markRemoteAdopted(projectId, name, key, sha, hash, storage) {
  const id = projectId || key;
  const ok = remember(id, { key: key || id, sha, hash, name }, storage);
  setStatus(ok ? 'synced' : 'error', ok ? '' : '同步基线未保存');
  return ok;
}

/** Create/update the remote file for a local project. Never pulls. */
export async function pushOnly({ projectId, name, bytes }, { storage } = {}) {
  if (!configured(storage)) return { action: 'disabled' };
  const provider = providerFrom(loadCredentials(storage));
  const id = projectId || remoteKey(name);
  const hash = await hashBytes(bytes);
  const { key: storedKey, entry } = stateFor(id, name, hash, storage);
  let key = storedKey;
  setStatus('syncing', '正在推送');
  try {
    let remote = await getRemote(provider, key);
    if (!remote && !entry) {
      // Pre-v5 remotes were keyed by project name. Adopt one only when the
      // bytes match, so a rename never creates a second orphan file.
      const legacyKey = remoteKey(name);
      if (legacyKey !== key) {
        const legacy = await getRemote(provider, legacyKey);
        if (legacy) {
          if (sameBytes(legacy.bytes, bytes)) {
            key = legacyKey;
            remote = legacy;
          } else {
            setStatus('stale', '云端已有同名旧工程，需手动导入或另存');
            return { action: 'stale', key };
          }
        }
      }
    }
    if (!remote) {
      const out = await provider.put(key, bytes, null);
      remember(id, { key, sha: out.sha, hash, name }, storage);
      setStatus('synced');
      return { action: 'created', sha: out.sha, key };
    }
    if (!entry) {
      if (sameBytes(remote.bytes, bytes)) {
        remember(id, { key, sha: remote.sha, hash, name }, storage);
        setStatus('synced');
        return { action: 'adopted', key };
      }
      setStatus('stale', '云端已有同名工程，需手动同步');
      return { action: 'stale', key };
    }
    if (entry.sha !== remote.sha) {
      setStatus('stale', '云端已更新，需手动同步');
      return { action: 'stale', key };
    }
    if (entry.hash === hash) {
      setStatus('synced');
      return { action: 'none', key };
    }
    const out = await provider.put(key, bytes, remote.sha);
    remember(id, { key, sha: out.sha, hash, name }, storage);
    setStatus('synced');
    return { action: 'pushed', sha: out.sha, key };
  } catch (error) {
    setStatus('error', describe(error));
    throw error;
  }
}

/** Manual/boot sync. Returns {action:'pull', key, remote, conflict} when the
 *  caller must apply the remote document, or a push result otherwise. */
export async function syncNow({ projectId, name, bytes }, { storage } = {}) {
  if (!configured(storage)) return { action: 'disabled' };
  const provider = providerFrom(loadCredentials(storage));
  const id = projectId || remoteKey(name);
  const hash = await hashBytes(bytes);
  const { key: storedKey, entry } = stateFor(id, name, hash, storage);
  let key = storedKey;
  setStatus('syncing', '正在同步');
  try {
    let remote = await getRemote(provider, key);
    if (!remote && !entry) {
      const legacyKey = remoteKey(name);
      if (legacyKey !== key) {
        const legacy = await getRemote(provider, legacyKey);
        if (legacy) {
          if (sameBytes(legacy.bytes, bytes)) {
            key = legacyKey;
            remote = legacy;
          } else {
            setStatus('stale', '云端已有同名旧工程，需手动导入或另存');
            return { action: 'stale', key };
          }
        }
      }
    }
    if (!remote) {
      const out = await provider.put(key, bytes, null);
      remember(id, { key, sha: out.sha, hash, name }, storage);
      setStatus('synced');
      return { action: 'created', sha: out.sha, key };
    }

    const remoteHash = await hashBytes(remote.bytes);
    if (entry && entry.sha === remote.sha) {
      if (entry.hash === hash) {
        setStatus('synced');
        return { action: 'none', key };
      }
      const out = await provider.put(key, bytes, remote.sha);
      remember(id, { key, sha: out.sha, hash, name }, storage);
      setStatus('synced');
      return { action: 'pushed', sha: out.sha, key };
    }

    if (entry && entry.sha !== remote.sha && entry.hash === hash) {
      setStatus('pulled');
      return {
        action: 'pull',
        key,
        remote: { bytes: remote.bytes, sha: remote.sha, hash: remoteHash },
        conflict: false,
      };
    }

    if (entry && entry.sha !== remote.sha) {
      await uploadConflict(provider, key, bytes, deviceId(storage));
      setStatus('conflict', '已上传冲突副本，载入云端版本');
      return {
        action: 'pull',
        key,
        remote: { bytes: remote.bytes, sha: remote.sha, hash: remoteHash },
        conflict: true,
      };
    }

    if (!entry) {
      if (sameBytes(remote.bytes, bytes)) {
        remember(id, { key, sha: remote.sha, hash, name }, storage);
        setStatus('synced');
        return { action: 'adopted', key };
      }
      await uploadConflict(provider, key, bytes, deviceId(storage));
      setStatus('conflict', '云端已有同名工程；本地版本已另存冲突副本');
      return {
        action: 'pull',
        key,
        remote: { bytes: remote.bytes, sha: remote.sha, hash: remoteHash },
        conflict: true,
      };
    }

    setStatus('synced');
    return { action: 'none', key };
  } catch (error) {
    setStatus('error', describe(error));
    throw error;
  }
}

/** Boot-time pull only when the remote changed and the local copy is clean. */
export async function pullIfRemoteNewer({ projectId, name, hash }, { storage } = {}) {
  if (!configured(storage)) return { action: 'disabled' };
  const provider = providerFrom(loadCredentials(storage));
  const id = projectId || remoteKey(name);
  const { key, entry } = stateFor(id, name, hash, storage);
  if (!entry) return { action: 'none' };
  try {
    const remote = await getRemote(provider, key);
    if (!remote || remote.sha === entry.sha) return { action: 'none' };
    if (entry.hash !== hash) return { action: 'local-dirty' };
    const remoteHash = await hashBytes(remote.bytes);
    setStatus('pulled');
    return {
      action: 'pull',
      key,
      remote: { bytes: remote.bytes, sha: remote.sha, hash: remoteHash },
      conflict: false,
    };
  } catch (error) {
    setStatus('error', describe(error));
    return { action: 'error' };
  }
}

export function markPulled(projectId, name, key, sha, hash, storage, phase = 'synced') {
  const id = projectId || remoteKey(name);
  remember(id, { key: key || id, sha, hash, name }, storage);
  setStatus(phase);
}

/** The pulled bytes could not be applied; ask the user to sync again. */
export function markSyncStale(message = '本地有未保存改动，请重新同步') {
  setStatus('stale', message);
}

export function schedulePush(job, { storage } = {}) {
  if (!configured(storage)) return { scheduled: false };
  if (!job || !job.name || !job.bytes) return { scheduled: false };
  const withId = { ...job, projectId: job.projectId || remoteKey(job.name) };
  pendingJob = { job: withId, storage };
  if (pushTimer) return { scheduled: true };
  const since = Date.now() - lastPushAt;
  const delay = lastPushAt === 0
    ? SYNC_PUSH_DEBOUNCE_MS
    : Math.max(SYNC_PUSH_DEBOUNCE_MS, SYNC_PUSH_MIN_INTERVAL_MS - since);
  pushTimer = setTimeout(async () => {
    pushTimer = 0;
    const next = pendingJob;
    pendingJob = null;
    if (!next) return;
    lastPushAt = Date.now();
    try {
      await pushOnly(next.job, { storage: next.storage });
    } catch {
      /* status already reports it; local save is unaffected */
    }
  }, delay);
  return { scheduled: true };
}

export function cancelScheduledPush() {
  clearTimeout(pushTimer);
  pushTimer = 0;
  pendingJob = null;
}

export function init() {
  if (!SYNC_ENABLED) return { enabled: false };
  const cred = loadCredentials();
  setStatus(cred ? 'idle' : 'unconfigured');
  return { enabled: Boolean(cred), configured: Boolean(cred) };
}

export { SYNC_ENABLED, SYNC_ERROR, SyncError, isSyncError };
