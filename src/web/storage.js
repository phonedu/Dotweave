// IndexedDB persistence for `.pxproj` blobs.
//
// The interface is deliberately tiny so a future sync backend (e.g. a
// Cloudflare Worker) can be dropped in by implementing the same four methods.

const DB_NAME = 'pixeltool';
const DB_VERSION = 5;
const STORE = 'projects';
const META = 'projectMeta';
const SNAPSHOTS = 'snapshots';
const THEMES = 'themes';
const THEME_ASSETS = 'themeAssets';
const SNAPSHOT_SLOTS = 3;
/// Snapshots are a fallback; do not triple the quota for very large projects.
const SNAPSHOT_MAX_BYTES = 8 * 1024 * 1024;

/** @type {Promise<IDBDatabase> | null} */
let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(META)) {
        db.createObjectStore(META, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(SNAPSHOTS)) {
        db.createObjectStore(SNAPSHOTS, { keyPath: 'slot' });
      }
      if (!db.objectStoreNames.contains(THEMES)) {
        db.createObjectStore(THEMES, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(THEME_ASSETS)) {
        db.createObjectStore(THEME_ASSETS, { keyPath: 'id' });
      }
      if ((event.oldVersion || 0) < 3 && db.objectStoreNames.contains(STORE)) {
        const tx = req.transaction;
        const store = tx.objectStore(STORE);
        const meta = tx.objectStore(META);
        const cursor = store.openCursor();
        cursor.onsuccess = () => {
          const row = cursor.result;
          if (!row) return;
          const rec = row.value;
          meta.put({
            id: rec.id,
            name: rec.name,
            updatedAt: rec.updatedAt,
            size: rec.bytes?.byteLength || 0,
            thumbnail: rec.thumbnail || null,
            schemaVersion: rec.schemaVersion || 1,
          });
          row.continue();
        };
      }
    };
    // Another tab still holds the old version: fail visibly instead of leaving
    // every save pending forever.
    req.onblocked = () =>
      reject(new Error('数据库升级被其他 Dotweave 标签页阻塞，请关闭其他标签页后重试'));
    req.onsuccess = () => {
      const db = req.result;
      // Let a newer version take over instead of blocking it.
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => reject(req.error);
  });
  // A failed open must not poison later attempts.
  dbPromise.catch(() => {
    dbPromise = null;
  });
  return dbPromise;
}

function run(storeName, mode, fn) {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        // 'strict' asks the browser to flush before reporting commit where
        // supported; older engines ignore the options argument.
        let tx;
        try {
          tx = db.transaction(storeName, mode, { durability: 'strict' });
        } catch {
          tx = db.transaction(storeName, mode);
        }
        const store = tx.objectStore(storeName);
        let result;
        try {
          result = fn(store);
        } catch (e) {
          reject(e);
          return;
        }
        tx.oncomplete = () => resolve(result instanceof IDBRequest ? result.result : result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      })
  );
}

/**
 * @returns {Promise<Array<{id: string, name: string, updatedAt: number, size: number}>>}
 */
export async function listProjects() {
  const all = await run(META, 'readonly', (store) => store.getAll());
  return (all || [])
    .map((rec) => ({
      id: rec.id,
      name: rec.name,
      updatedAt: rec.updatedAt,
      size: rec.size || 0,
      thumbnail: rec.thumbnail || null,
      schemaVersion: rec.schemaVersion || 1,
    }))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

/** @returns {Promise<{id: string, name: string, bytes: Uint8Array, updatedAt: number} | null>} */
export async function loadProject(id) {
  const rec = await run(STORE, 'readonly', (store) => store.get(id));
  return rec || null;
}

/**
 * Save the project record.
 *
 * `expectedUpdatedAt` is the timestamp this tab last saw; when the stored
 * record is newer, another tab wrote it and this save is refused instead of
 * silently overwriting. Returns the new `updatedAt`.
 */
export async function saveProject(id, name, bytes, expectedUpdatedAt = null, thumbnail = null) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction([STORE, META], 'readwrite', { durability: 'strict' });
    } catch {
      tx = db.transaction([STORE, META], 'readwrite');
    }
    const store = tx.objectStore(STORE);
    const meta = tx.objectStore(META);
    let updatedAt = 0;
    const read = store.get(id);
    read.onsuccess = () => {
      const existing = read.result;
      // A missing record with an expectation means it was removed or belongs
      // to another browser profile: treat it as a conflict, not a re-create.
      const conflict =
        expectedUpdatedAt !== null &&
        (!existing || existing.updatedAt !== expectedUpdatedAt);
      if (conflict) {
        const error = new Error('工程已在其他标签页修改');
        error.conflict = true;
        reject(error);
        try {
          tx.abort();
        } catch { /* already aborting */ }
        return;
      }
      const previous = existing && existing.updatedAt ? existing.updatedAt : 0;
      updatedAt = Math.max(Date.now(), previous + 1);
      // Preserve unknown record fields; bytes/name are the authoritative pair.
      const record = { ...(existing || {}), id, name, bytes, updatedAt, schemaVersion: 1 };
      const thumb = thumbnail ?? existing?.thumbnail;
      if (thumb) record.thumbnail = thumb;
      else delete record.thumbnail;
      store.put(record);
      meta.put({
        id,
        name,
        updatedAt,
        size: bytes?.byteLength || 0,
        thumbnail: thumb || null,
        schemaVersion: 1,
      });
    };
    tx.oncomplete = () => resolve(updatedAt);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/** Create a new project atomically; refuse an existing id instead of overwriting it. */
