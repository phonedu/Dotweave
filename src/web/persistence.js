// Persistence and file flows: autosave, open/import, export, snapshots,
// recovery and the loss-report dialogs.

import {
  state,
  ui,
  LAST_PROJECT_KEY,
  SAVE_TRAILING_MS,
  SAVE_MIN_INTERVAL_MS,
  SNAPSHOT_MIN_MS,
  DRAFT_MAX_BYTES,
  DRAFT_KEY,
  MAX_DOCS,
  layerIndex,
} from './state.js';
import { $, playPageEnter } from './dom.js';
import * as store from './storage.js';
import { createSaveCoordinator } from './save-coordinator.js';
import { storeZip } from './zip.js';
import { normalizeFolderItems } from './folder-import.js';
import { importProjectCopies } from './project-copies.js';
import {
  BACKUP_FORMAT,
  BACKUP_KIND,
  BACKUP_VERSION,
  isBackupArchive,
  isZipBytes,
  parseBackupArchive,
} from './backup.js';
import { saveBytes } from './desktop.js';
import {
  activeDoc,
  activateDoc,
  captureView,
  createDoc,
  mirrorDoc,
  removeDoc,
  storeActiveView,
} from './docs.js';
import {
  toast,
  currentName,
  refreshLayers,
  refreshActiveThumbnail,
  refreshActiveFrameThumbnail,
  refreshPalette,
  refreshTabs,
  refreshTimeline,
  syncTabState,
  updateDirty,
  updateSaveStatus,
  updateStatus,
  updateTitle,
  updateUndoButtons,
  setEditHandler,
  showSaveNotice,
  stopPlayback,
  syncOnion,
  pushSymmetry,
} from './chrome.js';
import { fitView, refreshCanvas } from './render.js';
import { schedulePush, markRemoteAdopted, hashBytes, pushNotice } from './sync/index.js';
import init, { Session } from './pkg/pixel_wasm.js';
import {
  createProjectUuid,
  formatAsepriteError,
  formatAsepriteLossItem,
  importAsepriteProject,
} from './aseprite-persistence.js';
import { PREF_KEYS, getJSON, getString, setJSON, setString } from './prefs.js';
import {
  EXPORT_FORMATS,
  EXPORT_PRESETS,
  EXPORT_RANGES,
  SHEET_PRESETS,
  exportFileNames,
  exportFrameIndices,
  exportTraceError,
  safeBaseName,
  sheetPresetDefaults,
  spriteSheetError,
  spriteSheetSize,
} from './export-policy.js';
import {
  buildDeliveryLicense,
  buildDeliveryManifest,
  buildDeliveryReadme,
  deliveryPackageName,
} from './delivery.js';
import {
  appendTraceEntry,
  authorMetadata,
  buildWatermarkOverlay,
  loadAuthor,
  newTraceId,
} from './author.js';

