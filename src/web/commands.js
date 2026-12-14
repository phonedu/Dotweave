// Shell command registry, keyboard bindings and the command palette.
//
// One registry feeds both the palette and the keyboard, so a command and its
// shortcut cannot drift. Document edits still go through the wasm Session;
// this module only orchestrates shell actions. No dependency on chrome.js or
// persistence.js: callers register closures, which keeps the module a leaf.

import { $ } from './dom.js';

const isMac = /Mac|iPhone|iPad|iPod/.test(
  (typeof navigator !== 'undefined' && (navigator.platform || navigator.userAgent)) || ''
);

const registry = [];
const byChord = new Map();
const conflicts = [];
let errorHandler = (error) => console.error(error);

/** Route command failures to the shell toast instead of an unhandled error. */
export function setCommandErrorHandler(fn) {
  errorHandler = fn;
}

/** Platform modifier name used in labels. */
export function commandModifier() {
  return isMac ? '⌘' : 'Ctrl';
}

function normalizeKey(key) {
  return key.length === 1 ? key.toUpperCase() : key;
}

function parseChord(text) {
  const raw = String(text).trim();
  if (!raw) return null;
  // `+` is a key, not a separator.
  if (raw === '+') return { mod: false, alt: false, shift: false, key: '+' };
  const parts = raw.split('+').filter(Boolean);
  const key = normalizeKey(parts.pop());
  if (!key) return null;
  let mod = false;
  let alt = false;
  let shift = false;
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === 'mod') mod = true;
    else if (lower === 'alt') alt = true;
    else if (lower === 'shift') shift = true;
  }
  return { mod, alt, shift, key };
}

function chordId(chord) {
  return `${chord.mod ? 'M' : ''}${chord.alt ? 'A' : ''}${chord.shift ? 'S' : ''}:${chord.key}`;
}

function eventChord(event) {
  const letter = event.key.length === 1 && /^[a-z]$/i.test(event.key);
  // Symbols such as `+` already encode Shift; only letters/named keys do.
  const shift = event.shiftKey && (letter || event.key.length > 1);
  return chordId({
    mod: isMac ? event.metaKey : event.ctrlKey,
    alt: event.altKey,
    shift,
    key: normalizeKey(event.key),
  });
}

/** Human-readable binding, e.g. `Ctrl+Shift+P` or `⌘⇧P`. */
export function labelForKeys(keys) {
  const key = Array.isArray(keys) ? keys[0] : keys;
  if (!key) return '';
  return String(key)
    .split('+')
    .filter(Boolean)
    .map((part) => {
      const lower = part.toLowerCase();
      if (lower === 'mod') return commandModifier();
      if (lower === 'shift') return isMac ? '⇧' : 'Shift';
      if (lower === 'alt') return isMac ? '⌥' : 'Alt';
      return part.length === 1 ? part.toUpperCase() : part;
    })
    .join(isMac ? '' : '+');
}

/**
 * Register one shell command.
 *
 * `{ id, title, group, keys?, run, enabled? }`. Duplicate bindings are
 * recorded (not thrown) so the palette can surface them.
 */
export function register(command) {
  const entry = {
    group: '其他',
    keys: [],
    ...command,
  };
  const keys = Array.isArray(entry.keys) ? entry.keys : entry.keys ? [entry.keys] : [];
  entry.keys = keys;
  registry.push(entry);
  for (const key of keys) {
    const chord = parseChord(key);
    if (!chord) continue;
    const id = chordId(chord);
    const existing = byChord.get(id);
    if (existing) {
      conflicts.push({ chord: id, label: labelForKeys(key), a: existing.id, b: entry.id });
    } else {
      byChord.set(id, entry);
    }
  }
  return entry;
}

/** Registered commands, in registration order. */
export function listCommands() {
  return registry.slice();
}

/** Duplicate shortcut bindings found at registration time. */
export function conflictsList() {
  return conflicts.slice();
}

function isEnabled(command) {
  try {
    return command.enabled ? command.enabled() !== false : true;
  } catch {
    return true;
  }
}

function runCommand(command) {
  if (!isEnabled(command)) return false;
  try {
    command.run();
    return true;
  } catch (error) {
    errorHandler(error);
    return false;
  }
}

/** Match one keydown against the registry; returns true when handled. */
export function handleKey(event) {
  if (event.defaultPrevented) return false;
  const command = byChord.get(eventChord(event));
  if (!command) return false;
  event.preventDefault();
  runCommand(command);
  return true;
}

// ---- palette ------------------------------------------------------------

let matches = [];
let cursor = 0;

export function commandPaletteOpen() {
  const panel = $('#command-palette');
  return !!panel && !panel.hidden;
}

function renderPalette() {
  const list = $('#command-list');
  list.textContent = '';
  if (matches.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'cmd-empty';
    empty.textContent = '没有匹配的命令';
    list.appendChild(empty);
    return;
  }
  matches.forEach((command, index) => {
    const item = document.createElement('li');
    item.className = index === cursor ? 'cmd-item selected' : 'cmd-item';
    item.setAttribute('role', 'option');
    item.setAttribute('aria-selected', index === cursor ? 'true' : 'false');

    const title = document.createElement('span');
    title.className = 'cmd-title';
    title.textContent = command.title;
    const group = document.createElement('span');
    group.className = 'cmd-group';
    group.textContent = command.group;
    const key = document.createElement('span');
    key.className = 'cmd-key';
    key.textContent = labelForKeys(command.keys);

    item.append(title, group, key);
    item.addEventListener('mousedown', (event) => {
      event.preventDefault();
      cursor = index;
      activatePalette();
    });
    list.appendChild(item);
  });
}

function filterPalette(query) {
  const text = query.trim().toLowerCase();
  matches = registry.filter((command) => {
    if (!text) return true;
    return `${command.title} ${command.id} ${command.group}`.toLowerCase().includes(text);
  });
  cursor = 0;
  renderPalette();
}

function activatePalette() {
  const command = matches[cursor];
  if (!command) return;
  closeCommandPalette();
  runCommand(command);
}

function wirePalette() {
  const panel = $('#command-palette');
  if (!panel || panel.dataset.wired) return;
  panel.dataset.wired = '1';
  const input = $('#command-input');
  input.addEventListener('input', () => filterPalette(input.value));
  input.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (matches.length) cursor = (cursor + 1) % matches.length;
      renderPalette();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (matches.length) cursor = (cursor - 1 + matches.length) % matches.length;
      renderPalette();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      activatePalette();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      closeCommandPalette();
    }
  });
  panel.addEventListener('mousedown', (event) => {
    if (event.target === panel) closeCommandPalette();
  });
}

export function openCommandPalette() {
  const panel = $('#command-palette');
  if (!panel || !panel.hidden) return;
  wirePalette();
  panel.hidden = false;
  const input = $('#command-input');
  input.value = '';
  filterPalette('');
  const conflictsEl = $('#command-conflicts');
  if (conflictsEl) {
    conflictsEl.textContent = conflicts.length
      ? `${conflicts.length} 个快捷键冲突：${conflicts.map((c) => c.label).join('、')}`
      : '';
  }
  requestAnimationFrame(() => input.focus());
}

export function closeCommandPalette() {
  const panel = $('#command-palette');
  if (!panel) return;
  panel.hidden = true;
  $('#command-input').blur();
}