export async function createProject(id, name, bytes, thumbnail = null) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction([STORE, META], 'readwrite', { durability: 'strict' });
    } catch {
      tx = db.transaction([STORE, META], 'readwrite');
    }
    const projects = tx.objectStore(STORE);
    const meta = tx.objectStore(META);
    let updatedAt = 0;
    const read = projects.get(id);
    read.onsuccess = () => {
      if (read.result) {
        const error = new Error('工程 id 已存在，未覆盖原记录');
        error.conflict = true;
        reject(error);
        try { tx.abort(); } catch { /* already aborting */ }
        return;
      }
      updatedAt = Date.now();
      const record = { id, name, bytes, updatedAt, schemaVersion: 1 };
      if (thumbnail) record.thumbnail = thumbnail;
      projects.add(record);
      meta.add({
        id,
        name,
        updatedAt,
        size: bytes?.byteLength || 0,
        thumbnail: thumbnail || null,
        schemaVersion: 1,
      });
    };
    tx.oncomplete = () => resolve(updatedAt);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/** Keep a gallery thumbnail without touching the project bytes or timestamp. */
export async function saveThumbnail(id, thumbnail) {
  if (!thumbnail) return false;
  const db = await openDb();
  return new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction([STORE, META], 'readwrite', { durability: 'strict' });
    } catch {
      tx = db.transaction([STORE, META], 'readwrite');
    }
    const store = tx.objectStore(STORE);
    const meta = tx.objectStore(META);
    const read = store.get(id);
    read.onsuccess = () => {
      const rec = read.result;
      if (!rec) {
        resolve(false);
        return;
      }
      store.put({ ...rec, thumbnail });
      const entry = meta.get(id);
      entry.onsuccess = () => {
        const prev = entry.result;
        meta.put(prev
          ? { ...prev, thumbnail }
          : {
            id: rec.id,
            name: rec.name,
            updatedAt: rec.updatedAt,
            size: rec.bytes?.byteLength || 0,
            thumbnail,
            schemaVersion: rec.schemaVersion || 1,
          });
      };
    };
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export async function removeProject(id) {
  const db = await openDb();
  await new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction([STORE, META], 'readwrite', { durability: 'strict' });
    } catch {
      tx = db.transaction([STORE, META], 'readwrite');
    }
    tx.objectStore(STORE).delete(id);
    tx.objectStore(META).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/** Rename a stored record without changing its id or bytes. */
export async function renameProject(id, name) {
  const rec = await loadProject(id);
  if (!rec) throw new Error('工程记录已不存在');
  return saveProject(id, name, rec.bytes, rec.updatedAt, rec.thumbnail || null);
}

