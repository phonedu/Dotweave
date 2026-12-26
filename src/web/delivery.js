// Delivery archive helpers (headless). A delivery archive is a stored ZIP with
// the editable `.pxproj`, the exported files, a generated README/LICENSE and a
// machine-readable `manifest.json` (hashes cover every entry except itself).

import { safeBaseName } from './export-policy.js';

export const DELIVERY_FORMAT = 'pixweft-delivery';
export const DELIVERY_KIND = 'project';
export const DELIVERY_VERSION = 1;

export const DELIVERY_PRESET_LABELS = {
  publish: '发布',
  deliver: '交付',
  trace: '追踪',
  archive: '归档',
};

const AUTHOR_FIELDS = ['name', 'handle', 'homepage', 'license', 'copyright'];

function text(value, max = 200) {
  return String(value ?? '').trim().slice(0, max);
}

/** Only the public attribution fields go into a delivery package. */
export function deliveryAuthor(author = {}) {
  const source = author && typeof author === 'object' ? author : {};
  const result = {};
  for (const field of AUTHOR_FIELDS) {
    const max = field === 'homepage' ? 300 : 160;
    result[field] = text(source[field], max);
  }
  return result;
}

export function deliveryPackageName(base, fallback = 'pixweft') {
  return `${safeBaseName(String(base ?? '').trim(), fallback)}-delivery.zip`;
}

