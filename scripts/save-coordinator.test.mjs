import test from 'node:test';
import assert from 'node:assert/strict';

import { createSaveCoordinator } from '../src/web/save-coordinator.js';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function until(predicate, message = 'condition not reached') {
  for (let i = 0; i < 200; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(message);
}

function makeDoc({
  name = 'hero',
  projectId = 'p1',
  dirty = true,
  revision = 1,
  recordUpdatedAt = null,
} = {}) {
  let rev = revision;
  const session = {
    setProjectIds: [],
    revision: () => rev,
    bump: (amount = 1) => {
      rev += amount;
      return rev;
    },
    set_project_id(id) {
      session.setProjectIds.push(id);
    },
  };
  return { name, projectId, dirty, session, savedRevision: null, recordUpdatedAt, lastSavedAt: 0 };
}

function createFakeStore(clock) {
  const records = new Map();
  const snapshots = [];
  const calls = [];
  const store = {
    records,
    snapshots,
    calls,
    failProject: null,
    hold: null,
    failSnapshot: null,
    async saveProject(id, name, bytes, expectedUpdatedAt = null, thumbnail = null) {
      const call = { id, name, bytes: [...bytes], expectedUpdatedAt, thumbnail };
      calls.push(call);
      if (store.hold) {
        const pending = store.hold;
        store.hold = null;
        await pending.promise;
      }
      const failure = store.failProject?.(call);
      if (failure) throw failure;
      const existing = records.get(id);
      const conflict =
        expectedUpdatedAt !== null &&
        (!existing || existing.updatedAt !== expectedUpdatedAt);
      if (conflict) {
        const error = new Error('工程已在其他标签页修改');
        error.conflict = true;
        throw error;
      }
      const previous = existing && existing.updatedAt ? existing.updatedAt : 0;
      const updatedAt = Math.max(clock.t, previous + 1);
      const record = { id, name, bytes: [...bytes], updatedAt };
      if (thumbnail) record.thumbnail = thumbnail;
      records.set(id, record);
      return updatedAt;
    },
    async saveSnapshot(projectId, name, bytes) {
      const failure = store.failSnapshot?.(projectId, name, bytes);
      if (failure) throw failure;
      snapshots.push({ projectId, name, bytes: [...bytes], savedAt: clock.t });
    },
  };
  return store;
}

function harness({ ids = [] } = {}) {
  const clock = { t: 1_000_000 };
  const store = createFakeStore(clock);
  const counters = { serialize: 0, generated: 0 };
  const calls = {
    status: [],
    saved: [],
    conflict: [],
    remembered: [],
    pushed: [],
    errors: [],
    snapErrors: [],
    sleeps: [],
  };
  const timers = [];
  let nextTimerId = 1;
  const h = {
    clock,
    store,
    counters,
    calls,
    timers,
    currentDoc: null,
    serializeImpl(doc) {
      return {
        bytes: new TextEncoder().encode(`${doc.name}:${doc.session.revision()}`),
        revision: doc.session.revision(),
        thumbnail: 'thumb',
      };
    },
    doc(fields = {}) {
      return makeDoc(fields);
    },
    flushTimers() {
      return timers.filter((timer) => timer.active);
    },
    fireNextTimer() {
      const timer = timers.find((entry) => entry.active);
      assert.ok(timer, 'no active timer to fire');
      timer.active = false;
      timer.fn();
    },
  };
  h.coordinator = createSaveCoordinator({
    store,
    clock: () => clock.t,
    createId: () => ids.shift() || `generated-${(counters.generated += 1)}`,
    serialize: (doc) => {
      counters.serialize += 1;
      return h.serializeImpl(doc);
    },
    activeDoc: () => h.currentDoc,
    schedulePush: (job) => calls.pushed.push(job),
    rememberProject: (projectId) => calls.remembered.push(projectId),
    onStatusChange: (status) => calls.status.push(status),
    onSaved: (event) => calls.saved.push(event),
    onConflictCopy: (event) => calls.conflict.push(event),
    logError: (error) => calls.errors.push(error),
    logSnapshotError: (error) => calls.snapErrors.push(error),
    setTimer: (fn, ms) => {
      const timer = { id: nextTimerId++, fn, ms, active: true };
      timers.push(timer);
      return timer.id;
    },
    clearTimer: (id) => {
      const timer = timers.find((entry) => entry.id === id);
      if (timer) timer.active = false;
    },
    sleep: (ms) => {
      calls.sleeps.push(ms);
      return Promise.resolve();
    },
  });
  return h;
}

test('clean documents skip serialization and writes unless forced', async () => {
  const h = harness();
  const doc = h.doc({ dirty: false });
  assert.equal(await h.coordinator.save(doc), true);
  assert.equal(h.counters.serialize, 0);
  assert.equal(h.store.calls.length, 0);
  assert.equal(h.coordinator.status().status, 'idle');
  assert.equal(await h.coordinator.save(doc, { force: true }), true);
  assert.equal(h.counters.serialize, 1);
  assert.equal(h.store.calls.length, 1);
  assert.deepEqual(h.calls.status.map((entry) => entry.status), ['saving', 'saved']);
});

test('successful save writes bytes, clears dirty, snapshots and enqueues sync', async () => {
  const h = harness();
  const doc = h.doc({ name: 'hero', projectId: 'p1', revision: 4, recordUpdatedAt: null });
  const result = await h.coordinator.save(doc);
  assert.equal(result, true);
  const bytes = new TextEncoder().encode('hero:4');
  assert.equal(h.store.calls.length, 1);
  assert.deepEqual(h.store.calls[0], {
    id: 'p1',
    name: 'hero',
    bytes: [...bytes],
    expectedUpdatedAt: null,
    thumbnail: 'thumb',
  });
  assert.equal(h.store.records.get('p1').updatedAt, h.clock.t);
  assert.equal(doc.recordUpdatedAt, h.clock.t);
  assert.equal(doc.savedRevision, 4);
  assert.equal(doc.lastSavedAt, h.clock.t);
  assert.equal(doc.dirty, false);
  assert.deepEqual(h.store.snapshots, [
    { projectId: 'p1', name: 'hero', bytes: [...bytes], savedAt: h.clock.t },
  ]);
  assert.deepEqual(h.calls.remembered, ['p1']);
  assert.equal(h.calls.saved.length, 1);
  assert.equal(h.calls.saved[0].projectId, 'p1');
  assert.equal(h.calls.saved[0].name, 'hero');
  assert.deepEqual(h.calls.saved[0].bytes, bytes);
  assert.deepEqual(h.calls.pushed, [{ projectId: 'p1', name: 'hero', bytes }]);
  assert.deepEqual(h.calls.status.map((entry) => entry.status), ['saving', 'saved']);
  assert.equal(h.coordinator.status().status, 'saved');
  assert.equal(h.coordinator.notice(), null);
  assert.equal(h.flushTimers().length, 0);
});

test('status listeners and status() only receive defensive copies', async () => {
  const h = harness();
  const doc = h.doc();
  await h.coordinator.save(doc);
  for (const entry of h.calls.status) entry.status = 'mutated';
  assert.equal(h.coordinator.status().status, 'saved');
  const copy = h.coordinator.status();
  copy.status = 'mutated';
  assert.equal(h.coordinator.status().status, 'saved');
});

test('missing project identity is assigned before serialization and writing', async () => {
  const h = harness({ ids: ['fresh-id'] });
  let seen = null;
  h.serializeImpl = (doc) => {
    seen = doc.projectId;
    return { bytes: new Uint8Array([7]), revision: doc.session.revision(), thumbnail: null };
  };
  const doc = h.doc({ projectId: null, revision: 1 });
  assert.equal(await h.coordinator.save(doc), true);
  assert.equal(seen, 'fresh-id');
  assert.equal(doc.projectId, 'fresh-id');
  assert.equal(h.store.calls[0].id, 'fresh-id');
  assert.equal(h.store.calls[0].thumbnail, null);
});

test('serialize failure sets error status without touching the store', async () => {
  const h = harness();
  const failure = new Error('wasm serialize failed');
  h.serializeImpl = () => {
    throw failure;
  };
  const doc = h.doc({ revision: 2 });
  assert.equal(await h.coordinator.save(doc), false);
  assert.equal(h.store.calls.length, 0);
  assert.equal(doc.dirty, true);
  assert.equal(doc.savedRevision, null);
  assert.equal(h.coordinator.status().status, 'error');
  assert.equal(h.coordinator.status().error, failure);
  assert.deepEqual(h.calls.status.map((entry) => entry.status), ['error']);
  assert.equal(h.calls.errors.length, 0);
  assert.equal(h.calls.remembered.length, 0);
  assert.equal(h.calls.saved.length, 0);
});

test('store failure keeps dirty state and a retry persists the project', async () => {
  const h = harness();
  const failure = new Error('disk full');
  h.store.failProject = () => failure;
  const doc = h.doc({ revision: 3 });
  assert.equal(await h.coordinator.save(doc), false);
  assert.equal(h.store.calls.length, 1);
  assert.equal(doc.dirty, true);
  assert.equal(doc.savedRevision, null);
  assert.equal(doc.recordUpdatedAt, null);
  assert.equal(h.store.snapshots.length, 0);
  assert.equal(h.calls.remembered.length, 0);
  assert.equal(h.calls.saved.length, 0);
  assert.equal(h.calls.pushed.length, 0);
  assert.deepEqual(h.calls.errors, [failure]);
  assert.equal(h.coordinator.status().status, 'error');
  assert.equal(h.coordinator.status().error, failure);
  assert.deepEqual(h.calls.status.map((entry) => entry.status), ['saving', 'error']);
  assert.equal(h.flushTimers().length, 0);

  h.store.failProject = null;
  assert.equal(await h.coordinator.save(doc), true);
  assert.equal(doc.dirty, false);
  assert.equal(doc.savedRevision, 3);
  assert.equal(h.store.records.get('p1').name, 'hero');
  assert.equal(h.coordinator.status().status, 'saved');
  assert.equal(h.calls.pushed.length, 1);
});

test('a background document saves its own bytes without clearing the active one', async () => {
  const h = harness();
  const active = h.doc({ name: 'front', projectId: 'pa', revision: 2 });
  const background = h.doc({ name: 'back', projectId: 'pb', revision: 5 });
  h.currentDoc = active;
  assert.equal(await h.coordinator.save(background), true);
  assert.deepEqual(h.store.calls.map((call) => call.id), ['pb']);
  assert.equal(h.counters.serialize, 1);
  assert.equal(new TextDecoder().decode(new Uint8Array(h.store.calls[0].bytes)), 'back:5');
  assert.equal(background.dirty, false);
  assert.equal(background.savedRevision, 5);
  assert.equal(active.dirty, true, 'the active document was marked clean by a background save');
  assert.deepEqual(h.calls.pushed.map((job) => job.projectId), ['pb']);
  assert.equal(h.calls.saved.length, 1);
  assert.equal(h.calls.saved[0].doc, background);
  assert.equal(h.calls.saved[0].projectId, 'pb');
});

test('concurrent saves serialize through the queue and flush waits for all of them', async () => {
  const h = harness();
  const docA = h.doc({ name: 'first', projectId: 'pa' });
  const docB = h.doc({ name: 'second', projectId: 'pb' });
  const pending = deferred();
  h.store.hold = pending;
  const first = h.coordinator.save(docA);
  await until(() => h.store.calls.length === 1);
  const second = h.coordinator.save(docB);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.store.calls.length, 1, 'second save started before the first finished');
  assert.equal(h.counters.serialize, 1);
  pending.resolve();
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.equal(h.counters.serialize, 2);
  assert.deepEqual(h.store.calls.map((call) => call.id), ['pa', 'pb']);
  await h.coordinator.flush();
  assert.equal(h.store.records.get('pa').name, 'first');
  assert.equal(h.store.records.get('pb').name, 'second');
});

