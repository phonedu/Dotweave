// Cross-module callbacks and user feedback. Kept tiny and dependency-free so
// chrome.js and timeline.js can both use it without importing each other.

import { toastEl } from './dom.js';

let editHandler = () => {};
let refreshLayersHost = () => {};
let updateStatusHost = () => {};
let refreshLayerThumbnailsHost = () => {};

export function setEditHandler(fn) {
  editHandler = fn;
}

/** Mark the document dirty through the pipeline injected by persistence.js. */
export function notifyEdit(...args) {
  return editHandler(...args);
}

export function toast(msg) {
  const reduce = typeof matchMedia === 'function'
    && matchMedia('(prefers-reduced-motion: reduce)').matches;
  toastEl.textContent = msg;
  clearTimeout(toast._t);
  clearTimeout(toast._hide);
  const wasShowing = !toastEl.hidden && !toastEl.classList.contains('out');
  toastEl.hidden = false;
  toastEl.classList.remove('out');
  if (!wasShowing) {
    toastEl.classList.remove('in');
    void toastEl.offsetWidth;
    toastEl.classList.add('in');
  }
  toast._t = setTimeout(() => {
    if (reduce) {
      toastEl.hidden = true;
      toastEl.classList.remove('in', 'out');
      return;
    }
    toastEl.classList.remove('in');
    toastEl.classList.add('out');
    toast._hide = setTimeout(() => {
      toastEl.hidden = true;
      toastEl.classList.remove('out');
    }, 130);
  }, 1800);
}

/** Chrome owns the layer panel and status bar; timeline calls them by role. */
export function setTimelineHost(host = {}) {
  if (host.refreshLayers) refreshLayersHost = host.refreshLayers;
  if (host.updateStatus) updateStatusHost = host.updateStatus;
  if (host.refreshLayerThumbnails) refreshLayerThumbnailsHost = host.refreshLayerThumbnails;
}

export function refreshLayersFromTimeline() {
  return refreshLayersHost();
}

export function updateStatusFromTimeline() {
  return updateStatusHost();
}

export function refreshLayerThumbnailsFromTimeline() {
  return refreshLayerThumbnailsHost();
}
