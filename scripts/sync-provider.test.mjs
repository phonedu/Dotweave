import test from 'node:test';
import assert from 'node:assert/strict';

import { createGiteeProvider } from '../src/web/sync/gitee.js';
import { SYNC_ERROR, isSyncError } from '../src/web/sync/provider.js';
import {
  conflictId,
  loadCredentials,
  saveCredentials,
  clearCredentials,
  loadSyncState,
  saveSyncState,
  hashBytes,
  pushOnly,
  pullIfRemoteNewer,
  remoteKey,
  listRemote,
  fetchRemote,
  markRemoteAdopted,
} from '../src/web/sync/index.js';

function memStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  };
}

async function withFetch(fn, handler) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

const json = (status, body = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url, init });
    return handler(url, init);
  };
  fn.calls = calls;
  return fn;
}

const provider = (fetchImpl) =>
  createGiteeProvider({ repo: 'owner/repo', token: 'secret', fetchImpl });

test('create sends POST with base64 and token header', async () => {
  const fetch = fakeFetch(() => json(201, { sha: 'newsha' }));
  const p = provider(fetch);
  const out = await p.put('p-1', new TextEncoder().encode('hi'), null);
  assert.equal(out.sha, 'newsha');
  const [call] = fetch.calls;
  assert.equal(call.init.method, 'POST');
  assert.equal(call.init.headers.authorization, 'token secret');
  assert.equal(JSON.parse(call.init.body).content, btoa('hi'));
  assert.match(call.url, /contents\/projects\/p-1\.pxproj$/);
});

test('list treats a missing directory as empty and filters pxproj', async () => {
  const empty = fakeFetch(() => json(404));
  assert.deepEqual(await provider(empty).list(), []);

  const list = fakeFetch(() => json(200, [
    { type: 'file', name: 'a.pxproj', sha: 's1', size: 1 },
    { type: 'file', name: 'notes.txt', sha: 's2', size: 2 },
    { type: 'dir', name: 'nested' },
  ]));
  const out = await provider(list).list();
  assert.deepEqual(out, [{ id: 'a', key: 'a', name: 'a.pxproj', sha: 's1', size: 1 }]);
});

test('get decodes base64', async () => {
  const fetch = fakeFetch(() => json(200, { content: btoa('hello'), sha: 's', size: 5 }));
  const out = await provider(fetch).get('p-1');
  assert.equal(new TextDecoder().decode(out.bytes), 'hello');
  assert.equal(out.sha, 's');
});

test('stale sha (Gitee 400) maps to conflict', async () => {
  const fetch = fakeFetch(() => json(400));
  await assert.rejects(
    () => provider(fetch).put('p-1', new Uint8Array([1]), 'stale'),
    (error) => isSyncError(error) && error.code === SYNC_ERROR.CONFLICT,
  );
  assert.equal(fetch.calls[0].init.method, 'PUT');
});

test('401 maps to auth, oversize fails before fetch', async () => {
  const unauthorized = fakeFetch(() => json(401));
  await assert.rejects(
    () => provider(unauthorized).list(),
    (error) => isSyncError(error) && error.code === SYNC_ERROR.AUTH,
  );

  const fetch = fakeFetch(() => json(201, { sha: 'x' }));
  await assert.rejects(
    () => provider(fetch).put('p-1', new Uint8Array(2 * 1024 * 1024 + 1), null),
    (error) => isSyncError(error) && error.code === SYNC_ERROR.TOO_LARGE,
  );
  assert.equal(fetch.calls.length, 0);
});

test('get rejects a remote file above the configured limit', async () => {
  const fetch = fakeFetch(() => json(200, { content: btoa('12345'), sha: 's', size: 5 }));
  const small = createGiteeProvider({
    repo: 'owner/repo',
    token: 't',
    fetchImpl: fetch,
    maxBytes: 4,
  });
  await assert.rejects(
    () => small.get('p-1'),
    (error) => isSyncError(error) && error.code === SYNC_ERROR.TOO_LARGE,
  );
});

test('remove sends DELETE with sha and tolerates 404', async () => {
  const fetch = fakeFetch(() => json(200));
  await provider(fetch).remove('p-1', 'sha');
  assert.equal(fetch.calls[0].init.method, 'DELETE');
  assert.equal(JSON.parse(fetch.calls[0].init.body).sha, 'sha');

  const missing = fakeFetch(() => json(404));
  await provider(missing).remove('p-1', 'sha');
});

