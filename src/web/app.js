// Pixweft web shell — wiring and boot.
//
// All editing goes through the wasm Session. Rendering lives in render.js,
// chrome in chrome.js, file flows in persistence.js and input in input.js;
// this file only connects DOM events and boots the session.

import init from './pkg/pixel_wasm.js';
import { initModalFocus } from './modal.js';
import { initDesktop, isDesktop, pickFolderFiles, saveBytes } from './desktop.js';
import { readFolderEntries } from './folder-import.js';
import { handSide, initLayout, layoutMode, placeBeside, setHand } from './layout.js';
import {
  applyTheme,
  customIdOf,
  initTheme,
  isCustomMode,
  isHighContrastRemoved,
  previewTheme,
  resolvedTheme,
  setHighContrastRemoved,
  themeMode,
} from './theme.js';
import { PREF_KEYS, getJSON, setJSON } from './prefs.js';
import {
  compareVersions,
  fetchRepoIndex,
  fetchRepoPreview,
  fetchRepoTheme,
} from './theme-repo.js';
import {
  BASE_LABELS,
  THEME_GROUPS,
  contrastFailures,
  contrastRows,
  createThemeFrom,
  newThemeId,
  normalizeColor,
  parseColor,
  readBuiltinTheme,
  serializeTheme,
  swatchesFor,
  themeDetailText,
  themeFileName,
  themeMetaText,
  toHex,
  validateTheme,
  withAlpha,
} from './themes.js';
import { state, ui, BUILD, DEBUG, LAST_PROJECT_KEY, layerIndex } from './state.js';
import { $, playPageEnter } from './dom.js';
import * as store from './storage.js';
import { hexToRgba, rgbaToPacked, packedToRgba, rgbaToHex } from './color.js';
import {
  toast,
  updateSaveStatus,
  updateStatus,
  setMoreOpen,
  setPanelsOpen,
  togglePanels,
  setDocHandlers,
  hideSaveNotice,
  narrowScreen,
  setForeground,
  setBackground,
  updateColorEditor,
  closeColorPopover,
  toggleColorPopover,
  closeToolPopover,
  toggleToolPopover,
  toolHasOptions,
  rememberCurrentColor,
  setActiveColor,
  setColorHue,
  setColorAlpha,
  setColorSv,
  setColorRgb,
  setColorHex,
  loadRecentColors,
  swapColors,
  resetColors,
  setTool,
  setBrush,
  setBrushShape,
  setBrushOpacity,
  setEraserStrength,
  setPixelPerfect,
  resetBrushOptions,
  setFillTolerance,
  setFillGlobal,
  setFillSampleComposite,
  setSampleCurrentLayer,
  updateContextBar,
  cycleBrush,
  addFrame,
  removeFrame,
  moveFrame,
  setTimelineOpen,
  initTimelineResize,
  timelineOpen,
  setFrameDuration,
  applyFps,
  togglePlayback,
  toggleLoop,
  toggleOnion,
  loadOnionPrefs,
  syncOnionUI,
  pushOnionConfig,
  toggleOnionPopover,
  closeOnionPopover,
  setOnionPeriod,
  setOnionAlpha,
  setOnionColor,
  setOnionCurrentLayer,
  setOnionWrap,
  syncOnionLayer,
  loadViewPrefs,
  setSymmetry,
  setGrid,
  selectFrame,
  closeTagDialog,
  openTagDialog,
  saveTag,
  deleteTag,
  refreshTimeline,
  refreshTags,
  updateFrameControls,
  batchLinkSelectedCells,
  batchUnlinkSelectedCells,
  batchApplyDuration,
  toggleCellMultiSelect,
  withSessionTransaction,
  refreshLayers,
  currentName,
  showZoomHud,
} from './chrome.js';
import { canvasRect, toPixel, refreshCanvas, renderStats, fitView, draw, zoomAt } from './render.js';
import {
  autosave,
  saveToast,
  setSaveStatus,
  afterEdit,
  newDocument,
  openFile,
  openProjectsDialog,
  openLastProject,
  refreshProjectsList,
  setStartupSessionGate,
  showRecovery,
  exportProject,
  exportPngFlow,
  openExportDialog,
  closeExportDialog,
  runExport,
  syncExportFields,
  applyExportPreset,
  applySheetPreset,
  regenerateExportTrace,
  backupAllProjects,
  importFolderFiles,
  setImportKeepsSettings,
  listLibraryProjects,
  countLibraryProjects,
  applyRemoteToLibrary,
  importRemoteToLibrary,
  importPngAsLayer,
  formatStamp,
  saveDraft,
  loadDraft,
  cancelScheduledSave,
  openBytes,
  importRemoteProject,
  switchDoc,
  closeDoc,
  deleteActiveProject,
  newTab,
  renameActiveDoc,
  closeOtherTabs,
  holdNextSaveForTest,
  duplicateDocument,
} from './persistence.js';
import { activeDoc, mirrorDoc } from './docs.js';
import {
  SIGNATURE_MAX_BYTES,
  clearTraceLedger,
  loadAuthor,
  loadTraceLedger,
  saveAuthor,
} from './author.js';
import {
  init as initSync,
  configStatus,
  getStatus,
  setStatusListener,
  syncNow,
  syncLibrary,
  libraryStatus,
  pullIfRemoteNewer,
  markPulled,
  markSyncStale,
  listRemote,
  fetchRemote,
  hashBytes,
  credentialInfo,
  redactErrorMessage,
  saveCredentials,
  clearCredentials,
} from './sync/index.js';
import { markDirtyProjects, markOpenProjects } from './sync/library.js';
import { isProviderAvailable } from './sync/backends.js';
import {
  wireInput, copySelection, cutSelection, pasteClipboard, deleteSelection, zoomIn, zoomOut,
  resetPointerState,
} from './input.js';
import {
  beginTransform,
  cancelTransform,
  clearSelection,
  commitTransform,
  cropSelection,
  flipSelection,
  invertSelection,
  rotateSelection,
  selectAll,
  syncSelectionFromSession,
} from './selection.js';
import {
  register,
  openCommandPalette,
  setCommandErrorHandler,
  listCommands,
  conflictsList,
  labelForKeys,
} from './commands.js';

function syncProviderSupported(provider) {
  return isProviderAvailable(provider, isDesktop());
}

function configureSyncProviderOptions() {
  const select = $('#sync-provider');
  if (!select) return;
  const desktop = isDesktop();
  for (const option of select.options) {
    if (option.value === 'webdav') {
      option.disabled = !desktop;
      option.hidden = !desktop;
    }
  }
  if (!desktop && select.value === 'webdav') select.value = 'gitee';
}

function syncFormProviderUi(provider, info = null) {
  const kind = provider || 'gitee';
  const webdav = kind === 'webdav';
  const saved = '已保存（留空保持不变）';
  const hasSaved = Boolean(info && info.provider === kind && info.hasToken);
  const repoLabel = $('#sync-repo-label');
  const repoInput = $('#sync-repo');
  if (repoLabel) repoLabel.textContent = webdav ? 'WebDAV 地址' : '仓库';
  if (repoInput) repoInput.placeholder = webdav ? 'https://dav.example.com/path' : 'owner/name';
  const userRow = $('#sync-username-row');
  const passRow = $('#sync-password-row');
  const tokenRow = $('#sync-token-row');
  if (userRow) userRow.hidden = !webdav;
  if (passRow) passRow.hidden = !webdav;
  if (tokenRow) tokenRow.hidden = webdav;
  const userInput = $('#sync-username');
  if (userInput) {
    userInput.value = '';
    userInput.placeholder = hasSaved ? saved : 'WebDAV 用户名';
  }
  const passInput = $('#sync-password');
  if (passInput) {
    passInput.value = '';
    passInput.placeholder = hasSaved ? saved : '密码或应用密码';
  }
  const tokenInput = $('#sync-token');
  if (tokenInput) {
    tokenInput.value = '';
    tokenInput.placeholder = hasSaved ? saved : 'personal access token';
  }
}

