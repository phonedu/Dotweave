// Theme data for the P1 editor .
//
// A theme is a semantic token value table, not a copy of component CSS. The
// token list here is exactly the 26 core + 10 canvas roles documented in
// 03: custom themes may change values, never names. Built-in themes stay
// in tokens.css; `readBuiltinTheme` snapshots one so "new from current" starts
// from the real computed values instead of a second hand-maintained table.

export const THEME_SCHEMA_VERSION = 1;
export const THEME_BASES = ['dark', 'light', 'hc'];
export const BASE_LABELS = { dark: '深色', light: '浅色', hc: '高对比' };
// Always present, never deletable. Every other theme (hc, custom:<id>, repo
// imports) lives in the deletable list and falls back to dark when removed.
export const FIXED_THEME_MODES = ['system', 'dark', 'light'];

/**
 * Resolve the `system` mode. High contrast is honored only while the hc theme
 * has not been deleted; after deletion system falls back to light/dark.
 */
export function resolveSystemTheme({ contrast = false, light = false, hcRemoved = false } = {}) {
  if (contrast && !hcRemoved) return 'hc';
  return light ? 'light' : 'dark';
}

export function themeAuthorName(theme) {
  const author = theme?.author;
  if (author && typeof author === 'object' && !Array.isArray(author)) {
    const name = typeof author.name === 'string' ? author.name.trim() : '';
    if (name) return name;
  }
  return '';
}

/** Card/list metadata line: base · author (or local fallback) · version/background. */
export function themeMetaText(theme) {
  const base = BASE_LABELS[theme?.base] || '主题';
  const author = themeAuthorName(theme) || '本地自定义';
  const version = typeof theme?.version === 'string' && theme.version.trim() ? ` · v${theme.version.trim()}` : '';
  const background = theme?.background?.assetId ? ' · 背景图' : '';
  return `${base} · ${author}${version}${background}`;
}

/** Long-form metadata for the row tooltip/title; empty when a local theme has none. */
export function themeDetailText(theme) {
  const lines = [];
  if (typeof theme?.description === 'string' && theme.description.trim()) lines.push(theme.description.trim());
  if (Array.isArray(theme?.tags) && theme.tags.length) lines.push(`标签：${theme.tags.join('、')}`);
  if (typeof theme?.license === 'string' && theme.license.trim()) lines.push(`许可：${theme.license.trim()}`);
  if (typeof theme?.updatedAt === 'string' && theme.updatedAt.trim()
    && (theme.version || theme.author || theme.description || theme.license)) {
    lines.push(`更新：${theme.updatedAt.trim().slice(0, 10)}`);
  }
  return lines.join('\n');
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

function validUpdatedAt(value) {
  if (validDateOnly(value)) return true;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return false;
  return Number.isFinite(Date.parse(value));
}

function sanitizeMetadata(raw) {
  const out = {};
  const hasRepoMetadata = raw.description != null || raw.author != null || raw.license != null
    || raw.version != null || raw.tags != null || raw.updatedAt != null;
  if (raw.description != null) {
    if (typeof raw.description !== 'string') throw new Error('主题描述必须是字符串');
    const description = raw.description.replace(/\s+/g, ' ').trim();
    if (!description) throw new Error('主题描述不能为空');
    if (description.length > 140) throw new Error('主题描述不能超过 140 字');
    out.description = description;
  }
  if (raw.author != null) {
    if (typeof raw.author !== 'object' || Array.isArray(raw.author)) {
      throw new Error('主题作者必须是 { name, url? } 对象');
    }
    const name = typeof raw.author.name === 'string' ? raw.author.name.replace(/\s+/g, ' ').trim() : '';
    if (!name) throw new Error('主题作者缺少名称');
    if (name.length > 60) throw new Error('主题作者名称不能超过 60 字');
    let url;
    if (raw.author.url != null) {
      if (typeof raw.author.url !== 'string') throw new Error('主题作者链接必须是 https URL');
      url = raw.author.url.trim();
      if (!/^https:\/\/\S+$/i.test(url) || url.length > 300) {
        throw new Error('主题作者链接必须是 https URL');
      }
    }
    out.author = url ? { name, url } : { name };
  }
  if (raw.license != null) {
    if (typeof raw.license !== 'string') throw new Error('主题许可必须是 SPDX 字符串');
    const license = raw.license.trim();
    if (!license || license.length > 64) throw new Error('主题许可必须是 SPDX 字符串');
    out.license = license;
  } else if (hasRepoMetadata) {
    out.license = 'MPL-2.0';
  }
  if (raw.version != null) {
    if (typeof raw.version !== 'string') throw new Error('主题版本必须是语义化版本（如 1.0.0）');
    const version = raw.version.trim();
    if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)) {
      throw new Error('主题版本必须是语义化版本（如 1.0.0）');
    }
    out.version = version;
  }
  if (raw.updatedAt != null) {
    if (typeof raw.updatedAt !== 'string' || !validUpdatedAt(raw.updatedAt.trim())) {
      throw new Error('主题更新时间格式无效');
    }
    out.updatedAt = raw.updatedAt.trim();
  }
  if (raw.tags != null) {
    if (!Array.isArray(raw.tags)) throw new Error('主题标签必须是字符串数组');
    if (raw.tags.length > 8) throw new Error('主题标签不能超过 8 个');
    const tags = raw.tags.map((tag) => {
      if (typeof tag !== 'string') throw new Error('主题标签必须是字符串数组');
      const trimmed = tag.trim();
      if (!trimmed) throw new Error('主题标签不能为空');
      if (trimmed.length > 24) throw new Error('主题标签不能超过 24 字');
      return trimmed;
    });
    if (new Set(tags).size !== tags.length) throw new Error('主题标签不能重复');
    out.tags = tags;
  }
  return out;
}

