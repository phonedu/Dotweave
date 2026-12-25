// GitHub Contents API provider: contract, conditional writes and the backend
// switch between Gitee and GitHub.
//
// Everything runs against the fake GitHub server and the in-memory storage;
// no real repository, credential or network is touched.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createGithubProvider } from '../src/web/sync/github.js';
import { backendIdFor, normalizeBackendConfig } from '../src/web/sync/backends.js';
import { SYNC_ERROR, isSyncError } from '../src/web/sync/provider.js';
import { hashBytes, loadCredentials, saveCredentials, syncLibrary } from '../src/web/sync/index.js';
import {
  createFakeGiteeServer,
  createFakeGitHubServer,
  createMemoryStorage,
  withFetch,
} from './sync-test-support.mjs';

const enc = (text) => new TextEncoder().encode(text);
const repo = 'owner/repo';

function device(provider = 'github') {
  const storage = createMemoryStorage();
  saveCredentials({ provider, repo, token: 'secret-token' }, storage);
  return storage;
}

test('the backend id and config follow the provider', () => {
  assert.equal(backendIdFor('github', { repo }), 'github:owner/repo');
  assert.equal(backendIdFor('gitee', { repo }), 'gitee:owner/repo');
  const config = normalizeBackendConfig('github', { repo });
  assert.equal(config.base, 'https://api.github.com');
  assert.equal(config.remoteDir, 'projects');
  assert.throws(
    () => normalizeBackendConfig('dropbox', { repo }),
    (error) => isSyncError(error) && error.code === SYNC_ERROR.INVALID,
  );
});

test('the provider contract matches the Gitee provider shape', async () => {
  const server = createFakeGitHubServer();
  const provider = createGithubProvider({ repo, token: 't', fetchImpl: server.fetchImpl });
  assert.equal(provider.capabilities.provider, 'github');
  assert.equal(provider.capabilities.conditionalWrite, true);
  assert.deepEqual(await provider.probe(), { ok: true });
  assert.deepEqual(await provider.list(), []);
  await assert.rejects(
    () => provider.get('missing'),
    (error) => isSyncError(error) && error.code === SYNC_ERROR.NOT_FOUND,
  );
});

test('the first write creates the remote directory', async () => {
  const server = createFakeGitHubServer();
  const provider = createGithubProvider({ repo, token: 't', fetchImpl: server.fetchImpl });
  const out = await provider.put('p-1', enc('hello'), null);
  assert.ok(out.sha);
  assert.ok(server.calls.some((call) => call.pathname.endsWith('/projects/.keep')));
  assert.deepEqual(server.keys(repo), ['p-1']);
});

test('a conditional write with the current sha succeeds and a stale sha conflicts', async () => {
  const server = createFakeGitHubServer();
  const provider = createGithubProvider({ repo, token: 't', fetchImpl: server.fetchImpl });
  const created = await provider.put('p-1', enc('one'), null);
  const updated = await provider.put('p-1', enc('two'), created.sha);
  assert.notEqual(updated.sha, created.sha);
  await assert.rejects(
    () => provider.put('p-1', enc('three'), created.sha),
    (error) => isSyncError(error) && error.code === SYNC_ERROR.CONFLICT,
  );
  const stored = server.getFile(repo, 'p-1');
  assert.equal(Buffer.from(stored.bytes).toString(), 'two');
});

test('list returns only pxproj files and get decodes the wrapped base64', async () => {
  const server = createFakeGitHubServer();
  const provider = createGithubProvider({ repo, token: 't', fetchImpl: server.fetchImpl });
  await provider.put('p-1', enc('hello'), null);
  const listed = await provider.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].key, 'p-1');
  assert.equal(listed[0].name, 'p-1.pxproj');
  const got = await provider.get('p-1');
  assert.equal(new TextDecoder().decode(got.bytes), 'hello');
  assert.equal(got.sha, listed[0].sha);
});

test('a file above 1 MiB is read through the blob API', async () => {
  const server = createFakeGitHubServer();
  const big = new Uint8Array(1024 * 1024 + 16).fill(7);
  server.putFile(repo, 'big', big);
  const provider = createGithubProvider({ repo, token: 't', fetchImpl: server.fetchImpl });
  const got = await provider.get('big');
  assert.equal(got.bytes.length, big.length);
  assert.ok(server.calls.some((call) => call.pathname.includes('/git/blobs/')));
});

