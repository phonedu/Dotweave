import test from 'node:test';
import assert from 'node:assert/strict';

import { planBackendSync } from '../src/web/sync/core.js';
import { SYNC_ERROR, isSyncError } from '../src/web/sync/provider.js';
import { loadState } from '../src/web/sync/state.js';
import {
  getStatus,
  hashBytes,
  markPulled,
  pullIfRemoteNewer,
  pushNotice,
  pushOnly,
  saveCredentials,
  schedulePush,
  syncNow,
} from '../src/web/sync/index.js';
import {
  createFakeGiteeServer,
  createFakeWebDavServer,
  createMemoryProvider,
  createMemoryStorage,
  jsonResponse,
  withFetch,
} from './sync-test-support.mjs';

const enc = (text) => new TextEncoder().encode(text);
const dec = (bytes) => new TextDecoder().decode(bytes);
const projectId = 'P-1';
const repo = 'owner/repo';

function device(server) {
  const storage = createMemoryStorage();
  saveCredentials({ repo, token: 'secret-token' }, storage);
  return storage;
}

function applyPull(storage, out, name = 'P') {
  return markPulled(
    projectId,
    name,
    out.key,
    out.remote.sha,
    out.remote.hash,
    storage,
    out.conflict ? 'conflict' : 'synced',
    out.backendId
  );
}

function remoteFilesFrom(server, repoName = repo) {
  return server.keys(repoName).map((key) => {
    const file = server.getFile(repoName, key);
    return { key, sha: file.sha, bytes: file.bytes };
  });
}

async function withRemoteFiles(server, repoName = repo) {
  const files = remoteFilesFrom(server, repoName);
  return Promise.all(files.map(async (file) => ({
    ...file,
    hash: await hashBytes(file.bytes),
  })));
}

// ---- provider contract / fake transports --------------------------------

test('memory provider satisfies the provider contract and conditional writes', async () => {
  const provider = createMemoryProvider({ maxBytes: 8 });
  assert.deepEqual(await provider.probe(), { ok: true });
  assert.equal(provider.capabilities.conditionalWrite, true);
  assert.equal(provider.capabilities.maxBytes, 8);
  assert.deepEqual(await provider.list(), []);
  await assert.rejects(() => provider.get('missing'), (e) => isSyncError(e) && e.code === SYNC_ERROR.NOT_FOUND);

  const first = await provider.put('P-1', enc('abc'), null);
  assert.ok(first.sha);
  await assert.rejects(() => provider.put('P-1', enc('abc'), null), (e) => isSyncError(e) && e.code === SYNC_ERROR.CONFLICT);
  const fetched = await provider.get('P-1');
  assert.equal(dec(fetched.bytes), 'abc');
  assert.equal(fetched.sha, first.sha);
  fetched.bytes[0] = 0;
  assert.equal(dec((await provider.get('P-1')).bytes), 'abc', 'returned bytes must be copies');

  await assert.rejects(() => provider.put('P-1', enc('xyz'), 'wrong-sha'), (e) => isSyncError(e) && e.code === SYNC_ERROR.CONFLICT);
  const updated = await provider.put('P-1', enc('xyz'), first.sha);
  assert.notEqual(updated.sha, first.sha);
  const listed = await provider.list();
  assert.deepEqual(listed.map((entry) => entry.key), ['P-1']);
  assert.equal(listed[0].sha, updated.sha);
  assert.equal(listed[0].size, 3);

  await assert.rejects(() => provider.put('big', enc('123456789'), null), (e) => isSyncError(e) && e.code === SYNC_ERROR.TOO_LARGE);
  await assert.rejects(() => provider.remove('P-1', 'stale'), (e) => isSyncError(e) && e.code === SYNC_ERROR.CONFLICT);
  await provider.remove('P-1', updated.sha);
  await provider.remove('P-1', updated.sha);
  await assert.rejects(() => provider.get('P-1'), (e) => isSyncError(e) && e.code === SYNC_ERROR.NOT_FOUND);

  provider.setOffline(true);
  await assert.rejects(() => provider.get('P-1'), (e) => isSyncError(e) && e.code === SYNC_ERROR.NETWORK);
  await assert.rejects(() => provider.put('P-2', enc('a'), null), (e) => isSyncError(e) && e.code === SYNC_ERROR.NETWORK);
  provider.setOffline(false);
  assert.deepEqual((await provider.list()).map((entry) => entry.key), []);
});

