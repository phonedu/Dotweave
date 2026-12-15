// Frames, cels, tags, playback, onion skin and the timeline panel. Extracted
// from chrome.js ; chrome re-exports this module's public API.

import { state, ui, layerIndex } from './state.js';
import { $ } from './dom.js';
import { refreshCanvas, fitView } from './render.js';
import { narrowScreen } from './layout.js';
import { PREF_KEYS, getJSON, getString, setJSON, setString } from './prefs.js';
import { hexToRgba, rgbaToHex, rgbaToPacked } from './color.js';
import {
  toast, notifyEdit, refreshLayersFromTimeline,
  updateStatusFromTimeline, refreshLayerThumbnailsFromTimeline,
} from './bridge.js';
import { groupDepth } from './layer-tree.js';
import { ICONS, LAYER_COLORS, svg } from './glyphs.js';

let timelineGeneration = 0;

function paintFrameThumbnail(canvas, index, size = 36) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const rgba = state.session.frame_thumbnail(index, size);
  ctx.putImageData(new ImageData(new Uint8ClampedArray(rgba), size, size), 0, 0);
}

let frameThumbTimer = 0;

/** Repaint the active frame's thumbnail after a stroke (debounced). */
export function refreshActiveFrameThumbnail() {
  if (!state.session) return;
  clearTimeout(frameThumbTimer);
  frameThumbTimer = setTimeout(() => {
    const canvas = document.querySelector(`.frame-block[data-index="${ui.frame}"] canvas.frame-thumb`);
    if (canvas && state.session) paintFrameThumbnail(canvas, ui.frame, canvas.width || 36);
  }, 120);
}

/** Frames as `{id, durationMs}`; empty when the session is not ready. */
export function frameList() {
  if (!state.session) return [];
  try {
    return JSON.parse(state.session.frames_json());
  } catch {
    return [];
  }
}

/** Link state per frame for the selected layer (`{frame, hasCel, linkGroup}`). */
function layerLinks() {
  if (!state.session) return [];
  try {
    return JSON.parse(state.session.cel_links_json(layerIndex()));
  } catch {
    return [];
  }
}

function tagList() {
  if (!state.session) return [];
  try {
    return JSON.parse(state.session.tags_json());
  } catch {
    return [];
  }
}

function frameIndexById(id) {
  return frameList().findIndex((frame) => frame.id === id);
}

function tagSequence(tag) {
  const frames = frameList();
  const a = frameIndexById(tag.from);
  const b = frameIndexById(tag.to);
  if (a < 0 || b < 0) return [];
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  const forward = [];
  for (let i = lo; i <= hi; i += 1) forward.push(i);
  const reverse = [...forward].reverse();
  if (tag.direction === "reverse") return reverse;
  if (tag.direction === "ping_pong") return forward.concat(reverse.slice(1, -1));
  if (tag.direction === "ping_pong_reverse") return reverse.concat(forward.slice(1, -1));
  return forward;
}

function playbackSequence() {
  const frames = frameList();
  if (!ui.playTag) return frames.map((_, index) => index);
  const tag = tagList().find((item) => item.id === ui.playTag);
  if (!tag) {
    ui.playTag = null;
    return frames.map((_, index) => index);
  }
  return tagSequence(tag);
}

function tagColor(color) {
  return `rgba(${color.r},${color.g},${color.b},${color.a / 255})`;
}

/** Rebuild the tag strip; clicking selects the playback range. */
export function refreshTags() {
  const strip = $('#tag-strip');
  if (!strip) return;
  strip.textContent = '';
  const track = document.createElement('div');
  track.className = 'tag-track';
  const grid = $('#timeline-grid');
  const layerW = Number.parseFloat(grid?.style.getPropertyValue('--tl-layer-w')) || (narrowScreen() ? 120 : 160);
  const frameW = Number.parseFloat(grid?.style.getPropertyValue('--tl-frame-w')) || (narrowScreen() ? 48 : 56);
  const frameCount = Math.max(1, frameList().length);
  track.style.width = `${layerW + frameCount * frameW}px`;
  strip.appendChild(track);

  for (const tag of tagList()) {
    const a = frameIndexById(tag.from);
    const b = frameIndexById(tag.to);
    if (a < 0 || b < 0) continue;
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'tag-chip' + (ui.playTag === tag.id ? ' active' : '');
    const luminance = 0.2126 * tag.color.r + 0.7152 * tag.color.g + 0.0722 * tag.color.b;
    if (luminance > 150) chip.classList.add('light');
    chip.style.setProperty('--tag-color', tagColor(tag.color));
    chip.style.left = `${layerW + lo * frameW + 2}px`;
    chip.style.width = `${Math.max(32, (hi - lo + 1) * frameW - 4)}px`;
    const name = document.createElement('span');
    name.textContent = tag.name;
    const range = document.createElement('span');
    range.className = 'tag-range';
    range.textContent = `${lo + 1}–${hi + 1}`;
    chip.append(name, range);
    chip.title = `${tag.name} · 帧 ${lo + 1}–${hi + 1} · 点击选中范围，双击编辑`;
    chip.setAttribute('role', 'listitem');
    chip.addEventListener('click', () => {
      clearTimeout(tagClickTimer);
      tagClickTimer = setTimeout(() => {
        if (ui.playTag === tag.id) {
          ui.playTag = null;
          stopPlayback();
        } else {
          ui.playTag = tag.id;
          const sequence = tagSequence(tag);
          if (sequence.length) {
            stopPlayback();
            selectFrame(sequence[0]);
            startPlayback();
          }
        }
        refreshTags();
        updateFrameControls();
      }, 180);
    });
    chip.addEventListener('dblclick', (event) => {
      event.preventDefault();
      clearTimeout(tagClickTimer);
      openTagDialog(tag);
    });
    track.appendChild(chip);
  }

  const add = document.createElement('button');
  add.type = 'button';
  add.id = 'tag-add';
  add.textContent = '+ 标签';
  add.title = '新建动画标签';
  add.addEventListener('click', () => openTagDialog(null));
  strip.appendChild(add);
  if (ui.playTag && !tagList().some((tag) => tag.id === ui.playTag)) ui.playTag = null;
}

let tagEditId = null;
let tagClickTimer = 0;

export function closeTagDialog() {
  const dialog = $('#tag-dialog');
  if (dialog) dialog.hidden = true;
  tagEditId = null;
}