function syncStatusText(status = getStatus()) {
  const conf = configStatus();
  const cred = credentialInfo();
  if (cred && !syncProviderSupported(cred.provider)) {
    return '当前网页/PWA 不支持 WebDAV 同步，请在设置中改用 GitHub 或 Gitee';
  }
  if (!conf.configured) return '未配置：填写同步配置，保存后启用';
  if (status.phase === 'syncing') return status.message || '正在同步…';
  if (status.phase === 'error') return `同步失败：${status.message || '未知错误'}`;
  if (status.phase === 'stale') return status.message || '云端已更新，请点击立即同步';
  if (status.phase === 'conflict') return status.message || '存在冲突';
  if (status.phase === 'preview') return status.message || '首次同步需要确认';
  if (status.phase === 'unconfigured') return '未配置：填写同步配置，保存后启用';
  if (status.phase === 'synced' || status.phase === 'pulled') {
    const t = new Date(status.at || Date.now());
    return `已同步 ${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
  }
  return '已启用；保存后自动推送，打开时自动拉取';
}

function updateSyncSettings(status = getStatus()) {
  const el = $('#sync-status');
  if (!el) return;
  el.textContent = syncStatusText(status);
  const card = $('#sync-status-card');
  if (card) {
    const configured = configStatus().configured;
    const bad = ['error', 'stale', 'conflict'].includes(status.phase);
    card.dataset.state = !configured || status.phase === 'unconfigured' ? 'off' : bad ? 'error' : 'ok';
  }
  const home = $('#home-sync');
  if (home) {
    const configured = configStatus().configured;
    const phase = status.phase;
    home.classList.toggle('ok', configured && !['error', 'stale', 'conflict', 'unconfigured'].includes(phase));
    home.classList.toggle('error', configured && ['error', 'stale', 'conflict'].includes(phase));
    const label = syncStatusText(status);
    const info = libraryStatus();
    // The home badge answers "is my library in sync", not just "did the
    // last request fail": the synced count travels with the title.
    const detail = info.configured && info.synced ? ` · 工程库 ${info.synced} 个已同步` : '';
    home.title = label + detail;
    home.setAttribute('aria-label', label + detail);
  }
}

async function applyRemoteDocument(
  remote,
  conflict = false,
  key = null,
  expectedSession = null,
  expectedRevision = null,
  backendId = null
) {
  // The request belongs to one open document. Switching tabs or creating a
  // new document during the network wait must not let the pulled bytes land
  // in a different Session that happens to share a revision number.
  if (expectedSession !== null && state.session !== expectedSession) {
    markSyncStale('已切换到其他文档，请重新同步');
    toast('已切换文档，已取消拉取');
    return false;
  }
  // Even within the same Session, edits during the wait (including those
  // autosave already cleared from `dirty`) are newer than the pulled bytes.
  if (
    expectedRevision !== null &&
    state.session &&
    state.session.revision() !== expectedRevision
  ) {
    markSyncStale('本地已变化，请重新同步');
    toast('本地已有新改动，已取消拉取；请重新同步');
    return false;
  }
  const previousId = ui.projectId;
  const prevUpdatedAt = state.recordUpdatedAt;
  const name = currentName();
  // A v5 pulled file's id is authoritative (device convergence); only a
  // pre-v5 file without one keeps the local identity.
  if (!(await openBytes(remote.bytes, name, { mode: 'replace', keepIdentity: true }))) {
    markSyncStale('未能应用云端版本，请重新同步');
    return false;
  }
  const doc = activeDoc();
  // After a re-key the old record timestamp does not describe this id.
  doc.recordUpdatedAt = doc.projectId === previousId ? prevUpdatedAt : null;
  doc.dirty = true;
  mirrorDoc(doc);
  ui.dirty = true;
  const ok = await autosave(true);
  if (ok) {
    markPulled(
      doc.projectId,
      currentName(),
      key,
      remote.sha,
      remote.hash,
      undefined,
      conflict ? 'conflict' : 'synced',
      backendId
    );
  }
  return ok;
}

async function manualSync() {
  if (!state.session) return;
  if (!configStatus().configured) {
    toast('先在设置里完成同步配置');
    return;
  }
  try {
    const expectedSession = state.session;
    const expectedRevision = state.session.revision();
    const doc = activeDoc();
    const dirty = Boolean(doc?.dirty || state.saveStatus?.status === 'saving');
    const out = await syncNow({
      projectId: doc?.projectId,
      name: currentName(),
      bytes: state.session.to_bytes(),
      dirty,
    });
    if (out.action === 'deferred') {
      toast('本地有未保存改动，请先保存或稍后再同步');
    } else if (out.action === 'pull') {
      const ok = await applyRemoteDocument(
        out.remote,
        out.conflict,
        out.key,
        expectedSession,
        expectedRevision,
        out.backendId || null
      );
      if (ok) {
        toast(out.conflict ? '已载入云端版本；本地改动已另存冲突副本' : '已拉取云端版本');
      }
    } else if (out.action === 'created') {
      toast('已上传到云端');
    } else if (out.action === 'pushed') {
      toast('已同步到云端');
    } else if (out.action === 'adopted') {
      toast('已与云端对齐');
    } else if (out.action === 'none') {
      toast('已是最新');
    } else if (out.action === 'disabled') {
      toast('同步未配置');
    } else if (out.action === 'stale') {
      toast('云端有更新，请重试同步');
    }
  } catch (e) {
    toast(`同步失败：${e.message || e}`);
  }
  updateSyncSettings();
}

/**
 * The import starts on the settings page, so it ends there too: after a file
 * or folder import the user stays on 导入与存储 instead of being dropped into
 * the editor with the new tab.
 */
function returnToSettingsStorage() {
  const dialog = $('#settings-dialog');
  // A closed settings page stays closed: the import must not drag the user
  // back into a dialog they left on purpose.
  if (!dialog || dialog.hidden) return;
  selectSettingsCategory('storage', true);
}

/** Run an import that was started from the settings page and come back. */
async function runSettingsImport(action) {
  setImportKeepsSettings(true);
  try {
    await action();
  } finally {
    setImportKeepsSettings(false);
    returnToSettingsStorage();
  }
}

/**
 * Every open tab can carry unsaved changes, not only the active one.
 *
 * The library sync has to skip a project whose tab still holds pending
 * edits: its stored bytes are older than the canvas, so uploading them
 * would publish stale work and a pull would overwrite the tab. A tab stays
 * dirty until its write lands, so a project being saved is skipped too.
 */
function markOpenProjectDirty(projects) {
  markDirtyProjects(projects, state.docs);
  // A background tab still holds the older canvas: a pulled cloud version
  // must not replace its local record until that tab is closed.
  markOpenProjects(projects, state.docs, state.activeDocId);
}

/** Rows of the first-sync preview: what would be written to the cloud. */
function renderSyncPreview(items) {
  const box = $('#sync-preview');
  const list = $('#sync-preview-list');
  if (!box || !list) return;
  list.replaceChildren();
  for (const item of items || []) {
    const row = document.createElement('li');
    row.textContent = `${item.name} · ${item.text}`;
    list.appendChild(row);
  }
  box.hidden = false;
}

function hideSyncPreview() {
  const box = $('#sync-preview');
  if (box) box.hidden = true;
}

/** Library level status for the settings page: counts and last run. */
async function refreshLibraryStatus() {
  const statusEl = $('#sync-library-status');
  const detailEl = $('#sync-library-detail');
  if (!statusEl) return;
  const info = libraryStatus();
  if (!info.configured) {
    statusEl.textContent = '未配置同步后端';
    if (detailEl) detailEl.textContent = '填写同步配置后即可同步整个工程库。';
    return;
  }
  const total = await countLibraryProjects().catch(() => 0);
  statusEl.textContent = `本机 ${total} 个工程 · 已同步 ${info.synced} 个`;
  const summary = info.summary;
  const parts = [];
  if (summary) {
    if (summary.upload) parts.push(`待上传 ${summary.upload}`);
    if (summary.download) parts.push(`待拉取 ${summary.download}`);
    if (summary.import) parts.push(`云端待导入 ${summary.import}`);
    if (summary.conflict) parts.push(`冲突 ${summary.conflict}`);
    if (summary.skip) parts.push(`跳过 ${summary.skip}`);
  }
  const last = info.lastRun && info.lastRun.at ? `上次同步 ${formatStamp(info.lastRun.at)}` : '尚未同步';
  if (detailEl) detailEl.textContent = [last, ...parts].join(' · ');
}

/**
 * Apply what the sync controller decided for the local library.
 * The controller moves bytes; only the shell may write local records.
 */
async function applyLibrarySync(out, { expectedSession, expectedRevision }) {
  const openId = activeDoc()?.projectId || null;
  // A project held by a background tab must not have its local record
  // overwritten: that tab's canvas would stay stale and its next save would
  // push the old bytes back over the cloud copy. The plan is deferred before
  // the network work, so this only catches a tab opened while sync was busy.
  const heldInBackground = new Set(
    state.docs
      .filter((doc) => doc.id !== state.activeDocId && doc.projectId)
      .map((doc) => doc.projectId)
  );
  let imported = 0;
  let updated = 0;
  let conflicted = 0;
  let deferred = 0;
  for (const item of out.applied || []) {
    if (item.kind === 'import') {
      const rec = await importRemoteToLibrary({
        bytes: item.bytes,
        key: item.key,
        sha: item.sha,
        hash: item.hash,
        backendId: out.backendId,
      });
      if (rec) imported += 1;
      continue;
    }
    if (heldInBackground.has(item.projectId)) {
      deferred += 1;
      continue;
    }
    if (item.projectId === openId) {
      const ok = await applyRemoteDocument(
        { bytes: item.bytes, sha: item.sha, hash: item.hash },
        false,
        item.key,
        expectedSession,
        expectedRevision,
        out.backendId
      );
      if (ok) updated += 1;
      continue;
    }
    const ok = await applyRemoteToLibrary({
      projectId: item.projectId,
      name: item.name,
      bytes: item.bytes,
    });
    if (ok) {
      // The local record now matches the remote file: advance the baseline
      // so the next run does not pull the same bytes again.
      markPulled(item.projectId, item.name, item.key, item.sha, item.hash, undefined, 'synced', out.backendId);
      updated += 1;
    }
  }
  for (const item of out.conflicts || []) {
    // The open document resolves the conflict the established way: the local
    // version is already uploaded as a conflict copy, the cloud version is
    // loaded. Closed projects keep their local bytes until they are opened.
    // A background tab keeps its own canvas instead of loading the cloud copy.
    if (heldInBackground.has(item.projectId)) {
      conflicted += 1;
      continue;
    }
    if (item.projectId === openId && item.bytes) {
      const ok = await applyRemoteDocument(
        { bytes: item.bytes, sha: item.sha, hash: item.hash },
        true,
        item.key,
        expectedSession,
        expectedRevision,
        out.backendId
      );
      if (ok) conflicted += 1;
      continue;
    }
    conflicted += 1;
  }
  return { imported, updated, conflicted, deferred };
}

/**
 * Sync the whole project library against the active backend.
 * The shell lists the local records, the controller plans and moves bytes,
 * and the shell applies what has to land in the local library.
 */
async function syncAllProjects({ confirm = false } = {}) {
  if (!configStatus().configured) {
    toast('先在设置里完成同步配置');
    return;
  }
  const button = $('#sync-all');
  if (button) button.disabled = true;
  const expectedSession = state.session;
  const expectedRevision = state.session ? state.session.revision() : null;
  try {
    const projects = await listLibraryProjects();
    markOpenProjectDirty(projects);
    const out = await syncLibrary({ projects, confirm });
    if (out.action === 'preview') {
      renderSyncPreview(out.preview);
      toast('首次同步需要确认');
      return;
    }
    if (out.action === 'disabled') {
      toast('同步未配置');
      return;
    }
    hideSyncPreview();
    const applied = await applyLibrarySync(out, { expectedSession, expectedRevision });
    if (applied.imported || applied.updated || applied.conflicted) {
      // Home may still be on screen behind the settings dialog; refresh the
      // gallery in place so an imported project shows up right away.
      await refreshProjectsList();
    }
    const parts = [];
    if (out.uploaded.length) parts.push(`上传 ${out.uploaded.length}`);
    if (applied.updated) parts.push(`拉取 ${applied.updated}`);
    if (applied.imported) parts.push(`导入 ${applied.imported}`);
    if (applied.conflicted) parts.push(`冲突 ${applied.conflicted}`);
    const skippedTotal = out.skipped.length + applied.deferred;
    if (skippedTotal) {
      const held = out.skipped.filter((row) => row.code === 'open-in-background').length + applied.deferred;
      parts.push(held
        ? `跳过 ${skippedTotal}（${held} 个在后台标签打开，关闭后再同步）`
        : `跳过 ${skippedTotal}`);
    }
    toast(parts.length ? `同步完成：${parts.join(' · ')}` : '工程库已是最新');
  } catch (e) {
    toast(`同步失败：${e.message || e}`);
  } finally {
    if (button) button.disabled = false;
    await refreshLibraryStatus();
    updateSyncSettings();
  }
}

function formatSize(bytes) {
  if (!bytes) return '0 B';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function setCloudMessage(box, text) {
  const p = document.createElement('p');
  p.className = 'cloud-state';
  p.textContent = text;
  box.replaceChildren(p);
}

function updateCloudHint() {
  const box = $('#cloud-list');
  if (!box) return;
  setCloudMessage(box, configStatus().configured
    ? '点击「刷新列表」读取云端工程'
    : '未配置时不可用');
}

async function refreshCloudList() {
  const box = $('#cloud-list');
  if (!box) return;
  if (!configStatus().configured) {
    setCloudMessage(box, '未配置时不可用');
    return;
  }
  const button = $('#cloud-refresh');
  if (button) button.disabled = true;
  try {
    await loadCloudList();
  } catch (e) {
    toast(`读取云端列表失败：${e.message || e}`);
  } finally {
    if (button) button.disabled = false;
  }
}

async function loadCloudList() {
  const box = $('#cloud-list');
  if (!box) return;
  setCloudMessage(box, '正在读取云端列表…');
  const out = await listRemote();
  if (!out.ok) {
    setCloudMessage(box, out.message || '读取云端列表失败');
    return;
  }
  if (!out.files.length) {
    setCloudMessage(box, '云端暂无工程');
    return;
  }
  box.replaceChildren();
  for (const file of out.files) {
    const row = document.createElement('div');
    row.className = 'cloud-row';

    const key = document.createElement('span');
    key.className = 'cloud-key';
    key.textContent = file.key.length > 24
      ? `${file.key.slice(0, 12)}…${file.key.slice(-8)}`
      : file.key;
    key.title = file.key;

    const meta = document.createElement('span');
    meta.className = 'cloud-meta';
    meta.textContent = formatSize(file.size || 0);

    const open = document.createElement('button');
    open.type = 'button';
    open.textContent = '导入';
    open.addEventListener('click', async () => {
      open.disabled = true;
      open.textContent = '…';
      try {
        const pulled = await fetchRemote(file.key);
        if (!pulled.ok) {
          toast(`下载失败：${pulled.message || '未知错误'}`);
          return;
        }
        const before = state.docs.length;
        const doc = await importRemoteProject({ ...pulled, key: file.key });
        if (!doc) {
          toast('导入失败');
          return;
        }
        $('#settings-dialog').hidden = true;
        toast(state.docs.length > before ? `已导入「${doc.name}」` : `已打开「${doc.name}」`);
        updateSyncSettings();
      } finally {
        open.disabled = false;
        open.textContent = '导入';
      }
    });

    row.append(key, meta, open);
    box.appendChild(row);
  }
}

const SETTINGS_CATS = {
  appearance: '外观',
  sync: '同步 · 私有仓库',
  storage: '导入与存储',
  editor: '编辑',
  author: '作者',
  about: '关于',
  'theme-editor': '编辑主题',
};

function selectSettingsCategory(cat, detail = true, { focus = true } = {}) {
  const shell = $('#settings-shell');
  const title = $('#settings-title');
  const back = $('#settings-back');
  const editing = cat === 'theme-editor';
  const wasOpenDetail = shell.classList.contains('cat-open');
  const prevPanel = document.querySelector('[data-settings-panel].on')?.dataset.settingsPanel;
  // Leaving the editor by any route drops the live preview back to the saved
  // theme before the new category paints.
  if (shell.classList.contains('theme-editing') && !editing && themeDraft) {
    void cancelThemeEditor({ navigate: false, notify: true });
  }
  document.querySelectorAll('[data-settings-cat]').forEach((b) => {
    b.classList.toggle('on', b.dataset.settingsCat === (editing ? 'appearance' : cat));
  });
  document.querySelectorAll('[data-settings-panel]').forEach((p) => {
    p.classList.toggle('on', p.dataset.settingsPanel === cat);
  });
  if (cat === 'appearance' && repoState.status === 'idle') void loadThemeRepository();
  const touch = narrowScreen();
  const openDetail = touch && detail;
  // Narrow subpages already open: swap the panel with a crossfade; root <->
  // subpage keeps the 320ms push without stacking the panel entry on top.
  shell.classList.toggle('cat-open', openDetail);
  if (touch && wasOpenDetail && openDetail && prevPanel && prevPanel !== cat) shell.classList.add('settings-swap');
  else shell.classList.remove('settings-swap');
  shell.classList.toggle('theme-editing', editing);
  title.textContent = editing ? '编辑主题' : (openDetail ? (SETTINGS_CATS[cat] || '设置') : '设置');
  back.hidden = !(openDetail || editing);
  // Keep the off-screen page out of the tab order on the mobile push layout.
  const content = $('.settings-content');
  const nav = $('.settings-nav');
  if (touch) {
    content.inert = !openDetail;
    nav.inert = openDetail;
  } else {
    content.inert = false;
    nav.inert = false;
  }
  if (!openDetail && touch) {
    document.querySelectorAll('[data-settings-cat]').forEach((b) => b.classList.remove('on'));
  }
  // On narrow screens a back press keeps the outgoing page still while it
  // slides away; the next open resets the scroll instead.
  if (focus && (openDetail || !touch)) {
    const scroller = $('.settings-content');
    if (scroller) scroller.scrollTop = 0;
  }
  requestAnimationFrame(() => {
    if (!focus) return;
    if (editing) {
      // Desktop gets the name field (visible focus); mobile focuses the visible
      // back button so the keyboard stays closed and the focus ring is obvious.
      if (touch) back.focus({ preventScroll: true });
      else $('#te-name')?.focus({ preventScroll: true });
    } else if (openDetail) {
      back.focus({ preventScroll: true });
    } else {
      document.querySelector(`[data-settings-cat="${cat}"]`)?.focus({ preventScroll: true });
    }
  });
}

let searchHighlightTimer = 0;

function settingsSearchEntries() {
  const categories = new Map(
    [...document.querySelectorAll('[data-settings-cat]')]
      .map((button) => [button.dataset.settingsCat, button.querySelector('span')?.textContent.trim() || button.dataset.settingsCat])
  );
  const entries = [];
  for (const [cat, label] of categories) {
    const panel = document.querySelector(`[data-settings-panel="${cat}"]`);
    if (!panel) continue;
    const targets = panel.querySelectorAll('.settings-section, .settings-row, .settings-theme button, .repo-theme-row, .settings-actions button, .mini.text');
    targets.forEach((target, index) => {
      const text = target.textContent.replace(/\s+/g, ' ').trim();
      if (!text) return;
      if (!target.dataset.searchTarget) target.dataset.searchTarget = `${cat}-${index}`;
      entries.push({ cat, label, text, target });
    });
  }
  return entries;
}

function runSettingsSearch() {
  const input = $('#settings-search');
  if (!input) return;
  const list = $('#settings-nav-list');
  const results = $('#settings-search-results');
  const query = input.value.trim().toLowerCase();
  if (!query) {
    list.hidden = false;
    results.hidden = true;
    results.textContent = '';
    return;
  }
  list.hidden = true;
  results.hidden = false;
  results.textContent = '';
  const matches = settingsSearchEntries()
    .filter((entry) => entry.text.toLowerCase().includes(query) || entry.label.toLowerCase().includes(query))
    .slice(0, 24);
  if (!matches.length) {
    const empty = document.createElement('p');
    empty.className = 'empty';
    empty.textContent = '没有匹配的设置';
    results.appendChild(empty);
    return;
  }
  for (const entry of matches) {
    const button = document.createElement('button');
    button.type = 'button';
    const label = document.createElement('small');
    label.textContent = entry.label;
    button.append(label, document.createTextNode(entry.text));
    button.addEventListener('click', () => {
      openSettings(entry.cat, { detail: true });
      const target = entry.target;
      requestAnimationFrame(() => {
        target.scrollIntoView({ block: 'center' });
        target.classList.add('search-hit');
        clearTimeout(searchHighlightTimer);
        searchHighlightTimer = setTimeout(() => target.classList.remove('search-hit'), 1400);
      });
    });
    results.appendChild(button);
  }
}

function syncThemeControls() {
  const mode = themeMode();
  const activeId = customIdOf(mode);
  document.querySelectorAll('[data-theme-choice]').forEach((button) => {
    const active = button.dataset.themeChoice === mode;
    button.classList.toggle('on', active);
    button.setAttribute('aria-checked', String(active));
  });
  document.querySelectorAll('[data-custom-theme]').forEach((button) => {
    const active = button.dataset.customTheme === activeId;
    button.setAttribute('aria-pressed', String(active));
    button.closest('.custom-theme-row')?.classList.toggle('on', active);
  });
  document.querySelectorAll('[data-builtin-theme]').forEach((button) => {
    const active = button.dataset.builtinTheme === mode;
    button.setAttribute('aria-pressed', String(active));
    button.closest('.custom-theme-row')?.classList.toggle('on', active);
  });
}

// ---------- custom themes  ----------

let customThemes = [];
let themeDraft = null;
let themeEditingId = null;
let themeOriginMode = 'dark';
let themeDeleteArmed = 0;
let themePreviewTimer = 0;
let themeDirty = false;
let themeSaveInFlight = false;
const themeAssets = { workspace: null, home: null };
let themeBgTarget = 'workspace';
let customDelete = { id: null, timer: 0, button: null };

const THEME_BG_MAX_BYTES = 8 * 1024 * 1024;
const THEME_BG_MAX_SIDE = 4096;

const THEME_CHECK_SVG = '<svg class="theme-check" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';
const THEME_EDIT_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>';
const THEME_DELETE_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>';

function uniqueThemeName(name, list = customThemes) {
  const used = new Set(list.map((theme) => theme.name));
  const base = String(name).trim().slice(0, 60);
  if (!used.has(base)) return base;
  let index = 2;
  while (true) {
    const suffix = ` ${index}`;
    const candidate = `${base.slice(0, 60 - suffix.length).trimEnd()}${suffix}`;
    if (!used.has(candidate)) return candidate;
    index += 1;
  }
}

function showThemeError(message) {
  const error = $('#te-error');
  if (!error) return;
  error.textContent = message;
  error.hidden = false;
}

function clearThemeError() {
  const error = $('#te-error');
  if (!error) return;
  error.hidden = true;
  error.textContent = '';
}

async function renderCustomThemes() {
  const list = $('#custom-theme-list');
  if (!list) return;
  let loadError = false;
  try {
    customThemes = await store.listThemes();
  } catch {
    customThemes = [];
    loadError = true;
  }
  list.textContent = '';
  if (loadError) {
    const error = document.createElement('div');
    error.className = 'custom-theme-empty error';
    error.textContent = '主题列表读取失败，请重新打开设置后再试。';
    list.appendChild(error);
    syncThemeControls();
    renderThemeRepository();
    return;
  }
  if (!isHighContrastRemoved()) list.appendChild(builtinHighContrastRow());
  for (const theme of customThemes) list.appendChild(customThemeRow(theme));
  if (!list.children.length) {
    const empty = document.createElement('div');
    empty.className = 'custom-theme-empty';
    empty.textContent = '还没有可删除的主题。点「新建」复制当前主题。';
    list.appendChild(empty);
  }
  syncThemeControls();
  renderThemeRepository();
}

const HIGH_CONTRAST_THEME = {
  id: 'hc',
  name: '高对比',
  base: 'hc',
  swatches: ['#0E0D0B', '#F4EBDD', '#E4572E'],
};

function builtinHighContrastRow() {
  const row = document.createElement('div');
  row.className = 'custom-theme-row builtin-theme-row';
  row.dataset.themeId = 'hc';

  const apply = document.createElement('button');
  apply.type = 'button';
  apply.className = 'custom-theme-apply';
  apply.dataset.builtinTheme = 'hc';
  apply.setAttribute('aria-pressed', 'false');

  const preview = document.createElement('span');
  preview.className = 'theme-preview';
  preview.setAttribute('aria-hidden', 'true');
  for (const color of HIGH_CONTRAST_THEME.swatches) {
    const chip = document.createElement('i');
    chip.style.background = color;
    preview.appendChild(chip);
  }

  const copy = document.createElement('span');
  copy.className = 'theme-copy';
  const name = document.createElement('b');
  name.textContent = HIGH_CONTRAST_THEME.name;
  const meta = document.createElement('small');
  meta.textContent = '高对比 · 内置 · 正文 ≥7:1';
  copy.append(name, meta);

  apply.append(preview, copy);
  apply.insertAdjacentHTML('beforeend', THEME_CHECK_SVG);
  apply.addEventListener('click', async () => {
    await applyTheme('hc', { persist: true });
    syncThemeControls();
  });
  row.appendChild(apply);

  const actions = document.createElement('span');
  actions.className = 'custom-theme-actions';
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'custom-theme-icon danger';
  remove.title = '删除主题';
  remove.dataset.baseLabel = `删除「${HIGH_CONTRAST_THEME.name}」`;
  remove.setAttribute('aria-label', remove.dataset.baseLabel);
  remove.innerHTML = THEME_DELETE_SVG;
  remove.addEventListener('click', () => { void deleteDeletableTheme(HIGH_CONTRAST_THEME, remove); });
  actions.appendChild(remove);
  row.appendChild(actions);
  return row;
}

function customThemeRow(theme) {
  const row = document.createElement('div');
  row.className = 'custom-theme-row';
  row.dataset.themeId = theme.id;

  const apply = document.createElement('button');
  apply.type = 'button';
  apply.className = 'custom-theme-apply';
  apply.dataset.customTheme = theme.id;
  apply.setAttribute('aria-pressed', 'false');

  const preview = document.createElement('span');
  preview.className = 'theme-preview';
  preview.setAttribute('aria-hidden', 'true');
  for (const color of swatchesFor(theme)) {
    const chip = document.createElement('i');
    chip.style.background = color;
    preview.appendChild(chip);
  }

  const copy = document.createElement('span');
  copy.className = 'theme-copy';
  const name = document.createElement('b');
  name.textContent = theme.name;
  const meta = document.createElement('small');
  meta.textContent = themeMetaText(theme);
  const detail = themeDetailText(theme);
  if (detail) {
    copy.title = detail;
    apply.title = detail;
  }
  copy.append(name, meta);

  apply.append(preview, copy);
  apply.insertAdjacentHTML('beforeend', THEME_CHECK_SVG);
  apply.addEventListener('click', async () => {
    await applyTheme(`custom:${theme.id}`, { persist: true });
    syncThemeControls();
  });
  row.appendChild(apply);

  const actions = document.createElement('span');
  actions.className = 'custom-theme-actions';
  const edit = document.createElement('button');
  edit.type = 'button';
  edit.className = 'custom-theme-icon';
  edit.title = '编辑主题';
  edit.setAttribute('aria-label', `编辑「${theme.name}」`);
  edit.innerHTML = THEME_EDIT_SVG;
  edit.addEventListener('click', () => { void openExistingTheme(theme.id); });
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'custom-theme-icon danger';
  remove.title = '删除主题';
  remove.dataset.baseLabel = `删除「${theme.name}」`;
  remove.setAttribute('aria-label', remove.dataset.baseLabel);
  remove.innerHTML = THEME_DELETE_SVG;
  remove.addEventListener('click', () => { void deleteDeletableTheme(theme, remove); });
  actions.append(edit, remove);
  row.appendChild(actions);
  return row;
}

function resetCustomDeleteButton(button) {
  if (!button) return;
  button.classList.remove('armed');
  button.title = '删除主题';
  button.setAttribute('aria-label', button.dataset.baseLabel || '删除主题');
}

async function deleteDeletableTheme(theme, button) {
  const builtin = theme.id === 'hc';
  const key = builtin ? 'builtin:hc' : `custom:${theme.id}`;
  if (customDelete.id !== key) {
    if (customDelete.button && customDelete.button !== button) resetCustomDeleteButton(customDelete.button);
    customDelete.id = key;
    customDelete.button = button;
    button.classList.add('armed');
    button.title = '再次点击确认删除';
    button.setAttribute('aria-label', `确认删除「${theme.name}」`);
    toast(`再次点击删除「${theme.name}」`);
    clearTimeout(customDelete.timer);
    customDelete.timer = setTimeout(() => {
      customDelete.id = null;
      customDelete.button = null;
      resetCustomDeleteButton(button);
    }, 3000);
    return;
  }
  clearTimeout(customDelete.timer);
  customDelete.id = null;
  customDelete.button = null;
  const mode = themeMode();
  if (builtin) {
    setHighContrastRemoved(true);
  } else {
    try {
      await store.removeTheme(theme.id);
    } catch {
      toast('删除失败');
      resetCustomDeleteButton(button);
      return;
    }
  }
  if (builtin) {
    // Deleting the active preset falls back to dark; system re-resolves so a
    // high-contrast OS preference now lands on light/dark instead of hc.
    if (mode === 'hc') await applyTheme('dark', { persist: true });
    else if (mode === 'system') await applyTheme('system');
  } else if (mode === `custom:${theme.id}`) {
    await applyTheme('dark', { persist: true });
  }
  await collectThemeAssets();
  await renderCustomThemes();
  syncThemeControls();
  // The focused delete button was removed with its row; keep keyboard users
  // inside the settings pane.
  const nextFocus = document.querySelector('.custom-theme-row .custom-theme-apply') || $('#theme-new');
  nextFocus?.focus({ preventScroll: true });
  toast(builtin ? '已删除高对比主题' : '已删除主题');
}

// ---------- theme repository (R2) ----------

const repoState = {
  status: 'idle', // idle | loading | ready | error
  entries: [],
  error: '',
  seq: 0,
  applying: new Set(),
  previews: new Map(),
  previewPending: new Set(),
};
const REPO_PREVIEW_CACHE_MAX = 24;

function setRepoPreviewImage(slot, name, url) {
  let image = slot.querySelector('img');
  if (!image) {
    image = document.createElement('img');
    image.alt = '';
    image.decoding = 'async';
    slot.appendChild(image);
  }
  image.title = name;
  if (image.getAttribute('src') !== url) image.src = url;
}

async function loadRepoPreview(entry) {
  if (!entry.preview) return;
  const key = `${entry.id}@${entry.version || ''}`;
  const cached = repoState.previews.get(entry.id);
  if (cached && cached.key === key) {
    const slot = document.querySelector(`#repo-theme-list .repo-theme-row[data-repo-theme="${entry.id}"] .repo-theme-preview`);
    if (slot) setRepoPreviewImage(slot, entry.name, cached.url);
    return;
  }
  if (cached) {
    URL.revokeObjectURL(cached.url);
    repoState.previews.delete(entry.id);
  }
  if (repoState.previews.size >= REPO_PREVIEW_CACHE_MAX || repoState.previewPending.has(entry.id)) return;
  const seq = repoState.seq;
  repoState.previewPending.add(entry.id);
  try {
    const blob = await fetchRepoPreview(entry.id);
    const current = repoState.entries.find((item) => item.id === entry.id);
    if (seq !== repoState.seq || !current || `${current.id}@${current.version || ''}` !== key) return;
    const url = URL.createObjectURL(blob);
    repoState.previews.set(entry.id, { key, url });
    const slot = document.querySelector(`#repo-theme-list .repo-theme-row[data-repo-theme="${entry.id}"] .repo-theme-preview`);
    if (slot) setRepoPreviewImage(slot, entry.name, url);
  } catch {
    // Previews are optional decoration; the placeholder stays on failure.
  } finally {
    repoState.previewPending.delete(entry.id);
  }
}

function repoThemeRow(entry) {
  const row = document.createElement('div');
  row.className = 'repo-theme-row';
  row.dataset.repoTheme = entry.id;

  const preview = document.createElement('span');
  preview.className = 'repo-theme-preview';
  preview.setAttribute('aria-hidden', 'true');
  const cached = repoState.previews.get(entry.id);
  if (cached && cached.key === `${entry.id}@${entry.version || ''}`) {
    setRepoPreviewImage(preview, entry.name, cached.url);
  }

  const copy = document.createElement('span');
  copy.className = 'repo-theme-copy';
  const name = document.createElement('b');
  name.textContent = entry.name;
  const meta = document.createElement('small');
  const baseLabel = BASE_LABELS[entry.base] || '主题';
  meta.textContent = `${baseLabel} · ${entry.author?.name || '主题仓库'}${entry.version ? ` · v${entry.version}` : ''}`;
  copy.append(name, meta);
  if (entry.description) {
    const description = document.createElement('p');
    description.textContent = entry.description;
    copy.appendChild(description);
  }
  if (entry.tags?.length || entry.license) {
    const detail = [];
    if (entry.tags?.length) detail.push(`标签：${entry.tags.join('、')}`);
    if (entry.license) detail.push(`许可：${entry.license}`);
    copy.title = detail.join('\n');
  }

  const action = document.createElement('button');
  action.type = 'button';
  action.className = 'repo-theme-action';
  action.dataset.repoInstall = entry.id;
  const local = customThemes.find((theme) => theme.id === entry.id) || null;
  if (repoState.applying.has(entry.id)) {
    action.disabled = true;
    action.textContent = '安装中…';
  } else if (!local) {
    action.textContent = '安装';
    action.addEventListener('click', () => { void installRepoTheme(entry); });
  } else if (entry.version && (!local.version || compareVersions(local.version, entry.version) < 0)) {
    action.textContent = '更新';
    action.addEventListener('click', () => { void installRepoTheme(entry); });
  } else {
    action.textContent = '已安装';
    action.disabled = true;
    action.classList.add('installed');
  }

  row.append(preview, copy, action);
  if (!preview.firstChild) void loadRepoPreview(entry);
  return row;
}

function renderThemeRepository() {
  const status = $('#repo-theme-status');
  const list = $('#repo-theme-list');
  if (!status || !list) return;
  status.textContent = '';
  status.hidden = false;
  status.classList.remove('error');
  list.textContent = '';
  if (repoState.status === 'idle' || repoState.status === 'loading') {
    status.textContent = '正在拉取主题仓库…';
    return;
  }
  if (repoState.status === 'error') {
    status.classList.add('error');
    const text = document.createElement('span');
    text.className = 'repo-theme-status-text';
    text.textContent = '主题仓库拉取失败';
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.id = 'repo-theme-retry';
    retry.textContent = '重试';
    retry.addEventListener('click', () => { void loadThemeRepository(); });
    status.append(text, retry);
    return;
  }
  if (!repoState.entries.length) {
    status.textContent = '主题仓库暂无主题';
    return;
  }
  status.hidden = true;
  for (const entry of repoState.entries) list.appendChild(repoThemeRow(entry));
}

async function loadThemeRepository() {
  const seq = ++repoState.seq;
  repoState.status = 'loading';
  repoState.error = '';
  repoState.entries = [];
  renderThemeRepository();
  try {
    const entries = await fetchRepoIndex();
    if (seq !== repoState.seq) return;
    repoState.entries = entries;
    const activeKeys = new Map(entries.map((entry) => [entry.id, `${entry.id}@${entry.version || ''}`]));
    for (const [id, cached] of [...repoState.previews]) {
      if (activeKeys.get(id) !== cached.key) {
        URL.revokeObjectURL(cached.url);
        repoState.previews.delete(id);
      }
    }
    repoState.status = 'ready';
    renderThemeRepository();
    for (const entry of entries.slice(0, REPO_PREVIEW_CACHE_MAX)) void loadRepoPreview(entry);
  } catch (error) {
    if (seq !== repoState.seq) return;
    repoState.status = 'error';
    repoState.error = error?.message || '';
    renderThemeRepository();
  }
}