const token = (name, label, group, alpha = false) => ({ name, label, group, alpha });

export const CORE_TOKENS = [
  token('surface-desk', '桌面', 'surface'),
  token('surface-chrome', '顶栏', 'surface'),
  token('surface-panel', '面板', 'surface'),
  token('surface-menu', '菜单与卡片', 'surface'),
  token('surface-status', '状态栏', 'surface'),

  token('text-primary', '正文', 'text'),
  token('text-secondary', '次级文字', 'text'),
  token('text-tertiary', '三级文字', 'text'),
  token('text-disabled', '禁用文字', 'text'),
  token('on-brand', '按钮文字', 'text'),

  token('line-hairline', '发丝线', 'line', true),
  token('line-soft', '分隔线', 'line', true),
  token('focus', '焦点环', 'line'),

  token('brand', '品牌色', 'brand'),
  token('brand-fill', '实心按钮', 'brand'),
  token('brand-text', '品牌文字', 'brand'),

  token('status-success', '成功', 'status'),
  token('status-warning', '警告', 'status'),
  token('status-danger', '错误', 'status'),
  token('status-danger-fill', '错误按钮', 'status'),
  token('status-danger-text', '错误文字', 'status'),
  token('status-info', '信息', 'status'),

  token('state-hover', '悬停叠加', 'state', true),
  token('state-active', '按下叠加', 'state', true),
  token('state-selected', '选中叠加', 'state', true),
  token('state-disabled', '禁用叠加', 'state', true),
];

export const ADVANCED_TOKENS = [
  token('checker-a', '棋盘格 A', 'canvas'),
  token('checker-b', '棋盘格 B', 'canvas'),
  token('canvas-grid', '像素网格', 'canvas', true),
  token('canvas-edge', '画布边缘', 'canvas', true),
  token('select-ink', '选区主色', 'canvas'),
  token('select-ink-alt', '选区对比色', 'canvas'),
  token('cursor-ink', '光标', 'canvas', true),
  token('onion-prev', '洋葱皮 · 前', 'canvas'),
  token('onion-next', '洋葱皮 · 后', 'canvas'),
  token('guide', '辅助线', 'canvas', true),
];