function newProjectId() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  return `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Small PNG for the project gallery; stored only in IndexedDB. */
function captureSessionThumbnail(session) {
  try {
    const size = 96;
    const rgba = session.frame_thumbnail(0, size);
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    const image = ctx.createImageData(size, size);
    image.data.set(rgba);
    ctx.putImageData(image, 0, 0);
    return canvas.toDataURL('image/png');
  } catch {
    return null;
  }
}

/** Cheap save-time thumbnail from the already-rendered current frame. */
function captureDisplayThumbnail() {
  try {
    if (!state.imageData || !state.cw || !state.ch) return null;
    const size = 96;
    const source = document.createElement('canvas');
    source.width = state.cw;
    source.height = state.ch;
    source.getContext('2d').putImageData(state.imageData, 0, 0);
    const out = document.createElement('canvas');
    out.width = size;
    out.height = size;
    const ctx = out.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    const scale = Math.min(size / state.cw, size / state.ch);
    const width = Math.max(1, Math.round(state.cw * scale));
    const height = Math.max(1, Math.round(state.ch * scale));
    ctx.drawImage(source, 0, 0, state.cw, state.ch,
      Math.round((size - width) / 2), Math.round((size - height) / 2), width, height);
    return out.toDataURL('image/png');
  } catch {
    return null;
  }
}

function renderProjectThumb(el, data) {
  if (!el || !data) return;
  el.textContent = '';
  const img = document.createElement('img');
  img.alt = '';
  img.src = data;
  el.appendChild(img);
}

async function ensureProjectThumbnail(rec, el) {
  if (!rec || !el || rec.thumbnail) return;
  try {
    await init();
    const openDoc = state.docs.find((doc) => doc.projectId === rec.id);
    let data = null;
    if (openDoc?.session) {
      data = captureDisplayThumbnail() || captureSessionThumbnail(openDoc.session);
    } else {
      const full = await store.loadProject(rec.id);
      if (!full) return;
      const session = Session.from_bytes(full.bytes);
      try {
        data = captureSessionThumbnail(session);
      } finally {
        session.free();
      }
    }
    if (!data) return;
    await store.saveThumbnail(rec.id, data);
    rec.thumbnail = data;
    renderProjectThumb(el, data);
  } catch {
    // A missing/old record keeps the checker placeholder.
  }
}

const RECENT_PROJECTS_KEY = PREF_KEYS.recentProjects;

function recentProjectIds() {
  try {
    const saved = getJSON(RECENT_PROJECTS_KEY, []);
    return Array.isArray(saved) ? saved.filter((id) => typeof id === 'string').slice(0, 10) : [];
  } catch {
    return [];
  }
}

function markRecentProject(id) {
  if (!id) return;
  try {
    const next = [id, ...recentProjectIds().filter((item) => item !== id)].slice(0, 10);
    setJSON(RECENT_PROJECTS_KEY, next);
  } catch {
    // Recent history is a convenience, not project data.
  }
}

function forgetRecentProject(id) {
  try {
    setJSON(RECENT_PROJECTS_KEY, recentProjectIds().filter((item) => item !== id));
  } catch {
    // ignore
  }
}

function formatBytes(bytes) {
  if (!bytes) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function draftFits(size) {
  return size <= DRAFT_MAX_BYTES;
}

function encodeBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function decodeBase64(text) {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

// Written synchronously on pagehide/visibilitychange, where an async IndexedDB
// write may not get a chance to finish. Small docs only; localStorage is sync.
export function saveDraft() {
  if (!state.session || !ui.dirty) return false;
  try {
    const bytes = state.session.to_bytes();
    if (!draftFits(bytes.length)) return false;
    localStorage.setItem(DRAFT_KEY, JSON.stringify({
      projectId: ui.projectId,
      name: currentName(),
      bytes: encodeBase64(bytes),
      savedAt: Date.now(),
    }));
    return true;
  } catch {
    return false;
  }
}

export function loadDraft() {
  try {
    const raw = localStorage.getItem(DRAFT_KEY);
    if (!raw) return null;
    const draft = JSON.parse(raw);
    if (!draft || !draft.bytes) return null;
    return { ...draft, bytes: decodeBase64(draft.bytes) };
  } catch {
    clearDraft();
    return null;
  }
}

export function clearDraft() {
  try {
    localStorage.removeItem(DRAFT_KEY);
  } catch {
    /* private mode */
  }
}

/** Clear the exit draft only when it belongs to `projectId`. Deleting an
 *  inactive library row must not wipe another document's unsaved draft. */
function clearDraftForProject(projectId) {
  try {
    const draft = JSON.parse(localStorage.getItem(DRAFT_KEY) || 'null');
    if (draft && draft.projectId === projectId) clearDraft();
  } catch {
    /* corrupt draft: leave it for the recovery path */
  }
}

function serializeDocForSave(doc) {
  // The coordinator has already ensured doc.projectId exists. Mirror it into
  // the file so the bytes carry the same stable identity the shell syncs under,
  // including for documents opened from pre-v5 records.
  if (doc.session.project_id() !== doc.projectId) {
    doc.session.set_project_id(doc.projectId);
  }
  const author = loadAuthor();
  try {
    // Always mirror the current local profile (empty clears the manifest
    // fields) so an emptied profile cannot leave a stale attribution behind.
    doc.session.set_project_author(JSON.stringify({
      name: author.name,
      handle: author.handle,
      homepage: author.homepage,
      license: author.license,
      copyright: author.copyright,
    }));
  } catch { /* metadata must not block saving pixels */ }
  const bytes = doc.session.to_bytes();
  // Capture identity before the await: an edit landing during the write must
  // not be reported as saved. Revision is cheap; content_hash walks 4 MiB+
  // per cel and would stall a 1024² save.
  const revision = doc.session.revision();
  // The cached display frame belongs to the active document only; a
  // background document's thumbnail must come from its own session.
  const thumbnail = doc.id === state.activeDocId
    ? captureDisplayThumbnail()
    : captureSessionThumbnail(doc.session);
  return { bytes, revision, thumbnail };
}

// Serialize saves: a later call always waits for the previous write. The
// protocol itself lives in headless save-coordinator.js; this file only wires
// IndexedDB, serialization and DOM feedback into it.
const saveCoordinator = createSaveCoordinator({
  store,
  clock: () => Date.now(),
  createId: newProjectId,
  serialize: serializeDocForSave,
  activeDoc,
  schedulePush: (job) => schedulePush(job, {
    onResult: (result) => {
      // A push that lost the conditional write is not visible anywhere else;
      // say so instead of letting the user believe the change is on the
      // remote.
      const notice = pushNotice(result);
      if (notice) toast(notice);
    },
  }),
  rememberProject: (projectId, doc) => {
    // A background save must not move the last-opened pointer away from the
    // document the user is actually looking at.
    const active = activeDoc();
    if (doc && active && active.id !== doc.id) return;
    try {
      localStorage.setItem(LAST_PROJECT_KEY, projectId);
    } catch { /* private mode / quota: the project itself is saved */ }
  },
  onStatusChange: (status) => {
    state.saveStatus = status;
    // A successful write fires "saved" just before onSaved mirrors the doc;
    // refreshing here would read the previous dirty flag, so saved paths are
    // refreshed in onSaved (or at shell-initiated setStatus call sites).
    if (status.status !== 'saved') {
      updateDirty();
      updateSaveStatus();
    }
  },
  onSaved: ({ doc }) => {
    if (doc.id === state.activeDocId) {
      mirrorDoc(doc);
      hideRecovery();
      clearDraft();
    }
    updateDirty();
    updateSaveStatus();
    syncTabState();
  },
  onConflictCopy: ({ doc, notice }) => {
    if (doc.id === state.activeDocId) {
      mirrorDoc(doc);
      hideRecovery();
      clearDraft();
    }
    updateDirty();
    updateSaveStatus();
    syncTabState();
    toast(notice);
    showSaveNotice(notice);
  },
  logError: (error) => console.error(error),
  logSnapshotError: (error) => console.warn('snapshot', error),
  snapshotMinMs: SNAPSHOT_MIN_MS,
  trailingMs: SAVE_TRAILING_MS,
  minIntervalMs: SAVE_MIN_INTERVAL_MS,
});

export function autosave(force = false) {
  return saveCoordinator.save(activeDoc, { force });
}

/** Save one specific document through the same queue and conflict rules. */
export function saveDoc(doc) {
  if (!doc) return true;
  return saveCoordinator.save(doc);
}

export function saveToast(ok) {
  if (ok) {
    toast(saveCoordinator.notice() || '已保存');
    return;
  }
  const { error } = saveCoordinator.status();
  const message = (error && error.message) || '保存失败，点击状态栏重试';
  toast(message);
}

// A gesture should be on disk within ~1 s, without writing on every stroke:
// first edit waits 300 ms; further edits are coalesced until the 1 s floor.
export function scheduleAutosave() {
  saveCoordinator.schedule();
}

export function cancelScheduledSave() {
  saveCoordinator.cancelScheduled();
}

/** Mirror a shell-initiated save state change into the coordinator. */
export function setSaveStatus(status) {
  saveCoordinator.setStatus(status);
}

export function afterEdit(structureChanged = false) {
  ui.dirty = true;
  const doc = activeDoc();
  if (doc) doc.dirty = true;
  if (structureChanged) refreshLayers();
  else refreshActiveThumbnail();
  // Palette edits (and undo/redo) are structural too; strokes skip this.
  if (structureChanged) refreshPalette();
  if (structureChanged) refreshTimeline();
  else refreshActiveFrameThumbnail();
  refreshCanvas();
  updateDirty();
  updateUndoButtons();
  updateTitle();
  updateStatus();
  syncTabState();
  scheduleAutosave();
}

function refreshDocumentUi() {
  syncOnion();
  pushSymmetry();
  state.imageData = null;
  updateSaveStatus();
  refreshLayers();
  refreshPalette();
  refreshTimeline();
  refreshCanvas();
  updateUndoButtons();
  updateDirty();
  updateTitle();
  updateStatus();
  refreshTabs();
}

/** Activate a freshly built Session in a new tab, or replace the active one. */
function adoptSession(
  session,
  { name = 'Untitled', dirty = false, mode = 'new', projectId = null, keepIdentity = false, newIdentity = false } = {}
) {
  if (mode === 'new' && state.docs.length >= MAX_DOCS) {
    toast(`最多同时打开 ${MAX_DOCS} 个文档`);
    return null;
  }
  // Identity lives in the document : an explicit id (local record
  // key) wins, then the file's id, then a fresh one. On replace, keep the
  // local id only when the incoming file is pre-v5 and carries none.
  let id = newIdentity ? null : projectId || session.project_id() || null;
  if (!newIdentity && keepIdentity && activeDoc() && !session.project_id()) {
    id = activeDoc().projectId || id;
  }
  if (!id) id = newProjectId();
  session.set_project_id(id);

  let doc;
  if (mode === 'replace' && activeDoc()) {
    doc = activeDoc();
    doc.session = session;
    doc.name = name;
    doc.projectId = id;
    doc.savedRevision = null;
    doc.dirty = dirty;
    doc.recordUpdatedAt = null;
    doc.lastSavedAt = 0;
    doc.view = null;
    activateDoc(doc, { fresh: true });
  } else {
    doc = createDoc(session, { name, dirty, projectId: id });
    activateDoc(doc, { fresh: true });
  }
  fitView();
  doc.view = captureView();
  saveCoordinator.resetSnapshotThrottle();
  saveCoordinator.setStatus({ status: 'idle', error: null });
  state.imageData = null;
  syncOnion();
  $('#doc-name').value = doc.name;
  refreshDocumentUi();
  return doc;
}

function applyNewBackgroundPreference(session) {
  // Web new documents default to a transparent canvas so the theme's checker
  // is actually visible; the setting can still choose opaque white.
  if (getJSON(PREF_KEYS.newBackground, 'transparent') !== 'white') {
    try { session.set_background_color(0); } catch { /* older wasm */ }
  }
}

export async function newDocument(width, height) {
  stopPlayback();
  let session;
  try {
    session = new Session(width, height);
  } catch (e) {
    toast(`无法创建 ${width}×${height}：${e.message || e}`);
    return;
  }
  state.clipboard = null;
  ui.fg = [0, 0, 0, 255];
  ui.bg = [255, 255, 255, 255];
  applyNewBackgroundPreference(session);
  adoptSession(session, { name: 'Untitled', mode: 'replace' });
}

export async function newTab(width = 64, height = 64) {
  stopPlayback();
  if (state.docs.length >= MAX_DOCS) {
    toast(`最多同时打开 ${MAX_DOCS} 个文档`);
    return;
  }
  let session;
  try {
    session = new Session(width, height);
  } catch (e) {
    toast(`无法创建 ${width}×${height}：${e.message || e}`);
    return;
  }
  state.clipboard = null;
  applyNewBackgroundPreference(session);
  adoptSession(session, { name: 'Untitled', mode: 'new' });
}

/** Copy the active project into a new tab with a fresh identity and history. */
export async function duplicateDocument() {
  if (!state.session) return;
  stopPlayback();
  try {
    const copy = Session.from_bytes(state.session.to_bytes());
    let name = `${currentName()} 副本`;
    if (new TextEncoder().encode(name).length > 200) name = '副本';
    copy.set_document_name(name);
    const doc = adoptSession(copy, { name, dirty: true, mode: 'new', newIdentity: true });
    if (!doc) return;
    const saved = await autosave();
    toast(saved ? `已复制为 ${name}` : `已复制为 ${name}（尚未保存）`);
  } catch (err) {
    toast(`复制失败：${err.message || err}`);
  }
}

export async function switchDoc(id) {
  const doc = state.docs.find((item) => item.id === id);
  if (!doc || doc.id === state.activeDocId) return;
  if (state.gesture) return;
  stopPlayback();
  ui.playTag = null;
  storeActiveView();
  if (!(await autosave())) {
    toast('保存失败，已取消切换');
    return;
  }
  activateDoc(doc);
  saveCoordinator.setStatus({ status: doc.dirty ? 'idle' : 'saved', error: null });
  refreshDocumentUi();
}

/**
 * Drop every open tab that belongs to `projectId` without saving it.
 * Deletion is about removing the record: autosaving first would recreate it.
 * The last tab is replaced by a clean, unsaved canvas so the editor keeps a
 * valid session (the app never runs with zero documents).
 */
function discardOpenProject(projectId) {
  if (!projectId) return;
  for (const doc of [...state.docs]) {
    if (doc.projectId !== projectId) continue;
    const wasActive = doc.id === state.activeDocId;
    const next = removeDoc(doc);
    if (next) {
      activateDoc(next);
      saveCoordinator.setStatus({ status: next.dirty ? 'idle' : 'saved', error: null });
      refreshDocumentUi();
    } else if (wasActive) {
      const session = new Session(64, 64);
      adoptSession(session, { name: 'Untitled', mode: 'new' });
    } else {
      refreshTabs();
    }
  }
}

/**
 * Delete the project behind the active document, with confirmation. Used by
 * the editor's More menu; the Home library has its own per-row delete.
 */
export async function deleteActiveProject() {
  const doc = activeDoc();
  const id = doc?.projectId;
  if (!id) {
    toast('当前工程尚未保存');
    return;
  }
  const name = doc.name || '未命名';
  openProjectActionDialog({
    title: '删除工程',
    message: `删除「${name}」的本地记录与快照，并关闭其标签；远端工程不受影响。`,
    confirmLabel: '删除',
    danger: true,
    onConfirm: async () => {
      // Let an in-flight save finish first: otherwise its IDB write can land
      // after removeProject and recreate the record we just deleted.
      cancelScheduledSave();
      await saveCoordinator.flush();
      await store.removeProject(id);
      // Snapshots are best-effort; a failure must not keep the tab open.
      try { await store.removeSnapshots(id); } catch { /* best-effort */ }
      forgetRecentProject(id);
      if (localStorage.getItem(LAST_PROJECT_KEY) === id) {
        localStorage.removeItem(LAST_PROJECT_KEY);
      }
      clearDraftForProject(id);
      discardOpenProject(id);
      toast('已删除本地工程');
      await openProjectsDialog({ home: true });
    },
  });
}

export async function closeDoc(id) {
  const doc = state.docs.find((item) => item.id === id);
  if (!doc) return;
  if (state.docs.length === 1) {
    toast('至少保留一个文档');
    return;
  }
  if (doc.id === state.activeDocId) {
    if (state.gesture) return;
    stopPlayback();
    ui.playTag = null;
    storeActiveView();
    if (!(await autosave())) {
      toast('保存失败，已取消关闭');
      return;
    }
  } else if (doc.dirty && !(await saveDoc(doc))) {
    // A background tab can still hold edits the autosave debounce has not
    // written yet (a new tab opened inside that window, for example). Save
    // the tab's own document before removing it instead of dropping the work.
    toast('保存失败，已取消关闭');
    return;
  }
  const next = removeDoc(doc);
  if (next) {
    activateDoc(next);
    saveCoordinator.setStatus({ status: next.dirty ? 'idle' : 'saved', error: null });
    refreshDocumentUi();
  } else {
    refreshTabs();
  }
}

/**
 * e2e hook: hold the next save between byte capture and the IndexedDB write,
 * so a test can rename while that save is in flight.
 */
export function holdNextSaveForTest(ms) {
  saveCoordinator.holdNextForTest(ms);
}

export function renameActiveDoc(name) {
  const doc = activeDoc();
  if (!doc) return;
  const next = (name || '').trim() || 'Untitled';
  if (new TextEncoder().encode(next).length > 200) {
    toast('名称过长（最多约 60 个汉字）');
    $('#doc-name').value = doc.name;
    return;
  }
  const beforeRevision = doc.session.revision();
  try {
    doc.session.set_document_name(next);
  } catch (e) {
    // Invalid names keep the previous one; the input mirrors it again.
    toast(e.message || String(e));
    $('#doc-name').value = doc.name;
    return;
  }
  // Compare the manifest name (revision), not just the display name: an
  // imported file can show a name that the session has not stored yet.
  const contentRenamed = doc.session.revision() !== beforeRevision;
  const recordRenamed = next !== doc.name;
  if (!contentRenamed && !recordRenamed) {
    // Same name: do not queue a write or push just because `change` fired.
    $('#doc-name').value = doc.name;
    return;
  }
  doc.name = next;
  doc.dirty = true;
  ui.dirty = true;
  $('#doc-name').value = doc.name;
  syncTabState();
  updateDirty();
  updateSaveStatus();
  scheduleAutosave();
}

/** Keep the active tab and close the rest (debug/e2e helper; dirty tabs save first). */
export async function closeOtherTabs() {
  const keep = state.activeDocId;
  for (const doc of [...state.docs]) {
    if (doc.id !== keep) await closeDoc(doc.id);
  }
}

/** Why replacing the active session now would lose work, or null when safe. */
function replaceBlockReason({ allowDirty = false } = {}) {
  if (state.gesture) return '正在绘制';
  if (state.saveStatus?.status === 'saving') return '正在保存';
  if (allowDirty) return null;
  const doc = activeDoc();
  if ((doc && doc.dirty) || ui.dirty) return '有未保存改动';
  return null;
}

export async function openBytes(
  bytes,
  name,
  {
    mode = 'new',
    projectId = null,
    keepIdentity = false,
    newIdentity = false,
    allowDirty = false,
  } = {}
) {
  await init();
  if (mode === 'replace') {
    const reason = replaceBlockReason({ allowDirty });
    if (reason) {
      toast(`已取消替换：${reason}`);
      return false;
    }
  }
  stopPlayback();
  let session;
  try {
    session = Session.from_bytes(bytes);
  } catch (e) {
    toast(`打开失败：${e.message || e}`);
    return false;
  }
  state.clipboard = null;
  return !!adoptSession(session, {
    name: name || 'Untitled',
    mode,
    projectId,
    keepIdentity,
    newIdentity,
  });
}

function download(bytes, filename, type) {
  return saveBytes(bytes, filename, type);
}

function isPngBytes(bytes) {
  return (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  );
}

function isAsepriteBytes(bytes) {
  return (
    bytes.length >= 128 &&
    bytes[4] === 0xe0 && bytes[5] === 0xa5
  );
}

/** Import `.aseprite` bytes as a saved, independent project in a new tab. */
export async function importAsepriteBytes(bytes, fileName) {
  if (state.docs.length >= MAX_DOCS) {
    throw new Error(`最多同时打开 ${MAX_DOCS} 个文档`);
  }
  if (state.session) {
    storeActiveView();
    if (!(await autosave())) throw new Error('保存失败，已取消导入');
  }
  const result = await importAsepriteProject(bytes, fileName, {
    listProjects: () => store.listProjects(),
    openDocuments: () => state.docs,
    createSession: (source, name) => Session.from_aseprite(source, name),
    createProjectId: () => createProjectUuid(),
    createProject: (id, name, projectBytes) =>
      store.createProject(id, name, projectBytes),
    removeProject: (id) => store.removeProject(id),
    openSession: (session, metadata) => {
      stopPlayback();
      const previous = activeDoc();
      storeActiveView();
      const doc = adoptSession(session, {
        name: metadata.name,
        mode: 'new',
        projectId: metadata.projectId,
      });
      if (!doc) return null;
      try {
        doc.savedRevision = metadata.savedRevision;
        doc.dirty = false;
        doc.recordUpdatedAt = metadata.updatedAt;
        doc.lastSavedAt = metadata.updatedAt;
        mirrorDoc(doc);
        saveCoordinator.setStatus({ status: 'saved', error: null });
        markRecentProject(doc.projectId);
        try { localStorage.setItem(LAST_PROJECT_KEY, doc.projectId); } catch { /* ignore */ }
        updateDirty();
        updateSaveStatus();
        refreshTabs();
        return doc;
      } catch (error) {
        removeDoc(doc);
        if (previous && state.docs.includes(previous)) {
          activateDoc(previous);
          saveCoordinator.setStatus({ status: previous.dirty ? 'idle' : 'saved', error: null });
          refreshDocumentUi();
        } else {
          refreshTabs();
        }
        throw error;
      }
    },
  });
  state.clipboard = null;
  return result;
}

// An import that started on the settings page ends there: the settings
// dialog stays open instead of dropping the user into the editor.
let keepSettingsOnImport = false;

export function setImportKeepsSettings(value) {
  keepSettingsOnImport = Boolean(value);
}

function closeImportDialogs() {
  const projects = $('#projects-dialog');
  if (projects) projects.hidden = true;
  const settings = $('#settings-dialog');
  if (settings && !keepSettingsOnImport) settings.hidden = true;
  const chooser = $('#import-dialog');
  if (chooser) chooser.hidden = true;
}

export async function openFile(file) {
  // Flush pending edits before the session is replaced.
  if (state.session && !(await autosave())) {
    toast('保存失败，已取消打开');
    return;
  }
  if (file.size > 288 * 1024 * 1024) {
    toast('文件过大（超过 288 MiB）');
    return;
  }
  const buf = new Uint8Array(await file.arrayBuffer());
  // iOS may hand back a PNG without a .png suffix (or with an uppercase one);
  // classify by content so a valid PNG never falls through to the project path.
  const png = isPngBytes(buf);

  if (png) {
    if (file.size > 8 * 1024 * 1024) {
      toast('PNG 过大（超过 8 MiB）');
      return;
    }
    let choice = null;
    if (getString(PREF_KEYS.lossAck, '') !== '1') {
      choice = await showLossDialog('import-png', { allowSkip: true });
      if (!choice.ok) return;
    }
    const name = file.name.replace(/\.(png|jpe?g|heic|webp)$/i, '');
    stopPlayback();
    let session;
    try {
      session = Session.from_png(buf, name);
    } catch (e) {
      toast(`无法导入 PNG：${e.message || e}`);
      return;
    }
    if (choice?.skip) {
      try {
        setString(PREF_KEYS.lossAck, '1');
      } catch { /* ignore */ }
    }
    state.clipboard = null;
    const doc = adoptSession(session, { name: name || 'import', dirty: true });
    if (!doc) return;
    ui.dirty = true;
    doc.dirty = true;
    updateDirty();
    updateTitle();
    const ok = await autosave();
    closeImportDialogs();
    toast(ok ? '已导入 PNG（新标签，单图层）' : '已导入，但保存到本机失败');
    if (ok) {
      showSaveNotice(`已导入 PNG：${state.cw}×${state.ch}，单图层；当前标签保持不变`);
    }
    return;
  }

  if (/\.aseprite$/i.test(file.name) || isAsepriteBytes(buf)) {
    let result;
    try {
      result = await importAsepriteBytes(buf, file.name);
    } catch (e) {
      toast(`无法导入 Aseprite：${formatAsepriteError(e)}`);
      return null;
    }
    closeImportDialogs();
    await showAsepriteReport(result);
    toast('已导入 Aseprite 工程（新标签）');
    return result;
  }

  if ((file.type || '').startsWith('image/') || /\.png$/i.test(file.name)) {
    toast('无法导入 PNG：文件损坏或不是有效的 PNG');
    return;
  }

  if (isZipBytes(buf) && isBackupArchive(buf)) {
    let archive;
    try {
      archive = parseBackupArchive(buf);
    } catch (e) {
      toast(`无法导入备份：${e.message || e}`);
      return;
    }
    if (!archive) {
      toast('无法导入备份：缺少备份清单');
      return;
    }
    await importBackupProjects(archive);
    return;
  }

  // Android browsers may save an unknown extension as `<name>.pxproj.zip`.
  const name = file.name.replace(/\.pxproj(\.zip)?$/i, '');
  // File import is an independent copy: never reuse the file's projectId and
  // never overwrite an existing local record .
  if (!(await openBytes(buf, name, { newIdentity: true }))) return;
  const doc = activeDoc();
  doc.recordUpdatedAt = null;
  doc.savedRevision = doc.session.revision();
  doc.dirty = false;
  mirrorDoc(doc);
  updateDirty();
  closeImportDialogs();
  // A freshly imported document is clean, so only a forced save persists it.
  const ok = await autosave(true);
  toast(ok ? '已导入工程' : '已导入，但保存到本机失败');
}

/**
 * Import a project downloaded from `projects/` .
 *
 * Reuses the file's `projectId`; if that project is already open (or already
 * has a local record), activate it instead of duplicating/overwriting. On a
 * fresh import, seed the sync state so the next push is a no-op.
 */
export async function importRemoteProject({ bytes, key, sha, hash, backendId }) {
  // Decode once: the Session built here is handed to `adoptSession` on the
  // fresh-import path (a legal 2 MiB file can decode to hundreds of MiB).
  let session;
  try {
    session = Session.from_bytes(bytes);
  } catch (e) {
    toast(`云端工程无法打开：${e.message || e}`);
    return null;
  }
  const id = session.project_id();

  if (id) {
    const open = state.docs.find((doc) => doc.projectId === id);
    if (open) {
      session.free();
      await switchDoc(open.id);
      toast('该工程已打开');
      return open;
    }
    let rec;
    try {
      rec = await store.loadProject(id);
    } catch (e) {
      // An unreadable record must not be treated as absent: the forced save
      // below would skip conflict detection and overwrite it.
      session.free();
      toast(`无法检查本地工程：${e.message || e}`);
      return null;
    }
    if (rec) {
      session.free();
      await openStoredProject(id);
      const opened = activeDoc();
      if (opened && opened.projectId === id) {
        toast('已打开本地工程；如需云端版本请用「立即同步」');
        return opened;
      }
      toast('无法打开本地工程');
      return null;
    }
  }

  let doc;
  try {
    doc = adoptSession(session, { name: key || 'cloud', mode: 'new' });
  } catch (e) {
    session.free();
    toast(`云端工程无法打开：${e.message || e}`);
    return null;
  }
  if (!doc) {
    // MAX_DOCS refusal: adoptSession did not take ownership of the session.
    session.free();
    return null;
  }

  // The manifest name is part of the content hash and later exports; keep it
  // (fall back to the remote key only when the file has no usable name).
  const manifestName = doc.session.document_name();
  const chosen = manifestName && manifestName.trim() ? manifestName : key || doc.name;
  if (chosen !== manifestName) {
    try {
      doc.session.set_document_name(chosen);
    } catch { /* keep the manifest name */ }
  }
  doc.name = doc.session.document_name();
  doc.savedRevision = doc.session.revision();
  doc.dirty = false;
  doc.recordUpdatedAt = null;
  mirrorDoc(doc);
  refreshTabs();
  updateDirty();
  updateSaveStatus();

  // Seed the baseline before the save schedules a push; keeping the actual
  // remote key prevents a pre-v5 file from being replaced by a new one.
  const seeded = markRemoteAdopted(doc.projectId, doc.name, key, sha, hash, undefined, backendId);
  if (!seeded) toast('同步基线未保存；下次推送可能新建云端文件');
  const ok = await autosave(true);
  return ok ? doc : null;
}

/**
 * Number of local project records.
 * The metadata store answers this without reading a single project byte, so
 * the settings page can show the library size cheaply.
 */
export async function countLibraryProjects() {
  const records = await store.listProjects();
  return records.length;
}

/**
 * Every local project record with its content hash.
 * The record id is the project id the sync layer uses, so the whole library
 * can be planned without opening a document.
 */
export async function listLibraryProjects() {
  const records = await store.listProjects();
  const out = [];
  for (const rec of records) {
    let full = null;
    try {
      full = await store.loadProject(rec.id);
    } catch {
      // One unreadable record must not hide the rest of the library.
      continue;
    }
    if (!full || !full.bytes) continue;
    const bytes = full.bytes instanceof Uint8Array ? full.bytes : new Uint8Array(full.bytes);
    out.push({
      projectId: rec.id,
      name: full.name || rec.name || '',
      bytes,
      hash: await hashBytes(bytes),
      updatedAt: full.updatedAt || rec.updatedAt || 0,
    });
  }
  return out;
}

/**
 * Write remote bytes into an existing local record.
 * The write is conditional on the record's timestamp: another tab that
 * changed the project in the meantime wins, and the sync reports the project
 * as skipped instead of overwriting newer local work.
 */
export async function applyRemoteToLibrary({ projectId, name, bytes }) {
  const rec = await store.loadProject(projectId).catch(() => null);
  if (!rec) return false;
  try {
    await store.saveProject(projectId, name || rec.name, bytes, rec.updatedAt, rec.thumbnail || null);
    return true;
  } catch (error) {
    if (error && error.conflict) return false;
    throw error;
  }
}

/**
 * Import a cloud project into the local library as a new record.
 * The file's own project id is authoritative; a record with that id already
 * in the library is never overwritten, so a cloud copy can never replace
 * local work.
 */
export async function importRemoteToLibrary({ bytes, key, sha, hash, backendId }) {
  let session;
  try {
    session = Session.from_bytes(bytes);
  } catch (e) {
    toast(`云端工程无法打开：${e.message || e}`);
    return null;
  }
  let payload = bytes;
  try {
    const manifestId = session.project_id();
    const manifestName = session.document_name();
    const projectId = manifestId || key;
    if (!projectId) {
      toast('云端工程缺少标识，未导入');
      return null;
    }
    const existing = await store.loadProject(projectId).catch(() => null);
    if (existing) {
      toast('云端工程已在本机，未覆盖');
      return null;
    }
    // A pre-v5 file carries no project id: stamp the record key into the
    // payload so the next sync recognises the same project.
    if (!manifestId) {
      try {
        session.set_project_id(projectId);
        payload = session.to_bytes();
      } catch { /* keep the original bytes */ }
    }
    const name = manifestName && manifestName.trim() ? manifestName : (key || 'cloud');
    await store.createProject(projectId, name, payload, null);
    // Seed the baseline before the next run: without it the project would be
    // uploaded a second time under a second remote key.
    const seeded = markRemoteAdopted(projectId, name, key, sha, hash, undefined, backendId);
    if (!seeded) toast('同步基线未保存；下次同步可能新建云端文件');
    return { projectId, name };
  } catch (error) {
    if (error && error.conflict) {
      toast('云端工程已在本机，未覆盖');
      return null;
    }
    toast(`导入云端工程失败：${error.message || error}`);
    return null;
  } finally {
    session.free();
  }
}

export async function openStoredProject(id) {
  await startupSessionGate;
  // Already open: activate instead of duplicating the tab.
  const existing = state.docs.find((doc) => doc.projectId === id);
  if (existing) {
    await switchDoc(existing.id);
    markRecentProject(id);
    return;
  }
  let rec = null;
  try {
    rec = await store.loadProject(id);
  } catch (e) {
    toast(`读取失败：${e.message || e}`);
    return;
  }
  if (!rec) {
    toast('工程不存在');
    return;
  }
  if (!(await openBytes(rec.bytes, rec.name, { mode: 'new', projectId: rec.id }))) return;
  const doc = activeDoc();
  doc.projectId = rec.id;
  doc.savedRevision = doc.session.revision();
  doc.dirty = false;
  doc.recordUpdatedAt = rec.updatedAt || null;
  doc.lastSavedAt = rec.updatedAt || 0;
  mirrorDoc(doc);
  state.lastLoadedAt = rec.updatedAt || 0;
  saveCoordinator.setStatus({ status: 'saved', error: null });
  try {
    localStorage.setItem(LAST_PROJECT_KEY, rec.id);
  } catch { /* ignore */ }
  markRecentProject(rec.id);
  updateDirty();
  updateSaveStatus();
  refreshTabs();
  toast(`已打开「${rec.name || '未命名'}」`);
}

function closeProjectMenus() {
  document.querySelectorAll('#projects-list .project-menu').forEach((menu) => {
    menu.hidden = true;
    menu.parentElement?.querySelector('.project-menu-btn')?.setAttribute('aria-expanded', 'false');
  });
}

let projectMenuDismissBound = false;
function bindProjectMenuDismiss() {
  if (projectMenuDismissBound) return;
  projectMenuDismissBound = true;
  document.addEventListener('pointerdown', (event) => {
    if (event.target.closest('.project-menu-wrap')) return;
    closeProjectMenus();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeProjectMenus();
  });
}

let projectActionHandler = null;

function closeProjectActionDialog() {
  $('#project-action-dialog').hidden = true;
  projectActionHandler = null;
}

function openProjectActionDialog({
  title,
  message,
  name = null,
  confirmLabel = '确定',
  danger = false,
  onConfirm,
}) {
  $('#project-action-title').textContent = title;
  $('#project-action-message').textContent = message || '';
  $('#project-action-name-row').hidden = name === null;
  $('#project-action-name').value = name || '';
  const ok = $('#project-action-ok');
  ok.textContent = confirmLabel;
  ok.classList.toggle('danger', danger);
  projectActionHandler = onConfirm;
  $('#project-action-dialog').hidden = false;
  if (name !== null) {
    $('#project-action-name').focus();
    $('#project-action-name').select();
  } else {
    ok.focus();
  }
}

/** Bind the shared project action dialog once. */
(function wireProjectActionDialog() {
  const dialog = $('#project-action-dialog');
  if (!dialog) return;
  $('#project-action-cancel').onclick = closeProjectActionDialog;
  $('#project-action-ok').onclick = async () => {
    const handler = projectActionHandler;
    if (!handler) return;
    const name = $('#project-action-name-row').hidden
      ? null
      : $('#project-action-name').value.trim();
    if (name !== null && !name) {
      toast('名称不能为空');
      return;
    }
    try {
      await handler(name);
      closeProjectActionDialog();
    } catch (e) {
      toast(e.message || String(e));
    }
  };
  dialog.addEventListener('pointerdown', (event) => {
    if (event.target === dialog) closeProjectActionDialog();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || dialog.hidden) return;
    closeProjectActionDialog();
    event.preventDefault();
    event.stopPropagation();
  }, true);
})();

let projectsHomeMode = false;
let projectsExpanded = false;
let startupSessionGate = Promise.resolve();

/** Serialize Home actions behind the startup session load. */
export function setStartupSessionGate(promise) {
  startupSessionGate = promise || Promise.resolve();
}

export async function openProjectsDialog(options = {}) {
  bindProjectMenuDismiss();
  if (typeof options === 'boolean') projectsHomeMode = options;
  else if (typeof options.home === 'boolean') projectsHomeMode = options.home;
  if ('home' in options) projectsExpanded = false;
  const dialog = $('#projects-dialog');
  const wasHidden = dialog.hidden;
  dialog.classList.add('home');
  const closeRow = document.querySelector('#projects-dialog .home-close-row');
  if (closeRow) closeRow.hidden = projectsHomeMode;
  $('#projects-new').onclick = () => {
    dialog.hidden = true;
    dialog.dispatchEvent(new CustomEvent('projects-new', { bubbles: true, detail: { fromHome: true } }));
  };
  $('#projects-cancel').onclick = () => {
    dialog.hidden = true;
  };

  await renderProjectsGallery();
  const homeShell = dialog.querySelector('.home-shell');
  if (homeShell) homeShell.scrollTop = 0;
  const capsule = $('#home-nav');
  if (capsule) {
    capsule.dataset.active = 'home';
    capsule.classList.remove('enter');
    if (wasHidden && document.documentElement.dataset.motionReady === '1') {
      void capsule.offsetWidth;
      capsule.classList.add('enter');
    }
  }
  dialog.hidden = false;
}

/**
 * Render the Home gallery from the current library records.
 *
 * Split out of openProjectsDialog so the list can be refreshed in place
 * after the library changed (a sync import or a conflict copy) without
 * touching the dialog state, the expansion mode or the scroll position.
 */
async function renderProjectsGallery() {
  const dialog = $('#projects-dialog');
  const hero = $('#home-hero');
  const heroName = $('#home-hero-name');
  const heroMeta = $('#home-hero-meta');
  const heroImg = $('#home-hero-img');
  const heroKicker = $('#home-hero-kicker');
  const countStart = $('#projects-count');
  if (countStart) countStart.textContent = '';
  const list = $('#projects-list');
  const continueBtn = $('#projects-continue');
  list.replaceChildren();
  continueBtn.hidden = true;
  continueBtn.onclick = null;
  if (hero) hero.hidden = true;
  if (heroImg) heroImg.src = './icon.svg';
  if (heroKicker) heroKicker.textContent = '继续上次';
  const moreStart = $('#projects-more');
  if (moreStart) moreStart.hidden = true;
  let projects = null;
  try {
    projects = await store.listProjects();
  } catch (e) {
    console.error(e);
  }
  if (!projects) {
    const failed = document.createElement('li');
    failed.className = 'empty';
    failed.textContent = '读取本地工程失败，请重试或稍后再打开';
    list.appendChild(failed);
  } else if (!projects.length) {
    if (hero) hero.hidden = false;
    if (heroKicker) heroKicker.textContent = '开始创作';
    if (heroName) heroName.textContent = '新建或导入第一个工程';
    if (heroMeta) heroMeta.textContent = '从空白画布开始，或在设置中导入已有 .pxproj / PNG / .aseprite';
    continueBtn.hidden = false;
    continueBtn.textContent = '新建工程';
    continueBtn.onclick = () => $('#projects-new').click();
    const empty = document.createElement('li');
    empty.className = 'empty';
    empty.textContent = '还没有本地工程';
    list.appendChild(empty);
  } else {
    const lastId = localStorage.getItem(LAST_PROJECT_KEY);
    const last = projects.find((rec) => rec.id === lastId);
    if (last) {
      continueBtn.hidden = false;
      continueBtn.textContent = '继续绘制';
      hero.hidden = false;
      if (heroImg) heroImg.src = last.thumbnail || './icon.svg';
      if (heroKicker) heroKicker.textContent = '继续上次';
      heroName.textContent = last.name || '未命名';
      heroMeta.textContent = `${formatStamp(last.updatedAt)} · ${formatBytes(last.size)}`;
      continueBtn.onclick = () => {
        dialog.hidden = true;
        playPageEnter();
        openStoredProject(last.id);
      };
    } else {
      continueBtn.hidden = true;
      hero.hidden = true;
    }

    const recent = new Map(recentProjectIds().map((id, index) => [id, index]));
    projects.sort((a, b) => {
      const ar = recent.has(a.id) ? recent.get(a.id) : 99;
      const br = recent.has(b.id) ? recent.get(b.id) : 99;
      return ar - br || b.updatedAt - a.updatedAt;
    });

    projects.forEach((rec, index) => {
      const item = document.createElement('li');
      item.className = `project-item${index >= 4 ? ' extra' : ''}`;
      item.dataset.id = rec.id;
      const card = document.createElement('div');
      card.className = 'project-card';
      card.setAttribute('role', 'button');
      card.tabIndex = 0;
      card.title = rec.name || '未命名';
      card.setAttribute('aria-label', `打开工程「${rec.name || '未命名'}」`);

      const thumb = document.createElement('span');
      thumb.className = 'project-thumb';
      thumb.setAttribute('aria-hidden', 'true');
      if (rec.thumbnail) renderProjectThumb(thumb, rec.thumbnail);
      else ensureProjectThumbnail(rec, thumb);

      const name = document.createElement('span');
      name.className = 'project-name';
      name.textContent = rec.name || '未命名';

      const meta = document.createElement('span');
      meta.className = 'project-meta';
      meta.textContent = `${formatStamp(rec.updatedAt)} · ${formatBytes(rec.size)}`;

      const open = state.docs.some((doc) => doc.projectId === rec.id);
      const titleRow = document.createElement('span');
      titleRow.className = 'project-title-row';
      const menuWrap = document.createElement('span');
      menuWrap.className = 'project-menu-wrap';
      const menuButton = document.createElement('button');
      menuButton.type = 'button';
      menuButton.className = 'project-menu-btn';
      menuButton.title = '更多操作';
      menuButton.setAttribute('aria-label', `「${rec.name || '未命名'}」更多操作`);
      menuButton.setAttribute('aria-haspopup', 'menu');
      menuButton.setAttribute('aria-expanded', 'false');
      menuButton.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="5" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="12" cy="19" r="1.6"/></svg>';
      const actions = document.createElement('div');
      actions.className = 'project-menu';
      actions.setAttribute('role', 'menu');
      actions.hidden = true;
      const setMenuOpen = (isOpen) => {
        actions.hidden = !isOpen;
        menuButton.setAttribute('aria-expanded', String(isOpen));
      };
      menuButton.onclick = (event) => {
        event.stopPropagation();
        if (!actions.hidden) {
          setMenuOpen(false);
          return;
        }
        closeProjectMenus();
        setMenuOpen(true);
      };
      actions.addEventListener('click', (event) => event.stopPropagation());
      menuWrap.append(menuButton, actions);
      titleRow.append(name, menuWrap);
      const action = (label, className, handler) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = `project-action${className ? ` ${className}` : ''}`;
        button.setAttribute('role', 'menuitem');
        button.textContent = label;
        button.onclick = (event) => {
          event.stopPropagation();
          setMenuOpen(false);
          handler();
        };
        actions.appendChild(button);
        return button;
      };
      action('改名', '', () => openProjectActionDialog({
        title: '重命名工程',
        message: '只改本地显示名；projectId 与内容不变。',
        name: rec.name || '未命名',
        onConfirm: async (next) => {
          await startupSessionGate;
          if (open) {
            renameActiveDoc(next);
            if (!(await autosave())) throw new Error('保存失败，未改名');
          } else {
            await store.renameProject(rec.id, next);
          }
          await openProjectsDialog();
        },
      }));
      action('复制', '', async () => {
        try {
          await startupSessionGate;
          const full = await store.loadProject(rec.id);
          if (!full) throw new Error('工程记录已不存在');
          const session = Session.from_bytes(full.bytes);
          const id = newProjectId();
          session.set_project_id(id);
          const copyName = `${rec.name || '未命名'} 副本`;
          session.set_document_name(copyName);
          const bytes = session.to_bytes();
          session.free();
          await store.saveProject(id, copyName, bytes, null, rec.thumbnail || null);
          toast(`已复制为「${copyName}」`);
          await openProjectsDialog();
        } catch (e) {
          toast(`复制失败：${e.message || e}`);
        }
      });
      const remove = action('删除', 'danger', () => openProjectActionDialog({
        title: '删除工程',
        message: `删除「${rec.name || '未命名'}」的本地记录与快照${open ? '，并关闭正在编辑的标签' : ''}；远端工程不受影响。`,
        confirmLabel: '删除',
        danger: true,
        onConfirm: async () => {
          await startupSessionGate;
          // See deleteActiveProject: drain saves before deleting, and only
          // discard tabs after the record is gone so a failed IDB delete
          // leaves the editor intact.
          cancelScheduledSave();
          await saveCoordinator.flush();
          await store.removeProject(rec.id);
          try { await store.removeSnapshots(rec.id); } catch { /* best-effort */ }
          forgetRecentProject(rec.id);
          if (localStorage.getItem(LAST_PROJECT_KEY) === rec.id) {
            localStorage.removeItem(LAST_PROJECT_KEY);
          }
          clearDraftForProject(rec.id);
          discardOpenProject(rec.id);
          await openProjectsDialog();
          toast('已删除本地工程');
        },
      }));
      card.append(thumb, titleRow, meta);
      const openCard = () => {
        dialog.hidden = true;
        playPageEnter();
        openStoredProject(rec.id);
      };
      card.onclick = (event) => {
        if (event.target.closest('.project-menu-wrap')) return;
        openCard();
      };
      card.onkeydown = (event) => {
        if (event.target.closest('.project-menu-wrap')) return;
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          openCard();
        }
      };
      item.appendChild(card);
      list.appendChild(item);
    });

    const grid = $('#projects-list');
    grid.classList.toggle('expanded', projectsExpanded);
    const count = $('#projects-count');
    const more = $('#projects-more');
    const updateCount = () => {
      const shown = projectsExpanded ? projects.length : Math.min(4, projects.length);
      if (count) count.textContent = `${shown} / ${projects.length}`;
      if (more) {
        more.hidden = projects.length <= 4;
        more.textContent = projectsExpanded
          ? '收起全部工程'
          : `展开全部工程（+${Math.max(0, projects.length - 4)}）`;
      }
    };
    updateCount();
    if (more) {
      more.onclick = () => {
        projectsExpanded = !projectsExpanded;
        grid.classList.toggle('expanded', projectsExpanded);
        updateCount();
      };
    }
  }

}

/**
 * Refresh the Home gallery when the library changed under it.
 * Returns true when the gallery was on screen and got re-rendered.
 */
export async function refreshProjectsList() {
  const dialog = $('#projects-dialog');
  if (!dialog || dialog.hidden) return false;
  const shell = dialog.querySelector('.home-shell');
  const scrollTop = shell ? shell.scrollTop : 0;
  await renderProjectsGallery();
  if (shell) shell.scrollTop = scrollTop;
  return true;
}

export async function openLastProject() {
  const last = localStorage.getItem(LAST_PROJECT_KEY);
  if (last) {
    const rec = await store.loadProject(last);
    if (rec && (await openBytes(rec.bytes, rec.name, { mode: 'new', projectId: rec.id }))) {
      const doc = activeDoc();
      doc.projectId = rec.id;
      doc.savedRevision = doc.session.revision();
      doc.dirty = false;
      doc.recordUpdatedAt = rec.updatedAt || null;
      doc.lastSavedAt = rec.updatedAt || 0;
      mirrorDoc(doc);
      state.lastLoadedAt = rec.updatedAt || 0;
      updateDirty();
      refreshTabs();
      return true;
    }
  }
  return false;
}

export function formatStamp(ms) {
  return new Date(ms).toLocaleString();
}

export function hideRecovery() {
  const bar = $('#recovery');
  if (bar) bar.hidden = true;
}

/** Keep edits made after the recovery bar appeared in their own local record. */
async function preserveBeforeRecovery(snap) {
  const doc = activeDoc();
  if (!doc || !(doc.dirty || ui.dirty)) return true;
  const blocked = replaceBlockReason({ allowDirty: true });
  if (blocked) {
    toast(`已取消恢复：${blocked}`);
    return false;
  }
  // Reuse one id across retries so a blocked/retried restore does not pile up
  // 「（恢复前）」 records.
  const id = snap.recoveryCopyId || (snap.recoveryCopyId = newProjectId());
  const base = (doc.name || 'Untitled').slice(0, 180);
  const name = `${base}（恢复前）`;
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const revision = doc.session.revision();
      await store.saveProject(id, name, doc.session.to_bytes(), null);
      if (doc.session.revision() === revision) {
        toast(`当前改动已另存为「${name}」`);
        return true;
      }
    }
    toast('文档仍在变化，已取消恢复');
    return false;
  } catch (e) {
    toast(`保存当前改动失败：${e.message || e}`);
    return false;
  }
}

// Offer a recovery snapshot; the user chooses, nothing is overwritten silently.
export function showRecovery(snap, message) {
  const bar = $('#recovery');
  $('#recovery-text').textContent = message;
  bar.hidden = false;

  $('#recovery-restore').onclick = async () => {
    // A same-project autosave would be overwritten by the snapshot; keep the
    // edits in a separate record so the user can still open them later.
    if (!(await preserveBeforeRecovery(snap))) return;
    if (
      await openBytes(snap.bytes, snap.name, {
        mode: 'replace',
        keepIdentity: true,
        allowDirty: true,
      })
    ) {
      bar.hidden = true;
      const doc = activeDoc();
      // The snapshot may be pre-v5 (no id); keep the identity adoptSession
      // preserved instead of clearing it.
      if (!doc.projectId && snap.projectId) {
        doc.projectId = snap.projectId;
        doc.session.set_project_id(doc.projectId);
      }
      doc.savedRevision = null;
      doc.dirty = true;
      doc.recordUpdatedAt = null;
      mirrorDoc(doc);
      state.lastSavedAt = 0;
      saveCoordinator.setStatus({ status: 'idle', error: null });
      updateDirty();
      updateSaveStatus();
      refreshTabs();
      clearDraft();
      toast(`已恢复 ${formatStamp(snap.savedAt)} 的快照`);
      await autosave();
    }
  };
  $('#recovery-discard').onclick = async () => {
    bar.hidden = true;
    // Wait for any in-flight save before clearing, so it cannot re-create the
    // slots right after the discard.
    await saveCoordinator.flush();
    await store.clearSnapshots().catch(() => {});
    clearDraft();
    toast('已丢弃快照');
  };
}

const LOSS_COPY = {
  'export-png': {
    title: '导出 PNG',
    items: [
      '只导出当前帧的合成画面（单张 PNG）',
      '图层/帧结构、调色板不会写入 PNG',
      '隐藏图层不参与合成；文档背景色会合成进 PNG（alpha=0 时透明）',
    ],
  },
  'import-png': {
    title: '导入 PNG',
    items: [
      '会作为新标签打开；当前标签保持不变',
      '导入为单图层、单帧文档',
      '图层/帧结构、调色板、背景色无法从 PNG 恢复',
      '支持 RGB/RGBA/灰度/调色板 PNG；16-bit 会降为 8-bit',
      '透明通道保留；画布上限 1024×1024',
    ],
  },
};

function restoreDialogFocus(opener) {
  if (opener && opener.isConnected && opener.offsetParent !== null) {
    try { opener.focus(); } catch { /* ignore */ }
  }
}

function resetLossDialogChrome() {
  const hint = $('#loss-hint');
  if (hint) {
    hint.hidden = true;
    hint.textContent = '';
  }
  const cancel = $('#loss-cancel');
  cancel.hidden = false;
  const ok = $('#loss-ok');
  ok.textContent = '继续';
}

// Show the exchange-format loss report and resolve with the user's choice.
function showLossDialog(kind, { withScale = false, allowSkip = false } = {}) {
  return new Promise((resolve) => {
    const copy = LOSS_COPY[kind];
    const dialog = $('#loss-dialog');
    const opener = document.activeElement;
    resetLossDialogChrome();
    $('#loss-title').textContent = copy.title;
    const list = $('#loss-list');
    list.replaceChildren(
      ...copy.items.map((text) => {
        const li = document.createElement('li');
        li.textContent = text;
        return li;
      })
    );
    $('#loss-scale-row').hidden = !withScale;
    $('#loss-skip-row').hidden = !allowSkip;
    $('#loss-skip').checked = false;

    const finish = (result) => {
      dialog.hidden = true;
      dialog._cancel = null;
      resetLossDialogChrome();
      restoreDialogFocus(opener);
      resolve(result);
    };
    dialog._cancel = () => finish({ ok: false });
    $('#loss-ok').onclick = () =>
      finish({
        ok: true,
        scale: withScale ? Number($('#loss-scale').value) : 1,
        skip: allowSkip && $('#loss-skip').checked,
      });
    $('#loss-cancel').onclick = () => finish({ ok: false });
    dialog.hidden = false;
    $('#loss-ok').focus();
  });
}

// Show the post-import `.aseprite` loss report (or "no loss") in the shared
// loss dialog; resolves when the user closes it.
function showAsepriteReport(result) {
  return new Promise((resolve) => {
    const dialog = $('#loss-dialog');
    const opener = document.activeElement;
    resetLossDialogChrome();
    const items = Array.isArray(result?.lossReport?.items) ? result.lossReport.items : [];
    const name = result?.name || result?.document?.name || '未命名';
    $('#loss-title').textContent = '已导入 Aseprite 工程';
    const hint = $('#loss-hint');
    if (hint) {
      hint.textContent = items.length
        ? `「${name}」已作为新工程打开并保存在本机；导入时进行了以下转换或忽略：`
        : `「${name}」已作为新工程打开并保存在本机，导入过程没有损失。`;
      hint.hidden = false;
    }
    const list = $('#loss-list');
    const lines = items.length
      ? items.map(formatAsepriteLossItem)
      : ['无损失：图层、帧、Cel、调色板与标签已完整导入。'];
    list.replaceChildren(
      ...lines.map((text) => {
        const li = document.createElement('li');
        li.textContent = text;
        return li;
      })
    );
    $('#loss-scale-row').hidden = true;
    $('#loss-skip-row').hidden = true;
    $('#loss-cancel').hidden = true;
    $('#loss-ok').textContent = '关闭';
    const finish = () => {
      dialog.hidden = true;
      dialog._cancel = null;
      resetLossDialogChrome();
      restoreDialogFocus(opener);
      resolve();
    };
    dialog._cancel = finish;
    $('#loss-ok').onclick = finish;
    dialog.hidden = false;
    $('#loss-ok').focus();
  });
}

function showImportReport(title, hint, lines) {
  return new Promise((resolve) => {
    const dialog = $('#loss-dialog');
    const opener = document.activeElement;
    resetLossDialogChrome();
    $('#loss-title').textContent = title;
    const hintEl = $('#loss-hint');
    hintEl.textContent = hint;
    hintEl.hidden = false;
    $('#loss-list').replaceChildren(
      ...lines.map((text) => {
        const li = document.createElement('li');
        li.textContent = text;
        return li;
      })
    );
    $('#loss-scale-row').hidden = true;
    $('#loss-skip-row').hidden = true;
    $('#loss-cancel').hidden = true;
    $('#loss-ok').textContent = '关闭';
    const finish = () => {
      dialog.hidden = true;
      dialog._cancel = null;
      resetLossDialogChrome();
      restoreDialogFocus(opener);
      resolve();
    };
    dialog._cancel = finish;
    $('#loss-ok').onclick = finish;
    dialog.hidden = false;
    $('#loss-ok').focus();
  });
}

function copyImportDeps() {
  return {
    createSession: (bytes) => Session.from_bytes(bytes),
    createProjectId: newProjectId,
    createProject: (id, name, bytes) => store.createProject(id, name, bytes, null),
    markRecentProject,
    openDocuments: () => state.docs,
    maxDocs: MAX_DOCS,
    openStoredProject,
    activeDocument: () => activeDoc(),
    warn: (label, error) => console.warn('imported project failed', label, error),
    showReport: showImportReport,
    toast,
  };
}

async function importBackupProjects(archive) {
  closeImportDialogs();
  if (!archive.projects.length) {
    toast('备份里没有工程');
    return;
  }
  await importProjectCopies(
    archive.projects.map((item) => ({ name: item.name, label: item.name, bytes: item.bytes })),
    { title: '备份导入结果', sourceLabel: '备份', sourceKind: ' ZIP' },
    copyImportDeps()
  );
}

export async function importFolderFiles(items) {
  let normalized;
  try {
    normalized = normalizeFolderItems(items);
  } catch (e) {
    toast(`无法导入文件夹：${e.message || e}`);
    return;
  }
  if (!normalized.length) {
    toast('文件夹里没有可导入的 .pxproj 工程');
    return;
  }
  closeImportDialogs();
  await importProjectCopies(
    normalized.map((item) => ({ name: item.name, label: item.path || item.name, bytes: item.bytes })),
    { title: '文件夹导入结果', sourceLabel: '文件夹', sourceKind: '文件夹' },
    copyImportDeps()
  );
}

export async function exportProject() {
  if (!state.session) return;
  // Android's document picker will not hand back an unknown ".pxproj" MIME
  // (tapping the file returns nothing), but it does return ".zip". Export the
  // same ZIP bytes with a ".pxproj.zip" name there; the importer strips the
  // suffix and restores the project name.
  const android = /Android/i.test(navigator.userAgent);
  const name = android ? `${currentName()}.pxproj.zip` : `${currentName()}.pxproj`;
  try {
    if (!(await download(state.session.to_bytes(), name, 'application/octet-stream'))) return;
    toast(android ? '已导出工程（.pxproj.zip）' : '已导出 .pxproj');
  } catch (e) {
    toast(`导出失败：${e.message || e}`);
  }
}

const EXPORT_PREFS_KEY = PREF_KEYS.exportPrefs;

function loadExportPrefs() {
  try {
    const saved = getJSON(EXPORT_PREFS_KEY, null);
    return saved && typeof saved === 'object' ? saved : {};
  } catch {
    return {};
  }
}

function saveExportPrefs() {
  try {
    setJSON(EXPORT_PREFS_KEY, {
      format: $('#export-format').value,
      scale: $('#export-scale').value,
      range: $('#export-range').value,
      background: $('#export-background').value,
      loop: $('#export-loop').checked,
      columns: $('#export-columns').value,
      spacing: $('#export-spacing').value,
      margin: $('#export-margin').value,
      sheetPreset: $('#export-sheet-preset').value,
      padding: $('#export-padding').value,
      extrude: $('#export-extrude').value,
      template: $('#export-template').value,
      preset: $('#export-preset').value,
      metadata: $('#export-metadata').checked,
      watermark: $('#export-watermark').checked,
      watermarkKind: $('#export-watermark-kind').value,
      watermarkPos: $('#export-watermark-pos').value,
      watermarkOpacity: $('#export-watermark-opacity').value,
      trace: $('#export-trace').checked,
      package: $('#export-package').checked,
    });
  } catch {
    // A full/blocked store only loses remembered preferences.
  }
}

/** Frame indices in document order for the dialog's range choice. */
function exportIndices() {
  if (!state.session) return [ui.frame];
  const frames = JSON.parse(state.session.frames_json());
  let tags = [];
  try {
    tags = JSON.parse(state.session.tags_json());
  } catch {
    tags = [];
  }
  return exportFrameIndices({
    frames,
    tags,
    range: $('#export-range').value,
    activeFrame: ui.frame,
    tagId: $('#export-tag').value,
  });
}

function refreshExportTags() {
  const select = $('#export-tag');
  const previous = select.value;
  select.textContent = '';
  let tags = [];
  try {
    tags = JSON.parse(state.session?.tags_json?.() || '[]');
  } catch {
    tags = [];
  }
  const none = document.createElement('option');
  none.value = '';
  none.textContent = tags.length ? '选择标签' : '没有标签';
  none.disabled = true;
  select.appendChild(none);
  for (const tag of tags) {
    const option = document.createElement('option');
    option.value = tag.id;
    option.textContent = `${tag.name} (${tag.from}–${tag.to})`;
    select.appendChild(option);
  }
  select.value = tags.some((tag) => tag.id === previous)
    ? previous
    : (tags[0]?.id || '');
}

function updateExportInfo() {
  if (!state.session) return;
  const format = $('#export-format').value;
  const scale = Number($('#export-scale').value) || 1;
  const indices = format === 'png' ? [ui.frame] : exportIndices();
  const count = indices.length;
  let width = state.cw * scale;
  let height = state.ch * scale;
  if (format === 'sheet') {
    const size = spriteSheetSize({
      width: state.cw,
      height: state.ch,
      count,
      scale,
      columns: $('#export-columns').value,
      spacing: $('#export-spacing').value,
      margin: $('#export-margin').value,
      padding: $('#export-padding').value,
    });
    width = size.width;
    height = size.height;
  }
  let note = '';
  if (format === 'gif') note = ' · GIF 仅有 1-bit 透明与 256 色，半透明/多色会降级';
  if (format === 'apng') note = ' · APNG 保留 alpha';
  if (format === 'sheet') {
    note = ' · PNG + JSON';
    const sheetError = spriteSheetError({
      count,
      padding: $('#export-padding').value,
      extrude: $('#export-extrude').value,
      template: $('#export-template').value,
    });
    if (sheetError) note += ` · ${sheetError}`;
  }
  $('#export-info').textContent = `${format === 'png' ? '当前帧' : `${count} 帧`} · ${width}×${height}${note}`;
}

let exportTraceId = '';

function syncExportTraceUi() {
  const on = $('#export-trace')?.checked;
  const id = $('#export-trace-id');
  if (id) id.textContent = exportTraceId || '—';
  const row = $('#export-trace-recipient-row');
  if (row) row.hidden = !on;
  const hint = $('#export-trace-hint');
  if (hint) hint.hidden = !on;
}

export function regenerateExportTrace() {
  exportTraceId = newTraceId();
  syncExportTraceUi();
  return exportTraceId;
}

function updateExportAuthorHint() {
  const hint = $('#export-watermark-hint');
  if (!hint) return;
  const profile = loadAuthor();
  const has = Boolean(profile.name || profile.signature);
  hint.textContent = has
    ? `署名：${profile.signature ? '签名图' : '文字'} · ${profile.name || '未命名'}；可在设置 → 作者修改。`
    : '还没有作者档案：去设置 → 作者填写显示名或签名图，否则本次不添加署名。';
}

export function applyExportPreset(preset) {
  const choice = EXPORT_PRESETS[preset];
  if (!choice) return;
  $('#export-watermark').checked = choice.watermark;
  $('#export-metadata').checked = choice.metadata;
  $('#export-trace').checked = choice.trace;
  $('#export-package').checked = choice.package;
  if (choice.trace) {
    $('#export-background').value = 'transparent';
    if (!exportTraceId) exportTraceId = newTraceId();
  }
  syncExportFields();
}

export function applySheetPreset(preset) {
  const choice = Object.hasOwn(SHEET_PRESETS, preset) ? preset : 'generic';
  const defaults = sheetPresetDefaults(choice);
  $('#export-sheet-preset').value = choice;
  $('#export-padding').value = String(defaults.padding);
  $('#export-extrude').value = String(defaults.extrude);
  $('#export-template').value = defaults.template;
  syncExportFields();
}

export function syncExportFields() {
  const format = $('#export-format').value;
  const isPng = format === 'png';
  const isSheet = format === 'sheet';
  $('#export-range-row').hidden = isPng;
  $('#export-tag-field').hidden = isPng || $('#export-range').value !== 'tag';
  $('#export-loop-field').hidden = isPng || isSheet;
  $('#export-sheet-row').hidden = !isSheet;
  $('#export-sheet-layout-row').hidden = !isSheet;
  $('#export-template-row').hidden = !isSheet;
  const sheetHint = $('#export-sheet-hint');
  sheetHint.hidden = !isSheet;
  if (isSheet) {
    sheetHint.textContent = sheetPresetDefaults($('#export-sheet-preset').value).hint;
  }
  updateExportInfo();
  updateExportAuthorHint();
  syncExportTraceUi();
  const opacity = $('#export-watermark-opacity');
  const opacityValue = $('#export-watermark-opacity-value');
  if (opacity && opacityValue) opacityValue.textContent = `${opacity.value}%`;
}

export function openExportDialog() {
  if (!state.session) return;
  const prefs = loadExportPrefs();
  if (EXPORT_FORMATS.includes(prefs.format)) $('#export-format').value = prefs.format;
  if (['1', '2', '4', '8'].includes(String(prefs.scale))) $('#export-scale').value = String(prefs.scale);
  if (EXPORT_RANGES.includes(prefs.range)) $('#export-range').value = prefs.range;
  if (['document', 'transparent'].includes(prefs.background)) {
    $('#export-background').value = prefs.background;
  }
  $('#export-loop').checked = prefs.loop !== false;
  if (Object.keys(EXPORT_PRESETS).includes(prefs.preset)) {
    $('#export-preset').value = prefs.preset;
  }
  $('#export-metadata').checked = prefs.metadata !== false;
  $('#export-watermark').checked = prefs.watermark !== false;
  if (['auto', 'stamp', 'text'].includes(prefs.watermarkKind)) {
    $('#export-watermark-kind').value = prefs.watermarkKind;
  }
  if (['br', 'bl', 'tr', 'tl'].includes(prefs.watermarkPos)) {
    $('#export-watermark-pos').value = prefs.watermarkPos;
  }
  if (prefs.watermarkOpacity !== undefined) {
    $('#export-watermark-opacity').value = String(prefs.watermarkOpacity);
  }
  $('#export-trace').checked = prefs.trace === true;
  $('#export-package').checked = typeof prefs.package === 'boolean'
    ? prefs.package
    : Boolean(EXPORT_PRESETS[$('#export-preset').value]?.package);
  exportTraceId = newTraceId();
  $('#export-trace-recipient').value = '';
  for (const [id, key] of [
    ['#export-columns', 'columns'],
    ['#export-spacing', 'spacing'],
    ['#export-margin', 'margin'],
    ['#export-padding', 'padding'],
    ['#export-extrude', 'extrude'],
    ['#export-template', 'template'],
  ]) {
    if (prefs[key] !== undefined && prefs[key] !== null) {
      $(id).value = String(prefs[key]);
    }
  }
  const sheetPreset = Object.hasOwn(SHEET_PRESETS, prefs.sheetPreset)
    ? prefs.sheetPreset
    : 'generic';
  $('#export-sheet-preset').value = sheetPreset;
  const sheetDefaults = sheetPresetDefaults(sheetPreset);
  if (prefs.padding === undefined || prefs.padding === null) {
    $('#export-padding').value = String(sheetDefaults.padding);
  }
  if (prefs.extrude === undefined || prefs.extrude === null) {
    $('#export-extrude').value = String(sheetDefaults.extrude);
  }
  if (prefs.template === undefined || prefs.template === null) {
    $('#export-template').value = sheetDefaults.template;
  }
  refreshExportTags();
  $('#export-name').value = currentName();
  syncExportFields();
  $('#export-dialog').hidden = false;
  $('#export-format').focus();
}

export function closeExportDialog() {
  $('#export-dialog').hidden = true;
}

export async function runExport() {
  if (!state.session) return;
  saveExportPrefs();
  const format = $('#export-format').value;
  const scale = Number($('#export-scale').value);
  const background = $('#export-background').value === 'document';
  const base = safeBaseName($('#export-name').value, currentName());
  const packageIt = $('#export-package').checked;
  const presetKey = Object.hasOwn(EXPORT_PRESETS, $('#export-preset').value)
    ? $('#export-preset').value
    : 'deliver';
  const exportedAt = Date.now();
  const indices = format === 'png' ? [ui.frame] : exportIndices();
  if (format !== 'png' && !indices.length) {
    toast('没有可导出的帧');
    return;
  }
  if (format === 'sheet') {
    const sheetError = spriteSheetError({
      count: indices.length,
      padding: $('#export-padding').value,
      extrude: $('#export-extrude').value,
      template: $('#export-template').value,
    });
    if (sheetError) {
      toast(sheetError);
      return;
    }
  }
  let overlaySet = false;
  let metadataSet = false;
  let traceSet = false;
  const traceOn = $('#export-trace').checked;
  if (traceOn) {
    const traceError = exportTraceError({ traceOn, format, backgroundDocument: background });
    if (traceError) {
      toast(traceError);
      return;
    }
    if (!exportTraceId) exportTraceId = newTraceId();
  }
  try {
    const profile = loadAuthor();
    const hasIdentity = Boolean(
      profile.name || profile.handle || profile.homepage || profile.signature
      || profile.copyright || profile.license
    );
    // Capture the editable project before temporary export state is applied;
    // the archive must represent the current in-memory document.
    let projectMeta = null;
    let projectBytes = null;
    if (packageIt) {
      const doc = activeDoc();
      if (!doc) {
        toast('没有可打包的工程');
        return;
      }
      if (!doc.projectId) doc.projectId = newProjectId();
      const projectFrames = JSON.parse(state.session.frames_json());
      projectBytes = serializeDocForSave(doc).bytes;
      projectMeta = {
        id: doc.projectId,
        name: currentName(),
        width: state.cw,
        height: state.ch,
        frameCount: projectFrames.length,
        file: `${base}.pxproj`,
      };
    }
    const overlayPixels = state.cw * scale * state.ch * scale;
    if (hasIdentity && $('#export-watermark').checked
      && overlayPixels > 2048 * 2048) {
      toast('图像超过 2048×2048 像素，本次不添加可见署名');
    } else if (hasIdentity && $('#export-watermark').checked) {
      const overlay = await buildWatermarkOverlay(profile, {
        width: state.cw * scale,
        height: state.ch * scale,
        kind: $('#export-watermark-kind').value,
        position: $('#export-watermark-pos').value,
        opacity: Number($('#export-watermark-opacity').value) / 100,
      });
      if (overlay) {
        state.session.set_export_watermark(overlay.width, overlay.height, overlay.data);
        overlaySet = true;
      }
    }
    if ((hasIdentity && $('#export-metadata').checked) || traceOn) {
      const metadata = authorMetadata(profile);
      if (traceOn) metadata.exportId = exportTraceId;
      state.session.set_export_metadata(JSON.stringify(metadata));
      metadataSet = true;
    }
    if (traceOn) {
      state.session.set_export_trace_id(exportTraceId);
      traceSet = true;
    }
    const outputs = [];
    let exportedFile = '';
    let sheetInfo = null;
    if (format === 'png') {
      const bytes = state.session.export_png_ex(ui.frame, scale, background);
      const [name] = exportFileNames('png', base, scale);
      exportedFile = name;
      outputs.push({ name, bytes, kind: 'image', mime: 'image/png' });
    } else if (format === 'gif' || format === 'apng') {
      const options = {
        frames: indices,
        scale,
        background,
        loop_play: $('#export-loop').checked,
      };
      const bytes = format === 'gif'
        ? state.session.export_animation_gif(JSON.stringify(options))
        : state.session.export_animation_apng(JSON.stringify(options));
      const [name] = exportFileNames(format, base);
      exportedFile = name;
      outputs.push({
        name,
        bytes,
        kind: 'image',
        mime: format === 'gif' ? 'image/gif' : 'image/apng',
      });
    } else {
      const preset = $('#export-sheet-preset').value;
      const sheetPreset = Object.hasOwn(SHEET_PRESETS, preset) ? preset : 'generic';
      const [sheetPngFile, sheetJsonFile] = exportFileNames('sheet', base);
      const options = {
        frames: indices,
        scale,
        background,
        preset: sheetPreset,
        columns: Math.max(1, Math.floor(Number($('#export-columns').value) || 1)),
        spacing: Math.max(0, Math.floor(Number($('#export-spacing').value) || 0)),
        margin: Math.max(0, Math.floor(Number($('#export-margin').value) || 0)),
        padding: Math.max(0, Math.floor(Number($('#export-padding').value) || 0)),
        extrude: Math.max(0, Math.floor(Number($('#export-extrude').value) || 0)),
        name: base,
        image: sheetPngFile,
        template: $('#export-template').value.trim() || '{name}_{index}',
      };
      const png = state.session.export_sprite_sheet_png(JSON.stringify(options));
      // The wasm JSON export returns a string; package bytes and hashes need
      // the encoded UTF-8 bytes (the single-file path lets saveBytes encode it).
      const json = new TextEncoder().encode(
        state.session.export_sprite_sheet_json(JSON.stringify(options))
      );
      exportedFile = sheetPngFile;
      outputs.push({ name: sheetPngFile, bytes: png, kind: 'sheet', mime: 'image/png' });
      outputs.push({ name: sheetJsonFile, bytes: json, kind: 'sheet-metadata', mime: 'application/json' });
      sheetInfo = {
        preset: sheetPreset,
        columns: options.columns,
        spacing: options.spacing,
        margin: options.margin,
        padding: options.padding,
        extrude: options.extrude,
        template: options.template,
      };
    }
    if (packageIt) {
      const projectFile = projectMeta.file;
      const payload = [
        { name: projectFile, bytes: projectBytes, kind: 'project' },
        ...outputs.map((item) => ({ name: item.name, bytes: item.bytes, kind: item.kind })),
      ];
      const licenseBytes = new TextEncoder().encode(buildDeliveryLicense({
        projectName: projectMeta.name,
        author: profile,
        exportedAt,
      }));
      const licenseFile = { name: 'LICENSE.txt', bytes: licenseBytes, kind: 'license' };
      const readmeText = buildDeliveryReadme({
        projectName: projectMeta.name,
        exportedAt,
        preset: presetKey,
        author: profile,
        files: [...payload, licenseFile, { name: 'README.md', kind: 'readme' }]
          .map((item) => ({ name: item.name, kind: item.kind })),
        traceOn,
        traceId: traceOn ? exportTraceId : '',
      });
      const readmeBytes = new TextEncoder().encode(readmeText);
      const readmeFile = { name: 'README.md', bytes: readmeBytes, kind: 'readme' };
      const hashed = [];
      for (const item of [...payload, licenseFile, readmeFile]) {
        hashed.push({
          name: item.name,
          kind: item.kind,
          bytes: item.bytes.byteLength,
          sha256: await hashBytes(item.bytes),
        });
      }
      const manifest = buildDeliveryManifest({
        exportedAt,
        project: projectMeta,
        author: profile,
        exportInfo: {
          format,
          preset: presetKey,
          scale,
          range: format === 'png' ? 'current' : $('#export-range').value,
          background: background ? 'document' : 'transparent',
          frameCount: indices.length,
          frames: indices,
          loop: (format === 'gif' || format === 'apng') ? $('#export-loop').checked : undefined,
          sheet: sheetInfo || undefined,
          metadata: metadataSet,
          watermark: overlaySet,
          trace: traceSet,
          traceId: traceOn ? exportTraceId : '',
        },
        files: hashed,
      });
      const manifestBytes = new TextEncoder().encode(`${JSON.stringify(manifest, null, 2)}\n`);
      const packageName = deliveryPackageName(base);
      const packageEntries = [
        { name: projectFile, data: projectBytes },
        ...outputs.map((item) => ({ name: item.name, data: item.bytes })),
        { name: 'LICENSE.txt', data: licenseBytes },
        { name: 'README.md', data: readmeBytes },
        { name: 'manifest.json', data: manifestBytes },
      ];
      const zip = storeZip(packageEntries);
      if (!(await download(zip, packageName, 'application/zip'))) return;
      exportedFile = packageName;
      toast(`已导出交付档案 ZIP（${packageEntries.length} 个文件）`);
    } else if (format === 'png') {
      if (!(await download(outputs[0].bytes, outputs[0].name, 'image/png'))) return;
      toast(`已导出 PNG（${scale}×）`);
    } else if (format === 'gif' || format === 'apng') {
      if (!(await download(outputs[0].bytes, outputs[0].name, outputs[0].mime))) return;
      toast(format === 'gif'
        ? '已导出 GIF（半透明/超过 256 色可能降级）'
        : '已导出 APNG');
    } else {
      if (!(await download(outputs[0].bytes, outputs[0].name, 'image/png'))) return;
      let jsonSaved = false;
      let jsonError = null;
      try {
        jsonSaved = await download(outputs[1].bytes, outputs[1].name, 'application/json');
      } catch (e) {
        jsonError = e;
      }
      if (jsonSaved) toast('已导出精灵表 PNG + JSON');
      else if (jsonError) toast(`PNG 已导出，JSON 保存失败：${jsonError.message || jsonError}`);
      else toast('已导出精灵表 PNG；未保存 JSON');
    }
    if (traceOn) {
      appendTraceEntry({
        id: exportTraceId,
        projectId: activeDoc()?.projectId || null,
        projectName: currentName(),
        file: exportedFile,
        recipient: $('#export-trace-recipient').value,
      });
      exportTraceId = newTraceId();
    }
    closeExportDialog();
  } catch (e) {
    toast(`导出失败：${e.message || e}`);
  } finally {
    if (overlaySet) state.session.clear_export_watermark();
    if (metadataSet) state.session.clear_export_metadata();
    if (traceSet) state.session.clear_export_trace_id();
  }
}

/** One ZIP with every local `.pxproj` plus a manifest. */
export async function backupAllProjects() {
  if (!state.session) return;
  if (!(await autosave())) {
    toast('保存失败，已取消备份');
    return;
  }
  let projects;
  try {
    projects = await store.listProjects();
  } catch (e) {
    toast(`读取本地工程失败：${e.message || e}`);
    return;
  }
  const entries = [];
  const manifest = [];
  const used = new Set();
  for (const record of projects) {
    let full;
    try {
      full = await store.loadProject(record.id);
    } catch {
      continue;
    }
    if (!full) continue;
    let file = `${safeBaseName(record.name, 'project')}.pxproj`;
    if (used.has(file)) file = `${safeBaseName(record.name, 'project')}-${record.id}.pxproj`;
    used.add(file);
    entries.push({ name: file, data: full.bytes });
    manifest.push({
      id: record.id,
      name: record.name,
      file,
      updatedAt: record.updatedAt,
    });
  }
  const encoder = new TextEncoder();
  entries.push({
    name: 'backup.json',
    data: encoder.encode(JSON.stringify({
      format: BACKUP_FORMAT,
      kind: BACKUP_KIND,
      version: BACKUP_VERSION,
      exportedAt: Date.now(),
      projects: manifest,
    }, null, 2)),
  });
  const stamp = new Date().toISOString().slice(0, 10);
  try {
    if (!(await download(storeZip(entries), `pixweft-backup-${stamp}.zip`, 'application/zip'))) return;
    toast(`已备份 ${manifest.length} 个工程`);
  } catch (e) {
    toast(`备份失败：${e.message || e}`);
  }
}

/** Import a PNG as a new layer above the selected row. */
export async function importPngAsLayer(file) {
  if (!file || !state.session) return;
  if (file.size > 8 * 1024 * 1024) {
    toast('PNG 过大（超过 8 MiB）');
    return;
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!isPngBytes(bytes)) {
    toast('不是有效的 PNG');
    return;
  }
  const name = file.name.replace(/\.png$/i, '') || 'PNG 图层';
  try {
    const layerId = state.session.import_png_as_layer(layerIndex(), ui.frame, bytes, name);
    ui.layerId = layerId;
    afterEdit(true);
    toast(`已导入 PNG 图层：${name}`);
  } catch (e) {
    toast(`导入图层失败：${e.message || e}`);
  }
}

export async function exportPngFlow() {
  openExportDialog();
}

setEditHandler(afterEdit);
