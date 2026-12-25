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