test('fake WebDAV server supports conditional create/update, MKCOL and PROPFIND', async () => {
  const server = createFakeWebDavServer();
  await withFetch(server.fetchImpl, async () => {
    const path = '/dav/projects/P-1.pxproj';
    assert.equal((await fetch(path)).status, 404);
    assert.equal((await fetch(path, { method: 'PUT', body: enc('a') })).status, 409, 'missing parent directory');
    assert.equal((await fetch('/dav/projects', { method: 'MKCOL' })).status, 201);
    assert.equal((await fetch('/dav/projects', { method: 'MKCOL' })).status, 405);

    const created = await fetch(path, { method: 'PUT', headers: { 'If-None-Match': '*' }, body: enc('v1') });
    assert.equal(created.status, 201);
    const etag1 = created.headers.get('etag');
    assert.ok(etag1);
    assert.equal((await fetch(path, { method: 'PUT', headers: { 'If-None-Match': '*' }, body: enc('dup') })).status, 412);
    assert.equal((await fetch(path, { method: 'PUT', headers: { 'If-Match': '"wrong"' }, body: enc('bad') })).status, 412);
    const updated = await fetch(path, { method: 'PUT', headers: { 'If-Match': etag1 }, body: enc('v2') });
    assert.equal(updated.status, 204);
    const etag2 = updated.headers.get('etag');
    assert.notEqual(etag2, etag1);

    const head = await fetch(path, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('etag'), etag2);
    const got = await fetch(path);
    assert.equal(await got.text(), 'v2');
    const listed = await fetch('/dav/projects', { method: 'PROPFIND', headers: { Depth: '1' } });
    assert.equal(listed.status, 207);
    assert.match(await listed.text(), /P-1\.pxproj/);

    assert.equal((await fetch(path, { method: 'DELETE', headers: { 'If-Match': etag1 } })).status, 412);
    assert.equal((await fetch(path, { method: 'DELETE', headers: { 'If-Match': etag2 } })).status, 204);
    assert.equal((await fetch(path)).status, 404);
    assert.equal((await fetch('/dav/projects', { method: 'OPTIONS' })).status, 200);
    server.setOffline(true);
    await assert.rejects(() => fetch(path), TypeError);
  });
});

// ---- first sync and preview ---------------------------------------------

test('first sync creates once, adopts equal content and plans previews for conflicts', async () => {
  const server = createFakeGiteeServer();
  const storage = device(server);
  const v1 = enc('first-sync-v1');
  const v2 = enc('first-sync-v2');
  const hashV1 = await hashBytes(v1);
  const hashV2 = await hashBytes(v2);

  await withFetch(server.fetchImpl, async () => {
    const created = await syncNow({ projectId, name: 'P', bytes: v1 }, { storage });
    assert.equal(created.action, 'created');
    assert.deepEqual(server.keys(repo), ['P-1']);
    assert.equal(dec(server.getFile(repo, 'P-1').bytes), 'first-sync-v1');
    assert.equal(loadState(storage).backends['gitee:owner/repo'].baselines['P-1'].remoteSha, created.sha);

    const writesBefore = server.calls.filter((call) => call.method !== 'GET').length;
    const again = await syncNow({ projectId, name: 'P', bytes: v1 }, { storage });
    assert.equal(again.action, 'none');
    assert.equal(server.calls.filter((call) => call.method !== 'GET').length, writesBefore);

    const freshDevice = createMemoryStorage();
    saveCredentials({ repo, token: 't' }, freshDevice);
    const adopted = await syncNow({ projectId, name: 'P', bytes: v1 }, { storage: freshDevice });
    assert.equal(adopted.action, 'adopted');
    assert.equal(server.calls.filter((call) => call.method !== 'GET').length, writesBefore);

    const remoteFiles = await withRemoteFiles(server);
    const preview = planBackendSync({
      localProjects: [],
      remoteFiles,
      baselines: {},
    });
    assert.equal(preview.plans[0].action, 'download');
    assert.equal(preview.plans[0].needsConfirmation, true);

    const conflictPreview = planBackendSync({
      localProjects: [{ projectId, name: 'P', hash: hashV2 }],
      remoteFiles: [{ key: 'P-1', sha: 's1', hash: hashV1 }],
      baselines: {},
    });
    assert.equal(conflictPreview.plans[0].action, 'conflict');
    assert.equal(conflictPreview.plans[0].reason, 'first-contact-different');
    assert.equal(conflictPreview.plans[0].needsConfirmation, true);
  });
});