export const ALL_TOKENS = [...CORE_TOKENS, ...ADVANCED_TOKENS];

const GROUPS = [
  { id: 'surface', label: '表面', mode: 'simple', names: ['surface-desk', 'surface-chrome', 'surface-panel', 'surface-menu', 'surface-status'] },
  { id: 'text', label: '文字', mode: 'simple', names: ['text-primary', 'text-secondary', 'text-tertiary', 'text-disabled', 'on-brand'] },
  { id: 'line', label: '边框与焦点', mode: 'simple', names: ['line-hairline', 'line-soft', 'focus'] },
  { id: 'brand', label: '品牌', mode: 'simple', names: ['brand', 'brand-fill', 'brand-text'] },
  { id: 'status', label: '状态', mode: 'simple', names: ['status-success', 'status-warning', 'status-danger', 'status-danger-fill', 'status-danger-text', 'status-info'] },
  { id: 'state', label: '交互叠加', mode: 'simple', names: ['state-hover', 'state-active', 'state-selected', 'state-disabled'] },
  { id: 'canvas', label: '画布与辅助色', mode: 'advanced', names: ['checker-a', 'checker-b', 'canvas-grid', 'canvas-edge', 'select-ink', 'select-ink-alt', 'cursor-ink', 'onion-prev', 'onion-next', 'guide'] },
];

export const THEME_GROUPS = GROUPS.map((group) => ({
  ...group,
  tokens: group.names.map((name) => ALL_TOKENS.find((entry) => entry.name === name)),
}));

const ALL_NAMES = ALL_TOKENS.map((entry) => entry.name);

// ---------- colour parsing ----------

function clamp01(value) {
  return Math.min(1, Math.max(0, value));
}

function clamp255(value) {
  return Math.min(255, Math.max(0, Math.round(value)));
}

function hex2(value) {
  return clamp255(value).toString(16).padStart(2, '0').toUpperCase();
}

/** Accept #RGB/#RGBA/#RRGGBB/#RRGGBBAA and rgb/rgba (legacy or spaced). */
export function parseColor(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  const hex = /^#([0-9a-f]{3,8})$/i.exec(text);
  if (hex) {
    const digits = hex[1];
    if (digits.length === 3 || digits.length === 4) {
      return {
        r: parseInt(digits[0] + digits[0], 16),
        g: parseInt(digits[1] + digits[1], 16),
        b: parseInt(digits[2] + digits[2], 16),
        a: digits.length === 4 ? parseInt(digits[3] + digits[3], 16) / 255 : 1,
      };
    }
    if (digits.length === 6 || digits.length === 8) {
      return {
        r: parseInt(digits.slice(0, 2), 16),
        g: parseInt(digits.slice(2, 4), 16),
        b: parseInt(digits.slice(4, 6), 16),
        a: digits.length === 8 ? parseInt(digits.slice(6, 8), 16) / 255 : 1,
      };
    }
    return null;
  }
  const rgb = /^rgba?\(\s*([^)]+?)\s*\)$/i.exec(text);
  if (!rgb) return null;
  const parts = rgb[1].split(/[\s,/]+/).filter(Boolean);
  if (parts.length < 3) return null;
  const channel = (part) => {
    const number = parseFloat(part);
    if (!Number.isFinite(number)) return NaN;
    return part.trim().endsWith('%') ? (number / 100) * 255 : number;
  };
  const r = channel(parts[0]);
  const g = channel(parts[1]);
  const b = channel(parts[2]);
  let a = 1;
  if (parts[3] != null) {
    const number = parseFloat(parts[3]);
    if (!Number.isFinite(number)) return null;
    a = parts[3].trim().endsWith('%') ? number / 100 : number;
  }
  if (![r, g, b].every(Number.isFinite)) return null;
  return { r: clamp255(r), g: clamp255(g), b: clamp255(b), a: clamp01(a) };
}

