// Offline app-shell cache.
//
// Network-first: a rebuild always reaches an online client, and the cache is
// only used when the network fails. Cache-first was tried and it left open tabs
// running stale code after every deploy. Bump CACHE when shipping changes.
const CACHE = 'pixweft-v134';

const ASSETS = [
  './',
  './index.html',
  './theme-boot.js',
  './desktop.js',
  './tokens.css',
  './base.css',
  './components.css',
  './screens.css',
  './app.js',
  './state.js',
  './docs.js',
  './dom.js',
  './color.js',
  './render.js',
  './theme.js',
  './author.js',
  './themes.js',
  './theme-repo.js',
  './workspace-bg.js',
  './timeline.js',
  './bridge.js',
  './glyphs.js',
  './layer-tree.js',
  './chrome.js',
  './persistence.js',
  './save-coordinator.js',
  './aseprite-persistence.js',
  './project-copies.js',
  './export-policy.js',
  './delivery.js',
  './input.js',
  './modal.js',
  './layout.js',
  './prefs.js',
  './selection.js',
  './commands.js',
  './storage.js',
  './zip.js',
  './backup.js',
  './folder-import.js',
  './sync/config.js',
  './sync/provider.js',
  './sync/gitee.js',
  './sync/github.js',
  './sync/webdav.js',
  './sync/transport.js',
  './sync/backends.js',
  './sync/state.js',
  './sync/core.js',
  './sync/library.js',
  './sync/index.js',
  './manifest.webmanifest',
  './icon.svg',
  './icon-180.png',
  './icon-192.png',
  './icon-512.png',
  './icon-512-maskable.png',
  './pkg/pixel_wasm.js',
  './pkg/pixel_wasm_bg.wasm',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      // Bypass the HTTP cache: a version bump must fetch the shell as deployed.
      .then((cache) => cache.addAll(ASSETS.map((url) => new Request(url, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  event.respondWith(
    // Revalidate the shell instead of trusting a heuristic HTTP cache.
    fetch(event.request, { cache: 'no-cache' })
      .then((response) => {
        if (response && response.ok && response.type === 'basic') {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(event.request, copy)).catch(() => {});
        }
        return response;
      })
      .catch(() =>
        caches.match(event.request).then((hit) => {
          if (hit) return hit;
          // Only a navigation may fall back to the shell; a missing JS/WASM
          // asset must fail as that asset, not as an HTML document.
          return event.request.mode === 'navigate'
            ? caches.match('./index.html')
            : Response.error();
        })
      )
  );
});
