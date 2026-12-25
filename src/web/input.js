// Pointer, wheel and keyboard input: gestures, pan/zoom, selection and
// shortcuts. This module owns the canvas listeners.

import { state, ui, layerIndex } from './state.js';
import { $, playPageEnter, viewCanvas } from './dom.js';
import { rgbaToPacked, packedToRgba } from './color.js';
import {
  canvasRect,
  toPixel,
  toPixelClamped,
  draw,
  refreshCanvas,
  scheduleCanvasRefresh,
  scheduleDraw,
  zoomAt,
} from './render.js';
import {
  toast,
  updatePosition,
  updateStatus,
  setForeground,
  setMoreOpen,
  setBrush,
  closeTagDialog,
  updateUndoButtons,
  updateContextBar,
  showZoomHud,
} from './chrome.js';
import { afterEdit, scheduleAutosave } from './persistence.js';
import { commandPaletteOpen, closeCommandPalette, handleKey } from './commands.js';
import {
  applyEllipseSelection,
  applyLassoSelection,
  applyRectSelection,
  applyWandSelection,
  cancelTransform,
  clearSelection,
  commitTransform,
  effectiveMode,
  nudgeSelection,
  selectionBounds,
  setSelectionMask,
  syncSelectionFromSession,
} from './selection.js';

function toolColor() {
  return ui.tool === 'eraser' ? [0, 0, 0, 0] : ui.fg;
}

/** True when the current canvas tool writes to the selected layer. */
function mutatesLayer() {
  return ['pencil', 'eraser', 'fill', 'move', 'line', 'rect', 'ellipse'].includes(ui.tool);
}

/** True when the selected layer is a group (drawing targets must skip it). */
function onGroup() {
  if (!state.session) return false;
  const layer = JSON.parse(state.session.layers_json())[layerIndex()];
  return !!(layer && layer.isGroup);
}

function beginGesture(mode, extra, pointerId) {
  state.gesture = Object.assign({ mode, pointerId }, extra);
}

function clearLongPress() {
  if (state.longPress?.timer) clearTimeout(state.longPress.timer);
  state.longPress = null;
}

/** Touch long-press on a draw/shape gesture picks the colour under the finger
 * without committing the previewed stroke. */
function startLongPress(e, p) {
  if (e.pointerType !== 'touch' || !p || !state.gesture) return;
  const mode = state.gesture.mode;
  if (mode !== 'draw' && mode !== 'shape') return;
  clearLongPress();
  const pointerId = e.pointerId;
  const timer = setTimeout(() => {
    if (!state.longPress || state.longPress.pointerId !== pointerId) return;
    if (state.pointers.size !== 1) {
      clearLongPress();
      return;
    }
    if (!state.gesture || state.gesture.pointerId !== pointerId) {
      clearLongPress();
      return;
    }
    try {
      if (state.gesture.mode === 'draw') state.session.cancel_stroke();
      else state.session.cancel_shape();
    } catch {
      // A cancelled/aborted stroke must not block the colour pick.
    }
    state.gesture = null;
    state.longPress = null;
    state.longPressFired = pointerId;
    pickColor(p);
    try {
      navigator.vibrate?.(10);
    } catch {
      // Haptics are optional.
    }
    refreshCanvas();
    updateStatus();
  }, 500);
  state.longPress = { pointerId, timer, x: e.clientX, y: e.clientY };
}


/** Screen-space positions of the 8 transform handles. */
function transformHandles() {
  const t = ui.transform.target;
  const r = canvasRect();
  const box = viewCanvas.getBoundingClientRect();
  const left = box.left + r.x + t.x * ui.zoom;
  const top = box.top + r.y + t.y * ui.zoom;
  const right = left + t.w * ui.zoom;
  const bottom = top + t.h * ui.zoom;
  const midX = (left + right) / 2;
  const midY = (top + bottom) / 2;
  return [
    ['nw', left, top], ['n', midX, top], ['ne', right, top],
    ['w', left, midY], ['e', right, midY],
    ['sw', left, bottom], ['s', midX, bottom], ['se', right, bottom],
  ];
}

/** Handle under the pointer, `'move'` inside the box, or null. */
function transformHit(clientX, clientY) {
  for (const [name, x, y] of transformHandles()) {
    if (Math.hypot(clientX - x, clientY - y) <= 8) return name;
  }
  const t = ui.transform.target;
  const r = canvasRect();
  const box = viewCanvas.getBoundingClientRect();
  const x = clientX - box.left - r.x;
  const y = clientY - box.top - r.y;
  if (x >= t.x * ui.zoom && y >= t.y * ui.zoom
      && x < (t.x + t.w) * ui.zoom && y < (t.y + t.h) * ui.zoom) {
    return 'move';
  }
  return null;
}

