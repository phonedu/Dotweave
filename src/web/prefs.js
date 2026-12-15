// One place for persistent UI preferences. Keys keep their historical names so
// existing installs keep working; future theme/hand/slot state uses the same
// helpers instead of another ad-hoc localStorage call.

export const PREF_KEYS = {
  lastProject: 'pixeltool:last',
  draft: 'pixeltool:draft',
  recentProjects: 'pixeltool:recent-projects',
  toolsVisible: 'pixeltool:tools:visible',
  recentColors: 'pixeltool:recent-colors',
  onion: 'pixeltool:onion',
  timelineHeight: 'pixeltool:timelineHeight',
  timelineHeightMobile: 'pixeltool:timelineHeightMobile',
  view: 'pixeltool:view',
  exportPrefs: 'pixeltool:export',
  lossAck: 'lossAck:import-png',
  theme: 'pixeltool:theme',
  themeCache: 'pixeltool:themeCache',
  themeHcDeleted: 'pixeltool:themeHcDeleted',
  hand: 'pixeltool:hand',
  slots: 'pixeltool:slots',
  preset: 'pixeltool:preset',
  newBackground: 'pixeltool:new-background',
  timelineDefault: 'pixeltool:timeline-default',
};

export function getString(key, fallback = '') {
  try {
    const value = localStorage.getItem(key);
    return value == null ? fallback : value;
  } catch {
    return fallback;
  }
}

export function setString(key, value) {
  try {
    localStorage.setItem(key, String(value));
    return true;
  } catch {
    return false;
  }
}

export function getJSON(key, fallback = null) {
  const raw = getString(key, '');
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function setJSON(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

export function remove(key) {
  try {
    localStorage.removeItem(key);
  } catch {
    // Storage can be blocked; the session still works.
  }
}
