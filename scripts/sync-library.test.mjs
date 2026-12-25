// Whole-library sync behaviour: preview, upload, pull, conflict, guards.
//
// Everything runs against the in-memory storage and the fake Gitee server;
// no real project, credential or network is touched.

import test from 'node:test';
import assert from 'node:assert/strict';

import { hashBytes, libraryStatus, saveCredentials, syncLibrary } from '../src/web/sync/index.js';
import { conflictRemoteKey } from '../src/web/sync/core.js';
import { markDirtyProjects } from '../src/web/sync/library.js';
import {
  createFakeGiteeServer,
  createMemoryStorage,
  withFetch,
} from './sync-test-support.mjs';

const enc = (text) => new TextEncoder().encode(text);
const repo = 'owner/repo';

function device() {
  const storage = createMemoryStorage();
  saveCredentials({ repo, token: 'secret-token' }, storage);
  return storage;
}

async function project(projectId, name, text) {
  const bytes = enc(text);
  return { projectId, name, bytes, hash: await hashBytes(bytes) };
}

async function run(storage, projects, confirm = true) {
  return withFetch(server.fetchImpl, () => syncLibrary({ projects, confirm }, { storage }));
}

let server;

test.beforeEach(() => {
  server = createFakeGiteeServer();
});

test('first sync returns a preview and writes nothing to the remote', async () => {
  const storage = device();
  const projects = [await project('P-1', 'One', 'one'), await project('P-2', 'Two', 'two')];
  const out = await run(storage, projects, false);
  assert.equal(out.action, 'preview');
  assert.equal(out.preview.length, 2);
  assert.ok(out.preview.every((row) => row.kind === 'upload'));
  assert.deepEqual(server.keys(repo), []);
  assert.equal(server.calls.filter((call) => call.method === 'POST' || call.method === 'PUT').length, 0);
});

test('confirmed first sync uploads every local project and records baselines', async () => {
  const storage = device();
  const projects = [await project('P-1', 'One', 'one'), await project('P-2', 'Two', 'two')];
  const out = await run(storage, projects, true);
  assert.equal(out.action, 'synced');
  assert.equal(out.uploaded.length, 2);
  assert.deepEqual(server.keys(repo).sort(), ['P-1', 'P-2']);
  const status = libraryStatus(storage);
  assert.equal(status.synced, 2);
  assert.equal(status.summary.upload, 2);
});

test('a cloud-only project is handed back as an import, never as an overwrite', async () => {
  const storage = device();
  server.putFile(repo, 'R-1', enc('remote-one'));
  const out = await run(storage, [], true);
  assert.equal(out.applied.length, 1);
  assert.equal(out.applied[0].kind, 'import');
  assert.equal(out.applied[0].projectId, 'R-1');
  assert.equal(out.uploaded.length, 0);
});

test('a changed remote file is pulled instead of uploading the local copy', async () => {
  const storage = device();
  const local = await project('P-1', 'One', 'one');
  await run(storage, [local], true);
  server.putFile(repo, 'P-1', enc('remote-two'));
  const out = await run(storage, [local], true);
  assert.equal(out.uploaded.length, 0);
  assert.equal(out.applied.length, 1);
  assert.equal(out.applied[0].kind, 'download');
  assert.equal(out.applied[0].projectId, 'P-1');
});

test('both sides changed: the local bytes become a conflict copy and stay local', async () => {
  const storage = device();
  const first = await project('P-1', 'One', 'one');
  await run(storage, [first], true);
  server.putFile(repo, 'P-1', enc('remote-two'));
  const changed = await project('P-1', 'One', 'one-local');
  const out = await run(storage, [changed], true);
  assert.equal(out.conflicts.length, 1);
  const conflict = out.conflicts[0];
  assert.equal(conflict.projectId, 'P-1');
  assert.equal(conflict.conflictKey, conflictRemoteKey('P-1', changed.hash));
  // The conflict copy carries the local bytes; the main remote file keeps the
  // remote ones.
  const copy = server.getFile(repo, conflict.conflictKey);
  assert.ok(copy, 'conflict copy was not uploaded');
  assert.equal(Buffer.from(copy.bytes).toString(), 'one-local');
  assert.equal(Buffer.from(server.getFile(repo, 'P-1').bytes).toString(), 'remote-two');
});

test('a project deleted locally never deletes the remote file', async () => {
  const storage = device();
  const one = await project('P-1', 'One', 'one');
  const two = await project('P-2', 'Two', 'two');
  await run(storage, [one, two], true);
  const out = await run(storage, [two], true);
  assert.ok(out.skipped.some((row) => row.projectId === 'P-1'));
  assert.ok(server.keys(repo).includes('P-1'), 'remote file was deleted');
  assert.equal(server.calls.filter((call) => call.method === 'DELETE').length, 0);
});

test('a missing remote file is not re-created behind the user\'s back', async () => {
  const storage = device();
  const local = await project('P-1', 'One', 'one');
  await run(storage, [local], true);
  server.files.delete(`${repo}:P-1`);
  const out = await run(storage, [local], true);
  assert.ok(out.skipped.some((row) => row.projectId === 'P-1'));
  assert.equal(out.uploaded.length, 0);
  assert.equal(server.keys(repo).includes('P-1'), false);
});

test('an unsaved project is skipped instead of being uploaded', async () => {
  const storage = device();
  const local = await project('P-1', 'One', 'one');
  local.dirty = true;
  const out = await run(storage, [local], true);
  assert.equal(out.uploaded.length, 0);
  assert.ok(out.skipped.some((row) => row.projectId === 'P-1'));
});

test('a project whose background tab still has unsaved edits is skipped', async () => {
  const storage = device();
  const local = await project('P-1', 'One', 'one');
  // The tab that owns P-1 is in the background and still holds unsaved edits:
  // its stored bytes are older than the canvas.
  markDirtyProjects([local], [{ projectId: 'P-1', dirty: true }]);
  const out = await run(storage, [local], true);
  assert.equal(out.uploaded.length, 0);
  assert.ok(out.skipped.some((row) => row.projectId === 'P-1'));
  assert.deepEqual(server.keys(repo), []);
});

test('the dirty flag follows the tab that owns the project', () => {
  const projects = [{ projectId: 'P-1' }, { projectId: 'P-2' }];
  markDirtyProjects(projects, [
    { projectId: 'P-1', dirty: false },
    { projectId: 'P-2', dirty: true },
  ]);
  assert.equal(projects[0].dirty, false);
  assert.equal(projects[1].dirty, true);
});

test('a project open in two tabs is dirty when any tab is dirty', () => {
  const projects = [{ projectId: 'P-1' }];
  markDirtyProjects(projects, [
    { projectId: 'P-1', dirty: false },
    { projectId: 'P-1', dirty: true },
  ]);
  assert.equal(projects[0].dirty, true);
});

test('a clean open tab does not mark its project dirty', () => {
  const projects = [{ projectId: 'P-1' }];
  markDirtyProjects(projects, [{ projectId: 'P-1', dirty: false }]);
  assert.equal(projects[0].dirty, false);
});

test('the library status reports the synced count and the last run', async () => {
  const storage = device();
  const local = await project('P-1', 'One', 'one');
  await run(storage, [local], true);
  const status = libraryStatus(storage);
  assert.equal(status.configured, true);
  assert.equal(status.synced, 1);
  assert.ok(status.lastRun.at > 0);
  assert.equal(status.summary.total, 1);
});