/** Update the transform target from a handle drag. */
function resizeTransform(g, p) {
  const start = g.start;
  let left = start.x;
  let top = start.y;
  let right = start.x + start.w;
  let bottom = start.y + start.h;
  if (g.handle.includes('w')) left = Math.max(0, Math.min(p[0], right - 1));
  if (g.handle.includes('e')) right = Math.min(state.cw, Math.max(p[0] + 1, left + 1));
  if (g.handle.includes('n')) top = Math.max(0, Math.min(p[1], bottom - 1));
  if (g.handle.includes('s')) bottom = Math.min(state.ch, Math.max(p[1] + 1, top + 1));
  const corner = g.handle.length === 2;
  if (corner) {
    const ratio = start.w / start.h;
    let w = right - left;
    let h = bottom - top;
    if (w / h > ratio) w = Math.max(1, Math.round(h * ratio));
    else h = Math.max(1, Math.round(w / ratio));
    if (g.handle.includes('w')) left = right - w;
    else right = left + w;
    if (g.handle.includes('n')) top = bottom - h;
    else bottom = top + h;
    left = Math.max(0, left);
    top = Math.max(0, top);
    right = Math.min(state.cw, right);
    bottom = Math.min(state.ch, bottom);
  }
  ui.transform.target = {
    x: left, y: top, w: Math.max(1, right - left), h: Math.max(1, bottom - top),
  };
}

/** Copy a selection shifted by (dx, dy), including its ant edges. */
function translateSelection(selection, dx, dy) {
  if (!selection) return null;
  return {
    ...selection,
    x: selection.x + dx,
    y: selection.y + dy,
    edges: (selection.edges || []).map(([x1, y1, x2, y2]) => [x1 + dx, y1 + dy, x2 + dx, y2 + dy]),
  };
}

// Pixel-perfect: drop the middle point of a 1px L when the outer points are
// diagonally adjacent, so diagonal strokes do not grow a corner pixel.
function isCorner(a, b, c) {
  return (
    Math.abs(c[0] - a[0]) === 1 &&
    Math.abs(c[1] - a[1]) === 1 &&
    ((b[0] === a[0] && b[1] === c[1]) || (b[0] === c[0] && b[1] === a[1]))
  );
}

function endGesture() {
  if (!state.gesture) return;
  const g = state.gesture;
  state.gesture = null;
  try {
    if (g.mode === 'draw') {
      // The pending point is one sample behind so a corner can be dropped.
      if (g.pending) state.session.stroke_to(g.pending[0], g.pending[1]);
      state.session.end_stroke();
    } else if (g.mode === 'shape') state.session.end_shape();
    else if (g.mode === 'move') {
      if (g.bySelection) {
        const last = g.last || g.anchor;
        const dx = last[0] - g.anchor[0];
        const dy = last[1] - g.anchor[1];
        state.session.clear_move_preview();
        if (dx !== 0 || dy !== 0) state.session.move_selection(layerIndex(), ui.frame, dx, dy);
        syncSelectionFromSession();
      } else {
        state.session.end_move();
      }
    } else if (g.mode === 'select') {
      // A tap (allowing for touch jitter) deselects in "new" mode; a real drag
      // commits the shape (or combines it with the current selection).
      const moved = g.lastClient
        ? Math.hypot(g.lastClient[0] - g.startX, g.lastClient[1] - g.startY)
        : 0;
      const draft = ui.selectionDraft;
      const hasLassoPath = g.kind === 'lasso' && draft && draft.points.length >= 3;
      if ((moved < 6 && !hasLassoPath) || !draft) {
        if (g.selectMode === 'new') clearSelection();
      } else if (g.kind === 'lasso') {
        if (draft.points.length >= 3) applyLassoSelection(draft.points, g.selectMode);
      } else if (g.kind === 'ellipse') {
        applyEllipseSelection(draft.x0, draft.y0, draft.x1, draft.y1, g.selectMode);
      } else {
        applyRectSelection(draft.x0, draft.y0, draft.x1, draft.y1, g.selectMode);
      }
      ui.selectionDraft = null;
    }
    state.lastGestureError = null;
  } catch (e) {
    state.lastGestureError = e && (e.message || String(e));
    console.error(e);
  }
  if (g.mode === 'select') {
    // Selecting (or deselecting) changes no document bytes: refresh the
    // overlay without marking the project dirty or scheduling a save.
    refreshCanvas();
    updateStatus();
    updateContextBar();
    updateUndoButtons();
    return;
  }
  if (g.mode === 'transform') {
    // The box only previews; Enter commits, Esc cancels.
    refreshCanvas();
    updateStatus();
    return;
  }
  afterEdit(false);
}