// ---- two-device convergence and conflict ---------------------------------

test('two devices pull before editing and converge without duplicate remote files', async () => {
  const server = createFakeGiteeServer();
  const a = device(server);
  const b = device(server);
  const v1 = enc('project-v1');
  const v2 = enc('project-v2');
  const v3 = enc('project-v3');

  await withFetch(server.fetchImpl, async () => {
    await syncNow({ projectId, name: 'P', bytes: v1 }, { storage: a });
    const bAdopt = await syncNow({ projectId, name: 'P', bytes: v1 }, { storage: b });
    assert.equal(bAdopt.action, 'adopted');

    const aPush = await syncNow({ projectId, name: 'P', bytes: v2 }, { storage: a });
    assert.equal(aPush.action, 'pushed');

    const bPull = await syncNow({ projectId, name: 'P', bytes: v1 }, { storage: b });
    assert.equal(bPull.action, 'pull');
    assert.equal(bPull.conflict, false);
    assert.equal(dec(bPull.remote.bytes), 'project-v2');
    assert.equal(applyPull(b, bPull), true);
    assert.equal(loadState(b).backends['gitee:owner/repo'].baselines['P-1'].remoteSha, aPush.sha);

    const bPush = await syncNow({ projectId, name: 'P', bytes: v3 }, { storage: b });
    assert.equal(bPush.action, 'pushed');
    const aPull = await syncNow({ projectId, name: 'P', bytes: v2 }, { storage: a });
    assert.equal(aPull.action, 'pull');
    assert.equal(aPull.conflict, false);
    assert.equal(dec(aPull.remote.bytes), 'project-v3');
    assert.equal(applyPull(a, aPull), true);

    const aNone = await syncNow({ projectId, name: 'P', bytes: v3 }, { storage: a });
    const bNone = await syncNow({ projectId, name: 'P', bytes: v3 }, { storage: b });
    assert.equal(aNone.action, 'none');
    assert.equal(bNone.action, 'none');
    assert.deepEqual(server.keys(repo), ['P-1'], 'convergence must not create duplicate files');
    const remote = server.getFile(repo, 'P-1');
    assert.equal(dec(remote.bytes), 'project-v3');
    assert.equal(loadState(a).backends['gitee:owner/repo'].baselines['P-1'].remoteSha, remote.sha);
    assert.equal(loadState(b).backends['gitee:owner/repo'].baselines['P-1'].remoteSha, remote.sha);
  });
});

