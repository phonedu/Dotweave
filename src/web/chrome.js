// Chrome: layers list, palette, status bar, tool/brush state and the
// responsive panel/menu toggles. No document persistence here.

import { state, ui, BRUSH_SIZES, BRUSH_MIN, BRUSH_MAX, BUILD, layerIndex } from './state.js';
import { $ } from './dom.js';
import { hexToRgba, rgbaToHex, rgbaToPacked, rgbToHsv, hsvToRgb } from './color.js';
import { draw, fitView, refreshCanvas } from './render.js';
import { narrowScreen, placeBeside } from './layout.js';
import { PREF_KEYS, getJSON, getString, setJSON, setString } from './prefs.js';
import { toast, notifyEdit, setEditHandler, setTimelineHost } from './bridge.js';
import { ICONS, LAYER_COLORS, svg } from './glyphs.js';
import { groupDepth, isDescendant, nestingBelow } from './layer-tree.js';
import {
  addFrame,
  applyFps,
  batchApplyDuration,
  batchLinkSelectedCells,
  batchUnlinkSelectedCells,
  closeOnionPopover,
  closeTagDialog,
  deleteTag,
  frameList,
  initTimelineResize,
  loadOnionPrefs,
  moveFrame,
  openTagDialog,
  pushOnionConfig,
  refreshActiveFrameThumbnail,
  refreshTags,
  refreshTimeline,
  removeFrame,
  saveTag,
  selectFrame,
  setFrameDuration,
  setOnionAlpha,
  setOnionColor,
  setOnionCurrentLayer,
  setOnionPeriod,
  setOnionWrap,
  setTimelineOpen,
  startPlayback,
  stopPlayback,
  syncOnion,
  syncOnionLayer,
  syncOnionUI,
  timelineOpen,
  toggleCellMultiSelect,
  toggleLoop,
  toggleOnion,
  toggleOnionPopover,
  togglePlayback,
  updateFrameControls,
  updateTimelineSelection,
  withSessionTransaction,
} from './timeline.js';
export { toast, setEditHandler };
export { narrowScreen };

/** Timeline calls the layer list and status bar by role, not by import. */
setTimelineHost({ refreshLayers, updateStatus, refreshLayerThumbnails });

export {
  refreshActiveFrameThumbnail,
  addFrame,
  applyFps,
  batchApplyDuration,
  batchLinkSelectedCells,
  batchUnlinkSelectedCells,
  closeOnionPopover,
  closeTagDialog,
  deleteTag,
  frameList,
  initTimelineResize,
  loadOnionPrefs,
  moveFrame,
  openTagDialog,
  pushOnionConfig,
  refreshTags,
  refreshTimeline,
  removeFrame,
  saveTag,
  selectFrame,
  setFrameDuration,
  setOnionAlpha,
  setOnionColor,
  setOnionCurrentLayer,
  setOnionPeriod,
  setOnionWrap,
  setTimelineOpen,
  startPlayback,
  stopPlayback,
  syncOnion,
  syncOnionLayer,
  syncOnionUI,
  timelineOpen,
  toggleCellMultiSelect,
  toggleLoop,
  toggleOnion,
  toggleOnionPopover,
  togglePlayback,
  updateFrameControls,
  updateTimelineSelection,
  withSessionTransaction,
} from './timeline.js';

/** Keep `ui.layerId` pointing at an existing layer. */
export function ensureLayerId() {
  if (!state.session) return;
  const layers = JSON.parse(state.session.layers_json());
  if (layers.some((l) => l.id === ui.layerId)) return;
  const drawable = [...layers].reverse().find((l) => !l.isGroup);
  ui.layerId = (drawable || layers[layers.length - 1]).id;
}

const BLEND_MODES = [
  ['normal', '正常'],
  ['multiply', '正片叠底'],
  ['screen', '滤色'],
  ['overlay', '叠加'],
  ['darken', '变暗'],
  ['lighten', '变亮'],
];

let dragLayerId = null;

function hiddenByCollapsed(layers, layer) {
  let parent = layer.group;
  const seen = new Set();
  while (parent) {
    if (ui.collapsedGroups.has(parent)) return true;
    if (seen.has(parent)) return false;
    seen.add(parent);
    parent = layers.find((item) => item.id === parent)?.group || null;
  }
  return false;
}

function paintThumbnail(canvas, index, size = 28) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const rgba = state.session.layer_thumbnail(index, ui.frame, size);
  ctx.putImageData(new ImageData(new Uint8ClampedArray(rgba), size, size), 0, 0);
}

let activeThumbTimer = 0;

/** Repaint the active row's thumbnail after a stroke (coalesced to 120 ms). */
export function refreshActiveThumbnail() {
  if (!state.session) return;
  clearTimeout(activeThumbTimer);
  activeThumbTimer = setTimeout(() => {
    if (!state.session) return;
    const layers = JSON.parse(state.session.layers_json());
    const index = layers.findIndex((layer) => layer.id === ui.layerId);
    if (index < 0) return;
    const row = document.querySelector(`.layer-row[data-id="${CSS.escape(ui.layerId)}"]`);
    const canvas = row?.querySelector('canvas.thumb');
    if (canvas) paintThumbnail(canvas, index);
  }, 120);
}

/** Repaint every visible row after a frame switch/playback step. */
export function refreshLayerThumbnails() {
  if (!state.session) return;
  const layers = JSON.parse(state.session.layers_json());
  for (const row of document.querySelectorAll('.layer-row[data-id]')) {
    const index = layers.findIndex((layer) => layer.id === row.dataset.id);
    const canvas = row.querySelector('canvas.thumb');
    if (index >= 0 && canvas) paintThumbnail(canvas, index);
  }
}

let layerMenu = null;
let layerMenuBackdrop = null;

/// The backdrop's pointerdown closes the menu before the gesture's click lands
/// on the same "more" button; swallow only that one click so it cannot reopen.
function suppressNextOwnerMoreClick(owner) {
  const handler = (event) => {
    const more = event.target instanceof Element ? event.target.closest('.more') : null;
    const row = more?.closest('.layer-row');
    if (row?.dataset.id === owner) {
      event.preventDefault();
      event.stopPropagation();
    }
  };
  document.addEventListener('click', handler, { capture: true, once: true });
  setTimeout(() => document.removeEventListener('click', handler, { capture: true }), 800);
}

function closeLayerMenu() {
  layerMenu?.remove();
  layerMenu = null;
  layerMenuBackdrop?.remove();
  layerMenuBackdrop = null;
}