/** Remove only the recovery snapshots belonging to one project. */
export async function removeSnapshots(projectId) {
  const db = await openDb();
  await new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction(SNAPSHOTS, 'readwrite', { durability: 'strict' });
    } catch {
      tx = db.transaction(SNAPSHOTS, 'readwrite');
    }
    const store = tx.objectStore(SNAPSHOTS);
    const all = store.getAll();
    all.onsuccess = () => {
      for (const rec of all.result || []) {
        if (rec.projectId === projectId) store.delete(rec.slot);
      }
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/**
 * Write a rotating recovery snapshot (independent of the project record).
 *
 * Three slots are kept: a crash during a project write cannot take all
 * snapshots with it, and the newest one is offered for recovery on boot.
 */
export async function saveSnapshot(projectId, name, bytes) {
  // Skip very large projects: three full copies could starve the primary
  // record's quota, and the project record already holds this save.
  if (bytes.byteLength > SNAPSHOT_MAX_BYTES) return;
  const db = await openDb();
  await new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction(SNAPSHOTS, 'readwrite', { durability: 'strict' });
    } catch {
      tx = db.transaction(SNAPSHOTS, 'readwrite');
    }
    const store = tx.objectStore(SNAPSHOTS);
    const read = store.getAll();
    read.onsuccess = () => {
      const slots = read.result || [];
      let slot = 0;
      if (slots.length >= SNAPSHOT_SLOTS) {
        slot = slots.reduce((a, b) => (a.savedAt <= b.savedAt ? a : b)).slot;
      } else {
        const used = new Set(slots.map((rec) => rec.slot));
        while (used.has(slot)) slot += 1;
      }
      store.put({ slot, projectId, name, bytes, savedAt: Date.now() });
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/** @returns {Promise<{slot: number, projectId: string, name: string, bytes: Uint8Array, savedAt: number} | null>} */
export async function latestSnapshot(projectId) {
  const slots = await run(SNAPSHOTS, 'readonly', (store) => store.getAll());
  const list = projectId ? slots.filter((slot) => slot.projectId === projectId) : slots;
  if (!list.length) return null;
  return list.reduce((a, b) => (a.savedAt >= b.savedAt ? a : b));
}

export async function clearSnapshots() {
  await run(SNAPSHOTS, 'readwrite', (store) => store.clear());
}

// ---------- custom themes ----------
// Themes are UI preferences, not project data: they never enter `.pxproj`,
// sync or the document hash. The store is separate so deleting a project does
// not take the user's colours with it.

/** @returns {Promise<Array<object>>} newest first */
export async function listThemes() {
  const all = await run(THEMES, 'readonly', (store) => store.getAll());
  return (all || []).sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
}

/** @returns {Promise<object | null>} */
export async function loadTheme(id) {
  if (!id) return null;
  const rec = await run(THEMES, 'readonly', (store) => store.get(id));
  return rec || null;
}

export async function saveTheme(theme) {
  if (!theme || !theme.id) throw new Error('主题缺少 id');
  await run(THEMES, 'readwrite', (store) => store.put(theme));
  return theme;
}

export async function removeTheme(id) {
  if (!id) return;
  await run(THEMES, 'readwrite', (store) => store.delete(id));
}

// ---------- theme assets (workspace background) ----------
// A theme stores only `background.assetId`; the image Blob lives here. Assets
// are garbage-collected when no theme references them anymore.

/** @returns {Promise<object | null>} */
export async function loadThemeAsset(id) {
  if (!id) return null;
  const rec = await run(THEME_ASSETS, 'readonly', (store) => store.get(id));
  return rec || null;
}

/** @returns {Promise<Array<{id: string}>>} */
export async function listThemeAssets() {
  return (await run(THEME_ASSETS, 'readonly', (store) => store.getAll())) || [];
}

export async function saveThemeAsset(asset) {
  if (!asset || !asset.id) throw new Error('背景资源缺少 id');
  await run(THEME_ASSETS, 'readwrite', (store) => store.put(asset));
  return asset;
}

export async function removeThemeAsset(id) {
  if (!id) return;
  await run(THEME_ASSETS, 'readwrite', (store) => store.delete(id));
}

/**
 * Write a theme and a new background asset in one transaction, so a failed
 * save cannot leave a theme pointing at a missing image (or an orphan asset).
 */
export async function saveThemeWithAssets(theme, assets = []) {
  if (!theme || !theme.id) throw new Error('主题缺少 id');
  const list = (Array.isArray(assets) ? assets : [assets]).filter(Boolean);
  if (!list.length) return saveTheme(theme);
  for (const asset of list) {
    if (!asset.id) throw new Error('背景资源缺少 id');
  }
  const db = await openDb();
  return new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction([THEMES, THEME_ASSETS], 'readwrite', { durability: 'strict' });
    } catch {
      tx = db.transaction([THEMES, THEME_ASSETS], 'readwrite');
    }
    try {
      for (const asset of list) tx.objectStore(THEME_ASSETS).put(asset);
      tx.objectStore(THEMES).put(theme);
    } catch (error) {
      reject(error);
      return;
    }
    tx.oncomplete = () => resolve(theme);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/** Remove assets no saved theme references. Safe to run after any theme edit. */
export async function garbageCollectThemeAssets() {
  const db = await openDb();
  await new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction([THEMES, THEME_ASSETS], 'readwrite', { durability: 'strict' });
    } catch {
      tx = db.transaction([THEMES, THEME_ASSETS], 'readwrite');
    }
    const themes = tx.objectStore(THEMES).getAll();
    themes.onsuccess = () => {
      const used = new Set((themes.result || [])
        .flatMap((theme) => [theme.background?.assetId, theme.homeBackground?.assetId])
        .filter(Boolean));
      const assets = tx.objectStore(THEME_ASSETS).getAllKeys();
      assets.onsuccess = () => {
        for (const key of assets.result || []) {
          if (!used.has(key)) tx.objectStore(THEME_ASSETS).delete(key);
        }
      };
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}
