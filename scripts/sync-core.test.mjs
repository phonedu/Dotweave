import test from 'node:test';
import assert from 'node:assert/strict';

import { conflictRemoteKey, isConflictRemoteKey, planBackendSync, planProjectSync } from '../src/web/sync/core.js';
import { backendIdFor, makeBackend } from '../src/web/sync/backends.js';
import {
  activeBackend,
  loadSecrets,
  loadState,
  migrateLegacyState,
  saveV2State,
  setBaseline,
} from '../src/web/sync/state.js';
import {
  activateBackend,
  clearCredentials,
  configStatus,
  fetchRemote,
  hashBytes,
  listBackends,
  loadCredentials,
  markPulled,
  markRemoteAdopted,
  pushOnly,
  saveCredentials,
  syncNow,
} from '../src/web/sync/index.js';

function memStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    failKeys: new Set(),
    getItem(key) { return map.has(key) ? map.get(key) : null; },
    setItem(key, value) {
      if (this.failKeys.has(key)) throw new Error('quota');
      map.set(key, String(value));
    },
    removeItem(key) { map.delete(key); },
  };
}

const enc = (text) => new TextEncoder().encode(text);
const hashOf = (text) => hashBytes(enc(text));

const json = (status, body = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function b64(bytes) {
  return Buffer.from(bytes).toString('base64');
}

function fakeGitee() {
  const files = new Map();
  const calls = [];
  let nextSha = 1;
  const keyOf = (repo, key) => `${repo}:${key}`;
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || 'GET';
    const pathname = new URL(url).pathname;
    calls.push({ url, method, pathname, body: init.body });
    const marker = '/contents/';
    const at = pathname.indexOf(marker);
    const reposAt = pathname.indexOf('/repos/');
    const repo = decodeURIComponent(pathname.slice(reposAt + '/repos/'.length, at));
    const rest = decodeURIComponent(pathname.slice(at + marker.length));
    if (rest === 'projects') {
      const rows = [];
      for (const [mapKey, entry] of files) {
        if (!mapKey.startsWith(`${repo}:`)) continue;
        const key = mapKey.slice(repo.length + 1);
        rows.push({ type: 'file', name: `${key}.pxproj`, sha: entry.sha, size: entry.bytes.length });
      }
      return json(200, rows);
    }
    const pathInDir = rest.startsWith('projects/') ? rest.slice('projects/'.length) : rest;
    const fileKey = pathInDir.endsWith('.pxproj') ? pathInDir.slice(0, -'.pxproj'.length) : pathInDir;
    const mapKey = keyOf(repo, fileKey);
    if (method === 'GET') {
      const entry = files.get(mapKey);
      if (!entry) return json(404);
      return json(200, { content: b64(entry.bytes), sha: entry.sha, size: entry.bytes.length });
    }
    if (method === 'POST' || method === 'PUT') {
      const payload = JSON.parse(init.body);
      const bytes = new Uint8Array(Buffer.from(payload.content, 'base64'));
      const existing = files.get(mapKey);
      if (method === 'PUT' && payload.sha && (!existing || existing.sha !== payload.sha)) {
        return json(400, { message: 'stale sha' });
      }
      if (method === 'POST' && existing) return json(422, { message: 'exists' });
      const sha = `sha-${nextSha++}`;
      files.set(mapKey, { bytes, sha });
      return json(method === 'POST' ? 201 : 200, { sha });
    }
    if (method === 'DELETE') {
      const payload = JSON.parse(init.body || '{}');
      const existing = files.get(mapKey);
      if (!existing || existing.sha !== payload.sha) return json(400);
      files.delete(mapKey);
      return json(200);
    }
    return json(405);
  };
  return {
    fetchImpl,
    files,
    calls,
    putFile(repo, key, bytes, sha = `pre-${nextSha++}`) {
      files.set(keyOf(repo, key), { bytes, sha });
      return sha;
    },
  };
}

