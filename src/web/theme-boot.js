// Apply the saved theme before CSS paints to avoid a flash.
// Custom themes keep a derived inline-variable cache so a cold load never
// shows the base theme first; IndexedDB remains the source of truth.
try {
  const saved = localStorage.getItem('pixeltool:theme') || 'dark';
  const hcDeleted = localStorage.getItem('pixeltool:themeHcDeleted') === 'true';
  const known = ['system', 'dark', 'light', 'hc'];
  const custom = saved.startsWith('custom:') && saved.length > 7;
  let mode = known.includes(saved) || custom ? saved : 'dark';
  if (mode === 'hc' && hcDeleted) mode = 'dark';
  let theme = mode;
  let vars = null;
  let meta = null;
  let id = null;
  // v must match CACHE_VERSION in theme.js.
  if (mode === 'system') {
    theme = !hcDeleted && matchMedia('(prefers-contrast: more)').matches ? 'hc'
      : matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  } else if (custom) {
    id = mode.slice(7);
    let cache = null;
    try { cache = JSON.parse(localStorage.getItem('pixeltool:themeCache') || 'null'); } catch { /* ignore */ }
    if (cache && cache.v === 1 && cache.id === id && cache.vars && typeof cache.vars === 'object') {
      theme = cache.base === 'light' || cache.base === 'hc' ? cache.base : 'dark';
      vars = cache.vars;
      meta = cache.meta;
    } else {
      theme = 'dark';
    }
  } else {
    theme = mode;
  }
  const root = document.documentElement;
  root.dataset.theme = theme;
  root.dataset.themeMode = mode;
  if (id) root.dataset.themeId = id;
  if (vars) {
    for (const [name, value] of Object.entries(vars)) {
      if (name.startsWith('--') && typeof value === 'string') root.style.setProperty(name, value);
    }
    window.__themeAppliedVars = vars;
  } else if (!custom) {
    localStorage.removeItem('pixeltool:themeCache');
  }
  const colors = { dark: '#1C1C1E', light: '#F2F2F7', hc: '#16130F' };
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', meta || colors[theme] || colors.dark);
  try {
    window.dotweaveSystemBars?.setDark(theme !== 'light');
  } catch { /* optional Android bridge */ }
} catch { /* storage can be blocked; dark is the fallback */ }
