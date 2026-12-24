// Shared constants, UI state and document state for the web shell.
//
// Modules mutate this object instead of importing mutable `let` bindings; the
// shell is a single-threaded app, so one shared state object is simpler than
// plumbing setters through every module.

export const TOOL_KEYS = {
  b: 'pencil', e: 'eraser', g: 'fill', i: 'eyedropper', r: 'select', v: 'move',
  q: 'select-lasso', w: 'select-wand',
  l: 'line', u: 'rect', o: 'ellipse',
};
export const BRUSH_SIZES = [1, 2, 3, 4];
export const BRUSH_MIN = 1;
export const BRUSH_MAX = 64;
export const MIN_ZOOM = 0.25;
export const MAX_ZOOM = 64;
export const MAX_DOCS = 6;
export const SAVE_TRAILING_MS = 300;
export const SAVE_MIN_INTERVAL_MS = 1000;
export const SNAPSHOT_MIN_MS = 10000;
export const DRAFT_MAX_BYTES = 1024 * 1024;
export const DRAFT_KEY = 'pixeltool:draft';
export const LAST_PROJECT_KEY = 'pixeltool:last';
// Shown in the tab title so a stale cached build is obvious at a glance.
export const BUILD = '20261224.11';
export const DEBUG = new URLSearchParams(location.search).has('debug');

export const ui = {
  tool: 'pencil',
  brush: 1,
  brushShape: 'square',
  brushOpacity: 255,
  eraserStrength: 255,
  pixelPerfect: true,
  fillTolerance: 0,
  fillGlobal: false,
  fillSampleComposite: true,
  sampleCurrentLayer: false,
  symmetry: 'none', // none | vertical | horizontal | both (canvas centre)
  grid: true, // pixel grid at >=400%; display only
  reference: null, // {image, url, name, opacity, visible}; per-project, session-only overlay
  fg: [0, 0, 0, 255],
  bg: [255, 255, 255, 255],
  activeColor: 'fg',
  recent: [],
  hsv: null,
  layerId: null,
  collapsedGroups: new Set(),
  frame: 0,
  swatch: 0, // selected palette index (palette edit target)
  fps: 10,
  loop: true,
  onion: false,
  onionBefore: 1,
  onionAfter: 1,
  onionAlpha: 96,
  onionPrev: [255, 80, 80, 255],
  onionNext: [80, 160, 255, 255],
  onionCurrentLayer: false,
  onionWrap: false,
  playTag: null,
  zoom: 8,
  panX: 0,
  panY: 0,
  selection: null, // {x,y,w,h,bits,edges} canvas px; bits null = full rect
  selectMode: 'new', // new | add | subtract | intersect
  selectTolerance: 0,
  selectSampleComposite: true,
  selectionDraft: null, // in-progress rect/ellipse/lasso preview
  transform: null, // interactive scale box: {target:{x,y,w,h}}
  projectId: null,
  savedRevision: null,
  dirty: false,
};

export const state = {
  session: null,
  // One live Session per open document; switching only swaps the pointer, so
  // every tab keeps its own undo stack.
  docs: [],
  activeDocId: null,
  imageData: null,
  background: [255, 255, 255, 255], // document backdrop behind transparent cels
  cw: 64,
  ch: 64,
  hover: null, // [x, y]
  spaceDown: false,
  penActive: false,
  gesture: null,
  clipboard: null, // {x,y,w,h,pixels} app-level, cleared on open/new
  pinch: null,
  autosaveTimer: 0,
  lastSaveStartedAt: 0,
  lastSnapshotAt: 0,
  lastSnapshotProjectId: null,
  saveQueue: Promise.resolve(),
  saveStatus: { status: 'idle', error: null },
  lastSavedAt: 0,
  lastLoadedAt: 0,
  recordUpdatedAt: null,
  saveNotice: null,
  pointers: new Map(),
  longPress: null, // touch long-press timer/point; transient gesture state
  longPressFired: 0, // pointer id that already picked a colour
  lastGestureError: null,
  playback: { timer: 0, playing: false },
  testSaveHoldMs: 0, // e2e-only: hold the next save after capturing bytes
};

/** Index of the selected layer, resolved from its stable id. */
export function layerIndex() {
  if (!state.session) return 0;
  const layers = JSON.parse(state.session.layers_json());
  const i = layers.findIndex((l) => l.id === ui.layerId);
  return i >= 0 ? i : Math.max(0, layers.length - 1);
}