async function installRepoTheme(entry) {
  if (repoState.applying.has(entry.id) || themeSaveInFlight) return;
  let snapshot = [];
  try { snapshot = await store.listThemes(); } catch { snapshot = customThemes; }
  const before = snapshot.find((item) => item.id === entry.id) || null;
  const beforeUpdatedAt = before?.updatedAt || null;
  repoState.applying.add(entry.id);
  renderThemeRepository();
  try {
    const theme = await fetchRepoTheme(entry.id);
    if (entry.version && theme.version !== entry.version) {
      throw new Error('主题版本与仓库索引不一致');
    }
    let stored = [];
    try { stored = await store.listThemes(); } catch { stored = customThemes; }
    const current = stored.find((item) => item.id === entry.id) || null;
    if (before) {
      if (!current || current.updatedAt !== beforeUpdatedAt) throw new Error('主题在本机已改动，请重试');
    } else if (current) {
      throw new Error('主题已存在，请刷新后重试');
    }
    if (current?.createdAt) theme.createdAt = current.createdAt;
    try {
      await store.saveTheme(theme);
    } catch {
      toast('主题保存失败');
      return;
    }
    try {
      try { customThemes = await store.listThemes(); } catch { /* keep in-memory list */ }
      await applyTheme(`custom:${theme.id}`, { persist: true });
      await collectThemeAssets();
      await renderCustomThemes();
      syncThemeControls();
      toast(before ? `已更新并应用「${theme.name}」` : `已安装并应用「${theme.name}」`);
    } catch {
      toast('主题已安装，但应用失败，请重新选择主题');
    }
  } catch (error) {
    toast(`主题安装失败：${error?.message || '请稍后重试'}`);
  } finally {
    repoState.applying.delete(entry.id);
    renderThemeRepository();
  }
}

async function openNewTheme() {
  if (themeSaveInFlight) return;
  try { customThemes = await store.listThemes(); } catch { /* keep the in-memory list */ }
  const mode = themeMode();
  let source = null;
  let sourceError = false;
  if (isCustomMode(mode)) {
    try {
      const existing = await store.loadTheme(customIdOf(mode));
      if (existing) {
        source = {
          base: existing.base,
          colors: existing.colors,
          options: existing.options,
          background: existing.background,
          homeBackground: existing.homeBackground,
          overrides: existing.overrides,
        };
      }
    } catch {
      sourceError = true;
    }
  }
  if (!source) {
    try {
      source = readBuiltinTheme(resolvedTheme(mode));
    } catch (error) {
      toast(error.message || '读取当前主题失败');
      return;
    }
    if (sourceError) toast('当前主题读取失败，已从内置主题复制');
  }
  const label = BASE_LABELS[source.base] || '主题';
  const assets = {
    workspace: await loadEditorAsset(source.background),
    home: await loadEditorAsset(source.homeBackground),
  };
  openThemeEditor(createThemeFrom(source, uniqueThemeName(`${label} 副本`)), { isNew: true, assets });
}

async function openExistingTheme(id) {
  if (themeSaveInFlight) return;
  let theme = customThemes.find((entry) => entry.id === id) || null;
  if (!theme) {
    try { theme = await store.loadTheme(id); } catch { theme = null; }
  }
  if (!theme) {
    toast('主题不存在');
    return;
  }
  let validated = null;
  try { validated = validateTheme(theme); } catch (error) { toast(error.message); return; }
  const assets = {
    workspace: await loadEditorAsset(validated.background),
    home: await loadEditorAsset(validated.homeBackground),
  };
  openThemeEditor(validated, { isNew: false, assets });
}

function newAssetId() {
  const suffix = globalThis.crypto?.randomUUID
    ? globalThis.crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `asset-${suffix}`;
}

function sniffBackgroundMime(bytes) {
  if (bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47
    && bytes[4] === 0x0D && bytes[5] === 0x0A && bytes[6] === 0x1A && bytes[7] === 0x0A) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF) {
    return 'image/jpeg';
  }
  if (bytes.length >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return 'image/webp';
  }
  return null;
}

function backgroundMimeLabel(mime) {
  if (mime === 'image/jpeg') return 'JPEG';
  if (mime === 'image/webp') return 'WebP';
  return 'PNG';
}

/** Read SOF dimensions before decoding; returns null when the header is not found. */
function jpegDimensions(bytes) {
  let offset = 2;
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xFF) {
      offset += 1;
      continue;
    }
    const marker = bytes[offset + 1];
    if (marker === 0xFF) {
      offset += 1;
      continue;
    }
    if (marker === 0xD8 || marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) {
      offset += 2;
      continue;
    }
    if (marker === 0xD9 || marker === 0xDA) return null;
    const length = (bytes[offset + 2] << 8) | bytes[offset + 3];
    if (length < 2) return null;
    const isSof = (marker >= 0xC0 && marker <= 0xC3)
      || (marker >= 0xC5 && marker <= 0xC7)
      || (marker >= 0xC9 && marker <= 0xCB)
      || (marker >= 0xCD && marker <= 0xCF);
    if (isSof) {
      return {
        height: (bytes[offset + 5] << 8) | bytes[offset + 6],
        width: (bytes[offset + 7] << 8) | bytes[offset + 8],
      };
    }
    offset += 2 + length;
  }
  return null;
}

/** VP8X / VP8L / VP8 header dimensions; null when it is not a simple WebP. */
function webpDimensions(bytes) {
  if (bytes.length < 30) return null;
  const chunk = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
  if (chunk === 'VP8X') {
    return {
      width: 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16)),
      height: 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16)),
    };
  }
  if (chunk === 'VP8L') {
    if (bytes[20] !== 0x2F) return null;
    const bits = bytes[21] | (bytes[22] << 8) | (bytes[23] << 16) | (bytes[24] << 24);
    return {
      width: (bits & 0x3FFF) + 1,
      height: ((bits >>> 14) & 0x3FFF) + 1,
    };
  }
  if (chunk === 'VP8 ') {
    if (bytes[23] !== 0x9D || bytes[24] !== 0x01 || bytes[25] !== 0x2A) return null;
    return {
      width: (bytes[26] | (bytes[27] << 8)) & 0x3FFF,
      height: (bytes[28] | (bytes[29] << 8)) & 0x3FFF,
    };
  }
  return null;
}