/** Canonical storage form: #RRGGBB unless the colour needs alpha. */
export function toHex(color) {
  if (!color) return null;
  const base = `#${hex2(color.r)}${hex2(color.g)}${hex2(color.b)}`;
  return color.a != null && color.a < 0.999 ? `${base}${hex2(clamp01(color.a) * 255)}` : base;
}

export function normalizeColor(value) {
  return toHex(parseColor(value));
}

export function withAlpha(value, alpha) {
  const color = parseColor(value);
  return color ? toHex({ ...color, a: clamp01(alpha) }) : null;
}

function darken(value, amount) {
  const color = parseColor(value);
  if (!color) return null;
  const scale = 1 - amount;
  return toHex({ ...color, r: color.r * scale, g: color.g * scale, b: color.b * scale });
}

function over(top, bottom) {
  const a = top.a + bottom.a * (1 - top.a);
  if (a <= 0) return { r: 0, g: 0, b: 0, a: 0 };
  return {
    r: (top.r * top.a + bottom.r * bottom.a * (1 - top.a)) / a,
    g: (top.g * top.a + bottom.g * bottom.a * (1 - top.a)) / a,
    b: (top.b * top.a + bottom.b * bottom.a * (1 - top.a)) / a,
    a,
  };
}

function luminance(color) {
  const channel = (value) => {
    const c = value / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(color.r) + 0.7152 * channel(color.g) + 0.0722 * channel(color.b);
}

export function contrastRatio(foreground, background, backdrop) {
  const base = parseColor(background) || { r: 0, g: 0, b: 0, a: 1 };
  const behind = parseColor(backdrop) || { r: 0, g: 0, b: 0, a: 1 };
  const bg = over(base, behind);
  const fg = over(parseColor(foreground) || { r: 0, g: 0, b: 0, a: 1 }, bg);
  const l1 = luminance(fg);
  const l2 = luminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function backdropFor(base) {
  return base === 'light' ? '#FFFFFF' : '#000000';
}

function flattenOver(color, backdrop) {
  const flat = over(parseColor(color) || { r: 0, g: 0, b: 0, a: 1 }, parseColor(backdrop) || { r: 0, g: 0, b: 0, a: 1 });
  return toHex({ ...flat, a: 1 });
}

/**
 * The eight pairs the editor shows. Text roles are checked against every
 * surface and the row reports the worst one, so the hard gate cannot miss a
 * menu/status bar that the user made unreadable while the panel still passes.
 * The panel is composited with the theme's panelAlpha: floating panels are
 * translucent, and an opaque-panel check would let a 4.5:1 theme fail in use.
 */
export function contrastRows(theme) {
  const colors = theme?.colors || {};
  const backdrop = backdropFor(theme?.base);
  const options = sanitizeOptions(theme?.base, theme?.options);
  const desk = flattenOver(colors['surface-desk'], backdrop);
  const panelColor = withAlpha(colors['surface-panel'], options.panelAlpha) || colors['surface-panel'];
  const surfaces = [
    ['surface-desk', '桌面', desk],
    ['surface-chrome', '顶栏', flattenOver(colors['surface-chrome'], desk)],
    ['surface-panel', '面板', flattenOver(panelColor, desk)],
    ['surface-menu', '卡片', flattenOver(colors['surface-menu'], desk)],
    ['surface-status', '状态栏', flattenOver(colors['surface-status'], desk)],
  ];
  const minFor = (foreground) => surfaces.reduce((worst, [, label, background]) => {
    const ratio = contrastRatio(foreground, background, backdrop);
    return ratio < worst.ratio ? { ratio, label } : worst;
  }, { ratio: Infinity, label: '卡片' });
  const textRow = (key, label, foreground, min) => {
    const worst = minFor(foreground);
    return { key, label: `${label} / ${worst.label}`, ratio: worst.ratio, min, pass: worst.ratio + 1e-9 >= min };
  };
  const filledRow = (key, label, foreground, background) => {
    const ratio = contrastRatio(foreground, background, backdrop);
    return { key, label, ratio, min: 4.5, pass: ratio + 1e-9 >= 4.5 };
  };
  const textMin = theme?.base === 'hc' ? 7 : 4.5;
  return [
    textRow('primary', '正文', colors['text-primary'], textMin),
    textRow('secondary', '次级文字', colors['text-secondary'], 4.5),
    textRow('tertiary', '三级文字', colors['text-tertiary'], 4.5),
    textRow('brand', '品牌文字', colors['brand-text'], 4.5),
    textRow('danger', '错误文字', colors['status-danger-text'], 4.5),
    textRow('success', '成功状态', colors['status-success'], 4.5),
    filledRow('button', '按钮文字 / 实心按钮', colors['on-brand'], colors['brand-fill']),
    filledRow('danger-button', '按钮文字 / 错误按钮', colors['on-brand'], colors['status-danger-fill']),
  ];
}

export function contrastFailures(theme) {
  return contrastRows(theme).filter((row) => !row.pass);
}

// ---------- options ----------

export function defaultOptions(base = 'dark') {
  return {
    shadowStrength: 1,
    blur: base === 'hc' ? 24 : 20,
    panelAlpha: base === 'light' ? 0.92 : base === 'hc' ? 0.96 : 0.90,
    lineStrength: base === 'hc' ? 0.58 : base === 'light' ? 0.26 : 0.18,
  };
}

function number(value, fallback, min, max) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

export function sanitizeOptions(base, raw) {
  const defaults = defaultOptions(base);
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    ...source,
    shadowStrength: number(source.shadowStrength, defaults.shadowStrength, 0, 1),
    blur: Math.round(number(source.blur, defaults.blur, 0, 48)),
    panelAlpha: number(source.panelAlpha, defaults.panelAlpha, 0.5, 1),
    lineStrength: number(source.lineStrength, defaults.lineStrength, 0, 1),
  };
}

/**
 * Workspace background metadata. The Blob lives in `themeAssets`; the theme
 * only carries its id and display options. An invalid reference becomes null
 * so a broken import does not half-apply a missing image.
 */
export function sanitizeBackground(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const assetId = typeof raw.assetId === 'string' && /^[\w.-]+$/.test(raw.assetId)
    ? raw.assetId
    : null;
  if (!assetId) return null;
  return {
    ...raw,
    assetId,
    fit: ['cover', 'contain', 'tile'].includes(raw.fit) ? raw.fit : 'cover',
    opacity: number(raw.opacity, 1, 0, 1),
    blur: Math.round(number(raw.blur, 0, 0, 40)),
    dim: number(raw.dim, 0.35, 0, 1),
  };
}

// ---------- validation / serialisation ----------

export function newThemeId() {
  const suffix = globalThis.crypto?.randomUUID
    ? globalThis.crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `custom-${suffix}`;
}

/**
 * Normalise a theme from IDB or a JSON file. Unknown top-level fields, extra
 * colour keys and extra option keys survive; a missing/invalid core role or an
 * unknown schema version is refused so a broken file never half-applies.
 */
export function validateTheme(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('主题必须是 JSON 对象');
  }
  const schema = raw.schemaVersion == null ? THEME_SCHEMA_VERSION : raw.schemaVersion;
  if (schema !== THEME_SCHEMA_VERSION) {
    throw new Error(`不支持的主题版本 ${schema}`);
  }
  const name = String(raw.name ?? '').replace(/\s+/g, ' ').trim();
  if (!name) throw new Error('主题名称不能为空');
  if (name.length > 60) throw new Error('主题名称不能超过 60 字');
  if (!THEME_BASES.includes(raw.base)) throw new Error('主题基础必须是 dark / light / hc');
  const colors = raw.colors;
  if (!colors || typeof colors !== 'object' || Array.isArray(colors)) {
    throw new Error('主题缺少 colors');
  }
  const normalized = { ...colors };
  for (const entry of CORE_TOKENS) {
    const value = normalizeColor(colors[entry.name]);
    if (!value) throw new Error(`缺少或非法的颜色：${entry.name}`);
    normalized[entry.name] = value;
  }
  for (const entry of ADVANCED_TOKENS) {
    if (colors[entry.name] == null) continue;
    const value = normalizeColor(colors[entry.name]);
    if (!value) throw new Error(`非法的颜色：${entry.name}`);
    normalized[entry.name] = value;
  }
  const metadata = sanitizeMetadata(raw);
  const id = typeof raw.id === 'string' && /^[\w.-]+$/.test(raw.id) ? raw.id : newThemeId();
  return {
    ...raw,
    ...metadata,
    schemaVersion: THEME_SCHEMA_VERSION,
    id,
    name,
    base: raw.base,
    builtin: false,
    colors: normalized,
    options: sanitizeOptions(raw.base, raw.options),
    background: sanitizeBackground(raw.background),
    homeBackground: sanitizeBackground(raw.homeBackground),
    overrides: raw.overrides && typeof raw.overrides === 'object' && !Array.isArray(raw.overrides)
      ? raw.overrides
      : {},
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : new Date().toISOString(),
    updatedAt: metadata.updatedAt || (typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString()),
  };
}