test('a lazy document provider resolves when the queued write actually runs', async () => {
  const h = harness();
  const docA = h.doc({ name: 'first', projectId: 'pa' });
  const docB = h.doc({ name: 'second', projectId: 'pb' });
  const pending = deferred();
  h.store.hold = pending;
  const first = h.coordinator.save(docA);
  await until(() => h.store.calls.length === 1);
  h.currentDoc = docB;
  const second = h.coordinator.save(() => h.currentDoc);
  pending.resolve();
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.deepEqual(h.store.calls.map((call) => call.id), ['pa', 'pb']);
});

test('a failed save does not block the next queued save', async () => {
  const h = harness();
  const docA = h.doc({ name: 'first', projectId: 'pa' });
  const docB = h.doc({ name: 'second', projectId: 'pb' });
  h.store.failProject = (call) => (call.id === 'pa' ? new Error('bad record') : null);
  const [first, second] = await Promise.all([
    h.coordinator.save(docA),
    h.coordinator.save(docB),
  ]);
  assert.equal(first, false);
  assert.equal(second, true);
  assert.equal(h.store.records.has('pa'), false);
  assert.equal(h.store.records.get('pb').name, 'second');
  assert.equal(h.coordinator.status().status, 'saved');
});

test('edits during an in-flight write keep dirty and schedule a follow-up save', async () => {
  const h = harness();
  const doc = h.doc({ revision: 1 });
  h.currentDoc = doc;
  const pending = deferred();
  h.store.hold = pending;
  const first = h.coordinator.save(doc);
  await until(() => h.store.calls.length === 1);
  doc.session.bump();
  doc.dirty = true;
  pending.resolve();
  assert.equal(await first, true);
  assert.equal(doc.savedRevision, 1);
  assert.equal(doc.dirty, true, 'first write must not clear a newer edit');
  assert.equal(h.store.calls.length, 1);
  assert.equal(h.calls.saved.length, 1);
  const firstUpdatedAt = doc.recordUpdatedAt;
  const followUp = h.flushTimers();
  assert.equal(followUp.length, 1);
  assert.equal(followUp[0].ms, 1000);
  assert.equal(h.coordinator.status().status, 'saved');

  const pendingSecond = deferred();
  h.store.hold = pendingSecond;
  h.fireNextTimer();
  await until(() => h.store.calls.length === 2);
  pendingSecond.resolve();
  await h.coordinator.flush();
  assert.equal(doc.savedRevision, 2);
  assert.equal(doc.dirty, false);
  assert.equal(h.store.calls.length, 2);
  const secondBytes = new TextDecoder().decode(new Uint8Array(h.store.calls[1].bytes));
  assert.equal(secondBytes, 'hero:2');
  assert.equal(h.store.calls[1].expectedUpdatedAt, firstUpdatedAt);
  assert.equal(h.store.records.get('p1').updatedAt, firstUpdatedAt + 1);
  assert.equal(doc.recordUpdatedAt, firstUpdatedAt + 1);
  assert.equal(h.flushTimers().length, 0);
});

