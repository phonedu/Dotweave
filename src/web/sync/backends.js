// Backend identity and configuration normalization.
//
// A backendId names one remote location (provider + repository/prefix) and is
// deterministic; credentials never take part in the identity, so changing a
// token keeps the same baselines and switching to another repository keeps the
// old backend's baselines untouched.

import {
  SYNC_API_BASE,
  SYNC_GITHUB_API_BASE,
  SYNC_PROVIDER,
  SYNC_REMOTE_DIR,
} from './config.js';
import { SYNC_ERROR, SyncError } from './provider.js';
import { normalizeWebDavUrl } from './webdav.js';

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export const SYNC_PROVIDERS = Object.freeze(['gitee', 'github', 'webdav']);

// Web/PWA cannot use WebDAV servers that omit CORS headers (such as Nutstore);
// keep WebDAV as a desktop/Android shell option and steer browsers to Git hosts.
export function availableProviders(isShell = false) {
  return isShell ? [...SYNC_PROVIDERS] : SYNC_PROVIDERS.filter((provider) => provider !== 'webdav');
}

export function isProviderAvailable(provider, isShell = false) {
  return availableProviders(isShell).includes(provider);
}

function normalizeRemoteDir(value, fallback = SYNC_REMOTE_DIR) {
  const dir = String(value ?? fallback).trim().replace(/^\/+|\/+$/g, '');
  if (!dir) return fallback;
  if (dir.split('/').some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new SyncError(SYNC_ERROR.INVALID, '远端目录不能包含空段、. 或 ..');
  }
  return dir;
}

function normalizeRepo(repo) {
  const value = String(repo || '').trim();
  if (!REPO_RE.test(value)) {
    throw new SyncError(SYNC_ERROR.AUTH, '仓库格式应为 owner/name');
  }
  return value;
}

function defaultBase(kind) {
  if (kind === 'github') return SYNC_GITHUB_API_BASE;
  return SYNC_API_BASE;
}

export function normalizeBackendConfig(provider, config = {}) {
  const kind = provider || SYNC_PROVIDER;
  if (kind === 'gitee' || kind === 'github') {
    return {
      repo: normalizeRepo(config.repo),
      base: String(config.base || defaultBase(kind)).replace(/\/+$/, ''),
      remoteDir: normalizeRemoteDir(config.remoteDir),
    };
  }
  if (kind === 'webdav') {
    return {
      repo: normalizeWebDavUrl(config.repo),
      remoteDir: normalizeRemoteDir(config.remoteDir),
    };
  }
  throw new SyncError(SYNC_ERROR.INVALID, `未知同步提供方：${kind}`);
}

export function backendIdFor(provider, config) {
  const kind = provider || SYNC_PROVIDER;
  const remoteDir = String(config.remoteDir || SYNC_REMOTE_DIR).replace(/^\/+|\/+$/g, '') || SYNC_REMOTE_DIR;
  if (kind === 'webdav') {
    const url = normalizeWebDavUrl(config.repo);
    let id = `webdav:${url}`;
    if (remoteDir !== SYNC_REMOTE_DIR) id += `#${remoteDir}`;
    return id;
  }
  if (kind !== 'gitee' && kind !== 'github') {
    throw new SyncError(SYNC_ERROR.INVALID, `未知同步提供方：${kind}`);
  }
  const repo = String(config.repo || '').toLowerCase();
  const base = String(config.base || defaultBase(kind)).replace(/\/+$/, '');
  let id = `${kind}:${repo}`;
  if (base !== defaultBase(kind)) id += `@${base}`;
  if (remoteDir !== SYNC_REMOTE_DIR) id += `#${remoteDir}`;
  return id;
}

export function makeBackend(provider, config = {}) {
  const kind = provider || SYNC_PROVIDER;
  const normalized = normalizeBackendConfig(kind, config);
  return {
    id: backendIdFor(kind, normalized),
    provider: kind,
    config: normalized,
    baselines: {},
    lastRun: null,
  };
}

export function backendLabel(backend) {
  if (!backend) return '';
  if (backend.provider === 'gitee') return `Gitee ${backend.config.repo}`;
  if (backend.provider === 'github') return `GitHub ${backend.config.repo}`;
  if (backend.provider === 'webdav') return `WebDAV ${backend.config.repo}`;
  return `${backend.provider}:${backend.id}`;
}
