import test from 'node:test';
import assert from 'node:assert/strict';

import { redactSecrets, SyncError } from '../src/web/sync/provider.js';
import {
  SYNC_V2_SECRETS_KEY,
  SYNC_V2_STATE_KEY,
} from '../src/web/sync/config.js';
import { loadSecrets } from '../src/web/sync/state.js';
import {
  activateBackend,
  clearBackendCredentials,
  credentialInfo,
  listBackends,
  loadCredentials,
  redactErrorMessage,
  saveCredentials,
  saveSyncState,
} from '../src/web/sync/index.js';

function memStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem(key) { return map.has(key) ? map.get(key) : null; },
    setItem(key, value) { map.set(key, String(value)); },
    removeItem(key) { map.delete(key); },
  };
}

test('secrets stay isolated per backend and clearing one secret keeps the other backend and baselines', () => {
  const storage = memStorage();
  saveCredentials({ provider: 'gitee', repo: 'owner/a', token: 'gitee-secret-123' }, storage);
  saveSyncState({
    p1: { projectId: 'p1', key: 'p1', sha: 's1', hash: 'h1', name: 'A' },
  }, storage);
  saveCredentials({ provider: 'github', repo: 'owner/b', token: 'ghp_secret_abc' }, storage);
  saveSyncState({
    p2: { projectId: 'p2', key: 'p2', sha: 's2', hash: 'h2', name: 'B' },
  }, storage);

  const listed = listBackends(storage);
  assert.equal(listed.length, 2);
  assert.ok(listed.every((b) => b.hasToken));
  assert.ok(!JSON.stringify(listed).includes('secret'));

  // State JSON must never contain secrets.
  const stateRaw = storage.getItem(SYNC_V2_STATE_KEY);
  assert.ok(!stateRaw.includes('gitee-secret-123'));
  assert.ok(!stateRaw.includes('ghp_secret_abc'));

  assert.equal(clearBackendCredentials('gitee:owner/a', storage), true);
  const after = listBackends(storage);
  const gitee = after.find((b) => b.id === 'gitee:owner/a');
  const github = after.find((b) => b.id === 'github:owner/b');
  assert.equal(gitee.hasToken, false, 'cleared backend loses its secret');
  assert.equal(gitee.baselineCount, 1, 'baselines survive clearing a secret');
  assert.equal(github.hasToken, true, 'other backend secret is untouched');
  assert.equal(github.baselineCount, 1);
  assert.equal(loadCredentials(storage).token, 'ghp_secret_abc');
  assert.equal(clearBackendCredentials('gitee:owner/a', storage), false);
  assert.equal(clearBackendCredentials('unknown:owner/x', storage), false);
});

test('saving with a blank token reuses the stored token for the same backend but not for a new repo', () => {
  const storage = memStorage();
  saveCredentials({ provider: 'github', repo: 'owner/b', token: 'ghp_secret_abc' }, storage);
  assert.doesNotThrow(() => saveCredentials({ provider: 'github', repo: 'owner/b', token: '' }, storage));
  assert.equal(loadCredentials(storage).token, 'ghp_secret_abc');
  assert.equal(loadCredentials(storage).repo, 'owner/b');
  assert.throws(
    () => saveCredentials({ provider: 'github', repo: 'owner/other', token: '   ' }, storage),
    (e) => e.code === 'auth',
  );
});

test('credentialInfo exposes provider/repo/hasToken without returning the token', () => {
  const storage = memStorage();
  assert.equal(credentialInfo(storage), null);
  saveCredentials({ provider: 'gitee', repo: 'owner/a', token: 'gitee-secret-123' }, storage);
  const info = credentialInfo(storage);
  assert.deepEqual(info, {
    provider: 'gitee',
    repo: 'owner/a',
    hasToken: true,
    backendId: 'gitee:owner/a',
  });
  assert.ok(!JSON.stringify(info).includes('secret'));
});

test('malformed secrets storage is tolerated and unknown/non-string fields are dropped', () => {
  const storage = memStorage({
    [SYNC_V2_SECRETS_KEY]: JSON.stringify({
      version: 2,
      backends: {
        'gitee:owner/a': {
          token: 123,
          username: ' alice ',
          password: '',
          extra: 'drop-me',
        },
        'github:owner/b': 'not-an-object',
        '__proto__': { token: 'polluted' },
      },
    }),
  });
  const secrets = loadSecrets(storage);
  assert.deepEqual(secrets.backends['gitee:owner/a'], { username: 'alice' });
  assert.equal(secrets.backends['github:owner/b'], undefined);
  assert.equal(Object.prototype.polluted, undefined);
  assert.deepEqual(loadSecrets(memStorage({ [SYNC_V2_SECRETS_KEY]: 'not-json' })), {
    version: 2,
    backends: {},
  });
});

test('redactSecrets removes secret values, URL credentials and query tokens', () => {
  const text = 'push failed: token=ghp_secret_abc https://alice:pw123@example.com/x?token=t0k&x=1 and gitee-secret-123';
  const out = redactSecrets(text, ['ghp_secret_abc', 'gitee-secret-123', 't0k', '']);
  assert.ok(!out.includes('ghp_secret_abc'));
  assert.ok(!out.includes('gitee-secret-123'));
  assert.ok(!out.includes('alice:pw123'));
  assert.ok(!out.includes('t0k'));
  assert.ok(out.includes('[已隐藏]'));
  assert.ok(out.includes('&x=1'));
});

test('redactErrorMessage strips stored tokens from sync error messages', () => {
  const storage = memStorage();
  saveCredentials({ provider: 'github', repo: 'owner/b', token: 'ghp_secret_abc' }, storage);
  const message = redactErrorMessage(new SyncError('remote', 'failed with ghp_secret_abc'), storage);
  assert.equal(message.includes('ghp_secret_abc'), false);
  assert.equal(redactErrorMessage(new Error('boom ghp_secret_abc'), storage), '同步失败');
});