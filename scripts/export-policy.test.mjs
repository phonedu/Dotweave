import test from 'node:test';
import assert from 'node:assert/strict';

import {
  EXPORT_FORMATS,
  EXPORT_PRESETS,
  EXPORT_RANGES,
  exportFileNames,
  exportFrameIndices,
  exportTraceError,
  safeBaseName,
  spriteSheetSize,
} from '../src/web/export-policy.js';

test('export base names clean extensions, illegal characters, whitespace and empty names', () => {
  assert.equal(safeBaseName('  hero.pxproj'), 'hero');
  assert.equal(safeBaseName('a/b\\c:d*e?f"g<h>i|j'), 'a_b_c_d_e_f_g_h_i_j');
  assert.equal(safeBaseName('  星点 小鸟\t.png'), '星点 小鸟');
  assert.equal(safeBaseName('', 'project'), 'project');
  assert.equal(safeBaseName('   ', 'fallback'), 'fallback');
});

test('export frame ranges cover current, all and tag slices in document order', () => {
  const frames = [{ id: 'f0' }, { id: 'f1' }, { id: 'f2' }, { id: 'f3' }];
  const tags = [
    { id: 't-forward', from: 'f1', to: 'f3' },
    { id: 't-reverse', from: 'f3', to: 'f0' },
    { id: 't-missing', from: 'gone', to: 'f2' },
  ];
  assert.deepEqual(
    exportFrameIndices({ frames, tags, range: 'current', activeFrame: 2, tagId: 't-forward' }),
    [2]
  );
  assert.deepEqual(exportFrameIndices({ frames, tags, range: 'all' }), [0, 1, 2, 3]);
  assert.deepEqual(
    exportFrameIndices({ frames, tags, range: 'tag', activeFrame: 2, tagId: 't-forward' }),
    [1, 2, 3]
  );
  assert.deepEqual(
    exportFrameIndices({ frames, tags, range: 'tag', activeFrame: 2, tagId: 't-reverse' }),
    [0, 1, 2, 3]
  );
  assert.deepEqual(
    exportFrameIndices({ frames, tags, range: 'tag', activeFrame: 2, tagId: 't-missing' }),
    [2]
  );
  assert.deepEqual(
    exportFrameIndices({ frames, tags, range: 'tag', activeFrame: 1, tagId: 'unknown' }),
    [1]
  );
  assert.deepEqual(
    exportFrameIndices({ frames, tags: null, range: 'tag', activeFrame: 2, tagId: 't-forward' }),
    [2],
    'malformed tags must fall back to the active frame'
  );
  assert.deepEqual(
    exportFrameIndices({ frames, tags: { id: 't-forward' }, range: 'tag', activeFrame: 2, tagId: 't-forward' }),
    [2]
  );
  assert.deepEqual(
    exportFrameIndices({ frames, tags, range: 'legacy-unknown', activeFrame: 2, tagId: 't-forward' }),
    [1, 2, 3],
    'non-current/all ranges keep the old tag lookup behavior'
  );
  assert.deepEqual(
    exportFrameIndices({ frames, tags, range: 'legacy-unknown', activeFrame: 2, tagId: 'unknown' }),
    [2]
  );
  assert.deepEqual(exportFrameIndices(), [0]);
});

test('sprite sheet geometry clamps columns and applies scale, spacing and margin', () => {
  assert.deepEqual(
    spriteSheetSize({ width: 16, height: 8, count: 4, scale: 2, columns: 2, spacing: 3, margin: 1 }),
    { columns: 2, rows: 2, width: 2 + 2 * 32 + 3, height: 2 + 2 * 16 + 3 }
  );
  assert.deepEqual(
    spriteSheetSize({ width: 10, height: 10, count: 3, columns: 99, spacing: 0, margin: 0 }),
    { columns: 3, rows: 1, width: 30, height: 10 }
  );
  assert.deepEqual(
    spriteSheetSize({ width: 10, height: 10, count: 2, columns: 0, spacing: -5, margin: -1 }),
    { columns: 1, rows: 2, width: 10, height: 20 }
  );
  assert.deepEqual(
    spriteSheetSize({ width: 10, height: 10, count: 2, columns: 'bad', spacing: 'bad', margin: 'bad' }),
    { columns: 1, rows: 2, width: 10, height: 20 }
  );
});

test('export file names cover every format and its companion JSON', () => {
  assert.deepEqual(EXPORT_FORMATS, ['png', 'gif', 'apng', 'sheet']);
  assert.deepEqual(EXPORT_RANGES, ['current', 'all', 'tag']);
  assert.deepEqual(exportFileNames('png', 'hero', 2), ['hero@2x.png']);
  assert.deepEqual(exportFileNames('png', 'hero'), ['hero@1x.png']);
  assert.deepEqual(exportFileNames('gif', 'hero', 2), ['hero.gif']);
  assert.deepEqual(exportFileNames('apng', 'hero', 2), ['hero.apng']);
  assert.deepEqual(exportFileNames('sheet', 'hero', 2), ['hero.png', 'hero.json']);
  assert.deepEqual(exportFileNames('unknown', 'hero', 2), []);
});

test('trace export rejects GIF and document backgrounds before writing files', () => {
  assert.equal(exportTraceError({ traceOn: false, format: 'gif', backgroundDocument: true }), null);
  assert.match(
    exportTraceError({ traceOn: true, format: 'gif', backgroundDocument: false }),
    /GIF 不支持追踪 ID/
  );
  assert.match(
    exportTraceError({ traceOn: true, format: 'png', backgroundDocument: true }),
    /需要透明背景/
  );
  assert.equal(
    exportTraceError({ traceOn: true, format: 'sheet', backgroundDocument: false }),
    null
  );
  assert.deepEqual(EXPORT_PRESETS, {
    publish: { watermark: true, metadata: true, trace: false },
    deliver: { watermark: false, metadata: true, trace: false },
    trace: { watermark: false, metadata: true, trace: true },
    archive: { watermark: false, metadata: true, trace: false },
  });
});
