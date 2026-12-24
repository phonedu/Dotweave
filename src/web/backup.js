// Pixweft backup archive format (headless parser).
//
// Backups are regular .zip archives with stored entries:
//   backup.json
//   <project files>.pxproj
//
// `backup.json` keeps the legacy `{ version: 1, exportedAt, projects }` shape
// and adds `format: "pixweft-backup"` / `kind: "projects"`. Legacy backups
// without `format`/`kind` remain accepted. Full-application backups will bump
// the manifest version and use `kind: "full"` so this build can refuse them
// cleanly instead of guessing.

import { readStoredZip, zipEntryNames } from './zip.js';

export const BACKUP_FORMAT = 'pixweft-backup';
export const BACKUP_KIND = 'projects';
export const BACKUP_VERSION = 1;
export const MAX_BACKUP_BYTES = 288 * 1024 * 1024;
export const MAX_BACKUP_ENTRIES = 1024;
export const MAX_BACKUP_PROJECTS = 512;
export const MAX_BACKUP_MANIFEST_BYTES = 1024 * 1024;

export function isZipBytes(bytes) {
  return (
    bytes instanceof Uint8Array &&
    bytes.byteLength >= 4 &&
    bytes[0] === 0x50 && bytes[1] === 0x4b &&
    (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07)
  );
}

export function isBackupArchive(bytes) {
  if (!isZipBytes(bytes)) return false;
  try {
    return zipEntryNames(bytes, MAX_BACKUP_ENTRIES).includes('backup.json');
  } catch {
    return false;
  }
}

/**
 * Parse a project backup ZIP. Returns null when the archive is a normal ZIP
 * without `backup.json` (for example a single `.pxproj.zip`), so callers can
 * fall through to single-project import.
 *
 * @param {Uint8Array} bytes
 * @returns {{ version: number, exportedAt: number|null, projects: Array<{file: string, name: string, bytes: Uint8Array}> } | null}
 */
export function parseBackupArchive(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new Error('备份数据无效');
  if (bytes.byteLength > MAX_BACKUP_BYTES) throw new Error('备份文件超过 288 MiB 上限');
  let entries;
  try {
    entries = readStoredZip(bytes, {
      maxEntries: MAX_BACKUP_ENTRIES,
      maxEntryBytes: MAX_BACKUP_BYTES,
      maxTotalBytes: MAX_BACKUP_BYTES,
    });
  } catch (error) {
    throw new Error(`ZIP 无法读取：${error.message || error}`);
  }
  const byName = new Map(entries.map((entry) => [entry.name, entry.bytes]));
  if (!byName.has('backup.json')) return null;

  const manifestBytes = byName.get('backup.json');
  if (manifestBytes.byteLength > MAX_BACKUP_MANIFEST_BYTES) {
    throw new Error('backup.json 超过大小上限');
  }
  let manifest;
  try {
    manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes));
  } catch {
    throw new Error('backup.json 不是有效的 JSON');
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('backup.json 格式无效');
  }
  if (manifest.version !== BACKUP_VERSION) {
    throw new Error(`不支持的备份版本：${String(manifest.version)}`);
  }
  if (manifest.format !== undefined && manifest.format !== BACKUP_FORMAT) {
    throw new Error('不是 Pixweft 备份文件');
  }
  if (manifest.kind !== undefined && manifest.kind !== BACKUP_KIND) {
    if (manifest.kind === 'full') throw new Error('这是全量应用备份，当前版本暂不支持直接恢复');
    throw new Error(`不支持的备份类型：${String(manifest.kind)}`);
  }
  if (!Array.isArray(manifest.projects)) throw new Error('backup.json 缺少工程清单');
  if (manifest.projects.length > MAX_BACKUP_PROJECTS) {
    throw new Error(`备份中的工程数量超过上限（${MAX_BACKUP_PROJECTS}）`);
  }

  const listed = new Set();
  const listedExact = new Set();
  const projects = [];
  for (const [index, item] of manifest.projects.entries()) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`工程清单第 ${index + 1} 项无效`);
    }
    const file = typeof item.file === 'string' ? item.file.trim() : '';
    if (!file || file !== file.replace(/^.*[/\\]/, '') || !/\.pxproj$/i.test(file) || file.includes('..')) {
      throw new Error(`工程文件名无效：${file || '（空）'}`);
    }
    const key = file.toLowerCase();
    if (listed.has(key)) throw new Error(`工程文件名重复：${file}`);
    listed.add(key);
    listedExact.add(file);
    const data = byName.get(file);
    if (!data) throw new Error(`备份缺少工程文件：${file}`);
    const rawName = typeof item.name === 'string' ? item.name.trim() : '';
    const name = rawName || file.replace(/\.pxproj$/i, '') || 'Untitled';
    projects.push({ file, name, bytes: data });
  }
  for (const entry of entries) {
    if (entry.name === 'backup.json') continue;
    if (!listedExact.has(entry.name)) {
      throw new Error(`备份包含未列出的文件：${entry.name}`);
    }
  }
  return {
    version: manifest.version,
    exportedAt: Number.isFinite(manifest.exportedAt) ? manifest.exportedAt : null,
    projects,
  };
}
