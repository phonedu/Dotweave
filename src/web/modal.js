// Focus management for the two app-level modal screens (Home and Settings).
// They live outside #app, so the editor can be made inert as one block.

const MODAL_IDS = ['projects-dialog', 'settings-dialog'];
const stack = [];
let started = false;

function isOpen(el) {
  return el && !el.hidden;
}

function focusable(el) {
  return [...el.querySelectorAll(
    'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
  )].filter((node) => node.offsetParent !== null && !node.closest('[inert]'));
}

function apply() {
  const app = document.querySelector('#app');
  const top = stack[stack.length - 1] || null;
  if (app) app.inert = stack.length > 0;
  MODAL_IDS.forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.inert = stack.length > 0 && el !== top;
  });
}

function push(el) {
  if (!el || stack.includes(el)) return;
  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  el._focusOpener = opener;
  stack.push(el);
  apply();
  const initial = el.id === 'projects-dialog'
    ? (window.matchMedia('(max-width: 820px)').matches
      ? el
      : (el.querySelector('#projects-new') || el.querySelector('#home-sync')))
    : (el.querySelector('#settings-shell') || el.querySelector('#settings-close'));
  requestAnimationFrame(() => {
    if (!el.hidden) initial?.focus({ preventScroll: true });
  });
}

function pop(el) {
  const index = stack.indexOf(el);
  if (index < 0) return;
  stack.splice(index, 1);
  apply();
  const opener = el._focusOpener;
  el._focusOpener = null;
  requestAnimationFrame(() => {
    if (opener && document.contains(opener) && !opener.closest('[inert]')) {
      opener.focus({ preventScroll: true });
    } else {
      const top = stack[stack.length - 1];
      if (top) focusable(top)[0]?.focus({ preventScroll: true });
    }
  });
}

function trapTab(event) {
  if (event.key !== 'Tab') return;
  const top = stack[stack.length - 1];
  if (!top) return;
  const nodes = focusable(top);
  if (!nodes.length) {
    event.preventDefault();
    return;
  }
  const first = nodes[0];
  const last = nodes[nodes.length - 1];
  const active = document.activeElement;
  if (!top.contains(active)) {
    event.preventDefault();
    first.focus();
  } else if (active === top) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  } else if (event.shiftKey && active === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus();
  }
}

export function initModalFocus() {
  if (started) return;
  started = true;
  MODAL_IDS.forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    new MutationObserver(() => {
      if (isOpen(el)) push(el);
      else pop(el);
    }).observe(el, { attributes: true, attributeFilter: ['hidden'] });
    if (isOpen(el)) push(el);
  });
  document.addEventListener('keydown', trapTab);
}
