// Versioned local sync state: one active backend plus independent baselines
// per backend, with one-time migration from the old single-Gitee flat state.
//
// Storage is injected (localStorage or a test fake). Tokens live in a separate
// secrets object and never appear in state/baselines.

import {
  SYNC_CRED_KEY,
  SYNC_STATE_KEY,
  SYNC_V2_SECRETS_KEY,
  SYNC_V2_STATE_KEY,
  SYNC_STATE_VERSION,
  SYNC_PROVIDER,
} from './config.js';
import { makeBackend } from './backends.js';
import { SYNC_ERROR, SyncError, sanitizeSecret } from './provider.js';

export function storageOrNull(storage) {
  if (storage) return storage;
  try {
    return globalThis.localStorage || null;
  } catch {
    return null;
  }
}

export function emptyState() {
  return { version: SYNC_STATE_VERSION, activeBackendId: null, backends: {} };
}

function normalizeState(raw) {
  if (!raw || typeof raw !== 'object' || raw.version !== SYNC_STATE_VERSION) return null;
  const backends = {};
  if (raw.backends && typeof raw.backends === 'object') {
    for (const [id, backend] of Object.entries(raw.backends)) {
      if (!backend || typeof backend !== 'object') continue;
      const provider = backend.provider || SYNC_PROVIDER;
      const config = backend.config && typeof backend.config === 'object' ? backend.config : {};
      const baselines = {};
      if (backend.baselines && typeof backend.baselines === 'object') {
        for (const [projectId, baseline] of Object.entries(backend.baselines)) {
          if (!baseline || typeof baseline !== 'object') continue;
          baselines[projectId] = {
            projectId: baseline.projectId || projectId,
            remoteKey: baseline.remoteKey || projectId,
            remoteSha: baseline.remoteSha || null,
            contentHash: baseline.contentHash || null,
            name: baseline.name || '',
            syncedAt: Number(baseline.syncedAt) || 0,
            deviceId: baseline.deviceId || '',
          };
        }
      }
      backends[id] = {
        id,
        provider,
        config,
        baselines,
        lastRun: backend.lastRun && typeof backend.lastRun === 'object' ? backend.lastRun : null,
      };
    }
  }
  const activeBackendId = backends[raw.activeBackendId] ? raw.activeBackendId : null;
  return { version: SYNC_STATE_VERSION, activeBackendId, backends };
}