/** Clear the selected pixels of the active layer/frame (one undo step). */
function clearSelectedPixels() {
  const rect = selectionBounds();
  if (!rect) return false;
  state.session.clear_rect(
    layerIndex(), ui.frame,
    rect.x, rect.y, rect.x + rect.w - 1, rect.y + rect.h - 1,
  );
  return true;
}

/** Copy the selected pixels of the active layer/frame into the app clipboard. */
export function copySelection() {
  if (!state.session) return false;
  const rect = selectionBounds();
  if (!rect) {
    toast('先框选要复制的内容');
    return false;
  }
  if (onGroup()) {
    toast('组不能复制，请选择组内图层');
    return false;
  }
  try {
    const pixels = state.session.read_cel_rect(
      layerIndex(), ui.frame,
      rect.x, rect.y, rect.x + rect.w - 1, rect.y + rect.h - 1,
    );
    if (!pixels || pixels.length !== rect.w * rect.h * 4) {
      toast('复制失败：选区像素不可读');
      return false;
    }
    state.clipboard = { ...rect, pixels, mask: ui.selection.bits || null };
    updateStatus();
    toast(`已复制 ${rect.w}×${rect.h}`);
    return true;
  } catch (err) {
    toast(err.message || String(err));
    return false;
  }
}

/** Copy, then clear the selected pixels (one undo step for the clear). */
export function cutSelection() {
  if (!copySelection()) return;
  const rect = selectionBounds();
  if (!rect) return;
  try {
    clearSelectedPixels();
    afterEdit(false);
    toast(`已剪切 ${rect.w}×${rect.h}`);
  } catch (err) {
    toast(`已复制，但删除失败：${err.message || err}`);
  }
}

/** Paste at the selection's top-left, else at the copied position. */
export function pasteClipboard() {
  if (!state.session) return;
  const clip = state.clipboard;
  if (!clip) {
    toast('剪贴板为空');
    return;
  }
  if (onGroup()) {
    toast('组不能粘贴，请选择组内图层');
    return;
  }
  const target = selectionBounds() || { x: clip.x, y: clip.y };
  const x0 = Math.max(0, target.x);
  const y0 = Math.max(0, target.y);
  const x1 = Math.min(state.cw, target.x + clip.w);
  const y1 = Math.min(state.ch, target.y + clip.h);
  if (x1 <= x0 || y1 <= y0) {
    toast('粘贴位置在画布外');
    return;
  }
  const clipped = x0 !== target.x || y0 !== target.y
    || x1 !== target.x + clip.w || y1 !== target.y + clip.h;
  try {
    if (clip.mask) {
      state.session.paste_pixels_masked(
        layerIndex(), ui.frame, target.x, target.y, clip.w, clip.h, clip.pixels, clip.mask,
      );
      setSelectionMask(target.x, target.y, clip.w, clip.h, clip.mask);
    } else {
      state.session.paste_pixels(
        layerIndex(), ui.frame, target.x, target.y, clip.w, clip.h, clip.pixels,
      );
      state.session.set_selection(x0, y0, x1 - x0, y1 - y0);
    }
    syncSelectionFromSession();
    afterEdit(false);
    toast(clipped ? '已粘贴（超出画布的部分已裁掉）' : `已粘贴 ${clip.w}×${clip.h}`);
  } catch (err) {
    toast(err.message || String(err));
  }
}

export function deleteSelection() {
  if (!state.session || !ui.selection) {
    toast('先框选要删除的内容');
    return;
  }
  if (onGroup()) {
    toast('组不能直接绘制，请选择组内图层');
    return;
  }
  try {
    if (clearSelectedPixels()) afterEdit(false);
  } catch (err) {
    toast(err.message || String(err));
  }
}