export function openTagDialog(tag) {
  const dialog = $('#tag-dialog');
  const frames = frameList();
  if (!dialog || !state.session || !frames.length) return;
  stopPlayback();
  tagEditId = tag ? tag.id : null;
  $('#tag-dialog-title').textContent = tag ? '编辑标签' : '新建标签';
  $('#tag-name').value = tag ? tag.name : '';
  const from = $('#tag-from');
  const to = $('#tag-to');
  for (const select of [from, to]) {
    select.textContent = '';
    frames.forEach((frame, index) => {
      const option = document.createElement('option');
      option.value = frame.id;
      option.textContent = `帧 ${index + 1}`;
      select.appendChild(option);
    });
  }
  const currentId = frames[Math.min(ui.frame, frames.length - 1)].id;
  from.value = tag ? tag.from : currentId;
  to.value = tag ? tag.to : currentId;
  $('#tag-color').value = tag ? rgbaToHex([tag.color.r, tag.color.g, tag.color.b]) : '#FFD60A';
  $('#tag-direction').value = tag ? tag.direction : 'forward';
  $('#tag-delete').hidden = !tag;
  dialog.hidden = false;
  $('#tag-name').focus();
}

export function saveTag() {
  if (!state.session) return;
  const name = $('#tag-name').value.trim();
  if (!name) {
    toast('标签名不能为空');
    return;
  }
  if (new TextEncoder().encode(name).length > 200) {
    toast('标签名过长（最多 200 字节）');
    return;
  }
  const from = $('#tag-from').value;
  const to = $('#tag-to').value;
  const direction = $('#tag-direction').value;
  const packed = rgbaToPacked(hexToRgba($('#tag-color').value));
  const before = state.session.tags_json();
  try {
    if (tagEditId) {
      state.session.update_tag(tagEditId, name, from, to, packed, direction);
    } else {
      state.session.add_tag(name, from, to, packed, direction);
    }
  } catch (e) {
    toast(e.message || String(e));
    return;
  }
  const changed = state.session.tags_json() !== before;
  closeTagDialog();
  if (changed) notifyEdit(true);
  refreshTags();
}

export function deleteTag() {
  if (!state.session || !tagEditId) return;
  stopPlayback();
  try {
    state.session.remove_tag(tagEditId);
  } catch (e) {
    toast(e.message || String(e));
    return;
  }
  if (ui.playTag === tagEditId) ui.playTag = null;
  closeTagDialog();
  notifyEdit(true);
  refreshTags();
}

/** Select a layer + frame from the timeline matrix. */
let selectedCells = new Set();
let cellAnchor = null;
let multiSelectMode = false;
let selectionDocId = null;
let selectionSignature = '';

const cellKey = (layer, frame) => `${layer}:${frame}`;

function selectedEntries() {
  return [...selectedCells].map((key) => {
    const [layer, frame] = key.split(':').map(Number);
    return { layer, frame };
  });
}

function clearCellSelection() {
  selectedCells.clear();
  cellAnchor = null;
  multiSelectMode = false;
  syncMultiModeButton();
}

function syncMultiModeButton() {
  const button = $('#tl-multi-mode');
  if (!button) return;
  button.textContent = `多选模式：${multiSelectMode ? '开' : '关'}`;
  button.classList.toggle('active', multiSelectMode);
  button.setAttribute('aria-pressed', String(multiSelectMode));
}

/** Touch-friendly multi-select: while on, plain cell taps toggle selection. */
export function toggleCellMultiSelect() {
  multiSelectMode = !multiSelectMode;
  if (!multiSelectMode) {
    selectedCells.clear();
    cellAnchor = null;
    updateTimelineSelection();
  }
  syncMultiModeButton();
  toast(multiSelectMode ? '多选模式：点 Cell 累加' : '多选模式已关闭');
}

function syncBatchMenu() {
  const multi = selectedCells.size > 1;
  const frames = new Set(selectedEntries().map((entry) => entry.frame));
  const link = document.querySelector('#timeline-more [data-tl-action="batch-link"]');
  const unlink = document.querySelector('#timeline-more [data-tl-action="batch-unlink"]');
  const duration = document.querySelector('#timeline-more [data-tl-action="batch-duration"]');
  if (link) link.disabled = !multi;
  if (unlink) unlink.disabled = !multi;
  if (duration) duration.disabled = !multi || frames.size < 2;
}

function selectTimelineCell(layerId, frameIndex, options = {}) {
  if (!state.session) return;
  const layers = JSON.parse(state.session.layers_json());
  const targetLayer = layers.findIndex((item) => item.id === layerId);
  if (targetLayer < 0) return;
  const frameCount = Math.max(1, frameList().length);
  const frame = Math.min(Math.max(0, frameIndex), frameCount - 1);
  if (options.shift) {
    const anchor = cellAnchor
      && cellAnchor.layer < layers.length
      && cellAnchor.frame < frameCount
      ? cellAnchor
      : { layer: targetLayer, frame };
    const l0 = Math.min(anchor.layer, targetLayer);
    const l1 = Math.max(anchor.layer, targetLayer);
    const f0 = Math.min(anchor.frame, frame);
    const f1 = Math.max(anchor.frame, frame);
    selectedCells.clear();
    for (let layer = l0; layer <= l1; layer += 1) {
      for (let index = f0; index <= f1; index += 1) {
        selectedCells.add(cellKey(layer, index));
      }
    }
  } else if (options.toggle || multiSelectMode) {
    const key = cellKey(targetLayer, frame);
    if (selectedCells.has(key)) selectedCells.delete(key);
    else selectedCells.add(key);
    if (!selectedCells.size) selectedCells.add(key);
    cellAnchor = { layer: targetLayer, frame };
  } else {
    selectedCells.clear();
    selectedCells.add(cellKey(targetLayer, frame));
    cellAnchor = { layer: targetLayer, frame };
  }
  ui.layerId = layers[targetLayer].id;
  refreshLayersFromTimeline();
  selectFrame(frame, true);
}

function transactionResult(raw) {
  let data = null;
  try { data = JSON.parse(raw); } catch { /* fall through */ }
  if (!data || data.ok === false) {
    const error = data?.error;
    throw new Error(error?.message || (typeof raw === 'string' ? raw : '事务失败'));
  }
  return data;
}

/** Run `fn` in one wasm transaction and reject on encoded `ok:false`. */
export function withSessionTransaction(label, fn) {
  if (!state.session) throw new Error('没有打开的工程');
  let active = false;
  try {
    transactionResult(state.session.begin_transaction(label));
    active = true;
    fn();
    transactionResult(state.session.commit_transaction());
    active = false;
  } catch (error) {
    if (active) {
      try { transactionResult(state.session.rollback_transaction()); } catch { /* ignore */ }
    }
    throw error;
  }
}