function openLayerMenu(layers, layer, index, anchor) {
  closeLayerMenu();
  const menu = document.createElement('div');
  menu.className = 'layer-menu';
  menu.dataset.layerId = layer.id;
  menu.setAttribute('role', 'menu');
  const rename = document.createElement('button');
  rename.type = 'button';
  rename.innerHTML = `${svg(ICONS.pencil, 15)}<span>重命名</span>`;
  const addChild = document.createElement('button');
  addChild.type = 'button';
  addChild.innerHTML = `${svg(ICONS.plus, 15)}<span>在组内新建图层</span>`;
  addChild.addEventListener('click', () => {
    closeLayerMenu();
    ui.layerId = layer.id;
    $('#layer-add').click();
  });
  rename.addEventListener('click', () => {
    closeLayerMenu();
    const row = document.querySelector(`.layer-row[data-id="${CSS.escape(layer.id)}"]`);
    beginLayerRename(layers, index, row?.querySelector('.name'));
  });

  const duplicate = document.createElement('button');
  duplicate.type = 'button';
  duplicate.innerHTML = `${svg(ICONS.copy, 15)}<span>复制图层</span>`;
  duplicate.disabled = layer.isGroup;
  duplicate.title = layer.isGroup ? '组复制暂未支持' : '复制像素与位置';
  duplicate.addEventListener('click', () => {
    closeLayerMenu();
    try {
      state.session.duplicate_layer(index);
      const after = JSON.parse(state.session.layers_json());
      const copy = after[index + 1] || after.find((item) => item.name.endsWith('副本'));
      if (copy) ui.layerId = copy.id;
      notifyEdit(true);
    } catch (err) {
      toast(err.message || String(err));
    }
  });

  const lower = index > 0 ? layers[index - 1] : null;
  const canMerge =
    !layer.isGroup &&
    Boolean(lower) &&
    !lower.isGroup &&
    (lower.group || null) === (layer.group || null) &&
    layer.visible &&
    lower.visible &&
    !layer.locked &&
    !lower.locked &&
    !layer.linked &&
    !lower.linked;
  const mergeDown = document.createElement('button');
  mergeDown.type = 'button';
  mergeDown.innerHTML = `${svg(ICONS.mergeDown, 15)}<span>向下合并</span>`;
  mergeDown.disabled = !canMerge;
  mergeDown.title = canMerge
    ? `合并到「${lower.name}」，像素与属性会一起烘焙`
    : layer.linked || lower?.linked
      ? '请先断链再合并'
      : '需要同父级的可见、未锁定图层，且下方不能是组';
  mergeDown.addEventListener('click', () => {
    if (!canMerge) return;
    closeLayerMenu();
    try {
      state.session.merge_down(index);
      ui.layerId = lower.id;
      notifyEdit(true);
    } catch (err) {
      toast(err.message || String(err));
    }
  });

  const ungroup = document.createElement('button');
  ungroup.type = 'button';
  ungroup.innerHTML = `${svg(ICONS.ungroup, 15)}<span>解组</span>`;
  ungroup.title = '解散组，组内图层留在原位置（组效果不保留）';
  ungroup.addEventListener('click', () => {
    closeLayerMenu();
    try {
      state.session.ungroup_layer(index);
      notifyEdit(true);
    } catch (err) {
      toast(err.message || String(err));
    }
  });

  const canFlatten = layers.length > 1 && layers.some((item) => item.effectiveVisible);
  const flatten = document.createElement('button');
  flatten.type = 'button';
  flatten.innerHTML = `${svg(ICONS.flatten, 15)}<span>整平图层</span>`;
  flatten.disabled = !canFlatten;
  flatten.title = canFlatten
    ? '把所有可见图层合成为一层（隐藏层会移除，可撤销）'
    : '至少需要两个图层且有一个有效可见图层（含父组）';
  flatten.addEventListener('click', () => {
    if (!canFlatten) return;
    closeLayerMenu();
    try {
      state.session.flatten();
      const after = JSON.parse(state.session.layers_json());
      if (after[0]) ui.layerId = after[0].id;
      notifyEdit(true);
    } catch (err) {
      toast(err.message || String(err));
    }
  });

  const parentRow = document.createElement('div');
  parentRow.className = 'layer-menu-parent';
  const parentLabel = document.createElement('span');
  parentLabel.textContent = '父组';
  parentRow.appendChild(parentLabel);
  const targets = [{ id: null, name: '无' }];
  for (const candidate of layers) {
    if (!candidate.isGroup || candidate.id === layer.id) continue;
    if (isDescendant(layers, candidate.id, layer.id)) continue;
    targets.push({ id: candidate.id, name: candidate.name });
  }
  for (const target of targets) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'layer-menu-parent-btn' + ((layer.group || null) === target.id ? ' active' : '');
    button.textContent = target.name;
    button.addEventListener('click', () => {
      closeLayerMenu();
      try {
        const groupIndex = target.id
          ? layers.findIndex((item) => item.id === target.id)
          : null;
        if (groupIndex === -1) throw new Error('父组不存在');
        state.session.set_layer_group(index, groupIndex);
        notifyEdit(true);
      } catch (err) {
        toast(err.message || String(err));
      }
    });
    parentRow.appendChild(button);
  }

  const colors = document.createElement('div');
  colors.className = 'layer-menu-colors';
  const none = document.createElement('button');
  none.type = 'button';
  none.className = 'layer-menu-color none';
  none.title = '无颜色';
  none.addEventListener('click', () => {
    closeLayerMenu();
    state.session.set_layer_color(index, null);
    notifyEdit(true);
  });
  colors.appendChild(none);
  LAYER_COLORS.forEach((color, colorIndex) => {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'layer-menu-color';
    chip.style.background = color;
    chip.title = `颜色 ${colorIndex + 1}`;
    chip.addEventListener('click', () => {
      closeLayerMenu();
      state.session.set_layer_color(index, colorIndex);
      notifyEdit(true);
    });
    colors.appendChild(chip);
  });

  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'danger';
  remove.innerHTML = `${svg(ICONS.trash, 15)}<span>${layer.isGroup ? '删除组及其图层' : '删除图层'}</span>`;
  remove.addEventListener('click', () => {
    closeLayerMenu();
    if (layers.length <= 1) { toast('至少保留一个图层'); return; }
    try {
      state.session.remove_layer(index);
      notifyEdit(true);
    } catch (err) {
      toast(err.message || String(err));
    }
  });

  menu.append(rename);
  if (layer.isGroup) menu.appendChild(addChild);
  if (!layer.isGroup) menu.appendChild(mergeDown);
  if (layer.isGroup) menu.appendChild(ungroup);
  menu.append(flatten, duplicate, parentRow, colors, remove);
  // A backdrop keeps a menu tap from falling through to the row underneath
  // (mobile native selects otherwise close the menu before the click lands).
  const backdrop = document.createElement('div');
  backdrop.className = 'layer-menu-backdrop';
  backdrop.addEventListener('pointerdown', (event) => {
    const owner = layerMenu?.dataset.layerId;
    const ownerMore = owner
      ? document.querySelector(`.layer-row[data-id="${CSS.escape(owner)}"] .more`)
      : null;
    const rect = ownerMore?.getBoundingClientRect();
    const onOwnerMore =
      rect &&
      event.clientX >= rect.left &&
      event.clientX <= rect.right &&
      event.clientY >= rect.top &&
      event.clientY <= rect.bottom;
    event.preventDefault();
    closeLayerMenu();
    if (owner) suppressNextOwnerMoreClick(owner);
  });
  document.body.append(backdrop, menu);
  const rect = menu.getBoundingClientRect();
  const x = Math.min(anchor.x, window.innerWidth - rect.width - 8);
  const y = Math.min(anchor.y, window.innerHeight - rect.height - 8);
  menu.style.left = `${Math.max(8, x)}px`;
  menu.style.top = `${Math.max(8, y)}px`;
  layerMenu = menu;
  layerMenuBackdrop = backdrop;
}

function beginLayerRename(layers, index, nameNode) {
  if (!nameNode) return;
  const layer = layers[index];
  const input = document.createElement('input');
  input.className = 'layer-rename';
  input.value = layer.name;
  input.maxLength = 60;
  input.setAttribute('aria-label', '图层名称');
  nameNode.replaceWith(input);
  input.focus();
  input.select();
  let done = false;
  const finish = (commit) => {
    if (done) return;
    done = true;
    const value = input.value.trim();
    if (!commit || !value || value === layer.name) {
      refreshLayers();
      return;
    }
    try {
      state.session.set_layer_name(index, value);
      notifyEdit(true);
    } catch (err) {
      toast(err.message || String(err));
      refreshLayers();
    }
  };
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      finish(true);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      finish(false);
    }
  });
  input.addEventListener('blur', () => finish(true));
}