test('invalid id and repo fail closed', async () => {
  assert.throws(
    () => createGiteeProvider({ repo: 'bad', token: 't', fetchImpl: fetch }),
    (error) => isSyncError(error) && error.code === SYNC_ERROR.AUTH,
  );
  await assert.rejects(
    () => provider(() => json(200)).get('../escape'),
    (error) => isSyncError(error) && error.code === SYNC_ERROR.REMOTE,
  );
});

test('a leading dash or underscore is a valid project key', async () => {
  const fetch = fakeFetch(() => json(200, { content: btoa('x'), sha: 's', size: 1 }));
  const out = await provider(fetch).get('_lead-id');
  assert.equal(out.sha, 's');
  assert.match(fetch.calls[0].url, /projects\/_lead-id\.pxproj$/);
});

test('credentials round-trip and conflict id stay path-safe', () => {
  const box = new Map();
  const storage = {
    getItem: (key) => (box.has(key) ? box.get(key) : null),
    setItem: (key, value) => box.set(key, String(value)),
    removeItem: (key) => box.delete(key),
  };
  saveCredentials({ repo: 'owner/repo', token: 't' }, storage);
  assert.deepEqual(loadCredentials(storage), { repo: 'owner/repo', token: 't' });
  clearCredentials(storage);
  assert.equal(loadCredentials(storage), null);

  assert.equal(conflictId('p-1', 'iPad Pro'), 'p-1-conflict-iPadPro');
  assert.match(conflictId('p-1', 'iPad/Pro'), /^p-1-conflict-iPadPro$/);
});

test('listRemote lists pxproj files and fetchRemote returns bytes', async () => {
  const storage = memStorage();
  saveCredentials({ repo: 'owner/repo', token: 't' }, storage);
  const bytes = new TextEncoder().encode('remote-project');

  await withFetch(
    async () => {
      const listed = await listRemote({ storage });
      assert.equal(listed.ok, true);
      assert.equal(listed.files.length, 1);
      assert.equal(listed.files[0].key, 'p-1');

      const fetched = await fetchRemote('p-1', { storage });
      assert.equal(fetched.ok, true);
      assert.equal(new TextDecoder().decode(fetched.bytes), 'remote-project');
      assert.equal(fetched.sha, 's1');
      assert.match(fetched.hash, /^[0-9a-f]{64}$/);
    },
    async (url) => {
      if (url.endsWith('/contents/projects')) {
        return json(200, [{ type: 'file', name: 'p-1.pxproj', sha: 's1', size: bytes.length }]);
      }
      return json(200, { content: btoa('remote-project'), sha: 's1', size: bytes.length });
    }
  );
});

test('markRemoteAdopted seeds state under the project id', () => {
  const storage = memStorage();
  saveCredentials({ repo: 'owner/repo', token: 't' }, storage);
  markRemoteAdopted('P-1', 'Name', 'legacy-key', 'sha-1', 'hash-1', storage);
  const state = loadSyncState(storage);
  assert.equal(state['P-1'].key, 'legacy-key');
  assert.equal(state['P-1'].sha, 'sha-1');
  assert.equal(state['P-1'].hash, 'hash-1');
  assert.equal(state['P-1'].name, 'Name');
});

test('listRemote is disabled without credentials', async () => {
  const out = await listRemote({ storage: memStorage() });
  assert.equal(out.ok, false);
  assert.equal(out.action, 'disabled');
});

test('push adopts a legacy name-keyed remote under the project id', async () => {
  const storage = memStorage();
  saveCredentials({ repo: 'owner/repo', token: 't' }, storage);
  const bytes = new TextEncoder().encode('project-bytes');
  const legacyKey = remoteKey('旧工程');

  const calls = [];
  await withFetch(
    async () => {
      const out = await pushOnly({ projectId: 'P-legacy', name: '旧工程', bytes }, { storage });
      assert.equal(out.action, 'adopted');
      assert.equal(out.key, legacyKey);
    },
    async (url, init = {}) => {
      calls.push({ url, method: init.method || 'GET' });
      if (url.includes(`projects/${legacyKey}.pxproj`)) {
        return json(200, { content: btoa('project-bytes'), sha: 's-legacy', size: bytes.length });
      }
      return json(200, []);
    }
  );

  const state = loadSyncState(storage);
  assert.equal(state['P-legacy'].key, legacyKey);
  assert.equal(calls.filter((call) => call.method !== 'GET').length, 0);
});