/** Batch-link each selected cell to the nearest earlier Cel on its layer. */
export function batchLinkSelectedCells() {
  if (!state.session || selectedCells.size < 2) return false;
  const layers = JSON.parse(state.session.layers_json());
  const cache = new Map();
  const ops = [];
  for (const { layer, frame } of selectedEntries()) {
    if (!cache.has(layer)) {
      try { cache.set(layer, JSON.parse(state.session.cel_links_json(layer))); }
      catch { cache.set(layer, []); }
    }
    const links = cache.get(layer);
    if (links[frame]?.linkGroup) continue;
    let target = -1;
    for (let i = frame - 1; i >= 0; i -= 1) {
      if (links[i]?.hasCel) { target = i; break; }
    }
    if (target < 0) continue;
    ops.push({ layer, frame, target });
    links[frame] = { ...(links[frame] || {}), hasCel: true, linkGroup: 'batch' };
  }
  if (!ops.length) {
    toast('所选 Cel 没有可链接的前一帧');
    return false;
  }
  try {
    withSessionTransaction('批量链接 Cel', () => {
      for (const op of ops) state.session.link_cel(op.layer, op.frame, op.target);
    });
  } catch (e) {
    toast(e.message || String(e));
    return false;
  }
  clearCellSelection();
  notifyEdit(true);
  toast(`已链接 ${ops.length} 个 Cel`);
  return true;
}

/** Unlink every linked Cel in the selection in one transaction. */
export function batchUnlinkSelectedCells() {
  if (!state.session || selectedCells.size < 2) return false;
  const ops = [];
  for (const { layer, frame } of selectedEntries()) {
    let links = [];
    try { links = JSON.parse(state.session.cel_links_json(layer)); } catch { /* empty */ }
    if (links[frame]?.linkGroup) ops.push({ layer, frame });
  }
  if (!ops.length) {
    toast('所选 Cel 没有链接');
    return false;
  }
  try {
    withSessionTransaction('批量断链 Cel', () => {
      for (const op of ops) state.session.unlink_cel(op.layer, op.frame);
    });
  } catch (e) {
    toast(e.message || String(e));
    return false;
  }
  clearCellSelection();
  notifyEdit(true);
  toast(`已断开 ${ops.length} 个链接`);
  return true;
}

/** Apply the current duration input to every distinct frame in the selection. */
export function batchApplyDuration(value) {
  if (!state.session || selectedCells.size < 2) return false;
  const ms = Math.round(Number(value));
  if (!Number.isFinite(ms) || ms < 1 || ms > 60000) {
    toast('帧时长需在 1–60000 ms');
    return false;
  }
  const frames = [...new Set(selectedEntries().map((entry) => entry.frame))];
  if (frames.length < 2) {
    toast('请选择至少两帧');
    return false;
  }
  try {
    withSessionTransaction('批量设置帧时长', () => {
      for (const frame of frames) state.session.set_frame_duration(frame, ms);
    });
  } catch (e) {
    toast(e.message || String(e));
    return false;
  }
  clearCellSelection();
  notifyEdit(true);
  toast(`已设置 ${frames.length} 帧时长`);
  return true;
}

/** Keep the matrix current-cell/row highlight in sync without rebuilding. */
export function updateTimelineSelection() {
  const grid = $('#timeline-grid');
  if (!grid) return;
  const active = layerIndex();
  grid.querySelectorAll('.tl-cell').forEach((cell) => {
    const layer = Number(cell.dataset.layer);
    const frame = Number(cell.dataset.frame);
    const selected = selectedCells.has(cellKey(layer, frame));
    cell.classList.toggle('current', layer === active && frame === ui.frame);
    cell.classList.toggle('selected', selected);
    cell.setAttribute('aria-selected', String(selected));
  });
  grid.querySelectorAll('.tl-layer-row').forEach((row) => {
    row.classList.toggle('active', Number(row.dataset.layer) === active);
  });
  grid.querySelectorAll('.tl-layer').forEach((head) => {
    head.classList.toggle('active', Number(head.dataset.layer) === active);
  });
  const line = grid.querySelector('.tl-playhead');
  if (line) line.style.setProperty('--tl-frame', String(ui.frame));
  updateTimelineInspector();
  updateTimelineFooter();
  syncBatchMenu();
}

/** Keep the right-hand current-Cell card in sync with the selected layer/frame. */
function updateTimelineInspector() {
  if (!state.session) return;
  const layerLabel = $('#tl-ins-layer');
  if (!layerLabel) return;
  let layers = [];
  try { layers = JSON.parse(state.session.layers_json()); } catch { return; }
  const index = layerIndex();
  const layer = layers[index];
  if (!layer) return;
  const title = $('#tl-ins-title');
  if (selectedCells.size > 1) {
    const entries = selectedEntries();
    const layerSpan = new Set(entries.map((entry) => entry.layer)).size;
    const frameSpan = new Set(entries.map((entry) => entry.frame)).size;
    title.textContent = `已选 ${entries.length} 个 Cell`;
    layerLabel.textContent = `${layerSpan} 层 × ${frameSpan} 帧`;
    const dot = $('#tl-ins-dot');
    if (dot) dot.hidden = true;
    const metaEl = $('#tl-ins-meta');
    if (metaEl) metaEl.textContent = '批量链接 / 断链 / 应用时长 · 用时间轴「更多」';
    const now = $('#tl-now');
    if (now) now.textContent = `已选 ${entries.length} 个 Cell`;
    return;
  }
  title.textContent = '当前 Cell';
  layerLabel.textContent = layer.name + (layer.isGroup ? '（组）' : '');
  const dot = $('#tl-ins-dot');
  if (dot) {
    dot.hidden = layer.isGroup || layer.color == null;
    dot.style.background = layer.color != null ? LAYER_COLORS[layer.color] : 'var(--text-secondary)';
  }
  const frame = frameList()[ui.frame];
  const ms = frame?.durationMs ?? 100;
  let meta = `第 ${ui.frame + 1} 帧 · ${ms} ms`;
  let links = [];
  try { links = JSON.parse(state.session.cel_links_json(index)); } catch { /* empty */ }
  const group = links[ui.frame]?.linkGroup;
  let linkText = '';
  if (group) {
    let lo = ui.frame;
    let hi = ui.frame;
    links.forEach((entry, i) => {
      if (entry?.linkGroup !== group) return;
      lo = Math.min(lo, i);
      hi = Math.max(hi, i);
    });
    linkText = ` · 链接 ${lo + 1}–${hi + 1}`;
    meta += linkText;
  }
  const metaEl = $('#tl-ins-meta');
  if (metaEl) metaEl.textContent = meta;
  const now = $('#tl-now');
  if (now) now.textContent = `${layer.name} · 第 ${ui.frame + 1} 帧${linkText}`;
}

