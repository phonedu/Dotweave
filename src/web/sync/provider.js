// Provider contract and error codes.
//
// A provider only moves bytes: it never touches the editor state, never throws
// raw fetch/HTTP errors, and never retries on its own. The controller maps
// these errors to UI status; the editor keeps working regardless.

export const SYNC_ERROR = Object.freeze({
  AUTH: 'auth',
  TOO_LARGE: 'too-large',
  CONFLICT: 'conflict',
  NOT_FOUND: 'not-found',
  NETWORK: 'network',
  REMOTE: 'remote',
  INVALID: 'invalid',
  STORAGE: 'storage',
});

export class SyncError extends Error {
  constructor(code, message, options = {}) {
    super(message, options);
    this.name = 'SyncError';
    this.code = code;
  }
}

export function isSyncError(error) {
  return error instanceof SyncError;
}

// Secrets live per backend in a separate storage key; only these flat string
// fields are accepted so tokens never ride along in state/baselines and a
// malformed entry cannot smuggle nested objects or prototype keys.
export const SECRET_FIELDS = Object.freeze([
  'token',
  'username',
  'password',
  'accessKey',
  'secretKey',
  'passphrase',
]);

export function sanitizeSecret(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw)) {
    if (!SECRET_FIELDS.includes(key)) continue;
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (trimmed) out[key] = trimmed;
  }
  return out;
}

/** Remove secret values, URL credentials and query secrets from any text. */
export function redactSecrets(text, values = []) {
  let out = String(text ?? '');
  const secrets = (Array.isArray(values) ? values : [])
    .filter((value) => typeof value === 'string' && value.length > 0)
    .sort((a, b) => b.length - a.length);
  for (const secret of secrets) out = out.split(secret).join('[已隐藏]');
  out = out.replace(/\/\/[^/\s@]+@/g, '//[已隐藏]@');
  out = out.replace(/([?&](?:token|access_token|password|secret|key)=)[^&\s]+/gi, '$1[已隐藏]');
  return out;
}
