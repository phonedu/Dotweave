// Theme controller . Built-ins live in tokens.css; custom themes are
// semantic token overrides loaded from IndexedDB and applied inline. This
// module only resolves the mode, applies it, persists the choice and broadcasts
// themechange. No component ever reads a theme id.

import { PREF_KEYS, getJSON, getString, setJSON, setString, remove } from './prefs.js';
import {
  applyThemeVars,
  buildThemeVars,
  clearThemeVars,
  metaColorFor,
  resolveSystemTheme,
  sanitizeBackground,
  validateTheme,
} from './themes.js';
import { loadTheme } from './storage.js';
import {
  applyHomeBackground,
  applyWorkspaceBackground,
  clearHomeBackground,
  clearWorkspaceBackground,
} from './workspace-bg.js';

// Fixed themes (system/dark/light) cannot be deleted; hc is a deletable
// built-in preset, custom themes are custom:<id>.
export const FIXED_MODES = ['system', 'dark', 'light'];
export const THEME_MODES = [...FIXED_MODES, 'hc'];
export const CUSTOM_PREFIX = 'custom:';
// Also checked by the head anti-FOUC script (index.html); bump both together.
const CACHE_VERSION = 1;

const META_COLORS = {
  dark: '#1C1C1E',
  light: '#F2F2F7',
  hc: '#16130F',
};

const contrastQuery = window.matchMedia('(prefers-contrast: more)');
const schemeQuery = window.matchMedia('(prefers-color-scheme: light)');

let activeTheme = null;
// Theme changes replace hundreds of custom properties at once. Buttons and
// inputs transition colour/background for hover feedback, so without a guard
// every one of them animates from the old theme to the new one (a visible
// full-screen flash). Hold transitions off for the two frames the swap needs.
let switchSeq = 0;

function markThemeSwitch() {
  const root = document.documentElement;
  const seq = ++switchSeq;
  root.dataset.themeSwitching = '';
  const release = () => {
    if (seq !== switchSeq) return;
    delete root.dataset.themeSwitching;
  };
  requestAnimationFrame(() => requestAnimationFrame(release));
}

export function isHighContrastRemoved() {
  return getJSON(PREF_KEYS.themeHcDeleted, false) === true;
}

export function setHighContrastRemoved(removed) {
  if (removed) setJSON(PREF_KEYS.themeHcDeleted, true);
  else remove(PREF_KEYS.themeHcDeleted);
}

export function systemTheme() {
  return resolveSystemTheme({
    contrast: contrastQuery.matches,
    light: schemeQuery.matches,
    hcRemoved: isHighContrastRemoved(),
  });
}

export function isCustomMode(mode = themeMode()) {
  return typeof mode === 'string'
    && mode.startsWith(CUSTOM_PREFIX)
    && mode.length > CUSTOM_PREFIX.length;
}

export function customIdOf(mode = themeMode()) {
  return isCustomMode(mode) ? mode.slice(CUSTOM_PREFIX.length) : null;
}

export function themeMode() {
  const saved = getString(PREF_KEYS.theme, 'dark');
  if (saved === 'hc' && isHighContrastRemoved()) return 'dark';
  if (THEME_MODES.includes(saved) || isCustomMode(saved)) return saved;
  return 'dark';
}

export function resolvedTheme(mode = themeMode()) {
  if (isCustomMode(mode)) return activeTheme?.base || 'dark';
  if (mode === 'hc' && isHighContrastRemoved()) return 'dark';
  return mode === 'system' ? systemTheme() : mode;
}

function setMeta(color) {
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', color || META_COLORS.dark);
}

function announce(mode, theme, customId = null) {
  // The Android shell draws the status/navigation bars over the WebView; keep
  // their icon brightness matched to the applied theme instead of system mode.
  try {
    const bridge = globalThis.dotweaveSystemBars;
    if (bridge && typeof bridge.setDark === 'function') bridge.setDark(theme !== 'light');
  } catch {
    // Optional native bridge: browser/PWA builds have no such object.
  }
  // Consumers (render cache invalidation, settings controls) listen on
  // `document`; dispatching on `window` would never reach them.
  document.dispatchEvent(new CustomEvent('themechange', {
    detail: { mode, theme, customId },
  }));
}

function applyBuiltin(mode, { persist = false, keepCache = false } = {}) {
  markThemeSwitch();
  let next = THEME_MODES.includes(mode) ? mode : 'dark';
  if (next === 'hc' && isHighContrastRemoved()) next = 'dark';
  const resolved = resolvedTheme(next);
  clearThemeVars();
  clearWorkspaceBackground();
  clearHomeBackground();
  activeTheme = null;
  const root = document.documentElement;
  root.dataset.theme = resolved;
  root.dataset.themeMode = next;
  delete root.dataset.themeId;
  delete globalThis.__themeAppliedVars;
  if (!keepCache) remove(PREF_KEYS.themeCache);
  setMeta(META_COLORS[resolved] || META_COLORS.dark);
  if (persist) setString(PREF_KEYS.theme, next);
  announce(next, resolved);
  return resolved;
}

