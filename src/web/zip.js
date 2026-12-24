// Minimal stored (uncompressed) ZIP writer for project backups.
//
// The backup needs a single archive of already-compressed `.pxproj` files.
// Re-compressing them would cost CPU for little gain, so every entry uses
// method 0 (store). Names are UTF-8; paths are relative and sanitized by the
// caller.

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function u16(value) {
  const buf = new Uint8Array(2);
  buf[0] = value & 0xff;
  buf[1] = (value >>> 8) & 0xff;
  return buf;
}

function u32(value) {
  const buf = new Uint8Array(4);
  buf[0] = value & 0xff;
  buf[1] = (value >>> 8) & 0xff;
  buf[2] = (value >>> 16) & 0xff;
  buf[3] = (value >>> 24) & 0xff;
  return buf;
}

function concat(parts) {
  const size = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/**
 * Build a valid ZIP archive with stored entries.
 *
 * @param {Array<{name: string, data: Uint8Array}>} entries
 * @returns {Uint8Array}
 */
export function storeZip(entries) {
  const encoder = new TextEncoder();
  const local = [];
  const central = [];
  let offset = 0;
  for (const entry of entries) {
    const name = encoder.encode(entry.name);
    const data = entry.data instanceof Uint8Array ? entry.data : new Uint8Array(entry.data);
    const crc = crc32(data);
    const localHeader = concat([
      u32(0x04034b50),
      u16(20),
      u16(0x0800), // UTF-8 names
      u16(0), // store
      u16(0), // time
      u16(0x21), // date: 1980-01-01
      u32(crc),
      u32(data.length),
      u32(data.length),
      u16(name.length),
      u16(0),
      name,
      data,
    ]);
    local.push(localHeader);
    central.push(concat([
      u32(0x02014b50),
      u16(20),
      u16(20),
      u16(0x0800),
      u16(0),
      u16(0),
      u16(0x21),
      u32(crc),
      u32(data.length),
      u32(data.length),
      u16(name.length),
      u16(0),
      u16(0),
      u16(0),
      u16(0),
      u32(0),
      u32(offset),
      name,
    ]));
    offset += localHeader.length;
  }
  const directory = concat(central);
  const end = concat([
    u32(0x06054b50),
    u16(0),
    u16(0),
    u16(entries.length),
    u16(entries.length),
    u32(directory.length),
    u32(offset),
    u16(0),
  ]);
  return concat([...local, directory, end]);
}

/**
 * Read a stored (method 0) ZIP archive with strict bounds and CRC checks.
 *
 * Returns entries in archive order; duplicate names, encrypted entries,
 * compressed entries, path traversal and out-of-bounds metadata are rejected.
 *
 * @param {Uint8Array} bytes
 * @param {{maxEntries?: number, maxEntryBytes?: number, maxTotalBytes?: number}} [limits]
 * @returns {Array<{name: string, bytes: Uint8Array}>}
 */
export function readStoredZip(bytes, limits = {}) {
  const maxEntries = limits.maxEntries ?? 1024;
  const maxEntryBytes = limits.maxEntryBytes ?? 288 * 1024 * 1024;
  const maxTotalBytes = limits.maxTotalBytes ?? 288 * 1024 * 1024;
  if (!(bytes instanceof Uint8Array)) throw new Error("ZIP 数据无效");
  if (bytes.byteLength > maxTotalBytes) throw new Error("ZIP 文件超过大小上限");
  if (bytes.byteLength < 22) throw new Error("ZIP 数据过短");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  const min = Math.max(0, bytes.byteLength - 22 - 0xffff);
  for (let at = bytes.byteLength - 22; at >= min; at -= 1) {
    if (view.getUint32(at, true) === 0x06054b50) {
      eocd = at;
      break;
    }
  }
  if (eocd < 0) throw new Error("找不到 ZIP 目录记录");
  const disk = view.getUint16(eocd + 4, true);
  const cdDisk = view.getUint16(eocd + 6, true);
  const entriesDisk = view.getUint16(eocd + 8, true);
  const entriesTotal = view.getUint16(eocd + 10, true);
  const cdSize = view.getUint32(eocd + 12, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  const commentLength = view.getUint16(eocd + 20, true);
  if (disk !== 0 || cdDisk !== 0 || entriesDisk !== entriesTotal) {
    throw new Error("不支持分卷 ZIP");
  }
  if (entriesTotal === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error("不支持 ZIP64");
  }
  if (eocd + 22 + commentLength > bytes.byteLength) throw new Error("ZIP 注释越界");
  if (entriesTotal > maxEntries) throw new Error("ZIP 条目数量超过上限");
  if (cdOffset + cdSize > eocd) throw new Error("ZIP 目录越界");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const entries = [];
  const seen = new Set();
  let cursor = cdOffset;
  let total = 0;
  for (let index = 0; index < entriesTotal; index += 1) {
    if (cursor + 46 > eocd) throw new Error("ZIP 目录条目越界");
    if (view.getUint32(cursor, true) !== 0x02014b50) throw new Error("ZIP 目录条目损坏");
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const crc = view.getUint32(cursor + 16, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const entryCommentLength = view.getUint16(cursor + 32, true);
    const localOffset = view.getUint32(cursor + 42, true);
    if (flags & 0x0001) throw new Error("不支持加密 ZIP 条目");
    if (method !== 0) throw new Error("仅支持未压缩存储的备份 ZIP");
    if (compressedSize !== uncompressedSize) throw new Error("ZIP 条目大小不一致");
    if (compressedSize > maxEntryBytes || uncompressedSize > maxEntryBytes) {
      throw new Error("ZIP 条目超过大小上限");
    }
    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLength;
    if (nameEnd + extraLength + entryCommentLength > eocd) throw new Error("ZIP 条目名称越界");
    let name;
    try {
      name = decoder.decode(bytes.subarray(nameStart, nameEnd));
    } catch {
      throw new Error("ZIP 条目名称不是有效 UTF-8");
    }
    if (!name || name.length > 255 || name.includes(String.fromCharCode(0)) || name.includes(String.fromCharCode(92)) || name.startsWith("/") || /^[A-Za-z]:/.test(name)) {
      throw new Error("ZIP 条目名称不安全");
    }
    if (name.split("/").some((part) => !part || part === "." || part === "..")) {
      throw new Error("ZIP 条目路径不安全");
    }
    if (seen.has(name)) throw new Error("ZIP 包含重复条目");
    seen.add(name);
    if (localOffset + 30 > eocd) throw new Error("ZIP 本地条目越界");
    if (view.getUint32(localOffset, true) !== 0x04034b50) throw new Error("ZIP 本地条目损坏");
    const localFlags = view.getUint16(localOffset + 6, true);
    const localMethod = view.getUint16(localOffset + 8, true);
    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    if (localMethod !== 0 || (localFlags & 0x0001) !== (flags & 0x0001)) {
      throw new Error("ZIP 本地条目与目录不一致");
    }
    if (localNameLength !== nameLength) throw new Error("ZIP 本地条目名称不一致");
    if (localOffset + 30 + localNameLength + localExtraLength + compressedSize > eocd) {
      throw new Error("ZIP 条目数据越界");
    }
    const localName = bytes.subarray(localOffset + 30, localOffset + 30 + localNameLength);
    for (let i = 0; i < nameLength; i += 1) {
      if (localName[i] !== bytes[nameStart + i]) throw new Error("ZIP 本地条目名称不一致");
    }
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const data = bytes.slice(dataStart, dataStart + compressedSize);
    if (crc32(data) !== crc) throw new Error("ZIP 条目校验失败");
    total += data.byteLength;
    if (total > maxTotalBytes) throw new Error("ZIP 解压后总大小超过上限");
    entries.push({ name, bytes: data });
    cursor = nameEnd + extraLength + entryCommentLength;
  }
  if (cursor > cdOffset + cdSize) throw new Error("ZIP 目录长度不一致");
  return entries;
}

/**
 * List entry names from a ZIP central directory without reading entry data.
 * Used to detect whether an archive carries a backup manifest before applying
 * the stricter stored-ZIP parser (project `.pxproj` archives may use deflate).
 *
 * @param {Uint8Array} bytes
 * @param {number} [maxEntries]
 * @returns {string[]}
 */
export function zipEntryNames(bytes, maxEntries = 4096) {
  if (!(bytes instanceof Uint8Array)) throw new Error("ZIP 数据无效");
  if (bytes.byteLength < 22) throw new Error("ZIP 数据过短");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  const min = Math.max(0, bytes.byteLength - 22 - 0xffff);
  for (let at = bytes.byteLength - 22; at >= min; at -= 1) {
    if (view.getUint32(at, true) === 0x06054b50) {
      eocd = at;
      break;
    }
  }
  if (eocd < 0) throw new Error("找不到 ZIP 目录记录");
  const entriesTotal = view.getUint16(eocd + 10, true);
  const cdSize = view.getUint32(eocd + 12, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  if (entriesTotal === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error("不支持 ZIP64");
  }
  if (entriesTotal > maxEntries) throw new Error("ZIP 条目数量超过上限");
  if (cdOffset + cdSize > eocd) throw new Error("ZIP 目录越界");
  const decoder = new TextDecoder("utf-8");
  const names = [];
  let cursor = cdOffset;
  for (let index = 0; index < entriesTotal; index += 1) {
    if (cursor + 46 > eocd || view.getUint32(cursor, true) !== 0x02014b50) {
      throw new Error("ZIP 目录条目损坏");
    }
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLength;
    if (nameEnd + extraLength + commentLength > eocd) throw new Error("ZIP 条目名称越界");
    names.push(decoder.decode(bytes.subarray(nameStart, nameEnd)));
    cursor = nameEnd + extraLength + commentLength;
  }
  return names;
}
