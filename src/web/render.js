// Canvas geometry and painting: view math, checkerboard, grid, selection
// overlay and the debug HUD. Everything here is presentation only; document
// bytes come from the wasm session.

import { state, ui, MIN_ZOOM, MAX_ZOOM, DEBUG, layerIndex } from './state.js';
import { stage, viewCanvas, vctx, offCanvas, offCtx, cssVar, invalidateThemeTokens } from './dom.js';
import { rgbaToHex } from './color.js';
import { narrowScreen, railSide } from './layout.js';

export function canvasRect() {
  const w = state.cw * ui.zoom;
  const h = state.ch * ui.zoom;
  return {
    x: (viewCanvas.clientWidth - w) / 2 + ui.panX,
    y: (viewCanvas.clientHeight - h) / 2 + ui.panY,
    w,
    h,
  };
}

export function toPixel(clientX, clientY) {
  const box = viewCanvas.getBoundingClientRect();
  const x = clientX - box.left;
  const y = clientY - box.top;
  const r = canvasRect();
  if (x < r.x || y < r.y || x >= r.x + r.w || y >= r.y + r.h) return null;
  const px = Math.floor((x - r.x) / ui.zoom);
  const py = Math.floor((y - r.y) / ui.zoom);
  if (px < 0 || py < 0 || px >= state.cw || py >= state.ch) return null;
  return [px, py];
}

/** Clamp a pointer to the nearest canvas pixel (for lasso points off-canvas). */
export function toPixelClamped(clientX, clientY) {
  const box = viewCanvas.getBoundingClientRect();
  const r = canvasRect();
  const x = Math.min(r.x + r.w - 1, Math.max(r.x, clientX - box.left));
  const y = Math.min(r.y + r.h - 1, Math.max(r.y, clientY - box.top));
  return [
    Math.min(state.cw - 1, Math.max(0, Math.floor((x - r.x) / ui.zoom))),
    Math.min(state.ch - 1, Math.max(0, Math.floor((y - r.y) / ui.zoom))),
  ];
}

export function clampZoom(z) {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));
}

/** Zoom keeping the canvas pixel under (clientX, clientY) fixed. */
export function zoomAt(clientX, clientY, nextZoom) {
  const box = viewCanvas.getBoundingClientRect();
  const x = clientX - box.left;
  const y = clientY - box.top;
  const r = canvasRect();
  const px = (x - r.x) / ui.zoom;
  const py = (y - r.y) / ui.zoom;
  ui.zoom = clampZoom(nextZoom);
  const w = state.cw * ui.zoom;
  const h = state.ch * ui.zoom;
  const baseX = (viewCanvas.clientWidth - w) / 2;
  const baseY = (viewCanvas.clientHeight - h) / 2;
  ui.panX = x - px * ui.zoom - baseX;
  ui.panY = y - py * ui.zoom - baseY;
}

function viewInsets() {
  const view = viewCanvas.getBoundingClientRect();
  let left = 0;
  let right = 0;
  let bottom = 0;
  if (narrowScreen()) {
    const tools = document.querySelector('#tools');
    if (tools && getComputedStyle(tools).display !== 'none') {
      const rect = tools.getBoundingClientRect();
      if (railSide() === 'right') {
        right = Math.max(0, view.right - rect.left + 12);
      } else {
        left = Math.max(0, rect.right - view.left + 12);
      }
    }
  }
  const timeline = document.querySelector('#timeline');
  if (timeline?.classList.contains('open')) {
    bottom = Math.max(0, view.bottom - timeline.getBoundingClientRect().top + 12);
  }
  return { left, right, bottom };
}

