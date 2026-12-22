// Headless export policy: file naming, frame ranges, sprite-sheet geometry and
// trace preconditions. Pure functions so the dialog and tests share one rule.

export const EXPORT_FORMATS = ['png', 'gif', 'apng', 'sheet'];
export const EXPORT_RANGES = ['current', 'all', 'tag'];
export const EXPORT_PRESETS = {
  publish: { watermark: true, metadata: true, trace: false },
  deliver: { watermark: false, metadata: true, trace: false },
  trace: { watermark: false, metadata: true, trace: true },
  archive: { watermark: false, metadata: true, trace: false },
};

export function safeBaseName(value, fallback = 'dotweave') {
  const cleaned = String(value || '')
    .replace(/\.(png|gif|apng|json|zip|pxproj)$/i, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || fallback;
}

/** Frame indices in document order for a range selection. */
export function exportFrameIndices({
  frames = [],
  tags = [],
  range = 'current',
  activeFrame = 0,
  tagId = '',
} = {}) {
  if (range === 'current') return [activeFrame];
  if (range === 'all') return frames.map((_, index) => index);
  // Any range other than current/all is a tag lookup, matching the old dialog
  // fallback; tags may be malformed from a stale session.
  const safeTags = Array.isArray(tags) ? tags : [];
  const tag = safeTags.find((item) => item && item.id === tagId);
  if (tag) {
    const from = frames.findIndex((frame) => frame.id === tag.from);
    const to = frames.findIndex((frame) => frame.id === tag.to);
    if (from >= 0 && to >= 0) {
      return Array.from(
        { length: Math.abs(to - from) + 1 },
        (_, index) => Math.min(from, to) + index
      );
    }
  }
  return [activeFrame];
}

/** Pixel dimensions of a sprite sheet, clamped like the export dialog. */
export function spriteSheetSize({
  width,
  height,
  count,
  scale = 1,
  columns = 1,
  spacing = 0,
  margin = 0,
}) {
  const safeCount = Math.max(1, count);
  const safeColumns = Math.max(1, Math.min(safeCount, Number(columns) || 1));
  const safeSpacing = Math.max(0, Number(spacing) || 0);
  const safeMargin = Math.max(0, Number(margin) || 0);
  const rows = Math.ceil(safeCount / safeColumns);
  return {
    columns: safeColumns,
    rows,
    width: safeMargin * 2 + safeColumns * width * scale + (safeColumns - 1) * safeSpacing,
    height: safeMargin * 2 + rows * height * scale + (rows - 1) * safeSpacing,
  };
}

/** Primary and companion files for a format; the caller decides save order. */
export function exportFileNames(format, base, scale = 1) {
  if (format === 'png') return [`${base}@${scale}x.png`];
  if (format === 'gif') return [`${base}.gif`];
  if (format === 'apng') return [`${base}.apng`];
  if (format === 'sheet') return [`${base}.png`, `${base}.json`];
  return [];
}

/** Returns a user-facing error when trace id cannot be embedded, else null. */
export function exportTraceError({ traceOn, format, backgroundDocument }) {
  if (!traceOn) return null;
  if (format === 'gif') return 'GIF 不支持追踪 ID：请用 PNG、APNG 或精灵表';
  if (backgroundDocument) return '追踪 ID 需要透明背景：请把导出背景改为“透明”';
  return null;
}
