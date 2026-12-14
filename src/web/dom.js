// DOM handles shared by the shell modules. The module script runs after the
// document is parsed, so these elements always exist.

export const $ = (sel) => document.querySelector(sel);

export const stage = $('#stage');
export const viewCanvas = $('#view');
export const vctx = viewCanvas.getContext('2d');
export const offCanvas = document.createElement('canvas');
export const offCtx = offCanvas.getContext('2d');
export const toastEl = $('#toast');

// CSS custom properties are the single source of colour values. Cache the
// lookups for canvas drawing; theme changes must clear the cache via
// invalidateThemeTokens .
const tokenCache = new Map();

export function cssVar(name) {
  if (!tokenCache.has(name)) {
    tokenCache.set(name, getComputedStyle(document.documentElement).getPropertyValue(name).trim());
  }
  return tokenCache.get(name);
}

export function invalidateThemeTokens() {
  tokenCache.clear();
}
