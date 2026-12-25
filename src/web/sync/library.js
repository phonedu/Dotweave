// Whole-library sync helpers.
//
// Pure planning on top of core.js: the controller owns the network and the
// storage, this module only turns a plan into counts the UI can show and
// into the first-sync preview the user must confirm before anything is
// written to the remote. No fetch, DOM or storage access here.

export const LIBRARY_ACTION = Object.freeze({
  UPLOAD: 'upload',
  IMPORT: 'import',
  DOWNLOAD: 'download',
  CONFLICT: 'conflict',
  EQUAL: 'equal',
  SKIP: 'skip',
});

// Why a project was left alone. Deletions never travel to the other side:
// the local copy is kept and the remote file is reported instead.
export const SKIP_REASON = Object.freeze({
  'local-deleted': '本地已删除，未传播到云端',
  'remote-missing': '云端缺失，未自动重建',
  deferred: '有未保存改动，本次跳过',
});

/** Map one core plan onto the library-level action the UI reports. */
export function classifyPlan(plan) {
  if (!plan || typeof plan !== 'object') {
    return { kind: LIBRARY_ACTION.SKIP, reason: 'unknown' };
  }
  switch (plan.action) {
    case 'create':
    case 'upload':
      return { kind: LIBRARY_ACTION.UPLOAD, reason: plan.reason || plan.action };
    case 'download':
      // A remote-only project is imported as a new local record; a project
      // that already exists locally is updated in place.
      return {
        kind: plan.firstSync ? LIBRARY_ACTION.IMPORT : LIBRARY_ACTION.DOWNLOAD,
        reason: plan.reason || plan.action,
      };
    case 'conflict':
      return { kind: LIBRARY_ACTION.CONFLICT, reason: plan.reason || plan.action };
    case 'equal':
      return { kind: LIBRARY_ACTION.EQUAL, reason: plan.reason || plan.action };
    case 'deferred':
      return { kind: LIBRARY_ACTION.SKIP, reason: 'deferred' };
    default:
      return { kind: LIBRARY_ACTION.SKIP, reason: plan.action || 'unknown' };
  }
}

/** Counts per action; the settings page and the home badge show these. */
export function summarizePlans(plans = []) {
  const summary = {
    total: plans.length,
    upload: 0,
    import: 0,
    download: 0,
    conflict: 0,
    equal: 0,
    skip: 0,
  };
  for (const plan of plans) {
    const { kind } = classifyPlan(plan);
    if (kind in summary) summary[kind] += 1;
  }
  return summary;
}

/** Human-readable reason for a project that was not synced. */
export function skipReason(plan) {
  const { reason } = classifyPlan(plan);
  return SKIP_REASON[reason] || SKIP_REASON[plan?.action] || '本次跳过';
}

function previewText(kind, plan) {
  switch (kind) {
    case LIBRARY_ACTION.UPLOAD:
      return plan.action === 'create' ? '上传到云端' : '上传本地改动';
    case LIBRARY_ACTION.IMPORT:
      return '从云端导入为新工程';
    case LIBRARY_ACTION.DOWNLOAD:
      return '用云端版本更新本机';
    case LIBRARY_ACTION.CONFLICT:
      return '双方都改过：保留冲突副本';
    case LIBRARY_ACTION.SKIP:
      return skipReason(plan);
    default:
      return '无需处理';
  }
}

/**
 * Mark the projects that still carry unsaved changes.
 *
 * Every open tab owns its own dirty flag, so a background tab with pending
 * edits has to be skipped by the library sync just like the active one:
 * its stored bytes are one revision behind the canvas, so uploading them
 * would publish stale work and downloading would overwrite the tab.
 *
 * A write that has not landed yet keeps its tab dirty, so the project
 * stays skipped for the whole write. A project that is open in several tabs
 * counts as dirty when any of them is.
 */
export function markDirtyProjects(projects = [], docs = []) {
  const byId = new Map();
  for (const project of projects) {
    if (project && project.projectId) byId.set(project.projectId, project);
  }
  for (const doc of docs) {
    if (!doc || !doc.projectId) continue;
    const target = byId.get(doc.projectId);
    if (!target) continue;
    // Never clear a dirty mark: one project can be open in several tabs.
    target.dirty = Boolean(target.dirty) || Boolean(doc.dirty);
  }
  return projects;
}

/**
 * Rows the user has to look at before the first sync writes anything.
 * Unchanged projects are left out: they would bury the actual decision.
 */
export function previewItems(plans = [], names = {}) {
  return plans
    .map((plan) => ({ plan, kind: classifyPlan(plan).kind }))
    .filter(({ kind }) => kind !== LIBRARY_ACTION.EQUAL)
    .map(({ plan, kind }) => ({
      projectId: plan.projectId,
      name: names[plan.projectId] || plan.projectId,
      kind,
      text: previewText(kind, plan),
    }));
}
