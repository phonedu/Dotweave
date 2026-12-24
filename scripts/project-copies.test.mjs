import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildImportCopiesReport,
  importProjectCopies,
} from '../src/web/project-copies.js';

class FakeSession {
  constructor(bytes) {
    this.bytes = bytes;
    this.freed = false;
  }
  set_project_id(id) { this.projectId = id; }
  set_document_name(name) { this.name = name; }
  to_bytes() {
    return new TextEncoder().encode(`${this.projectId}:${this.name}:${new TextDecoder().decode(this.bytes)}`);
  }
  free() { this.freed = true; }
}

function harness({ existing = [], docs = 0, failCreate = new Set(), corrupt = new Set() } = {}) {
  const records = new Map(existing.map((record) => [record.id, record]));
  const ids = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'];
  const openDocuments = Array.from({ length: docs }, (_, index) => ({ projectId: `open-${index}`, name: `open-${index}` }));
  const active = { projectId: null };
  const sessions = [];
  const reports = [];
  const toasts = [];
  const recents = [];
  const opened = [];
  const deps = {
    createSession: (bytes) => {
      if (corrupt.has(new TextDecoder().decode(bytes))) throw new Error('打开失败：bad project');
      const session = new FakeSession(bytes);
      sessions.push(session);
      return session;
    },
    createProjectId: () => ids.shift(),
    createProject: async (id, name, bytes) => {
      assert.equal(records.has(id), false, 'copy import must not overwrite an existing record');
      if (failCreate.has(name)) throw new Error('quota exceeded');
      records.set(id, { id, name, bytes });
      return records.get(id);
    },
    markRecentProject: (id) => recents.push(id),
    openDocuments: () => openDocuments,
    maxDocs: 6,
    openStoredProject: (id) => {
      opened.push(id);
      if (openDocuments.length < deps.maxDocs) {
        active.projectId = id;
        openDocuments.push({ projectId: id, name: records.get(id)?.name });
      }
    },
    activeDocument: () => active,
    warn: () => {},
    showReport: async (title, hint, lines) => { reports.push({ title, hint, lines }); },
    toast: (text) => toasts.push(text),
  };
  return { records, openDocuments, sessions, reports, toasts, recents, opened, deps };
}

test('copy import assigns fresh ids, copies bytes and leaves existing records untouched', async () => {
  const original = { id: 'existing-1', name: '原工程', bytes: new Uint8Array([9]) };
  const h = harness({ existing: [original] });
  const sourceA = new TextEncoder().encode('a');
  const sourceB = new TextEncoder().encode('b');
  const result = await importProjectCopies([
    { name: 'A', label: 'dir/A.pxproj', bytes: sourceA },
    { name: 'B', label: 'dir/B.pxproj', bytes: sourceB },
  ], { title: '备份导入结果', sourceLabel: '备份', sourceKind: ' ZIP' }, h.deps);

  assert.deepEqual(result.imported.map((item) => item.id), [
    '00000000-0000-4000-8000-000000000001',
    '00000000-0000-4000-8000-000000000002',
  ]);
  assert.equal(result.failed.length, 0);
  assert.deepEqual(h.records.get('existing-1'), original, 'existing record must stay byte-identical');
  assert.equal(h.records.size, 3);
  assert.equal(new TextDecoder().decode(h.records.get(result.imported[0].id).bytes),
    '00000000-0000-4000-8000-000000000001:A:a');
  assert.deepEqual(h.sessions.map((session) => session.freed), [true, true]);
  assert.deepEqual(h.recents, result.imported.map((item) => item.id));
  assert.deepEqual(h.opened, [result.imported[0].id], 'only the first imported copy is opened');
  assert.equal(result.opened, 'A');
  assert.match(result.hint, /已从备份导入 2 个工程；已打开「A」/);
  assert.match(result.hint, /复制到本机工程库，删除来源 ZIP不影响/);
  assert.deepEqual(h.toasts, ['已导入 2 个工程']);
  assert.equal(h.reports.length, 1);
  assert.deepEqual(h.reports[0].lines, ['已导入：dir/A.pxproj', '已导入：dir/B.pxproj']);
});