async function applyCached(id) {
  markThemeSwitch();
  const cache = getJSON(PREF_KEYS.themeCache, null);
  if (!cache || cache.v !== CACHE_VERSION || cache.id !== id || !cache.vars || typeof cache.vars !== 'object') {
    return null;
  }
  const base = cache.base === 'light' || cache.base === 'hc' ? cache.base : 'dark';
  clearThemeVars();
  applyThemeVars(cache.vars);
  activeTheme = { id, base };
  const root = document.documentElement;
  root.dataset.theme = base;
  root.dataset.themeMode = `${CUSTOM_PREFIX}${id}`;
  root.dataset.themeId = id;
  setMeta(cache.meta || metaColorFor(cache.vars, META_COLORS[base]));
  globalThis.__themeAppliedVars = cache.vars;
  announce(`${CUSTOM_PREFIX}${id}`, base, id);
  await Promise.all([
    applyWorkspaceBackground(sanitizeBackground(cache.background)),
    applyHomeBackground(sanitizeBackground(cache.homeBackground)),
  ]);
  return base;
}

async function applyCustom(theme, { persist = false } = {}) {
  markThemeSwitch();
  const vars = buildThemeVars(theme);
  clearThemeVars();
  applyThemeVars(vars);
  activeTheme = { id: theme.id, base: theme.base };
  const root = document.documentElement;
  root.dataset.theme = theme.base;
  root.dataset.themeMode = `${CUSTOM_PREFIX}${theme.id}`;
  root.dataset.themeId = theme.id;
  const meta = metaColorFor(vars, META_COLORS[theme.base]);
  setMeta(meta);
  const cache = {
    v: CACHE_VERSION,
    id: theme.id,
    base: theme.base,
    vars,
    meta,
    background: theme.background ?? null,
    homeBackground: theme.homeBackground ?? null,
  };
  setString(PREF_KEYS.themeCache, JSON.stringify(cache));
  globalThis.__themeAppliedVars = vars;
  if (persist) setString(PREF_KEYS.theme, `${CUSTOM_PREFIX}${theme.id}`);
  announce(`${CUSTOM_PREFIX}${theme.id}`, theme.base, theme.id);
  await Promise.all([
    applyWorkspaceBackground(theme.background),
    applyHomeBackground(theme.homeBackground),
  ]);
  return theme.base;
}

/** Live editor preview: applies vars but does not persist or write the cache. */
export function previewTheme(theme, { backgroundUrl = null, homeBackgroundUrl = null } = {}) {
  if (!theme) return null;
  markThemeSwitch();
  const vars = buildThemeVars(theme);
  clearThemeVars();
  applyThemeVars(vars);
  const root = document.documentElement;
  root.dataset.theme = theme.base;
  root.dataset.themeMode = `${CUSTOM_PREFIX}preview`;
  root.dataset.themeId = theme.id || 'preview';
  setMeta(metaColorFor(vars, META_COLORS[theme.base]));
  announce(`${CUSTOM_PREFIX}preview`, theme.base, theme.id || null);
  void applyWorkspaceBackground(theme.background, { url: backgroundUrl });
  void applyHomeBackground(theme.homeBackground, { url: homeBackgroundUrl });
  return theme.base;
}

/** Apply a mode (system/dark/light/hc/custom:<id>); `persist` stores the choice. */
export async function applyTheme(mode, { persist = false } = {}) {
  if (mode === 'hc' && isHighContrastRemoved()) return applyBuiltin('dark', { persist });
  if (isCustomMode(mode)) {
    const id = customIdOf(mode);
    let theme = null;
    let loadError = false;
    try {
      theme = await loadTheme(id);
    } catch (error) {
      loadError = true;
      console.warn('theme load', error);
    }
    if (theme) {
      try {
        theme = validateTheme(theme);
        theme.id = id;
      } catch (error) {
        console.warn('theme invalid', error);
        theme = null;
        remove(PREF_KEYS.themeCache);
        return applyBuiltin('dark', { persist: true });
      }
      if (theme && theme.base) return applyCustom(theme, { persist });
    }
    if (loadError) {
      // A transient IndexedDB failure is not a deleted theme: keep the saved
      // choice and reuse the last painted cache instead of overwriting it.
      const cached = await applyCached(id);
      if (cached) return cached;
      return applyBuiltin('dark', { persist: false, keepCache: true });
    }
    // Resolved but missing: the theme was deleted; fall back for good.
    remove(PREF_KEYS.themeCache);
    return applyBuiltin('dark', { persist: true });
  }
  return applyBuiltin(mode, { persist });
}

function onSystemChange() {
  // A live editor preview owns the screen until it is saved or cancelled.
  if (document.documentElement.dataset.themeMode === `${CUSTOM_PREFIX}preview`) return;
  if (themeMode() === 'system') applyBuiltin('system');
}

/** Read the saved mode, apply it, and subscribe to OS changes. */
export async function initTheme() {
  try {
    await applyTheme(themeMode());
  } catch (error) {
    console.warn('theme init', error);
    applyBuiltin('dark');
  }
  const listener = () => onSystemChange();
  if (contrastQuery.addEventListener) {
    contrastQuery.addEventListener('change', listener);
    schemeQuery.addEventListener('change', listener);
  } else {
    contrastQuery.addListener(listener);
    schemeQuery.addListener(listener);
  }
}