test('a stale writer saves a conflict copy and leaves the original record intact', async () => {
  const h = harness({ ids: ['copy-id'] });
  h.store.records.set('p1', {
    id: 'p1',
    name: 'hero',
    bytes: [9, 9],
    updatedAt: 5,
  });
  const doc = h.doc({ name: 'hero', projectId: 'p1', revision: 3, recordUpdatedAt: 4 });
  assert.equal(await h.coordinator.save(doc), true);
  assert.equal(h.store.calls.length, 2);
  assert.deepEqual(h.store.records.get('p1'), {
    id: 'p1',
    name: 'hero',
    bytes: [9, 9],
    updatedAt: 5,
  });
  assert.equal(h.store.calls[0].id, 'p1');
  assert.equal(h.store.calls[0].expectedUpdatedAt, 4);
  const copy = h.store.calls[1];
  assert.equal(copy.id, 'copy-id');
  assert.equal(copy.name, 'hero（冲突副本）');
  assert.equal(copy.expectedUpdatedAt, null);
  assert.equal(copy.thumbnail, 'thumb');
  assert.equal(h.store.records.get('copy-id').name, 'hero（冲突副本）');
  assert.equal(doc.projectId, 'copy-id');
  assert.deepEqual(doc.session.setProjectIds, ['copy-id']);
  assert.equal(doc.name, 'hero（冲突副本）');
  assert.equal(doc.recordUpdatedAt, h.store.records.get('copy-id').updatedAt);
  assert.equal(doc.savedRevision, 3);
  assert.equal(doc.lastSavedAt, h.clock.t);
  assert.equal(doc.dirty, false);
  assert.deepEqual(h.calls.remembered, ['copy-id']);
  assert.equal(h.calls.saved.length, 0);
  assert.equal(h.calls.conflict.length, 1);
  assert.equal(h.calls.conflict[0].copyId, 'copy-id');
  assert.equal(h.calls.conflict[0].copyName, 'hero（冲突副本）');
  assert.equal(h.calls.conflict[0].notice, '保存冲突：已另存为「hero（冲突副本）」');
  assert.equal(h.coordinator.notice(), '保存冲突：已另存为「hero（冲突副本）」');
  assert.equal(h.calls.pushed.length, 0, 'legacy conflict-copy path does not enqueue a push');
  assert.equal(h.coordinator.status().status, 'saving');
  assert.deepEqual(h.calls.status.map((entry) => entry.status), ['saving']);
  assert.equal(h.calls.errors.length, 0);
});

