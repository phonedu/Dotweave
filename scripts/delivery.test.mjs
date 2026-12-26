import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DELIVERY_FORMAT,
  DELIVERY_KIND,
  DELIVERY_VERSION,
  buildDeliveryLicense,
  buildDeliveryManifest,
  buildDeliveryReadme,
  deliveryAuthor,
  deliveryFileList,
  deliveryPackageName,
} from '../src/web/delivery.js';

const AUTHOR = {
  name: '沈城',
  handle: '@shencheng',
  homepage: 'https://example.test/shen',
  license: 'CC BY 4.0',
  copyright: '© 2026 沈城',
  signature: 'data:image/png;base64,secret-signature',
};

test('delivery package name uses safe base name and delivery suffix', () => {
  assert.equal(deliveryPackageName(' 星点 小鸟.png '), '星点 小鸟-delivery.zip');
  assert.equal(deliveryPackageName('a/b:c'), 'a_b_c-delivery.zip');
  assert.equal(deliveryPackageName('', 'hero'), 'hero-delivery.zip');
  assert.equal(deliveryPackageName('   '), 'pixweft-delivery.zip');
});

test('delivery file list trims, drops empties and deduplicates in order', () => {
  assert.deepEqual(
    deliveryFileList([' hero@1x.png ', 'README.md', '', 'hero@1x.png', 'LICENSE.txt']),
    ['hero@1x.png', 'README.md', 'LICENSE.txt']
  );
  assert.deepEqual(deliveryFileList([]), []);
});

test('delivery author keeps only public attribution fields', () => {
  assert.deepEqual(deliveryAuthor(AUTHOR), {
    name: '沈城',
    handle: '@shencheng',
    homepage: 'https://example.test/shen',
    license: 'CC BY 4.0',
    copyright: '© 2026 沈城',
  });
  assert.deepEqual(deliveryAuthor(null), {
    name: '', handle: '', homepage: '', license: '', copyright: '',
  });
});

test('license states declared license or falls back to all rights reserved', () => {
  const declared = buildDeliveryLicense({
    projectName: '星点',
    author: AUTHOR,
    exportedAt: Date.UTC(2026, 11, 26),
  });
  assert.match(declared, /星点 — 素材许可与版权声明/);
  assert.match(declared, /作者：沈城/);
  assert.match(declared, /账号\/标识：@shencheng/);
  assert.match(declared, /主页：https:\/\/example\.test\/shen/);
  assert.match(declared, /版权：© 2026 沈城/);
  assert.match(declared, /素材许可：CC BY 4\.0/);
  assert.doesNotMatch(declared, /secret-signature|data:image/);

  const fallback = buildDeliveryLicense({
    projectName: '未命名',
    author: { name: '作者甲' },
    exportedAt: Date.UTC(2026, 11, 26),
  });
  assert.match(fallback, /版权：© 2026 作者甲/);
  assert.match(fallback, /素材许可：未声明/);
  assert.match(fallback, /保留所有权利/);

  const empty = buildDeliveryLicense({
    projectName: '',
    author: {},
    exportedAt: Date.UTC(2026, 11, 26),
  });
  assert.match(empty, /未命名工程/);
  assert.match(empty, /作者：未署名/);
  assert.match(empty, /© 2026 未命名工程/);
  assert.match(empty, /保留所有权利/);
});