test('a corrupt item is reported and never hides successful copies', async () => {
  const h = harness({ corrupt: new Set(['bad']) });
  const result = await importProjectCopies([
    { name: 'broken', label: 'broken.pxproj', bytes: new TextEncoder().encode('bad') },
    { name: 'good', label: 'good.pxproj', bytes: new TextEncoder().encode('ok') },
  ], { title: '文件夹导入结果', sourceLabel: '文件夹', sourceKind: '文件夹' }, h.deps);

  assert.equal(result.imported.length, 1);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].label, 'broken.pxproj');
  assert.match(result.failed[0].error, /打开失败/);
  assert.equal(h.records.size, 1);
  assert.equal(h.records.get(result.imported[0].id).name, 'good');
  assert.equal(result.opened, 'good');
  assert.match(result.hint, /已从文件夹导入 1 个工程，1 个失败；已打开「good」/);
  assert.deepEqual(h.recents, [result.imported[0].id], 'failed items must not be marked recent');
  assert.deepEqual(h.toasts, ['已导入 1/2 个工程']);
  assert.deepEqual(h.reports[0].lines, [
    '已导入：good.pxproj',
    '失败：broken.pxproj（打开失败：bad project）',
  ]);
});

test('a failed library write is surfaced as a failure and frees the session', async () => {
  const h = harness({ failCreate: new Set(['quota']) });
  const result = await importProjectCopies([
    { name: 'quota', label: 'quota.pxproj', bytes: new TextEncoder().encode('a') },
  ], { title: '备份导入结果', sourceLabel: '备份', sourceKind: ' ZIP' }, h.deps);

  assert.equal(result.imported.length, 0);
  assert.equal(result.failed.length, 1);
  assert.match(result.failed[0].error, /quota exceeded/);
  assert.match(result.hint, /^没有工程导入成功（1 个失败）。$/);
  assert.deepEqual(h.toasts, ['已导入 0/1 个工程']);
  assert.equal(h.opened.length, 0, 'nothing to open when no record was saved');
  assert.equal(h.sessions[0].freed, true);
  assert.equal(h.records.size, 0);
});

test('tab cap imports every record but opens none and says so in the report', async () => {
  const h = harness({ docs: 6 });
  const result = await importProjectCopies([
    { name: 'A', label: 'A', bytes: new TextEncoder().encode('a') },
  ], { title: '备份导入结果', sourceLabel: '备份', sourceKind: ' ZIP' }, h.deps);

  assert.equal(result.imported.length, 1);
  assert.equal(result.opened, null);
  assert.equal(h.opened.length, 0, 'must not attempt to exceed the tab cap');
  assert.equal(h.records.size, 1);
  assert.doesNotMatch(result.hint, /已打开/);
  assert.match(result.hint, /复制到本机工程库/);
});

test('empty and nameless inputs keep safe fallback labels and no-open behavior', async () => {
  const h = harness();
  const empty = await importProjectCopies(null, {
    title: '备份导入结果',
    sourceLabel: '备份',
    sourceKind: ' ZIP',
  }, h.deps);
  assert.equal(empty.imported.length, 0);
  assert.equal(empty.hint, '没有工程导入成功（0 个失败）。');
  assert.equal(h.opened.length, 0);
  assert.deepEqual(h.reports[0].lines, []);

  const nameless = await importProjectCopies([
    { bytes: new TextEncoder().encode('x') },
  ], { title: '备份导入结果', sourceLabel: '备份', sourceKind: ' ZIP' }, h.deps);
  assert.equal(nameless.imported[0].name, 'Untitled');
  assert.equal(nameless.imported[0].label, '未命名');
  assert.equal(h.records.get(nameless.imported[0].id).name, 'Untitled');
});

test('report copy for folder imports names the source type and failure count', () => {
  const report = buildImportCopiesReport(
    [{ label: 'nested/a.pxproj' }],
    [{ label: 'b.pxproj', error: 'bad' }],
    { sourceLabel: '文件夹', sourceKind: '文件夹', total: 2 },
  );
  assert.equal(report.toastText, '已导入 1/2 个工程');
  assert.deepEqual(report.lines, ['已导入：nested/a.pxproj', '失败：b.pxproj（bad）']);
  assert.match(report.hint, /删除来源文件夹不影响/);
  const empty = buildImportCopiesReport([], [], { sourceLabel: '备份', sourceKind: ' ZIP', total: 0 });
  assert.equal(empty.hint, '没有工程导入成功（0 个失败）。');
  assert.equal(empty.toastText, '已导入 0 个工程');
});