export function deliveryFileList(fileNames = []) {
  const seen = new Set();
  const names = [];
  for (const value of fileNames) {
    const name = text(value, 255);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names;
}

/**
 * Human-readable attribution/license statement. Without a declared license the
 * package states all rights reserved rather than inventing terms.
 */
export function buildDeliveryLicense({ projectName = '', author = {}, exportedAt = Date.now() } = {}) {
  const safeAuthor = deliveryAuthor(author);
  const name = text(projectName, 120) || '未命名工程';
  const year = Number.isFinite(new Date(exportedAt).getTime())
    ? new Date(exportedAt).getUTCFullYear()
    : new Date().getUTCFullYear();
  const lines = [`${name} — 素材许可与版权声明`, ''];
  lines.push(`作者：${safeAuthor.name || '未署名'}`);
  if (safeAuthor.handle) lines.push(`账号/标识：${safeAuthor.handle}`);
  if (safeAuthor.homepage) lines.push(`主页：${safeAuthor.homepage}`);
  lines.push(`版权：${safeAuthor.copyright || `© ${year} ${safeAuthor.name || name}`}`);
  lines.push('');
  if (safeAuthor.license) {
    lines.push(`素材许可：${safeAuthor.license}`);
  } else {
    lines.push('素材许可：未声明。在作者或版权方另行书面授权前，默认保留所有权利（All rights reserved）。');
  }
  lines.push('');
  lines.push('本声明由 Pixweft 交付档案按作者档案自动生成；它不改变工程内已写入的作者元数据，也不替代双方另行签署的授权协议。');
  lines.push('');
  return lines.join('\n');
}

/**
 * README for the package. `files` items carry `{ name, kind }`; `manifest.json`
 * is appended for the reader because it is generated after this document.
 */
export function buildDeliveryReadme({
  projectName = '',
  exportedAt = Date.now(),
  preset = 'deliver',
  author = {},
  files = [],
  traceOn = false,
  traceId = '',
} = {}) {
  const safeAuthor = deliveryAuthor(author);
  const name = text(projectName, 120) || '未命名工程';
  const presetKey = Object.hasOwn(DELIVERY_PRESET_LABELS, preset) ? preset : 'deliver';
  const date = Number.isFinite(new Date(exportedAt).getTime())
    ? new Date(exportedAt).toISOString()
    : new Date().toISOString();
  const kindLabels = {
    project: '可编辑工程源文件（Pixweft .pxproj）',
    image: '导出图像',
    sheet: '精灵表 PNG',
    'sheet-metadata': '精灵表 JSON（与同名 PNG 配套）',
    license: '素材许可与版权声明',
    readme: '本说明',
  };
  const lines = [
    `# ${name} 交付档案`,
    '',
    `由 Pixweft 导出 · ${date} · 预设：${DELIVERY_PRESET_LABELS[presetKey]}（${presetKey}）`,
    '',
    '## 文件清单',
    '',
  ];
  for (const file of deliveryFileList(files.map((item) => item?.name || ''))) {
    const item = files.find((entry) => entry?.name === file);
    const label = kindLabels[item?.kind] || '交付文件';
    lines.push(`- \`${file}\` — ${label}`);
  }
  lines.push('- `manifest.json` — 机器可读交付清单（记录文件名、字节数与 SHA-256；清单自身不列入哈希）');
  lines.push('');
  lines.push('## 使用说明');
  lines.push('');
  lines.push('- 用 Pixweft 导入工程文件（.pxproj）可继续编辑图层、帧与标签；它是唯一能还原工程的源文件。');
  lines.push('- 导出物（PNG/GIF/APNG/精灵表）是本次交付的成品，修改导出物不会自动反写工程。');
  lines.push('- 精灵表 PNG 与同名 JSON 需保持在同一目录；请按工程或交付协议配置采样过滤与缩放。');
  lines.push('- 校验文件完整性时，可按 manifest.json 中记录的大小与 SHA-256 逐项核对。');
  lines.push('');
  lines.push('## 作者与署名');
  lines.push('');
  if (safeAuthor.name || safeAuthor.handle || safeAuthor.homepage) {
    lines.push(`- 作者：${safeAuthor.name || '未署名'}`);
    if (safeAuthor.handle) lines.push(`- 账号/标识：${safeAuthor.handle}`);
    if (safeAuthor.homepage) lines.push(`- 主页：${safeAuthor.homepage}`);
  } else {
    lines.push('- 作者：未填写作者档案（仅元数据中不写入作者信息）。');
  }
  lines.push(`- 版权：${safeAuthor.copyright || '未单独声明'}`);
  lines.push(`- 素材许可：${safeAuthor.license || '未声明（默认保留所有权利，详见 LICENSE.txt）'}`);
  lines.push('');
  lines.push('## 追踪');
  lines.push('');
  if (traceOn && traceId) {
    lines.push(`- 本次导出嵌入了追踪 ID：\`${text(traceId, 80)}\`（写入支持透明背景的 PNG/APNG/精灵表与导出元数据；缩放或重编码后可能失效）。`);
    lines.push('- 接收方备注只保存在导出者本机台账，不随交付档案附带。');
  } else {
    lines.push('- 本次导出未嵌入追踪 ID。');
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * Machine-readable manifest. `files` must already carry `{ name, kind, bytes,
 * sha256 }` for every package entry except `manifest.json`.
 */
export function buildDeliveryManifest({
  exportedAt = Date.now(),
  project = {},
  author = {},
  exportInfo = {},
  files = [],
} = {}) {
  const projectName = text(project.name, 120) || '未命名工程';
  const safeExport = {
    format: text(exportInfo.format, 20),
    preset: text(exportInfo.preset, 20) || 'deliver',
    scale: Math.max(1, Number(exportInfo.scale) || 1),
    background: exportInfo.background === 'document' ? 'document' : 'transparent',
    frameCount: Math.max(1, Number(exportInfo.frameCount) || 1),
    metadata: Boolean(exportInfo.metadata),
    watermark: Boolean(exportInfo.watermark),
    trace: Boolean(exportInfo.trace),
  };
  if (safeExport.trace && exportInfo.traceId) safeExport.traceId = text(exportInfo.traceId, 80);
  if (exportInfo.range) safeExport.range = text(exportInfo.range, 20);
  if (Array.isArray(exportInfo.frames)) safeExport.frames = exportInfo.frames.map((n) => Number(n) || 0);
  if (exportInfo.loop !== undefined) safeExport.loop = Boolean(exportInfo.loop);
  if (exportInfo.sheet && typeof exportInfo.sheet === 'object') {
    const sheet = exportInfo.sheet;
    safeExport.sheet = {
      preset: text(sheet.preset, 40) || 'generic',
      columns: Number(sheet.columns) || 1,
      spacing: Number(sheet.spacing) || 0,
      margin: Number(sheet.margin) || 0,
      padding: Number(sheet.padding) || 0,
      extrude: Number(sheet.extrude) || 0,
      template: text(sheet.template, 120),
    };
  }
  const safeFiles = deliveryFileList(files.map((item) => item?.name || '')).map((name) => {
    const item = files.find((entry) => entry?.name === name);
    return {
      name,
      kind: text(item.kind, 40) || 'file',
      bytes: Math.max(0, Number(item.bytes) || 0),
      sha256: text(item.sha256, 64).toLowerCase(),
    };
  });
  const manifest = {
    format: DELIVERY_FORMAT,
    version: DELIVERY_VERSION,
    kind: DELIVERY_KIND,
    exportedAt: Number.isFinite(Number(exportedAt)) ? Number(exportedAt) : Date.now(),
    project: {
      id: text(project.id, 120),
      name: projectName,
      width: Math.max(1, Number(project.width) || 1),
      height: Math.max(1, Number(project.height) || 1),
      frameCount: Math.max(1, Number(project.frameCount) || 1),
      file: text(project.file, 255),
    },
    author: deliveryAuthor(author),
    export: safeExport,
    files: safeFiles,
  };
  return manifest;
}