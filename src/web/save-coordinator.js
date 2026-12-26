// Headless save protocol for the web shell.
//
// Owns the ordering and crash/conflict rules that used to be buried in the
// DOM-bound persistence module: one serial write queue, the 300ms/1s autosave
// throttle, the revision guard that keeps a write from clearing edits made
// while it was in flight, the 10s snapshot throttle, and the conflict-copy
// fallback. Storage, serialization, identity and sync/UI effects are injected
// so this module stays dependency-free and testable with fakes.

const IDLE_STATUS = Object.freeze({ status: 'idle', error: null });

export function createSaveCoordinator({
  store,
  clock = () => Date.now(),
  createId,
  serialize,
  activeDoc = () => null,
  schedulePush = () => {},
  rememberProject = () => {},
  onStatusChange = () => {},
  onSaved = () => {},
  onConflictCopy = () => {},
  logError = (error) => console.error(error),
  logSnapshotError = (error) => console.warn('snapshot', error),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  snapshotMinMs = 10000,
  trailingMs = 300,
  minIntervalMs = 1000,
} = {}) {
  let status = { ...IDLE_STATUS };
  let notice = null;
  let queue = Promise.resolve();
  let timer = 0;
  let lastSaveStartedAt = 0;
  let lastSnapshotAt = 0;
  let lastSnapshotProjectId = null;
  let pendingHoldMs = 0;

  function copyStatus() {
    return { status: status.status, error: status.error };
  }

  function transition(next) {
    status = { status: next.status, error: next.error ?? null };
    onStatusChange(copyStatus());
  }

  async function runSave(target, force) {
    // A function resolves when the queued write actually runs, matching the
    // legacy behavior where the active document was read inside the queue.
    const doc = typeof target === 'function' ? target() : target;
    if (!doc) return true;
    // Background saves only write when something changed: a clean document
    // would otherwise rewrite (and version) the record on every tab switch.
    if (!force && !doc.dirty) return true;
    lastSaveStartedAt = clock();
    let bytes;
    let revision;
    let thumbnail = null;
    try {
      // The file must carry the same stable identity the shell syncs under,
      // including for documents opened from pre-v5 records.
      if (!doc.projectId) doc.projectId = createId();
      const prepared = serialize(doc);
      bytes = prepared.bytes;
      // Capture identity before the await: an edit landing during the write
      // must not be reported as saved.
      revision = prepared.revision;
      thumbnail = prepared.thumbnail ?? null;
    } catch (error) {
      transition({ status: 'error', error });
      return false;
    }
    const projectId = doc.projectId;
    const name = doc.name || 'Untitled';
    transition({ status: 'saving', error: null });
    if (pendingHoldMs) {
      const hold = pendingHoldMs;
      pendingHoldMs = 0;
      await sleep(hold);
    }
    try {
      doc.recordUpdatedAt = await store.saveProject(
        projectId,
        name,
        bytes,
        doc.recordUpdatedAt,
        thumbnail
      );
      // Snapshots are best-effort and throttled: the main record is written
      // on every save, so the snapshot only needs to be a coarse fallback.
      const snapshotDue = force
        || lastSnapshotProjectId !== projectId
        || clock() - lastSnapshotAt >= snapshotMinMs;
      if (snapshotDue) {
        try {
          await store.saveSnapshot(projectId, name, bytes);
          lastSnapshotAt = clock();
          lastSnapshotProjectId = projectId;
        } catch (error) {
          logSnapshotError(error);
        }
      }
      doc.savedRevision = revision;
      doc.lastSavedAt = clock();
      if (doc.session.revision() === revision) doc.dirty = false;
      transition({ status: 'saved', error: null });
      notice = null;
      rememberProject(projectId, doc);
      onSaved({ doc, projectId, name, bytes, revision });
      schedulePush({ projectId, name, bytes });
      if (doc.dirty) schedule();
      return true;
    } catch (error) {
      if (!(error && error.conflict)) logError(error);
      if (error && error.conflict) {
        // Another tab owns the record: keep this tab's work as a conflict
        // copy instead of leaving it only in memory.
        try {
          const copyId = createId();
          const copyName = `${name}（冲突副本）`;
          const copyUpdatedAt = await store.saveProject(copyId, copyName, bytes, null, thumbnail);
          doc.projectId = copyId;
          doc.session.set_project_id(copyId);
          doc.name = copyName;
          doc.recordUpdatedAt = copyUpdatedAt;
          doc.savedRevision = revision;
          if (doc.session.revision() === revision) doc.dirty = false;
          doc.lastSavedAt = clock();
          notice = `保存冲突：已另存为「${copyName}」`;
          rememberProject(copyId, doc);
          // Legacy behavior kept by the extraction: the pre-write "saving"
          // status stays while the shell surfaces the conflict notice.
          onConflictCopy({ doc, copyId, copyName, notice, bytes, revision });
          return true;
        } catch (copyError) {
          logError(copyError);
          error.message = `${error.message}；另存副本失败：${copyError.message || copyError}`;
        }
      }
      transition({ status: 'error', error });
      return false;
    }
  }

  /** Queue one save; resolves true when it persisted (or there was nothing to do). */
  function save(doc, { force = false } = {}) {
    const run = queue.then(() => runSave(doc, force), () => runSave(doc, force));
    queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  /** Wait for every queued save (used before deleting a record). */
  function flush() {
    return queue;
  }

  function schedule() {
    if (timer) return;
    const sinceLast = clock() - lastSaveStartedAt;
    // Never fire at 0ms: an explicit Save click should win the race and cancel
    // this timer, and the trailing floor keeps writes to roughly one per second.
    const delay = Math.max(trailingMs, minIntervalMs - sinceLast);
    timer = setTimer(() => {
      timer = 0;
      save(activeDoc, { force: false });
    }, delay);
  }

  function cancelScheduled() {
    if (!timer) return;
    clearTimer(timer);
    timer = 0;
  }

  return {
    save,
    flush,
    schedule,
    cancelScheduled,
    status: copyStatus,
    notice: () => notice,
    setStatus(next = IDLE_STATUS) {
      transition(next);
    },
    resetSnapshotThrottle() {
      lastSnapshotAt = 0;
    },
    /** e2e guard: hold the next write between byte capture and IndexedDB. */
    holdNextForTest(ms) {
      const value = Number(ms);
      pendingHoldMs = Number.isFinite(value)
        ? Math.min(5000, Math.max(0, value))
        : 0;
    },
  };
}
