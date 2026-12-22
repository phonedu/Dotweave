import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  createProjectUuid,
  formatAsepriteError,
  formatAsepriteLossItem,
  importAsepriteProject,
  sanitizeAsepriteProjectName,
  uniqueProjectName,
} from '../src/web/aseprite-persistence.js';

class FakeSession {
  constructor(report) {
    this.report = report;
    this.name = null;
    this.projectId = null;
  }
  import_loss_report_json() { return JSON.stringify(this.report); }
  set_document_name(name) { this.name = name; }
  set_project_id(id) { this.projectId = id; }
  to_bytes() { return new TextEncoder().encode(`${this.projectId}:${this.name}`); }
  free() { this.freed = true; }
}

function harness() {
  const sourceBytes = new Uint8Array([9, 9, 9]);
  const records = new Map([
    ['source-id', { id: 'source-id', name: '源工程', bytes: sourceBytes, updatedAt: 7 }],
  ]);
  const current = { projectId: 'source-id', name: '源工程', hash: 'unchanged' };
  const openDocuments = [current];
  const ids = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'];
  const sessions = [];
  const report = {
    sourceFormat: 'aseprite',
    items: [{ code: 'blend-mode-mapped', severity: 'warning', message: 'mapped', count: 2 }],
  };
  return {
    records,
    current,
    openDocuments,
    sourceBytes,
    report,
    sessions,
    deps: {
      listProjects: async () => [...records.values()],
      openDocuments: () => openDocuments,
      createSession: () => {
        const session = new FakeSession(report);
        sessions.push(session);
        return session;
      },
      createProjectId: () => ids.shift(),
      createProject: async (id, name, bytes) => {
        assert.equal(records.has(id), false, 'new import must not overwrite a record');
        records.set(id, { id, name, bytes, updatedAt: records.size + 10 });
        return records.get(id).updatedAt;
      },
      removeProject: async (id) => records.delete(id),
      openSession: (session, metadata) => {
        const doc = { session, ...metadata };
        openDocuments.push(doc);
        return doc;
      },
    },
  };
}

test('aseprite import twice creates records and tabs with fresh UUID identities', async () => {
  const h = harness();
  const first = await importAsepriteProject(new Uint8Array([1]), ' hero?.aseprite ', h.deps);
  const second = await importAsepriteProject(new Uint8Array([1]), ' hero?.aseprite ', h.deps);

  assert.notEqual(first.projectId, second.projectId);
  assert.match(first.projectId, /^[0-9a-f-]{36}$/);
  assert.equal(h.records.size, 3);
  assert.equal(h.openDocuments.length, 3);
  assert.equal(first.name, 'hero_');
  assert.equal(second.name, 'hero_ 2');
  assert.equal(new TextDecoder().decode(h.records.get(first.projectId).bytes), `${first.projectId}:hero_`);
});

test('aseprite import preserves the source record/current document and passes loss report through', async () => {
  const h = harness();
  const sourceBefore = { ...h.records.get('source-id'), bytes: [...h.sourceBytes] };
  const result = await importAsepriteProject(new Uint8Array([1]), 'loss.aseprite', h.deps);

  assert.deepEqual(
    { ...h.records.get('source-id'), bytes: [...h.records.get('source-id').bytes] },
    sourceBefore,
  );
  assert.equal(h.openDocuments[0], h.current);
  assert.deepEqual(h.current, { projectId: 'source-id', name: '源工程', hash: 'unchanged' });
  assert.deepEqual(result.lossReport, h.report);
  assert.notEqual(result.lossReport, h.report, 'caller receives parsed JSON, not mutable wasm state');
});