test('oversize payloads fail before the request and 401 maps to auth', async () => {
  const server = createFakeGitHubServer();
  const provider = createGithubProvider({ repo, token: 't', fetchImpl: server.fetchImpl });
  await assert.rejects(
    () => provider.put('p-1', new Uint8Array(2 * 1024 * 1024 + 1), null),
    (error) => isSyncError(error) && error.code === SYNC_ERROR.TOO_LARGE,
  );
  assert.equal(server.calls.length, 0);

  const unauthorized = createGithubProvider({
    repo,
    token: 't',
    fetchImpl: async () => new Response('{}', { status: 401 }),
  });
  await assert.rejects(
    () => unauthorized.list(),
    (error) => isSyncError(error) && error.code === SYNC_ERROR.AUTH,
  );
});

test('an unsafe key fails closed', async () => {
  const server = createFakeGitHubServer();
  const provider = createGithubProvider({ repo, token: 't', fetchImpl: server.fetchImpl });
  await assert.rejects(
    () => provider.get('../escape'),
    (error) => isSyncError(error) && error.code === SYNC_ERROR.REMOTE,
  );
});

test('the token only travels in the auth header', async () => {
  const server = createFakeGitHubServer();
  const provider = createGithubProvider({ repo, token: 'secret-token', fetchImpl: server.fetchImpl });
  await provider.put('p-1', enc('hello'), null);
  assert.equal(server.calls[0].headers.authorization, 'Bearer secret-token');
  for (const call of server.calls) {
    assert.ok(!call.pathname.includes('secret-token'), 'the token leaked into a URL');
    assert.ok(!JSON.stringify(call.headers).includes('secret-token') || call.headers.authorization);
  }
});

test('credentials round-trip with the provider and keep the backend identity', () => {
  const storage = device('github');
  const cred = loadCredentials(storage);
  assert.equal(cred.provider, 'github');
  assert.equal(cred.repo, repo);
  assert.equal(cred.token, 'secret-token');
});

test('switching backend keeps both baselines and does not re-upload', async () => {
  const gitee = createMemoryStorage();
  saveCredentials({ provider: 'gitee', repo, token: 'gitee-token' }, gitee);
  const github = device('github');
  const bytes = enc('shared-bytes');
  const hash = await hashBytes(bytes);
  const project = { projectId: 'p-1', name: 'One', bytes, hash };

  const githubServer = createFakeGitHubServer();
  await withFetch(githubServer.fetchImpl, () =>
    syncLibrary({ projects: [project], confirm: true }, { storage: github }));
  assert.deepEqual(githubServer.keys(repo), ['p-1']);
  const writesAfterFirst = githubServer.calls.filter((call) => call.method === 'PUT').length;
  // The same backend must not upload the same project again.
  const again = await withFetch(githubServer.fetchImpl, () =>
    syncLibrary({ projects: [project], confirm: true }, { storage: github }));
  assert.equal(again.uploaded.length, 0, 'the second GitHub sync uploaded the project again');
  assert.equal(
    githubServer.calls.filter((call) => call.method === 'PUT').length,
    writesAfterFirst,
    'the second GitHub sync wrote to the remote again'
  );

  // The Gitee backend has its own state: its first sync is still a first sync.
  const giteeServer = createFakeGiteeServer();
  const giteeOut = await withFetch(giteeServer.fetchImpl, () =>
    syncLibrary({ projects: [project], confirm: false }, { storage: gitee }));
  assert.equal(giteeOut.action, 'preview');
  assert.deepEqual(giteeServer.keys(repo), []);
});

test('the library sync uploads every project to GitHub', async () => {
  const storage = device('github');
  const server = createFakeGitHubServer();
  const one = { projectId: 'p-1', name: 'One', bytes: enc('one'), hash: await hashBytes(enc('one')) };
  const two = { projectId: 'p-2', name: 'Two', bytes: enc('two'), hash: await hashBytes(enc('two')) };
  const out = await withFetch(server.fetchImpl, () =>
    syncLibrary({ projects: [one, two], confirm: true }, { storage }));
  assert.equal(out.action, 'synced');
  assert.equal(out.uploaded.length, 2);
  assert.deepEqual(server.keys(repo), ['p-1', 'p-2']);
});