function onPointerDown(e) {
  if (!state.session) return;
  state.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType });

  if (e.pointerType === 'pen') state.penActive = true;
  if (e.pointerType === 'touch' && state.penActive) {
    state.pointers.delete(e.pointerId);
    return;
  }

  if (state.pointers.size === 2) {
    // A second pointer interrupts the drag. Commit what was drawn instead of
    // cancelling: losing a stroke (e.g. a palm touch on a tablet) is worse than
    // a truncated one.
    clearLongPress();
    if (state.gesture) endGesture();
    const [a, b] = [...state.pointers.values()];
    state.pinch = {
      dist: Math.hypot(a.x - b.x, a.y - b.y) || 1,
      mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
    };
    refreshCanvas();
    return;
  }
  if (state.pointers.size > 2) return;

  try {
    viewCanvas.setPointerCapture(e.pointerId);
  } catch {
    // Synthetic/expired pointers have no active capture target; drawing
    // still works, only capture is lost.
  }
  const p = toPixel(e.clientX, e.clientY);

  if (state.spaceDown || e.button === 1 || ui.tool === 'hand') {
    viewCanvas.classList.add('panning');
    beginGesture('pan', { startX: e.clientX, startY: e.clientY, panX: ui.panX, panY: ui.panY }, e.pointerId);
    return;
  }

  if (ui.transform && e.button === 0) {
    const hit = transformHit(e.clientX, e.clientY);
    if (hit) {
      beginGesture(
        'transform',
        {
          handle: hit,
          start: { ...ui.transform.target },
          anchor: p || toPixelClamped(e.clientX, e.clientY),
        },
        e.pointerId
      );
      return;
    }
    cancelTransform();
    refreshCanvas();
  }

  const selectionTool = ['select', 'select-ellipse', 'select-lasso', 'select-wand'].includes(ui.tool);
  if (e.button === 2 || (e.button === 0 && e.altKey && !selectionTool) || ui.tool === 'eyedropper') {
    if (p) pickColor(p);
    return;
  }
  if (e.button !== 0 || !p) return;

  if (mutatesLayer() && onGroup()) {
    toast('组不能直接绘制，请选择组内图层');
    return;
  }

  const packed = rgbaToPacked(toolColor());
  try {
    switch (ui.tool) {
      case 'pencil':
      case 'eraser': {
        const erase = ui.tool === 'eraser';
        const opacity = erase ? ui.eraserStrength : ui.brushOpacity;
        if (e.shiftKey) {
          // Shift-drag is a straight line from the press point (DRAW-01).
          state.session.begin_shape_brush(
            0, layerIndex(), ui.frame, p[0], p[1], ui.brush, ui.brushShape, opacity, erase, packed
          );
          beginGesture('shape', {}, e.pointerId);
        } else {
          state.session.begin_stroke_brush(
            layerIndex(), ui.frame, p[0], p[1], ui.brush, ui.brushShape, opacity, erase, packed
          );
          beginGesture(
            'draw',
            { last: p, pending: null, pixelPerfect: ui.pixelPerfect && ui.brush === 1 && (ui.tool === 'pencil' || ui.tool === 'eraser') },
            e.pointerId
          );
        }
        break;
      }
      case 'fill':
        state.session.flood_fill_ex(
          layerIndex(), ui.frame, p[0], p[1], packed, !ui.fillGlobal, ui.fillTolerance,
          ui.fillSampleComposite
        );
        afterEdit(false);
        return;
      case 'line':
      case 'rect':
      case 'ellipse': {
        const kind = ui.tool === 'line' ? 0 : ui.tool === 'rect' ? 1 : 2;
        state.session.begin_shape_brush(
          kind, layerIndex(), ui.frame, p[0], p[1], ui.brush, ui.brushShape, ui.brushOpacity, false, packed
        );
        beginGesture('shape', {}, e.pointerId);
        break;
      }
      case 'select':
      case 'select-ellipse':
      case 'select-lasso': {
        const kind = ui.tool === 'select'
          ? 'rect'
          : ui.tool === 'select-ellipse' ? 'ellipse' : 'lasso';
        const selectMode = effectiveMode(e, ui.selectMode);
        const points = kind === 'lasso' ? [p] : null;
        ui.selectionDraft = kind === 'lasso'
          ? { kind, points }
          : { kind, x0: p[0], y0: p[1], x1: p[0], y1: p[1] };
        beginGesture(
          'select',
          { anchor: p, startX: e.clientX, startY: e.clientY, kind, selectMode, points },
          e.pointerId
        );
        break;
      }
      case 'select-wand': {
        const selectMode = effectiveMode(e, ui.selectMode);
        try {
          applyWandSelection(
            layerIndex(), ui.frame, p[0], p[1],
            ui.selectTolerance, ui.selectSampleComposite, selectMode
          );
        } catch (err) {
          toast(err.message || String(err));
          return;
        }
        refreshCanvas();
        updateStatus();
        updateContextBar();
        return;
      }
      case 'move':
        if (state.session.has_selection()) {
          const sel0 = ui.selection
            ? { ...ui.selection, edges: (ui.selection.edges || []).map((edge) => [...edge]) }
            : null;
          beginGesture('move', { anchor: p, bySelection: true, last: p, sel0 }, e.pointerId);
          state.session.set_selection_move_preview(layerIndex(), ui.frame, 0, 0);
        } else {
          state.session.begin_move(layerIndex(), ui.frame);
          beginGesture('move', { anchor: p, bySelection: false }, e.pointerId);
        }
        break;
      default:
        return;
    }
  } catch (err) {
    console.error(err);
    return;
  }
  refreshCanvas();
  if (e.pointerType === 'touch' && state.gesture?.pointerId === e.pointerId) {
    startLongPress(e, p);
  }
}

