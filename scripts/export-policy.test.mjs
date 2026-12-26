import test from 'node:test';
import assert from 'node:assert/strict';

import {
  EXPORT_FORMATS,
  EXPORT_PRESETS,
  EXPORT_RANGES,
  SHEET_PRESETS,
  exportFileNames,
  exportFrameIndices,
  exportTraceError,
  safeBaseName,
  sheetPresetDefaults,
  spriteSheetError,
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
  assert.deepEqual(
    spriteSheetSize({
      width: 16,
      height: 8,
      count: 3,
      scale: 2,
      columns: 2,
      spacing: 1,
      margin: 2,
      padding: 2,
    }),
    { columns: 2, rows: 2, width: 4 + 2 * 36 + 1, height: 4 + 2 * 20 + 1 }
  );
});

test('sprite sheet presets carry layout defaults and reject invalid layout/template', () => {
  assert.deepEqual(Object.keys(SHEET_PRESETS), ['generic', 'aseprite-hash', 'aseprite-array']);
  assert.deepEqual(sheetPresetDefaults('generic'), SHEET_PRESETS.generic);
  assert.equal(sheetPresetDefaults('unknown'), SHEET_PRESETS.generic);
  assert.equal(SHEET_PRESETS.generic.padding, 0);
  assert.equal(SHEET_PRESETS.generic.extrude, 0);
  assert.equal(SHEET_PRESETS['aseprite-hash'].padding, 2);
  assert.equal(SHEET_PRESETS['aseprite-hash'].extrude, 1);
  assert.equal(SHEET_PRESETS['aseprite-array'].padding, 2);
  assert.equal(sheetPresetDefaults('aseprite-hash').template, '{name}_{index}');
  assert.equal(spriteSheetError({ count: 1, padding: 0, extrude: 0, template: '{name}' }), null);
  assert.match(spriteSheetError({ count: 2, padding: 1, extrude: 2 }), /外扩/);
  assert.match(spriteSheetError({ count: 2, template: '{name}' }), /index/);
  assert.equal(spriteSheetError({ count: 2, template: '{name}_{index1}' }), null);
  assert.equal(spriteSheetError({ count: 2, template: '' }), null);
  assert.match(spriteSheetError({ count: 2, template: 'x'.repeat(121) }), /120/);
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
    publish: { watermark: true, metadata: true, trace: false, package: false },
    deliver: { watermark: false, metadata: true, trace: false, package: false },
    trace: { watermark: false, metadata: true, trace: true, package: false },
    archive: { watermark: false, metadata: true, trace: false, package: true },
  });
});
