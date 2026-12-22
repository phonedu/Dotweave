// Pure `.aseprite` persistence flow. UI wiring stays in persistence.js so this
// module can be exercised without a DOM, IndexedDB, or a WASM build.

const MAX_PROJECT_NAME_CHARS = 60;

function limitProjectName(value, maxChars = MAX_PROJECT_NAME_CHARS, maxBytes = 200) {
  const encoder = new TextEncoder();
  const output = [];
  for (const char of String(value)) {
    if (output.length >= maxChars) break;
    const candidate = `${output.join('')}${char}`;
    if (encoder.encode(candidate).length > maxBytes) break;
    output.push(char);
  }
  return output.join('');
}

export function sanitizeAsepriteProjectName(fileName) {
  const withoutExtension = String(fileName || '')
    .trim()
    .replace(/\.aseprite$/i, '');
  const cleaned = withoutExtension
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/g, '')
    .trim();
  return limitProjectName(cleaned || 'import');
}

export function uniqueProjectName(name, existingNames) {
  const used = new Set((existingNames || []).map((value) => String(value)));
  const base = limitProjectName(String(name || '').trim() || 'import');
  if (!used.has(base)) return base;
  for (let index = 2; index < Number.MAX_SAFE_INTEGER; index += 1) {
    const suffix = ` ${index}`;
    const candidate = `${limitProjectName(base, MAX_PROJECT_NAME_CHARS - [...suffix].length, 200 - new TextEncoder().encode(suffix).length).trimEnd()}${suffix}`;
    if (!used.has(candidate)) return candidate;
  }
  throw new Error('无法生成唯一工程名');
}

// UI copy for the stable loss-report codes from ADR-068. Unknown codes fall
// back to the report's own message so newer core versions still display.
const ASEPRITE_LOSS_COPY = {
  'indexed-to-rgba': '索引色像素已按文件调色板转换为 RGBA8。',
  'grayscale-to-rgba': '灰度像素已转换为 RGBA8。',
  'palette-truncated': '调色板已截断为前 32 色。',
  'palette-entry-name-dropped': '不支持调色板色块名称，已丢弃。',
  'layer-background-flag-ignored': '图层的背景标记未保留，已作为普通图层导入。',
  'blend-mode-mapped': '不支持的图层混合模式已映射为 Normal。',
  'cel-opacity-baked': 'Cel 不透明度已烘焙进像素 alpha。',
  'cel-z-index-ignored': '不支持 Cel 的 z-index，已忽略。',
  'cel-extra-ignored': '已忽略 Cel Extra 数据块。',
  'linked-cel-unresolved': '无法解析的链接 Cel 已丢弃。',
  'tilemap-layer-dropped': 'tilemap 图层（及其 Cel）已丢弃。',
  'reference-layer-dropped': '参考图层已丢弃。',
  'slice-ignored': '已忽略切片（Slice）数据。',
  'user-data-ignored': '已忽略 User Data 数据块。',
  'external-files-ignored': '已忽略外部文件数据块。',
  'mask-ignored': '已忽略蒙版数据块。',
  'tag-repeat-ignored': '不支持标签重复次数，已忽略。',
  'tag-range-clamped': '标签帧范围已裁剪到现有帧范围。',
  'frame-duration-clamped': '帧时长已限制到 60000 ms 上限。',
  'frame-duration-defaulted': '未提供帧时长，已使用默认 100 ms。',
  'color-profile-ignored': '已忽略色彩配置，像素值保持原样。',
  'unknown-chunk-ignored': '已忽略未知数据块。',
  'tileset-ignored': '已忽略 Tileset 数据块。',
  'cel-opacity-ignored': '链接 Cel 的不透明度无法烘焙，已忽略。',
  'layer-opacity-ignored': '图层的不透明度字段无效，已忽略。',
};

export function formatAsepriteLossItem(item) {
  const code = typeof item?.code === 'string' ? item.code : '';
  const severity = item?.severity === 'info' ? '提示' : '警告';
  const message = ASEPRITE_LOSS_COPY[code] || String(item?.message || code || '未知变化');
  const count = Number(item?.count);
  const base = message.replace(/。$/, '');
  const suffix = Number.isFinite(count) && count > 1 ? `（${count} 处）` : '';
  const tail = /[.!?]$/.test(base) ? '' : '。';
  return `${severity}：${base}${suffix}${tail}`;
}