export function fitView() {
  const insets = viewInsets();
  const width = Math.max(1, viewCanvas.clientWidth - insets.left - insets.right);
  const height = Math.max(1, viewCanvas.clientHeight - insets.bottom);
  const sx = width / Math.max(1, state.cw);
  const sy = height / Math.max(1, state.ch);
  const fit = Math.min(sx, sy) * 0.85;
  // Whole-number zoom for normal canvases; allow a fraction when the document
  // is larger than the viewport (1024² on a phone).
  ui.zoom = clampZoom(fit >= 1 ? Math.floor(fit) : fit);
  ui.panX = (insets.left - insets.right) / 2;
  ui.panY = -insets.bottom / 2;
}

let checkerColors = null;
// Built checkerboards keyed by geometry and theme. Rebuilding the whole board
// with per-cell fillRect on every stroke frame costs ~13 ms; reuse the bitmap
// while the canvas rect and checker cells stay put.
const checkerCache = new Map();
const CHECKER_CACHE_LIMIT = 8;

// Canvas overlays read the same tokens as the chrome. The checker pattern is a
// cached bitmap, so a theme switch must invalidate both caches.
function checkerPair() {
  if (!checkerColors) {
    checkerColors = { a: cssVar('--checker-a'), b: cssVar('--checker-b') };
  }
  return checkerColors;
}

export function invalidateTheme() {
  checkerColors = null;
  checkerCache.clear();
  invalidateThemeTokens();
}

// Only a canvas-facing token needs a repaint. The theme editor previews on
// every colour change; redrawing a 1024²×64 document for a UI-only colour
// would make editing crawl. `brand`/`status-danger` are included because the
// selection overlay and eraser cursor read them.
const CANVAS_THEME_TOKENS = [
  'checker-a', 'checker-b', 'canvas-grid', 'canvas-edge',
  'select-ink', 'select-ink-alt', 'cursor-ink',
  'onion-prev', 'onion-next', 'guide', 'brand', 'status-danger',
];
let lastCanvasTheme = null;

function canvasThemeKey() {
  return CANVAS_THEME_TOKENS.map((name) => cssVar(`--${name}`)).join('|');
}

document.addEventListener('themechange', () => {
  // Read the new values after clearing the token cache; reading first would
  // compare the previous theme's cached colours and skip every repaint.
  invalidateTheme();
  const key = canvasThemeKey();
  if (key === lastCanvasTheme) return;
  lastCanvasTheme = key;
  if (state.session) draw();
});