function onPointerMove(e) {
  const tracked = state.pointers.get(e.pointerId);
  if (tracked) {
    tracked.x = e.clientX;
    tracked.y = e.clientY;
  }
  if (state.longPress?.pointerId === e.pointerId) {
    const dx = e.clientX - state.longPress.x;
    const dy = e.clientY - state.longPress.y;
    if (Math.hypot(dx, dy) > 8) clearLongPress();
  }
  if (state.longPressFired === e.pointerId) return;
  // A rejected palm (or any pointer that did not start this gesture) must not
  // steer a pen stroke or a pinch.
  if (!tracked && (state.pinch || state.gesture)) return;
  if (state.gesture && e.pointerId !== state.gesture.pointerId) return;

  if (state.pinch && state.pointers.size >= 2) {
    const [a, b] = [...state.pointers.values()];
    const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
    const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    ui.panX += mid.x - state.pinch.mid.x;
    ui.panY += mid.y - state.pinch.mid.y;
    zoomAt(mid.x, mid.y, ui.zoom * (dist / state.pinch.dist));
    state.pinch.mid = mid;
    state.pinch.dist = dist;
    scheduleDraw();
    updateStatus();
    showZoomHud();
    return;
  }

  const p = toPixel(e.clientX, e.clientY);
  state.hover = p;
  updatePosition(p);

  if (!state.gesture) {
    scheduleDraw();
    return;
  }

  const coalesced = e.getCoalescedEvents ? e.getCoalescedEvents() : null;
  const events = coalesced && coalesced.length ? coalesced : [e];
  for (const ev of events) {
    let q = toPixel(ev.clientX, ev.clientY);
    if (!q && (state.gesture.mode === 'transform'
        || (state.gesture.mode === 'select' && state.gesture.kind === 'lasso'))) {
      q = toPixelClamped(ev.clientX, ev.clientY);
    }
    if (!q) continue;
    try {
      if (state.gesture.mode === 'draw') {
        const g = state.gesture;
        if (!g.pixelPerfect) {
          state.session.stroke_to(q[0], q[1]);
          g.last = q;
        } else if (!g.pending) {
          g.pending = q;
        } else if (isCorner(g.last, g.pending, q)) {
          g.pending = q;
        } else {
          state.session.stroke_to(g.pending[0], g.pending[1]);
          g.last = g.pending;
          g.pending = q;
        }
      } else if (state.gesture.mode === 'shape') state.session.shape_to(q[0], q[1]);
      else if (state.gesture.mode === 'move') {
        if (state.gesture.bySelection) {
          state.gesture.last = q;
          const dx = q[0] - state.gesture.anchor[0];
          const dy = q[1] - state.gesture.anchor[1];
          ui.selection = translateSelection(state.gesture.sel0, dx, dy);
          state.session.set_selection_move_preview(layerIndex(), ui.frame, dx, dy);
        } else {
          state.session.move_to(q[0] - state.gesture.anchor[0], q[1] - state.gesture.anchor[1]);
        }
      } else if (state.gesture.mode === 'transform') {
        const g = state.gesture;
        if (g.handle === 'move') {
          ui.transform.target = {
            ...g.start,
            x: Math.max(0, Math.min(state.cw - g.start.w, g.start.x + q[0] - g.anchor[0])),
            y: Math.max(0, Math.min(state.ch - g.start.h, g.start.y + q[1] - g.anchor[1])),
          };
        } else {
          resizeTransform(g, q);
        }
      } else if (state.gesture.mode === 'select') {
        const g = state.gesture;
        g.last = q;
        g.lastClient = [ev.clientX, ev.clientY];
        if (g.kind === 'lasso') {
          const last = g.points[g.points.length - 1];
          if ((!last || last[0] !== q[0] || last[1] !== q[1]) && g.points.length < 4096) {
            g.points.push(q);
          }
          ui.selectionDraft = { kind: 'lasso', points: g.points };
        } else {
          const a = g.anchor;
          ui.selectionDraft = {
            kind: g.kind,
            x0: Math.min(a[0], q[0]), y0: Math.min(a[1], q[1]),
            x1: Math.max(a[0], q[0]), y1: Math.max(a[1], q[1]),
          };
        }
      }
    } catch (err) {
      console.error(err);
    }
  }

  if (state.gesture.mode === 'pan') {
    ui.panX = state.gesture.panX + (e.clientX - state.gesture.startX);
    ui.panY = state.gesture.panY + (e.clientY - state.gesture.startY);
    scheduleDraw();
    return;
  }

  scheduleCanvasRefresh();
}

