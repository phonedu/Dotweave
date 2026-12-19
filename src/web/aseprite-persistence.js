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