export function refreshLayers() {
  closeLayerMenu();
  const list = $('#layer-list');
  const layers = JSON.parse(state.session.layers_json());
  ensureLayerId();
  syncOnionLayer();
  list.textContent = '';

  for (let i = layers.length - 1; i >= 0; i--) {
    const layer = layers[i];
    if (hiddenByCollapsed(layers, layer)) continue;
    const depth = groupDepth(layers, layer);
    const hasChildren = layer.isGroup && layers.some((item) => item.group === layer.id);
    // A group with children spends an arrow slot before its folder tile.
    // An empty root group drops that slot and aligns with a plain layer; an
    // empty child group still takes one hierarchy step under its parent.
    let indent = '0px';
    if (layer.isGroup && hasChildren) {
      indent = `calc(${depth} * var(--layer-expand-w))`;
    } else if (layer.isGroup) {
      if (depth > 0) {
        indent = `calc(${depth} * var(--layer-expand-w) + var(--layer-row-gap) + var(--layer-expand-w))`;
      }
    } else if (depth > 0) {
      indent = `calc(${depth} * var(--layer-expand-w) + var(--layer-row-gap))`;
    }
    const li = document.createElement('li');
    li.className = 'layer-row'
      + (layer.id === ui.layerId ? ' active' : '')
      + (layer.isGroup ? ' group' : '');
    li.dataset.index = String(i);
    li.dataset.id = layer.id;
    li.draggable = true;

    const eye = document.createElement('button');
    eye.type = 'button';
    eye.className = 'eye' + (layer.visible ? '' : ' off');
    eye.innerHTML = svg(layer.visible ? ICONS.eye : ICONS.eyeOff, 14);
    eye.title = layer.isGroup ? '显示/隐藏组' : '显示/隐藏';
    eye.setAttribute('aria-label', eye.title);
    eye.setAttribute('aria-pressed', String(layer.visible));
    eye.addEventListener('click', (event) => {
      event.stopPropagation();
      try {
        state.session.set_layer_visible(i, !layer.visible);
        notifyEdit(true);
      } catch (err) {
        toast(err.message || String(err));
      }
    });

    const expand = document.createElement('button');
    expand.type = 'button';
    expand.className = 'layer-expand';
    if (hasChildren) {
      const collapsed = ui.collapsedGroups.has(layer.id);
      expand.innerHTML = svg(collapsed ? ICONS.chevronRight : ICONS.chevronDown, 15);
      expand.title = collapsed ? '展开组' : '折叠组';
      expand.setAttribute('aria-expanded', String(!collapsed));
      expand.addEventListener('click', (event) => {
        event.stopPropagation();
        if (collapsed) ui.collapsedGroups.delete(layer.id);
        else ui.collapsedGroups.add(layer.id);
        refreshLayers();
      });
    } else {
      // Empty groups and plain layers have no arrow column: the tile uses the
      // shared icon column for its depth.
      expand.hidden = true;
    }

    let thumb = null;
    if (layer.isGroup) {
      thumb = document.createElement('span');
      thumb.className = 'group-thumb';
      thumb.innerHTML = svg(ICONS.folder, 15);
      thumb.style.marginLeft = indent;
      if (layer.color != null) thumb.style.background = LAYER_COLORS[layer.color] + '33';
    } else {
      thumb = document.createElement('canvas');
      thumb.className = 'thumb';
      thumb.width = 28;
      thumb.height = 28;
      thumb.style.marginLeft = indent;
      paintThumbnail(thumb, i);
    }

    const nameWrap = document.createElement('span');
    nameWrap.className = 'layer-name-wrap';
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = layer.name;
    name.title = `${layer.name} · 双击重命名`;
    nameWrap.appendChild(name);
    if (layer.color != null) {
      const dot = document.createElement('span');
      dot.className = 'layer-color-dot';
      dot.style.background = LAYER_COLORS[layer.color];
      dot.title = '颜色标签';
      nameWrap.appendChild(dot);
    }
    name.addEventListener('dblclick', (event) => {
      event.stopPropagation();
      beginLayerRename(layers, i, name);
    });

    const lock = document.createElement('button');
    lock.type = 'button';
    lock.className = 'lock' + (layer.locked ? ' on' : '');
    lock.innerHTML = svg(layer.locked ? ICONS.lock : ICONS.unlock, 14);
    lock.title = layer.locked ? '解锁图层' : '锁定图层';
    lock.setAttribute('aria-label', lock.title);
    lock.setAttribute('aria-pressed', String(layer.locked));
    lock.hidden = layer.isGroup;
    lock.addEventListener('click', (event) => {
      event.stopPropagation();
      try {
        state.session.set_layer_locked(i, !layer.locked);
        notifyEdit(true);
      } catch (err) {
        toast(err.message || String(err));
      }
    });

    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'more';
    more.innerHTML = svg(ICONS.more, 15);
    more.title = '图层菜单';
    more.setAttribute('aria-label', `${layer.name} 的图层菜单`);
    more.addEventListener('click', (event) => {
      event.stopPropagation();
      if (layerMenu?.dataset.layerId === layer.id) {
        closeLayerMenu();
        return;
      }
      const rect = more.getBoundingClientRect();
      openLayerMenu(layers, layer, i, { x: rect.left, y: rect.bottom + 4 });
    });

    li.append(eye, expand, thumb, nameWrap, lock, more);
    li.addEventListener('click', (event) => {
      if (event.target.closest('button, input, select')) return;
      // Select in place: rebuilding the list here would swallow the second
      // click of a double-click rename.
      ui.layerId = layer.id;
      syncOnionLayer();
      for (const row of list.querySelectorAll('.layer-row')) {
        row.classList.toggle('active', row === li);
      }
      updateLayerInspector(layers);
      refreshTimeline();
      updateStatus();
    });
    li.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      openLayerMenu(layers, layer, i, { x: event.clientX, y: event.clientY });
    });
    li.addEventListener('dragstart', (event) => {
      dragLayerId = layer.id;
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', layer.id);
      li.classList.add('dragging');
    });
    li.addEventListener('dragend', () => {
      dragLayerId = null;
      li.classList.remove('dragging');
    });
    li.addEventListener('dragover', (event) => {
      if (!dragLayerId || dragLayerId === layer.id) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      li.classList.add('drop-target');
    });
    li.addEventListener('dragleave', () => li.classList.remove('drop-target'));
    li.addEventListener('drop', (event) => {
      event.preventDefault();
      li.classList.remove('drop-target');
      const dragged = layers.find((item) => item.id === dragLayerId);
      dragLayerId = null;
      if (!dragged || dragged.id === layer.id) return;
      const from = layers.findIndex((item) => item.id === dragged.id);
      if (layer.isGroup) {
        if (isDescendant(layers, layer.id, dragged.id)) {
          toast('不能把组拖进自己的子组');
          return;
        }
        try {
          state.session.set_layer_group(from, i);
          notifyEdit(true);
        } catch (err) {
          toast(err.message || String(err));
        }
        return;
      }
      if ((dragged.group || null) !== (layer.group || null)) {
        toast('跨组拖拽请用下方父组选择');
        return;
      }
      try {
        state.session.move_layer(from, i);
        notifyEdit(true);
      } catch (err) {
        toast(err.message || String(err));
      }
    });
    list.appendChild(li);
  }

  updateLayerInspector(layers);
  updateTimelineSelection();
}