test('two-device conflict keeps both versions under deterministic keys', async () => {
  const server = createFakeGiteeServer();
  const a = device(server);
  const b = device(server);
  const base = enc('base');
  const aEdit = enc('device-a-edit');
  const bEdit = enc('device-b-edit');
  const bHash = await hashBytes(bEdit);

  await withFetch(server.fetchImpl, async () => {
    const created = await syncNow({ projectId, name: 'P', bytes: base }, { storage: a });
    assert.equal(created.action, 'created');
    const adopted = await syncNow({ projectId, name: 'P', bytes: base }, { storage: b });
    assert.equal(adopted.action, 'adopted');

    const aPush = await syncNow({ projectId, name: 'P', bytes: aEdit }, { storage: a });
    assert.equal(aPush.action, 'pushed');
    const conflict = await syncNow({ projectId, name: 'P', bytes: bEdit }, { storage: b });
    assert.equal(conflict.action, 'pull');
    assert.equal(conflict.conflict, true);
    const expectedKey = `P-1-conflict-${bHash.slice(0, 8)}`;
    assert.equal(conflict.conflictKey, expectedKey);
    assert.equal(dec(server.getFile(repo, 'P-1').bytes), 'device-a-edit');
    assert.equal(dec(server.getFile(repo, expectedKey).bytes), 'device-b-edit');
    assert.equal(conflict.remote.sha, aPush.sha);

    const files = await withRemoteFiles(server);
    const preview = planBackendSync({
      localProjects: [{ projectId, name: 'P', hash: await hashBytes(aEdit) }],
      remoteFiles: files,
      baselines: { 'P-1': { projectId, remoteKey: 'P-1', remoteSha: aPush.sha, contentHash: await hashBytes(aEdit) } },
    });
    assert.equal(preview.conflictFiles.length, 1);
    assert.equal(preview.conflictFiles[0].key, expectedKey);
    assert.equal(preview.plans.find((plan) => plan.projectId === 'P-1').action, 'equal');
    assert.equal(preview.plans.some((plan) => plan.projectId === expectedKey), false, 'conflict copy must not be claimed as a project');

    assert.equal(applyPull(b, conflict, 'P'), true);
    assert.equal(dec(conflict.remote.bytes), 'device-a-edit');
    const bAfter = loadState(b).backends['gitee:owner/repo'].baselines['P-1'];
    assert.equal(bAfter.remoteSha, aPush.sha);
    assert.equal(bAfter.contentHash, await hashBytes(aEdit));

    assert.equal((await syncNow({ projectId, name: 'P', bytes: aEdit }, { storage: a })).action, 'none');
    assert.equal((await syncNow({ projectId, name: 'P', bytes: aEdit }, { storage: b })).action, 'none');
    assert.deepEqual(server.keys(repo).sort(), [expectedKey, 'P-1'].sort());
  });
});

test('stale conditional write yields stale without baseline advance, then conflict preserves both', async () => {
  const server = createFakeGiteeServer();
  const storage = device(server);
  const base = enc('race-base');
  const otherDevice = enc('race-other-device');
  const local = enc('race-local-edit');
  const localHash = await hashBytes(local);

  await withFetch(server.fetchImpl, async () => {
    const created = await syncNow({ projectId, name: 'P', bytes: base }, { storage });
    assert.equal(created.action, 'created');
    const before = loadState(storage).backends['gitee:owner/repo'].baselines['P-1'];
    assert.equal(before.remoteSha, created.sha);

    let raced = false;
    const racingFetch = async (url, init = {}) => {
      if ((init.method || 'GET') === 'PUT' && !raced) {
        raced = true;
        server.putFile(repo, 'P-1', otherDevice, 'race-sha');
        return jsonResponse(400, { message: 'stale sha' });
      }
      return server.fetchImpl(url, init);
    };
    const stale = await withFetch(racingFetch, () => syncNow({ projectId, name: 'P', bytes: local }, { storage }));
    assert.equal(stale.action, 'stale');
    assert.equal(stale.reason, 'conditional-conflict');
    const afterStale = loadState(storage).backends['gitee:owner/repo'].baselines['P-1'];
    assert.equal(afterStale.remoteSha, before.remoteSha, 'stale write must not advance baseline');
    assert.equal(afterStale.contentHash, before.contentHash);
    assert.equal(dec(server.getFile(repo, 'P-1').bytes), 'race-other-device');

    const conflict = await syncNow({ projectId, name: 'P', bytes: local }, { storage });
    assert.equal(conflict.action, 'pull');
    assert.equal(conflict.conflict, true);
    assert.equal(conflict.conflictKey, `P-1-conflict-${localHash.slice(0, 8)}`);
    assert.equal(dec(server.getFile(repo, conflict.conflictKey).bytes), 'race-local-edit');
    assert.equal(dec(server.getFile(repo, 'P-1').bytes), 'race-other-device');
  });
});

// ---- deletion/guards, offline, switch-backend dedup ----------------------