test('aseprite names are cleaned, limited to 60 code points and uniquely suffixed', () => {
  const long = `  bad\\/:*?\"<>|\u0000  ${'🌙'.repeat(80)}.aseprite  `;
  const clean = sanitizeAsepriteProjectName(long);
  assert.ok([...clean].length <= 60);
  assert.ok(new TextEncoder().encode(clean).length <= 200);
  assert.equal(/[\\/:*?"<>|\u0000-\u001f]/.test(clean), false);
  const unique = uniqueProjectName(clean, [clean]);
  assert.ok(unique.endsWith(' 2'));
  assert.ok([...unique].length <= 60);
  assert.ok(new TextEncoder().encode(unique).length <= 200);
});

test('decode/report failure causes no record or tab side effects', async () => {
  const h = harness();
  h.deps.createSession = () => { throw new Error('aseprite error (invalid-magic): bad file'); };
  await assert.rejects(
    () => importAsepriteProject(new Uint8Array([0]), 'bad.aseprite', h.deps),
    /invalid-magic/,
  );
  assert.equal(h.records.size, 1);
  assert.equal(h.openDocuments.length, 1);
  assert.equal(h.openDocuments[0], h.current);
});

test('tab adoption failure rolls back the newly saved record', async () => {
  const h = harness();
  h.deps.openSession = () => { throw new Error('tab failed'); };
  await assert.rejects(
    () => importAsepriteProject(new Uint8Array([1]), 'rollback.aseprite', h.deps),
    /tab failed/,
  );
  assert.equal(h.records.size, 1);
  assert.equal(h.records.has('source-id'), true);
  assert.equal(h.openDocuments.length, 1);
});

test('aseprite import rejects invalid loss report and frees the session', async () => {
  const h = harness();
  h.deps.createSession = () => {
    const session = new FakeSession({ sourceFormat: 'png', items: [] });
    h.sessions.push(session);
    return session;
  };
  await assert.rejects(
    () => importAsepriteProject(new Uint8Array([1]), 'bad-report.aseprite', h.deps),
    /loss report/,
  );
  assert.equal(h.records.size, 1);
  assert.equal(h.openDocuments.length, 1);
  assert.equal(h.sessions[0].freed, true);
});

test('aseprite import retries a conflicting project id and cleans up on tab failure', async () => {
  const h = harness();
  const chain = ['00000000-0000-4000-8000-0000000000a1', '00000000-0000-4000-8000-0000000000a2'];
  h.deps.createProjectId = () => chain.shift();
  let calls = 0;
  const realCreate = h.deps.createProject;
  h.deps.createProject = async (id, name, bytes) => {
    calls += 1;
    if (calls === 1) {
      const error = new Error('工程 id 已存在，未覆盖原记录');
      error.conflict = true;
      throw error;
    }
    return realCreate(id, name, bytes);
  };
  const result = await importAsepriteProject(new Uint8Array([1]), 'conflict.aseprite', h.deps);
  assert.equal(result.projectId, '00000000-0000-4000-8000-0000000000a2');
  assert.equal(h.records.has(result.projectId), true);
  assert.equal(h.records.size, 2);

  const h2 = harness();
  h2.deps.openSession = () => { throw new Error('tab failed'); };
  let cleanupCalls = 0;
  h2.deps.removeProject = async () => {
    cleanupCalls += 1;
    throw new Error('cleanup failed');
  };
  await assert.rejects(
    () => importAsepriteProject(new Uint8Array([1]), 'cleanup.aseprite', h2.deps),
    (error) => /tab failed/.test(error.message) && /cleanup failed/.test(error.cleanupError?.message || ''),
  );
  assert.equal(cleanupCalls, 1);
});

test('aseprite name sanitization handles empty names and uuid fallback stays valid', () => {
  assert.equal(sanitizeAsepriteProjectName(''), 'import');
  assert.equal(sanitizeAsepriteProjectName(' .aseprite '), 'import');
  assert.equal(sanitizeAsepriteProjectName('...'), 'import');
  const fakeCrypto = {
    getRandomValues(bytes) {
      for (let i = 0; i < bytes.length; i += 1) bytes[i] = i;
      return bytes;
    },
  };
  const id = createProjectUuid(fakeCrypto);
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('aseprite loss items use localized copy, counts and report fallback', () => {
  assert.equal(
    formatAsepriteLossItem({ code: 'indexed-to-rgba', severity: 'info', message: 'Indexed.' }),
    '提示：索引色像素已按文件调色板转换为 RGBA8。',
  );
  assert.equal(
    formatAsepriteLossItem({ code: 'tilemap-layer-dropped', severity: 'warning', message: 'Dropped.', count: 3 }),
    '警告：tilemap 图层（及其 Cel）已丢弃（3 处）。',
  );
  assert.equal(
    formatAsepriteLossItem({ code: 'future-code', severity: 'warning', message: 'Future loss.' }),
    '警告：Future loss.',
  );
});

test('aseprite errors map known codes to readable Chinese and keep unknown detail', () => {
  assert.equal(
    formatAsepriteError(new Error('aseprite error (invalid-magic): header magic mismatch')),
    '不是有效的 .aseprite 文件（invalid-magic）',
  );
  assert.equal(
    formatAsepriteError('aseprite error (no-usable-layers): only group layers'),
    '没有可导入的图层（tilemap 与参考图层不会导入）（no-usable-layers）',
  );
  assert.equal(
    formatAsepriteError('aseprite error (future-code): future detail'),
    'future detail（future-code）',
  );
  assert.equal(formatAsepriteError(new Error('保存失败，已取消导入')), '保存失败，已取消导入');
});

test('every ADR-068 loss code has localized Chinese copy', () => {
  const codes = [
    'indexed-to-rgba', 'grayscale-to-rgba', 'palette-truncated', 'palette-entry-name-dropped',
    'layer-background-flag-ignored', 'blend-mode-mapped', 'cel-opacity-baked', 'cel-z-index-ignored',
    'cel-extra-ignored', 'linked-cel-unresolved', 'tilemap-layer-dropped', 'reference-layer-dropped',
    'slice-ignored', 'user-data-ignored', 'external-files-ignored', 'mask-ignored',
    'tag-repeat-ignored', 'tag-range-clamped', 'frame-duration-clamped', 'frame-duration-defaulted',
    'color-profile-ignored', 'unknown-chunk-ignored', 'tileset-ignored', 'cel-opacity-ignored',
    'layer-opacity-ignored',
  ];
  for (const code of codes) {
    const text = formatAsepriteLossItem({ code, severity: 'warning', message: 'RAW_MESSAGE' });
    assert.ok(!text.includes('RAW_MESSAGE'), `${code} fell back to the English report message`);
    assert.ok(/^警告：.+。$/.test(text), `${code} produced malformed copy: ${text}`);
  }
});

test('every parser/mapping error code has localized Chinese copy', () => {
  const codes = [
    'truncated-header', 'invalid-magic', 'invalid-canvas', 'canvas-too-large', 'unsupported-depth',
    'no-frames', 'too-many-frames', 'invalid-frame-magic', 'invalid-frame-size', 'truncated-frame',
    'chunk-out-of-bounds', 'truncated-chunk', 'too-many-chunks', 'too-many-layers', 'too-many-cels',
    'invalid-string', 'invalid-cel', 'invalid-zlib', 'decoded-pixels-too-large', 'cel-too-large',
    'invalid-palette', 'palette-too-large', 'invalid-tags', 'invalid-layer-hierarchy',
    'unsupported-layer-type', 'missing-palette-entry', 'no-usable-layers', 'invalid-document',
    'group-depth-exceeded', 'duplicate-cel', 'frame-size-mismatch', 'trailing-bytes',
    'decompressed-size-mismatch', 'input-too-large',
  ];
  const manifest = JSON.parse(readFileSync(new URL(
    '../src/crates/pixel-io/tests/fixtures/aseprite/manifest.json',
    import.meta.url,
  ), 'utf8'));
  const fixtureCodes = manifest.malformed.map((entry) => entry.expectedError);
  for (const code of new Set([...codes, ...fixtureCodes])) {
    const text = formatAsepriteError(`aseprite error (${code}): RAW_DETAIL`);
    assert.ok(!text.includes('RAW_DETAIL'), `${code} fell back to raw detail: ${text}`);
    assert.ok(text.endsWith(`（${code}）`), `${code} lost its stable code: ${text}`);
  }
});