function updateLayerInspector(layers) {
  const active = layers.find((layer) => layer.id === ui.layerId) || layers[layers.length - 1];
  if (!active) return;
  const inGroup = active.isGroup || !!active.group;
  const add = $('#layer-add');
  if (add) add.title = inGroup ? '在当前组内新增图层' : '新增图层';
  const groupAdd = $('#layer-group-add');
  if (groupAdd) groupAdd.title = inGroup ? '在当前组内新建组' : '新建组';
  const slider = $('#layer-opacity');
  if (slider) {
    slider.value = String(active.opacity);
    $('#layer-opacity-value').textContent = String(active.opacity);
  }
  const parent = $('#layer-parent');
  if (!parent) return;
  parent.textContent = '';
  const none = document.createElement('option');
  none.value = '';
  none.textContent = '无';
  parent.appendChild(none);
  for (const candidate of layers) {
    if (!candidate.isGroup || candidate.id === active.id) continue;
    if (isDescendant(layers, candidate.id, active.id)) continue;
    const option = document.createElement('option');
    option.value = candidate.id;
    option.textContent = candidate.name;
    parent.appendChild(option);
  }
  parent.value = active.group || '';
  parent.onchange = () => {
    try {
      const groupIndex = parent.value
        ? layers.findIndex((item) => item.id === parent.value)
        : null;
      if (groupIndex === -1) throw new Error('父组不存在');
      if (groupIndex !== null) {
        const depth = groupDepth(layers, layers[groupIndex]) + 1;
        if (depth + nestingBelow(layers, active.id) > 8) {
          throw new Error('组嵌套不能超过 8 层');
        }
      }
      state.session.set_layer_group(layers.indexOf(active), groupIndex);
      notifyEdit(true);
    } catch (err) {
      toast(err.message || String(err));
      refreshLayers();
    }
  };

  const blend = $('#layer-blend');
  if (blend) {
    blend.textContent = '';
    for (const [value, label] of BLEND_MODES) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      blend.appendChild(option);
    }
    blend.value = active.blend || 'normal';
    blend.onchange = () => {
      try {
        state.session.set_layer_blend(layers.indexOf(active), blend.value);
        notifyEdit(true);
      } catch (err) {
        toast(err.message || String(err));
        refreshLayers();
      }
    };
  }
}

/** Tab title carries the numbers a bug report needs. */
export function updateTitle() {
  if (!state.session) return;
  let extra = '';
  try {
    const off = JSON.parse(state.session.cel_offset_json(layerIndex(), ui.frame));
    if (off && (off[0] !== 0 || off[1] !== 0)) extra = ` off ${off[0]},${off[1]}`;
  } catch { /* ignore */ }
  document.title = `Dotweave · ${BUILD} · ${state.cw}×${state.ch} z${Math.round(ui.zoom * 10) / 10}${extra}`;
}

let docHandlers = { switch: () => {}, close: () => {}, add: () => {}, rename: () => {} };

/** Inject tab actions (switch/close/add) without importing persistence here. */
export function setDocHandlers(handlers) {
  docHandlers = { ...docHandlers, ...handlers };
}

/** Render the document tab strip from `state.docs`. */
export function refreshTabs() {
  const list = $('#doc-tab-list');
  if (!list) return;
  list.replaceChildren();
  for (const doc of state.docs) {
    const active = doc.id === state.activeDocId;
    // The tab is a container, not a button: nesting the close button inside a
    // button swallowed the close click in real browsers.
    const tab = document.createElement('div');
    tab.className = active ? 'doc-tab active' : 'doc-tab';

    const main = document.createElement('button');
    main.type = 'button';
    main.className = 'doc-tab-main';
    main.setAttribute('role', 'tab');
    main.setAttribute('aria-selected', active ? 'true' : 'false');
    main.title = doc.name || 'Untitled';

    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = doc.name || 'Untitled';
    main.appendChild(name);

    if (doc.dirty) {
      const dot = document.createElement('span');
      dot.className = 'dot';
      dot.title = '未保存';
      main.appendChild(dot);
    }
    main.addEventListener('click', () => docHandlers.switch(doc.id));
    if (active) {
      main.addEventListener('dblclick', (event) => {
        event.preventDefault();
        beginTabRename(tab, doc);
      });
    }
    tab.appendChild(main);

    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'doc-tab-close';
    close.textContent = '×';
    close.title = '关闭';
    close.setAttribute('aria-label', `关闭 ${doc.name || 'Untitled'}`);
    close.addEventListener('click', (event) => {
      event.stopPropagation();
      docHandlers.close(doc.id);
    });
    tab.appendChild(close);
    tab.addEventListener('auxclick', (event) => {
      if (event.button === 1) docHandlers.close(doc.id);
    });
    list.appendChild(tab);
  }

  const add = $('#doc-new-tab');
  if (add && !add.dataset.wired) {
    add.dataset.wired = '1';
    add.addEventListener('click', () => docHandlers.add());
  }
}

/** Inline rename for the active tab; #doc-name stays as the hidden proxy. */
function beginTabRename(tab, doc) {
  const main = tab.querySelector('.doc-tab-main');
  if (!main) return;
  const input = document.createElement('input');
  input.className = 'doc-tab-input';
  input.value = doc.name || 'Untitled';
  input.maxLength = 60;
  input.setAttribute('aria-label', '文档名');
  main.replaceChildren(input);
  input.focus();
  input.select();
  let done = false;
  const finish = (save) => {
    if (done) return;
    done = true;
    if (save) docHandlers.rename(input.value);
    refreshTabs();
  };
  input.addEventListener('click', (event) => event.stopPropagation());
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      finish(true);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      finish(false);
    }
  });
  input.addEventListener('blur', () => finish(true));
}

/**
 * Patch names and dirty dots without replacing the tab DOM.
 *
 * Renames and saves happen while a tab/close button may be under the pointer;
 * rebuilding the strip then swallows the click. Full `refreshTabs` is reserved
 * for add/remove/switch.
 */
export function syncTabState() {
  const tabs = [...document.querySelectorAll('#doc-tab-list .doc-tab')];
  if (tabs.length !== state.docs.length) {
    refreshTabs();
    return;
  }
  state.docs.forEach((doc, index) => {
    const tab = tabs[index];
    const main = tab.querySelector('.doc-tab-main');
    const name = tab.querySelector('.name');
    if (name) name.textContent = doc.name || 'Untitled';
    if (main) main.title = doc.name || 'Untitled';
    const dot = tab.querySelector('.dot');
    if (doc.dirty && !dot && main) {
      const created = document.createElement('span');
      created.className = 'dot';
      created.title = '未保存';
      main.appendChild(created);
    } else if (!doc.dirty && dot) {
      dot.remove();
    }
  });
}

export function refreshPalette() {
  const box = $('#swatches');
  if (!state.session) {
    box.textContent = '';
    return;
  }
  const colors = JSON.parse(state.session.palette_json());
  // Keep the edit target valid after delete/undo/import.
  ui.swatch = colors.length === 0 ? 0 : Math.min(Math.max(ui.swatch, 0), colors.length - 1);
  box.textContent = '';
  colors.forEach((hex, index) => {
    const rgba = hexToRgba(hex);
    const sw = document.createElement('button');
    sw.type = 'button';
    sw.className = 'swatch';
    if (index === ui.swatch) sw.classList.add('active');
    sw.style.background = `rgba(${rgba[0]},${rgba[1]},${rgba[2]},${rgba[3] / 255})`;
    sw.title = hex;
    sw.setAttribute('aria-label', `前景色 ${hex}（右键设为背景）`);
    sw.setAttribute('aria-pressed', index === ui.swatch ? 'true' : 'false');
    sw.addEventListener('click', () => {
      ui.swatch = index;
      setForeground(rgba);
      refreshPalette();
    });
    sw.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      setBackground(rgba);
    });
    box.appendChild(sw);
  });
  const remove = $('#palette-remove');
  const left = $('#palette-left');
  const right = $('#palette-right');
  if (remove) remove.disabled = colors.length === 0;
  if (left) left.disabled = ui.swatch <= 0;
  if (right) right.disabled = ui.swatch >= colors.length - 1;
  updateColorPin();
  placeColorPopover();
  document.dispatchEvent(new CustomEvent('palettechange', { detail: { colors } }));
}