async function readBackgroundAsset(file) {
  if (file.size > THEME_BG_MAX_BYTES) throw new Error('图片不能超过 8 MiB');
  const head = new Uint8Array(await file.slice(0, 24).arrayBuffer());
  const mime = sniffBackgroundMime(head);
  if (!mime) throw new Error('只支持 PNG / JPEG / WebP');
  let declared = null;
  if (mime === 'image/png' && head.length >= 24) {
    const width = ((head[16] << 24) | (head[17] << 16) | (head[18] << 8) | head[19]) >>> 0;
    const height = ((head[20] << 24) | (head[21] << 16) | (head[22] << 8) | head[23]) >>> 0;
    declared = { width, height };
  } else if (mime === 'image/jpeg' || mime === 'image/webp') {
    // JPEG SOF/WebP headers can sit behind metadata; 256 KiB is enough for the
    // dimensions we care about, while missing headers fall back to decode.
    const header = new Uint8Array(await file.slice(0, 256 * 1024).arrayBuffer());
    declared = mime === 'image/jpeg' ? jpegDimensions(header) : webpDimensions(header);
  }
  if (declared && (declared.width > THEME_BG_MAX_SIDE || declared.height > THEME_BG_MAX_SIDE)) {
    throw new Error(`图片不能超过 ${THEME_BG_MAX_SIDE}×${THEME_BG_MAX_SIDE}`);
  }
  const url = URL.createObjectURL(file);
  let image = null;
  try {
    image = await new Promise((resolve, reject) => {
      const probe = new Image();
      probe.onload = () => resolve(probe);
      probe.onerror = () => reject(new Error('图片无法解码'));
      probe.src = url;
    });
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
  if (image.naturalWidth < 1 || image.naturalHeight < 1
    || image.naturalWidth > THEME_BG_MAX_SIDE || image.naturalHeight > THEME_BG_MAX_SIDE) {
    URL.revokeObjectURL(url);
    throw new Error(`图片不能超过 ${THEME_BG_MAX_SIDE}×${THEME_BG_MAX_SIDE}`);
  }
  return {
    // Keep the sniffed MIME on the stored Blob so its object URL renders as
    // an image even when the file picker supplied an empty type.
    blob: file.type === mime ? file : file.slice(0, file.size, mime),
    mime,
    width: image.naturalWidth,
    height: image.naturalHeight,
    url,
  };
}

async function loadEditorAsset(background) {
  if (!background?.assetId) return null;
  try {
    const rec = await store.loadThemeAsset(background.assetId);
    if (!rec?.blob) return null;
    return {
      id: rec.id,
      blob: rec.blob,
      mime: rec.mime,
      width: rec.width,
      height: rec.height,
      createdAt: rec.createdAt,
      url: URL.createObjectURL(rec.blob),
      stored: true,
    };
  } catch {
    return null;
  }
}

function editorAssetRecord(asset) {
  return {
    id: asset.id,
    blob: asset.blob,
    mime: asset.mime,
    width: asset.width,
    height: asset.height,
    createdAt: asset.createdAt || new Date().toISOString(),
  };
}

function revokeEditorAsset(asset) {
  if (asset?.url) URL.revokeObjectURL(asset.url);
}

function backgroundKey(target = themeBgTarget) {
  return target === 'home' ? 'homeBackground' : 'background';
}

function backgroundLabel(target = themeBgTarget) {
  return target === 'home' ? '首页' : '工作区';
}

function editorAsset(target = themeBgTarget) {
  return themeAssets[target] || null;
}

function setEditorAsset(target, asset) {
  const previous = themeAssets[target];
  themeAssets[target] = asset;
  return previous;
}

function revokeEditorAssets() {
  for (const key of Object.keys(themeAssets)) {
    revokeEditorAsset(themeAssets[key]);
    themeAssets[key] = null;
  }
}

async function collectThemeAssets() {
  try {
    await store.garbageCollectThemeAssets();
  } catch (error) {
    console.warn('theme asset gc', error);
  }
}

function ensureThemePreview() {
  const preview = $('#te-preview');
  if (!preview || preview.dataset.ready) return;
  preview.innerHTML = `
    <div class="te-pv-top"><i class="te-pv-dot"></i><span class="te-pv-title"></span><span class="te-pv-save"></span></div>
    <div class="te-pv-main">
      <div class="te-pv-tools"><i></i><i></i><i></i></div>
      <div class="te-pv-canvas"><span class="te-pv-art"></span></div>
      <div class="te-pv-panel"><b></b><i></i><i></i><i></i></div>
    </div>
    <div class="te-pv-bottom"><span></span><i></i></div>`;
  preview.dataset.ready = '1';
}

function openThemeEditor(draft, { isNew = false, assets = {} } = {}) {
  if (themeSaveInFlight) return;
  for (const key of Object.keys(themeAssets)) {
    if (themeAssets[key] && themeAssets[key] !== assets[key]) revokeEditorAsset(themeAssets[key]);
    themeAssets[key] = assets[key] || null;
  }
  themeBgTarget = 'workspace';
  themeDraft = JSON.parse(JSON.stringify(draft));
  themeEditingId = isNew ? null : themeDraft.id;
  themeOriginMode = themeMode();
  themeDirty = false;
  themeSaveInFlight = false;
  themeDeleteArmed = 0;
  clearThemeError();
  $('#te-name').value = themeDraft.name;
  const remove = $('#te-delete');
  remove.hidden = isNew;
  remove.textContent = '删除';
  remove.classList.remove('armed');
  const copy = $('#te-copy');
  if (copy) copy.hidden = isNew;
  const save = $('#te-save');
  if (save) save.disabled = false;
  ensureThemePreview();
  buildThemeRows();
  setThemeEditorMode('simple');
  syncThemeEditor();
  previewTheme(themeDraft, {
    backgroundUrl: themeAssets.workspace?.url,
    homeBackgroundUrl: themeAssets.home?.url,
  });
  selectSettingsCategory('theme-editor', true);
}

async function cancelThemeEditor({ navigate = true, notify = false } = {}) {
  if (themeSaveInFlight) return;
  clearTimeout(themePreviewTimer);
  const hadDraft = Boolean(themeDraft);
  const discarded = hadDraft && themeDirty;
  themeDraft = null;
  themeEditingId = null;
  themeDirty = false;
  themeSaveInFlight = false;
  themeDeleteArmed = 0;
  clearThemeError();
  if (hadDraft) {
    try { await applyTheme(themeOriginMode); } catch (error) { console.warn('theme restore', error); }
  }
  revokeEditorAssets();
  if (navigate) selectSettingsCategory('appearance', true);
  if (notify && discarded) toast('已放弃未保存的主题修改');
}

function buildThemeGroup(group) {
  const box = document.createElement('div');
  box.className = 'te-group';
  const heading = document.createElement('h3');
  heading.textContent = group.label;
  box.appendChild(heading);
  for (const entry of group.tokens) box.appendChild(buildTokenRow(entry));
  if (group.id === 'canvas') {
    const note = document.createElement('p');
    note.className = 'te-group-note';
    note.textContent = '棋盘格仅透明底可见，网格线按底色自动取深浅。';
    box.appendChild(note);
  }
  return box;
}

function buildTokenRow(entry) {
  const row = document.createElement('div');
  row.className = 'te-row';
  row.dataset.token = entry.name;
  const label = document.createElement('span');
  label.className = 'te-label';
  const title = document.createElement('b');
  title.textContent = entry.label;
  const name = document.createElement('small');
  name.textContent = entry.name;
  label.append(title, name);

  const control = document.createElement('span');
  control.className = 'te-control';
  const picker = document.createElement('input');
  picker.type = 'color';
  picker.className = 'te-picker';
  picker.setAttribute('aria-label', `${entry.label}颜色`);
  const hex = document.createElement('input');
  hex.className = 'te-hex';
  hex.spellcheck = false;
  hex.autocomplete = 'off';
  hex.setAttribute('aria-label', `${entry.label}十六进制`);
  control.append(picker, hex);

  let alpha = null;
  let alphaValue = null;
  if (entry.alpha) {
    alpha = document.createElement('input');
    alpha.type = 'range';
    alpha.className = 'te-alpha';
    alpha.min = '0';
    alpha.max = '100';
    alpha.step = '1';
    alpha.setAttribute('aria-label', `${entry.label}透明度`);
    alpha.title = '透明度：0 完全透明，100 完全不透明';
  }
  row.append(label, control);

  let alphaField = null;
  if (alpha) {
    alphaField = document.createElement('label');
    alphaField.className = 'te-alpha-field';
    const alphaLabel = document.createElement('span');
    alphaLabel.textContent = '透明度';
    alphaValue = document.createElement('span');
    alphaValue.className = 'te-alpha-value';
    alphaField.append(alphaLabel, alpha, alphaValue);
    row.appendChild(alphaField);
  }

  picker.addEventListener('input', () => {
    const current = parseColor(themeDraft.colors[entry.name]);
    const picked = parseColor(picker.value);
    if (!picked) return;
    themeDraft.colors[entry.name] = toHex({ ...picked, a: current?.a ?? 1 });
    syncThemeEditor({ skip: picker });
    scheduleThemePreview();
  });
  hex.addEventListener('input', () => {
    const value = normalizeColor(hex.value);
    if (!value) {
      hex.classList.add('bad');
      return;
    }
    hex.classList.remove('bad');
    themeDraft.colors[entry.name] = value;
    syncThemeEditor({ skip: hex });
    scheduleThemePreview();
  });
  hex.addEventListener('blur', () => {
    hex.classList.remove('bad');
    syncThemeEditor();
  });
  if (alpha) {
    alpha.addEventListener('input', () => {
      const color = parseColor(themeDraft.colors[entry.name]) || { r: 0, g: 0, b: 0, a: 1 };
      themeDraft.colors[entry.name] = toHex({ ...color, a: Number(alpha.value) / 100 });
      if (alphaValue) alphaValue.textContent = `${alpha.value}%`;
      syncThemeEditor({ skip: alpha });
      scheduleThemePreview();
    });
  }
  return row;
}

function buildMaterialGroup() {
  const box = document.createElement('div');
  box.className = 'te-group';
  const heading = document.createElement('h3');
  heading.textContent = '材质';
  box.appendChild(heading);
  const rows = [
    ['panelAlpha', '面板不透明度', '浮动面板衬底的浓淡', '50', '100', '1'],
    ['blur', '背景模糊', '面板与菜单的毛玻璃半径', '0', '48', '1'],
    ['shadowStrength', '阴影强度', '浮层的投影浓度', '0', '100', '1'],
  ];
  for (const [option, label, note, min, max, step] of rows) {
    const row = document.createElement('div');
    row.className = 'te-row';
    row.dataset.option = option;
    const copy = document.createElement('span');
    copy.className = 'te-label';
    const title = document.createElement('b');
    title.textContent = label;
    const small = document.createElement('small');
    small.textContent = note;
    copy.append(title, small);
    const control = document.createElement('span');
    control.className = 'te-control';
    const range = document.createElement('input');
    range.type = 'range';
    range.className = 'te-range';
    range.min = min;
    range.max = max;
    range.step = step;
    range.setAttribute('aria-label', label);
    const value = document.createElement('span');
    value.className = 'te-value';
    control.append(range, value);
    row.append(copy, control);
    range.addEventListener('input', () => {
      const number = Number(range.value);
      if (option === 'panelAlpha') themeDraft.options.panelAlpha = number / 100;
      else if (option === 'blur') themeDraft.options.blur = number;
      else themeDraft.options.shadowStrength = number / 100;
      syncThemeEditor({ skip: range });
      scheduleThemePreview();
    });
    box.appendChild(row);
  }
  return box;
}

function buildThemeRows() {
  const simple = $('#te-simple');
  const advanced = $('#te-advanced');
  simple.textContent = '';
  advanced.textContent = '';
  for (const group of THEME_GROUPS.filter((entry) => entry.mode === 'simple')) {
    simple.appendChild(buildThemeGroup(group));
  }
  for (const group of THEME_GROUPS.filter((entry) => entry.mode === 'advanced')) {
    advanced.appendChild(buildThemeGroup(group));
  }
  advanced.appendChild(buildMaterialGroup());
}

function setThemeEditorMode(mode, animate = false) {
  const prevVisible = document.querySelector('#te-simple:not([hidden]), #te-advanced:not([hidden]), #te-background:not([hidden])');
  document.querySelectorAll('[data-te-mode]').forEach((button) => {
    const active = button.dataset.teMode === mode;
    button.classList.toggle('on', active);
    button.setAttribute('aria-pressed', String(active));
  });
  for (const pane of [$('#te-simple'), $('#te-advanced'), $('#te-background')]) {
    const show = pane.id === `te-${mode}`;
    pane.hidden = !show;
    pane.classList.remove('pane-enter');
    if (show && animate && prevVisible && prevVisible !== pane) {
      void pane.offsetWidth;
      pane.classList.add('pane-enter');
    }
  }
}

function syncThemePreview() {
  const preview = $('#te-preview');
  if (!preview || !themeDraft) return;
  const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(`--${name}`).trim();
  const value = (name) => normalizeColor(themeDraft.colors[name]) || cssVar(name) || '#000000';
  preview.style.setProperty('--pv-desk', value('surface-desk'));
  preview.style.setProperty('--pv-chrome', value('surface-chrome'));
  const panel = value('surface-panel');
  preview.style.setProperty('--pv-panel', withAlpha(panel, themeDraft.options?.panelAlpha ?? 1) || panel);
  preview.style.setProperty('--pv-status', value('surface-status'));
  preview.style.setProperty('--pv-text', value('text-primary'));
  preview.style.setProperty('--pv-text-2', value('text-secondary'));
  preview.style.setProperty('--pv-text-3', value('text-tertiary'));
  preview.style.setProperty('--pv-brand', value('brand'));
  preview.style.setProperty('--pv-brand-fill', value('brand-fill'));
  preview.style.setProperty('--pv-on-brand', value('on-brand'));
  preview.style.setProperty('--pv-checker-a', value('checker-a'));
  preview.style.setProperty('--pv-checker-b', value('checker-b'));
  preview.style.setProperty('--pv-edge', value('canvas-edge'));
  preview.style.setProperty('--pv-warning', value('status-warning'));
  const bg = themeDraft[backgroundKey()];
  const bgUrl = editorAsset()?.url;
  const hasBg = Boolean(bg?.assetId && bgUrl);
  preview.style.setProperty('--pv-bg-image', hasBg ? `url("${bgUrl}")` : 'none');
  preview.style.setProperty('--pv-bg-size', bg?.fit === 'contain' ? 'contain' : bg?.fit === 'tile' ? 'auto' : 'cover');
  preview.style.setProperty('--pv-bg-repeat', bg?.fit === 'tile' ? 'repeat' : 'no-repeat');
  preview.style.setProperty('--pv-bg-opacity', String(bg?.opacity ?? 1));
  preview.style.setProperty('--pv-bg-blur', `${bg?.blur ?? 0}px`);
  preview.style.setProperty('--pv-bg-dim', hasBg ? `rgba(0, 0, 0, ${bg.dim ?? 0.35})` : 'transparent');
}

function renderThemeContrast() {
  const box = $('#te-contrast');
  if (!box || !themeDraft) return [];
  const rows = contrastRows(themeDraft);
  box.textContent = '';
  const heading = document.createElement('h3');
  heading.textContent = '对比度';
  box.appendChild(heading);
  for (const row of rows) {
    const line = document.createElement('div');
    line.className = `te-ratio ${row.pass ? 'ok' : 'bad'}`;
    const label = document.createElement('span');
    label.textContent = row.label;
    const ratio = document.createElement('b');
    ratio.textContent = `${row.ratio.toFixed(2)}:1`;
    const state = document.createElement('em');
    state.textContent = row.pass ? '通过' : '不足';
    line.append(label, ratio, state);
    box.appendChild(line);
  }
  const note = document.createElement('p');
  note.className = 'te-contrast-note';
  note.textContent = `门槛：正文/次级/按钮/状态 ≥4.5:1${themeDraft.base === 'hc' ? '；高对比正文 ≥7:1' : ''}。文字行取五个表面里最差的一对；保存、导入与导出不接受低于门槛的主题。`;
  box.appendChild(note);
  return rows;
}

function renderThemeBackground() {
  if (!themeDraft) return;
  const empty = $('#te-bg-empty');
  const edit = $('#te-bg-edit');
  const missing = $('#te-bg-missing');
  if (!empty || !edit || !missing) return;
  const label = backgroundLabel();
  const bg = themeDraft[backgroundKey()];
  const asset = editorAsset();
  const title = $('#te-bg-title');
  if (title) title.textContent = `${label}背景`;
  const copy = $('#te-bg-empty-copy');
  if (copy) {
    copy.textContent = label === '首页'
      ? '给首页放一张图；工程卡片、顶栏与文字保持实色可读。首页与工作区各自独立。'
      : '给画布外的工作区放一张图；面板、时间轴与文字保持实色。';
  }
  document.querySelectorAll('[data-bg-target]').forEach((button) => {
    const active = button.dataset.bgTarget === themeBgTarget;
    button.classList.toggle('on', active);
    button.setAttribute('aria-pressed', String(active));
  });
  const has = Boolean(bg?.assetId);
  const isMissing = has && !asset;
  empty.hidden = has;
  edit.hidden = !has || isMissing;
  missing.hidden = !isMissing;
  if (!has || isMissing) {
    $('#te-bg-thumb')?.removeAttribute('src');
    return;
  }
  const thumb = $('#te-bg-thumb');
  if (thumb.getAttribute('src') !== asset.url) thumb.src = asset.url;
  $('#te-bg-meta').textContent = `${backgroundMimeLabel(asset.mime)} · ${asset.width}×${asset.height}`;
  document.querySelectorAll('[data-bg-fit]').forEach((button) => {
    const active = button.dataset.bgFit === bg.fit;
    button.classList.toggle('on', active);
    button.setAttribute('aria-pressed', String(active));
  });
  const setRange = (inputId, valueId, value, format) => {
    const input = $(inputId);
    const out = $(valueId);
    if (!input || !out) return;
    if (document.activeElement !== input) input.value = String(value);
    out.textContent = format(value);
  };
  setRange('#te-bg-opacity', '#te-bg-opacity-value', Math.round((bg.opacity ?? 1) * 100), (value) => `${value}%`);
  setRange('#te-bg-blur', '#te-bg-blur-value', bg.blur ?? 0, (value) => `${value}px`);
  setRange('#te-bg-dim', '#te-bg-dim-value', Math.round((bg.dim ?? 0.35) * 100), (value) => `${value}%`);
}

async function chooseThemeBackground(file) {
  if (themeSaveInFlight) return;
  const draft = themeDraft;
  const target = themeBgTarget;
  const key = backgroundKey(target);
  if (!file || !draft) return;
  let asset = null;
  try {
    asset = await readBackgroundAsset(file);
  } catch (error) {
    toast(error.message || '图片读取失败');
    return;
  }
  if (themeDraft !== draft) {
    URL.revokeObjectURL(asset.url);
    return;
  }
  const previousAsset = setEditorAsset(target, { ...asset, id: newAssetId(), stored: false });
  const previous = draft[key];
  draft[key] = {
    assetId: editorAsset(target).id,
    fit: previous?.fit || 'cover',
    opacity: previous?.opacity ?? 1,
    blur: previous?.blur ?? 0,
    dim: previous?.dim ?? 0.35,
  };
  themeDirty = true;
  clearThemeError();
  syncThemeEditor();
  scheduleThemePreview();
  // The surface keeps the old URL until the debounced preview replaces it.
  setTimeout(() => revokeEditorAsset(previousAsset), 250);
  requestAnimationFrame(() => $('#te-bg-replace')?.focus({ preventScroll: true }));
}

function removeThemeBackground() {
  if (!themeDraft || themeSaveInFlight) return;
  const previousAsset = setEditorAsset(themeBgTarget, null);
  themeDraft[backgroundKey()] = null;
  themeDirty = true;
  clearThemeError();
  syncThemeEditor();
  scheduleThemePreview();
  setTimeout(() => revokeEditorAsset(previousAsset), 250);
  requestAnimationFrame(() => $('#te-bg-choose')?.focus({ preventScroll: true }));
}

function updateThemeBackground(patch) {
  if (themeSaveInFlight) return;
  const bg = themeDraft?.[backgroundKey()];
  if (!bg) return;
  Object.assign(bg, patch);
  themeDirty = true;
  clearThemeError();
  syncThemeEditor();
  scheduleThemePreview();
}

function selectThemeBackgroundTarget(target) {
  if (themeSaveInFlight) return;
  if (target !== 'workspace' && target !== 'home') return;
  themeBgTarget = target;
  syncThemeEditor();
  scheduleThemePreview();
}

function syncThemeEditor({ skip = null } = {}) {
  if (!themeDraft) return;
  const nameInput = $('#te-name');
  if (nameInput && document.activeElement !== nameInput) nameInput.value = themeDraft.name;
  const rootStyle = getComputedStyle(document.documentElement);
  const effective = (token) => normalizeColor(themeDraft.colors[token])
    || normalizeColor(rootStyle.getPropertyValue(`--${token}`).trim())
    || '#000000';
  document.querySelectorAll('#te-simple .te-row[data-token], #te-advanced .te-row[data-token]').forEach((row) => {
    const token = row.dataset.token;
    const value = effective(token);
    const color = parseColor(value) || { r: 0, g: 0, b: 0, a: 1 };
    const picker = row.querySelector('.te-picker');
    const hex = row.querySelector('.te-hex');
    const alpha = row.querySelector('.te-alpha');
    if (picker && picker !== skip) picker.value = toHex({ ...color, a: 1 });
    if (hex && hex !== skip) {
      hex.value = value;
      hex.classList.remove('bad');
    }
    if (alpha && alpha !== skip) alpha.value = String(Math.round(color.a * 100));
    const alphaValue = row.querySelector('.te-alpha-value');
    if (alphaValue) alphaValue.textContent = `${Math.round(color.a * 100)}%`;
  });
  document.querySelectorAll('#te-advanced .te-row[data-option]').forEach((row) => {
    const option = row.dataset.option;
    const value = themeDraft.options?.[option];
    const range = row.querySelector('.te-range');
    const out = row.querySelector('.te-value');
    if (option === 'panelAlpha') {
      range.value = String(Math.round(value * 100));
      out.textContent = `${Math.round(value * 100)}%`;
    } else if (option === 'blur') {
      range.value = String(value);
      out.textContent = `${value}px`;
    } else {
      range.value = String(Math.round(value * 100));
      out.textContent = `${Math.round(value * 100)}%`;
    }
  });
  renderThemeBackground();
  syncThemePreview();
  renderThemeContrast();
}

function scheduleThemePreview() {
  clearThemeError();
  themeDirty = true;
  clearTimeout(themePreviewTimer);
  themePreviewTimer = setTimeout(() => {
    if (themeDraft) previewTheme(themeDraft, {
      backgroundUrl: themeAssets.workspace?.url,
      homeBackgroundUrl: themeAssets.home?.url,
    });
  }, 60);
}

const BACKGROUND_SLOTS = [
  { target: 'workspace', key: 'background' },
  { target: 'home', key: 'homeBackground' },
];

function missingBackground(theme) {
  return BACKGROUND_SLOTS.find(({ target, key }) => {
    const bg = theme?.[key];
    return bg?.assetId && editorAsset(target)?.id !== bg.assetId;
  });
}

function pendingEditorAssets(theme) {
  return BACKGROUND_SLOTS
    .map(({ target, key }) => ({ key, asset: editorAsset(target) }))
    .filter(({ key, asset }) => theme?.[key] && asset && !asset.stored);
}

async function saveThemeEditor() {
  if (!themeDraft || themeSaveInFlight) return;
  const name = $('#te-name').value.trim();
  if (!name) {
    showThemeError('请填写主题名称');
    $('#te-name').focus();
    return;
  }
  themeDraft.name = name;
  let candidate = null;
  try {
    candidate = validateTheme(themeDraft);
  } catch (error) {
    showThemeError(error.message);
    return;
  }
  const failures = contrastFailures(candidate);
  if (failures.length) {
    showThemeError(`对比度不足：${failures.map((row) => `${row.label} ${row.ratio.toFixed(2)}:1`).join('；')}`);
    return;
  }
  if (themeEditingId) {
    candidate.id = themeEditingId;
    candidate.createdAt = themeDraft.createdAt || candidate.createdAt;
  }
  candidate.updatedAt = new Date().toISOString();
  const missing = missingBackground(candidate);
  if (missing) {
    showThemeError(`${backgroundLabel(missing.target)}背景图不在本机，请重新选择或移除后再保存`);
    return;
  }
  const save = $('#te-save');
  const draftAtSave = themeDraft;
  const assetsAtSave = { ...themeAssets };
  themeSaveInFlight = true;
  if (save) save.disabled = true;
  const pending = pendingEditorAssets(candidate);
  try {
    if (pending.length) {
      await store.saveThemeWithAssets(candidate, pending.map(({ asset }) => editorAssetRecord(asset)));
      for (const { asset } of pending) asset.stored = true;
    } else {
      await store.saveTheme(candidate);
    }
    // A new editor must never be clobbered by a slow save that started before
    // it opened; its own asset URLs belong to it, not to this save.
    if (themeDraft !== draftAtSave) {
      for (const asset of Object.values(assetsAtSave)) revokeEditorAsset(asset);
      return;
    }
    await applyTheme(`custom:${candidate.id}`, { persist: true });
  } catch {
    toast('主题保存失败');
    return;
  } finally {
    themeSaveInFlight = false;
    if (save) save.disabled = false;
  }
  await collectThemeAssets();
  for (const asset of Object.values(assetsAtSave)) revokeEditorAsset(asset);
  themeDraft = null;
  themeEditingId = null;
  themeDirty = false;
  clearThemeError();
  await renderCustomThemes();
  syncThemeControls();
  selectSettingsCategory('appearance', true);
  toast(`已保存「${candidate.name}」`);
}

async function deleteThemeFromEditor() {
  if (!themeDraft || !themeEditingId || themeSaveInFlight) return;
  const button = $('#te-delete');
  const now = Date.now();
  if (now > themeDeleteArmed) {
    themeDeleteArmed = now + 3000;
    button.textContent = '确认删除';
    button.classList.add('armed');
    setTimeout(() => {
      if (themeDeleteArmed && Date.now() >= themeDeleteArmed) {
        themeDeleteArmed = 0;
        button.textContent = '删除';
        button.classList.remove('armed');
      }
    }, 3050);
    return;
  }
  const id = themeEditingId;
  const wasActive = themeMode() === `custom:${id}`;
  try {
    await store.removeTheme(id);
  } catch {
    toast('删除失败');
    themeDeleteArmed = 0;
    button.textContent = '删除';
    button.classList.remove('armed');
    return;
  }
  themeDraft = null;
  themeEditingId = null;
  themeDirty = false;
  themeDeleteArmed = 0;
  await applyTheme(wasActive ? 'dark' : themeOriginMode, { persist: wasActive });
  await collectThemeAssets();
  revokeEditorAssets();
  await renderCustomThemes();
  syncThemeControls();
  selectSettingsCategory('appearance', true);
  toast('已删除主题');
}

async function saveThemeAsCopy() {
  if (!themeDraft || !themeEditingId || themeSaveInFlight) return;
  const sourceName = $('#te-name').value.trim() || themeDraft.name;
  const now = new Date().toISOString();
  const copyDraft = {
    ...themeDraft,
    id: newThemeId(),
    name: uniqueThemeName(`${sourceName} 副本`),
    createdAt: now,
    updatedAt: now,
  };
  // A copy is the user's own local theme, not a redistribution of the source
  // repository theme, so drop its author/version/license metadata.
  for (const key of ['description', 'author', 'license', 'version', 'tags']) delete copyDraft[key];
  let candidate = null;
  try {
    candidate = validateTheme(copyDraft);
  } catch (error) {
    showThemeError(error.message);
    return;
  }
  const failures = contrastFailures(candidate);
  if (failures.length) {
    showThemeError(`对比度不足：${failures.map((row) => `${row.label} ${row.ratio.toFixed(2)}:1`).join('；')}`);
    return;
  }
  const save = $('#te-save');
  const draftAtSave = themeDraft;
  themeSaveInFlight = true;
  if (save) save.disabled = true;
  const missing = missingBackground(candidate);
  if (missing) {
    themeSaveInFlight = false;
    if (save) save.disabled = false;
    showThemeError(`${backgroundLabel(missing.target)}背景图不在本机，请重新选择或移除后再另存`);
    return;
  }
  const pending = pendingEditorAssets(candidate);
  try {
    if (pending.length) {
      await store.saveThemeWithAssets(candidate, pending.map(({ asset }) => editorAssetRecord(asset)));
      for (const { asset } of pending) asset.stored = true;
    } else {
      await store.saveTheme(candidate);
    }
    if (themeDraft !== draftAtSave) return;
    await applyTheme(`custom:${candidate.id}`, { persist: true });
  } catch {
    toast('另存失败');
    return;
  } finally {
    themeSaveInFlight = false;
    if (save) save.disabled = false;
  }
  await collectThemeAssets();
  if (themeDraft !== draftAtSave) return;
  themeDraft = candidate;
  themeEditingId = candidate.id;
  themeOriginMode = `custom:${candidate.id}`;
  themeDirty = false;
  themeDeleteArmed = 0;
  $('#te-name').value = candidate.name;
  $('#te-delete').hidden = false;
  $('#te-delete').textContent = '删除';
  $('#te-delete').classList.remove('armed');
  $('#te-copy').hidden = false;
  await renderCustomThemes();
  syncThemeControls();
  toast(`已另存为「${candidate.name}」`);
}

function exportThemeDraft() {
  if (!themeDraft) return;
  let theme = null;
  try {
    theme = validateTheme({ ...themeDraft, name: $('#te-name').value.trim() || themeDraft.name });
  } catch (error) {
    showThemeError(error.message);
    return;
  }
  const failures = contrastFailures(theme);
  if (failures.length) {
    showThemeError(`对比度不足：${failures.map((row) => `${row.label} ${row.ratio.toFixed(2)}:1`).join('；')}`);
    return;
  }
  // Keep local asset references for a saved theme so the same device can
  // re-import it. Blobs never travel; draft/missing images are stripped.
  let storedBackground = false;
  let strippedDraft = false;
  let strippedMissing = false;
  for (const { target, key } of BACKGROUND_SLOTS) {
    const bg = theme[key];
    if (!bg) continue;
    const asset = editorAsset(target);
    if (asset?.stored && asset.id === bg.assetId) {
      storedBackground = true;
      continue;
    }
    theme[key] = null;
    if (asset) strippedDraft = true;
    else strippedMissing = true;
  }
  const notes = [];
  if (storedBackground) notes.push('背景图只带本机引用，换设备需重新选择');
  if (strippedDraft) notes.push('未保存的背景图不会写入主题 JSON');
  if (strippedMissing) notes.push('背景图不在本机，导出已省略');
  void saveBytes(serializeTheme(theme), themeFileName(theme.name), 'application/json')
    .then((saved) => { if (saved && notes.length) toast(notes.join('；')); })
    .catch((e) => toast(`导出失败：${e.message || e}`));
}

async function importThemeFile(file) {
  if (!file || themeSaveInFlight) return;
  if (file.size > 256 * 1024) {
    toast('主题文件过大（上限 256 KiB）');
    return;
  }
  let raw = null;
  try {
    const text = (await file.text()).replace(/^\uFEFF/, '');
    raw = JSON.parse(text);
  } catch {
    toast('主题 JSON 解析失败');
    return;
  }
  let theme = null;
  try {
    theme = validateTheme(raw);
  } catch (error) {
    toast(error.message);
    return;
  }
  const failures = contrastFailures(theme);
  if (failures.length) {
    toast(`对比度不足：${failures[0].label} ${failures[0].ratio.toFixed(2)}:1`);
    return;
  }
  let backgroundDropped = false;
  for (const { key } of BACKGROUND_SLOTS) {
    if (!theme[key]?.assetId) continue;
    let asset = null;
    try { asset = await store.loadThemeAsset(theme[key].assetId); } catch { asset = null; }
    if (!asset?.blob) {
      theme[key] = null;
      backgroundDropped = true;
    }
  }
  try { customThemes = await store.listThemes(); } catch { /* use the in-memory list */ }
  // Repository themes use a stable lowercase slug id; re-importing an updated
  // copy upgrades the same local entry instead of creating a duplicate. Local
  // exports keep custom-* ids and always import as a new copy.
  const reserved = ['system', 'dark', 'light', 'hc'];
  const slug = typeof raw.id === 'string'
    && /^[a-z0-9][a-z0-9-]{0,47}$/.test(raw.id)
    && !raw.id.startsWith('custom-')
    && !reserved.includes(raw.id)
    ? raw.id
    : null;
  const existing = slug ? customThemes.find((entry) => entry.id === slug) : null;
  if (existing) {
    theme.id = slug;
    theme.createdAt = existing.createdAt || theme.createdAt;
  } else {
    theme.id = slug || newThemeId();
    theme.name = uniqueThemeName(theme.name);
    theme.createdAt = theme.createdAt || new Date().toISOString();
  }
  if (typeof theme.updatedAt !== 'string' || !theme.updatedAt) {
    theme.updatedAt = new Date().toISOString();
  }
  try {
    await store.saveTheme(theme);
  } catch {
    toast('主题保存失败');
    return;
  }
  await applyTheme(`custom:${theme.id}`, { persist: true });
  await renderCustomThemes();
  syncThemeControls();
  const notes = [];
  if (theme.overrides && Object.keys(theme.overrides).length) notes.push('组件覆盖暂不应用');
  if (backgroundDropped) notes.push('背景图不在本机，已忽略');
  const verb = existing ? '已更新并应用' : '已导入并应用';
  toast(notes.length
    ? `${verb}「${theme.name}」；${notes.join('；')}`
    : `${verb}「${theme.name}」`);
}

function syncHandControls() {
  document.querySelectorAll('#settings-dialog [data-hand]').forEach((button) => {
    const active = button.dataset.hand === handSide();
    button.classList.toggle('on', active);
    button.setAttribute('aria-pressed', String(active));
  });
}

function syncEditorPrefs() {
  const grid = $('#settings-grid');
  if (grid) grid.checked = ui.grid;
  const timeline = $('#settings-timeline');
  if (timeline) timeline.checked = getJSON(PREF_KEYS.timelineDefault, false) === true;
  const background = getJSON(PREF_KEYS.newBackground, 'transparent') === 'white' ? 'white' : 'transparent';
  document.querySelectorAll('[data-new-bg]').forEach((button) => {
    const on = button.dataset.newBg === background;
    button.classList.toggle('on', on);
    button.setAttribute('aria-pressed', String(on));
  });
}

let authorSignature = '';

function syncAuthorForm() {
  const profile = loadAuthor();
  authorSignature = profile.signature;
  $('#author-name').value = profile.name;
  $('#author-handle').value = profile.handle;
  $('#author-homepage').value = profile.homepage;
  $('#author-license').value = profile.license;
  $('#author-copyright').value = profile.copyright;
  syncAuthorSignaturePreview();
  const count = $('#author-trace-count');
  if (count) count.textContent = `${loadTraceLedger().length} 条`;
}

function syncAuthorSignaturePreview() {
  const preview = $('#author-signature-preview');
  const image = preview?.querySelector('img');
  if (!preview || !image) return;
  preview.hidden = !authorSignature;
  if (authorSignature) image.src = authorSignature;
  else image.removeAttribute('src');
}

let traceClearArmed = 0;

function exportTraceLedgerFile() {
  const entries = loadTraceLedger();
  if (!entries.length) {
    toast('追踪台账是空的');
    return;
  }
  const body = JSON.stringify({ version: 1, exportedAt: Date.now(), entries }, null, 2);
  void saveBytes(body, `pixweft-trace-ledger-${new Date().toISOString().slice(0, 10)}.json`, 'application/json')
    .then((saved) => { if (saved) toast(`已导出 ${entries.length} 条追踪记录`); })
    .catch((e) => toast(`导出失败：${e.message || e}`));
}

function clearTraceLedgerFlow(button) {
  const now = Date.now();
  if (now > traceClearArmed) {
    traceClearArmed = now + 3000;
    button.textContent = '确认清空';
    button.classList.add('armed');
    setTimeout(() => {
      if (traceClearArmed && Date.now() >= traceClearArmed) {
        traceClearArmed = 0;
        button.textContent = '清空';
        button.classList.remove('armed');
      }
    }, 3050);
    return;
  }
  traceClearArmed = 0;
  button.textContent = '清空';
  button.classList.remove('armed');
  clearTraceLedger();
  syncAuthorForm();
  toast('已清空本机追踪台账');
}

function saveAuthorForm() {
  const profile = {
    name: $('#author-name').value,
    handle: $('#author-handle').value,
    homepage: $('#author-homepage').value,
    license: $('#author-license').value,
    copyright: $('#author-copyright').value,
    signature: authorSignature,
  };
  try {
    saveAuthor(profile);
  } catch {
    toast('作者档案保存失败（本机存储已满或被禁用）');
    return;
  }
  syncAuthorForm();
  toast('作者档案已保存');
}

function openSettings(category = 'appearance', options = {}) {
  if (themeDraft) void cancelThemeEditor({ navigate: false, notify: true });
  configureSyncProviderOptions();
  const cred = credentialInfo();
  const provider = cred && syncProviderSupported(cred.provider) ? cred.provider : 'gitee';
  const info = cred && cred.provider === provider ? cred : null;
  $('#sync-provider').value = provider;
  $('#sync-repo').value = info?.repo || '';
  syncFormProviderUi(provider, info);
  updateSyncSettings();
  updateCloudHint();
  void refreshLibraryStatus();
  syncHandControls();
  syncEditorPrefs();
  syncAuthorForm();
  syncThemeControls();
  void renderCustomThemes();
  if (category === 'appearance') void loadThemeRepository();
  else renderThemeRepository();
  $('#settings-dialog').hidden = false;
  const touch = narrowScreen();
  const detail = options.detail ?? Boolean(category && category !== 'appearance');
  selectSettingsCategory(category, detail);
  if (!touch && category === 'sync') $('#sync-repo').focus();
}


const TOOL_VISIBLE_KEY = PREF_KEYS.toolsVisible;
const TOOL_DEFAULT_VISIBLE = ['pencil', 'eraser', 'fill', 'eyedropper', 'select', 'move', 'hand'];
const TOOL_MORE_GRID = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>';
const TOOL_MORE_GEAR = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/></svg>';
const TOOL_MORE_CHECK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';
const TOOL_MORE_PLUS = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14"/><path d="M5 12h14"/></svg>';

let toolVisible = null;
let toolsMoreEdit = false;

function toolButtons() {
  return [...document.querySelectorAll('#tools .tool[data-tool]')];
}

function loadToolVisible() {
  try {
    const parsed = getJSON(TOOL_VISIBLE_KEY, null);
    if (parsed) {
      const ids = Array.isArray(parsed) ? parsed.filter((id) => toolButtons().some((b) => b.dataset.tool === id)) : [];
      if (ids.length) return ids;
    }
  } catch { /* ignore bad local storage */ }
  return [...TOOL_DEFAULT_VISIBLE];
}

function saveToolVisible() {
  setJSON(TOOL_VISIBLE_KEY, toolVisible);
}

function applyToolVisibility() {
  if (!toolVisible) toolVisible = loadToolVisible();
  const set = new Set(toolVisible);
  toolButtons().forEach((b) => { b.hidden = !set.has(b.dataset.tool); });
  const more = $('#tools-more');
  if (!more) return;
  const active = document.querySelector(`#tools .tool[data-tool="${ui.tool}"]`);
  const hiddenActive = active && !set.has(active.dataset.tool);
  more.classList.toggle('active', Boolean(hiddenActive));
  const svg = more.querySelector('svg');
  if (svg) svg.outerHTML = hiddenActive ? active.querySelector('svg').outerHTML : TOOL_MORE_GRID;
}

function buildToolsMore() {
  const list = $('#tools-more-list');
  const title = $('#tools-more-title');
  const edit = $('#tools-more-edit');
  if (!list || !title || !edit) return;
  const set = new Set(toolVisible || TOOL_DEFAULT_VISIBLE);
  const all = toolButtons();
  const items = toolsMoreEdit ? all : all.filter((b) => !set.has(b.dataset.tool));
  title.textContent = toolsMoreEdit ? '编辑工具栏' : '更多工具';
  edit.innerHTML = toolsMoreEdit ? '完成' : TOOL_MORE_GEAR;
  edit.title = toolsMoreEdit ? '完成' : '编辑常驻工具';
  list.classList.toggle('editing', toolsMoreEdit);
  if (!items.length) {
    list.innerHTML = '<p class="tools-more-empty">全部工具都已显示</p>';
    return;
  }
  list.innerHTML = items.map((b) => {
    const id = b.dataset.tool;
    const label = b.getAttribute('aria-label') || id;
    const key = (b.getAttribute('title') || '').match(/\(([^)]+)\)/)?.[1] || '';
    const on = set.has(id);
    const tail = toolsMoreEdit
      ? `<span class="tools-more-check${on ? ' on' : ''}">${on ? TOOL_MORE_CHECK : TOOL_MORE_PLUS}</span>`
      : `<span class="tools-more-key">${key}</span>`;
    return `<button type="button" class="tools-more-item${on ? ' on' : ''}${ui.tool === id ? ' active' : ''}" data-more-tool="${id}">
      ${b.querySelector('svg')?.outerHTML || ''}<span>${label}</span>${tail}
    </button>`;
  }).join('');
}