function onPointerUp(e) {
  const known = state.pointers.delete(e.pointerId);
  if (!known) return;
  if (e.pointerType === 'pen') state.penActive = false;
  if (state.longPress?.pointerId === e.pointerId) clearLongPress();
  if (state.longPressFired === e.pointerId) {
    state.longPressFired = 0;
    return;
  }

  if (state.pinch) {
    if (state.pointers.size < 2) {
      state.pinch = null;
      updateStatus();
    }
    return;
  }
  if (state.gesture && e.pointerId !== state.gesture.pointerId) return;

  if (state.gesture && state.gesture.mode !== 'pan') endGesture();
  else if (state.gesture && state.gesture.mode === 'pan') {
    state.gesture = null;
    viewCanvas.classList.remove('panning');
    scheduleAutosave();
  }
}

function pickColor(p) {
  if (ui.sampleCurrentLayer && onGroup()) {
    toast('组没有像素，请选择组内图层或改用合成取色');
    return;
  }
  try {
    const packed = ui.sampleCurrentLayer
      ? state.session.sample_layer(layerIndex(), ui.frame, p[0], p[1])
      : state.session.sample(ui.frame, p[0], p[1]);
    const rgba = packedToRgba(packed);
    setForeground(rgba);
    toast(
      rgba[3] === 0
        ? '取色：透明'
        : `取色 #${rgba.slice(0, 3).map((v) => v.toString(16).padStart(2, '0')).join('')}`
    );
  } catch (e) {
    toast(e.message || String(e));
  }
}

/** Zoom about the middle of the canvas area (keyboard shortcuts). */
function zoomCenter(factor) {
  const box = viewCanvas.getBoundingClientRect();
  zoomAt(box.left + box.width / 2, box.top + box.height / 2, ui.zoom * factor);
  refreshCanvas();
  updateStatus();
  showZoomHud();
}

/** Zoom in/out around the canvas centre (registered as shell commands). */
export function zoomIn() {
  zoomCenter(1.5);
}

export function zoomOut() {
  zoomCenter(1 / 1.5);
}

function isTyping(e) {
  const t = e.target;
  return (
    t &&
    (t.tagName === 'INPUT' ||
      t.tagName === 'TEXTAREA' ||
      t.tagName === 'SELECT' ||
      t.isContentEditable)
  );
}

function dialogOpen() {
  return commandPaletteOpen() || !$('#loss-dialog').hidden || !$('#projects-dialog').hidden
    || !$('#settings-dialog').hidden || !$('#tag-dialog').hidden
    || !$('#new-dialog').hidden || !$('#canvas-dialog').hidden || !$('#export-dialog').hidden
    || !$('#project-action-dialog').hidden || !$('#import-dialog').hidden;
}

