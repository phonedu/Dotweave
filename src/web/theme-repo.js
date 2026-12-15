// Public theme repository client (R2).
//
// The repository is plain data on raw.githubusercontent.com: index.json,
// themes/<id>/theme.json and themes/<id>/preview.png. No remote HTML/CSS/JS is
// loaded; every theme still goes through validateTheme + contrastFailures
// before it is stored locally. Network failures are surfaced as errors so the
// settings panel can say the repository fetch failed while manual import and
// local themes keep working.

import { contrastFailures, validateTheme } from './themes.js';

export const THEME_REPO_BASE = 'https://raw.githubusercontent.com/phonedu/Dotweave-themes/main/';
export const THEME_REPO_INDEX_URL = `${THEME_REPO_BASE}index.json`;
export const THEME_REPO_TIMEOUT_MS = 8000;
export const MAX_REPO_INDEX_BYTES = 256 * 1024;
export const MAX_REPO_THEME_BYTES = 256 * 1024;
export const MAX_REPO_PREVIEW_BYTES = 2 * 1024 * 1024;
export const REPO_PREVIEW_WIDTH = 512;
export const REPO_PREVIEW_HEIGHT = 320;
const MAX_REPO_THEMES = 100;
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const RESERVED_IDS = new Set(['system', 'dark', 'light', 'hc']);

export function isValidRepoThemeId(id) {
  return typeof id === 'string'
    && ID_PATTERN.test(id)
    && !RESERVED_IDS.has(id)
    && !id.startsWith('custom-');
}

export function repoThemeUrl(id) {
  if (!isValidRepoThemeId(id)) throw new Error('主题 id 无效');
  return `${THEME_REPO_BASE}themes/${id}/theme.json`;
}

export function repoPreviewUrl(id) {
  if (!isValidRepoThemeId(id)) throw new Error('主题 id 无效');
  return `${THEME_REPO_BASE}themes/${id}/preview.png`;
}

function cleanText(value, maxLength) {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

function validDateOnly(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** Parse and validate the repository index; malformed entries are skipped. */
export function parseRepoIndex(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('主题仓库索引无效');
  }
  if (raw.schemaVersion !== 1) {
    throw new Error(`不支持的主题仓库索引版本 ${raw.schemaVersion}`);
  }
  if (!Array.isArray(raw.themes)) throw new Error('主题仓库索引缺少 themes');
  if (raw.themes.length > MAX_REPO_THEMES) throw new Error('主题仓库索引过大');

  const seen = new Set();
  const entries = [];
  for (const item of raw.themes) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!isValidRepoThemeId(id) || seen.has(id)) continue;
    if (item.path != null && item.path !== `themes/${id}/theme.json`) continue;
    if (item.preview != null && item.preview !== `themes/${id}/preview.png`) continue;
    if (!['dark', 'light', 'hc'].includes(item.base)) continue;
    const name = cleanText(item.name, 60);
    if (!name) continue;
    const description = cleanText(item.description, 140);
    if (!description) continue;
    const version = cleanText(item.version, 32);
    if (!SEMVER_PATTERN.test(version)) continue;
    const updatedAt = cleanText(item.updatedAt, 32);
    if (!validDateOnly(updatedAt)) continue;
    if (!item.author || typeof item.author !== 'object' || Array.isArray(item.author)) continue;
    const authorName = cleanText(item.author.name, 60);
    if (!authorName) continue;
    let authorUrl = '';
    if (item.author.url != null) {
      if (typeof item.author.url !== 'string') continue;
      authorUrl = item.author.url.trim();
      if (!/^https:\/\/\S+$/i.test(authorUrl) || authorUrl.length > 300) continue;
    }
    let license = 'Apache-2.0';
    if (item.license != null) {
      if (typeof item.license !== 'string') continue;
      license = item.license.trim();
      if (!license || license.length > 64) continue;
    }
    let tags = [];
    if (item.tags != null) {
      if (!Array.isArray(item.tags) || item.tags.length > 8) continue;
      tags = item.tags.map((tag) => (typeof tag === 'string' ? tag.trim() : ''));
      if (tags.some((tag) => !tag || tag.length > 24) || new Set(tags).size !== tags.length) continue;
    }
    entries.push({
      id,
      name,
      version,
      base: item.base,
      description,
      author: authorUrl ? { name: authorName, url: authorUrl } : { name: authorName },
      license,
      tags,
      preview: item.preview === `themes/${id}/preview.png` ? item.preview : null,
      updatedAt,
    });
    seen.add(id);
  }
  return entries;
}