function updateTimelineFooter() {
  let layers = [];
  try { layers = JSON.parse(state.session?.layers_json() || '[]'); } catch { /* empty */ }
  const label = $('#tl-foot-count');
  if (label) {
    const extra = selectedCells.size > 1 ? ` · 已选 ${selectedCells.size}` : '';
    label.textContent = `${frameList().length} 帧 · ${layers.length} 层${extra}`;
  }
}

function makeFrameBlock(frame, index, generation) {
  const block = document.createElement('button');
  block.type = 'button';
  block.className = 'frame-block';
  block.dataset.index = String(index);
  block.setAttribute('role', 'columnheader');
  const links = layerLinks();
  const linked = !!(links[index] && links[index].linkGroup);
  block.title = `帧 ${index + 1} · ${frame.durationMs}ms${linked ? ' · 已链接' : ''}`;

  const thumb = document.createElement('canvas');
  thumb.className = 'frame-thumb';
  thumb.width = 36;
  thumb.height = 36;
  const no = document.createElement('span');
  no.className = 'frame-no';
  no.textContent = String(index + 1);
  const duration = document.createElement('span');
  duration.className = 'frame-dur';
  duration.textContent = `${frame.durationMs}ms`;
  block.append(thumb, no, duration);
  if (linked) {
    const mark = document.createElement('span');
    mark.className = 'frame-link-dot';
    mark.setAttribute('aria-hidden', 'true');
    block.appendChild(mark);
  }
  block.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    framePointerDrag = {
      from: index,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      active: false,
      target: null,
    };
    try {
      block.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic pointers may not support capture.
    }
  });
  block.addEventListener('pointermove', (event) => {
    const drag = framePointerDrag;
    if (!drag || drag.pointerId !== event.pointerId || drag.from !== index) return;
    if (!drag.active && Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < 6) {
      return;
    }
    drag.active = true;
    block.classList.add('dragging');
    const under = document.elementFromPoint(event.clientX, event.clientY)?.closest?.('.frame-block');
    clearFrameDropMarkers();
    if (!under) {
      drag.target = null;
      return;
    }
    const rect = under.getBoundingClientRect();
    const after = event.clientX > rect.left + rect.width / 2;
    under.classList.add(after ? 'drop-after' : 'drop-before');
    drag.target = { index: Number(under.dataset.index), after };
  });
  const finishFrameDrag = (event) => {
    const drag = framePointerDrag;
    if (!drag || drag.pointerId !== event.pointerId) return;
    framePointerDrag = null;
    block.classList.remove('dragging');
    clearFrameDropMarkers();
    if (!drag.active || !drag.target || !state.session) return;
    let to = drag.target.index + (drag.target.after ? 1 : 0);
    if (drag.from < to) to -= 1;
    if (to === drag.from) return;
    try {
      state.session.reorder_frame(drag.from, to);
    } catch (e) {
      toast(e.message || String(e));
      return;
    }
    ui.frame = to;
    suppressFrameClick = true;
    setTimeout(() => {
      suppressFrameClick = false;
    }, 0);
    notifyEdit(true);
  };
  block.addEventListener('pointerup', finishFrameDrag);
  block.addEventListener('pointercancel', (event) => {
    if (framePointerDrag?.pointerId === event.pointerId) {
      framePointerDrag = null;
      block.classList.remove('dragging');
      clearFrameDropMarkers();
    }
  });
  block.addEventListener('click', (event) => {
    if (suppressFrameClick) {
      suppressFrameClick = false;
      event.stopPropagation();
      return;
    }
    selectFrame(index);
  });
  // Thumbnails are deferred so adding 64 frames does not composite 64 times
  // per rebuild; only the final generation paints.
  setTimeout(() => {
    if (generation !== timelineGeneration || !thumb.isConnected) return;
    try {
      paintFrameThumbnail(thumb, index, 36);
    } catch {
      // A frame can be removed between the rebuild and this callback.
    }
  }, 0);
  return block;
}