export function serializeTheme(theme) {
  return `${JSON.stringify(theme, null, 2)}\n`;
}

export function themeFileName(name) {
  const base = String(name || 'theme')
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return `${base || 'theme'}.json`;
}

export function createThemeFrom(source, name) {
  const now = new Date().toISOString();
  return {
    schemaVersion: THEME_SCHEMA_VERSION,
    id: newThemeId(),
    name,
    base: source.base,
    builtin: false,
    colors: { ...source.colors },
    options: sanitizeOptions(source.base, source.options),
    background: source.background ? { ...source.background } : null,
    homeBackground: source.homeBackground ? { ...source.homeBackground } : null,
    overrides: source.overrides ? JSON.parse(JSON.stringify(source.overrides)) : {},
    createdAt: now,
    updatedAt: now,
  };
}

// ---------- inline CSS variables ----------

const root = globalThis.document?.documentElement || null;
const appliedVars = new Map();

// The head anti-FOUC script applies the cached custom vars before the modules
// load; seed them so a later built-in apply can remove them.
function seedCachedVars() {
  if (appliedVars.size) return;
  const cached = globalThis.__themeAppliedVars;
  if (!cached || typeof cached !== 'object') return;
  for (const [name, value] of Object.entries(cached)) {
    if (name.startsWith('--') && typeof value === 'string') appliedVars.set(name, value);
  }
}
seedCachedVars();

