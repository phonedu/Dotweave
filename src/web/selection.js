// Selection shell state.
//
// The WASM session owns the authoritative mask (rectangle or 1-bit mask). This
// module mirrors it into `ui.selection` for the status bar and the marquee,
// keeps a ready-to-draw boundary, and wraps the selection commands.

import { state, ui, layerIndex } from './state.js';
import { toast } from './chrome.js';

/** Hex bits are row-major, least-significant-bit first. */
function bitSet(bytes, width, x, y) {
  const index = y * width + x;
  const byte = bytes[index >> 3];
  return byte !== undefined && (byte & (1 << (index & 7))) !== 0;
}

function hexBytes(bits) {
  const bytes = new Uint8Array(bits.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = parseInt(bits.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

/** Boundary segments in canvas pixels: `[x1,y1,x2,y2]`. */
function buildEdges(mask) {
  const { x, y, w, h, bits } = mask;
  if (!bits) {
    return [
      [x, y, x + w, y],
      [x + w, y, x + w, y + h],
      [x + w, y + h, x, y + h],
      [x, y + h, x, y],
    ];
  }
  const bytes = hexBytes(bits);
  const inside = (px, py) => {
    const ix = px - x;
    const iy = py - y;
    return ix >= 0 && iy >= 0 && ix < w && iy < h && bitSet(bytes, w, ix, iy);
  };
  const edges = [];
  for (let iy = 0; iy < h; iy += 1) {
    for (let ix = 0; ix < w; ix += 1) {
      if (!bitSet(bytes, w, ix, iy)) continue;
      const px = x + ix;
      const py = y + iy;
      if (!inside(px, py - 1)) edges.push([px, py, px + 1, py]);
      if (!inside(px, py + 1)) edges.push([px, py + 1, px + 1, py + 1]);
      if (!inside(px - 1, py)) edges.push([px, py, px, py + 1]);
      if (!inside(px + 1, py)) edges.push([px + 1, py, px + 1, py + 1]);
    }
  }
  return edges;
}

/** Replace `ui.selection` with the session's authoritative mask. */
export function syncSelectionFromSession() {
  if (!state.session) {
    ui.selection = null;
    return;
  }
  const raw = state.session.selection_mask_json();
  if (!raw || raw === 'null') {
    ui.selection = null;
    return;
  }
  const mask = JSON.parse(raw);
  mask.edges = buildEdges(mask);
  ui.selection = mask;
}

/** Bounds of the current selection, or null. */
export function selectionBounds() {
  const s = ui.selection;
  return s ? { x: s.x, y: s.y, w: s.w, h: s.h } : null;
}

/** Push a mask (bounds + optional hex bits) into the session and UI. */
export function setSelectionMask(x, y, w, h, bits) {
  if (!state.session) return;
  state.session.set_selection_mask(x, y, w, h, bits);
  syncSelectionFromSession();
}

export function applyRectSelection(x0, y0, x1, y1, mode) {
  if (!state.session) return;
  state.session.select_rect(x0, y0, x1, y1, mode);
  syncSelectionFromSession();
}

export function applyEllipseSelection(x0, y0, x1, y1, mode) {
  if (!state.session) return;
  state.session.select_ellipse(x0, y0, x1, y1, mode);
  syncSelectionFromSession();
}

export function applyLassoSelection(points, mode) {
  if (!state.session || points.length < 3) return;
  state.session.select_lasso(JSON.stringify(points), mode);
  syncSelectionFromSession();
}

export function applyWandSelection(layer, frame, x, y, tolerance, sampleComposite, mode) {
  if (!state.session) return;
  state.session.select_wand(layer, frame, x, y, tolerance, sampleComposite, mode);
  syncSelectionFromSession();
}

export function selectAll() {
  if (!state.session) return;
  state.session.select_all();
  syncSelectionFromSession();
}

export function invertSelection() {
  if (!state.session) return;
  state.session.invert_selection();
  syncSelectionFromSession();
}

export function clearSelection() {
  ui.selection = null;
  ui.selectionDraft = null;
  ui.transform = null;
  if (state.session) state.session.clear_selection();
}

/** Move the mask itself; returns whether a selection remains. */
export function nudgeSelection(dx, dy) {
  if (!state.session || !ui.selection || state.gesture) return false;
  const remains = state.session.nudge_selection(dx, dy);
  syncSelectionFromSession();
  return remains;
}


/** Flip the selected pixels in place (horizontal or vertical). */
export function flipSelection(horizontal) {
  const b = selectionBounds();
  if (!state.session || !b) return false;
  ui.transform = null;
  const changed = state.session.transform_selection(
    layerIndex(), ui.frame, b.x, b.y, b.w, b.h,
    Boolean(horizontal), !horizontal, 0
  );
  syncSelectionFromSession();
  return changed;
}

/** Rotate the selected pixels by 0–3 clockwise quarter turns. */
export function rotateSelection(quarter) {
  const b = selectionBounds();
  if (!state.session || !b) return false;
  ui.transform = null;
  const turns = ((quarter % 4) + 4) % 4;
  const w = turns % 2 === 1 ? b.h : b.w;
  const h = turns % 2 === 1 ? b.w : b.h;
  if (w > state.cw || h > state.ch) {
    toast('画布太小，旋转后的选区放不下');
    return false;
  }
  let x = Math.floor((2 * b.x + b.w - w) / 2);
  let y = Math.floor((2 * b.y + b.h - h) / 2);
  x = Math.max(0, Math.min(x, Math.max(0, state.cw - w)));
  y = Math.max(0, Math.min(y, Math.max(0, state.ch - h)));
  const changed = state.session.transform_selection(
    layerIndex(), ui.frame, x, y, w, h, false, false, turns
  );
  syncSelectionFromSession();
  return changed;
}

/** Crop the document to the selection; the caller refreshes the view/canvas. */
export function cropSelection() {
  if (!state.session || !ui.selection) return false;
  ui.transform = null;
  const changed = state.session.crop_to_selection();
  syncSelectionFromSession();
  return changed;
}

/** Enter the interactive scale box (8 handles). */
export function beginTransform() {
  const b = selectionBounds();
  if (!b) return false;
  ui.transform = { target: { ...b } };
  return true;
}

export function cancelTransform() {
  ui.transform = null;
}

/** Commit the scale box; returns whether pixels changed. */
export function commitTransform() {
  const t = ui.transform;
  if (!state.session || !t) return false;
  const { target } = t;
  const changed = state.session.transform_selection(
    layerIndex(), ui.frame, target.x, target.y, target.w, target.h, false, false, 0
  );
  ui.transform = null;
  syncSelectionFromSession();
  return changed;
}

/** Selection mode from the toolbar plus the Shift/Alt overrides. */
export function effectiveMode(event, base) {
  if (event.shiftKey && event.altKey) return 'intersect';
  if (event.shiftKey) return 'add';
  if (event.altKey) return 'subtract';
  return base;
}