function parseVersion(value) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/i.exec(String(value || '').trim());
  if (!match) return null;
  return {
    numbers: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] ? match[4].split('.') : [],
  };
}

function compareIdentifiers(a, b) {
  const aNumber = /^\d+$/.test(a);
  const bNumber = /^\d+$/.test(b);
  if (aNumber && bNumber) return Math.sign(Number(a) - Number(b));
  if (aNumber !== bNumber) return aNumber ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

export function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left && !right) return 0;
  if (!left) return -1;
  if (!right) return 1;
  for (let index = 0; index < 3; index += 1) {
    if (left.numbers[index] !== right.numbers[index]) {
      return left.numbers[index] < right.numbers[index] ? -1 : 1;
    }
  }
  if (!left.prerelease.length && !right.prerelease.length) return 0;
  if (!left.prerelease.length) return 1;
  if (!right.prerelease.length) return -1;
  const count = Math.max(left.prerelease.length, right.prerelease.length);
  for (let index = 0; index < count; index += 1) {
    if (left.prerelease[index] === undefined) return -1;
    if (right.prerelease[index] === undefined) return 1;
    const diff = compareIdentifiers(left.prerelease[index], right.prerelease[index]);
    if (diff !== 0) return diff;
  }
  return 0;
}

async function fetchLimitedBytes(url, maxBytes, { fetchImpl = fetch, timeoutMs = THEME_REPO_TIMEOUT_MS } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      signal: controller.signal,
      cache: 'no-store',
      redirect: 'error',
      credentials: 'omit',
    });
    if (!response || !response.ok) {
      throw new Error(`HTTP ${response?.status ?? '请求失败'}`);
    }
    const declared = Number(response.headers?.get?.('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) throw new Error('文件过大');
    if (!response.body || typeof response.body.getReader !== 'function') {
      throw new Error('响应流不可用');
    }
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch { /* ignore */ }
        throw new Error('文件过大');
      }
      chunks.push(value);
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error('请求超时');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function decodeJson(bytes, label) {
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`${label}编码无效`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${label} JSON 解析失败`);
  }
}

export async function fetchRepoIndex(options = {}) {
  const bytes = await fetchLimitedBytes(THEME_REPO_INDEX_URL, MAX_REPO_INDEX_BYTES, options);
  return parseRepoIndex(decodeJson(bytes, '主题仓库索引'));
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(bytes, start, end) {
  let crc = 0xffffffff;
  for (let index = start; index < end; index += 1) crc = CRC_TABLE[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export function pngInfo(bytes) {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (!bytes || bytes.length < 33 || signature.some((value, index) => bytes[index] !== value)) {
    throw new Error('预览图不是 PNG');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(8) !== 13
    || bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52) {
    throw new Error('预览图缺少有效的 IHDR');
  }
  if (crc32(bytes, 12, 29) !== view.getUint32(29)) {
    throw new Error('预览图 IHDR 校验失败');
  }
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  if (width !== REPO_PREVIEW_WIDTH || height !== REPO_PREVIEW_HEIGHT) {
    throw new Error(`预览图尺寸必须为 ${REPO_PREVIEW_WIDTH}×${REPO_PREVIEW_HEIGHT}`);
  }
  return { width, height };
}

export async function fetchRepoTheme(id, options = {}) {
  if (!isValidRepoThemeId(id)) throw new Error('主题 id 无效');
  const bytes = await fetchLimitedBytes(repoThemeUrl(id), MAX_REPO_THEME_BYTES, options);
  const raw = decodeJson(bytes, '主题文件');
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    if (raw.background || raw.homeBackground) {
      throw new Error('主题仓库主题不能包含本机背景图');
    }
  }
  const theme = validateTheme(raw);
  if (theme.id !== id) throw new Error('主题 id 与仓库不一致');
  const failures = contrastFailures(theme);
  if (failures.length) {
    throw new Error(`对比度不足：${failures[0].label} ${failures[0].ratio.toFixed(2)}:1`);
  }
  return theme;
}

export async function fetchRepoPreview(id, options = {}) {
  if (!isValidRepoThemeId(id)) throw new Error('主题 id 无效');
  const bytes = await fetchLimitedBytes(repoPreviewUrl(id), MAX_REPO_PREVIEW_BYTES, options);
  pngInfo(bytes);
  return new Blob([bytes], { type: 'image/png' });
}
