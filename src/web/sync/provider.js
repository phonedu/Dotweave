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