function closeToolsMore() {
  const pop = $('#tools-more-pop');
  if (pop) pop.hidden = true;
  const more = $('#tools-more');
  if (more) more.setAttribute('aria-expanded', 'false');
}

function openToolsMore() {
  const pop = $('#tools-more-pop');
  const more = $('#tools-more');
  if (!pop || !more) return;
  if (!pop.hidden) { closeToolsMore(); return; }
  closeToolPopover();
  closeColorPopover();
  closeOnionPopover();
  toolsMoreEdit = false;
  toolVisible = toolVisible || loadToolVisible();
  buildToolsMore();
  pop.hidden = false;
  more.setAttribute('aria-expanded', 'true');
  const anchor = more.getBoundingClientRect();
  placeBeside(pop, $('#tools') || more, { topAnchor: more, gap: 10 });
  pop.style.maxHeight = `${Math.max(120, window.innerHeight - 16)}px`;
  const status = narrowScreen() ? null : $('#statusbar')?.getBoundingClientRect();
  const bottomLimit = status && status.height > 0 ? status.top - 8 : window.innerHeight - 8;
  const box = pop.getBoundingClientRect();
  const top = Math.min(Math.max(8, anchor.top), Math.max(8, bottomLimit - box.height));
  pop.style.top = `${Math.round(top)}px`;
  pop.style.maxHeight = `${Math.max(120, bottomLimit - top)}px`;
}

function toggleToolsMoreEdit() {
  toolsMoreEdit = !toolsMoreEdit;
  buildToolsMore();
}

function pickToolsMoreItem(event) {
  const item = event.target.closest('[data-more-tool]');
  if (!item) return;
  const id = item.dataset.moreTool;
  if (toolsMoreEdit) {
    const set = new Set(toolVisible || TOOL_DEFAULT_VISIBLE);
    if (set.has(id)) {
      if (set.size <= 1) { toast('至少保留一个常驻工具'); return; }
      set.delete(id);
    } else {
      set.add(id);
    }
    toolVisible = [...set];
    saveToolVisible();
    applyToolVisibility();
    buildToolsMore();
    return;
  }
  setTool(id);
  closeToolsMore();
  if (toolHasOptions(id)) toggleToolPopover($('#tools-more'));
}

function initToolRail() {
  toolVisible = loadToolVisible();
  applyToolVisibility();
  buildToolsMore();
  if ($('#tools-more')) $('#tools-more').addEventListener('click', openToolsMore);
  if ($('#tools-more-list')) $('#tools-more-list').addEventListener('click', pickToolsMoreItem);
  if ($('#tools-more-edit')) $('#tools-more-edit').addEventListener('click', toggleToolsMoreEdit);
  document.addEventListener('pixeltool:tool', applyToolVisibility);
  document.addEventListener('pointerdown', (event) => {
    const pop = $('#tools-more-pop');
    if (!pop || pop.hidden) return;
    if (event.target instanceof Element && (pop.contains(event.target) || event.target.closest('#tools-more'))) return;
    closeToolsMore();
  }, true);
  document.addEventListener('keydown', (event) => {
    const pop = $('#tools-more-pop');
    if (event.key !== 'Escape' || !pop || pop.hidden) return;
    closeToolsMore();
    event.preventDefault();
    event.stopPropagation();
  }, true);
  window.addEventListener('resize', closeToolsMore);
}