test('a failed conflict copy reports both errors and leaves the document untouched', async () => {
  const h = harness({ ids: ['copy-id'] });
  h.store.records.set('p1', {
    id: 'p1',
    name: 'hero',
    bytes: [9, 9],
    updatedAt: 5,
  });
  const copyFailure = new Error('copy quota');
  h.store.failProject = (call) => (call.id === 'copy-id' ? copyFailure : null);
  const doc = h.doc({ name: 'hero', projectId: 'p1', revision: 3, recordUpdatedAt: 4 });
  assert.equal(await h.coordinator.save(doc), false);
  assert.equal(h.store.calls.length, 2);
  assert.equal(h.store.records.get('p1').updatedAt, 5);
  assert.equal(h.store.records.has('copy-id'), false);
  assert.equal(doc.projectId, 'p1');
  assert.equal(doc.name, 'hero');
  assert.equal(doc.recordUpdatedAt, 4);
  assert.equal(doc.dirty, true);
  assert.deepEqual(doc.session.setProjectIds, []);
  assert.deepEqual(h.calls.errors, [copyFailure]);
  assert.equal(h.coordinator.status().status, 'error');
  assert.match(h.coordinator.status().error.message, /工程已在其他标签页修改/);
  assert.match(h.coordinator.status().error.message, /另存副本失败：copy quota/);
  assert.equal(h.coordinator.notice(), null);
  assert.equal(h.calls.remembered.length, 0);
  assert.equal(h.calls.conflict.length, 0);
  assert.equal(h.calls.pushed.length, 0);
});

