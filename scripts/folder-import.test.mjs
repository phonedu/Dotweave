import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_FOLDER_FILES,
  MAX_FOLDER_TOTAL_BYTES,
  decodeFolderFrame,
  folderProjectEntries,
  normalizeFolderItems,
  readFolderEntries,
} from '../src/web/folder-import.js';

const enc = (text) => new TextEncoder().encode(text);

function frame(items) {
  const parts = [];
  const count = new Uint8Array(4);
  new DataView(count.buffer).setUint32(0, items.length, true);
  parts.push(count);
  for (const item of items) {
    const path = enc(item.path);
    const header = new Uint8Array(8);
    const view = new DataView(header.buffer);
    view.setUint32(0, path.length, true);
    view.setUint32(4, item.bytes.length, true);
    parts.push(header.subarray(0, 4), path, header.subarray(4), item.bytes);
  }
  const size = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

test('folder entries filter .pxproj recursively and skip metadata files', async () => {
  const files = [
    { name: 'one.pxproj', size: 10 },
    { name: 'nested/two.PXPROJ', size: 20 },
    { name: 'nested/readme.txt', size: 5 },
    { name: '__MACOSX/._one.pxproj', size: 5 },
    { name: 'nested/._two.pxproj', size: 5 },
  ];
  const entries = folderProjectEntries(files);
  assert.deepEqual(entries.map((entry) => [entry.path, entry.name]), [
    ['one.pxproj', 'one'],
    ['nested/two.PXPROJ', 'two'],
  ]);
  const items = await readFolderEntries(files.map((file, index) => ({
    ...file,
    webkitRelativePath: file.name,
    arrayBuffer: async () => enc(`data-${index}`).buffer,
  })));
  assert.deepEqual(items.map((item) => [item.path, item.name]), [
    ['one.pxproj', 'one'],
    ['nested/two.PXPROJ', 'two'],
  ]);
  assert.equal(new TextDecoder().decode(items[1].bytes), 'data-1');
  assert.deepEqual(normalizeFolderItems(items).map((item) => item.name), ['one', 'two']);
});

test('folder entries enforce count and size limits', () => {
  const tooMany = Array.from({ length: MAX_FOLDER_FILES + 1 }, (_, index) => ({
    name: `${index}.pxproj`,
    size: 1,
  }));
  assert.throws(() => folderProjectEntries(tooMany), /工程数量超过上限/);
  assert.throws(
    () => folderProjectEntries([{ name: 'big.pxproj', size: 288 * 1024 * 1024 + 1 }]),
    /工程文件过大/
  );
  const tooBig = [{ name: 'a.pxproj', size: MAX_FOLDER_TOTAL_BYTES + 1 }];
  assert.throws(() => folderProjectEntries(tooBig), /工程文件过大|总量超过上限/);
});

test('native folder frame decodes items and rejects malformed input', () => {
  const items = [
    { path: 'one.pxproj', bytes: enc('one') },
    { path: 'nested/two.pxproj', bytes: enc('two') },
  ];
  const decoded = decodeFolderFrame(frame(items));
  assert.deepEqual(decoded.map((item) => [item.path, item.name, new TextDecoder().decode(item.bytes)]), [
    ['one.pxproj', 'one', 'one'],
    ['nested/two.pxproj', 'two', 'two'],
  ]);
  const empty = new Uint8Array(4);
  new DataView(empty.buffer).setUint32(0, 0, true);
  assert.deepEqual(decodeFolderFrame(empty), []);
  assert.equal(decodeFolderFrame(new Uint8Array(0)), null);
  assert.throws(() => decodeFolderFrame(new Uint8Array([1, 2])), /不完整/);
  const truncated = frame(items).slice(0, -1);
  assert.throws(() => decodeFolderFrame(truncated), /不完整/);
  const trailing = new Uint8Array([...frame(items), 0]);
  assert.throws(() => decodeFolderFrame(trailing), /多余/);
  assert.throws(() => decodeFolderFrame(new Uint8Array([0xff, 0xff, 0xff, 0x7f])), /超过上限/);
});

test('folder items skip non-projects and reject invalid bytes and limits', () => {
  const normalized = normalizeFolderItems([
    { path: 'dir/one.pxproj', bytes: enc('one') },
    { path: 'dir/notes.txt', bytes: enc('ignored') },
    { path: 'dir/._skip.pxproj', bytes: enc('meta') },
    { path: '__MACOSX/dir/two.pxproj', bytes: enc('meta') },
  ]);
  assert.deepEqual(normalized.map((item) => [item.path, item.name]), [['dir/one.pxproj', 'one']]);
  assert.throws(
    () => normalizeFolderItems([{ path: 'a.pxproj', bytes: 'not-bytes' }]),
    /工程数据无效/
  );
  assert.throws(
    () => normalizeFolderItems([
      ...Array.from({ length: MAX_FOLDER_FILES + 1 }, (_, index) => ({
        path: `${index}.pxproj`,
        bytes: new Uint8Array(0),
      })),
    ]),
    /工程数量超过上限/
  );
  const huge = new Uint8Array(0);
  Object.defineProperty(huge, 'byteLength', { value: 288 * 1024 * 1024 + 1 });
  assert.throws(
    () => normalizeFolderItems([{ path: 'big.pxproj', bytes: huge }]),
    /工程文件过大/
  );
  const halfA = new Uint8Array(0);
  Object.defineProperty(halfA, 'byteLength', { value: 260 * 1024 * 1024 });
  const halfB = new Uint8Array(0);
  Object.defineProperty(halfB, 'byteLength', { value: 260 * 1024 * 1024 });
  assert.throws(
    () => normalizeFolderItems([
      { path: 'a.pxproj', bytes: halfA },
      { path: 'b.pxproj', bytes: halfB },
    ]),
    /总量超过上限/
  );
});