function wire() {
  loadOnionPrefs();
  loadViewPrefs();
  wireInput();
  setDocHandlers({
    switch: switchDoc,
    close: closeDoc,
    add: () => newTab(state.cw, state.ch),
    rename: (name) => renameActiveDoc(name),
  });

  document.querySelectorAll('.tool[data-tool]').forEach((b) => {
    b.setAttribute('aria-expanded', 'false');
    b.setAttribute('aria-haspopup', 'dialog');
    b.setAttribute('aria-controls', 'tool-popover');
    b.addEventListener('click', () => {
      if (ui.tool === b.dataset.tool && toolHasOptions(b.dataset.tool)) {
        toggleToolPopover(b);
        return;
      }
      setTool(b.dataset.tool);
      closeToolPopover();
      closeColorPopover();
    });
    if (b.dataset.tool === 'pencil' || b.dataset.tool === 'eraser') {
      b.addEventListener('dblclick', (event) => {
        event.preventDefault();
        event.stopPropagation();
        closeToolPopover();
        resetBrushOptions();
      });
    }
  });
  initToolRail();
  const brushSize = $('#brush-size');
  brushSize.addEventListener('input', () => setBrush(Number(brushSize.value)));
  const brushOpacity = $('#brush-opacity');
  brushOpacity.addEventListener('input', () => {
    if (ui.tool === 'eraser') setEraserStrength(Number(brushOpacity.value));
    else setBrushOpacity(Number(brushOpacity.value));
  });
  const pixelPerfect = $('#brush-pixel-perfect');
  if (pixelPerfect) pixelPerfect.addEventListener('change', () => setPixelPerfect(pixelPerfect.checked));
  document.querySelectorAll('[data-shape]').forEach((b) => {
    b.addEventListener('click', () => setBrushShape(b.dataset.shape));
  });
  document.querySelectorAll('[data-symmetry]').forEach((b) => {
    b.addEventListener('click', () => setSymmetry(b.dataset.symmetry));
  });
  const fillTolerance = $('#fill-tolerance');
  fillTolerance.addEventListener('input', () => setFillTolerance(Number(fillTolerance.value)));
  document.querySelectorAll('[data-fill-mode]').forEach((b) => {
    b.addEventListener('click', () => setFillGlobal(b.dataset.fillMode === 'global'));
  });
  document.querySelectorAll('[data-fill-sample]').forEach((b) => {
    b.addEventListener('click', () => setFillSampleComposite(b.dataset.fillSample === 'composite'));
  });
  document.querySelectorAll('[data-sample]').forEach((b) => {
    b.addEventListener('click', () => setSampleCurrentLayer(b.dataset.sample === 'layer'));
  });
  document.querySelectorAll('[data-select-mode]').forEach((b) => {
    b.addEventListener('click', () => {
      ui.selectMode = b.dataset.selectMode;
      updateContextBar();
    });
  });
  document.querySelectorAll('[data-select-sample]').forEach((b) => {
    b.addEventListener('click', () => {
      ui.selectSampleComposite = b.dataset.selectSample === 'composite';
      updateContextBar();
    });
  });
  document.querySelectorAll('[data-transform]').forEach((b) => {
    b.addEventListener('click', () => {
      const action = b.dataset.transform;
      if (action === 'flip-h') selectionEdit(() => flipSelection(true));
      else if (action === 'flip-v') selectionEdit(() => flipSelection(false));
      else if (action === 'rotate-cw') selectionEdit(() => rotateSelection(1));
      else if (action === 'rotate-ccw') selectionEdit(() => rotateSelection(3));
      else if (action === 'rotate-180') selectionEdit(() => rotateSelection(2));
      else if (action === 'scale') enterTransform();
      else if (action === 'crop') cropEdit();
      else if (action === 'commit') commitTransformEdit();
      else if (action === 'cancel') {
        cancelTransform();
        updateContextBar();
        refreshCanvas();
        updateStatus();
      }
    });
  });
  const selectTolerance = $('#select-tolerance');
  if (selectTolerance) {
    selectTolerance.addEventListener('input', () => {
      ui.selectTolerance = Number(selectTolerance.value);
      const out = $('#select-tolerance-value');
      if (out) out.textContent = String(ui.selectTolerance);
    });
  }

  initTimelineResize();
  $('#frame-prev').addEventListener('click', () => selectFrame(ui.frame - 1));
  $('#frame-next').addEventListener('click', () => selectFrame(ui.frame + 1));
  const timelineMore = $('#timeline-more');
  const timelineMoreTriggers = [$('#timeline-more-btn')].filter(Boolean);
  const positionTimelineMore = () => {
    if (!timelineMore || timelineMore.hidden) return;
    const trigger = timelineMoreTriggers[0];
    const host = $('#timeline');
    if (!trigger || !host) return;
    const t = trigger.getBoundingClientRect();
    const h = host.getBoundingClientRect();
    const width = timelineMore.offsetWidth || 212;
    const height = timelineMore.offsetHeight || 0;
    const left = Math.max(8, Math.min(t.left - h.left, h.width - width - 8));
    timelineMore.style.left = `${left}px`;
    timelineMore.style.right = 'auto';
    if (t.top - 8 >= height && t.top > 80) {
      timelineMore.style.bottom = `${h.bottom - t.top + 6}px`;
      timelineMore.style.top = 'auto';
    } else {
      timelineMore.style.top = `${t.bottom - h.top + 6}px`;
      timelineMore.style.bottom = 'auto';
    }
  };
  const setTimelineMore = (open) => {
    if (!timelineMore) return;
    timelineMore.hidden = !open;
    timelineMoreTriggers.forEach((button) => button.setAttribute('aria-expanded', String(open)));
    if (open) requestAnimationFrame(positionTimelineMore);
  };
  window.addEventListener('resize', positionTimelineMore);
  timelineMoreTriggers.forEach((button) => {
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      setTimelineMore(timelineMore?.hidden ?? false);
    });
  });
  timelineMore?.querySelectorAll('[data-tl-action]').forEach((button) => {
    button.addEventListener('click', () => {
      const action = button.dataset.tlAction;
      setTimelineMore(false);
      if (action === 'dup') addFrame(true);
      else if (action === 'del') removeFrame();
      else if (action === 'left') moveFrame(-1);
      else if (action === 'right') moveFrame(1);
      else if (action === 'link') $('#frame-link').click();
      else if (action === 'tag') $('#tag-add').click();
      else if (action === 'multi-mode') toggleCellMultiSelect();
      else if (action === 'batch-link') batchLinkSelectedCells();
      else if (action === 'batch-unlink') batchUnlinkSelectedCells();
      else if (action === 'batch-duration') batchApplyDuration($('#frame-duration').value);
    });
  });
  document.addEventListener('pointerdown', (event) => {
    if (timelineMore?.hidden) return;
    if (event.target.closest('#timeline-more, #timeline-more-btn')) return;
    setTimelineMore(false);
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && timelineMore && !timelineMore.hidden) setTimelineMore(false);
  });
  const playbackPopover = $('#playback-popover');
  const playbackButton = $('#btn-play-settings');
  const setPlaybackOpen = (open) => {
    if (!playbackPopover) return;
    playbackPopover.hidden = !open;
    playbackButton?.setAttribute('aria-expanded', String(open));
    if (open) closeOnionPopover();
  };
  playbackButton?.addEventListener('click', (event) => {
    event.stopPropagation();
    setPlaybackOpen(playbackPopover?.hidden ?? false);
  });
  document.addEventListener('pointerdown', (event) => {
    if (playbackPopover?.hidden) return;
    if (event.target.closest('#playback-popover, #btn-play-settings')) return;
    setPlaybackOpen(false);
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && playbackPopover && !playbackPopover.hidden) setPlaybackOpen(false);
  });
  $('#play-range')?.addEventListener('change', (event) => {
    ui.playTag = event.target.value || null;
    refreshTags();
    updateFrameControls();
  });
  $('#frame-add').addEventListener('click', () => addFrame(false));
  $('#frame-dup').addEventListener('click', () => addFrame(true));
  $('#frame-del').addEventListener('click', removeFrame);
  $('#frame-link').addEventListener('click', () => {
    try {
      const links = JSON.parse(state.session.cel_links_json(layerIndex()));
      const current = links[ui.frame];
      if (current && current.linkGroup) {
        state.session.unlink_cel(layerIndex(), ui.frame);
        afterEdit(true);
        toast('已断链，本帧像素独立');
        return;
      }
      // Link to the nearest earlier frame that has a cel on this layer.
      let target = -1;
      for (let i = ui.frame - 1; i >= 0; i -= 1) {
        if (links[i] && links[i].hasCel) { target = i; break; }
      }
      if (target < 0) { toast('前面没有可链接的帧'); return; }
      state.session.link_cel(layerIndex(), ui.frame, target);
      afterEdit(true);
      toast(`已链接到帧 ${target + 1}（可撤销）`);
    } catch (e) {
      toast(e.message || String(e));
    }
  });
  $('#btn-play').addEventListener('click', togglePlayback);
  document.querySelectorAll('[data-play-mode]').forEach((button) => {
    button.addEventListener('click', () => {
      const wantLoop = button.dataset.playMode === 'loop';
      if (ui.loop !== wantLoop) toggleLoop();
    });
  });
  const onionButton = $('#btn-onion');
  $('#btn-onion-settings')?.addEventListener('click', (event) => {
    event.stopPropagation();
    toggleOnionPopover(event.currentTarget);
  });
  let onionLongPress = false;
  let onionPressTimer = 0;
  const clearOnionPress = () => {
    clearTimeout(onionPressTimer);
    onionPressTimer = 0;
  };
  onionButton.addEventListener('pointerdown', (event) => {
    if (event.pointerType === 'mouse') return;
    clearOnionPress();
    onionPressTimer = setTimeout(() => {
      onionLongPress = true;
      toggleOnionPopover(onionButton);
    }, 550);
  });
  for (const type of ['pointerup', 'pointercancel', 'pointerleave']) {
    onionButton.addEventListener(type, clearOnionPress);
  }
  onionButton.addEventListener('click', () => {
    if (onionLongPress) {
      onionLongPress = false;
      return;
    }
    toggleOnion();
  });
  onionButton.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    toggleOnionPopover(onionButton);
  });
  const bindOnionRange = (id, fn) => {
    const el = $(id);
    if (el) el.addEventListener('input', () => fn(Number(el.value)));
  };
  bindOnionRange('#onion-before', (value) => setOnionPeriod('before', value));
  bindOnionRange('#onion-after', (value) => setOnionPeriod('after', value));
  bindOnionRange('#onion-alpha', setOnionAlpha);
  const onionPrev = $('#onion-prev');
  if (onionPrev) onionPrev.addEventListener('input', () => setOnionColor('prev', onionPrev.value));
  const onionNext = $('#onion-next');
  if (onionNext) onionNext.addEventListener('input', () => setOnionColor('next', onionNext.value));
  const onionCurrent = $('#onion-current-layer');
  if (onionCurrent) onionCurrent.addEventListener('change', () => setOnionCurrentLayer(onionCurrent.checked));
  const onionWrap = $('#onion-wrap');
  if (onionWrap) onionWrap.addEventListener('change', () => setOnionWrap(onionWrap.checked));
  $('#tag-save').addEventListener('click', saveTag);
  $('#tag-delete').addEventListener('click', deleteTag);
  $('#tag-cancel').addEventListener('click', closeTagDialog);
  $('#tag-dialog').addEventListener('pointerdown', (event) => {
    if (event.target === event.currentTarget) closeTagDialog();
  });
  $('#tag-name').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      saveTag();
    }
  });

  $('#frame-duration').addEventListener('change', (e) => {
    if (!setFrameDuration(e.target.value)) refreshTimeline();
  });
  $('#fps-input').addEventListener('change', (e) => {
    if (!applyFps(e.target.value)) refreshTimeline();
  });
  for (const id of ['#frame-duration', '#fps-input']) {
    $(id).addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        e.target.blur();
      }
    });
  }

  function syncBackground() {
    if (state.session) state.background = packedToRgba(state.session.background_color());
  }

  function syncCanvasSize() {
    if (!state.session) return;
    const w = state.session.canvas_width();
    const h = state.session.canvas_height();
    if (w !== state.cw || h !== state.ch) {
      state.cw = w;
      state.ch = h;
      state.imageData = null;
      fitView();
    }
  }

  function undoOnce() {
    if (state.session && state.session.undo()) {
      ui.transform = null;
      updateContextBar();
      syncBackground();
      syncCanvasSize();
      syncSelectionFromSession();
      afterEdit(true);
    }
  }

  function redoOnce() {
    if (state.session && state.session.redo()) {
      ui.transform = null;
      updateContextBar();
      syncBackground();
      syncCanvasSize();
      syncSelectionFromSession();
      afterEdit(true);
    }
  }

  function selectionEdit(run) {
    try {
      if (run()) afterEdit(false);
      else {
        refreshCanvas();
        updateStatus();
      }
    } catch (err) {
      toast(err.message || String(err));
    }
  }

  function cropEdit() {
    try {
      if (!cropSelection()) {
        refreshCanvas();
        updateStatus();
        return;
      }
      state.cw = state.session.canvas_width();
      state.ch = state.session.canvas_height();
      state.imageData = null;
      fitView();
      afterEdit(true);
    } catch (err) {
      toast(err.message || String(err));
    }
  }

  function enterTransform() {
    if (beginTransform()) {
      updateContextBar();
      refreshCanvas();
      updateStatus();
      toast('拖动缩放手柄；Enter 提交 / Esc 取消');
    } else {
      toast('先框选要缩放的内容');
    }
  }

  function commitTransformEdit() {
    try {
      const changed = commitTransform();
      updateContextBar();
      if (changed) afterEdit(false);
      else {
        refreshCanvas();
        updateStatus();
      }
    } catch (err) {
      toast(err.message || String(err));
    }
  }

  function saveNow() {
    cancelScheduledSave();
    autosave(true).then(saveToast);
  }

  // Add into the selected group, or as a sibling inside the selected child's
  // group. One transaction, so "add inside group" is one undo step.
  function addIntoCurrentScope(kind) {
    const layers = JSON.parse(state.session.layers_json());
    const selected = layers.find((layer) => layer.id === ui.layerId);
    const parentGroup = selected ? (selected.isGroup ? selected.id : selected.group || null) : null;
    const parentIndex = parentGroup
      ? layers.findIndex((layer) => layer.id === parentGroup)
      : -1;
    let added = null;
    const apply = () => {
      if (kind === 'group') {
        const groups = layers.filter((layer) => layer.isGroup).length;
        state.session.add_group(`组 ${groups + 1}`);
      } else {
        state.session.add_layer(`图层 ${layers.length + 1}`);
      }
      const after = JSON.parse(state.session.layers_json());
      added = after[after.length - 1];
      if (parentIndex >= 0) {
        const addedIndex = after.findIndex((layer) => layer.id === added.id);
        state.session.set_layer_group(addedIndex, parentIndex);
      }
    };
    try {
      if (parentIndex >= 0) {
        withSessionTransaction(kind === 'group' ? '新建组' : '新建图层', apply);
      } else {
        apply();
      }
      ui.layerId = added.id;
      afterEdit(true);
    } catch (e) {
      toast(e.message || String(e));
    }
  }

  function addLayer() {
    addIntoCurrentScope('layer');
  }

  function addGroup() {
    addIntoCurrentScope('group');
  }

  $('#btn-undo').addEventListener('click', undoOnce);
  $('#btn-redo').addEventListener('click', redoOnce);
  $('#layer-add').addEventListener('click', addLayer);
  $('#layer-group-add').addEventListener('click', addGroup);

  const opacitySlider = $('#layer-opacity');
  const opacityValue = $('#layer-opacity-value');
  opacitySlider.addEventListener('input', () => {
    opacityValue.textContent = opacitySlider.value;
  });
  opacitySlider.addEventListener('change', () => {
    try {
      state.session.set_layer_opacity(layerIndex(), Number(opacitySlider.value));
      afterEdit(false);
    } catch (e) {
      toast(e.message || String(e));
      refreshLayers();
    }
  });

  $('#fg-color').addEventListener('input', (e) => {
    setForeground(hexToRgba(e.target.value));
  });
  $('#bg-color').addEventListener('input', (e) => {
    setBackground(hexToRgba(e.target.value));
  });
  $('#fg-chip').addEventListener('click', () => setActiveColor('fg'));
  $('#bg-chip').addEventListener('click', () => setActiveColor('bg'));
  $('#color-swap').addEventListener('click', swapColors);
  $('#color-reset').addEventListener('click', resetColors);
  $('#color-h').addEventListener('input', () => setColorHue(Number($('#color-h').value)));
  $('#color-h').addEventListener('change', rememberCurrentColor);
  $('#color-a').addEventListener('input', () => setColorAlpha(Number($('#color-a').value)));
  $('#color-a').addEventListener('change', rememberCurrentColor);
  const sv = $('#color-sv');
  let svDragging = false;
  const setFromSv = (event) => {
    const rect = sv.getBoundingClientRect();
    const s = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
    const v = 1 - Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height));
    setColorSv(s, v);
  };
  sv.addEventListener('pointerdown', (event) => {
    svDragging = true;
    sv.setPointerCapture(event.pointerId);
    setFromSv(event);
  });
  sv.addEventListener('pointermove', (event) => {
    if (svDragging) setFromSv(event);
  });
  sv.addEventListener('pointerup', () => {
    svDragging = false;
    rememberCurrentColor();
  });
  sv.addEventListener('pointercancel', () => {
    svDragging = false;
  });
  sv.addEventListener('keydown', (event) => {
    const step = event.shiftKey ? 0.1 : 0.02;
    const base = ui.hsv || { s: 0, v: 1 };
    let s = base.s;
    let v = base.v;
    if (event.key === 'ArrowLeft') s -= step;
    else if (event.key === 'ArrowRight') s += step;
    else if (event.key === 'ArrowUp') v += step;
    else if (event.key === 'ArrowDown') v -= step;
    else return;
    event.preventDefault();
    setColorSv(Math.min(1, Math.max(0, s)), Math.min(1, Math.max(0, v)));
  });
  sv.addEventListener('blur', rememberCurrentColor);
  for (const id of ['#color-s-range', '#color-v-range']) {
    $(id).addEventListener('input', () => {
      setColorSv(
        Number($('#color-s-range').value) / 100,
        Number($('#color-v-range').value) / 100
      );
    });
    $(id).addEventListener('change', rememberCurrentColor);
  }
  window.addEventListener('storage', (event) => {
    if (event.key === 'pixeltool:recent-colors') loadRecentColors();
  });
  const applyRgb = () => {
    setColorRgb(
      Number($('#color-r').value),
      Number($('#color-g').value),
      Number($('#color-b').value)
    );
  };
  for (const id of ['#color-r', '#color-g', '#color-b']) {
    $(id).addEventListener('input', applyRgb);
    $(id).addEventListener('change', rememberCurrentColor);
    $(id).addEventListener('blur', updateColorEditor);
  }
  $('#color-hex').addEventListener('change', (e) => {
    if (setColorHex(e.target.value.trim())) rememberCurrentColor();
    else {
      e.target.blur();
      updateColorEditor();
    }
  });
  $('#color-pin').addEventListener('click', toggleColorPopover);
  document.addEventListener('pointerdown', (event) => {
    const color = $('#color-popover');
    const tool = $('#tool-popover');
    const onion = $('#onion-popover');
    const colorOpen = color && !color.hidden;
    const toolOpen = tool && !tool.hidden;
    const onionOpen = onion && !onion.hidden;
    if (!colorOpen && !toolOpen && !onionOpen) return;
    if (event.target instanceof Element) {
      if (color?.contains(event.target) || tool?.contains(event.target) || onion?.contains(event.target)) return;
      if (event.target.closest('#color-pin') || event.target.closest('.tool[data-tool]') || event.target.closest('#btn-onion')) return;
    }
    closeColorPopover();
    closeToolPopover();
    closeOnionPopover();
  }, true);
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    // The transform box owns Escape even when its options flyout is open.
    if (ui.transform) return;
    if (!colorMenu.hidden) {
      closeColorMenu(true);
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const color = $('#color-popover');
    const tool = $('#tool-popover');
    const onion = $('#onion-popover');
    if ((!color || color.hidden) && (!tool || tool.hidden) && (!onion || onion.hidden)) return;
    closeColorPopover();
    closeToolPopover();
    closeOnionPopover();
    event.preventDefault();
    event.stopPropagation();
  }, true);
  window.addEventListener('resize', () => {
    closeColorPopover();
    closeToolPopover();
    closeOnionPopover();
  });

  function moveSwatch(delta) {
    if (!state.session) return;
    const from = ui.swatch;
    const to = from + delta;
    if (to < 0 || to >= state.session.palette_len()) return;
    try {
      state.session.palette_move(from, to);
      ui.swatch = to;
      afterEdit(true);
    } catch (e) {
      toast('移动失败：' + (e.message || e));
    }
  }

  function addSwatch() {
    if (!state.session) return;
    try {
      const index = state.session.palette_len();
      state.session.palette_insert(index, rgbaToPacked(ui.fg));
      ui.swatch = index;
      afterEdit(true);
    } catch (e) {
      toast('添加失败：' + (e.message || e));
    }
  }

  function removeSwatch() {
    if (!state.session || state.session.palette_len() === 0) return;
    try {
      state.session.palette_remove(ui.swatch);
      afterEdit(true);
    } catch (e) {
      toast('删除失败：' + (e.message || e));
    }
  }

  const colorMore = $('#color-more');
  const colorMenu = $('#color-more-menu');
  function closeColorMenu(focusTrigger = false) {
    colorMenu.hidden = true;
    colorMore.setAttribute('aria-expanded', 'false');
    if (focusTrigger) colorMore.focus();
  }
  colorMore.addEventListener('click', () => {
    const open = colorMenu.hidden;
    colorMenu.hidden = !open;
    colorMore.setAttribute('aria-expanded', String(open));
    if (open) colorMenu.querySelector('[role="menuitem"]')?.focus();
  });
  colorMenu.addEventListener('keydown', (event) => {
    const items = [...colorMenu.querySelectorAll('[role="menuitem"]')];
    const index = items.indexOf(document.activeElement);
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      items[(index + 1) % items.length]?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      items[(index - 1 + items.length) % items.length]?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      items[items.length - 1]?.focus();
    }
  });
  document.addEventListener('pointerdown', (event) => {
    if (colorMenu.hidden) return;
    if (colorMenu.contains(event.target) || colorMore.contains(event.target)) return;
    closeColorMenu();
  }, true);

  function importGpl() {
    closeColorMenu();
    $('#gpl-input').click();
  }

  function exportGpl() {
    closeColorMenu();
    if (!state.session) return;
    const meta = JSON.parse(state.session.palette_meta_json());
    const colors = JSON.parse(state.session.palette_json());
    const rgba = colors.map((hex) => hexToRgba(hex));
    const hasAlpha = rgba.some((color) => color[3] !== 255);
    const lines = [
      'GIMP Palette',
      `Name: ${meta.name || 'Pixweft'}`,
      `Columns: ${meta.columns || 8}`,
    ];
    if (hasAlpha) lines.push('Channels: RGBA');
    lines.push('#');
    for (let index = 0; index < rgba.length; index++) {
      const [r, g, b, a] = rgba[index];
      const channels = hasAlpha
        ? `${String(r).padStart(3)} ${String(g).padStart(3)} ${String(b).padStart(3)} ${String(a).padStart(3)}`
        : `${String(r).padStart(3)} ${String(g).padStart(3)} ${String(b).padStart(3)}`;
      lines.push(`${channels}	${colors[index].slice(0, 7)}`);
    }
    void saveBytes(`${lines.join('\n')}\n`, 'pixeltool.gpl', 'text/plain')
      .catch((e) => toast(`导出失败：${e.message || e}`));
  }

  $('#palette-add').addEventListener('click', addSwatch);
  $('#palette-remove').addEventListener('click', removeSwatch);
  $('#palette-left').addEventListener('click', () => moveSwatch(-1));
  $('#palette-right').addEventListener('click', () => moveSwatch(1));
  $('#palette-import').addEventListener('click', importGpl);
  $('#palette-export').addEventListener('click', exportGpl);
  const PRESETS = {
    db16: ['#140c1c', '#442434', '#30346d', '#4e4a4e', '#854c30', '#346524', '#d04648', '#757161',
      '#597dce', '#d27d2c', '#8595a1', '#6daa2c', '#d2aa99', '#6dc2ca', '#dad45e', '#deeed6'],
    pico8: ['#000000', '#1d2b53', '#7e2553', '#008751', '#ab5236', '#5f574f', '#c2c3c7', '#fff1e8',
      '#ff004d', '#ffa300', '#ffec27', '#00e436', '#29adff', '#83769c', '#ff77a8', '#ffccaa'],
    endesga16: ['#e4a672', '#b86f50', '#743f39', '#3f2832', '#9e2835', '#e53b44', '#fb922b', '#ffe762',
      '#63c64d', '#327345', '#193d3f', '#4f6781', '#afbfd2', '#ffffff', '#2ce8f4', '#0484d1'],
    endesga32: ['#be4a2f', '#d77643', '#ead4aa', '#e4a672', '#b86f50', '#733e39', '#3e2731', '#a22633',
      '#e43b44', '#f77622', '#feae34', '#fee761', '#63c74d', '#3e8948', '#265c42', '#193c3e',
      '#124e89', '#0099db', '#2ce8f5', '#ffffff', '#c0cbdc', '#8b9bb4', '#5a6988', '#3a4466',
      '#262b44', '#181425', '#ff0044', '#68386c', '#b55088', '#f6757a', '#e8b796', '#c28569'],
  };
  const presetNameFor = (colors) => {
    const normalized = colors.map((hex) => String(hex).slice(0, 7).toLowerCase());
    for (const [name, list] of Object.entries(PRESETS)) {
      if (list.length === normalized.length
        && list.every((hex, index) => hex.toLowerCase() === normalized[index])) return name;
    }
    return '';
  };
  const syncPalettePreset = (colors) => {
    const select = $('#palette-preset');
    if (!select || document.activeElement === select) return;
    select.value = presetNameFor(colors);
  };
  document.addEventListener('palettechange', (event) => syncPalettePreset(event.detail?.colors || []));
  $('#palette-preset').addEventListener('change', (event) => {
    const name = event.target.value;
    const colors = PRESETS[name];
    if (!colors || !state.session) {
      event.target.value = '';
      return;
    }
    const lines = ['GIMP Palette', `Name: ${name}`, 'Columns: 8', '#'];
    for (const hex of colors) {
      const [r, g, b] = hexToRgba(hex);
      lines.push(`${String(r).padStart(3)} ${String(g).padStart(3)} ${String(b).padStart(3)}	${hex.slice(0, 7)}`);
    }
    try {
      const result = JSON.parse(state.session.import_gpl(lines.join('\n') + '\n'));
      if (!result.ok) {
        toast('导入失败：' + (result.error && result.error.message ? result.error.message : '文件无效'));
        return;
      }
      ui.swatch = 0;
      afterEdit(true);
      toast(`已替换为 ${name}（可撤销）`);
    } catch (err) {
      toast('预设失败：' + (err.message || err));
    }
  });

  $('#gpl-input').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file || !state.session) return;
    try {
      const result = JSON.parse(state.session.import_gpl(await file.text()));
      if (!result.ok) {
        toast('导入失败：' + (result.error && result.error.message ? result.error.message : '文件无效'));
        return;
      }
      ui.swatch = 0;
      afterEdit(true);
      toast(`已导入 ${result.count} 色`);
    } catch (err) {
      toast('导入失败：' + (err.message || err));
    }
  });

  const NEW_SIZE_KEY = 'pixeltool:new-size';

  function lastNewSize() {
    try {
      const saved = JSON.parse(localStorage.getItem(NEW_SIZE_KEY) || 'null');
      if (saved && saved.w >= 1 && saved.w <= 1024 && saved.h >= 1 && saved.h <= 1024) return saved;
    } catch {
      // ignore a corrupt preference
    }
    return { w: state.cw, h: state.ch };
  }

  function updateNewPreview() {
    const clamp = (value) => Math.max(1, Math.min(1024, Math.round(Number(value) || 1)));
    const w = clamp($('#new-width').value);
    const h = clamp($('#new-height').value);
    const scale = Math.min(72 / w, 72 / h);
    const box = $('#new-preview-box');
    if (box) {
      box.style.width = `${Math.max(8, Math.round(w * scale))}px`;
      box.style.height = `${Math.max(8, Math.round(h * scale))}px`;
    }
    const label = $('#new-preview-size');
    if (label) label.textContent = `${w} × ${h}`;
    document.querySelectorAll('[data-new-size]').forEach((button) => {
      button.classList.toggle('active', w === h && Number(button.dataset.newSize) === w);
    });
  }

  let newDialogFromHome = false;

  function openNewDialog() {
    const size = lastNewSize();
    $('#new-name').value = 'Untitled';
    $('#new-width').value = size.w;
    $('#new-height').value = size.h;
    updateNewPreview();
    $('#new-dialog').hidden = false;
    if (!window.matchMedia('(pointer: coarse)').matches) $('#new-width').focus();
  }

  function closeNewDialog({ restoreHome = false } = {}) {
    $('#new-dialog').hidden = true;
    if (restoreHome && newDialogFromHome) {
      newDialogFromHome = false;
      void openProjectsDialog({ home: true });
    }
    if (!restoreHome) newDialogFromHome = false;
  }

  async function createNewFromDialog() {
    const w = Number($('#new-width').value);
    const h = Number($('#new-height').value);
    const name = $('#new-name').value.trim() || 'Untitled';
    if (!Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1 || w > 1024 || h > 1024) {
      toast('画布尺寸需为 1–1024');
      return;
    }
    await bootSessionGate;
    localStorage.setItem(NEW_SIZE_KEY, JSON.stringify({ w, h }));
    closeNewDialog();
    $('#projects-dialog').hidden = true;
    playPageEnter();
    if (!(await autosave())) {
      toast('保存失败，已取消新建');
      return;
    }
    await newDocument(w, h);
    renameActiveDoc(name);
  }

  function newDocumentFlow(event) {
    newDialogFromHome = Boolean(event?.detail?.fromHome);
    openNewDialog();
  }

  let canvasAnchor = 'c';

  function anchorOffset(anchor, width, height) {
    const dx = width - state.cw;
    const dy = height - state.ch;
    const x = anchor.includes('w') ? 0 : anchor.includes('e') ? dx : Math.floor(dx / 2);
    const y = anchor.includes('n') ? 0 : anchor.includes('s') ? dy : Math.floor(dy / 2);
    return { x, y };
  }

  function updateCanvasHint() {
    const width = Number($('#canvas-width').value);
    const height = Number($('#canvas-height').value);
    const hint = $('#canvas-resize-hint');
    if (!hint) return;
    if (!Number.isInteger(width) || !Number.isInteger(height)
        || width < 1 || height < 1 || width > 1024 || height > 1024) {
      hint.textContent = '尺寸需为 1–1024';
      return;
    }
    if (width === state.cw && height === state.ch) {
      hint.textContent = `尺寸未变 ${width}×${height}`;
      return;
    }
    const offset = anchorOffset(canvasAnchor, width, height);
    const left = Math.max(0, -offset.x);
    const top = Math.max(0, -offset.y);
    const right = Math.min(state.cw, -offset.x + width);
    const bottom = Math.min(state.ch, -offset.y + height);
    const kept = Math.max(0, right - left) * Math.max(0, bottom - top);
    const removed = state.cw * state.ch - kept;
    hint.textContent = removed > 0
      ? `新尺寸 ${width}×${height}；将裁掉画布外 ${removed} 像素`
      : `新尺寸 ${width}×${height}；扩展区保持透明`;
  }

  function syncCanvasBackground() {
    const rgba = packedToRgba(state.session.background_color());
    $('#canvas-bg-color').value = rgbaToHex(rgba);
    $('#canvas-bg-alpha').value = rgba[3];
    $('#canvas-bg-alpha-value').textContent = String(rgba[3]);
  }

  // Reference images are a session-only tracing overlay. They never enter the
  // document, undo history, .pxproj or PNG export.
  const MAX_REFERENCE_BYTES = 20 * 1024 * 1024;
  const MAX_REFERENCE_EDGE = 8192;

  function rememberReference() {
    const doc = activeDoc();
    if (doc) doc.reference = ui.reference;
  }

  function syncReferenceControls() {
    const reference = ui.reference;
    const opacity = $('#reference-opacity');
    const visible = $('#reference-visible');
    const remove = $('#reference-remove');
    if (opacity) {
      opacity.value = String(reference?.opacity ?? 100);
      opacity.disabled = !reference;
    }
    if ($('#reference-opacity-value')) {
      $('#reference-opacity-value').textContent = String(reference?.opacity ?? 100);
    }
    if (visible) {
      visible.checked = reference?.visible ?? true;
      visible.disabled = !reference;
    }
    if (remove) remove.disabled = !reference;
    const hint = $('#reference-hint');
    if (hint) {
      hint.textContent = reference
        ? `参考图：${reference.name}（仅当前工程，不导出；本次会话有效）`
        : '参考图仅当前工程、本次会话有效；不入画布或导出。';
    }
  }

  function removeReference() {
    if (ui.reference?.url) URL.revokeObjectURL(ui.reference.url);
    ui.reference = null;
    rememberReference();
    syncReferenceControls();
    draw();
  }

  function loadReference(file) {
    if (!file) return;
    const typeOk = ['image/png', 'image/jpeg', 'image/webp'].includes(file.type)
      || /\.(png|jpe?g|webp)$/i.test(file.name);
    if (!typeOk) {
      toast('参考图需为 PNG/JPEG/WebP');
      return;
    }
    if (file.size > MAX_REFERENCE_BYTES) {
      toast('参考图超过 20 MiB');
      return;
    }
    const url = URL.createObjectURL(file);
    const targetDoc = activeDoc();
    const image = new Image();
    image.onload = () => {
      if (activeDoc() !== targetDoc) {
        URL.revokeObjectURL(url);
        toast('已切换工程，未添加参考图');
        return;
      }
      if (image.naturalWidth > MAX_REFERENCE_EDGE || image.naturalHeight > MAX_REFERENCE_EDGE) {
        URL.revokeObjectURL(url);
        toast(`参考图尺寸需在 ${MAX_REFERENCE_EDGE}px 以内`);
        return;
      }
      if (ui.reference?.url) URL.revokeObjectURL(ui.reference.url);
      ui.reference = { image, url, name: file.name, opacity: 100, visible: true };
      rememberReference();
      syncReferenceControls();
      draw();
      toast(`已添加参考图 ${file.name}`);
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      toast('无法读取参考图');
    };
    image.src = url;
  }

  function applyZoom(next) {
    const view = $('#view').getBoundingClientRect();
    zoomAt(view.left + view.width / 2, view.top + view.height / 2, next);
    refreshCanvas();
    updateStatus();
    showZoomHud();
  }

  function fitToWindow() {
    fitView();
    refreshCanvas();
    updateStatus();
    showZoomHud();
  }

  function syncZoomMenu() {
    const menu = $('#zoom-menu');
    if (!menu) return;
    const percent = Math.round(ui.zoom * 100);
    menu.querySelectorAll('[data-zoom]').forEach((button) => {
      const value = button.dataset.zoom;
      button.classList.toggle(
        'active',
        value !== 'fit' && Math.abs(Number(value) * 100 - percent) < 1
      );
    });
  }

  function closeZoomMenu(focus = false) {
    const menu = $('#zoom-menu');
    if (!menu || menu.hidden) return;
    menu.hidden = true;
    $('#status-zoom').setAttribute('aria-expanded', 'false');
    if (focus) $('#status-zoom').focus();
  }

  function toggleZoomMenu() {
    const menu = $('#zoom-menu');
    if (!menu) return;
    if (!menu.hidden) {
      closeZoomMenu();
      return;
    }
    syncZoomMenu();
    menu.hidden = false;
    $('#status-zoom').setAttribute('aria-expanded', 'true');
    const anchor = $('#status-zoom').getBoundingClientRect();
    const width = menu.offsetWidth;
    const height = menu.offsetHeight;
    menu.style.left = `${Math.round(Math.max(8, Math.min(
      window.innerWidth - width - 8,
      anchor.left + anchor.width / 2 - width / 2
    )))}px`;
    let top = anchor.top - height - 8;
    if (top < 8) top = anchor.bottom + 8;
    top = Math.min(window.innerHeight - height - 8, top);
    menu.style.top = `${Math.round(Math.max(8, top))}px`;
    menu.querySelector('[role="menuitem"]')?.focus();
  }

  function applyCanvasBackground() {
    const [r, g, b] = hexToRgba($('#canvas-bg-color').value);
    const a = Number($('#canvas-bg-alpha').value);
    try {
      if (!state.session.set_background_color(rgbaToPacked([r, g, b, a]))) return;
    } catch (err) {
      toast(err.message || String(err));
      return;
    }
    state.background = [r, g, b, a];
    afterEdit(true);
  }

  function applyCanvasBackgroundChoice(transparent) {
    if (!state.session) return false;
    const rgba = transparent ? [0, 0, 0, 0] : [255, 255, 255, 255];
    try {
      if (!state.session.set_background_color(rgbaToPacked(rgba))) return false;
    } catch {
      return false;
    }
    state.background = rgba;
    afterEdit(true);
    return true;
  }

  function openCanvasDialog() {
    syncCanvasBackground();
    $('#canvas-grid').checked = ui.grid;
    syncReferenceControls();
    $('#canvas-width').value = state.cw;
    $('#canvas-height').value = state.ch;
    canvasAnchor = 'c';
    document.querySelectorAll('[data-anchor]').forEach((b) => {
      b.classList.toggle('active', b.dataset.anchor === canvasAnchor);
      b.setAttribute('aria-pressed', String(b.dataset.anchor === canvasAnchor));
    });
    updateCanvasHint();
    $('#canvas-dialog').hidden = false;
    $('#canvas-width').focus();
  }

  function closeCanvasDialog() {
    $('#canvas-dialog').hidden = true;
  }

  function applyCanvasEdit(run) {
    try {
      if (!run()) {
        refreshCanvas();
        updateStatus();
        return;
      }
      state.cw = state.session.canvas_width();
      state.ch = state.session.canvas_height();
      state.imageData = null;
      ui.transform = null;
      syncSelectionFromSession();
      updateContextBar();
      fitView();
      afterEdit(true);
      updateStatus();
    } catch (err) {
      toast(err.message || String(err));
    }
  }

  function resizeCanvasFromDialog() {
    const width = Number($('#canvas-width').value);
    const height = Number($('#canvas-height').value);
    if (!Number.isInteger(width) || !Number.isInteger(height)
        || width < 1 || height < 1 || width > 1024 || height > 1024) {
      toast('画布尺寸需为 1–1024');
      return;
    }
    const offset = anchorOffset(canvasAnchor, width, height);
    closeCanvasDialog();
    applyCanvasEdit(() => state.session.resize_canvas(width, height, offset.x, offset.y));
  }

  $('#btn-new').addEventListener('click', newDocumentFlow);
  $('#projects-dialog').addEventListener('projects-new', newDocumentFlow);
  document.querySelectorAll('[data-new-size]').forEach((b) => {
    b.addEventListener('click', () => {
      const size = Number(b.dataset.newSize);
      $('#new-width').value = size;
      $('#new-height').value = size;
      updateNewPreview();
    });
  });
  $('#new-create').addEventListener('click', createNewFromDialog);
  $('#new-cancel').addEventListener('click', () => closeNewDialog({ restoreHome: true }));
  $('#new-swap').addEventListener('click', () => {
    const width = $('#new-width').value;
    $('#new-width').value = $('#new-height').value;
    $('#new-height').value = width;
    updateNewPreview();
  });
  for (const id of ['#new-width', '#new-height']) {
    $(id).addEventListener('input', updateNewPreview);
    $(id).addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        createNewFromDialog();
      }
    });
  }
  $('#btn-canvas').addEventListener('click', openCanvasDialog);
  $('#canvas-cancel').addEventListener('click', closeCanvasDialog);
  document.querySelectorAll('[data-anchor]').forEach((b) => {
    b.addEventListener('click', () => {
      canvasAnchor = b.dataset.anchor;
      document.querySelectorAll('[data-anchor]').forEach((other) => {
        other.classList.toggle('active', other === b);
        other.setAttribute('aria-pressed', String(other === b));
      });
      updateCanvasHint();
    });
  });
  $('#canvas-width').addEventListener('input', updateCanvasHint);
  $('#canvas-height').addEventListener('input', updateCanvasHint);
  $('#canvas-bg-alpha').addEventListener('input', () => {
    $('#canvas-bg-alpha-value').textContent = $('#canvas-bg-alpha').value;
  });
  $('#canvas-bg-apply').addEventListener('click', applyCanvasBackground);
  $('#canvas-bg-transparent').addEventListener('click', () => {
    $('#canvas-bg-alpha').value = '0';
    $('#canvas-bg-alpha-value').textContent = '0';
    applyCanvasBackground();
  });
  $('#canvas-grid').addEventListener('change', () => {
    setGrid($('#canvas-grid').checked);
    const settingsGrid = $('#settings-grid');
    if (settingsGrid) settingsGrid.checked = ui.grid;
  });
  $('#reference-choose').addEventListener('click', () => $('#reference-file').click());
  $('#reference-file').addEventListener('change', (event) => {
    const file = event.target.files && event.target.files[0];
    event.target.value = '';
    loadReference(file);
  });
  $('#reference-remove').addEventListener('click', removeReference);
  $('#reference-opacity').addEventListener('input', () => {
    if (!ui.reference) return;
    ui.reference.opacity = Number($('#reference-opacity').value);
    rememberReference();
    $('#reference-opacity-value').textContent = String(ui.reference.opacity);
    draw();
  });
  $('#reference-visible').addEventListener('change', () => {
    if (!ui.reference) return;
    ui.reference.visible = $('#reference-visible').checked;
    rememberReference();
    draw();
  });
  $('#canvas-resize').addEventListener('click', resizeCanvasFromDialog);
  for (const id of ['#canvas-width', '#canvas-height']) {
    $(id).addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        resizeCanvasFromDialog();
      }
    });
  }
  $('#canvas-trim').addEventListener('click', () => {
    closeCanvasDialog();
    applyCanvasEdit(() => state.session.trim_canvas());
  });
  $('#canvas-scale').addEventListener('click', () => {
    const [num, den] = $('#canvas-scale-factor').value.split('/').map(Number);
    closeCanvasDialog();
    applyCanvasEdit(() => state.session.scale_canvas(num, den));
  });
  $('#canvas-flip-h').addEventListener('click', () => {
    closeCanvasDialog();
    applyCanvasEdit(() => state.session.flip_canvas(true));
  });
  $('#canvas-flip-v').addEventListener('click', () => {
    closeCanvasDialog();
    applyCanvasEdit(() => state.session.flip_canvas(false));
  });
  for (const [id, quarter] of [['canvas-rotate-cw', 1], ['canvas-rotate-ccw', 3], ['canvas-rotate-180', 2]]) {
    $(`#${id}`).addEventListener('click', () => {
      closeCanvasDialog();
      applyCanvasEdit(() => state.session.rotate_canvas(quarter));
    });
  }
  $('#btn-duplicate').addEventListener('click', () => { duplicateDocument(); });
  $('#btn-delete-project').addEventListener('click', () => {
    setMoreOpen(false);
    void deleteActiveProject();
  });

  $('#btn-copy').addEventListener('click', copySelection);
  $('#btn-cut').addEventListener('click', cutSelection);
  $('#btn-paste').addEventListener('click', pasteClipboard);
  $('#btn-delete-selection').addEventListener('click', deleteSelection);
  $('#file-input').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (file) await runSettingsImport(() => openFile(file));
  });

  $('#btn-save').addEventListener('click', saveNow);
  setTool(ui.tool);
  setBrush(ui.brush, false);
  updateContextBar();
  loadRecentColors();
  updateColorEditor();
  $('#status-save').addEventListener('click', saveNow);
  $('#topbar-save-state').addEventListener('click', saveNow);
  $('#btn-home').addEventListener('click', () => openProjectsDialog({ home: true }));
  $('#btn-palette-top').addEventListener('click', openCommandPalette);
  window.addEventListener('offline', () => { updateSaveStatus(); toast('已离线：仍会保存到本机'); });
  window.addEventListener('online', () => { updateSaveStatus(); toast('已恢复在线'); });
  $('#btn-export-project').addEventListener('click', exportProject);
  $('#btn-import-layer').addEventListener('click', () => $('#layer-file-input').click());
  $('#layer-file-input').addEventListener('change', async (event) => {
    const file = event.target.files && event.target.files[0];
    event.target.value = '';
    if (file) await importPngAsLayer(file);
  });
  for (const id of [
    '#export-format', '#export-scale', '#export-range', '#export-tag',
    '#export-background', '#export-loop', '#export-columns',
    '#export-spacing', '#export-margin', '#export-padding',
    '#export-extrude', '#export-template',
    '#export-package',
  ]) {
    $(id).addEventListener('input', () => syncExportFields());
    $(id).addEventListener('change', () => syncExportFields());
  }
  $('#export-sheet-preset').addEventListener(
    'change',
    () => applySheetPreset($('#export-sheet-preset').value)
  );
  $('#export-cancel').addEventListener('click', closeExportDialog);
  $('#export-run').addEventListener('click', () => runExport());
  document.addEventListener('pointerdown', (event) => {
    if ($('#export-dialog').hidden) return;
    if (event.target === $('#export-dialog')) closeExportDialog();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || $('#export-dialog').hidden) return;
    closeExportDialog();
    event.preventDefault();
    event.stopPropagation();
  }, true);
  $('#settings-build').textContent = BUILD;

  function cycleDoc(delta) {
    const index = state.docs.findIndex((doc) => doc.id === state.activeDocId);
    if (index < 0 || state.docs.length < 2) return;
    const next = state.docs[(index + delta + state.docs.length) % state.docs.length];
    switchDoc(next.id);
  }

  // One registry feeds the command palette and the keyboard. Document edits
  // still go through the wasm Session; these are shell actions.
  setCommandErrorHandler((error) => toast(error.message || String(error)));
  const commands = [
    { id: 'doc.newTab', title: '新建标签页', group: '文档', run: () => newTab(state.cw, state.ch) },
    { id: 'doc.close', title: '关闭当前标签页', group: '文档', run: () => closeDoc(state.activeDocId) },
    { id: 'doc.prev', title: '上一个文档', group: '文档', run: () => cycleDoc(-1) },
    { id: 'doc.next', title: '下一个文档', group: '文档', run: () => cycleDoc(1) },
    { id: 'file.new', title: '新建工程', group: '文件', run: newDocumentFlow },
    { id: 'doc.duplicate', title: '复制工程', group: '文件', run: duplicateDocument },
    { id: 'canvas.open', title: '画布…', group: '画布', run: openCanvasDialog },
    { id: 'canvas.trim', title: '裁透明边', group: '画布', run: () => applyCanvasEdit(() => state.session.trim_canvas()) },
    { id: 'canvas.flipH', title: '画布水平翻转', group: '画布', run: () => applyCanvasEdit(() => state.session.flip_canvas(true)) },
    { id: 'canvas.flipV', title: '画布垂直翻转', group: '画布', run: () => applyCanvasEdit(() => state.session.flip_canvas(false)) },
    { id: 'canvas.rotateCw', title: '画布顺时针 90°', group: '画布', run: () => applyCanvasEdit(() => state.session.rotate_canvas(1)) },
    { id: 'canvas.rotateCcw', title: '画布逆时针 90°', group: '画布', run: () => applyCanvasEdit(() => state.session.rotate_canvas(3)) },
    { id: 'canvas.rotate180', title: '画布旋转 180°', group: '画布', run: () => applyCanvasEdit(() => state.session.rotate_canvas(2)) },
    { id: 'file.open', title: '工程库', group: '文件', run: () => openProjectsDialog({ home: false }) },
    { id: 'file.save', title: '保存', group: '文件', keys: 'Mod+S', run: saveNow },
    { id: 'file.exportProject', title: '导出工程（.pxproj）', group: '文件', run: exportProject },
    { id: 'file.exportPng', title: '导出…（PNG/GIF/APNG/精灵表）', group: '文件', run: exportPngFlow },
    { id: 'file.backup', title: '备份全部工程（.zip）', group: '文件', run: backupAllProjects },
    { id: 'file.importLayer', title: '导入 PNG 为图层', group: '文件', run: () => $('#layer-file-input').click() },
    { id: 'file.importGpl', title: '导入 GIMP 调色板（.gpl）', group: '文件', run: importGpl },
    { id: 'edit.undo', title: '撤销', group: '编辑', keys: 'Mod+Z', run: undoOnce },
    { id: 'edit.redo', title: '重做', group: '编辑', keys: ['Mod+Shift+Z', 'Mod+Y'], run: redoOnce },
    { id: 'edit.copy', title: '复制选区', group: '编辑', keys: 'Mod+C', run: copySelection },
    { id: 'edit.cut', title: '剪切选区', group: '编辑', keys: 'Mod+X', run: cutSelection },
    { id: 'edit.paste', title: '粘贴', group: '编辑', keys: 'Mod+V', run: pasteClipboard },
    {
      id: 'edit.deleteSelection',
      title: '删除选区内容',
      group: '编辑',
      keys: ['Delete', 'Backspace'],
      run: deleteSelection,
      enabled: () => !!ui.selection,
    },
    { id: 'edit.selectAll', title: '全选', group: '编辑', keys: 'Mod+A', run: () => { selectAll(); refreshCanvas(); updateStatus(); } },
    { id: 'edit.deselect', title: '取消选区', group: '编辑', keys: 'Mod+D', run: () => { clearSelection(); refreshCanvas(); updateStatus(); } },
    { id: 'edit.invertSelection', title: '反选', group: '编辑', run: () => { invertSelection(); refreshCanvas(); updateStatus(); } },
    { id: 'selection.flipH', title: '水平翻转选区', group: '选区', keys: 'Shift+H', run: () => selectionEdit(() => flipSelection(true)), enabled: () => !!ui.selection },
    { id: 'selection.flipV', title: '垂直翻转选区', group: '选区', keys: 'Shift+V', run: () => selectionEdit(() => flipSelection(false)), enabled: () => !!ui.selection },
    { id: 'selection.rotateCw', title: '选区顺时针 90°', group: '选区', run: () => selectionEdit(() => rotateSelection(1)), enabled: () => !!ui.selection },
    { id: 'selection.rotateCcw', title: '选区逆时针 90°', group: '选区', run: () => selectionEdit(() => rotateSelection(3)), enabled: () => !!ui.selection },
    { id: 'selection.rotate180', title: '选区旋转 180°', group: '选区', run: () => selectionEdit(() => rotateSelection(2)), enabled: () => !!ui.selection },
    { id: 'selection.transform', title: '选区缩放手柄', group: '选区', keys: 'T', run: enterTransform, enabled: () => !!ui.selection },
    { id: 'selection.crop', title: '裁剪到选区', group: '选区', run: cropEdit, enabled: () => !!ui.selection },
    { id: 'tool.pencil', title: '铅笔', group: '工具', keys: 'B', run: () => setTool('pencil') },
    { id: 'tool.eraser', title: '橡皮', group: '工具', keys: 'E', run: () => setTool('eraser') },
    { id: 'tool.fill', title: '油漆桶', group: '工具', keys: 'G', run: () => setTool('fill') },
    { id: 'tool.eyedropper', title: '取色', group: '工具', keys: 'I', run: () => setTool('eyedropper') },
    { id: 'tool.select', title: '矩形选区', group: '工具', keys: 'R', run: () => setTool('select') },
    { id: 'tool.selectEllipse', title: '椭圆选区', group: '工具', keys: 'Shift+R', run: () => setTool('select-ellipse') },
    { id: 'tool.selectLasso', title: '套索选区', group: '工具', keys: 'Q', run: () => setTool('select-lasso') },
    { id: 'tool.selectWand', title: '魔棒', group: '工具', keys: 'W', run: () => setTool('select-wand') },
    { id: 'tool.move', title: '移动', group: '工具', keys: 'V', run: () => setTool('move') },
    { id: 'tool.hand', title: '抓手', group: '工具', keys: 'H', run: () => setTool('hand') },
    { id: 'tool.line', title: '直线', group: '工具', keys: 'L', run: () => setTool('line') },
    { id: 'tool.rect', title: '矩形', group: '工具', keys: 'U', run: () => setTool('rect') },
    { id: 'tool.ellipse', title: '椭圆', group: '工具', keys: 'O', run: () => setTool('ellipse') },
    { id: 'color.swap', title: '交换前景/背景', group: '颜色', keys: 'X', run: swapColors },
    { id: 'color.reset', title: '重置黑/白', group: '颜色', keys: 'D', run: resetColors },
    { id: 'brush.1', title: '笔刷 1px', group: '笔刷', keys: '1', run: () => setBrush(1) },
    { id: 'brush.2', title: '笔刷 2px', group: '笔刷', keys: '2', run: () => setBrush(2) },
    { id: 'brush.3', title: '笔刷 3px', group: '笔刷', keys: '3', run: () => setBrush(3) },
    { id: 'brush.4', title: '笔刷 4px', group: '笔刷', keys: '4', run: () => setBrush(4) },
    { id: 'frame.add', title: '新增空帧', group: '帧', run: () => addFrame(false) },
    { id: 'frame.duplicate', title: '复制当前帧', group: '帧', run: () => addFrame(true) },
    { id: 'frame.remove', title: '删除当前帧', group: '帧', run: removeFrame },
    { id: 'frame.left', title: '当前帧左移', group: '帧', run: () => moveFrame(-1) },
    { id: 'frame.right', title: '当前帧右移', group: '帧', run: () => moveFrame(1) },
    { id: 'frame.prev', title: '上一帧', group: '帧', keys: ',', run: () => selectFrame(ui.frame - 1) },
    { id: 'frame.next', title: '下一帧', group: '帧', keys: '.', run: () => selectFrame(ui.frame + 1) },
    { id: 'frame.first', title: '第一帧', group: '帧', keys: 'Home', run: () => selectFrame(0) },
    { id: 'frame.last', title: '最后一帧', group: '帧', keys: 'End', run: () => selectFrame(99999) },
    { id: 'frame.play', title: '播放 / 停止', group: '帧', run: togglePlayback },
    { id: 'frame.loop', title: '循环播放', group: '帧', run: toggleLoop },
    { id: 'frame.onion', title: '洋葱皮', group: '帧', run: toggleOnion },
    { id: 'tag.add', title: '新建动画标签', group: '帧', run: () => openTagDialog(null) },
    { id: 'layer.add', title: '新增图层', group: '图层', run: addLayer },
    { id: 'layer.addGroup', title: '新增图层组', group: '图层', run: addGroup },
    { id: 'palette.add', title: '把前景色加入色板', group: '调色板', run: addSwatch },
    { id: 'palette.remove', title: '删除选中色', group: '调色板', run: removeSwatch },
    { id: 'palette.left', title: '选中色左移', group: '调色板', run: () => moveSwatch(-1) },
    { id: 'palette.right', title: '选中色右移', group: '调色板', run: () => moveSwatch(1) },
    { id: 'view.zoomIn', title: '放大', group: '视图', keys: ['+', '='], run: zoomIn },
    { id: 'view.zoomOut', title: '缩小', group: '视图', keys: '-', run: zoomOut },
    { id: 'view.fit', title: '适合窗口', group: '视图', keys: 'Mod+0', run: fitToWindow },
    { id: 'view.100', title: '缩放 100%', group: '视图', keys: 'Mod+1', run: () => applyZoom(1) },
    { id: 'view.zoom25', title: '缩放 25%', group: '视图', run: () => applyZoom(0.25) },
    { id: 'view.zoom50', title: '缩放 50%', group: '视图', run: () => applyZoom(0.5) },
    { id: 'view.zoom200', title: '缩放 200%', group: '视图', run: () => applyZoom(2) },
    { id: 'view.zoom400', title: '缩放 400%', group: '视图', run: () => applyZoom(4) },
    { id: 'view.zoom800', title: '缩放 800%', group: '视图', run: () => applyZoom(8) },
    { id: 'view.grid', title: '像素网格开关', group: '视图', run: () => setGrid(!ui.grid) },
    { id: 'view.panels', title: '显示 / 隐藏面板', group: '视图', run: togglePanels },
    {
      id: 'view.timeline',
      title: '显示 / 关闭时间轴',
      group: '视图',
      run: () => setTimelineOpen(!timelineOpen()),
    },
    {
      id: 'view.commands',
      title: '命令面板',
      group: '视图',
      keys: 'Mod+Shift+P',
      run: () => {
        setMoreOpen(false);
        openCommandPalette();
      },
    },
    { id: 'app.settings', title: '设置', group: '应用', run: openSettings },
    { id: 'app.about', title: '关于 Pixweft', group: '应用', run: () => openSettings('about', { detail: true }) },
  ];
  commands.forEach(register);

  let openHelpButton = null;
  const closeSettingsHelp = () => {
    const pop = $('#settings-help-popover');
    if (!pop || pop.hidden) return;
    pop.hidden = true;
    if (openHelpButton) openHelpButton.setAttribute('aria-expanded', 'false');
    openHelpButton = null;
  };
  const positionSettingsHelp = (button) => {
    const pop = $('#settings-help-popover');
    if (!pop) return;
    const margin = 12;
    const gap = 8;
    pop.style.maxWidth = `${Math.min(360, innerWidth - margin * 2)}px`;
    pop.style.left = '0px';
    pop.style.top = '0px';
    const rect = button.getBoundingClientRect();
    const box = pop.getBoundingClientRect();
    const left = Math.min(Math.max(rect.left, margin), Math.max(margin, innerWidth - box.width - margin));
    let top = rect.bottom + gap;
    if (top + box.height > innerHeight - margin) top = Math.max(margin, rect.top - box.height - gap);
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
  };
  const toggleSettingsHelp = (button) => {
    const pop = $('#settings-help-popover');
    const text = $('#settings-help-popover-text');
    if (!pop || !text) return;
    if (openHelpButton === button && !pop.hidden) {
      closeSettingsHelp();
      return;
    }
    const source = document.getElementById(button.dataset.helpSource || '');
    if (!source) return;
    closeSettingsHelp();
    openHelpButton = button;
    text.textContent = source.textContent;
    button.setAttribute('aria-expanded', 'true');
    pop.hidden = false;
    positionSettingsHelp(button);
  };
  $('#settings-dialog').addEventListener('click', (event) => {
    const button = event.target.closest('.settings-help-btn');
    if (!button) return;
    event.preventDefault();
    toggleSettingsHelp(button);
  });
  document.addEventListener('pointerdown', (event) => {
    if (!openHelpButton) return;
    if (event.target.closest('#settings-help-popover') || event.target.closest('.settings-help-btn')) return;
    closeSettingsHelp();
  }, true);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && openHelpButton) {
      event.preventDefault();
      event.stopPropagation();
      closeSettingsHelp();
    }
  }, true);
  window.addEventListener('resize', closeSettingsHelp);
  $('.settings-content')?.addEventListener('scroll', closeSettingsHelp, { passive: true });
  $('#gallery-settings').addEventListener('click', () => openSettings());
  $('#home-sync').addEventListener('click', () => openSettings('sync', { detail: true }));
  // The capsule is the mobile navigation bar: it floats above the settings
  // page, so Home and Settings can be switched at any time. It only exists
  // while the Home screen is on, so the editor never shows it.
  function syncHomeNav() {
    const nav = $('#home-nav');
    if (!nav) return;
    const home = $('#projects-dialog');
    const settings = $('#settings-dialog');
    const homeOpen = Boolean(home && !home.hidden);
    document.documentElement.dataset.homeNav = homeOpen ? 'on' : 'off';
    const tab = settings && !settings.hidden ? 'settings' : 'home';
    nav.dataset.active = tab;
    for (const item of nav.querySelectorAll('[data-home-tab]')) {
      if (item.dataset.homeTab === tab) item.setAttribute('aria-current', 'page');
      else item.removeAttribute('aria-current');
    }
  }
  for (const target of [$('#projects-dialog'), $('#settings-dialog')]) {
    if (!target || typeof MutationObserver !== 'function') continue;
    new MutationObserver(() => syncHomeNav()).observe(target, {
      attributes: true,
      attributeFilter: ['hidden'],
    });
  }
  syncHomeNav();
  $('#home-nav').addEventListener('click', (event) => {
    const tab = event.target.closest('[data-home-tab]');
    if (!tab) return;
    const settings = $('#settings-dialog');
    const settingsOpen = Boolean(settings && !settings.hidden);
    const closeSettings = () => {
      if (!settingsOpen) return;
      closeSettingsHelp();
      settings.hidden = true;
    };
    if (tab.dataset.homeTab === 'home') {
      closeSettings();
      const shell = $('#projects-dialog .home-shell');
      if (shell) shell.scrollTop = 0;
    } else if (tab.dataset.homeTab === 'new') {
      closeSettings();
      $('#projects-new').click();
    } else if (tab.dataset.homeTab === 'settings') {
      if (!settingsOpen) {
        openSettings();
        return;
      }
      // Already in settings: from a subpage the tab returns to the category
      // list, on the list itself it stays where it is.
      const shell = $('#settings-shell');
      if (shell && (shell.classList.contains('cat-open') || shell.classList.contains('theme-editing'))) {
        $('#settings-back').click();
      }
    }
    syncHomeNav();
  });
  $('#home-nav').addEventListener('animationend', (event) => {
    if (event.target === event.currentTarget) event.currentTarget.classList.remove('enter');
  });
  $('#settings-close').addEventListener('click', () => { closeSettingsHelp(); $('#settings-dialog').hidden = true; });
  $('#settings-back').addEventListener('click', () => {
    closeSettingsHelp();
    if (themeDraft) {
      void cancelThemeEditor({ navigate: true, notify: true });
      return;
    }
    const active = document.querySelector('[data-settings-panel].on')?.dataset.settingsPanel;
    selectSettingsCategory(active && active !== 'theme-editor' ? active : 'appearance', false);
  });
  // Any close path (close button, Escape, import picker, category) must drop the
  // unsaved editor preview back to the saved theme.
  new MutationObserver(() => {
    if ($('#settings-dialog').hidden) closeSettingsHelp();
    if ($('#settings-dialog').hidden && themeDraft) void cancelThemeEditor({ navigate: false, notify: true });
  }).observe($('#settings-dialog'), { attributes: true, attributeFilter: ['hidden'] });
  document.querySelectorAll('[data-settings-cat]').forEach((b) => {
    b.addEventListener('click', () => {
      closeSettingsHelp();
      selectSettingsCategory(b.dataset.settingsCat, true);
    });
  });
  const importDialog = $('#import-dialog');
  const closeImportChooser = () => { importDialog.hidden = true; };
  const chooseImportFolder = async () => {
    closeImportChooser();
    if (!isDesktop()) {
      $('#folder-input').click();
      return;
    }
    try {
      const files = await pickFolderFiles();
      if (files === null) return;
      if (!files.length) {
        toast('文件夹里没有 .pxproj 工程文件');
        return;
      }
      await runSettingsImport(() => importFolderFiles(files));
    } catch (e) {
      toast(`无法导入文件夹：${e.message || e}`);
    }
  };
  $('#settings-import').addEventListener('click', () => {
    // The settings page stays open behind the chooser: the import ends on
    // the page it started on.
    $('#projects-dialog').hidden = true;
    importDialog.hidden = false;
    $('#import-choose-file').focus();
  });
  $('#import-choose-file').addEventListener('click', () => {
    closeImportChooser();
    $('#file-input').click();
  });
  $('#import-choose-folder').addEventListener('click', () => { void chooseImportFolder(); });
  $('#import-cancel').addEventListener('click', closeImportChooser);
  $('#folder-input').addEventListener('change', async (event) => {
    const files = Array.from(event.target.files || []);
    event.target.value = '';
    try {
      const entries = await readFolderEntries(files);
      await runSettingsImport(() => importFolderFiles(entries));
    } catch (e) {
      toast(`无法导入文件夹：${e.message || e}`);
    }
  });
  $('#settings-backup').addEventListener('click', () => {
    $('#settings-dialog').hidden = true;
    void backupAllProjects();
  });
  $('#btn-timeline-toggle').addEventListener('click', () => {
    setTimelineOpen(!timelineOpen());
    setMoreOpen(false);
  });
  $('#timeline-close').addEventListener('click', () => setTimelineOpen(false));
  $('#sync-provider').addEventListener('change', () => {
    syncFormProviderUi($('#sync-provider').value, null);
  });
  $('#sync-save').addEventListener('click', () => {
    try {
      const provider = $('#sync-provider').value;
      if (!syncProviderSupported(provider)) {
        throw new Error('当前网页/PWA 不支持 WebDAV，请改用 GitHub 或 Gitee');
      }
      const webdav = provider === 'webdav';
      saveCredentials({
        provider,
        repo: $('#sync-repo').value.trim(),
        token: webdav ? '' : $('#sync-token').value.trim(),
        username: webdav ? $('#sync-username').value.trim() : '',
        password: webdav ? $('#sync-password').value.trim() : '',
      });
      syncFormProviderUi(provider, credentialInfo());
      toast('同步已启用');
      updateSyncSettings();
      updateCloudHint();
    } catch (e) {
      toast(e.message || String(e));
    }
  });
  $('#sync-clear').addEventListener('click', () => {
    clearCredentials();
    $('#sync-provider').value = 'gitee';
    $('#sync-repo').value = '';
    syncFormProviderUi('gitee', null);
    updateSyncSettings();
    updateCloudHint();
    toast('已清除同步凭据');
  });
  $('#cloud-refresh').addEventListener('click', refreshCloudList);
  $('#sync-now').addEventListener('click', manualSync);
  $('#sync-all').addEventListener('click', () => { void syncAllProjects(); });
  $('#sync-preview-confirm').addEventListener('click', () => { void syncAllProjects({ confirm: true }); });
  $('#sync-preview-cancel').addEventListener('click', () => {
    hideSyncPreview();
    toast('已取消首次同步');
  });
  $('#btn-export').addEventListener('click', exportPngFlow);

  $('#doc-name').addEventListener('change', () => {
    renameActiveDoc($('#doc-name').value);
  });

  $('#btn-menu').addEventListener('click', () => {
    const panels = $('#panels');
    const open = narrowScreen()
      ? !panels.classList.contains('open')
      : panels.classList.contains('collapsed');
    setPanelsOpen(open);
  });
  $('#panels-close').addEventListener('click', () => setPanelsOpen(false));
  $('#panel-scrim').addEventListener('click', () => setPanelsOpen(false));

  $('#save-notice-ok').addEventListener('click', () => hideSaveNotice());

  $('#status-selection').addEventListener('click', () => {
    clearSelection();
    refreshCanvas();
    updateStatus();
  });
  $('#select-clear').addEventListener('click', () => {
    clearSelection();
    refreshCanvas();
    updateStatus();
    updateContextBar();
  });

  const zoomMenu = $('#zoom-menu');
  $('#status-zoom').addEventListener('click', () => toggleZoomMenu());
  $('#status-zoom').addEventListener('dblclick', (event) => {
    event.preventDefault();
    applyZoom(1);
    closeZoomMenu();
  });
  zoomMenu.addEventListener('click', (event) => {
    const item = event.target.closest('[data-zoom]');
    if (!item) return;
    if (item.dataset.zoom === 'fit') fitToWindow();
    else applyZoom(Number(item.dataset.zoom));
    closeZoomMenu(true);
  });
  document.addEventListener('pointerdown', (event) => {
    if (zoomMenu.hidden) return;
    if (event.target.closest('#zoom-menu') || event.target.closest('#status-zoom')) return;
    closeZoomMenu();
  }, true);
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || zoomMenu.hidden) return;
    closeZoomMenu(true);
    event.preventDefault();
    event.stopPropagation();
  }, true);
  window.addEventListener('resize', () => closeZoomMenu());

  // More menu: create/open/export live here so the top bar stays four slots.
  $('#btn-more').addEventListener('click', () => setMoreOpen($('#more-menu').hidden));
  $('#more-menu').addEventListener('click', (e) => {
    if (e.target.closest('button')) setMoreOpen(false);
  });
  document.addEventListener('pointerdown', (e) => {
    if ($('#more-menu').hidden) return;
    if (e.target.closest('#more-menu') || e.target.closest('#btn-more')) return;
    setMoreOpen(false);
  });

  window.addEventListener('layoutchange', () => {
    $('#panels').classList.remove('open', 'collapsed');
    setPanelsOpen(layoutMode() === 'desktop');
    syncHandControls();
    if (state.session) {
      fitView();
      refreshCanvas();
    }
    // A rotation while Settings is open must re-evaluate the mobile push
    // layout; otherwise the editor can end up behind the category list.
    const dialog = $('#settings-dialog');
    if (dialog && !dialog.hidden) {
      const shell = $('#settings-shell');
      const editing = shell.classList.contains('theme-editing');
      const panel = document.querySelector('[data-settings-panel].on')?.dataset.settingsPanel || 'appearance';
      const detail = editing || shell.classList.contains('cat-open') || panel !== 'appearance';
      selectSettingsCategory(editing ? 'theme-editor' : panel, detail, { focus: false });
    }
  });
  setPanelsOpen(layoutMode() === 'desktop');
  syncHandControls();
  syncThemeControls();
  document.querySelectorAll('[data-theme-choice]').forEach((button) => {
    button.addEventListener('click', () => {
      applyTheme(button.dataset.themeChoice, { persist: true });
      syncThemeControls();
    });
  });
  document.addEventListener('themechange', syncThemeControls);
  $('#settings-search')?.addEventListener('input', runSettingsSearch);
  document.addEventListener('keydown', (event) => {
    const dialog = $('#settings-dialog');
    if (!dialog || dialog.hidden) return;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') {
      event.preventDefault();
      $('#settings-search')?.focus();
    }
  });
  document.querySelectorAll('#settings-dialog [data-hand]').forEach((button) => {
    button.addEventListener('click', () => {
      setHand(button.dataset.hand);
      syncHandControls();
    });
  });
  $('#export-trace').addEventListener('change', () => syncExportFields());
  $('#export-trace-regen').addEventListener('click', () => regenerateExportTrace());
  $('#author-trace-export').addEventListener('click', exportTraceLedgerFile);
  $('#author-trace-clear').addEventListener('click', (event) => clearTraceLedgerFlow(event.currentTarget));
  $('#author-save').addEventListener('click', saveAuthorForm);
  $('#author-signature-choose').addEventListener('click', () => $('#author-signature-file').click());
  $('#author-signature-remove').addEventListener('click', () => {
    authorSignature = '';
    syncAuthorSignaturePreview();
  });
  $('#author-signature-file').addEventListener('change', (event) => {
    const file = event.target.files && event.target.files[0];
    event.target.value = '';
    if (!file) return;
    if (!/^image\/(png|webp|jpeg)$/.test(file.type)) {
      toast('签名图只支持 PNG / WebP / JPEG');
      return;
    }
    if (file.size > SIGNATURE_MAX_BYTES) {
      toast('签名图不能超过 64 KiB');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      authorSignature = String(reader.result || '');
      syncAuthorSignaturePreview();
    };
    reader.onerror = () => toast('签名图读取失败');
    reader.readAsDataURL(file);
  });
  $('#export-preset').addEventListener('change', () => applyExportPreset($('#export-preset').value));
  $('#export-watermark-opacity').addEventListener('input', () => {
    $('#export-watermark-opacity-value').textContent = `${$('#export-watermark-opacity').value}%`;
  });

  $('#settings-grid').addEventListener('change', () => {
    setGrid($('#settings-grid').checked);
    $('#canvas-grid').checked = ui.grid;
  });
  $('#settings-timeline').addEventListener('change', () => {
    setJSON(PREF_KEYS.timelineDefault, $('#settings-timeline').checked);
  });
  document.querySelectorAll('[data-new-bg]').forEach((button) => {
    button.addEventListener('click', () => {
      const transparent = button.dataset.newBg === 'transparent';
      setJSON(PREF_KEYS.newBackground, transparent ? 'transparent' : 'white');
      const applied = applyCanvasBackgroundChoice(transparent);
      syncEditorPrefs();
      const future = transparent ? '透明底（显示棋盘格）' : '白底';
      toast(applied
        ? `当前画布已改为${future}；新建文档也将使用`
        : `新建文档将使用${future}`);
    });
  });
  $('#theme-new').addEventListener('click', () => { void openNewTheme(); });
  $('#theme-import').addEventListener('click', () => $('#theme-file-input').click());
  $('#theme-file-input').addEventListener('change', async (event) => {
    const file = event.target.files && event.target.files[0];
    event.target.value = '';
    if (file) await importThemeFile(file);
  });
  document.querySelectorAll('[data-te-mode]').forEach((button) => {
    button.addEventListener('click', () => setThemeEditorMode(button.dataset.teMode, true));
  });
  $('#te-name').addEventListener('input', () => {
    if (themeDraft) themeDraft.name = $('#te-name').value;
    if (themeDraft) themeDirty = true;
    clearThemeError();
  });
  $('#te-save').addEventListener('click', () => { void saveThemeEditor(); });
  $('#te-cancel').addEventListener('click', () => { void cancelThemeEditor({ navigate: true, notify: true }); });
  $('#te-delete').addEventListener('click', () => { void deleteThemeFromEditor(); });
  $('#te-copy').addEventListener('click', () => { void saveThemeAsCopy(); });
  $('#te-export').addEventListener('click', exportThemeDraft);
  const chooseBackground = () => $('#theme-bg-input').click();
  $('#te-bg-choose').addEventListener('click', chooseBackground);
  $('#te-bg-replace').addEventListener('click', chooseBackground);
  $('#te-bg-repick').addEventListener('click', chooseBackground);
  $('#theme-bg-input').addEventListener('change', async (event) => {
    const file = event.target.files && event.target.files[0];
    event.target.value = '';
    if (file) await chooseThemeBackground(file);
  });
  $('#te-bg-remove').addEventListener('click', removeThemeBackground);
  $('#te-bg-clear').addEventListener('click', removeThemeBackground);
  document.querySelectorAll('[data-bg-target]').forEach((button) => {
    button.addEventListener('click', () => selectThemeBackgroundTarget(button.dataset.bgTarget));
  });
  document.querySelectorAll('[data-bg-fit]').forEach((button) => {
    button.addEventListener('click', () => updateThemeBackground({ fit: button.dataset.bgFit }));
  });
  $('#te-bg-opacity').addEventListener('input', () => {
    updateThemeBackground({ opacity: Number($('#te-bg-opacity').value) / 100 });
  });
  $('#te-bg-blur').addEventListener('input', () => {
    updateThemeBackground({ blur: Number($('#te-bg-blur').value) });
  });
  $('#te-bg-dim').addEventListener('input', () => {
    updateThemeBackground({ dim: Number($('#te-bg-dim').value) / 100 });
  });

  window.addEventListener('resize', () => { refreshCanvas(); });

  // pagehide may be the last chance to run; the draft write is synchronous.
  window.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      resetPointerState();
      saveDraft();
      autosave();
    }
  });
  window.addEventListener('pagehide', () => {
    resetPointerState();
    saveDraft();
    autosave();
  });

  window.addEventListener('beforeunload', (e) => {
    if (state.session && ui.dirty) {
      saveDraft();
      autosave(true);
      e.preventDefault();
      e.returnValue = '';
    }
  });
}