/** Close the drawing-colour flyout. */
export function closeColorPopover() {
  const pop = $('#color-popover');
  if (pop) pop.hidden = true;
  const pin = $('#color-pin');
  if (pin) pin.setAttribute('aria-expanded', 'false');
  const menu = $('#color-more-menu');
  if (menu) menu.hidden = true;
  const more = $('#color-more');
  if (more) more.setAttribute('aria-expanded', 'false');
}

/** Toggle the colour flyout next to the left colour pin. */
/** Place the colour flyout so it always fits and scrolls inside the viewport. */
function placeColorPopover() {
  const pop = $('#color-popover');
  const pin = $('#color-pin');
  if (!pop || !pin || pop.hidden) return;
  const topbar = $('#topbar')?.getBoundingClientRect();
  const minTop = (topbar?.bottom ?? 0) + 8;
  const maxBottom = window.innerHeight - 16;
  placeBeside(pop, $('#tools') || pin, { topAnchor: pin, gap: 10 });
  // Measure at full available height first, then clamp the top to the box.
  pop.style.maxHeight = `${Math.max(120, maxBottom - minTop)}px`;
  const box = pop.getBoundingClientRect();
  const top = Math.min(
    Math.max(minTop, box.top),
    Math.max(minTop, maxBottom - box.height)
  );
  pop.style.top = `${Math.round(top)}px`;
  pop.style.maxHeight = `${Math.max(120, maxBottom - top)}px`;
}

export function toggleColorPopover() {
  const pop = $('#color-popover');
  const pin = $('#color-pin');
  if (!pop || !pin) return;
  if (!pop.hidden) {
    closeColorPopover();
    return;
  }
  closeToolPopover();
  pop.hidden = false;
  pop.scrollTop = 0;
  pin.setAttribute('aria-expanded', 'true');
  updateColorEditor();
  placeColorPopover();
  pop.focus({ preventScroll: true });
}

/** Keep the always-visible colour pin in sync with the current colours. */
export function updateColorPin() {
  const pin = $('#color-pin');
  if (!pin) return;
  const fg = pin.querySelector('.pin-fg');
  const bg = pin.querySelector('.pin-bg');
  if (fg) fg.style.background = `rgba(${ui.fg[0]},${ui.fg[1]},${ui.fg[2]},${ui.fg[3] / 255})`;
  if (bg) bg.style.background = `rgba(${ui.bg[0]},${ui.bg[1]},${ui.bg[2]},${ui.bg[3] / 255})`;
}

function activeRgba() {
  return ui.activeColor === 'bg' ? ui.bg : ui.fg;
}

const RECENT_KEY = PREF_KEYS.recentColors;

function pushRecent(rgba) {
  const key = rgba.join(',');
  let stored = [];
  try {
    stored = getJSON(RECENT_KEY, []);
    if (!Array.isArray(stored)) stored = [];
  } catch {
    stored = [];
  }
  const merged = [rgba.slice(), ...ui.recent, ...stored].filter(
    (item) => Array.isArray(item) && item.length === 4
  );
  const seen = new Set();
  ui.recent = [];
  for (const item of merged) {
    const color = item.map((value) => clampByte(value));
    const id = color.join(',');
    if (seen.has(id)) continue;
    seen.add(id);
    ui.recent.push(color);
    if (ui.recent.length === 12) break;
  }
  try {
    setJSON(RECENT_KEY, ui.recent);
  } catch {
    // Storage can be unavailable (private mode/quota); recent colours stay session-only.
  }
}

/** Load recent drawing colours kept across reloads. */
export function loadRecentColors() {
  try {
    const stored = getJSON(RECENT_KEY, []);
    if (Array.isArray(stored)) {
      const seen = new Set();
      ui.recent = [];
      for (const item of stored) {
        if (!Array.isArray(item) || item.length !== 4) continue;
        if (!item.every((value) => Number.isInteger(value) && value >= 0 && value <= 255)) continue;
        const id = item.join(',');
        if (seen.has(id)) continue;
        seen.add(id);
        ui.recent.push(item);
        if (ui.recent.length === 12) break;
      }
    }
  } catch {
    ui.recent = [];
  }
  renderRecent();
}

function activeHsv() {
  const rgba = activeRgba();
  if (ui.hsv) return { ...ui.hsv, a: rgba[3] };
  const [h, s, v] = rgbToHsv(rgba);
  return { h, s, v, a: rgba[3] };
}

function drawSvSquare(h, s, v) {
  const canvas = $('#color-sv');
  if (!canvas) return;
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(1, Math.round(rect.width));
  const hgt = Math.max(1, Math.round(rect.height));
  const bw = Math.round(w * dpr);
  const bh = Math.round(hgt * dpr);
  if (canvas.width !== bw || canvas.height !== bh) {
    canvas.width = bw;
    canvas.height = bh;
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const [r, g, b] = hsvToRgb(h, 1, 1);
  ctx.fillStyle = `rgb(${r},${g},${b})`;
  ctx.fillRect(0, 0, w, hgt);
  const white = ctx.createLinearGradient(0, 0, w, 0);
  white.addColorStop(0, 'rgba(255,255,255,1)');
  white.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = white;
  ctx.fillRect(0, 0, w, hgt);
  const black = ctx.createLinearGradient(0, 0, 0, hgt);
  black.addColorStop(0, 'rgba(0,0,0,0)');
  black.addColorStop(1, 'rgba(0,0,0,1)');
  ctx.fillStyle = black;
  ctx.fillRect(0, 0, w, hgt);
  const cx = s * w;
  const cy = (1 - v) * hgt;
  ctx.lineWidth = 2;
  ctx.strokeStyle = 'rgba(0,0,0,.75)';
  ctx.beginPath();
  ctx.arc(cx, cy, 5, 0, Math.PI * 2);
  ctx.stroke();
  ctx.strokeStyle = 'rgba(255,255,255,.9)';
  ctx.beginPath();
  ctx.arc(cx, cy, 3, 0, Math.PI * 2);
  ctx.stroke();
}

/** Fill the HSV/RGB/HEX/alpha inputs and chip previews from the active colour. */
export function updateColorEditor() {
  const rgba = activeRgba();
  const hsv = activeHsv();
  const set = (id, value) => {
    const el = $(id);
    if (el && document.activeElement !== el) el.value = String(value);
    const out = $(`${id}-value`);
    if (out) out.textContent = String(value);
  };
  set('#color-h', Math.round(hsv.h));
  set('#color-s-range', Math.round(hsv.s * 100));
  set('#color-v-range', Math.round(hsv.v * 100));
  set('#color-a', rgba[3]);
  for (const [id, value] of [['#color-r', rgba[0]], ['#color-g', rgba[1]], ['#color-b', rgba[2]]]) {
    const el = $(id);
    if (el && document.activeElement !== el) el.value = String(value);
  }
  const hex = $('#color-hex');
  if (hex && document.activeElement !== hex) hex.value = rgbaToHex(rgba);
  const fgChip = $('#fg-chip-color');
  const bgChip = $('#bg-chip-color');
  if (fgChip) fgChip.style.background = `rgba(${ui.fg[0]},${ui.fg[1]},${ui.fg[2]},${ui.fg[3] / 255})`;
  if (bgChip) bgChip.style.background = `rgba(${ui.bg[0]},${ui.bg[1]},${ui.bg[2]},${ui.bg[3] / 255})`;
  const fgChipEl = $('#fg-chip');
  const bgChipEl = $('#bg-chip');
  if (fgChipEl) {
    const active = ui.activeColor === 'fg';
    fgChipEl.classList.toggle('active', active);
    fgChipEl.setAttribute('aria-pressed', String(active));
  }
  if (bgChipEl) {
    const active = ui.activeColor === 'bg';
    bgChipEl.classList.toggle('active', active);
    bgChipEl.setAttribute('aria-pressed', String(active));
  }
  drawSvSquare(hsv.h, hsv.s, hsv.v);
  renderRecent();
}

function renderRecent() {
  const box = $('#recent-colors');
  if (!box) return;
  box.textContent = '';
  for (const rgba of ui.recent) {
    const sw = document.createElement('button');
    sw.type = 'button';
    sw.className = 'recent-swatch';
    sw.style.background = `rgba(${rgba[0]},${rgba[1]},${rgba[2]},${rgba[3] / 255})`;
    sw.title = rgbaToHex(rgba);
    sw.setAttribute('aria-label', `最近颜色 ${rgbaToHex(rgba)}`);
    sw.addEventListener('click', () => {
      if (ui.activeColor === 'bg') setBackground(rgba);
      else setForeground(rgba);
    });
    box.appendChild(sw);
  }
}

const clampByte = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(255, Math.max(0, Math.round(n))) : 0;
};

