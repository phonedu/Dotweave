// Multi-document state: one live wasm Session per tab plus the active view.
//
// Sessions stay alive while inactive, so switching tabs never drops an undo
// stack. `state.session` always points at the active doc's Session, which lets
// render/input/chrome keep reading it unchanged.

import { $ } from './dom.js';
import { state, ui } from './state.js';
import { packedToRgba } from './color.js';

let nextDocId = 1;

/** The active document entry, or null before boot. */
export function activeDoc() {
  return state.docs.find((doc) => doc.id === state.activeDocId) || null;
}

/** Snapshot the per-document view state (selection is shell state). */
export function captureView() {
  return {
    layerId: ui.layerId,
    collapsedGroups: [...ui.collapsedGroups],
    frame: ui.frame,
    swatch: ui.swatch,
    zoom: ui.zoom,
    panX: ui.panX,
    panY: ui.panY,
    selection: ui.selection ? { ...ui.selection } : null,
    onion: ui.onion,
  };
}

function applyView(view) {
  ui.layerId = view.layerId;
  ui.collapsedGroups = new Set(view.collapsedGroups || []);
  ui.frame = view.frame;
  ui.swatch = view.swatch;
  ui.zoom = view.zoom;
  ui.panX = view.panX;
  ui.panY = view.panY;
  ui.selection = view.selection ? { ...view.selection } : null;
  ui.onion = view.onion;
}

/** Append a document entry (does not activate it). */
export function createDoc(session, fields = {}) {
  const doc = {
    id: `doc-${nextDocId++}`,
    name: fields.name || 'Untitled',
    session,
    projectId: fields.projectId ?? null,
    savedRevision: fields.savedRevision ?? null,
    dirty: fields.dirty ?? false,
    recordUpdatedAt: fields.recordUpdatedAt ?? null,
    lastSavedAt: fields.lastSavedAt ?? 0,
    view: null,
    reference: null,
  };
  state.docs.push(doc);
  return doc;
}

/** Remember the active doc's view before switching away. */
export function storeActiveView() {
  const doc = activeDoc();
  if (doc) doc.view = captureView();
}

/**
 * Make `doc` active. `fresh` resets the view (the caller then calls `fitView`
 * and captures it); otherwise the stored view is restored.
 */
export function activateDoc(doc, { fresh = false } = {}) {
  const previous = activeDoc();
  if (previous && previous !== doc) previous.reference = ui.reference;
  if (previous === doc && fresh) {
    const old = doc.reference || ui.reference;
    if (old?.url) {
      try { URL.revokeObjectURL(old.url); } catch { /* ignore */ }
    }
    doc.reference = null;
    ui.reference = null;
  }
  state.activeDocId = doc.id;
  state.session = doc.session;
  state.cw = doc.session.canvas_width();
  state.ch = doc.session.canvas_height();
  state.imageData = null;
  state.background = packedToRgba(doc.session.background_color());
  ui.transform = null;
  ui.projectId = doc.projectId;
  ui.savedRevision = doc.savedRevision;
  ui.dirty = doc.dirty;
  state.recordUpdatedAt = doc.recordUpdatedAt;
  state.lastSavedAt = doc.lastSavedAt || 0;
  $('#doc-name').value = doc.name;
  if (fresh || !doc.view) {
    ui.layerId = null;
    ui.collapsedGroups = new Set();
    ui.frame = 0;
    ui.swatch = 0;
    ui.selection = null;
    ui.onion = false;
    ui.reference = null;
    // zoom/pan are set by fitView in the caller for a fresh document.
  } else {
    applyView(doc.view);
    ui.reference = doc.reference || null;
  }
}

/** Remove a doc; returns the doc to activate when the removed one was active. */
export function removeDoc(doc) {
  const index = state.docs.indexOf(doc);
  if (index < 0) return null;
  state.docs.splice(index, 1);
  if (doc.reference?.url) {
    try { URL.revokeObjectURL(doc.reference.url); } catch { /* ignore */ }
  }
  doc.reference = null;
  if (state.activeDocId !== doc.id) return null;
  state.activeDocId = null;
  ui.reference = null;
  return state.docs[Math.min(index, state.docs.length - 1)] || null;
}

/** Mirror a doc's persistence fields into the active globals when it is active. */
export function mirrorDoc(doc) {
  if (doc.id !== state.activeDocId) return;
  state.session = doc.session;
  state.cw = doc.session.canvas_width();
  state.ch = doc.session.canvas_height();
  ui.projectId = doc.projectId;
  ui.savedRevision = doc.savedRevision;
  ui.dirty = doc.dirty;
  state.recordUpdatedAt = doc.recordUpdatedAt;
  state.lastSavedAt = doc.lastSavedAt || 0;
  $('#doc-name').value = doc.name;
}