export function applyThemeVars(vars) {
  if (!root) return;
  seedCachedVars();
  for (const [name, value] of Object.entries(vars || {})) {
    if (!name.startsWith('--') || typeof value !== 'string') continue;
    root.style.setProperty(name, value);
    appliedVars.set(name, value);
  }
  for (const name of [...appliedVars.keys()]) {
    if (!Object.prototype.hasOwnProperty.call(vars || {}, name)) {
      root.style.removeProperty(name);
      appliedVars.delete(name);
    }
  }
}

export function clearThemeVars() {
  seedCachedVars();
  if (!root) {
    appliedVars.clear();
    return;
  }
  for (const name of [...appliedVars.keys()]) root.style.removeProperty(name);
  appliedVars.clear();
}

export function activeThemeVars() {
  seedCachedVars();
  return Object.fromEntries(appliedVars);
}

/** Read one built-in theme's real computed values without leaving a flash. */
export function readBuiltinTheme(base) {
  if (!root) throw new Error('主题读取需要浏览器环境');
  const previousTheme = root.dataset.theme;
  const previousMode = root.dataset.themeMode;
  const previousId = root.dataset.themeId;
  const previousVars = activeThemeVars();
  clearThemeVars();
  root.dataset.theme = base;
  const style = getComputedStyle(root);
  const colors = {};
  for (const entry of ALL_TOKENS) {
    const value = normalizeColor(style.getPropertyValue(`--${entry.name}`).trim());
    if (value) colors[entry.name] = value;
  }
  const missing = CORE_TOKENS.filter((entry) => !colors[entry.name]).map((entry) => entry.name);
  const panel = parseColor(style.getPropertyValue('--surface-panel-alpha').trim());
  const line = parseColor(style.getPropertyValue('--line-strong').trim());
  if (previousTheme) root.dataset.theme = previousTheme;
  else delete root.dataset.theme;
  if (previousMode) root.dataset.themeMode = previousMode;
  else delete root.dataset.themeMode;
  if (previousId) root.dataset.themeId = previousId;
  else delete root.dataset.themeId;
  applyThemeVars(previousVars);
  if (missing.length) throw new Error(`内置主题缺少令牌：${missing.join(', ')}`);
  const defaults = defaultOptions(base);
  return {
    base,
    colors,
    options: {
      ...defaults,
      panelAlpha: panel?.a ?? defaults.panelAlpha,
      lineStrength: line?.a ?? defaults.lineStrength,
    },
  };
}