function onKeyDown(e) {
  if (!$('#more-menu').hidden && e.key === 'Escape') {
    e.preventDefault();
    setMoreOpen(false);
    return;
  }
  if (dialogOpen()) {
    // Never let tool/Delete shortcuts reach the canvas behind a dialog.
    if (e.key === 'Escape') {
      e.preventDefault();
      const loss = $('#loss-dialog');
      if (commandPaletteOpen()) closeCommandPalette();
      else if (!loss.hidden && loss._cancel) loss._cancel();
      else if (!$('#import-dialog').hidden) $('#import-dialog').hidden = true;
      else if (!$('#tag-dialog').hidden) closeTagDialog();
      else if (!$('#settings-dialog').hidden) $('#settings-dialog').hidden = true;
      else if (!$('#new-dialog').hidden) $('#new-cancel').click();
      else if (!$('#canvas-dialog').hidden) $('#canvas-dialog').hidden = true;
      else {
        $('#projects-dialog').hidden = true;
        playPageEnter();
      }
    }
    return;
  }
  if (isTyping(e)) return;

  if (e.code === 'Space') { state.spaceDown = true; e.preventDefault(); return; }

  if (ui.transform) {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (state.gesture) return;
      try {
        if (commitTransform()) afterEdit(false);
        else {
          refreshCanvas();
          updateStatus();
        }
      } catch (err) {
        toast(err.message || String(err));
      }
      updateContextBar();
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      if (state.gesture && state.gesture.mode === 'transform') state.gesture = null;
      cancelTransform();
      updateContextBar();
      refreshCanvas();
      updateStatus();
      return;
    }
  }

  // Registered commands own every shortcut (palette and keyboard share one
  // registry). Unmodified canvas keys below are gesture state, not commands.
  if (handleKey(e)) return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;

  if (e.code === 'BracketLeft' || e.code === 'BracketRight') {
    e.preventDefault();
    setBrush(ui.brush + (e.code === 'BracketRight' ? 1 : -1));
    return;
  }

  if (ui.selection && e.key.startsWith('Arrow')) {
    const step = e.shiftKey ? 10 : 1;
    const delta = {
      ArrowLeft: [-step, 0],
      ArrowRight: [step, 0],
      ArrowUp: [0, -step],
      ArrowDown: [0, step],
    }[e.key];
    if (delta) {
      e.preventDefault();
      nudgeSelection(delta[0], delta[1]);
      refreshCanvas();
      updateStatus();
      return;
    }
  }

  if (e.key === 'Escape') {
    if (state.gesture && state.gesture.mode === 'shape') {
      e.preventDefault();
      state.session.cancel_shape();
      state.gesture = null;
      refreshCanvas();
      updateStatus();
      return;
    }
    if (state.gesture && state.gesture.mode === 'select') {
      e.preventDefault();
      state.gesture = null;
      ui.selectionDraft = null;
      refreshCanvas();
      return;
    }
    if (ui.selection) {
      e.preventDefault();
      clearSelection();
      refreshCanvas();
      updateStatus();
      updateContextBar();
    }
    return;
  }
}

function onKeyUp(e) {
  if (e.code === 'Space') state.spaceDown = false;
}

// ---- Mobile/browser back navigation ----
// A single history sentinel represents one back-able UI layer. Android's system
// back gesture/button (via WebView history) and browser Back move through the
// same stack: settings detail -> settings -> dialog -> home. Re-arm the sentinel
// after each back while another layer remains. Do not also intercept edge
// touches: on gesture-navigation devices the system back gesture and a JS
// history.back() would race and can make the native activity finish instead.
let backGuard = false;
let ignorePop = 0;
let nativeBack = false;

function overlayOpen(id) {
  const el = document.getElementById(id);
  return Boolean(el && !el.hidden);
}

function projectsOverlayOpen() {
  const dialog = $('#projects-dialog');
  if (!dialog || dialog.hidden) return false;
  const closeRow = dialog.querySelector('.home-close-row');
  return Boolean(closeRow && !closeRow.hidden);
}

function backActionAvailable() {
  if (commandPaletteOpen()) return true;
  for (const id of [
    'loss-dialog', 'import-dialog', 'tag-dialog', 'export-dialog', 'new-dialog',
    'canvas-dialog', 'project-action-dialog', 'settings-dialog',
  ]) {
    if (overlayOpen(id)) return true;
  }
  if (projectsOverlayOpen()) return true;
  return $('#projects-dialog').hidden && state.session !== null;
}

function closeTopBackLayer() {
  if (commandPaletteOpen()) {
    closeCommandPalette();
    return true;
  }
  const loss = $('#loss-dialog');
  if (!loss.hidden) {
    if (typeof loss._cancel === 'function') loss._cancel();
    else $('#loss-cancel').click();
    return true;
  }
  if (!$('#import-dialog').hidden) {
    $('#import-cancel').click();
    return true;
  }
  if (!$('#tag-dialog').hidden) {
    closeTagDialog();
    return true;
  }
  if (!$('#export-dialog').hidden) {
    $('#export-cancel').click();
    return true;
  }
  if (!$('#new-dialog').hidden) {
    $('#new-cancel').click();
    return true;
  }
  if (!$('#canvas-dialog').hidden) {
    $('#canvas-cancel').click();
    return true;
  }
  if (!$('#project-action-dialog').hidden) {
    $('#project-action-cancel').click();
    return true;
  }
  if (!$('#settings-dialog').hidden) {
    if (!$('#settings-back').hidden) $('#settings-back').click();
    else $('#settings-close').click();
    return true;
  }
  if (projectsOverlayOpen()) {
    $('#projects-cancel').click();
    return true;
  }
  if ($('#projects-dialog').hidden && state.session !== null) {
    $('#btn-home').click();
    return true;
  }
  return false;
}

