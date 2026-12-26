// WebDAV provider: contract, ETag conditional writes, MKCOL directories and
// credential wiring. Runs only against the local fake WebDAV server.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createWebDavProvider } from '../src/web/sync/webdav.js';
import { createNativeFetch } from '../src/web/sync/transport.js';
import { availableProviders, backendIdFor, isProviderAvailable, normalizeBackendConfig } from '../src/web/sync/backends.js';
import { SYNC_ERROR, isSyncError } from '../src/web/sync/provider.js';
import {
  SYNC_V2_STATE_KEY,
  SYNC_V2_SECRETS_KEY,
} from '../src/web/sync/config.js';
import {
  credentialInfo,
  hashBytes,
  loadCredentials,
  saveCredentials,
  saveSyncState,
  syncLibrary,
} from '../src/web/sync/index.js';
import {
  createFakeWebDavServer,
  createMemoryStorage,
  withFetch,
} from './sync-test-support.mjs';

const enc = (text) => new TextEncoder().encode(text);
const TEST_PASSWORD = ['app', 'password', '123'].join('-');
const baseUrl = 'http://dav.test/dav';

function providerFor(server, options = {}) {
  return createWebDavProvider({
    url: baseUrl,
    username: 'alice',
    password: TEST_PASSWORD,
    remoteDir: 'projects',
    fetchImpl: server.fetchImpl,
    ...options,
  });
}

function webdavDevice() {
  const storage = createMemoryStorage();
  saveCredentials({
    provider: 'webdav',
    repo: baseUrl,
    username: 'alice',
    password: TEST_PASSWORD,
  }, storage);
  return storage;
}

test('WebDAV is offered only in the desktop/Android shell, not Web/PWA', () => {
  assert.deepEqual(availableProviders(false), ['gitee', 'github']);
  assert.deepEqual(availableProviders(true), ['gitee', 'github', 'webdav']);
  assert.equal(isProviderAvailable('webdav', false), false);
  assert.equal(isProviderAvailable('webdav', true), true);
  assert.equal(isProviderAvailable('github', false), true);
  assert.equal(isProviderAvailable('gitee', false), true);
});

test('the backend id and config normalize WebDAV URLs and reject unsafe ones', () => {
  const config = normalizeBackendConfig('webdav', { repo: 'https://dav.example.com/files/alice/' });
  assert.equal(config.repo, 'https://dav.example.com/files/alice');
  assert.equal(config.remoteDir, 'projects');
  assert.equal(
    backendIdFor('webdav', { repo: 'https://dav.example.com/files/alice/' }),
    'webdav:https://dav.example.com/files/alice',
  );
  assert.equal(
    backendIdFor('webdav', { repo: 'https://dav.example.com/files/alice', remoteDir: 'sync' }),
    'webdav:https://dav.example.com/files/alice#sync',
  );
  for (const bad of [
    'ftp://dav.example.com/x',
    'dav.example.com/x',
    'https://alice:pw@dav.example.com/x',
    'https://dav.example.com/x?token=1',
    'https://dav.example.com/x#frag',
  ]) {
    assert.throws(
      () => normalizeBackendConfig('webdav', { repo: bad }),
      (error) => isSyncError(error) && error.code === SYNC_ERROR.INVALID,
      `expected invalid URL: ${bad}`,
    );
  }
  assert.throws(
    () => normalizeBackendConfig('webdav', { repo: 'https://dav.example.com/x', remoteDir: '../up' }),
    (error) => isSyncError(error) && error.code === SYNC_ERROR.INVALID,
  );
});

test('the provider contract matches the other providers and starts empty', async () => {
  const server = createFakeWebDavServer();
  const provider = providerFor(server);
  assert.equal(provider.capabilities.provider, 'webdav');
  assert.equal(provider.capabilities.conditionalWrite, true);
  assert.equal(provider.capabilities.list, true);
  assert.equal(provider.capabilities.remove, true);
  assert.deepEqual(await provider.probe(), { ok: true });
  assert.deepEqual(await provider.list(), []);
  await assert.rejects(
    () => provider.get('missing'),
    (error) => isSyncError(error) && error.code === SYNC_ERROR.NOT_FOUND,
  );
});

