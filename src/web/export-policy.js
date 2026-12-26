// Headless export policy: file naming, frame ranges, sprite-sheet geometry and
// trace preconditions. Pure functions so the dialog and tests share one rule.

export const EXPORT_FORMATS = ['png', 'gif', 'apng', 'sheet'];
export const EXPORT_RANGES = ['current', 'all', 'tag'];
export const EXPORT_PRESETS = {
  publish: { watermark: true, metadata: true, trace: false, package: false },
  deliver: { watermark: false, metadata: true, trace: false, package: false },
  trace: { watermark: false, metadata: true, trace: true, package: false },
  archive: { watermark: false, metadata: true, trace: false, package: true },
};
export const SHEET_PRESETS = {
  generic: {
    label: '通用（Pixweft）',
    padding: 0,
    extrude: 0,
    template: '{name}_{index}',
    hint: '通用 JSON 保留 Pixweft 原字段，并附带帧名模板。',
  },
  'aseprite-hash': {
    label: 'Godot（Aseprite JSON Hash）',
    padding: 2,
    extrude: 1,
    template: '{name}_{index}',
    hint: 'Godot 请把纹理过滤设为 Nearest、关闭 Mipmap；外扩 1px 防相邻帧渗色。',
  },
  'aseprite-array': {
    label: 'Unity（Aseprite JSON Array）',
    padding: 2,
    extrude: 1,
    template: '{name}_{index}',
    hint: 'Unity Sprite 导入请用 Filter Mode = Point、Compression = None，不预乘 alpha；不写 .meta。',
  },
};

export function sheetPresetDefaults(preset) {
  return SHEET_PRESETS[preset] || SHEET_PRESETS.generic;
}

/** User-facing validation for sprite-sheet layout/template inputs. */
export function spriteSheetError({ count = 1, padding = 0, extrude = 0, template = '' } = {}) {
  const safePadding = Math.max(0, Number(padding) || 0);
  const safeExtrude = Math.max(0, Number(extrude) || 0);
  if (safeExtrude > safePadding) return '外扩不能大于内边距';
  const safeTemplate = String(template || '').trim() || SHEET_PRESETS.generic.template;
  if (safeTemplate.length > 120) return '帧命名模板不能超过 120 个字符';
  if (Number(count) > 1
    && !safeTemplate.includes('{index}')
    && !safeTemplate.includes('{index1}')) {
    return '多帧导出时帧名模板需包含 {index} 或 {index1}';
  }
  return null;
}

export function safeBaseName(value, fallback = 'pixweft') {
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
  padding = 0,
}) {
  const safeCount = Math.max(1, count);
  const safeColumns = Math.max(1, Math.min(safeCount, Number(columns) || 1));
  const safeSpacing = Math.max(0, Number(spacing) || 0);
  const safeMargin = Math.max(0, Number(margin) || 0);
  const safePadding = Math.max(0, Number(padding) || 0);
  const cellWidth = width * scale + safePadding * 2;
  const cellHeight = height * scale + safePadding * 2;
  const rows = Math.ceil(safeCount / safeColumns);
  return {
    columns: safeColumns,
    rows,
    width: safeMargin * 2 + safeColumns * cellWidth + (safeColumns - 1) * safeSpacing,
    height: safeMargin * 2 + rows * cellHeight + (rows - 1) * safeSpacing,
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