const ASEPRITE_ERROR_COPY = {
  'truncated-header': '文件头不完整',
  'invalid-magic': '不是有效的 .aseprite 文件',
  'invalid-canvas': '画布尺寸无效',
  'canvas-too-large': '画布超过 1024×1024 上限',
  'unsupported-depth': '不支持的色深（仅支持 RGBA、灰度与索引色）',
  'no-frames': '文件不包含任何帧',
  'too-many-frames': '帧数超过上限（64 帧）',
  'invalid-frame-magic': '帧标识无效',
  'invalid-frame-size': '帧大小无效',
  'truncated-frame': '文件被截断（帧数据不完整）',
  'chunk-out-of-bounds': '数据块越界',
  'truncated-chunk': '文件被截断（数据块不完整）',
  'too-many-chunks': '数据块数量超过上限',
  'too-many-layers': '图层数超过上限（64 层）',
  'too-many-cels': 'Cel 数量超过上限',
  'invalid-string': '字符串数据无效',
  'invalid-cel': 'Cel 数据无效',
  'invalid-zlib': '压缩 Cel 数据损坏',
  'decoded-pixels-too-large': '解码后的像素总量超过上限',
  'cel-too-large': 'Cel 尺寸或像素数超过上限（1024×1024）',
  'invalid-palette': '调色板数据无效',
  'palette-too-large': '调色板条目数超过上限',
  'invalid-tags': '标签数据无效',
  'invalid-layer-hierarchy': '图层组层级无效或超过 8 层',
  'unsupported-layer-type': '图层类型不受支持',
  'missing-palette-entry': '索引色引用了缺失的调色板条目',
  'no-usable-layers': '没有可导入的图层（tilemap 与参考图层不会导入）',
  'invalid-document': '无法生成工程文档',
  'group-depth-exceeded': '图层组嵌套超过 8 层',
  'duplicate-cel': '存在重复的 Cel',
  'frame-size-mismatch': '帧大小与实际数据不一致',
  'trailing-bytes': '文件末尾存在多余数据',
  'decompressed-size-mismatch': '解压后的 Cel 大小与声明不一致',
  'input-too-large': '文件超过读取上限',
};

export function formatAsepriteError(error) {
  const raw = String(typeof error === 'string' ? error : error?.message || error || '').trim();
  const match = /aseprite error \(([a-z0-9-]+)\):\s*(.*)/i.exec(raw);
  if (!match) return raw || '未知错误';
  const [, code, detail] = match;
  const label = ASEPRITE_ERROR_COPY[code];
  if (label) return `${label}（${code}）`;
  if (detail) return `${detail}（${code}）`;
  return code;
}

export function createProjectUuid(cryptoImpl = globalThis.crypto) {
  if (cryptoImpl?.randomUUID) return cryptoImpl.randomUUID();
  if (!cryptoImpl?.getRandomValues) throw new Error('当前环境无法生成安全的工程 UUID');
  const bytes = new Uint8Array(16);
  cryptoImpl.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0'));
  return `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex.slice(6, 8).join('')}-${hex.slice(8, 10).join('')}-${hex.slice(10).join('')}`;
}

function dispose(session) {
  try { session?.free?.(); } catch { /* best effort for rejected imports */ }
}

export async function importAsepriteProject(bytes, fileName, deps) {
  const records = await deps.listProjects();
  const openDocuments = deps.openDocuments();
  const name = uniqueProjectName(
    sanitizeAsepriteProjectName(fileName),
    [
      ...records.map((record) => record.name),
      ...openDocuments.map((document) => document.name),
    ],
  );

  let session;
  try {
    session = deps.createSession(bytes, name);
    const lossReport = JSON.parse(session.import_loss_report_json());
    if (!lossReport || lossReport.sourceFormat !== 'aseprite' || !Array.isArray(lossReport.items)) {
      throw new Error('Aseprite 导入未返回有效的 loss report');
    }

    const occupied = new Set([
      ...records.map((record) => record.id),
      ...openDocuments.map((document) => document.projectId),
    ].filter(Boolean));
    let projectId = null;
    let updatedAt = null;
    let lastConflict = null;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      let candidate = null;
      for (let idAttempt = 0; idAttempt < 8 && !candidate; idAttempt += 1) {
        const next = deps.createProjectId();
        if (next && !occupied.has(next)) candidate = next;
      }
      if (!candidate) throw new Error('无法生成新的工程 UUID');
      session.set_document_name(name);
      session.set_project_id(candidate);
      try {
        updatedAt = await deps.createProject(candidate, name, session.to_bytes());
        projectId = candidate;
        break;
      } catch (error) {
        if (error && error.conflict) {
          occupied.add(candidate);
          lastConflict = error;
          continue;
        }
        throw error;
      }
    }
    if (!projectId) throw lastConflict || new Error('无法创建新的工程记录');
    let document;
    try {
      document = deps.openSession(session, {
        name,
        projectId,
        updatedAt,
        savedRevision: session.revision?.() ?? null,
      });
      if (!document) throw new Error('无法在新标签中打开导入工程');
    } catch (error) {
      try {
        await deps.removeProject?.(projectId);
      } catch (cleanupError) {
        if (error && typeof error === 'object') error.cleanupError = cleanupError;
      }
      throw error;
    }
    return { document, projectId, name, lossReport };
  } catch (error) {
    dispose(session);
    throw error;
  }
}
