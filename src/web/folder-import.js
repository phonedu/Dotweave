// Folder import helpers: select .pxproj files from a chosen folder and keep
// them as independent local copies. Pure filtering/framing logic lives here so
// it can be unit-tested without a DOM or a native picker.

export const MAX_FOLDER_FILES = 512;
export const MAX_FOLDER_FILE_BYTES = 288 * 1024 * 1024;
export const MAX_FOLDER_TOTAL_BYTES = 512 * 1024 * 1024;

function projectNameFromPath(path) {
  const parts = String(path || '').replace(/\\/g, '/').split('/').filter(Boolean);
  const base = parts[parts.length - 1] || '';
  const name = base.replace(/\.pxproj$/i, '').trim();
  return name || 'Untitled';
}

function isProjectPath(path) {
  const parts = String(path || '').replace(/\\/g, '/').split('/').filter(Boolean);
  const base = parts[parts.length - 1] || '';
  return /\.pxproj$/i.test(base)
    && !base.startsWith('._')
    && !parts.includes('__MACOSX');
}

function assertFolderBudget(count, totalBytes) {
  if (count > MAX_FOLDER_FILES) {
    throw new Error(`文件夹中的工程数量超过上限（${MAX_FOLDER_FILES}）`);
  }
  if (totalBytes > MAX_FOLDER_TOTAL_BYTES) {
    throw new Error('文件夹内工程总量超过上限（512 MiB）');
  }
}

/** Filter a browser directory FileList to .pxproj entries without reading data. */
export function folderProjectEntries(files) {
  const entries = [];
  let totalBytes = 0;
  for (const file of files || []) {
    const path = String(file.webkitRelativePath || file.name || '');
    if (!isProjectPath(path)) continue;
    const size = Math.max(0, Number(file.size) || 0);
    if (size > MAX_FOLDER_FILE_BYTES) {
      throw new Error(`工程文件过大（超过 288 MiB）：${path}`);
    }
    totalBytes += size;
    if (entries.length >= MAX_FOLDER_FILES) {
      throw new Error(`文件夹中的工程数量超过上限（${MAX_FOLDER_FILES}）`);
    }
    entries.push({
      name: projectNameFromPath(path),
      path: path.replace(/\\/g, '/'),
      file,
      size,
    });
  }
  assertFolderBudget(entries.length, totalBytes);
  return entries;
}

/** Read browser-selected folder entries into bytes for importFolderFiles. */
export async function readFolderEntries(files) {
  const entries = folderProjectEntries(files);
  const out = [];
  for (const entry of entries) {
    out.push({
      name: entry.name,
      path: entry.path,
      bytes: new Uint8Array(await entry.file.arrayBuffer()),
    });
  }
  return out;
}

/** Validate native/bridge folder items (path + bytes) against shared limits. */
export function normalizeFolderItems(items) {
  const out = [];
  let totalBytes = 0;
  for (const item of items || []) {
    const path = String(item?.path || item?.name || '').replace(/\\/g, '/');
    if (!isProjectPath(path)) continue;
    if (!(item.bytes instanceof Uint8Array)) throw new Error(`工程数据无效：${path}`);
    if (item.bytes.byteLength > MAX_FOLDER_FILE_BYTES) {
      throw new Error(`工程文件过大（超过 288 MiB）：${path}`);
    }
    totalBytes += item.bytes.byteLength;
    if (out.length >= MAX_FOLDER_FILES) {
      throw new Error(`文件夹中的工程数量超过上限（${MAX_FOLDER_FILES}）`);
    }
    out.push({ name: projectNameFromPath(path), path, bytes: item.bytes });
  }
  assertFolderBudget(out.length, totalBytes);
  return out;
}

/**
 * Decode the native desktop folder-frame response. Empty bytes mean the user
 * cancelled the dialog; a zero-entry frame means the folder had no projects.
 */
export function decodeFolderFrame(raw) {
  let bytes;
  if (raw == null) return null;
  if (raw instanceof Uint8Array) bytes = raw;
  else if (raw instanceof ArrayBuffer) bytes = new Uint8Array(raw);
  else if (ArrayBuffer.isView(raw)) bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  else if (Array.isArray(raw)) bytes = Uint8Array.from(raw);
  else throw new Error('文件夹返回数据无效');
  if (!bytes.byteLength) return null;
  if (bytes.byteLength < 4) throw new Error('文件夹返回数据不完整');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  const count = view.getUint32(at, true);
  at += 4;
  if (count > MAX_FOLDER_FILES) throw new Error('文件夹中的工程数量超过上限');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const items = [];
  let total = 0;
  for (let index = 0; index < count; index += 1) {
    if (at + 4 > bytes.byteLength) throw new Error('文件夹返回数据不完整');
    const pathLength = view.getUint32(at, true);
    at += 4;
    if (at + pathLength + 4 > bytes.byteLength) throw new Error('文件夹返回数据不完整');
    let path;
    try {
      path = decoder.decode(bytes.subarray(at, at + pathLength));
    } catch {
      throw new Error('文件夹中的工程路径不是有效 UTF-8');
    }
    at += pathLength;
    const dataLength = view.getUint32(at, true);
    at += 4;
    if (at + dataLength > bytes.byteLength) throw new Error('文件夹返回数据不完整');
    if (dataLength > MAX_FOLDER_FILE_BYTES) throw new Error(`工程文件过大（超过 288 MiB）：${path}`);
    total += dataLength;
    if (total > MAX_FOLDER_TOTAL_BYTES) throw new Error('文件夹内工程总量超过上限（512 MiB）');
    const data = bytes.slice(at, at + dataLength);
    at += dataLength;
    items.push({ path, bytes: data });
  }
  if (at !== bytes.byteLength) throw new Error('文件夹返回数据末尾有多余内容');
  return normalizeFolderItems(items);
}
