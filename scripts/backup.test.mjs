import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BACKUP_FORMAT,
  BACKUP_KIND,
  BACKUP_VERSION,
  isBackupArchive,
  isZipBytes,
  parseBackupArchive,
} from '../src/web/backup.js';
import { readStoredZip, storeZip } from '../src/web/zip.js';

const enc = (text) => new TextEncoder().encode(text);
const dec = (bytes) => new TextDecoder().decode(bytes);

function projectZip(name, bytes = name) {
  return storeZip([{ name: 'manifest.json', data: enc(JSON.stringify({ name })) }]);
}

function backupZip(manifest, entries) {
  return storeZip([
    { name: 'backup.json', data: enc(JSON.stringify(manifest)) },
    ...entries.map(([file, bytes]) => ({ name: file, data: bytes })),
  ]);
}

test('stored ZIP reader round-trips names/bytes and rejects unsafe archives', () => {
  const zip = storeZip([
    { name: 'backup.json', data: enc('{"ok":true}') },
    { name: 'a.pxproj', data: enc('project-a') },
  ]);
  const entries = readStoredZip(zip);
  assert.deepEqual(entries.map((entry) => entry.name), ['backup.json', 'a.pxproj']);
  assert.equal(dec(entries[1].bytes), 'project-a');

  assert.throws(
    () => readStoredZip(storeZip([{ name: 'dup', data: enc('a') }, { name: 'dup', data: enc('b') }])),
    /重复条目/
  );
  for (const bad of ['../evil.pxproj', '/abs.pxproj', 'dir\\file.pxproj', 'a/../b.pxproj', '']) {
    assert.throws(() => readStoredZip(storeZip([{ name: bad, data: enc('x') }])), /名称不安全|路径不安全/);
  }
  const corrupted = zip.slice();
  const at = Buffer.from(corrupted).indexOf(Buffer.from('project-a'));
  assert.ok(at > 0);
  corrupted[at] ^= 0xff;
  assert.throws(() => readStoredZip(corrupted), /校验失败/);
  assert.throws(() => readStoredZip(enc('not a zip')), /ZIP/);
  assert.throws(() => readStoredZip(zip, { maxEntries: 1 }), /条目数量/);
  assert.throws(() => readStoredZip(zip, { maxEntryBytes: 3 }), /条目超过大小/);
});

test('backup archive parser accepts legacy and new project manifests', () => {
  const bytesA = projectZip('A');
  const bytesB = projectZip('B');
  const legacy = backupZip({
    version: 1,
    exportedAt: 123,
    projects: [
      { id: 'p1', name: '工程 A', file: 'A.pxproj', updatedAt: 1 },
      { id: 'p2', name: '', file: 'B.pxproj', updatedAt: 2 },
    ],
  }, [['A.pxproj', bytesA], ['B.pxproj', bytesB]]);
  assert.equal(isZipBytes(legacy), true);
  assert.equal(isBackupArchive(legacy), true);
  const parsed = parseBackupArchive(legacy);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.exportedAt, 123);
  assert.deepEqual(parsed.projects.map((project) => project.name), ['工程 A', 'B']);
  assert.equal(dec(parsed.projects[0].bytes), dec(bytesA));

  const modern = backupZip({
    format: BACKUP_FORMAT,
    kind: BACKUP_KIND,
    version: BACKUP_VERSION,
    projects: [{ name: 'A', file: 'A.pxproj' }],
  }, [['A.pxproj', bytesA]]);
  const parsedModern = parseBackupArchive(modern);
  assert.equal(parsedModern.projects[0].name, 'A');

  const singleProject = projectZip('single');
  assert.equal(isBackupArchive(singleProject), false);
  assert.equal(parseBackupArchive(singleProject), null);
});

test('backup archive parser rejects malformed manifests and unsafe members', () => {
  const bytes = projectZip('A');
  const cases = [
    [{ version: 2, projects: [{ file: 'A.pxproj', name: 'A' }] }, /备份版本/],
    [{ format: 'other', version: 1, projects: [{ file: 'A.pxproj', name: 'A' }] }, /不是 Pixweft/],
    [{ kind: 'full', version: 1, projects: [] }, /全量应用备份/],
    [{ version: 1 }, /缺少工程清单/],
    [{ version: 1, projects: [{ file: '../A.pxproj', name: 'A' }] }, /文件名无效/],
    [{ version: 1, projects: [{ file: 'Missing.pxproj', name: 'A' }] }, /缺少工程文件/],
    [{ version: 1, projects: [{ file: 'A.pxproj', name: 'A' }, { file: 'a.pxproj', name: 'B' }] }, /文件名重复/],
  ];
  for (const [manifest, pattern] of cases) {
    const entries = manifest.projects?.some((item) => item.file === 'A.pxproj')
      ? [['A.pxproj', bytes]]
      : [];
    assert.throws(() => parseBackupArchive(backupZip(manifest, entries)), pattern);
  }
  const withExtra = storeZip([
    { name: 'backup.json', data: enc(JSON.stringify({ version: 1, projects: [{ file: 'A.pxproj', name: 'A' }] })) },
    { name: 'A.pxproj', data: bytes },
    { name: 'extra.txt', data: enc('extra') },
  ]);
  assert.throws(() => parseBackupArchive(withExtra), /未列出的文件/);
  const badJson = storeZip([{ name: 'backup.json', data: enc('{broken') }]);
  assert.throws(() => parseBackupArchive(badJson), /不是有效的 JSON/);
  assert.throws(() => parseBackupArchive(enc('not a zip')), /ZIP 无法读取/);
});