test('the first write runs MKCOL and sends If-None-Match with Basic auth only in headers', async () => {
  const server = createFakeWebDavServer();
  const provider = providerFor(server, { remoteDir: 'nested/projects' });
  const created = await provider.put('p-1', enc('hello'), null);
  assert.ok(created.sha);
  assert.match(created.sha, /^"dav-\d+"$/);
  const mkcol = server.calls.filter((call) => call.method === 'MKCOL').map((call) => call.pathname);
  assert.deepEqual(mkcol, ['/dav/nested', '/dav/nested/projects']);
  const put = server.calls.find((call) => call.method === 'PUT');
  assert.equal(put.pathname, '/dav/nested/projects/p-1.pxproj');
  assert.equal(put.headers['If-None-Match'], '*');
  assert.equal(put.headers.authorization, `Basic ${Buffer.from(`alice:${TEST_PASSWORD}`).toString('base64')}`);
  assert.ok(!JSON.stringify(server.calls).includes(TEST_PASSWORD));
  assert.ok(server.calls.every((call) => !call.pathname.includes('alice')));
});

test('a conditional write with the current ETag succeeds and a stale ETag conflicts', async () => {
  const server = createFakeWebDavServer();
  const provider = providerFor(server);
  const created = await provider.put('p-1', enc('one'), null);
  const updated = await provider.put('p-1', enc('two'), created.sha);
  assert.notEqual(updated.sha, created.sha);
  await assert.rejects(
    () => provider.put('p-1', enc('three'), created.sha),
    (error) => isSyncError(error) && error.code === SYNC_ERROR.CONFLICT,
  );
  await assert.rejects(
    () => provider.put('p-1', enc('three'), null),
    (error) => isSyncError(error) && error.code === SYNC_ERROR.CONFLICT,
  );
  const stored = server.files.get('/dav/projects/p-1.pxproj');
  assert.equal(Buffer.from(stored.bytes).toString(), 'two');
});

test('PUT and HEAD without ETag fall back to PROPFIND for the new ETag', async () => {
  const server = createFakeWebDavServer();
  const fetchImpl = async (input, init = {}) => {
    const method = String(init.method || 'GET').toUpperCase();
    const res = await server.fetchImpl(input, init);
    if ((method === 'PUT' || method === 'HEAD') && res.headers.has('etag')) {
      const headers = new Headers(res.headers);
      headers.delete('etag');
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
    }
    return res;
  };
  const provider = providerFor(server, { fetchImpl });
  const created = await provider.put('p-1', enc('one'), null);
  assert.ok(created.sha);
  assert.equal(created.sha, '"dav-1"');
  const updated = await provider.put('p-1', enc('two'), created.sha);
  assert.ok(updated.sha);
  assert.notEqual(updated.sha, created.sha);
  await assert.rejects(
    () => provider.put('p-1', enc('three'), created.sha),
    (error) => isSyncError(error) && error.code === SYNC_ERROR.CONFLICT,
  );
  const methods = server.calls.map((call) => call.method);
  assert.deepEqual(methods.slice(0, 2), ['MKCOL', 'PUT']);
  assert.ok(methods.includes('PROPFIND'));
});