test('a same-named different project does not inherit legacy state or overwrite it', async () => {
  const storage = memStorage();
  saveCredentials({ repo: 'owner/repo', token: 't' }, storage);
  const legacyKey = remoteKey('Untitled');
  const oldBytes = new TextEncoder().encode('old-project');
  saveSyncState(
    { [legacyKey]: { sha: 's-old', hash: await hashBytes(oldBytes), name: 'Untitled' } },
    storage
  );
  const newBytes = new TextEncoder().encode('new-project');
  const writes = [];

  await withFetch(
    async () => {
      const out = await pushOnly(
        { projectId: 'P-new', name: 'Untitled', bytes: newBytes },
        { storage }
      );
      assert.equal(out.action, 'stale');
    },
    async (url, init = {}) => {
      if ((init.method || 'GET') !== 'GET') writes.push(init.method);
      if (url.includes(`projects/${legacyKey}.pxproj`)) {
        return json(200, { content: btoa('old-project'), sha: 's-old', size: oldBytes.length });
      }
      return json(200, []);
    }
  );

  assert.equal(writes.length, 0);
  const state = loadSyncState(storage);
  assert.equal(state[legacyKey].sha, 's-old');
  assert.equal(state['P-new'], undefined);
});

test('renaming a synced project keeps the remote key and writes nothing', async () => {
  const storage = memStorage();
  saveCredentials({ repo: 'owner/repo', token: 't' }, storage);
  const bytes = new TextEncoder().encode('same-bytes');
  const legacyKey = remoteKey('旧名');
  saveSyncState(
    { 'P-1': { key: legacyKey, sha: 's1', hash: await hashBytes(bytes), name: '旧名' } },
    storage
  );

  const writes = [];
  await withFetch(
    async () => {
      const out = await pushOnly({ projectId: 'P-1', name: '新名字', bytes }, { storage });
      assert.equal(out.action, 'none');
    },
    async (url, init = {}) => {
      if ((init.method || 'GET') !== 'GET') writes.push(init.method);
      if (url.includes(`projects/${legacyKey}.pxproj`)) {
        return json(200, { content: btoa('same-bytes'), sha: 's1', size: bytes.length });
      }
      return json(200, []);
    }
  );

  assert.equal(writes.length, 0);
  assert.equal(loadSyncState(storage)['P-1'].key, legacyKey);
});

test('a new project is created under its project id', async () => {
  const storage = memStorage();
  saveCredentials({ repo: 'owner/repo', token: 't' }, storage);
  const bytes = new TextEncoder().encode('new-project');
  let posted = null;

  await withFetch(
    async () => {
      const out = await pushOnly({ projectId: 'P-new', name: 'New', bytes }, { storage });
      assert.equal(out.action, 'created');
    },
    async (url, init = {}) => {
      if ((init.method || 'GET') === 'POST') {
        posted = url;
        return json(201, { sha: 's-new' });
      }
      return json(200, []);
    }
  );

  assert.match(posted, /projects\/P-new\.pxproj$/);
  assert.equal(loadSyncState(storage)['P-new'].key, 'P-new');
});

test('boot pull follows the stored remote key after migration', async () => {
  const storage = memStorage();
  saveCredentials({ repo: 'owner/repo', token: 't' }, storage);
  const local = new TextEncoder().encode('local-bytes');
  const remote = new TextEncoder().encode('remote-bytes');
  const localHash = await hashBytes(local);
  const legacyKey = remoteKey('Old');
  saveSyncState(
    { 'P-1': { key: legacyKey, sha: 's-old', hash: localHash, name: 'Old' } },
    storage
  );

  const out = await withFetch(
    () =>
      pullIfRemoteNewer(
        { projectId: 'P-1', name: 'Renamed', hash: localHash },
        { storage }
      ),
    async (url) => {
      if (url.includes(`projects/${legacyKey}.pxproj`)) {
        return json(200, { content: btoa('remote-bytes'), sha: 's-new', size: remote.length });
      }
      return json(200, []);
    }
  );

  assert.equal(out.action, 'pull');
  assert.equal(out.key, legacyKey);
});