function shadowVars(base, strength) {
  if (strength === 1) return {};
  const light = base === 'light';
  const hc = base === 'hc';
  const scale = (value) => Math.round(value * strength * 1000) / 1000;
  const ink = (alpha) => `rgba(0, 0, 0, ${scale(alpha)})`;
  const rim = (alpha) => (light
    ? `rgba(0, 0, 0, ${alpha})`
    : `rgba(${hc ? '244, 235, 221' : '255, 255, 255'}, ${alpha})`);
  if (light) {
    return {
      '--shadow-float': `0 0 0 .5px ${rim(0.06)}, 0 1px 2px ${ink(0.06)}, 0 6px 16px -2px ${ink(0.06)}, 0 18px 40px -8px ${ink(0.09)}`,
      '--shadow-menu': `0 0 0 .5px ${rim(0.07)}, 0 2px 6px ${ink(0.06)}, 0 12px 28px -4px ${ink(0.09)}, 0 32px 64px -12px ${ink(0.14)}`,
      '--shadow-settings-card': `0 0 0 .5px ${rim(0.04)}, 0 1px 2px ${ink(0.05)}, 0 4px 10px -2px ${ink(0.06)}`,
      '--shadow-settings-dialog': `0 0 0 .5px ${rim(0.07)}, 0 2px 6px ${ink(0.06)}, 0 12px 28px -4px ${ink(0.09)}, 0 32px 64px -12px ${ink(0.14)}`,
    };
  }
  if (hc) {
    return {
      '--shadow-float': `0 0 0 1px ${rim(0.20)}, 0 1px 2px ${ink(0.40)}, 0 6px 16px -2px ${ink(0.30)}, 0 18px 40px -8px ${ink(0.30)}`,
      '--shadow-menu': `0 0 0 1px ${rim(0.26)}, 0 2px 6px ${ink(0.42)}, 0 12px 28px -4px ${ink(0.34)}, 0 32px 64px -12px ${ink(0.36)}`,
      '--shadow-settings-card': `0 0 0 .5px ${rim(0.16)}, 0 1px 2px ${ink(0.34)}, 0 4px 10px -2px ${ink(0.26)}`,
      '--shadow-settings-dialog': `0 0 0 1px ${rim(0.18)}, 0 2px 6px ${ink(0.40)}, 0 12px 28px -4px ${ink(0.34)}, 0 32px 64px -12px ${ink(0.36)}`,
    };
  }
  return {
    '--shadow-float': `0 0 0 .5px ${rim(0.10)}, 0 1px 2px ${ink(0.24)}, 0 6px 16px -2px ${ink(0.18)}, 0 18px 40px -8px ${ink(0.20)}`,
    '--shadow-menu': `0 0 0 .5px ${rim(0.12)}, 0 2px 6px ${ink(0.26)}, 0 12px 28px -4px ${ink(0.22)}, 0 32px 64px -12px ${ink(0.26)}`,
    '--shadow-settings-card': `0 0 0 .5px ${rim(0.05)}, 0 1px 2px ${ink(0.24)}, 0 4px 10px -2px ${ink(0.18)}`,
    '--shadow-settings-dialog': `0 0 0 .5px ${rim(0.08)}, 0 2px 6px ${ink(0.28)}, 0 12px 28px -4px ${ink(0.26)}, 0 32px 64px -12px ${ink(0.30)}`,
  };
}