async function withFetch(handler, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

// ---- pure planning -------------------------------------------------------

test('core plans first contact, equal, create and remote-missing without deleting', async () => {
  const hashA = await hashOf('aaa');
  const hashB = await hashOf('bbb');

  assert.deepEqual(
    planProjectSync({ projectId: 'P1', local: { hash: hashA }, remote: null, base: null }),
    {
      action: 'create',
      reason: 'first-contact-local-only',
      projectId: 'P1',
      remoteKey: 'P1',
      localHash: hashA,
      firstSync: true,
      needsConfirmation: false,
    }
  );

  const equal = planProjectSync({
    projectId: 'P1',
    local: { hash: hashA },
    remote: { sha: 's1', hash: hashA },
    base: null,
  });
  assert.equal(equal.action, 'equal');
  assert.equal(equal.reason, 'first-contact-equal');
  assert.equal(equal.firstSync, true);

  const missing = planProjectSync({
    projectId: 'P1',
    local: { hash: hashA },
    remote: null,
    base: { remoteKey: 'P1', remoteSha: 's1', contentHash: hashA },
  });
  assert.equal(missing.action, 'remote-missing');

  const localGone = planProjectSync({
    projectId: 'P1',
    local: null,
    remote: { sha: 's1', hash: hashA },
    base: { remoteKey: 'P1', remoteSha: 's1', contentHash: hashA },
  });
  assert.equal(localGone.action, 'local-deleted');
  assert.equal(planProjectSync({ projectId: 'P1', local: { hash: hashA, dirty: true }, remote: null, base: null }).action, 'deferred');
  assert.notEqual(hashA, hashB);
});

test('core three-way decisions: upload, download, converged and conflict', async () => {
  const hBase = await hashOf('base');
  const hLocal = await hashOf('local');
  const hRemote = await hashOf('remote');
  const base = { remoteKey: 'P1', remoteSha: 's-base', contentHash: hBase };

  const upload = planProjectSync({
    projectId: 'P1',
    local: { hash: hLocal },
    remote: { sha: 's-base', hash: hBase },
    base,
  });
  assert.equal(upload.action, 'upload');

  const download = planProjectSync({
    projectId: 'P1',
    local: { hash: hBase },
    remote: { sha: 's-remote', hash: hRemote },
    base,
  });
  assert.equal(download.action, 'download');

  const converged = planProjectSync({
    projectId: 'P1',
    local: { hash: hRemote },
    remote: { sha: 's-remote', hash: hRemote },
    base,
  });
  assert.equal(converged.action, 'equal');
  assert.equal(converged.reason, 'converged');

  const conflict = planProjectSync({
    projectId: 'P1',
    local: { hash: hLocal },
    remote: { sha: 's-remote', hash: hRemote },
    base,
  });
  assert.equal(conflict.action, 'conflict');
  assert.equal(conflict.reason, 'both-changed');
  assert.equal(conflict.conflictKey, `P1-conflict-${hLocal.slice(0, 8)}`);
  assert.equal(isConflictRemoteKey(conflict.conflictKey), true);
  assert.equal(isConflictRemoteKey('P1'), false);

  const first = planProjectSync({
    projectId: 'P1',
    local: { hash: hLocal },
    remote: { sha: 's-remote', hash: hRemote },
    base: null,
  });
  assert.equal(first.action, 'conflict');
  assert.equal(first.firstSync, true);
  assert.equal(first.needsConfirmation, true);
});

test('backend plan splits conflict copies from ordinary projects', async () => {
  const h = await hashOf('same');
  const out = planBackendSync({
    localProjects: [{ projectId: 'P1', hash: h }],
    remoteFiles: [
      { key: 'P1', sha: 's1', hash: h },
      { key: `P1-conflict-${h.slice(0, 8)}`, sha: 's2', hash: await hashOf('other') },
      { key: 'P2', sha: 's3', hash: await hashOf('remote-only') },
    ],
    baselines: {},
  });
  assert.equal(out.conflictFiles.length, 1);
  assert.equal(out.plans.find((plan) => plan.projectId === 'P1').action, 'equal');
  const remoteOnly = out.plans.find((plan) => plan.projectId === 'P2');
  assert.equal(remoteOnly.action, 'download');
  assert.equal(remoteOnly.needsConfirmation, true);
});

test('conflictRemoteKey is deterministic and rejects bad ids/hashes', () => {
  assert.equal(conflictRemoteKey('P1', 'abcdef0123456789'), 'P1-conflict-abcdef01');
  assert.throws(() => conflictRemoteKey('../x', 'abcdef0123456789'));
  assert.throws(() => conflictRemoteKey('P1', 'not-a-hash'));
});

// ---- state and migration ------------------------------------------------

test('legacy single-Gitee state migrates to a v2 backend without losing baselines or token', async () => {
  const storage = memStorage();
  storage.setItem('pixeltool:sync:cred', JSON.stringify({ repo: 'Owner/Repo', token: 'secret-token' }));
  storage.setItem('pixeltool:sync:state', JSON.stringify({
    'P-1': { projectId: 'P-1', key: 'P-old', sha: 's1', hash: 'a'.repeat(64), name: 'Old', syncedAt: 123 },
    legacyNameKey: { key: 'legacyNameKey', sha: 's2', hash: 'b'.repeat(64), name: 'Legacy' },
    broken: { name: 'no hash' },
  }));
  const state = loadState(storage);
  const backend = activeBackend(state);
  assert.equal(backend.id, 'gitee:owner/repo');
  assert.equal(state.activeBackendId, backend.id);
  assert.deepEqual(state.backends[backend.id].baselines['P-1'], {
    projectId: 'P-1',
    remoteKey: 'P-old',
    remoteSha: 's1',
    contentHash: 'a'.repeat(64),
    name: 'Old',
    syncedAt: 123,
    deviceId: '',
  });
  assert.equal(state.backends[backend.id].baselines.legacyNameKey.remoteKey, 'legacyNameKey');
  assert.equal(state.backends[backend.id].baselines.broken, undefined);

  const secrets = loadSecrets(storage);
  assert.deepEqual(secrets.backends[backend.id], { token: 'secret-token' });
  const rawState = storage.getItem('pixeltool:sync:v2:state');
  assert.ok(!rawState.includes('secret-token'), 'token must not leak into state');
  assert.equal(storage.getItem('pixeltool:sync:cred'), null);
  assert.equal(storage.getItem('pixeltool:sync:state'), null);

  // A second load reads v2 directly and stays stable.
  const again = loadState(storage);
  assert.equal(again.activeBackendId, backend.id);
  assert.equal(again.backends[backend.id].baselines['P-1'].remoteSha, 's1');
});

test('legacy migration keeps old keys when v2 persistence fails', () => {
  const storage = memStorage();
  storage.setItem('pixeltool:sync:cred', JSON.stringify({ repo: 'owner/repo', token: 't' }));
  storage.setItem('pixeltool:sync:state', JSON.stringify({
    'P-1': { projectId: 'P-1', key: 'P-1', sha: 's1', hash: 'a'.repeat(64), name: 'N' },
  }));
  storage.failKeys.add('pixeltool:sync:v2:state');
  const state = loadState(storage);
  assert.equal(state.activeBackendId, 'gitee:owner/repo');
  assert.ok(storage.getItem('pixeltool:sync:cred'));
  assert.ok(storage.getItem('pixeltool:sync:state'));
});

test('backend identity includes non-default base and remoteDir', () => {
  assert.equal(backendIdFor('gitee', { repo: 'owner/repo' }), 'gitee:owner/repo');
  assert.equal(backendIdFor('gitee', { repo: 'Owner/Repo', remoteDir: 'projects' }), 'gitee:owner/repo');
  assert.equal(backendIdFor('gitee', { repo: 'owner/repo', remoteDir: 'archive' }), 'gitee:owner/repo#archive');
  assert.equal(
    backendIdFor('gitee', { repo: 'owner/repo', base: 'https://example.test/api/v5' }),
    'gitee:owner/repo@https://example.test/api/v5'
  );
});

test('malformed legacy credentials do not throw on read and can be cleared', () => {
  const storage = memStorage();
  storage.setItem('pixeltool:sync:cred', JSON.stringify({ repo: 'bad-repo', token: 't' }));
  storage.setItem('pixeltool:sync:state', JSON.stringify({ 'P-1': { sha: 's', hash: 'a'.repeat(64) } }));
  assert.doesNotThrow(() => loadState(storage));
  assert.equal(configStatus(storage).configured, false);
  assert.equal(loadCredentials(storage), null);
  assert.doesNotThrow(() => clearCredentials(storage));
  assert.equal(storage.getItem('pixeltool:sync:cred'), null);
  assert.equal(storage.getItem('pixeltool:sync:state'), null);
});

test('legacy migration does not write v2 state when secrets persistence fails', () => {
  const storage = memStorage();
  storage.setItem('pixeltool:sync:cred', JSON.stringify({ repo: 'owner/repo', token: 't' }));
  storage.setItem('pixeltool:sync:state', JSON.stringify({
    'P-1': { projectId: 'P-1', key: 'P-1', sha: 's1', hash: 'a'.repeat(64), name: 'N' },
  }));
  storage.failKeys.add('pixeltool:sync:v2:secrets');
  const state = loadState(storage);
  assert.equal(state.activeBackendId, 'gitee:owner/repo');
  assert.ok(storage.getItem('pixeltool:sync:cred'));
  assert.equal(storage.getItem('pixeltool:sync:v2:state'), null);
});

test('migrateLegacyState is pure and maps the old flat entries', () => {
  const out = migrateLegacyState(
    { repo: 'owner/repo', token: 't' },
    { 'P-1': { projectId: 'P-1', key: 'legacy-key', sha: 's', hash: 'c'.repeat(64), name: 'N' } }
  );
  assert.equal(out.state.activeBackendId, 'gitee:owner/repo');
  assert.equal(out.state.backends['gitee:owner/repo'].baselines['P-1'].remoteKey, 'legacy-key');
  assert.equal(out.secrets.backends['gitee:owner/repo'].token, 't');
});

test('switching backend keeps old baselines; changing token keeps the same backend', () => {
  const storage = memStorage();
  saveCredentials({ repo: 'owner/a', token: 't1' }, storage);
  const backendA = activeBackend(loadState(storage)).id;
  assert.equal(backendA, 'gitee:owner/a');
  const state = loadState(storage);
  saveV2State(setBaseline(state, backendA, 'P-1', {
    projectId: 'P-1',
    remoteKey: 'P-1',
    remoteSha: 'sha-a',
    contentHash: 'a'.repeat(64),
    name: 'A',
  }), storage);

  saveCredentials({ repo: 'Owner/A', token: 't2' }, storage);
  assert.equal(loadCredentials(storage).token, 't2');
  assert.equal(activeBackend(loadState(storage)).baselines['P-1'].remoteSha, 'sha-a');

  saveCredentials({ repo: 'owner/b', token: 't3' }, storage);
  const afterSwitch = loadState(storage);
  assert.equal(afterSwitch.activeBackendId, 'gitee:owner/b');
  assert.equal(afterSwitch.backends['gitee:owner/a'].baselines['P-1'].remoteSha, 'sha-a');
  assert.equal(listBackends(storage).length, 2);

  assert.equal(activateBackend('gitee:owner/a', storage), true);
  assert.equal(loadCredentials(storage).token, 't2');
  assert.equal(configStatus(storage).activeBackendId, 'gitee:owner/a');

  clearCredentials(storage);
  assert.equal(listBackends(storage).length, 1);
  assert.equal(loadCredentials(storage).token, 't3', 'clearing active backend falls back to the remaining one');
  clearCredentials(storage);
  assert.equal(loadCredentials(storage), null);
  assert.equal(listBackends(storage).length, 0);
});

// ---- controller flows ---------------------------------------------------

test('switching to a new backend adopts identical remote content without uploading', async () => {
  const remote = fakeGitee();
  const storage = memStorage();
  const bytes = enc('same-project');
  const hash = await hashBytes(bytes);
  remote.putFile('owner/b', 'P-1', bytes, 'sha-b');

  await withFetch(remote.fetchImpl, async () => {
    saveCredentials({ repo: 'owner/a', token: 't' }, storage);
    saveCredentials({ repo: 'owner/b', token: 't' }, storage);
    const out = await syncNow({ projectId: 'P-1', name: 'P', bytes }, { storage });
    assert.equal(out.action, 'adopted');
    assert.equal(out.key, 'P-1');
    assert.equal(remote.calls.filter((call) => call.method !== 'GET').length, 0);
    const state = loadState(storage);
    assert.equal(state.backends['gitee:owner/b'].baselines['P-1'].contentHash, hash);
    assert.equal(state.backends['gitee:owner/b'].baselines['P-1'].remoteSha, 'sha-b');
    assert.equal(state.backends['gitee:owner/a'].baselines['P-1'], undefined);
  });
});

test('conflict uploads a deterministic hash-named copy and never claims it', async () => {
  const remote = fakeGitee();
  const storage = memStorage();
  const baseBytes = enc('base');
  const localBytes = enc('local-edit');
  const remoteBytes = enc('remote-edit');
  const baseHash = await hashBytes(baseBytes);
  const localHash = await hashBytes(localBytes);
  const remoteHash = await hashBytes(remoteBytes);
  const remoteSha = remote.putFile('owner/repo', 'P-1', remoteBytes, 'sha-remote');
  assert.notEqual(baseHash, localHash);
  assert.notEqual(baseHash, remoteHash);

  await withFetch(remote.fetchImpl, async () => {
    saveCredentials({ repo: 'owner/repo', token: 't' }, storage);
    const state = loadState(storage);
    saveV2State(setBaseline(state, 'gitee:owner/repo', 'P-1', {
      projectId: 'P-1',
      remoteKey: 'P-1',
      remoteSha: 'sha-base',
      contentHash: baseHash,
      name: 'P',
    }), storage);
    const out = await syncNow({ projectId: 'P-1', name: 'P', bytes: localBytes }, { storage });
    assert.equal(out.action, 'pull');
    assert.equal(out.conflict, true);
    assert.equal(out.conflictKey, `P-1-conflict-${localHash.slice(0, 8)}`);
    const conflictFile = remote.files.get(`owner/repo:${out.conflictKey}`);
    assert.ok(conflictFile, 'conflict copy was not uploaded');
    assert.deepEqual([...conflictFile.bytes], [...localBytes]);
    assert.equal(out.remote.sha, remoteSha);
    assert.equal(remote.files.get('owner/repo:P-1').sha, remoteSha, 'original remote file was overwritten');

    const saved = markPulled('P-1', 'P', out.key, out.remote.sha, out.remote.hash, storage);
    assert.equal(saved, true);
    const baseline = loadState(storage).backends['gitee:owner/repo'].baselines['P-1'];
    assert.equal(baseline.remoteSha, remoteSha);
    assert.equal(baseline.contentHash, remoteHash);
  });
});

test('remote-missing with a baseline is guarded instead of re-created', async () => {
  const remote = fakeGitee();
  const storage = memStorage();
  const bytes = enc('local');
  const hash = await hashBytes(bytes);
  await withFetch(remote.fetchImpl, async () => {
    saveCredentials({ repo: 'owner/repo', token: 't' }, storage);
    const state = loadState(storage);
    saveV2State(setBaseline(state, 'gitee:owner/repo', 'P-1', {
      projectId: 'P-1',
      remoteKey: 'P-1',
      remoteSha: 'sha-gone',
      contentHash: hash,
      name: 'P',
    }), storage);
    const out = await syncNow({ projectId: 'P-1', name: 'P', bytes }, { storage });
    assert.equal(out.action, 'stale');
    assert.match(out.reason, /^remote-missing/);
    assert.equal(remote.calls.filter((call) => call.method !== 'GET').length, 0);
    const push = await pushOnly({ projectId: 'P-1', name: 'P', bytes }, { storage });
    assert.equal(push.action, 'stale');
    assert.equal(remote.calls.filter((call) => call.method !== 'GET').length, 0);
  });
});

test('conditional update conflict from provider returns stale rather than overwriting', async () => {
  const remote = fakeGitee();
  const storage = memStorage();
  const baseBytes = enc('base');
  const localBytes = enc('local-v2');
  const baseHash = await hashBytes(baseBytes);
  const localHash = await hashBytes(localBytes);
  remote.putFile('owner/repo', 'P-1', baseBytes, 'sha-base');

  await withFetch(remote.fetchImpl, async () => {
    saveCredentials({ repo: 'owner/repo', token: 't' }, storage);
    const state = loadState(storage);
    saveV2State(setBaseline(state, 'gitee:owner/repo', 'P-1', {
      projectId: 'P-1',
      remoteKey: 'P-1',
      remoteSha: 'sha-base',
      contentHash: baseHash,
      name: 'P',
    }), storage);
    const original = remote.fetchImpl;
    globalThis.fetch = async (url, init = {}) => {
      if ((init.method || 'GET') === 'PUT') {
        // Another device won between our GET and conditional PUT.
        remote.putFile('owner/repo', 'P-1', enc('other-device'), 'sha-other');
        return json(400, { message: 'stale sha' });
      }
      return original(url, init);
    };
    try {
      const out = await pushOnly({ projectId: 'P-1', name: 'P', bytes: localBytes }, { storage });
      assert.equal(out.action, 'stale');
      assert.equal(out.reason, 'conditional-conflict');
      assert.equal(remote.files.get('owner/repo:P-1').sha, 'sha-other');
      const baseline = loadState(storage).backends['gitee:owner/repo'].baselines['P-1'];
      assert.equal(baseline.remoteSha, 'sha-base', 'failed conditional write must not advance baseline');
    } finally {
      globalThis.fetch = original;
    }
    assert.notEqual(baseHash, localHash);
  });
});

test('conditional conflict success advances the baseline after re-reading equal local bytes', async () => {
  const remote = fakeGitee();
  const storage = memStorage();
  const baseBytes = enc('base');
  const localBytes = enc('local-same');
  const baseHash = await hashBytes(baseBytes);
  const localHash = await hashBytes(localBytes);
  remote.putFile('owner/repo', 'P-1', baseBytes, 'sha-base');

  await withFetch(remote.fetchImpl, async () => {
    saveCredentials({ repo: 'owner/repo', token: 't' }, storage);
    const state = loadState(storage);
    saveV2State(setBaseline(state, 'gitee:owner/repo', 'P-1', {
      projectId: 'P-1',
      remoteKey: 'P-1',
      remoteSha: 'sha-base',
      contentHash: baseHash,
      name: 'P',
    }), storage);
    const original = remote.fetchImpl;
    globalThis.fetch = async (url, init = {}) => {
      if ((init.method || 'GET') === 'PUT') {
        // Another device wrote the same bytes and won the conditional write.
        remote.putFile('owner/repo', 'P-1', localBytes, 'sha-fresh');
        return json(400, { message: 'stale sha' });
      }
      return original(url, init);
    };
    try {
      const out = await pushOnly({ projectId: 'P-1', name: 'P', bytes: localBytes }, { storage });
      assert.equal(out.action, 'none');
      assert.equal(out.key, 'P-1');
      const baseline = loadState(storage).backends['gitee:owner/repo'].baselines['P-1'];
      assert.equal(baseline.remoteSha, 'sha-fresh');
      assert.equal(baseline.contentHash, localHash);
    } finally {
      globalThis.fetch = original;
    }
  });
});

test('backend switch during an in-flight sync keeps the baseline on the originating backend', async () => {
  const remote = fakeGitee();
  const storage = memStorage();
  const bytes = enc('project');
  const original = remote.fetchImpl;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let reached = false;

  await withFetch(async (url, init = {}) => {
    if ((init.method || 'GET') === 'GET' && url.includes('/repos/owner/a/')) {
      reached = true;
      await gate;
    }
    return original(url, init);
  }, async () => {
    saveCredentials({ repo: 'owner/a', token: 't' }, storage);
    const pending = syncNow({ projectId: 'P-1', name: 'P', bytes }, { storage });
    while (!reached) await new Promise((resolve) => setTimeout(resolve, 1));
    saveCredentials({ repo: 'owner/b', token: 't' }, storage);
    release();
    const out = await pending;
    assert.equal(out.action, 'created');
    const state = loadState(storage);
    assert.equal(state.activeBackendId, 'gitee:owner/b');
    assert.equal(state.backends['gitee:owner/a'].baselines['P-1'].contentHash, await hashBytes(bytes));
    assert.equal(state.backends['gitee:owner/b'].baselines['P-1'], undefined);
  });
});

test('dirty manual sync defers before writing remote', async () => {
  const remote = fakeGitee();
  const storage = memStorage();
  const bytes = enc('dirty');
  await withFetch(remote.fetchImpl, async () => {
    saveCredentials({ repo: 'owner/repo', token: 't' }, storage);
    const out = await syncNow({ projectId: 'P-1', name: 'P', bytes, dirty: true }, { storage });
    assert.equal(out.action, 'deferred');
    assert.equal(remote.calls.filter((call) => call.method !== 'GET').length, 0);
  });
});

test('fetchRemote returns its originating backendId and adoption writes there after a switch', async () => {
  const remote = fakeGitee();
  const storage = memStorage();
  const bytes = enc('cloud-project');
  const hash = await hashBytes(bytes);
  const sha = remote.putFile('owner/a', 'P-1', bytes, 'sha-a');
  await withFetch(remote.fetchImpl, async () => {
    saveCredentials({ repo: 'owner/a', token: 't' }, storage);
    const pulled = await fetchRemote('P-1', { storage });
    assert.equal(pulled.ok, true);
    assert.equal(pulled.backendId, 'gitee:owner/a');
    // Switch to another backend before the import finishes.
    saveCredentials({ repo: 'owner/b', token: 't' }, storage);
    const saved = markRemoteAdopted('P-1', 'P', 'P-1', sha, hash, storage, pulled.backendId);
    assert.equal(saved, true);
    const state = loadState(storage);
    assert.equal(state.activeBackendId, 'gitee:owner/b');
    assert.equal(state.backends['gitee:owner/a'].baselines['P-1'].remoteSha, 'sha-a');
    assert.equal(state.backends['gitee:owner/b'].baselines['P-1'], undefined);
  });
});

test('pull and conflict results carry the originating backendId', async () => {
  const remote = fakeGitee();
  const storage = memStorage();
  const baseBytes = enc('base');
  const localBytes = enc('local');
  const remoteBytes = enc('remote');
  const baseHash = await hashBytes(baseBytes);
  const remoteHash = await hashBytes(remoteBytes);
  remote.putFile('owner/repo', 'P-1', remoteBytes, 'sha-remote');
  await withFetch(remote.fetchImpl, async () => {
    saveCredentials({ repo: 'owner/repo', token: 't' }, storage);
    const state = loadState(storage);
    saveV2State(setBaseline(state, 'gitee:owner/repo', 'P-1', {
      projectId: 'P-1', remoteKey: 'P-1', remoteSha: 'sha-base', contentHash: baseHash, name: 'P',
    }), storage);
    const out = await syncNow({ projectId: 'P-1', name: 'P', bytes: localBytes }, { storage });
    assert.equal(out.action, 'pull');
    assert.equal(out.conflict, true);
    assert.equal(out.backendId, 'gitee:owner/repo');
    assert.equal(out.remote.hash, remoteHash);
    saveCredentials({ repo: 'owner/other', token: 't' }, storage);
    const saved = markPulled('P-1', 'P', out.key, out.remote.sha, out.remote.hash, storage, 'conflict', out.backendId);
    assert.equal(saved, true);
    const after = loadState(storage);
    assert.equal(after.activeBackendId, 'gitee:owner/other');
    assert.equal(after.backends['gitee:owner/repo'].baselines['P-1'].remoteSha, 'sha-remote');
    assert.equal(after.backends['gitee:owner/other'].baselines['P-1'], undefined);
  });
});