export function loadV2State(storage) {
  const box = storageOrNull(storage);
  if (!box) return null;
  try {
    const raw = box.getItem(SYNC_V2_STATE_KEY);
    if (!raw) return null;
    return normalizeState(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function saveV2State(state, storage) {
  const box = storageOrNull(storage);
  if (!box) return false;
  try {
    box.setItem(SYNC_V2_STATE_KEY, JSON.stringify(state));
    return true;
  } catch {
    return false;
  }
}

export function emptySecrets() {
  return { version: SYNC_STATE_VERSION, backends: {} };
}

export function loadSecrets(storage) {
  const box = storageOrNull(storage);
  if (!box) return emptySecrets();
  try {
    const raw = box.getItem(SYNC_V2_SECRETS_KEY);
    if (!raw) return emptySecrets();
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.version !== SYNC_STATE_VERSION || !parsed.backends || typeof parsed.backends !== 'object' || Array.isArray(parsed.backends)) {
      return emptySecrets();
    }
    const backends = {};
    for (const [id, secret] of Object.entries(parsed.backends)) {
      if (!id || id === '__proto__' || id === 'prototype' || id === 'constructor') continue;
      const clean = sanitizeSecret(secret);
      if (Object.keys(clean).length) backends[id] = clean;
    }
    return { version: SYNC_STATE_VERSION, backends };
  } catch {
    return emptySecrets();
  }
}

export function saveSecrets(secrets, storage) {
  const box = storageOrNull(storage);
  if (!box) return false;
  const backends = {};
  for (const [id, secret] of Object.entries(secrets?.backends || {})) {
    if (!id || id === '__proto__' || id === 'prototype' || id === 'constructor') continue;
    const clean = sanitizeSecret(secret);
    if (Object.keys(clean).length) backends[id] = clean;
  }
  try {
    box.setItem(SYNC_V2_SECRETS_KEY, JSON.stringify({ version: SYNC_STATE_VERSION, backends }));
    return true;
  } catch {
    return false;
  }
}

/** Flat list of stored secret values, for error redaction only. */
export function secretValues(secrets, backendId = null) {
  const out = [];
  const entries = backendId
    ? [[backendId, secrets?.backends?.[backendId]]]
    : Object.entries(secrets?.backends || {});
  for (const [, secret] of entries) {
    if (!secret || typeof secret !== 'object') continue;
    for (const value of Object.values(secret)) {
      if (typeof value === 'string' && value) out.push(value);
    }
  }
  return out;
}

export function loadLegacy(storage) {
  const box = storageOrNull(storage);
  if (!box) return null;
  let cred = null;
  let legacyState = null;
  try {
    cred = JSON.parse(box.getItem(SYNC_CRED_KEY) || 'null');
  } catch { /* ignore malformed legacy credentials */ }
  try {
    legacyState = JSON.parse(box.getItem(SYNC_STATE_KEY) || 'null');
  } catch { /* ignore malformed legacy state */ }
  if (!cred || typeof cred !== 'object' || !cred.repo || !cred.token) return null;
  return { cred, state: legacyState && typeof legacyState === 'object' ? legacyState : {} };
}

/** Convert the old single-Gitee credential/state pair into one v2 backend. */
export function migrateLegacyState(cred, legacyState = {}, deviceId = '') {
  const provider = cred.provider || SYNC_PROVIDER;
  const backend = makeBackend(provider, {
    repo: cred.repo,
    base: cred.base,
    remoteDir: cred.remoteDir,
  });
  const state = emptyState();
  state.activeBackendId = backend.id;
  backend.baselines = {};
  for (const [key, value] of Object.entries(legacyState || {})) {
    if (!value || typeof value !== 'object') continue;
    const projectId = value.projectId || key;
    if (!projectId || !value.sha || !value.hash) continue;
    backend.baselines[projectId] = {
      projectId,
      remoteKey: value.key || key,
      remoteSha: value.sha,
      contentHash: value.hash,
      name: value.name || '',
      syncedAt: Number(value.syncedAt) || 0,
      deviceId: value.deviceId || deviceId || '',
    };
  }
  state.backends[backend.id] = backend;
  return {
    state,
    secrets: { version: SYNC_STATE_VERSION, backends: { [backend.id]: sanitizeSecret({ token: cred.token }) } },
  };
}

/**
 * Load v2 state, migrating the legacy single-backend keys when necessary.
 * The new state is persisted only after the secrets write succeeds; if the
 * write fails, the legacy keys stay in place and the migrated state is still
 * returned for this session.
 */
export function loadState(storage) {
  const existing = loadV2State(storage);
  if (existing) return existing;
  const legacy = loadLegacy(storage);
  if (!legacy) return emptyState();
  let migrated;
  try {
    migrated = migrateLegacyState(legacy.cred, legacy.state);
  } catch {
    // A malformed legacy credential (e.g. a pasted URL or bad repo) must not
    // crash boot or block clearing/saving credentials. Keep the old keys in
    // place for an explicit clear or overwrite.
    return emptyState();
  }
  const secretsSaved = saveSecrets(migrated.secrets, storage);
  const stateSaved = secretsSaved && saveV2State(migrated.state, storage);
  if (stateSaved) {
    const box = storageOrNull(storage);
    try {
      box.removeItem(SYNC_CRED_KEY);
      box.removeItem(SYNC_STATE_KEY);
    } catch { /* old keys are best-effort cleanup */ }
  }
  return migrated.state;
}

export function activeBackend(state) {
  if (!state || !state.activeBackendId) return null;
  return state.backends?.[state.activeBackendId] || null;
}

export function getBackend(state, id) {
  return state?.backends?.[id] || null;
}

export function setActiveBackend(state, id) {
  if (id !== null && !state.backends?.[id]) return state;
  return { ...state, activeBackendId: id };
}

export function upsertBackend(state, backend) {
  const previous = state.backends?.[backend.id];
  const merged = {
    ...backend,
    baselines: previous?.baselines ?? backend.baselines ?? {},
    lastRun: backend.lastRun ?? previous?.lastRun ?? null,
  };
  return { ...state, backends: { ...state.backends, [backend.id]: merged } };
}

export function removeBackend(state, id) {
  if (!state.backends?.[id]) return state;
  const backends = { ...state.backends };
  delete backends[id];
  const activeBackendId = state.activeBackendId === id
    ? (Object.keys(backends)[0] || null)
    : state.activeBackendId;
  return { ...state, activeBackendId, backends };
}

export function baselineFor(state, backendId, projectId) {
  return state?.backends?.[backendId]?.baselines?.[projectId] || null;
}

export function setBaseline(state, backendId, projectId, baseline) {
  const backend = state.backends?.[backendId];
  if (!backend) return state;
  return {
    ...state,
    backends: {
      ...state.backends,
      [backendId]: {
        ...backend,
        baselines: {
          ...(backend.baselines || {}),
          [projectId]: { ...baseline, projectId },
        },
      },
    },
  };
}

export function setLastRun(state, backendId, lastRun) {
  const backend = state.backends?.[backendId];
  if (!backend) return state;
  return {
    ...state,
    backends: {
      ...state.backends,
      [backendId]: { ...backend, lastRun },
    },
  };
}

export function deleteSecret(secrets, backendId) {
  const backends = { ...(secrets?.backends || {}) };
  delete backends[backendId];
  return { version: SYNC_STATE_VERSION, backends };
}

export function assertStorage(ok, message = '同步状态未能保存') {
  if (!ok) throw new SyncError(SYNC_ERROR.STORAGE, message);
  return true;
}
