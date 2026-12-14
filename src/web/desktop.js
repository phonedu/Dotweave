// Desktop shell bridge for Tauri v2.
//
// All file I/O goes through two Rust commands: desktop_open_file (native open
// dialog -> framed bytes) and desktop_save_file (raw bytes + x-filename header
// -> native save dialog + atomic write). The browser build never installs this
// bridge, so Web/PWA behavior stays unchanged.

import { toast } from './bridge.js';

export function isDesktop() {
  return Boolean(
    typeof window !== 'undefined' &&
    window.__TAURI__ &&
    window.__TAURI__.core &&
    typeof window.__TAURI__.core.invoke === 'function'
  );
}

function invoke(cmd, args, options) {
  return window.__TAURI__.core.invoke(cmd, args, options);
}

function toBytes(data) {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (typeof data === 'string') return new TextEncoder().encode(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return new Uint8Array(data);
}

function downloadInBrowser(bytes, filename, type) {
  const blob = new Blob([bytes], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

/** Save bytes through the desktop save dialog, or download in a browser. */
let saveOpen = false;

function isAndroid() {
  return /Android/i.test(navigator.userAgent || '');
}

function bytesToBase64(data) {
  let binary = '';
  const chunk = 0x8000;
  for (let index = 0; index < data.length; index += chunk) {
    binary += String.fromCharCode(...data.subarray(index, index + chunk));
  }
  return btoa(binary);
}

export async function saveBytes(bytes, filename, type = 'application/octet-stream') {
  if (!isDesktop()) {
    downloadInBrowser(bytes, filename, type);
    return true;
  }
  if (saveOpen) return false;
  saveOpen = true;
  try {
    const data = toBytes(bytes);
    // Android WebView IPC has no raw request body; send base64 JSON instead.
    const result = isAndroid()
      ? await invoke('desktop_save_file', { filename, data: bytesToBase64(data) })
      : await invoke('desktop_save_file', data, {
          headers: { 'x-filename': encodeURIComponent(filename) },
        });
    return Boolean(result && result.saved);
  } finally {
    saveOpen = false;
  }
}

function kindForAccept(accept) {
  const value = (accept || '').toLowerCase();
  if (value.includes('gpl')) return 'gpl';
  if (value.includes('json')) return 'json';
  if (!value || value === '*/*') return 'import';
  if (value.includes('pxproj')) return 'project';
  if (value.includes('png') && value.includes('webp')) return 'image';
  if (value.includes('png')) return 'png';
  return 'all';
}

function mimeForName(name) {
  const lower = name.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.json')) return 'application/json';
  if (lower.endsWith('.gpl')) return 'text/plain';
  return 'application/octet-stream';
}

/** Open the native descriptor chosen by the shell for one input's accept list. */
async function pickFile(kind) {
  const raw = await invoke('desktop_open_file', { kind });
  let bytes;
  if (raw instanceof ArrayBuffer) bytes = new Uint8Array(raw);
  else if (raw instanceof Uint8Array) bytes = raw;
  else if (Array.isArray(raw)) bytes = Uint8Array.from(raw);
  else return null;
  if (!bytes.length) return null; // cancelled
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const nameLen = view.getUint32(0, true);
  const nameEnd = 4 + nameLen;
  if (nameEnd > bytes.byteLength) return null;
  const name = new TextDecoder().decode(bytes.subarray(4, nameEnd));
  const data = bytes.slice(nameEnd);
  return new File([data], name, { type: mimeForName(name) });
}

let pickerOpen = false;

function interceptFileInputs() {
  document.addEventListener(
    'click',
    (event) => {
      const input = event.target;
      if (!(input instanceof HTMLInputElement) || input.type !== 'file') return;
      event.preventDefault();
      if (pickerOpen) return;
      pickerOpen = true;
      void pickFile(kindForAccept(input.accept))
        .then((file) => {
          if (!file) return;
          const transfer = new DataTransfer();
          transfer.items.add(file);
          input.files = transfer.files;
          input.dispatchEvent(new Event('change', { bubbles: true }));
        })
        .catch((error) => {
          const message = error && error.message ? error.message : String(error);
          toast(`打开失败：${message}`);
        })
        .finally(() => {
          pickerOpen = false;
        });
    },
    true
  );
}

/** Wire native title syncing and file-input interception once at boot. */
export function initDesktop() {
  if (!isDesktop()) return false;
  interceptFileInputs();
  const syncTitle = () => {
    const title = document.title || 'Dotweave';
    try {
      const win = window.__TAURI__.window;
      const promise = win && win.getCurrentWindow().setTitle(title);
      if (promise && typeof promise.catch === 'function') promise.catch(() => {});
    } catch { /* title sync is best effort */ }
  };
  if (!isAndroid()) {
    const title = document.querySelector('title');
    if (title) {
      new MutationObserver(syncTitle).observe(title, {
        childList: true,
        characterData: true,
        subtree: true,
      });
    }
    syncTitle();
  }
  return true;
}