/** Rebuild the layer×frame grid and clamp `ui.frame` to an existing frame. */
export function refreshTimeline() {
  const grid = $('#timeline-grid');
  if (!grid || !state.session) return;
  const frames = frameList();
  const layers = JSON.parse(state.session.layers_json());
  const count = Math.max(1, frames.length);
  const signature = `${layers.map((layer) => layer.id).join(',')}|${frames.map((frame) => frame.id).join(',')}`;
  if (selectionDocId !== state.activeDocId || selectionSignature !== signature) {
    clearCellSelection();
    selectionDocId = state.activeDocId;
    selectionSignature = signature;
  }
  if (ui.frame >= count) ui.frame = count - 1;
  if (ui.frame < 0) ui.frame = 0;

  const narrow = narrowScreen();
  const layerW = narrow ? 120 : 160;
  const frameW = narrow ? 48 : 56;
  grid.textContent = '';
  grid.style.gridTemplateColumns = `${layerW}px repeat(${count}, ${frameW}px)`;
  grid.style.setProperty('--tl-layer-w', `${layerW}px`);
  grid.style.setProperty('--tl-frame-w', `${frameW}px`);
  timelineGeneration += 1;
  const generation = timelineGeneration;

  const corner = document.createElement('div');
  corner.className = 'tl-corner';
  corner.style.gridColumn = '1';
  corner.style.gridRow = '1';
  corner.textContent = '图层';
  grid.appendChild(corner);

  frames.forEach((frame, index) => {
    const block = makeFrameBlock(frame, index, generation);
    block.style.gridColumn = String(index + 2);
    block.style.gridRow = '1';
    grid.appendChild(block);
  });

  const linkRows = layers.map((layer, index) => {
    try { return JSON.parse(state.session.cel_links_json(index)); } catch { return []; }
  });
  const activeLayer = layerIndex();
  const currentLink = linkRows[activeLayer]?.[ui.frame]?.linkGroup || null;

  layers.forEach((layer, index) => {
    const row = layers.length - index + 1;
    const depth = groupDepth(layers, layer);
    const rowEl = document.createElement('div');
    rowEl.className = `tl-layer-row${layer.id === ui.layerId ? ' active' : ''}`;
    rowEl.style.gridColumn = '1';
    rowEl.style.gridRow = String(row);
    rowEl.dataset.layer = String(index);

    const eye = document.createElement('button');
    eye.type = 'button';
    eye.className = `tl-eye${layer.visible ? '' : ' off'}`;
    eye.innerHTML = svg(layer.visible ? ICONS.eye : ICONS.eyeOff, 12);
    eye.title = layer.isGroup ? '显示/隐藏组' : '显示/隐藏';
    eye.setAttribute('aria-label', eye.title);
    eye.setAttribute('aria-pressed', String(layer.visible));
    eye.addEventListener('click', (event) => {
      event.stopPropagation();
      try {
        state.session.set_layer_visible(index, !layer.visible);
        notifyEdit(true);
      } catch (err) {
        toast(err.message || String(err));
      }
    });

    const head = document.createElement('button');
    head.type = 'button';
    head.className = `tl-layer${layer.isGroup ? ' group' : ''}`;
    head.style.paddingInlineStart = `${depth * 12}px`;
    head.dataset.layer = String(index);
    head.title = `${layer.name}${layer.isGroup ? '（组）' : ''} · 点击选中当前帧`;
    if (layer.isGroup) {
      const folder = document.createElement('span');
      folder.className = 'tl-folder';
      folder.innerHTML = svg(ICONS.folder, 12);
      head.appendChild(folder);
    } else if (layer.color != null) {
      const dot = document.createElement('span');
      dot.className = 'tl-dot';
      dot.style.background = LAYER_COLORS[layer.color];
      head.appendChild(dot);
    }
    const name = document.createElement('span');
    name.className = 'tl-name';
    name.textContent = layer.name;
    head.appendChild(name);
    head.addEventListener('click', () => selectTimelineCell(layer.id, ui.frame));

    const lock = document.createElement('button');
    lock.type = 'button';
    lock.className = `tl-lock${layer.locked ? ' on' : ''}`;
    lock.innerHTML = svg(layer.locked ? ICONS.lock : ICONS.unlock, 12);
    lock.title = layer.locked ? '解锁图层' : '锁定图层';
    lock.setAttribute('aria-label', lock.title);
    lock.setAttribute('aria-pressed', String(layer.locked));
    lock.hidden = layer.isGroup;
    lock.addEventListener('click', (event) => {
      event.stopPropagation();
      try {
        state.session.set_layer_locked(index, !layer.locked);
        notifyEdit(true);
      } catch (err) {
        toast(err.message || String(err));
      }
    });

    rowEl.append(eye, head, lock);
    grid.appendChild(rowEl);

    const links = linkRows[index] || [];
    for (let frameIndex = 0; frameIndex < count; frameIndex += 1) {
      const entry = links[frameIndex] || {};
      const hasCel = !!entry.hasCel;
      const linked = !!entry.linkGroup;
      const cell = document.createElement('button');
      cell.type = 'button';
      cell.className = [
        'tl-cell',
        hasCel ? 'filled' : 'empty',
        linked ? 'linked' : '',
        layer.isGroup ? 'group-cell' : '',
        linked && currentLink && entry.linkGroup === currentLink ? 'linked-highlight' : '',
      ].filter(Boolean).join(' ');
      cell.style.gridColumn = String(frameIndex + 2);
      cell.style.gridRow = String(row);
      if (layer.color != null) cell.style.setProperty('--tl-color', LAYER_COLORS[layer.color]);
      cell.dataset.layer = String(index);
      cell.dataset.frame = String(frameIndex);
      cell.title = `${layer.name} · 帧 ${frameIndex + 1}${linked ? ' · 链接 Cel' : hasCel ? ' · 有 Cel' : ' · 空'}`;
      cell.setAttribute('aria-label', cell.title);
      cell.setAttribute('aria-selected', String(selectedCells.has(cellKey(index, frameIndex))));
      if (linked) {
        const link = document.createElement('span');
        link.className = 'tl-link';
        link.innerHTML = svg(ICONS.link, 10);
        cell.appendChild(link);
      }
      cell.addEventListener('click', (event) => {
        event.stopPropagation();
        selectTimelineCell(layer.id, frameIndex, {
          shift: event.shiftKey,
          toggle: event.metaKey || event.ctrlKey,
        });
      });
      grid.appendChild(cell);
    }
  });

  const line = document.createElement('div');
  line.className = 'tl-playhead';
  line.style.setProperty('--tl-frame', String(ui.frame));
  grid.appendChild(line);

  updateFrameControls();
  refreshTags();
  const wrap = $('#timeline-grid-wrap');
  const strip = $('#tag-strip');
  if (wrap && strip && !wrap.dataset.tagSync) {
    wrap.dataset.tagSync = '1';
    wrap.addEventListener('scroll', () => { strip.scrollLeft = wrap.scrollLeft; });
  }
  updateTimelineInspector();
  updateTimelineFooter();
}
let framePointerDrag = null;
let suppressFrameClick = false;

function clearFrameDropMarkers() {
  document.querySelectorAll('.frame-block.drop-before, .frame-block.drop-after').forEach((block) => {
    block.classList.remove('drop-before', 'drop-after');
  });
}