// Debug handle used by scripts/e2e.mjs and bug reports.
if (DEBUG) {
  window.__pt = {
    ui,
    session: () => state.session,
    gesture: () => state.gesture,
    pointers: () => [...state.pointers.keys()],
    pinch: () => state.pinch,
    lastError: () => state.lastGestureError,
    canvasRect,
    toPixel,
    renderStats: () => renderStats(),
    refreshCanvas: () => refreshCanvas(),
    commands: {
      list: () => listCommands().map((command) => command.id),
      conflicts: () => conflictsList(),
      open: openCommandPalette,
    },
    docs: () => state.docs.map((doc) => ({
      id: doc.id,
      name: doc.name,
      dirty: doc.dirty,
      undo: doc.session.undo_depth(),
    })),
    activeDocId: () => state.activeDocId,
    closeOtherTabs: () => closeOtherTabs(),
    holdNextSave: (ms) => holdNextSaveForTest(ms),
    replaceForTest: async (bytes, delayMs = 0) => {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return openBytes(bytes, 'replace-test', { mode: 'replace', keepIdentity: true });
    },
    forceSaveForTest: () => autosave(true),
    applyRemoteForTest: (bytes, delayMs, expectedRevision) => {
      const expectedSession = state.session;
      window.__ptPullResult = (async () => {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        return applyRemoteDocument(
          { bytes: new Uint8Array(bytes), sha: 'test', hash: 'test' },
          false,
          null,
          expectedSession,
          expectedRevision
        );
      })();
      return true;
    },
    pullResultForTest: () => window.__ptPullResult,
  };
}