test('servers with unquoted ETags keep the exact token for If-Match', async () => {
  const server = createFakeWebDavServer();
  const fetchImpl = async (input, init = {}) => {
    const method = String(init.method || 'GET').toUpperCase();
    const res = await server.fetchImpl(input, init);
    const headers = new Headers(res.headers);
    if (method === 'PUT' || method === 'HEAD') headers.delete('etag');
    const etag = headers.get('etag');
    if (etag) headers.set('etag', etag.replace(/^W\//, '').replace(/^"|"$/g, ''));
    if (method === 'PROPFIND') {
      const text = (await res.text()).replace(/<d:getetag>"([^"]+)"<\/d:getetag>/g, '<d:getetag>$1</d:getetag>');
      return new Response(text, { status: res.status, headers });
    }
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  };
  const provider = providerFor(server, { fetchImpl });
  const created = await provider.put('p-1', enc('one'), null);
  assert.equal(created.sha, 'dav-1');
  const updated = await provider.put('p-1', enc('two'), created.sha);
  assert.equal(updated.sha, 'dav-2');
  await assert.rejects(
    () => provider.put('p-1', enc('three'), created.sha),
    (error) => isSyncError(error) && error.code === SYNC_ERROR.CONFLICT,
  );
  const conflict = await new Promise((resolve) => {
    server.fetchImpl('/dav/projects/p-1.pxproj', {
      method: 'PUT',
      headers: { 'If-Match': created.sha },
      body: enc('probe'),
    }).then((res) => resolve(res.status));
  });
  assert.equal(conflict, 412);
});

test('list uses PROPFIND and returns only pxproj files; get uses HEAD then GET', async () => {
  const server = createFakeWebDavServer();
  const provider = providerFor(server);
  await provider.put('p-1', enc('hello'), null);
  server.putFile('/dav/projects/notes.txt', enc('ignore me'));
  server.putFile('/dav/projects/.keep', enc(''));
  server.putFile('/dav/projects/p-2.pxproj', enc('second'));

  const listed = await provider.list();
  assert.deepEqual(listed.map((item) => item.key), ['p-1', 'p-2']);
  assert.equal(listed[0].name, 'p-1.pxproj');
  assert.equal(listed[0].sha, '"dav-1"');
  assert.equal(listed[0].size, 5);
  const propfind = server.calls.find((call) => call.method === 'PROPFIND');
  assert.equal(propfind.pathname, '/dav/projects');
  assert.equal(propfind.headers.Depth, '1');

  const beforeGet = server.calls.length;
  const got = await provider.get('p-1');
  assert.equal(new TextDecoder().decode(got.bytes), 'hello');
  assert.equal(got.sha, listed[0].sha);
  assert.equal(got.size, 5);
  const getMethods = server.calls.slice(beforeGet).map((call) => call.method);
  assert.deepEqual(getMethods, ['HEAD', 'GET']);
});

test('delete uses If-Match and treats a missing file as already gone', async () => {
  const server = createFakeWebDavServer();
  const provider = providerFor(server);
  const created = await provider.put('p-1', enc('one'), null);
  await assert.rejects(
    () => provider.remove('p-1', '"wrong"'),
    (error) => isSyncError(error) && error.code === SYNC_ERROR.CONFLICT,
  );
  await assert.rejects(
    () => provider.remove('p-1', null),
    (error) => isSyncError(error) && error.code === SYNC_ERROR.CONFLICT,
  );
  await provider.remove('p-1', created.sha);
  assert.equal(server.files.has('/dav/projects/p-1.pxproj'), false);
  await provider.remove('p-1', created.sha);
});

test('401/403 map to auth, oversize fails before the request and unsafe keys fail closed', async () => {
  const server = createFakeWebDavServer();
  const provider = providerFor(server);
  await assert.rejects(
    () => provider.put('p-1', new Uint8Array(2 * 1024 * 1024 + 1), null),
    (error) => isSyncError(error) && error.code === SYNC_ERROR.TOO_LARGE,
  );
  assert.equal(server.calls.length, 0);
  await assert.rejects(
    () => provider.get('../escape'),
    (error) => isSyncError(error) && error.code === SYNC_ERROR.REMOTE,
  );
  for (const status of [401, 403]) {
    const denied = providerFor({
      fetchImpl: async () => new Response(null, { status }),
    });
    await assert.rejects(
      () => denied.list(),
      (error) => isSyncError(error) && error.code === SYNC_ERROR.AUTH,
    );
  }
  const missingEtag = providerFor({
    fetchImpl: async () => new Response('x', { status: 200 }),
  });
  await assert.rejects(
    () => missingEtag.get('p-1'),
    (error) => isSyncError(error) && error.code === SYNC_ERROR.REMOTE,
  );
});

test('WebDAV credentials stay isolated, are not echoed and blank fields keep the stored pair', () => {
  const storage = webdavDevice();
  const cred = loadCredentials(storage);
  assert.equal(cred.provider, 'webdav');
  assert.equal(cred.repo, baseUrl);
  assert.equal(cred.username, 'alice');
  assert.equal(cred.password, TEST_PASSWORD);
  const info = credentialInfo(storage);
  assert.deepEqual(info, {
    provider: 'webdav',
    repo: baseUrl,
    hasToken: true,
    backendId: `webdav:${baseUrl}`,
  });
  assert.ok(!JSON.stringify(info).includes(TEST_PASSWORD));
  assert.ok(!JSON.stringify(info).includes('alice'));
  const state = storage.getItem(SYNC_V2_STATE_KEY) || '';
  const secrets = storage.getItem(SYNC_V2_SECRETS_KEY) || '';
  assert.ok(!state.includes(TEST_PASSWORD));
  assert.ok(!state.includes('alice'));
  assert.ok(secrets.includes(TEST_PASSWORD));

  assert.doesNotThrow(() => saveCredentials({
    provider: 'webdav',
    repo: baseUrl,
    username: '',
    password: '',
  }, storage));
  assert.equal(loadCredentials(storage).username, 'alice');
  assert.equal(loadCredentials(storage).password, TEST_PASSWORD);

  assert.throws(
    () => saveCredentials({
      provider: 'webdav',
      repo: 'http://dav.test/other',
      username: 'bob',
      password: '',
    }, storage),
    (error) => error.code === 'auth',
  );
  assert.throws(
    () => saveCredentials({
      provider: 'webdav',
      repo: 'http://dav.test/other',
      username: '',
      password: 'pw',
    }, storage),
    (error) => error.code === 'auth',
  );

  // Switching to GitHub keeps the WebDAV backend baselines and secret separate.
  saveSyncState({
    p1: { projectId: 'p1', key: 'p1', sha: '"dav-1"', hash: 'h1', name: 'A' },
  }, storage);
  saveCredentials({ provider: 'github', repo: 'owner/repo', token: 'ghp_secret' }, storage);
  const rawState = JSON.parse(storage.getItem(SYNC_V2_STATE_KEY));
  assert.ok(rawState.backends[`webdav:${baseUrl}`].baselines.p1);
  const rawSecrets = JSON.parse(storage.getItem(SYNC_V2_SECRETS_KEY));
  assert.equal(rawSecrets.backends[`webdav:${baseUrl}`].password, TEST_PASSWORD);
  assert.equal(rawSecrets.backends['github:owner/repo'].token, 'ghp_secret');
});

test('library sync uploads, skips unchanged and reads back through WebDAV', async () => {
  const storage = webdavDevice();
  const server = createFakeWebDavServer();
  const one = { projectId: 'p-1', name: 'One', bytes: enc('one'), hash: await hashBytes(enc('one')) };
  const two = { projectId: 'p-2', name: 'Two', bytes: enc('two'), hash: await hashBytes(enc('two')) };
  const out = await withFetch(server.fetchImpl, () =>
    syncLibrary({ projects: [one, two], confirm: true }, { storage }));
  assert.equal(out.action, 'synced');
  assert.equal(out.uploaded.length, 2);
  assert.deepEqual([...server.files.keys()].sort(), [
    '/dav/projects/p-1.pxproj',
    '/dav/projects/p-2.pxproj',
  ]);

  const putsAfterFirst = server.calls.filter((call) => call.method === 'PUT').length;
  const again = await withFetch(server.fetchImpl, () =>
    syncLibrary({ projects: [one, two], confirm: true }, { storage }));
  assert.equal(again.uploaded.length, 0);
  assert.equal(server.calls.filter((call) => call.method === 'PUT').length, putsAfterFirst);

  // A second device sees both files as remote-only projects.
  const deviceB = createMemoryStorage();
  saveCredentials({
    provider: 'webdav',
    repo: baseUrl,
    username: 'alice',
    password: TEST_PASSWORD,
  }, deviceB);
  const remote = await withFetch(server.fetchImpl, () =>
    syncLibrary({ projects: [], confirm: true }, { storage: deviceB }));
  assert.equal(remote.action, 'synced');
  assert.equal(remote.remoteCount, 2);
  assert.equal(remote.localCount, 0);
});
test('native translator sends only allowlisted DAV payloads and maps responses', async () => {
  const calls = [];
  const invoke = async (command, args) => {
    calls.push({ command, args });
    return {
      status: 200,
      headers: { ETag: '"e-1"', 'content-length': '3' },
      bodyBase64: Buffer.from('abc').toString('base64'),
    };
  };
  const nativeFetch = createNativeFetch(invoke);
  const response = await nativeFetch(`${baseUrl}/projects/p-1.pxproj`, {
    method: 'PUT',
    headers: { Authorization: 'Basic abc', 'If-Match': '"e-1"', 'content-type': 'application/octet-stream' },
    body: new Uint8Array([1, 2, 3]),
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, 'sync_http_request');
  assert.equal(calls[0].args.request.method, 'PUT');
  assert.equal(calls[0].args.request.url, `${baseUrl}/projects/p-1.pxproj`);
  assert.equal(calls[0].args.request.bodyBase64, Buffer.from([1, 2, 3]).toString('base64'));
  assert.equal(response.ok, true);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('etag'), '"e-1"');
  assert.equal(response.headers.get('Content-Length'), '3');
  assert.equal(await response.text(), 'abc');
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [97, 98, 99]);
});

