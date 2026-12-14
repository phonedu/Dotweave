// One authoritative layout mode for the shell. CSS keeps its media queries
// for painting, but JavaScript reads these helpers instead of repeating 820.

import { PREF_KEYS, getString, setString } from './prefs.js';

const NARROW_MAX = 820;

export function layoutMode() {
  return window.innerWidth <= NARROW_MAX ? 'narrow' : 'desktop';
}

export function narrowScreen() {
  return layoutMode() === 'narrow';
}

/** Rail side is a seam for left-hand / T1.5 presets; today it is always left. */
export function railSide() {
  return document.documentElement.dataset.rail === 'right' ? 'right' : 'left';
}

export function handSide() {
  return document.documentElement.dataset.hand === 'left' ? 'left' : 'right';
}

/** Left-hand mirrors the rail/panel slots; theme and T1.5 presets build on it. */
export function setHand(side, persist = true) {
  const hand = side === 'left' ? 'left' : 'right';
  const root = document.documentElement;
  root.dataset.hand = hand;
  root.dataset.rail = hand === 'left' ? 'right' : 'left';
  if (persist) setString(PREF_KEYS.hand, hand);
  window.dispatchEvent(new CustomEvent('layoutchange', { detail: layoutMode() }));
}

export function applyLayoutMode() {
  const root = document.documentElement;
  const next = layoutMode();
  const changed = root.dataset.layout && root.dataset.layout !== next;
  root.dataset.layout = next;
  if (!root.dataset.rail) root.dataset.rail = 'left';
  if (changed) window.dispatchEvent(new CustomEvent('layoutchange', { detail: next }));
}

export function initLayout() {
  const hand = getString(PREF_KEYS.hand, 'right') === 'left' ? 'left' : 'right';
  document.documentElement.dataset.hand = hand;
  document.documentElement.dataset.rail = hand === 'left' ? 'right' : 'left';
  applyLayoutMode();
  const media = window.matchMedia(`(max-width: ${NARROW_MAX}px)`);
  const update = () => applyLayoutMode();
  if (media.addEventListener) media.addEventListener('change', update);
  else media.addListener(update);
  window.addEventListener('resize', update);
}

/**
 * Place a floating panel beside an anchor without hand-written left/top math.
 * `side: 'inline-end'` means the side after the rail (right in LTR today).
 */
export function placeBeside(el, anchor, options = {}) {
  if (!el || !anchor) return;
  const gap = options.gap ?? 10;
  const pad = options.padding ?? 8;
  const side = options.side || (railSide() === 'left' ? 'inline-end' : 'inline-start');
  const rect = anchor.getBoundingClientRect();
  const width = el.offsetWidth;
  const height = el.offsetHeight;
  let left = side === 'inline-end' ? rect.right + gap : rect.left - width - gap;
  if (side === 'inline-end' && left + width > window.innerWidth - pad) {
    left = rect.left - width - gap;
  } else if (side === 'inline-start' && left < pad) {
    left = rect.right + gap;
  }
  left = Math.min(Math.max(pad, left), Math.max(pad, window.innerWidth - width - pad));
  const topAnchor = options.topAnchor || anchor;
  const topRect = topAnchor.getBoundingClientRect();
  let top = topRect.top - 24;
  const minTop = (document.querySelector('#topbar')?.getBoundingClientRect().bottom ?? 0) + pad;
  top = Math.min(Math.max(minTop, top), Math.max(minTop, window.innerHeight - height - pad));
  el.style.left = `${Math.round(left)}px`;
  el.style.top = `${Math.round(top)}px`;
  el.style.maxWidth = `${Math.max(180, window.innerWidth - left - pad)}px`;
}
