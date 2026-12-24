// Pure multi-project copy import flow for backup ZIP and folder imports.
// Each item is decoded, assigned a fresh project id and copied into the local
// library as an independent record; one bad item never clears or overwrites
// existing records. UI wiring stays in persistence.js so this module can be
// exercised without a DOM, IndexedDB or a WASM build.

function dispose(session) {
  try { session?.free?.(); } catch { /* best effort for rejected imports */ }
}

function labelOf(item) {
  return item?.label || item?.path || item?.name || '未命名';
}

export function buildImportCopiesReport(imported, failed, {
  sourceLabel,
  sourceKind,
  opened = null,
  total = imported.length + failed.length,
}) {
  const lines = [];
  for (const item of imported) lines.push(`已导入：${item.label}`);
  for (const item of failed) lines.push(`失败：${item.label}（${item.error}）`);
  const hint = imported.length
    ? `已从${sourceLabel}导入 ${imported.length} 个工程${failed.length ? `，${failed.length} 个失败` : ''}${opened ? `；已打开「${opened}」` : ''}。工程已复制到本机工程库，删除来源${sourceKind}不影响。`
    : `没有工程导入成功（${failed.length} 个失败）。`;
  const toastText = failed.length
    ? `已导入 ${imported.length}/${total} 个工程`
    : `已导入 ${imported.length} 个工程`;
  return { hint, lines, toastText };
}

export async function importProjectCopies(items, meta, deps) {
  const list = Array.isArray(items) ? items : [];
  const imported = [];
  const failed = [];
  for (const item of list) {
    let session = null;
    const label = labelOf(item);
    try {
      session = deps.createSession(item.bytes);
      const projectId = deps.createProjectId();
      session.set_project_id(projectId);
      const name = item.name || 'Untitled';
      session.set_document_name(name);
      const bytes = session.to_bytes();
      await deps.createProject(projectId, name, bytes);
      imported.push({ id: projectId, name, label });
      deps.markRecentProject(projectId);
    } catch (e) {
      failed.push({ label, error: e?.message || String(e) });
      deps.warn?.(label, e);
    } finally {
      dispose(session);
    }
  }
  let opened = null;
  if (imported.length && deps.openDocuments().length < deps.maxDocs) {
    await deps.openStoredProject(imported[0].id);
    const doc = deps.activeDocument();
    if (doc && doc.projectId === imported[0].id) opened = imported[0].name;
  }
  const report = buildImportCopiesReport(imported, failed, {
    ...meta,
    opened,
    total: list.length,
  });
  await deps.showReport(meta.title, report.hint, report.lines);
  deps.toast(report.toastText);
  return { imported, failed, opened, ...report };
}
