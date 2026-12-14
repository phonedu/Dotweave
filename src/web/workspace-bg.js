// Theme surface backgrounds .
//
// Two independent slots share one rule set: the artwork workspace (#stage) and
// the Home screen (#projects-dialog). Images are local theme assets in
// IndexedDB; only the metadata lives in the theme. Panels/cards stay solid.
// Each slot owns its object URL unless the theme editor supplies a draft URL;
// the editor owns that one and revokes it on replace/cancel.

import { loadThemeAsset } from './storage.js';
import { parseColor, toHex } from './themes.js';

const VAR_NAMES = [
  'image',
  'size',
  'repeat',
  'opacity',
  'blur',
  'dim',
  'scrim',
];

const surfaces = {
  workspace: {
    prefix: 'workspace-bg',
    element: () => document.getElementById('stage'),
    rootAttr: 'workspaceBg',
    solid: true,
    request: 0,
    key: null,
    url: null,
    owned: false,
  },
  home: {
    prefix: 'home-bg',
    element: () => document.getElementById('projects-dialog'),
    rootAttr: 'homeBg',
    solid: false,
    request: 0,
    key: null,
    url: null,
    owned: false,
  },
};

function solidOver(top, bottom) {
  const foreground = parseColor(top);
  const background = parseColor(bottom) || { r: 0, g: 0, b: 0, a: 1 };
  if (!foreground) return null;
  const alpha = foreground.a + background.a * (1 - foreground.a);
  if (alpha <= 0) return null;
  return toHex({
    r: (foreground.r * foreground.a + background.r * background.a * (1 - foreground.a)) / alpha,
    g: (foreground.g * foreground.a + background.g * background.a * (1 - foreground.a)) / alpha,
    b: (foreground.b * foreground.a + background.b * background.a * (1 - foreground.a)) / alpha,
    a: 1,
  });
}

/** Compose opaque panel/chrome/menu colours so a translucent theme cannot
 *  let the workspace image show through the "solid" panels. */
function setSolidVars() {
  const style = getComputedStyle(document.documentElement);
  const desk = style.getPropertyValue('--surface-desk').trim();
  const root = document.documentElement;
  const panel = solidOver(style.getPropertyValue('--surface-panel-alpha').trim(), desk);
  const chrome = solidOver(style.getPropertyValue('--surface-status').trim(), desk);
  const menu = solidOver(style.getPropertyValue('--surface-menu').trim(), desk);
  if (panel) root.style.setProperty('--workspace-panel-solid', panel);
  if (chrome) root.style.setProperty('--workspace-chrome-solid', chrome);
  if (menu) root.style.setProperty('--workspace-menu-solid', menu);
}

function clearSolidVars() {
  for (const name of ['--workspace-panel-solid', '--workspace-chrome-solid', '--workspace-menu-solid']) {
    document.documentElement.style.removeProperty(name);
  }
}

function applyVars(surfaceName, background, url) {
  const surface = surfaces[surfaceName];
  const element = surface.element();
  if (!element || !url) return;
  if (surface.solid) setSolidVars();
  const fit = background.fit === 'contain' || background.fit === 'tile' ? background.fit : 'cover';
  const dim = background.dim ?? 0.35;
  element.style.setProperty(`--${surface.prefix}-image`, `url("${url}")`);
  element.style.setProperty(`--${surface.prefix}-size`, fit === 'contain' ? 'contain' : fit === 'tile' ? 'auto' : 'cover');
  element.style.setProperty(`--${surface.prefix}-repeat`, fit === 'tile' ? 'repeat' : 'no-repeat');
  element.style.setProperty(`--${surface.prefix}-opacity`, String(background.opacity ?? 1));
  element.style.setProperty(`--${surface.prefix}-blur`, `${background.blur ?? 0}px`);
  // Home text must stay readable over arbitrary art: tint it with the theme's
  // desk colour and let the user's dim control strengthen/lighten the scrim.
  element.style.setProperty(`--${surface.prefix}-dim`, `rgba(0, 0, 0, ${dim})`);
  element.style.setProperty(`--${surface.prefix}-scrim`, String(0.35 + dim * 0.45));
  document.documentElement.dataset[surface.rootAttr] = 'on';
}

function clearSurface(surfaceName) {
  const surface = surfaces[surfaceName];
  surface.request += 1;
  if (surface.url && surface.owned) URL.revokeObjectURL(surface.url);
  surface.url = null;
  surface.owned = false;
  surface.key = null;
  delete document.documentElement.dataset[surface.rootAttr];
  if (surface.solid) clearSolidVars();
  const element = surface.element();
  if (!element) return;
  for (const name of VAR_NAMES) element.style.removeProperty(`--${surface.prefix}-${name}`);
}

async function applySurface(surfaceName, background, { url = null } = {}) {
  const surface = surfaces[surfaceName];
  const token = ++surface.request;
  if (!background?.assetId) {
    clearSurface(surfaceName);
    return;
  }
  const key = `${JSON.stringify(background)}|${url ? 'draft' : 'stored'}`;
  if (surface.key === key && surface.url) {
    applyVars(surfaceName, background, surface.url);
    return;
  }
  let sourceUrl = url;
  let owned = false;
  if (!sourceUrl) {
    let asset = null;
    try {
      asset = await loadThemeAsset(background.assetId);
    } catch {
      asset = null;
    }
    if (token !== surface.request) return;
    if (!asset?.blob) {
      clearSurface(surfaceName);
      return;
    }
    sourceUrl = URL.createObjectURL(asset.blob);
    owned = true;
  }
  if (token !== surface.request) return;
  if (surface.url && surface.owned) URL.revokeObjectURL(surface.url);
  surface.url = sourceUrl;
  surface.owned = owned;
  surface.key = key;
  applyVars(surfaceName, background, sourceUrl);
}

export function clearWorkspaceBackground() {
  clearSurface('workspace');
}

export function clearHomeBackground() {
  clearSurface('home');
}

/**
 * Apply a theme's workspace background. Pass `url` only for an editor draft:
 * the editor owns that object URL and revokes it itself.
 */
export async function applyWorkspaceBackground(background, { url = null } = {}) {
  await applySurface('workspace', background, { url });
}

/** Apply the Home-screen background; independent of the workspace slot. */
export async function applyHomeBackground(background, { url = null } = {}) {
  await applySurface('home', background, { url });
}