/**
 * Build the inline override map for a custom theme. Core colours come from the
 * theme; derived roles keep the rest of the UI coherent (hover fills, panel
 * alpha, blur, status auxiliaries) without adding a second token name.
 */
export function buildThemeVars(theme) {
  const colors = {};
  for (const entry of ALL_NAMES) {
    const value = normalizeColor(theme?.colors?.[entry]);
    if (value) colors[entry] = value;
  }
  const options = sanitizeOptions(theme?.base, theme?.options);
  const vars = {};
  for (const [name, value] of Object.entries(colors)) vars[`--${name}`] = value;

  if (colors['surface-panel']) vars['--surface-panel-alpha'] = withAlpha(colors['surface-panel'], options.panelAlpha);
  if (colors['brand-fill']) {
    vars['--brand-fill-hover'] = darken(colors['brand-fill'], 0.12);
    vars['--brand-fill-active'] = darken(colors['brand-fill'], 0.24);
  }
  if (colors['text-primary']) vars['--line-strong'] = withAlpha(colors['text-primary'], options.lineStrength);
  if (colors['brand']) vars['--field-focus-bg'] = withAlpha(colors['brand'], 0.10);
  if (colors['surface-menu']) {
    vars['--toast-bg'] = withAlpha(colors['surface-menu'], 0.96);
    vars['--material-float-bg'] = withAlpha(colors['surface-menu'], 0.80);
    vars['--material-float-strong-bg'] = withAlpha(colors['surface-menu'], 0.92);
  }
  if (colors['text-primary']) vars['--material-float-edge'] = withAlpha(colors['text-primary'], 0.16);
  if (colors['surface-panel']) vars['--mobile-save-bg'] = withAlpha(colors['surface-panel'], 0.80);
  if (colors['surface-desk']) vars['--hud-bg'] = withAlpha(colors['surface-desk'], 0.78);
  if (colors['brand-text']) vars['--hud-text'] = colors['brand-text'];
  if (colors['status-info']) vars['--aux-cyan'] = colors['status-info'];
  if (colors['status-warning']) vars['--aux-amber'] = colors['status-warning'];

  const blur = options.blur;
  vars['--material-blur'] = `blur(${blur}px) saturate(150%)`;
  vars['--material-blur-thin'] = `blur(${Math.round(blur * 0.6)}px) saturate(140%)`;
  vars['--material-blur-thick'] = `blur(${Math.round(blur * 1.2)}px) saturate(150%)`;
  vars['--material-settings-head'] = `blur(${Math.round(blur * 1.3)}px) saturate(160%)`;
  Object.assign(vars, shadowVars(theme?.base, options.shadowStrength));
  return vars;
}

/** Six-digit theme-color meta value from an applied variable map. */
export function metaColorFor(vars, fallback = '#1C1C1E') {
  const color = parseColor(vars?.['--surface-chrome'] || vars?.['--surface-desk'] || '');
  return color ? toHex({ ...color, a: 1 }) : fallback;
}

export function swatchesFor(theme) {
  const pick = (name) => normalizeColor(theme?.colors?.[name]) || '#000000';
  return [pick('surface-desk'), pick('surface-panel'), pick('brand-fill')];
}
