// Author profile and export-only watermark overlay .
//
// The profile is a small local preference: identity, license and an optional
// signature image (data URL, ≤64 KiB). Watermarks are generated as a full-size
// RGBA overlay for the export pipeline; they never enter the document.

export const AUTHOR_KEY = 'pixeltool:author';
export const SIGNATURE_MAX_BYTES = 64 * 1024;

const EMPTY = {
  name: '',
  handle: '',
  homepage: '',
  license: '',
  copyright: '',
  signature: '',
};

function clean(value, max = 200) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

export function loadAuthor() {
  try {
    const raw = JSON.parse(localStorage.getItem(AUTHOR_KEY) || 'null');
    if (!raw || typeof raw !== 'object') return { ...EMPTY };
    return {
      ...EMPTY,
      name: clean(raw.name, 80),
      handle: clean(raw.handle, 80),
      homepage: clean(raw.homepage, 200),
      license: clean(raw.license, 80),
      copyright: clean(raw.copyright, 200),
      signature: typeof raw.signature === 'string' && raw.signature.startsWith('data:image/')
        ? raw.signature
        : '',
    };
  } catch {
    return { ...EMPTY };
  }
}

export function saveAuthor(profile) {
  const next = {
    ...EMPTY,
    ...profile,
    name: clean(profile?.name, 80),
    handle: clean(profile?.handle, 80),
    homepage: clean(profile?.homepage, 200),
    license: clean(profile?.license, 80),
    copyright: clean(profile?.copyright, 200),
    signature: typeof profile?.signature === 'string' && profile.signature.startsWith('data:image/')
      ? profile.signature
      : '',
  };
  localStorage.setItem(AUTHOR_KEY, JSON.stringify(next));
  return next;
}

/** Metadata object for the WASM export API; empty fields are dropped. */
export function authorMetadata(profile) {
  const metadata = {};
  if (profile?.name) metadata.author = profile.name;
  if (profile?.copyright) metadata.copyright = profile.copyright;
  if (profile?.license) metadata.license = profile.license;
  if (profile?.homepage) metadata.source = profile.homepage;
  if (profile?.handle) metadata.comment = profile.handle;
  metadata.software = 'Dotweave';
  return metadata;
}

function loadSignature(dataUrl) {
  return new Promise((resolve) => {
    if (!dataUrl) {
      resolve(null);
      return;
    }
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => resolve(null);
    image.src = dataUrl;
  });
}

function corner(width, height, margin, w, h, position) {
  const right = position.includes('r');
  const bottom = position.includes('b');
  return {
    x: right ? width - margin - w : margin,
    y: bottom ? height - margin - h : margin,
  };
}

/**
 * Build a full-size RGBA overlay. Signature image wins when available; text is
 * the fallback. Returns null when the profile has no visible identity.
 */
export async function buildWatermarkOverlay(profile, {
  width,
  height,
  kind = 'auto',
  position = 'br',
  opacity = 0.7,
} = {}) {
  if (!profile || !Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    return null;
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const margin = Math.max(2, Math.round(Math.min(width, height) * 0.02));
  let drew = false;

  if (kind !== 'text' && profile.signature) {
    const image = await loadSignature(profile.signature);
    if (image) {
      const scale = Math.min(
        (width * 0.28) / image.naturalWidth,
        (height * 0.18) / image.naturalHeight,
        4,
      );
      if (Number.isFinite(scale) && scale > 0) {
        const w = Math.max(1, Math.round(image.naturalWidth * scale));
        const h = Math.max(1, Math.round(image.naturalHeight * scale));
        const at = corner(width, height, margin, w, h, position);
        ctx.globalAlpha = Math.min(1, Math.max(0.05, opacity));
        ctx.imageSmoothingEnabled = true;
        ctx.drawImage(image, at.x, at.y, w, h);
        drew = true;
      }
    }
  }

  const text = profile.name ? `${profile.name}${profile.handle ? ` · ${profile.handle}` : ''}` : '';
  if (!drew && text) {
    let size = Math.max(10, Math.round(Math.min(width, height) * 0.055));
    const font = (px) => `600 ${px}px -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans SC", sans-serif`;
    ctx.font = font(size);
    const maxWidth = width * 0.9;
    while (size > 8 && ctx.measureText(text).width > maxWidth) {
      size -= 1;
      ctx.font = font(size);
    }
    const metrics = ctx.measureText(text);
    const textHeight = Math.round(size * 1.2);
    const at = corner(width, height, margin, Math.ceil(metrics.width), textHeight, position);
    ctx.globalAlpha = Math.min(1, Math.max(0.05, opacity));
    ctx.textBaseline = 'bottom';
    ctx.lineJoin = 'round';
    ctx.lineWidth = Math.max(2, Math.round(size / 6));
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.65)';
    ctx.strokeText(text, at.x, at.y + textHeight);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.95)';
    ctx.fillText(text, at.x, at.y + textHeight);
    drew = true;
  }

  if (!drew) return null;
  return {
    width,
    height,
    data: new Uint8Array(ctx.getImageData(0, 0, width, height).data),
  };
}

// ---------- trace ledger  ----------

export const TRACE_LEDGER_KEY = 'pixeltool:trace-ledger';
const LEDGER_MAX = 500;

export function newTraceId() {
  const bytes = new Uint8Array(8);
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function loadTraceLedger() {
  try {
    const raw = JSON.parse(localStorage.getItem(TRACE_LEDGER_KEY) || '[]');
    return Array.isArray(raw) ? raw.filter((entry) => entry && typeof entry.id === 'string') : [];
  } catch {
    return [];
  }
}

export function appendTraceEntry(entry) {
  const list = loadTraceLedger();
  list.unshift({
    id: String(entry.id || ''),
    at: entry.at || Date.now(),
    projectId: entry.projectId || null,
    projectName: String(entry.projectName || ''),
    file: String(entry.file || ''),
    recipient: String(entry.recipient || '').slice(0, 80),
  });
  const trimmed = list.slice(0, LEDGER_MAX);
  try {
    localStorage.setItem(TRACE_LEDGER_KEY, JSON.stringify(trimmed));
  } catch {
    /* ledger is best-effort; never block the export */
  }
  return trimmed;
}

export function clearTraceLedger() {
  try {
    localStorage.removeItem(TRACE_LEDGER_KEY);
  } catch {
    /* ignore */
  }
}