test('native translator rejects unsafe methods and credentials in URLs before invoking, and WebDAV uses it end to end', async () => {
  let invoked = 0;
  const nativeFetch = createNativeFetch(async () => {
    invoked += 1;
    throw new Error('must not be called');
  });
  await assert.rejects(() => nativeFetch(baseUrl, { method: 'POST' }), /不受支持/);
  await assert.rejects(() => nativeFetch('https://user:pass@dav.test/dav'), /账号密码/);
  await assert.rejects(() => nativeFetch('file:///etc/passwd'), /http/);
  await assert.rejects(() => nativeFetch(`${baseUrl}?x=1`), /查询参数/);
  assert.equal(invoked, 0);

  const server = createFakeWebDavServer();
  const seenAuth = [];
  const bridgeFetch = createNativeFetch(async (command, { request }) => {
    assert.equal(command, 'sync_http_request');
    if (request.headers.Authorization || request.headers.authorization) {
      seenAuth.push(request.headers.Authorization || request.headers.authorization);
    }
    const response = await server.fetchImpl(request.url, {
      method: request.method,
      headers: request.headers,
      body: request.bodyBase64 ? Buffer.from(request.bodyBase64, 'base64') : undefined,
    });
    const headers = {};
    for (const [name, value] of response.headers.entries()) headers[name] = value;
    return {
      status: response.status,
      headers,
      bodyBase64: Buffer.from(await response.arrayBuffer()).toString('base64'),
    };
  });
  const provider = createWebDavProvider({
    url: baseUrl,
    username: 'alice',
    password: TEST_PASSWORD,
    fetchImpl: bridgeFetch,
  });
  const put = await provider.put('p-1', enc('hello'), null);
  assert.equal(put.sha, '"dav-1"');
  const expectedAuth = `Basic ${Buffer.from(`alice:${TEST_PASSWORD}`).toString('base64')}`;
  assert.ok(seenAuth.length > 0);
  assert.ok(seenAuth.every((value) => value === expectedAuth));
  const fetched = await provider.get('p-1');
  assert.equal(fetched.sha, put.sha);
  assert.equal(new TextDecoder().decode(fetched.bytes), 'hello');
});