function hexRgb(value) {
  const match = /^#?([0-9a-f]{6})$/i.exec((value || '').trim());
  if (!match) return null;
  const n = parseInt(match[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/**
 * Pixel grid ink has to contrast with the canvas, not with the UI chrome.
 * A white document in the dark theme used to get `--canvas-grid`
 * (rgba(255,255,255,.06)), which is invisible. Composite a translucent
 * document background over the checker midpoint before choosing the ink.
 */
function gridStroke() {
  const [red, green, blue, alpha] = state.background;
  if (alpha <= 0) return cssVar('--canvas-grid');
  const pair = checkerPair();
  const a = hexRgb(pair.a) || [255, 255, 255];
  const b = hexRgb(pair.b) || [255, 255, 255];
  const ratio = alpha / 255;
  const mix = (i) => (red * ratio + ((a[i] + b[i]) / 2) * (1 - ratio));
  const luminance = 0.2126 * mix(0) + 0.7152 * mix(1) + 0.0722 * mix(2);
  const strong = document.documentElement.dataset.theme === 'hc';
  return luminance > 140
    ? `rgba(0,0,0,${strong ? '.34' : '.16'})`
    : `rgba(255,255,255,${strong ? '.34' : '.16'})`;
}

function paintChecker(r, cell) {
  // Fill each cell directly in device pixels. Scaling a CanvasPattern makes
  // some browsers and WebViews smooth the board at high zoom; fractional
  // fillRect bounds can also anti-alias cell edges. Whole-pixel scanlines
  // keep every checker cell a hard-edged rectangle anchored to the canvas
  // origin, so it follows panning and the 4-pixel grid.
  const dpr = window.devicePixelRatio || 1;
  const dx0 = Math.round(Math.max(r.x, 0) * dpr);
  const dy0 = Math.round(Math.max(r.y, 0) * dpr);
  const dx1 = Math.round(Math.min(r.x + r.w, viewCanvas.clientWidth) * dpr);
  const dy1 = Math.round(Math.min(r.y + r.h, viewCanvas.clientHeight) * dpr);
  if (dx0 >= dx1 || dy0 >= dy1) return;
  const originX = r.x * dpr;
  const originY = r.y * dpr;
  const cellPx = Math.max(1, cell * dpr);
  const pair = checkerPair();
  // Round the float geometry so a zoom in/out landing on the same pixel grid
  // reuses its board instead of rebuilding it on a 1e-13 float difference.
  const key = `${dx0}|${dy0}|${dx1}|${dy1}|${originX.toFixed(2)}|${originY.toFixed(2)}|${cellPx.toFixed(2)}|${pair.a}|${pair.b}`;
  let board = checkerCache.get(key);
  if (!board) {
    board = document.createElement('canvas');
    board.width = dx1 - dx0;
    board.height = dy1 - dy0;
    const bctx = board.getContext('2d');
    for (let dy = dy0; dy < dy1; dy++) {
      const y = dy + 0.5;
      const row = Math.floor((y - originY) / cellPx);
      let dx = dx0;
      while (dx < dx1) {
        const col = Math.floor((dx + 0.5 - originX) / cellPx);
        const boundary = originX + (col + 1) * cellPx;
        const end = Math.min(dx1, Math.max(dx + 1, Math.ceil(boundary)));
        bctx.fillStyle = ((row + col) & 1) === 0 ? pair.a : pair.b;
        bctx.fillRect(dx - dx0, dy - dy0, end - dx, 1);
        dx = end;
      }
    }
    checkerCache.set(key, board);
    if (checkerCache.size > CHECKER_CACHE_LIMIT) {
      checkerCache.delete(checkerCache.keys().next().value);
    }
  }
  const tf = vctx.getTransform();
  vctx.save();
  vctx.setTransform(1, 0, 0, 1, 0, 0);
  vctx.drawImage(board, dx0, dy0);
  vctx.setTransform(tf);
  vctx.restore();
}

// Display pipeline counters . Cheap to maintain and surfaced in the
// debug HUD/tests to prove partial updates and rAF coalescing are actually used.
const stats = {
  renders: 0,
  full: 0,
  partial: 0,
  clean: 0,
  draws: 0,
  bytes: 0,
  renderMs: 0,
  drawMs: 0,
  lastRenderMs: 0,
  lastDrawMs: 0,
  lastRect: null,
};

export function renderStats() {
  return { ...stats, lastRect: stats.lastRect ? [...stats.lastRect] : null };
}

/**
 * Bring the offscreen frame buffer and the view canvas up to date.
 *
 * The wasm session returns only the dirty rect (`render_region`): a stroke on a
 * 1024² canvas ships a few KB instead of copying the whole 4 MiB frame across
 * the boundary and through a full `putImageData`. When the document cache is
 * clean (pure overlay change: selection, hover, background), only the view is
 * redrawn.
 */
export function refreshCanvas() {
  if (!state.session) return;
  const started = performance.now();
  const bytes = state.session.render_region(ui.frame);
  if (bytes.length === 0) {
    stats.clean += 1;
    draw();
    return;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const x = view.getUint32(0, true);
  const y = view.getUint32(4, true);
  const w = view.getUint32(8, true);
  const h = view.getUint32(12, true);
  if (!state.imageData || state.imageData.width !== state.cw || state.imageData.height !== state.ch) {
    offCanvas.width = state.cw;
    offCanvas.height = state.ch;
    state.imageData = offCtx.createImageData(state.cw, state.ch);
  }
  const rowBytes = w * 4;
  const data = state.imageData.data;
  for (let row = 0; row < h; row += 1) {
    const src = 16 + row * rowBytes;
    const dst = ((y + row) * state.cw + x) * 4;
    data.set(bytes.subarray(src, src + rowBytes), dst);
  }
  offCtx.putImageData(state.imageData, 0, 0, x, y, w, h);
  const elapsed = performance.now() - started;
  stats.renderMs += elapsed;
  stats.lastRenderMs = elapsed;
  stats.renders += 1;
  stats.bytes += bytes.length;
  stats.lastRect = [x, y, w, h];
  if (x === 0 && y === 0 && w === state.cw && h === state.ch) stats.full += 1;
  else stats.partial += 1;
  draw();
}

// rAF coalescing: pointer moves arrive faster than the display refreshes, and
// hover/pan only need a repaint, not a document re-render. One callback per
// frame owns the work.
let scheduledFrame = 0;
let scheduledMode = null;

/** Coalesce a full `refreshCanvas` (render + draw) to the next frame. */
export function scheduleCanvasRefresh() {
  if (scheduledMode === 'refresh') return;
  if (scheduledFrame) cancelAnimationFrame(scheduledFrame);
  scheduledMode = 'refresh';
  scheduledFrame = requestAnimationFrame(() => {
    scheduledFrame = 0;
    scheduledMode = null;
    refreshCanvas();
  });
}

/** Coalesce a view-only repaint (hover, pan, pinch) to the next frame. */
export function scheduleDraw() {
  if (scheduledFrame) return;
  scheduledMode = 'draw';
  scheduledFrame = requestAnimationFrame(() => {
    scheduledFrame = 0;
    scheduledMode = null;
    draw();
  });
}

let hudEl = null;

/** `?debug=1` overlay: everything a geometry bug report needs, on screen. */
function updateHud(p) {
  if (!DEBUG) return;
  if (!hudEl) {
    hudEl = document.createElement('pre');
    hudEl.id = 'hud';
    stage.appendChild(hudEl);
  }
  const r = canvasRect();
  let celOffset = 'none';
  if (state.session) {
    const raw = state.session.cel_offset_json(layerIndex(), ui.frame);
    if (raw && raw !== 'null') {
      try {
        const o = JSON.parse(raw);
        celOffset = `${o[0]},${o[1]}`;
      } catch { /* ignore */ }
    }
  }
  hudEl.textContent = [
    `doc     ${state.cw}×${state.ch}`,
    `zoom    ${ui.zoom}`,
    `view    ${viewCanvas.clientWidth}×${viewCanvas.clientHeight}`,
    `rect    ${Math.round(r.x)},${Math.round(r.y)} ${Math.round(r.w)}×${Math.round(r.h)}`,
    `pan     ${Math.round(ui.panX)},${Math.round(ui.panY)}`,
    `cel off ${celOffset}`,
    `fg      ${rgbaToHex(ui.fg)} a=${ui.fg[3]}`,
    `pt      ${p ? `${p[0]},${p[1]}` : '—'}`,
    `dpr     ${window.devicePixelRatio}`,
  ].join('\n');
}

export function draw() {
  const started = performance.now();
  stats.draws += 1;
  const dpr = window.devicePixelRatio || 1;
  const w = viewCanvas.clientWidth;
  const h = viewCanvas.clientHeight;
  const bw = Math.max(1, Math.round(w * dpr));
  const bh = Math.max(1, Math.round(h * dpr));
  if (viewCanvas.width !== bw || viewCanvas.height !== bh) {
    viewCanvas.width = bw;
    viewCanvas.height = bh;
  }
  vctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  vctx.clearRect(0, 0, w, h);

  const r = canvasRect();

  vctx.save();
  vctx.beginPath();
  vctx.rect(r.x, r.y, r.w, r.h);
  vctx.clip();
  // Checker cells track the canvas pixel grid (4 px per cell) so the backdrop
  // reads as background rather than as sprite content.
  const cell = Math.max(6, ui.zoom * 4);
  paintChecker(r, cell);
  if (state.background[3] > 0) {
    const [red, green, blue, alpha] = state.background;
    vctx.fillStyle = `rgba(${red},${green},${blue},${alpha / 255})`;
    vctx.fillRect(r.x, r.y, r.w, r.h);
  }
  // Reference images are a tracing aid: behind the artwork, inside the canvas
  // clip, and never part of the document or exports.
  const reference = ui.reference;
  if (reference?.visible && reference.image && reference.opacity > 0) {
    const image = reference.image;
    const iw = image.naturalWidth || image.width;
    const ih = image.naturalHeight || image.height;
    if (iw > 0 && ih > 0) {
      const scale = Math.min(r.w / iw, r.h / ih);
      const dw = iw * scale;
      const dh = ih * scale;
      vctx.save();
      vctx.globalAlpha = reference.opacity / 100;
      vctx.imageSmoothingEnabled = true;
      vctx.drawImage(image, r.x + (r.w - dw) / 2, r.y + (r.h - dh) / 2, dw, dh);
      vctx.restore();
    }
  }
  vctx.restore();

  vctx.imageSmoothingEnabled = false;
  vctx.drawImage(offCanvas, r.x, r.y, r.w, r.h);

  if (ui.grid && ui.zoom >= 4) {
    vctx.strokeStyle = gridStroke();
    vctx.lineWidth = 1;
    vctx.beginPath();
    for (let x = 1; x < state.cw; x++) {
      const gx = Math.round(r.x + x * ui.zoom) + 0.5;
      vctx.moveTo(gx, r.y);
      vctx.lineTo(gx, r.y + r.h);
    }
    for (let y = 1; y < state.ch; y++) {
      const gy = Math.round(r.y + y * ui.zoom) + 0.5;
      vctx.moveTo(r.x, gy);
      vctx.lineTo(r.x + r.w, gy);
    }
    vctx.stroke();
  }

  if (ui.symmetry !== 'none') {
    const axisX = r.x + (state.cw / 2) * ui.zoom;
    const axisY = r.y + (state.ch / 2) * ui.zoom;
    vctx.save();
    vctx.strokeStyle = cssVar('--guide');
    vctx.lineWidth = 1;
    vctx.setLineDash([5, 4]);
    vctx.beginPath();
    if (ui.symmetry === 'vertical' || ui.symmetry === 'both') {
      const x = Math.round(axisX) + 0.5;
      vctx.moveTo(x, r.y);
      vctx.lineTo(x, r.y + r.h);
    }
    if (ui.symmetry === 'horizontal' || ui.symmetry === 'both') {
      const y = Math.round(axisY) + 0.5;
      vctx.moveTo(r.x, y);
      vctx.lineTo(r.x + r.w, y);
    }
    vctx.stroke();
    vctx.restore();
  }

  vctx.strokeStyle = cssVar('--canvas-edge');
  vctx.lineWidth = 1;
  vctx.strokeRect(r.x + 0.5, r.y + 0.5, r.w - 1, r.h - 1);

  if (ui.selection) {
    const s = ui.selection;
    vctx.save();
    vctx.setLineDash([4, 3]);
    vctx.strokeStyle = cssVar('--select-ink');
    vctx.lineWidth = 1;
    vctx.beginPath();
    for (const [x1, y1, x2, y2] of s.edges || []) {
      vctx.moveTo(r.x + x1 * ui.zoom + 0.5, r.y + y1 * ui.zoom + 0.5);
      vctx.lineTo(r.x + x2 * ui.zoom + 0.5, r.y + y2 * ui.zoom + 0.5);
    }
    vctx.stroke();
    vctx.restore();
  }

  if (ui.selectionDraft) {
    const d = ui.selectionDraft;
    vctx.save();
    vctx.setLineDash([4, 3]);
    vctx.strokeStyle = cssVar('--select-ink');
    vctx.lineWidth = 1;
    vctx.beginPath();
    if (d.kind === 'lasso') {
      d.points.forEach(([x, y], index) => {
        const px = r.x + x * ui.zoom + 0.5;
        const py = r.y + y * ui.zoom + 0.5;
        if (index === 0) vctx.moveTo(px, py);
        else vctx.lineTo(px, py);
      });
      if (d.points.length > 1) {
        const [x, y] = d.points[0];
        vctx.lineTo(r.x + x * ui.zoom + 0.5, r.y + y * ui.zoom + 0.5);
      }
    } else if (d.kind === 'ellipse') {
      const x = r.x + Math.min(d.x0, d.x1) * ui.zoom;
      const y = r.y + Math.min(d.y0, d.y1) * ui.zoom;
      const w = (Math.abs(d.x1 - d.x0) + 1) * ui.zoom;
      const h = (Math.abs(d.y1 - d.y0) + 1) * ui.zoom;
      vctx.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
    } else {
      vctx.rect(
        r.x + Math.min(d.x0, d.x1) * ui.zoom + 0.5,
        r.y + Math.min(d.y0, d.y1) * ui.zoom + 0.5,
        (Math.abs(d.x1 - d.x0) + 1) * ui.zoom - 1,
        (Math.abs(d.y1 - d.y0) + 1) * ui.zoom - 1
      );
    }
    vctx.stroke();
    vctx.restore();
  }

  if (ui.transform) {
    const t = ui.transform.target;
    const x = r.x + t.x * ui.zoom;
    const y = r.y + t.y * ui.zoom;
    const w = t.w * ui.zoom;
    const h = t.h * ui.zoom;
    vctx.save();
    vctx.strokeStyle = cssVar('--brand');
    vctx.lineWidth = 1;
    vctx.setLineDash([]);
    vctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
    const handles = [
      [x, y], [x + w / 2, y], [x + w, y],
      [x, y + h / 2], [x + w, y + h / 2],
      [x, y + h], [x + w / 2, y + h], [x + w, y + h],
    ];
    vctx.fillStyle = cssVar('--brand');
    for (const [hx, hy] of handles) {
      vctx.fillRect(Math.round(hx) - 3, Math.round(hy) - 3, 6, 6);
    }
    vctx.beginPath();
    vctx.arc(x + w / 2, y + h / 2, 2, 0, Math.PI * 2);
    vctx.fill();
    vctx.restore();
  }

  if (state.hover && ui.zoom >= 4) {
    const brushTool = ui.tool === 'pencil' || ui.tool === 'eraser';
    const size = brushTool ? ui.brush : 1;
    const half = Math.floor(size / 2);
    const x = r.x + (state.hover[0] - half) * ui.zoom + 0.5;
    const y = r.y + (state.hover[1] - half) * ui.zoom + 0.5;
    const w = size * ui.zoom - 1;
    const eraser = ui.tool === 'eraser';
    vctx.save();
    vctx.lineWidth = 1;
    // Solid ink first, then a dashed light stroke: the two-tone ants stay
    // visible on both white and dark canvas content.
    vctx.strokeStyle = cssVar('--cursor-ink');
    vctx.beginPath();
    if (brushTool && ui.brushShape === 'circle' && size > 1) {
      vctx.ellipse(x + w / 2, y + w / 2, w / 2, w / 2, 0, 0, Math.PI * 2);
    } else {
      vctx.rect(x, y, w, w);
    }
    vctx.stroke();
    vctx.strokeStyle = eraser ? cssVar('--status-danger') : cssVar('--select-ink');
    vctx.setLineDash(eraser ? [3, 3] : [4, 3]);
    vctx.stroke();
    vctx.restore();
  }

  updateHud(state.hover);
  const elapsed = performance.now() - started;
  stats.drawMs += elapsed;
  stats.lastDrawMs = elapsed;
}