test('deletion guards never delete remote and plan local-deleted/remote-missing', async () => {
  const server = createFakeGiteeServer();
  const storage = device(server);
  const bytes = enc('keep-remote');

  await withFetch(server.fetchImpl, async () => {
    const created = await syncNow({ projectId, name: 'P', bytes }, { storage });
    assert.equal(created.action, 'created');
    const files = await withRemoteFiles(server);
    const hash = await hashBytes(bytes);

    const localGone = planBackendSync({
      localProjects: [],
      remoteFiles: files,
      baselines: {
        'P-1': { projectId, remoteKey: 'P-1', remoteSha: created.sha, contentHash: hash },
      },
    });
    assert.equal(localGone.plans[0].action, 'local-deleted');
    assert.equal(localGone.plans[0].needsConfirmation, undefined);

    server.files.delete(`owner/repo:P-1`);
    const callsBefore = server.calls.length;
    const missing = await syncNow({ projectId, name: 'P', bytes }, { storage });
    assert.equal(missing.action, 'stale');
    assert.match(missing.reason, /^remote-missing/);
    const push = await pushOnly({ projectId, name: 'P', bytes }, { storage });
    assert.equal(push.action, 'stale');
    assert.equal(server.calls.slice(callsBefore).filter((call) => call.method === 'DELETE' || call.method === 'POST' || call.method === 'PUT').length, 0);
  });
});

test('network failure leaves baseline untouched and retry converges', async () => {
  const server = createFakeGiteeServer();
  const storage = device(server);
  const v1 = enc('offline-v1');
  const v2 = enc('offline-v2');

  await withFetch(server.fetchImpl, async () => {
    const created = await syncNow({ projectId, name: 'P', bytes: v1 }, { storage });
    assert.equal(created.action, 'created');
    const baseline = loadState(storage).backends['gitee:owner/repo'].baselines['P-1'];
    const remoteBefore = server.getFile(repo, 'P-1');

    server.setOffline(true);
    await assert.rejects(
      () => syncNow({ projectId, name: 'P', bytes: v2 }, { storage }),
      (error) => isSyncError(error) && error.code === SYNC_ERROR.NETWORK
    );
    assert.equal(getStatus().phase, 'error');
    const stalePull = await pullIfRemoteNewer(
      { projectId, name: 'P', hash: await hashBytes(v1) },
      { storage }
    );
    assert.equal(stalePull.action, 'error');
    const afterFailure = loadState(storage).backends['gitee:owner/repo'].baselines['P-1'];
    assert.equal(afterFailure.remoteSha, baseline.remoteSha);
    assert.equal(server.getFile(repo, 'P-1').sha, remoteBefore.sha);
    assert.equal(dec(server.getFile(repo, 'P-1').bytes), 'offline-v1');

    server.setOffline(false);
    const retried = await syncNow({ projectId, name: 'P', bytes: v2 }, { storage });
    assert.equal(retried.action, 'pushed');
    assert.equal(dec(server.getFile(repo, 'P-1').bytes), 'offline-v2');
  });
});

test('switching to another backend adopts identical content without upload and keeps both baselines', async () => {
  const server = createFakeGiteeServer();
  const storage = createMemoryStorage();
  const bytes = enc('switch-project');
  const hash = await hashBytes(bytes);
  server.putFile('owner/b', 'P-1', bytes, 'sha-b-seed');

  await withFetch(server.fetchImpl, async () => {
    saveCredentials({ repo: 'owner/a', token: 't' }, storage);
    const created = await syncNow({ projectId, name: 'P', bytes }, { storage });
    assert.equal(created.action, 'created');
    assert.equal(dec(server.getFile('owner/a', 'P-1').bytes), 'switch-project');

    saveCredentials({ repo: 'owner/b', token: 't' }, storage);
    const writesBefore = server.calls.length;
    const adopted = await syncNow({ projectId, name: 'P', bytes }, { storage });
    assert.equal(adopted.action, 'adopted');
    const bWrites = server.calls.slice(writesBefore).filter((call) => call.method !== 'GET');
    assert.equal(bWrites.length, 0, 'same content on the new backend must not be uploaded');
    const state = loadState(storage);
    assert.equal(state.activeBackendId, 'gitee:owner/b');
    assert.equal(state.backends['gitee:owner/a'].baselines['P-1'].contentHash, hash);
    assert.equal(state.backends['gitee:owner/b'].baselines['P-1'].contentHash, hash);
    assert.equal(state.backends['gitee:owner/b'].baselines['P-1'].remoteSha, 'sha-b-seed');
    assert.deepEqual(server.keys('owner/a'), ['P-1']);
    assert.deepEqual(server.keys('owner/b'), ['P-1']);

    saveCredentials({ repo: 'owner/a', token: 't' }, storage);
    const back = await syncNow({ projectId, name: 'P', bytes }, { storage });
    assert.equal(back.action, 'none');
    assert.equal(server.calls.filter((call) => call.method !== 'GET' && call.url.includes('/owner/a/')).length, 1);
  });
});