/** Update the active highlight, counter, inputs and button states. */
export function updateFrameControls() {
  const frames = frameList();
  const count = Math.max(1, frames.length);
  if (ui.frame >= count) ui.frame = count - 1;

  const counter = $('#frame-counter');
  if (counter) counter.textContent = `帧 ${ui.frame + 1}/${count}`;
  const timelineCounter = $('#timeline-counter');
  if (timelineCounter) timelineCounter.textContent = `${ui.frame + 1} / ${count}`;
  updateTimelineFooter();

  const strip = $('#timeline-grid');
  if (strip) {
    strip.querySelectorAll('.frame-block').forEach((block, index) => {
      block.classList.toggle('active', index === ui.frame);
      block.setAttribute('aria-selected', String(index === ui.frame));
    });
    const wrap = $('#timeline-grid-wrap');
    const active = strip.querySelector('.frame-block.active');
    if (active && wrap && (wrap.scrollWidth > wrap.clientWidth || wrap.scrollHeight > wrap.clientHeight)) {
      active.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
    const activeRow = strip.querySelector('.tl-layer-row.active');
    if (activeRow && wrap && (wrap.scrollHeight > wrap.clientHeight)) {
      activeRow.scrollIntoView({ block: 'nearest' });
    }
  }

  const add = $('#frame-add');
  const dup = $('#frame-dup');
  const del = $('#frame-del');
  const left = $('#frame-left');
  const right = $('#frame-right');
  const prev = $('#frame-prev');
  const next = $('#frame-next');
  if (prev) prev.disabled = ui.frame <= 0;
  if (next) next.disabled = ui.frame >= count - 1;
  if (add) add.disabled = count >= 64;
  if (dup) dup.disabled = count >= 64;
  if (del) del.disabled = count <= 1;
  if (left) left.disabled = ui.frame <= 0;
  if (right) right.disabled = ui.frame >= count - 1;

  const link = $('#frame-link');
  if (link) {
    const links = layerLinks();
    const currentLinked = !!(links[ui.frame] && links[ui.frame].linkGroup);
    const hasEarlierCel = links
      .slice(0, ui.frame)
      .some((entry) => entry && entry.hasCel);
    link.disabled = !currentLinked && !hasEarlierCel;
    link.classList.toggle('active', currentLinked);
    link.title = currentLinked ? '断链当前帧' : '链接到上一帧（共享像素）';
    link.setAttribute('aria-pressed', String(currentLinked));
  }

  const duration = $('#frame-duration');
  if (duration && document.activeElement !== duration) {
    duration.value = String(frames[ui.frame]?.durationMs ?? 100);
  }
  const fps = $('#fps-input');
  if (fps && document.activeElement !== fps) fps.value = String(ui.fps);
  document.querySelectorAll('[data-play-mode]').forEach((button) => {
    const active = (button.dataset.playMode === 'loop') === ui.loop;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  });
  const tags = tagList();
  const activeTag = tags.find((tag) => tag.id === ui.playTag) || null;
  if (ui.playTag && !activeTag) ui.playTag = null;
  const summary = $('#tl-play-summary');
  if (summary) {
    const range = activeTag ? activeTag.name : '全部';
    const full = `${ui.loop ? '循环' : '一次'} · ${ui.fps} FPS · ${range}`;
    if (window.innerWidth <= 900) {
      // 844-wide landscape: the toolbar stays one row, so the summary keeps a
      // glyph + number and the full state moves to title/aria.
      summary.textContent = `⟳ ${ui.fps}`;
      summary.title = full;
      summary.setAttribute('aria-label', full);
    } else if (window.innerWidth <= 1180) {
      summary.textContent = `${ui.loop ? '循环' : '一次'} · ${ui.fps} FPS`;
      summary.title = full;
    } else {
      summary.textContent = full;
      summary.title = full;
    }
  }
  const range = $('#play-range');
  if (range) {
    range.textContent = '';
    const all = document.createElement('option');
    all.value = '';
    all.textContent = '全部';
    range.appendChild(all);
    tags.forEach((tag) => {
      const option = document.createElement('option');
      option.value = tag.id;
      option.textContent = tag.name;
      range.appendChild(option);
    });
    range.value = activeTag ? activeTag.id : '';
  }
  const onion = $('#btn-onion');
  if (onion) {
    onion.classList.toggle('active', ui.onion);
    onion.setAttribute('aria-pressed', String(ui.onion));
  }
}

export function selectFrame(index, keepSelection = false) {
  if (!state.session) return;
  if (!keepSelection) clearCellSelection();
  const count = Math.max(1, frameList().length);
  ui.frame = Math.min(Math.max(0, index), count - 1);
  refreshCanvas();
  refreshLayerThumbnailsFromTimeline();
  updateFrameControls();
  updateTimelineSelection();
  updateStatusFromTimeline();
}

export function addFrame(duplicate) {
  if (!state.session) return;
  try {
    state.session.add_frame(ui.frame, duplicate);
  } catch (e) {
    toast(e.message || String(e));
    return;
  }
  ui.frame += 1;
  notifyEdit(true);
}

export function removeFrame() {
  if (!state.session) return;
  const count = frameList().length;
  if (count <= 1) {
    toast('至少保留一帧');
    return;
  }
  try {
    state.session.remove_frame(ui.frame);
  } catch (e) {
    toast(e.message || String(e));
    return;
  }
  ui.frame = Math.min(ui.frame, count - 2);
  notifyEdit(true);
}

export function moveFrame(delta) {
  if (!state.session) return;
  const count = frameList().length;
  const to = ui.frame + delta;
  if (to < 0 || to >= count) return;
  try {
    state.session.reorder_frame(ui.frame, to);
  } catch (e) {
    toast(e.message || String(e));
    return;
  }
  ui.frame = to;
  notifyEdit(true);
}

/** Set the current frame's duration; returns false (with a toast) on bad input. */
export function setFrameDuration(value) {
  if (!state.session) return false;
  const ms = Math.round(Number(value));
  if (!Number.isFinite(ms) || ms < 1 || ms > 60000) {
    toast('帧时长需在 1–60000 ms');
    return false;
  }
  // Blur fires `change` even when nothing was edited; do not rebuild the
  // timeline (or mark the document dirty) for an unchanged value.
  if ((frameList()[ui.frame]?.durationMs ?? 0) === ms) return true;
  try {
    state.session.set_frame_duration(ui.frame, ms);
  } catch (e) {
    toast(e.message || String(e));
    return false;
  }
  notifyEdit(true);
  return true;
}

/** FPS is preview speed only; it never rewrites frame durations. */
export function applyFps(value) {
  if (!state.session) return false;
  const fps = Math.round(Number(value));
  if (!Number.isFinite(fps) || fps < 2 || fps > 24) {
    toast('FPS 需在 2–24');
    return false;
  }
  ui.fps = fps;
  updateFrameControls();
  return true;
}

function schedulePlaybackTick() {
  if (!state.playback.playing) return;
  const frames = frameList();
  const sequence = playbackSequence();
  if (!frames.length || !sequence.length) {
    stopPlayback();
    return;
  }
  // Preview speed comes from FPS; per-frame durations are export timing.
  const delay = Math.max(1, 1000 / Math.max(1, ui.fps));
  state.playback.timer = window.setTimeout(() => {
    state.playback.timer = 0;
    if (!state.playback.playing) return;
    const current = frameList();
    const currentSequence = playbackSequence();
    if (!current.length || !currentSequence.length) {
      stopPlayback();
      return;
    }
    const position = currentSequence.indexOf(ui.frame);
    if (position < 0) {
      selectFrame(currentSequence[0]);
      schedulePlaybackTick();
      return;
    }
    if (position + 1 >= currentSequence.length) {
      if (ui.loop) {
        selectFrame(currentSequence[0]);
        schedulePlaybackTick();
      } else {
        stopPlayback();
      }
      return;
    }
    selectFrame(currentSequence[position + 1]);
    schedulePlaybackTick();
  }, delay);
}

function updatePlayButton() {
  const button = $('#btn-play');
  if (!button) return;
  const playing = state.playback.playing;
  button.classList.toggle('playing', playing);
  button.title = playing ? '停止播放' : '播放（按预览 FPS）';
  button.setAttribute('aria-label', playing ? '停止播放' : '播放');
}

export function startPlayback() {
  if (!state.session || state.playback.playing) return;
  const sequence = playbackSequence();
  if (sequence.length && !sequence.includes(ui.frame)) selectFrame(sequence[0]);
  state.playback.playing = true;
  updatePlayButton();
  schedulePlaybackTick();
}

export function stopPlayback() {
  if (state.playback.timer) {
    window.clearTimeout(state.playback.timer);
    state.playback.timer = 0;
  }
  state.playback.playing = false;
  updatePlayButton();
}

export function togglePlayback() {
  if (state.playback.playing) stopPlayback();
  else startPlayback();
}

export function toggleLoop() {
  ui.loop = !ui.loop;
  updateFrameControls();
}

/** Onion skins are display-only; no dirty mark, no autosave. */
const ONION_PREFS_KEY = PREF_KEYS.onion;

/** Load onion preferences once at boot (session-only otherwise). */
export function loadOnionPrefs() {
  try {
    const saved = getJSON(ONION_PREFS_KEY, null);
    if (!saved) return;
    if (Number.isFinite(saved.before)) ui.onionBefore = Math.max(0, Math.min(3, Math.round(saved.before)));
    if (Number.isFinite(saved.after)) ui.onionAfter = Math.max(0, Math.min(3, Math.round(saved.after)));
    if (Number.isFinite(saved.alpha)) ui.onionAlpha = Math.max(0, Math.min(255, Math.round(saved.alpha)));
    if (Array.isArray(saved.prev) && saved.prev.length === 4) ui.onionPrev = saved.prev.map((n) => Math.max(0, Math.min(255, Math.round(n))));
    if (Array.isArray(saved.next) && saved.next.length === 4) ui.onionNext = saved.next.map((n) => Math.max(0, Math.min(255, Math.round(n))));
    ui.onionCurrentLayer = Boolean(saved.currentLayer);
    ui.onionWrap = Boolean(saved.wrap);
  } catch {
    // A corrupt preference is not worth blocking the editor.
  }
}

function saveOnionPrefs() {
  try {
    setJSON(ONION_PREFS_KEY, {
      before: ui.onionBefore,
      after: ui.onionAfter,
      alpha: ui.onionAlpha,
      prev: ui.onionPrev,
      next: ui.onionNext,
      currentLayer: ui.onionCurrentLayer,
      wrap: ui.onionWrap,
    });
  } catch {
    // Storage full/blocked: the session still works.
  }
}

/** Push the current onion settings into the wasm session. */
export function pushOnionConfig() {
  if (!state.session) return;
  state.session.set_onion_config(
    ui.onionBefore,
    ui.onionAfter,
    ui.onionAlpha,
    rgbaToPacked(ui.onionPrev),
    rgbaToPacked(ui.onionNext),
    ui.onionCurrentLayer ? layerIndex() : -1,
    ui.onionWrap
  );
  saveOnionPrefs();
}

export function syncOnionUI() {
  const set = (id, value) => {
    const el = $(id);
    if (el) el.value = String(value);
    const out = $(`${id}-value`);
    if (out) out.textContent = String(value);
  };
  set('#onion-before', ui.onionBefore);
  set('#onion-after', ui.onionAfter);
  set('#onion-alpha', ui.onionAlpha);
  const hex = (rgba) => rgbaToHex(rgba);
  if ($('#onion-prev')) $('#onion-prev').value = hex(ui.onionPrev);
  if ($('#onion-next')) $('#onion-next').value = hex(ui.onionNext);
  if ($('#onion-current-layer')) $('#onion-current-layer').checked = ui.onionCurrentLayer;
  if ($('#onion-wrap')) $('#onion-wrap').checked = ui.onionWrap;
}

export function toggleOnion() {
  if (!state.session) return;
  ui.onion = !ui.onion;
  if (ui.onion) pushOnionConfig();
  state.session.set_onion_enabled(ui.onion);
  refreshCanvas();
  updateFrameControls();
  syncOnionUI();
}

/** Re-apply the UI preference after the session is replaced. */
export function syncOnion() {
  if (!state.session) return;
  pushOnionConfig();
  state.session.set_onion_enabled(ui.onion);
  syncOnionUI();
}

export function setOnionPeriod(which, value) {
  const n = Math.max(0, Math.min(3, Math.round(Number(value))));
  if (which === 'before') ui.onionBefore = n;
  else ui.onionAfter = n;
  pushOnionConfig();
  if (ui.onion && state.session) {
    state.session.set_onion_enabled(true);
    refreshCanvas();
  }
  syncOnionUI();
}

export function setOnionAlpha(value) {
  ui.onionAlpha = Math.max(0, Math.min(255, Math.round(Number(value))));
  pushOnionConfig();
  if (ui.onion && state.session) {
    state.session.set_onion_enabled(true);
    refreshCanvas();
  }
  syncOnionUI();
}

export function setOnionColor(which, hex) {
  const rgba = hexToRgba(hex);
  if (which === 'prev') ui.onionPrev = rgba;
  else ui.onionNext = rgba;
  pushOnionConfig();
  if (ui.onion && state.session) {
    state.session.set_onion_enabled(true);
    refreshCanvas();
  }
  syncOnionUI();
}

export function setOnionCurrentLayer(on) {
  ui.onionCurrentLayer = Boolean(on);
  pushOnionConfig();
  if (ui.onion && state.session) {
    state.session.set_onion_enabled(true);
    refreshCanvas();
  }
  syncOnionUI();
}

export function setOnionWrap(on) {
  ui.onionWrap = Boolean(on);
  pushOnionConfig();
  if (ui.onion && state.session) {
    state.session.set_onion_enabled(true);
    refreshCanvas();
  }
  syncOnionUI();
}

/** Keep active-layer onion in sync when the selected layer changes. */
export function syncOnionLayer() {
  if (!state.session) return;
  state.session.set_onion_layer(layerIndex());
  if (ui.onion) refreshCanvas();
}

export function closeOnionPopover() {
  const pop = $('#onion-popover');
  if (pop) pop.hidden = true;
  document.querySelectorAll('#btn-onion, #btn-onion-settings').forEach((btn) => {
    btn.setAttribute('aria-expanded', 'false');
  });
}

export function toggleOnionPopover(anchorEl) {
  const pop = $('#onion-popover');
  if (!pop) return;
  if (!pop.hidden) {
    closeOnionPopover();
    return;
  }
  syncOnionUI();
  pop.hidden = false;
  const anchor = (anchorEl || $('#btn-onion'))?.getBoundingClientRect?.();
  const timeline = $('#timeline')?.getBoundingClientRect();
  const left = Math.min(
    Math.max(8, (anchor?.right ?? pop.offsetWidth + 8) - pop.offsetWidth),
    window.innerWidth - pop.offsetWidth - 8
  );
  const top = Math.max(8, (timeline?.top ?? 0) - pop.offsetHeight - 8);
  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(top)}px`;
  document.querySelectorAll('#btn-onion, #btn-onion-settings').forEach((btn) => {
    btn.setAttribute('aria-expanded', 'true');
  });
  pop.focus({ preventScroll: true });
}

const TIMELINE_HEIGHT_KEY = PREF_KEYS.timelineHeight;
const TIMELINE_HEIGHT_MOBILE_KEY = PREF_KEYS.timelineHeightMobile;
const TIMELINE_MIN_H = 220;
const TIMELINE_MOBILE_MIN_H = 240;
const TIMELINE_MOBILE_DEFAULT_H = 320;

function phoneLayout() {
  return narrowScreen();
}

function timelineMinHeight() {
  return phoneLayout() ? TIMELINE_MOBILE_MIN_H : TIMELINE_MIN_H;
}

function timelineHeightKey() {
  return phoneLayout() ? TIMELINE_HEIGHT_MOBILE_KEY : TIMELINE_HEIGHT_KEY;
}

/** Desktop fits a few layers; portrait keeps a sheet around landscape height. */
function timelineDefaultHeight() {
  if (phoneLayout()) {
    return Math.min(TIMELINE_MOBILE_DEFAULT_H, Math.round(window.innerHeight * 0.7));
  }
  let rows = 1;
  try {
    rows = Math.max(1, JSON.parse(state.session?.layers_json() || '[]').length);
  } catch { /* fall back to one row */ }
  const content = 110 + 56 + rows * 28;
  const safe = window.innerHeight >= 900 ? 380 : window.innerHeight >= 800 ? 320 : window.innerHeight >= 780 ? 300 : 220;
  return Math.max(TIMELINE_MIN_H, Math.min(content, safe));
}

function timelineMaxHeight() {
  if (phoneLayout()) {
    return Math.max(TIMELINE_MOBILE_MIN_H, Math.min(window.innerHeight * 0.7, window.innerHeight - 120));
  }
  return Math.max(TIMELINE_MIN_H, Math.min(window.innerHeight * 0.6, window.innerHeight - 160));
}

function clampTimelineHeight(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return timelineDefaultHeight();
  return Math.min(timelineMaxHeight(), Math.max(timelineMinHeight(), Math.round(number)));
}

function storedTimelineHeight() {
  try {
    return clampTimelineHeight(getString(timelineHeightKey(), '') || timelineDefaultHeight());
  } catch {
    return timelineDefaultHeight();
  }
}

function writeTimelineHeight(value, persist) {
  const el = $('#timeline');
  if (!el) return timelineMinHeight();
  const height = clampTimelineHeight(value);
  el.style.setProperty('--timeline-h', `${height}px`);
  document.documentElement.style.setProperty('--timeline-sheet-h', `${height}px`);
  const handle = $('#timeline-resize');
  if (handle) {
    handle.setAttribute('aria-valuemin', String(timelineMinHeight()));
    handle.setAttribute('aria-valuemax', String(timelineMaxHeight()));
    handle.setAttribute('aria-valuenow', String(height));
  }
  if (persist) {
    setString(timelineHeightKey(), height);
  }
  return height;
}

/** Drag/keyboard resize for the desktop timeline; height is a local preference. */
export function initTimelineResize() {
  const el = $('#timeline');
  const handle = $('#timeline-resize');
  if (!el || !handle) return;
  writeTimelineHeight(storedTimelineHeight(), false);
  let drag = null;
  handle.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    drag = {
      pointerId: event.pointerId,
      startY: event.clientY,
      startHeight: el.getBoundingClientRect().height,
    };
    try { handle.setPointerCapture(event.pointerId); } catch { /* synthetic pointer */ }
    document.body.classList.add('timeline-resizing');
  });
  handle.addEventListener('pointermove', (event) => {
    if (!drag || drag.pointerId !== event.pointerId) return;
    writeTimelineHeight(drag.startHeight + drag.startY - event.clientY, false);
  });
  const finish = (event) => {
    if (!drag || drag.pointerId !== event.pointerId) return;
    drag = null;
    document.body.classList.remove('timeline-resizing');
    writeTimelineHeight(el.getBoundingClientRect().height, true);
  };
  handle.addEventListener('pointerup', finish);
  handle.addEventListener('pointercancel', finish);
  handle.addEventListener('dblclick', () => writeTimelineHeight(timelineDefaultHeight(), true));
  handle.addEventListener('keydown', (event) => {
    const current = el.getBoundingClientRect().height;
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      writeTimelineHeight(current + 20, true);
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      writeTimelineHeight(current - 20, true);
    } else if (event.key === 'Home') {
      event.preventDefault();
      writeTimelineHeight(timelineDefaultHeight(), true);
    }
  });
  window.addEventListener('resize', () => {
    if (el.classList.contains('open')) writeTimelineHeight(el.getBoundingClientRect().height, false);
  });
}

export function timelineOpen() {
  const el = $('#timeline');
  return el ? el.classList.contains('open') : false;
}

export function setTimelineOpen(open) {
  const el = $('#timeline');
  if (!el) return;
  el.classList.toggle('open', open);
  el.setAttribute('aria-hidden', String(!open));
  document.documentElement.classList.toggle('timeline-open', open);
  if (open) {
    writeTimelineHeight(storedTimelineHeight(), false);
    updateFrameControls();
    refreshTags();
  } else {
    stopPlayback();
    clearCellSelection();
    updateTimelineSelection();
    const more = $('#timeline-more');
    if (more) more.hidden = true;
    document.querySelectorAll('#timeline-more-btn').forEach((button) => {
      button.setAttribute('aria-expanded', 'false');
    });
    const playback = $('#playback-popover');
    if (playback) playback.hidden = true;
    $('#btn-play-settings')?.setAttribute('aria-expanded', 'false');
    closeOnionPopover();
  }
  const item = $('#btn-timeline-toggle');
  const action = open ? '关闭时间轴' : '显示时间轴';
  const label = item?.querySelector('span');
  if (label) label.textContent = action;
  if (item) {
    item.title = action;
    item.setAttribute('aria-label', action);
  }
  requestAnimationFrame(() => {
    fitView();
    refreshCanvas();
  });
}