export function setActiveColor(kind) {
  ui.activeColor = kind === 'bg' ? 'bg' : 'fg';
  ui.hsv = null;
  updateColorEditor();
}

export function setColorHue(hue) {
  const base = activeHsv();
  setColorHsv({ h: hue, s: base.s, v: base.v, a: base.a });
}

export function setColorAlpha(alpha) {
  const base = activeHsv();
  setColorHsv({ h: base.h, s: base.s, v: base.v, a: alpha });
}

export function setColorSv(s, v) {
  const base = activeHsv();
  setColorHsv({ h: base.h, s, v, a: base.a });
}

export function setColorHsv({ h, s, v, a }) {
  const hue = Number.isFinite(h) ? Math.min(360, Math.max(0, Math.round(h))) : 0;
  const sat = Number.isFinite(s) ? Math.min(1, Math.max(0, s)) : 0;
  const val = Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0;
  const alpha = clampByte(a);
  const rgba = hsvToRgb(hue, sat, val);
  rgba.push(alpha);
  ui.hsv = { h: hue, s: sat, v: val, a: alpha };
  if (ui.activeColor === 'bg') setBackground(rgba, false, true);
  else setForeground(rgba, false, true);
}

export function setColorRgb(r, g, b) {
  const rgba = [clampByte(r), clampByte(g), clampByte(b), activeRgba()[3]];
  if (ui.activeColor === 'bg') setBackground(rgba, false);
  else setForeground(rgba, false);
}