// ---- push notices ---------------------------------------------------------

test('pushNotice only speaks up for a push that did not land', () => {
  assert.equal(
    pushNotice({ action: 'stale', reason: 'conditional-conflict' }),
    '云端已更新，本次改动未上云；到设置「同步全部工程」可另存冲突副本'
  );
  assert.equal(
    pushNotice({ action: 'stale', reason: 'legacy-name-conflict' }),
    '云端已有同名旧工程，本次改动未上云；到设置「同步全部工程」可手动导入或另存'
  );
  assert.equal(
    pushNotice({ action: 'stale', reason: 'remote-missing' }),
    '云端工程已不在，本次改动未上云；到设置「同步全部工程」可手动处理'
  );
  assert.equal(pushNotice({ action: 'stale' }), '本次改动未上云，只保存在本机');
  assert.equal(pushNotice({ action: 'error', reason: 'conflict' }), '云端已更新，本次改动未上云；到设置「同步全部工程」可另存冲突副本');
  assert.equal(pushNotice({ action: 'error' }), '同步失败，本次改动未上云，只保存在本机');
  assert.equal(pushNotice({ action: 'pushed' }), null);
  assert.equal(pushNotice({ action: 'none' }), null);
  assert.equal(pushNotice(null), null);
});

test('every push notice says the change did not reach the remote', () => {
  const reasons = ['conditional-conflict', 'legacy-name-conflict', 'remote-missing', 'other'];
  for (const reason of reasons) {
    assert.match(pushNotice({ action: 'stale', reason }), /未上云/);
  }
  assert.match(pushNotice({ action: 'error' }), /未上云/);
});

test('the scheduled push reports a lost conditional write to the caller', { timeout: 20000 }, async () => {
  const server = createFakeGiteeServer();
  const storage = device(server);
  const base = enc('notice-base');
  const local = enc('notice-local-edit');

  await withFetch(server.fetchImpl, async () => {
    const created = await syncNow({ projectId, name: 'P', bytes: base }, { storage });
    assert.equal(created.action, 'created');
  });

  let raced = false;
  const racingFetch = async (url, init = {}) => {
    if ((init.method || 'GET') === 'PUT' && !raced) {
      raced = true;
      server.putFile(repo, 'P-1', enc('notice-other-device'), 'notice-race-sha');
      return jsonResponse(400, { message: 'stale sha' });
    }
    return server.fetchImpl(url, init);
  };

  await withFetch(racingFetch, async () => {
    let settle;
    const reported = new Promise((resolve) => { settle = resolve; });
    schedulePush({ projectId, name: 'P', bytes: local }, { storage, onResult: (result) => settle(result) });
    const result = await reported;
    assert.equal(result.action, 'stale');
    assert.equal(result.reason, 'conditional-conflict');
    assert.match(pushNotice(result), /未上云/);
  });
});

test('two projects saved one after another are both pushed', { timeout: 30000 }, async () => {
  const server = createFakeGiteeServer();
  const storage = device(server);

  await withFetch(server.fetchImpl, async () => {
    const results = [];
    const reported = new Promise((resolve) => {
      const settle = () => {
        if (results.length === 2) resolve();
      };
      // The second save must not drop the first project's queued push.
      schedulePush({ projectId: 'P-A', name: 'A', bytes: enc('a') }, {
        storage,
        onResult: (result) => { results.push(['P-A', result]); settle(); },
      });
      schedulePush({ projectId: 'P-B', name: 'B', bytes: enc('b') }, {
        storage,
        onResult: (result) => { results.push(['P-B', result]); settle(); },
      });
    });
    await reported;
    assert.deepEqual(server.keys(repo).sort(), ['P-A', 'P-B']);
    assert.deepEqual(results.map(([id]) => id).sort(), ['P-A', 'P-B']);
    for (const [, result] of results) {
      assert.equal(result.action, 'created');
    }
  });
});