test('readme lists files, explains editable project and export limits, and trace status', () => {
  const files = [
    { name: 'hero.pxproj', kind: 'project' },
    { name: 'hero@2x.png', kind: 'image' },
    { name: 'hero.png', kind: 'sheet' },
    { name: 'hero.json', kind: 'sheet-metadata' },
    { name: 'LICENSE.txt', kind: 'license' },
    { name: 'README.md', kind: 'readme' },
  ];
  const readme = buildDeliveryReadme({
    projectName: '星点',
    exportedAt: Date.UTC(2026, 11, 26, 8, 30),
    preset: 'archive',
    author: AUTHOR,
    files,
    traceOn: false,
  });
  assert.match(readme, /# 星点 交付档案/);
  assert.match(readme, /预设：归档（archive）/);
  assert.match(readme, /- `hero\.pxproj` — 可编辑工程源文件/);
  assert.match(readme, /- `hero@2x\.png` — 导出图像/);
  assert.match(readme, /- `hero\.json` — 精灵表 JSON/);
  assert.match(readme, /- `manifest\.json` — 机器可读交付清单/);
  assert.match(readme, /.pxproj.*唯一能还原工程的源文件/);
  assert.match(readme, /修改导出物不会自动反写工程/);
  assert.match(readme, /本次导出未嵌入追踪 ID/);
  assert.doesNotMatch(readme, /secret-signature|data:image/);

  const traced = buildDeliveryReadme({
    projectName: '星点',
    exportedAt: Date.UTC(2026, 11, 26),
    preset: 'trace',
    author: {
      name: '沈城',
      license: 'CC BY 4.0',
      copyright: '© 2026 沈城',
    },
    files,
    traceOn: true,
    traceId: 'pxf-test-trace',
  });
  assert.match(traced, /本次导出嵌入了追踪 ID：`pxf-test-trace`/);
  assert.match(traced, /接收方备注只保存在导出者本机台账，不随交付档案附带/);
  assert.doesNotMatch(traced, /本次导出未嵌入追踪 ID/);

  const anonymous = buildDeliveryReadme({
    projectName: '',
    exportedAt: Date.UTC(2026, 11, 26),
    preset: 'unknown',
    author: {},
    files: [],
  });
  assert.match(anonymous, /# 未命名工程 交付档案/);
  assert.match(anonymous, /预设：交付（deliver）/);
  assert.match(anonymous, /作者：未填写作者档案/);
  assert.match(anonymous, /素材许可：未声明/);
});

test('manifest records project, public author, export parameters and file hashes', () => {
  const longSha = 'ABCDEF'.repeat(10) + '1234';
  const manifest = buildDeliveryManifest({
    exportedAt: 1798270000000,
    project: {
      id: 'p-1',
      name: '星点',
      width: 32,
      height: 32,
      frameCount: 2,
      file: '星点.pxproj',
    },
    author: AUTHOR,
    exportInfo: {
      format: 'sheet',
      preset: 'archive',
      scale: 2,
      range: 'all',
      background: 'transparent',
      frameCount: 2,
      frames: [0, 1],
      loop: true,
      metadata: true,
      watermark: false,
      trace: true,
      traceId: 'pxf-trace',
      sheet: {
        preset: 'aseprite-hash',
        columns: 2,
        spacing: 1,
        margin: 0,
        padding: 2,
        extrude: 1,
        template: '{name}_{index}',
      },
    },
    files: [
      { name: '星点.pxproj', kind: 'project', bytes: 123, sha256: 'AA'.repeat(32) },
      { name: '星点.png', kind: 'sheet', bytes: 456, sha256: 'BB'.repeat(32) },
      { name: '星点.pxproj', kind: 'duplicate', bytes: 999, sha256: 'CC'.repeat(32) },
      { name: 'README.md', kind: 'readme', bytes: 78, sha256: longSha },
    ],
  });
  assert.equal(manifest.format, DELIVERY_FORMAT);
  assert.equal(manifest.version, DELIVERY_VERSION);
  assert.equal(manifest.kind, DELIVERY_KIND);
  assert.equal(manifest.exportedAt, 1798270000000);
  assert.deepEqual(manifest.project, {
    id: 'p-1',
    name: '星点',
    width: 32,
    height: 32,
    frameCount: 2,
    file: '星点.pxproj',
  });
  assert.deepEqual(manifest.author, {
    name: '沈城',
    handle: '@shencheng',
    homepage: 'https://example.test/shen',
    license: 'CC BY 4.0',
    copyright: '© 2026 沈城',
  });
  assert.equal(manifest.author.signature, undefined);
  assert.equal(manifest.export.format, 'sheet');
  assert.equal(manifest.export.preset, 'archive');
  assert.equal(manifest.export.background, 'transparent');
  assert.equal(manifest.export.frameCount, 2);
  assert.deepEqual(manifest.export.frames, [0, 1]);
  assert.equal(manifest.export.loop, true);
  assert.equal(manifest.export.metadata, true);
  assert.equal(manifest.export.watermark, false);
  assert.equal(manifest.export.trace, true);
  assert.equal(manifest.export.traceId, 'pxf-trace');
  assert.deepEqual(manifest.export.sheet, {
    preset: 'aseprite-hash',
    columns: 2,
    spacing: 1,
    margin: 0,
    padding: 2,
    extrude: 1,
    template: '{name}_{index}',
  });
  assert.deepEqual(manifest.files, [
    { name: '星点.pxproj', kind: 'project', bytes: 123, sha256: 'aa'.repeat(32) },
    { name: '星点.png', kind: 'sheet', bytes: 456, sha256: 'bb'.repeat(32) },
    { name: 'README.md', kind: 'readme', bytes: 78, sha256: longSha.toLowerCase().slice(0, 64) },
  ]);
});

test('manifest omits trace id unless traced and normalizes missing fields', () => {
  const manifest = buildDeliveryManifest({
    exportedAt: 'not-a-number',
    project: {},
    author: {},
    exportInfo: {
      format: 'png',
      scale: -2,
      frameCount: 0,
      metadata: 1,
      trace: false,
      traceId: 'should-not-leak',
      sheet: null,
    },
    files: [],
  });
  assert.equal(typeof manifest.exportedAt, 'number');
  assert.equal(manifest.project.name, '未命名工程');
  assert.equal(manifest.project.width, 1);
  assert.equal(manifest.project.height, 1);
  assert.equal(manifest.project.frameCount, 1);
  assert.equal(manifest.export.format, 'png');
  assert.equal(manifest.export.preset, 'deliver');
  assert.equal(manifest.export.scale, 1);
  assert.equal(manifest.export.background, 'transparent');
  assert.equal(manifest.export.frameCount, 1);
  assert.equal(manifest.export.metadata, true);
  assert.equal(manifest.export.trace, false);
  assert.equal(manifest.export.traceId, undefined);
  assert.equal(manifest.export.sheet, undefined);
  assert.deepEqual(manifest.files, []);
});