test('snapshots obey the 10s throttle, force, project switches and failures', async () => {
  const h = harness();
  const doc = h.doc({ projectId: 'p1', revision: 1 });
  await h.coordinator.save(doc);
  assert.equal(h.store.snapshots.length, 1);

  doc.dirty = true;
  doc.session.bump();
  h.clock.t += 9_999;
  assert.equal(await h.coordinator.save(doc), true);
  assert.equal(h.store.snapshots.length, 1, 'snapshot inside the 10s window');

  doc.dirty = true;
  doc.session.bump();
  h.clock.t += 1;
  assert.equal(await h.coordinator.save(doc), true);
  assert.equal(h.store.snapshots.length, 2);

  h.clock.t += 100;
  assert.equal(await h.coordinator.save(doc, { force: true }), true);
  assert.equal(h.store.snapshots.length, 3, 'forced save always snapshots');

  const next = h.doc({ name: 'other', projectId: 'p2', revision: 1 });
  h.clock.t += 100;
  assert.equal(await h.coordinator.save(next), true);
  assert.equal(h.store.snapshots.length, 4, 'switching projects snapshots immediately');
  assert.equal(h.store.snapshots[3].projectId, 'p2');

  next.dirty = true;
  next.session.bump();
  h.clock.t += 20_000;
  const snapFailure = new Error('snap fail');
  h.store.failSnapshot = () => snapFailure;
  assert.equal(await h.coordinator.save(next), true);
  assert.equal(h.store.snapshots.length, 4);
  assert.deepEqual(h.calls.snapErrors, [snapFailure]);
  assert.equal(next.dirty, false);
  assert.equal(h.coordinator.status().status, 'saved');

  h.store.failSnapshot = null;
  next.dirty = true;
  next.session.bump();
  h.clock.t += 1;
  assert.equal(await h.coordinator.save(next), true);
  assert.equal(h.store.snapshots.length, 5, 'failed snapshot must not advance the throttle');

  next.dirty = true;
  next.session.bump();
  h.clock.t += 1;
  h.coordinator.resetSnapshotThrottle();
  assert.equal(await h.coordinator.save(next), true);
  assert.equal(h.store.snapshots.length, 6, 'resetSnapshotThrottle makes the next snapshot due');
});