export function setColorHex(hex) {
  if (!/^#[0-9a-fA-F]{6}$/.test(hex)) return false;
  const rgba = hexToRgba(hex);
  rgba[3] = activeRgba()[3];
  if (ui.activeColor === 'bg') setBackground(rgba, false);
  else setForeground(rgba, false);
  return true;
}

/** Record the current drawing colour once (slider release / field commit). */
export function rememberCurrentColor() {
  pushRecent(activeRgba());
  renderRecent();
}

export function swapColors() {
  ui.hsv = null;
  [ui.fg, ui.bg] = [ui.bg, ui.fg];
  $('#fg-color').value = rgbaToHex(ui.fg);
  $('#bg-color').value = rgbaToHex(ui.bg);
  updateColorPin();
  updateColorEditor();
}

export function resetColors() {
  setForeground([0, 0, 0, 255]);
  setBackground([255, 255, 255, 255]);
}

export function setForeground(rgba, remember = true, keepHsv = false) {
  if (!keepHsv) ui.hsv = null;
  ui.fg = rgba.slice();
  if (remember) pushRecent(ui.fg);
  $('#fg-color').value = rgbaToHex(rgba);
  updateColorPin();
  updateColorEditor();
}

export function setBackground(rgba, remember = true, keepHsv = false) {
  if (!keepHsv) ui.hsv = null;
  ui.bg = rgba.slice();
  if (remember) pushRecent(ui.bg);
  $('#bg-color').value = rgbaToHex(rgba);
  updateColorPin();
  updateColorEditor();
}

/** Persistent notice for state the user must acknowledge (e.g. conflict copy). */
export function showSaveNotice(text) {
  const el = $('#save-notice');
  if (!el) return;
  $('#save-notice-text').textContent = text;
  el.hidden = false;
}

export function hideSaveNotice() {
  const el = $('#save-notice');
  if (el) el.hidden = true;
}

export function updateStatus() {
  const names = {
    pencil: '铅笔', eraser: '橡皮', fill: '填充', eyedropper: '取色', select: '矩形选区',
    'select-ellipse': '椭圆选区', 'select-lasso': '套索选区', 'select-wand': '魔棒',
    move: '移动', line: '直线', rect: '矩形', ellipse: '椭圆', hand: '抓手',
  };
  const frames = frameList();
  const total = Math.max(1, frames.length);
  const current = Math.min(ui.frame, total - 1) + 1;
  $('#status-hint').textContent =
    `${names[ui.tool] || ui.tool} · 图层 ${layerIndex() + 1} · 帧 ${current}/${total} · ${state.cw}×${state.ch}`;
  const zoom = Math.round(ui.zoom * 100);
  const zoomButton = $('#status-zoom');
  if (zoomButton) {
    zoomButton.textContent = `${zoom}%`;
    zoomButton.title = `缩放 ${zoom}%（点击选择档位）`;
    zoomButton.setAttribute('aria-label', `缩放 ${zoom}%，点击选择档位`);
  }
  const selectionButton = $('#status-selection');
  if (selectionButton) {
    const s = ui.selection;
    selectionButton.hidden = !s;
    if (s) {
      selectionButton.textContent = `选区 ${s.w}×${s.h} @ ${s.x},${s.y} · 取消`;
      selectionButton.title = '取消选区 (Esc / Ctrl+D)';
    }
  }
  const hasSelection = Boolean(ui.selection);
  for (const id of ['#btn-copy', '#btn-cut', '#btn-delete-selection']) {
    const el = $(id);
    if (el) el.disabled = !hasSelection;
  }
  const paste = $('#btn-paste');
  if (paste) paste.disabled = !state.clipboard;
  updateTitle();
}

export function updatePosition(p) {
  $('#status-pos').textContent = p ? `${p[0]}, ${p[1]}` : '—';
}

export function updateDirty() {
  $('#dirty-dot').classList.toggle('on', ui.dirty || ui.savedRevision === null);
}

export function updateUndoButtons() {
  $('#btn-undo').disabled = !state.session.can_undo();
  $('#btn-redo').disabled = !state.session.can_redo();
}

export function currentName() {
  return ($('#doc-name').value || 'Untitled').trim() || 'Untitled';
}

export function updateSaveStatus() {
  const el = $('#status-save');
  if (!el) return;
  el.classList.toggle('error', state.saveStatus.status === 'error');
  el.classList.toggle('offline', navigator.onLine === false);
  if (state.saveStatus.status === 'saving') {
    el.textContent = '保存中…';
  } else if (state.saveStatus.status === 'error') {
    el.textContent = '保存失败 · 重试';
  } else if (ui.dirty) {
    el.textContent = '未保存';
  } else if (state.lastSavedAt) {
    const t = new Date(state.lastSavedAt);
    el.textContent = `已保存 ${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
  } else {
    el.textContent = '自动保存已开启';
  }
  el.title = state.saveStatus.error
    ? `保存失败：${state.saveStatus.error.message || state.saveStatus.error}（点击重试）`
    : '编辑后自动保存；点击立即保存';
  el.classList.toggle('idle', el.textContent === '自动保存已开启');
  const topbar = $('#topbar-save-state');
  if (topbar) {
    topbar.textContent = el.textContent;
    topbar.title = el.title;
    topbar.classList.toggle('error', state.saveStatus.status === 'error');
    topbar.classList.toggle('offline', navigator.onLine === false);
    topbar.classList.toggle('idle', el.textContent === '自动保存已开启');
  }
}

export function setTool(tool) {
  ui.tool = tool;
  ui.selectionDraft = null;
  ui.transform = null;
  closeToolPopover();
  closeColorPopover();
  document.querySelectorAll('.tool').forEach((b) => {
    b.classList.toggle('active', b.dataset.tool === tool);
  });
  const canvas = $('#view');
  if (canvas) {
    canvas.classList.toggle('hand', tool === 'hand');
    if (tool !== 'hand') canvas.classList.remove('panning');
  }
  updateContextBar();
  updateStatus();
  document.dispatchEvent(new CustomEvent('pixeltool:tool', { detail: tool }));
}

const TOOL_NAMES = {
  pencil: '铅笔',
  eraser: '橡皮',
  line: '直线',
  rect: '矩形',
  ellipse: '椭圆',
  fill: '填充',
  eyedropper: '取色',
  select: '矩形选区',
  'select-ellipse': '椭圆选区',
  'select-lasso': '套索选区',
  'select-wand': '魔棒',
  hand: '抓手',
};

/** Tools that own a flyout panel. */
export function toolHasOptions(tool) {
  return [
    'pencil', 'eraser', 'line', 'rect', 'ellipse', 'fill', 'eyedropper',
    'select', 'select-ellipse', 'select-lasso', 'select-wand',
  ].includes(tool);
}

const VIEW_PREFS_KEY = PREF_KEYS.view;
const SYMMETRY_MODES = ['none', 'vertical', 'horizontal', 'both'];

/** Load display-only view preferences (symmetry, pixel grid) at boot. */
export function loadViewPrefs() {
  try {
    const saved = getJSON(VIEW_PREFS_KEY, null);
    if (saved && SYMMETRY_MODES.includes(saved.symmetry)) ui.symmetry = saved.symmetry;
    if (saved && typeof saved.grid === 'boolean') ui.grid = saved.grid;
  } catch {
    // A corrupt preference is not worth blocking the editor.
  }
}

function saveViewPrefs() {
  try {
    setJSON(VIEW_PREFS_KEY, {
      symmetry: ui.symmetry,
      grid: ui.grid,
    });
  } catch {
    // Storage full/blocked: the session still works.
  }
}

/** Push the display-only symmetry mode into the active wasm session. */
export function pushSymmetry() {
  if (!state.session) return;
  try {
    state.session.set_symmetry(ui.symmetry);
  } catch {
    // An old wasm build without symmetry should not break painting.
  }
}

export function syncSymmetryControls() {
  document.querySelectorAll('[data-symmetry]').forEach((button) => {
    const active = button.dataset.symmetry === ui.symmetry;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  });
}

/** Set the mirror mode; it applies to the next stroke/shape/fill. */
export function setSymmetry(mode) {
  if (!SYMMETRY_MODES.includes(mode)) return;
  ui.symmetry = mode;
  saveViewPrefs();
  pushSymmetry();
  syncSymmetryControls();
  draw();
}

/** Toggle the display-only pixel grid (shown from 400% zoom). */
export function setGrid(enabled) {
  ui.grid = Boolean(enabled);
  saveViewPrefs();
  draw();
}

/** Sync the tool flyout contents and title for the current tool. */
export function updateContextBar() {
  const pop = $('#tool-popover');
  if (!pop) return;
  const title = $('#tool-popover-title');
  if (title) title.textContent = TOOL_NAMES[ui.tool] || ui.tool;
  const brushTool = ['pencil', 'eraser', 'line', 'rect', 'ellipse'].includes(ui.tool);
  const fillTool = ui.tool === 'fill';
  const paintTool = brushTool || fillTool;
  const sampleTool = ui.tool === 'eyedropper';
  const selectTool = ['select', 'select-ellipse', 'select-lasso', 'select-wand'].includes(ui.tool);
  const brush = $('#brush-controls');
  if (brush) brush.hidden = !brushTool;
  const fill = $('#fill-controls');
  if (fill) fill.hidden = !fillTool;
  const symmetry = $('#symmetry-controls');
  if (symmetry) symmetry.hidden = !paintTool;
  const sample = $('#sample-controls');
  if (sample) sample.hidden = !sampleTool;
  const select = $('#select-controls');
  if (select) select.hidden = !selectTool;
  if (selectTool) syncSelectControls();
  if (brushTool) syncBrushControls();
  if (fillTool) syncFillControls();
  if (paintTool) syncSymmetryControls();
  if (sampleTool) syncSampleControls();
}

export function closeToolPopover() {
  const pop = $('#tool-popover');
  if (pop) pop.hidden = true;
  document.querySelectorAll('.tool[data-tool]').forEach((button) => {
    button.setAttribute('aria-expanded', 'false');
  });
}

/** Toggle the options flyout next to the active tool button. */
export function toggleToolPopover(anchorEl) {
  const pop = $('#tool-popover');
  if (!pop) return;
  if (!pop.hidden) {
    closeToolPopover();
    return;
  }
  if (!toolHasOptions(ui.tool)) return;
  closeColorPopover();
  updateContextBar();
  pop.hidden = false;
  const rail = $('#tools');
  const anchor = anchorEl || document.querySelector(`.tool[data-tool="${ui.tool}"]`) || rail;
  placeBeside(pop, rail || anchor, { topAnchor: anchor, gap: 10 });
  pop.focus({ preventScroll: true });
  document.querySelectorAll('.tool[data-tool]').forEach((button) => {
    button.setAttribute('aria-expanded', String(button.dataset.tool === ui.tool));
  });
}

function syncBrushControls() {
  const size = $('#brush-size');
  const sizeValue = $('#brush-size-value');
  if (size) size.value = String(ui.brush);
  if (sizeValue) sizeValue.textContent = String(ui.brush);
  const eraser = ui.tool === 'eraser';
  const opacity = $('#brush-opacity');
  const opacityValue = $('#brush-opacity-value');
  const strength = eraser ? ui.eraserStrength : ui.brushOpacity;
  if (opacity) {
    opacity.disabled = false;
    opacity.value = String(strength);
  }
  if (opacityValue) opacityValue.textContent = String(strength);
  const field = $('#brush-opacity-field');
  if (field) {
    field.classList.remove('disabled');
    const label = field.querySelector('span');
    if (label) label.textContent = eraser ? '强度' : '不透明度';
    field.title = eraser ? '按 alpha 擦除；255 为完全擦除' : '';
  }
  const pixelPerfect = $('#brush-pixel-perfect');
  if (pixelPerfect) {
    pixelPerfect.checked = ui.pixelPerfect;
    pixelPerfect.disabled = ui.brush !== 1;
  }
  const pixelPerfectField = $('#brush-pixel-perfect-field');
  if (pixelPerfectField) {
    pixelPerfectField.hidden = ui.tool !== 'pencil' && ui.tool !== 'eraser';
    pixelPerfectField.title =
      ui.brush !== 1 ? '像素完美只作用于 1px 笔刷' : '剔除斜线拐角的 L 形像素';
  }
  document.querySelectorAll('[data-shape]').forEach((b) => {
    const active = b.dataset.shape === ui.brushShape;
    b.classList.toggle('active', active);
    b.setAttribute('aria-pressed', String(active));
  });
}

let brushHudTimer = null;

/** Show the size/strength HUD next to the active tool for a moment. */
export function showBrushHud(text) {
  const el = $('#brush-hud');
  if (!el) return;
  // The flyout already shows the value; a HUD on top would cover its title.
  const popover = $('#tool-popover');
  if (popover && !popover.hidden) return;
  el.textContent = text;
  el.hidden = false;
  const anchor = document
    .querySelector(`.tool[data-tool="${ui.tool}"]`)
    ?.getBoundingClientRect?.();
  const rail = $('#tools')?.getBoundingClientRect?.();
  if (anchor) {
    // Short viewports turn the rail into two columns; stay clear of the whole
    // rail, not just the active button.
    el.style.left = `${Math.round(Math.max(anchor.right, rail?.right ?? 0) + 10)}px`;
    el.style.top = `${Math.round(anchor.top)}px`;
  }
  clearTimeout(brushHudTimer);
  brushHudTimer = setTimeout(() => {
    el.hidden = true;
  }, 900);
}

/** Show the current zoom percentage for a moment above the status bar. */
export function showZoomHud() {
  const el = $('#brush-hud');
  const anchor = $('#status-zoom')?.getBoundingClientRect?.();
  if (!el || !anchor) return;
  el.textContent = `${Math.round(ui.zoom * 100)}%`;
  el.hidden = false;
  const width = el.offsetWidth;
  el.style.left = `${Math.round(anchor.left + anchor.width / 2 - width / 2)}px`;
  el.style.top = `${Math.round(anchor.top - el.offsetHeight - 8)}px`;
  clearTimeout(brushHudTimer);
  brushHudTimer = setTimeout(() => {
    el.hidden = true;
  }, 900);
}

export function setBrush(n, announce = true) {
  ui.brush = Math.min(BRUSH_MAX, Math.max(BRUSH_MIN, Math.round(n)));
  document.querySelectorAll('.bsize').forEach((b) => {
    b.classList.toggle('active', Number(b.dataset.brush) === ui.brush);
  });
  const cycle = $('#btn-brush');
  if (cycle) cycle.textContent = `笔${ui.brush}`;
  syncBrushControls();
  if (state.session) draw();
  updateStatus();
  if (announce) showBrushHud(`${ui.brush} px`);
}

export function setEraserStrength(value) {
  ui.eraserStrength = Math.min(255, Math.max(1, Math.round(value)));
  syncBrushControls();
}

export function setPixelPerfect(on) {
  ui.pixelPerfect = Boolean(on);
  syncBrushControls();
}

/** Double-clicking a brush tool restores the defaults. */
export function resetBrushOptions() {
  ui.brush = BRUSH_MIN;
  ui.brushShape = 'square';
  ui.brushOpacity = 255;
  ui.eraserStrength = 255;
  ui.pixelPerfect = true;
  syncBrushControls();
  document.querySelectorAll('.bsize').forEach((b) => {
    b.classList.toggle('active', Number(b.dataset.brush) === ui.brush);
  });
  const cycle = $('#btn-brush');
  if (cycle) cycle.textContent = `笔${ui.brush}`;
  if (state.session) draw();
  updateStatus();
  showBrushHud('重置 1 px / 255');
}

function syncFillControls() {
  const tolerance = $('#fill-tolerance');
  const value = $('#fill-tolerance-value');
  if (tolerance) tolerance.value = String(ui.fillTolerance);
  if (value) value.textContent = String(ui.fillTolerance);
  document.querySelectorAll('[data-fill-mode]').forEach((b) => {
    const active = (b.dataset.fillMode === 'global') === ui.fillGlobal;
    b.classList.toggle('active', active);
    b.setAttribute('aria-pressed', String(active));
  });
  document.querySelectorAll('[data-fill-sample]').forEach((b) => {
    const active = (b.dataset.fillSample === 'composite') === ui.fillSampleComposite;
    b.classList.toggle('active', active);
    b.setAttribute('aria-pressed', String(active));
  });
}

function syncSampleControls() {
  document.querySelectorAll('[data-sample]').forEach((b) => {
    const active = (b.dataset.sample === 'layer') === ui.sampleCurrentLayer;
    b.classList.toggle('active', active);
    b.setAttribute('aria-pressed', String(active));
  });
}

function syncSelectControls() {
  document.querySelectorAll('[data-select-mode]').forEach((b) => {
    const active = b.dataset.selectMode === ui.selectMode;
    b.classList.toggle('active', active);
    b.setAttribute('aria-pressed', String(active));
  });
  document.querySelectorAll('[data-select-sample]').forEach((b) => {
    const active = (b.dataset.selectSample === 'composite') === ui.selectSampleComposite;
    b.classList.toggle('active', active);
    b.setAttribute('aria-pressed', String(active));
  });
  const tolerance = $('#select-tolerance');
  if (tolerance) tolerance.value = String(ui.selectTolerance);
  const value = $('#select-tolerance-value');
  if (value) value.textContent = String(ui.selectTolerance);
  const wand = $('#select-wand-controls');
  if (wand) wand.hidden = ui.tool !== 'select-wand';
  const clear = $('#select-clear');
  if (clear) clear.disabled = !ui.selection || Boolean(ui.transform);
  document.querySelectorAll('[data-transform]').forEach((b) => {
    const action = b.dataset.transform;
    // The 3x3 grid keeps its slots; commit/cancel stay visible but disabled
    // until a transform is active, so the panel does not collapse a row.
    b.hidden = false;
    if (action === 'commit' || action === 'cancel') {
      b.disabled = !ui.transform;
    } else {
      b.disabled = !ui.selection || Boolean(ui.transform);
    }
  });
}

export function setFillTolerance(value) {
  ui.fillTolerance = Math.min(255, Math.max(0, Math.round(value)));
  syncFillControls();
}

export function setFillGlobal(global) {
  ui.fillGlobal = Boolean(global);
  syncFillControls();
}

export function setFillSampleComposite(composite) {
  ui.fillSampleComposite = Boolean(composite);
  syncFillControls();
}

export function setSampleCurrentLayer(current) {
  ui.sampleCurrentLayer = Boolean(current);
  syncSampleControls();
}

export function setBrushShape(shape) {
  if (shape !== 'square' && shape !== 'circle') return;
  ui.brushShape = shape;
  syncBrushControls();
}

export function setBrushOpacity(opacity) {
  ui.brushOpacity = Math.min(255, Math.max(1, Math.round(opacity)));
  syncBrushControls();
}

export function cycleBrush() {
  setBrush(BRUSH_SIZES.find((size) => size > ui.brush) ?? BRUSH_SIZES[0]);
}

export function setMoreOpen(open) {
  $('#more-menu').hidden = !open;
  $('#btn-more').setAttribute('aria-expanded', String(open));
}

export function setPanelsOpen(open) {
  const panels = $('#panels');
  if (narrowScreen()) panels.classList.toggle('open', open);
  else panels.classList.toggle('collapsed', !open);
  const scrim = $('#panel-scrim');
  if (scrim) scrim.hidden = !(narrowScreen() && open);
  $('#btn-menu').setAttribute('aria-expanded', String(open));
  $('#btn-menu').title = open ? '隐藏面板' : '显示面板';
}

/** Toggle the side panel using the same narrow/desktop rules. */
export function togglePanels() {
  const panels = $('#panels');
  const open = narrowScreen()
    ? panels.classList.contains('open')
    : !panels.classList.contains('collapsed');
  setPanelsOpen(!open);
}