function syncBackGuard() {
  if (nativeBack) return;
  const wanted = backActionAvailable();
  if (wanted && !backGuard) {
    backGuard = true;
    try {
      history.pushState({ pixweftBack: true }, '');
    } catch {
      backGuard = false;
    }
  } else if (!wanted && backGuard) {
    backGuard = false;
    ignorePop += 1;
    history.back();
  } else if (wanted && backGuard && !history.state?.pixweftBack) {
    backGuard = false;
    syncBackGuard();
  }
}

function onHistoryPopState() {
  if (ignorePop > 0) {
    ignorePop -= 1;
    return;
  }
  if (!backGuard) return;
  backGuard = false;
  closeTopBackLayer();
  syncBackGuard();
}

function exitNativeApp() {
  const tauri = window.__TAURI__;
  if (tauri?.app?.exit) {
    void tauri.app.exit(0).catch(() => {});
  } else if (tauri?.core?.invoke) {
    void tauri.core.invoke('plugin:app|exit', { code: 0 }).catch(() => {});
  }
}

async function wireNativeBack() {
  const tauri = window.__TAURI__;
  if (!tauri || !/Android/i.test(navigator.userAgent || '')) return;
  const handler = () => {
    if (backActionAvailable()) closeTopBackLayer();
    else exitNativeApp();
  };
  try {
    if (typeof tauri.app?.onBackButtonPress === 'function') {
      await tauri.app.onBackButtonPress(handler);
    } else if (typeof tauri.event?.listen === 'function') {
      await tauri.event.listen('back-button', handler);
    } else {
      return;
    }
  } catch {
    return;
  }
  nativeBack = true;
  if (backGuard) {
    backGuard = false;
    ignorePop += 1;
    history.back();
  }
}

function wireBackNavigation() {
  const ids = [
    'command-palette', 'loss-dialog', 'import-dialog', 'tag-dialog', 'export-dialog', 'new-dialog',
    'canvas-dialog', 'project-action-dialog', 'settings-dialog', 'projects-dialog',
  ];
  const observer = new MutationObserver(() => syncBackGuard());
  for (const id of ids) {
    const el = document.getElementById(id);
    if (el) observer.observe(el, { attributes: true, attributeFilter: ['hidden'] });
  }
  const shell = $('#settings-shell');
  if (shell) observer.observe(shell, { attributes: true, attributeFilter: ['class'] });
  window.addEventListener('popstate', onHistoryPopState);
  syncBackGuard();
  void wireNativeBack();
}

export function wireInput() {
  viewCanvas.addEventListener('pointerdown', onPointerDown);
  viewCanvas.addEventListener('pointermove', onPointerMove);
  viewCanvas.addEventListener('pointerup', onPointerUp);
  viewCanvas.addEventListener('pointercancel', onPointerUp);
  viewCanvas.addEventListener('pointerleave', () => {
    if (state.gesture) return;
    state.hover = null;
    updatePosition(null);
    scheduleDraw();
  });
  viewCanvas.addEventListener('contextmenu', (e) => e.preventDefault());

  viewCanvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const factor = Math.exp(-e.deltaY * 0.0015);
    zoomAt(e.clientX, e.clientY, ui.zoom * factor);
    scheduleCanvasRefresh();
    updateStatus();
    showZoomHud();
  }, { passive: false });

  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);
  wireBackNavigation();

  // A lost keyup (focus change, alt-tab) would otherwise leave panning stuck on;
  // a lost pointerup would leave a stale pointer behind and swallow the next drag.
  window.addEventListener('blur', resetPointerState);
}

/** Drop transient pointer/key state when focus or visibility is lost. */
export function resetPointerState() {
  state.spaceDown = false;
  state.penActive = false;
  state.pointers.clear();
  state.pinch = null;
  clearLongPress();
  state.longPressFired = 0;
  viewCanvas.classList.remove('panning');
  if (state.gesture && state.gesture.mode === 'select') {
    state.gesture = null;
    ui.selectionDraft = null;
  } else if (state.gesture) {
    endGesture();
  }
}