test('autosave scheduling uses the 300ms trailing delay, 1s floor and cancel', async () => {
  const h = harness();
  const doc = h.doc({ projectId: 'p1', revision: 1 });
  h.currentDoc = doc;
  h.coordinator.schedule();
  assert.equal(h.flushTimers().length, 1);
  assert.equal(h.timers.at(-1).ms, 300);
  h.coordinator.schedule();
  assert.equal(h.flushTimers().length, 1, 'pending timer is coalesced');

  h.fireNextTimer();
  await h.coordinator.flush();
  assert.equal(h.store.calls.length, 1);
  assert.equal(doc.dirty, false);
  assert.equal(h.flushTimers().length, 0);
  assert.equal(h.clock.t, 1_000_000);

  h.coordinator.schedule();
  assert.equal(h.timers.at(-1).ms, 1000, 'a save that just started enforces the 1s floor');
  h.coordinator.cancelScheduled();
  assert.equal(h.flushTimers().length, 0);
  assert.equal(h.timers.at(-1).active, false);

  h.clock.t += 400;
  h.coordinator.schedule();
  assert.equal(h.timers.at(-1).ms, 600);
  h.coordinator.cancelScheduled();

  h.clock.t += 900;
  h.coordinator.schedule();
  assert.equal(h.timers.at(-1).ms, 300);
  h.coordinator.cancelScheduled();
});

test('holdNextForTest delays only the next save after entering saving status', async () => {
  const h = harness();
  const doc = h.doc();
  h.coordinator.holdNextForTest(800);
  assert.equal(await h.coordinator.save(doc), true);
  assert.deepEqual(h.calls.sleeps, [800]);
  assert.equal(h.calls.status[0].status, 'saving');
  assert.equal(await h.coordinator.save(doc, { force: true }), true);
  assert.deepEqual(h.calls.sleeps, [800]);

  h.coordinator.holdNextForTest(99_999);
  await h.coordinator.save(doc, { force: true });
  assert.deepEqual(h.calls.sleeps, [800, 5000]);
  h.coordinator.holdNextForTest('not-a-number');
  await h.coordinator.save(doc, { force: true });
  assert.deepEqual(h.calls.sleeps, [800, 5000]);
});

test('external status updates mirror through the same listener and flush resolves when idle', async () => {
  const h = harness();
  assert.equal(await h.coordinator.flush(), undefined);
  h.coordinator.setStatus({ status: 'idle', error: null });
  assert.equal(h.coordinator.status().status, 'idle');
  assert.deepEqual(h.calls.status.map((entry) => entry.status), ['idle']);
  h.coordinator.setStatus({ status: 'saved', error: null });
  assert.equal(h.coordinator.status().status, 'saved');
  assert.deepEqual(h.calls.status.map((entry) => entry.status), ['idle', 'saved']);
});