let bootSessionGate = Promise.resolve();

async function boot() {
  initDesktop();
  initSync();
  setStatusListener(updateSyncSettings);
  // The head cache already painted the saved custom theme; reconcile the
  // IndexedDB copy in the background instead of gating the whole shell on it.
  void initTheme();
  initLayout();
  const debugOpen = new URLSearchParams(location.search).get('debug') === '1';
  const draft = loadDraft();
  // The Home screen is visible in the initial HTML, so it paints before any
  // script or wasm work. Only debug and exit-draft boots reveal the editor.
  const showHomeFirst = !debugOpen && !draft;
  if (!showHomeFirst) $('#projects-dialog').hidden = true;
  initModalFocus();
  wire();
  const timelineDefault = getJSON(PREF_KEYS.timelineDefault, false) === true;
  setTimelineOpen(debugOpen || timelineDefault);
  if (debugOpen) {
    window.__openSettings = (cat) => openSettings(cat || 'appearance', { detail: true });
    window.__setTimelineOpen = setTimelineOpen;
  }
  let wasDesktop = layoutMode() === 'desktop';
  window.addEventListener('resize', () => {
    const desktop = layoutMode() === 'desktop';
    if (desktop === wasDesktop) return;
    wasDesktop = desktop;
    // Form-factor changes keep the user's open/closed choice; only the
    // remembered height for the new shape is applied.
    if (timelineOpen()) setTimelineOpen(true);
  });
  document.title = `Pixweft · ${BUILD}`;
  const homeLoad = showHomeFirst ? openProjectsDialog({ home: true }) : null;
  if (homeLoad) homeLoad.catch((e) => console.error(e));
  // Overlay entry animations stay off for the start-up paint: the first Home
  // screen must appear as-is, without a fade or any waiting state. Overlays
  // opened later animate in; closing always stays instant.
  requestAnimationFrame(() => requestAnimationFrame(() => {
    document.documentElement.dataset.motionReady = '1';
    const app = $('#app');
    app.addEventListener('animationend', (event) => {
      if (event.target === app && event.animationName === 'page-enter-in') app.classList.remove('page-enter');
    });
  }));
  const sessionTask = (async () => {
    await init();
    let loaded = false;
    try {
      loaded = await openLastProject();
    } catch (e) {
      console.error(e);
    }
    let snap = null;
    if (loaded) {
      state.lastSavedAt = state.lastLoadedAt;
      setSaveStatus({ status: 'saved', error: null });
      updateSaveStatus();
    } else {
      await newDocument(64, 64);
      const last = localStorage.getItem(LAST_PROJECT_KEY);
      if (last) {
        try {
          snap = await store.latestSnapshot(last);
        } catch { /* snapshots are best-effort */ }
      }
    }

    // An exit draft is newer than both the saved record and any snapshot.
    if (draft) {
      showRecovery(draft, `上次退出时有未保存的草稿（${formatStamp(draft.savedAt)}）`);
    } else if (snap) {
      if (homeLoad) {
        try { await homeLoad; } catch { /* reported above */ }
      }
      $('#projects-dialog').hidden = true;
      showRecovery(
        snap,
        `工程「${snap.name || '未命名'}」读取失败；发现 ${formatStamp(snap.savedAt)} 的快照`
      );
    }
    updateStatus();
    return { snap };
  })();
  bootSessionGate = sessionTask;
  setStartupSessionGate(sessionTask);
  const { snap } = await sessionTask;

  if (showHomeFirst && !snap && homeLoad) {
    try { await homeLoad; } catch (e) { console.error(e); }
  }

  // Pull only when the local copy is clean (no exit draft) and the remote
  // changed since the last successful sync.
  if (!draft && state.session && configStatus().configured) {
    try {
      const expectedSession = state.session;
      const expectedRevision = state.session.revision();
      const hash = await hashBytes(state.session.to_bytes());
      const pulled = await pullIfRemoteNewer({
        projectId: activeDoc()?.projectId,
        name: currentName(),
        hash,
      });
      if (pulled.action === 'pull') {
        await applyRemoteDocument(
          pulled.remote,
          false,
          pulled.key,
          expectedSession,
          expectedRevision,
          pulled.backendId || null
        );
      }
    } catch (e) {
      console.warn('sync pull', redactErrorMessage(e));
    }
  }

  if (!isDesktop() && 'serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
  if (navigator.storage && navigator.storage.persist) {
    navigator.storage.persist().catch(() => {});
  }
}

boot().catch((e) => {
  console.error(e);
  toast('启动失败：' + (e.message || e));
});
