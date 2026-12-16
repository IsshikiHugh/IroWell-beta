// The page's dialog, one at a time, and the small things that float over the page: a menu where you clicked, a note
// that fades out, a larger view of a picture. Owns the open dialog: what closing it also does, its way out, and where
// the keys go back to when it closes. Given nothing.
import { h, imeKey } from './render.js';
import { showLayer, hideLayer, isLayer, placeNear } from './layer.js';
import { holdToRun } from './hold.js';
import { $ } from './shared.js';

// Where the pointer is, for placeNear (layer.js): a rectangle of no size.
export const pointer = (ev) => ({ left: ev.clientX, right: ev.clientX, top: ev.clientY, bottom: ev.clientY });
// A small menu below `at` (a rectangle, or a point: pointer()), or above it where there is no room;
// align 'end' puts its right edge at `at`'s. Items: { label, run, title, cls }
// (no `run`: disabled), or 'sep'. A click outside or Esc closes it. `hold`: it runs once held for half
// a second (hold.js), and `info()` (a promise of text) shows beside the menu while it is held.
export function contextMenu(items, at, { align = 'start', gap = 0 } = {}) {
  const m = h('div', 'ctx-menu');
  const close = () => { if (isLayer(m)) hideLayer(); };
  const onEsc = (ev) => { if (ev.key === 'Escape') { ev.stopPropagation(); close(); } };
  for (const it of items) {
    if (it === 'sep') { m.append(h('div', 'ctx-sep')); continue; }
    const b = h('button', 'ctx-item' + (it.cls ? ' ' + it.cls : ''), it.label);
    if (it.key) b.append(h('span', 'ctx-key', it.key)); // (the key or click that does the same)
    if (it.title) b.title = it.title;
    if (it.run && it.hold) {
      holdToRun(b, () => { close(); it.run(); });
    } else if (it.run) b.onclick = () => { close(); it.run(); }; else b.disabled = true;
    m.append(b);
  }
  showLayer(m, { onClose: () => { m.remove(); document.removeEventListener('keydown', onEsc, true); } });
  document.body.append(m);
  placeNear(m, at, { gap, align });
  document.addEventListener('keydown', onEsc, true);
}

// Copies `text` to the clipboard; a toast above `anchor` (if given) says `ok`, or that it could not. True once copied.
export async function copyText(text, anchor, ok = 'Copied') {
  try { await navigator.clipboard.writeText(text); } catch { if (anchor) toast('Could not copy', anchor); return false; }
  if (anchor) toast(ok, anchor);
  return true;
}

// A small note that floats above an element and fades out.
export function toast(text, anchor) {
  document.querySelector('.toast')?.remove();
  const t = h('div', 'toast', text);
  document.body.append(t);
  const r = anchor.getBoundingClientRect();
  t.style.top = `${r.top - t.offsetHeight - 8}px`;
  t.style.left = `${Math.min(r.left + r.width / 2 - t.offsetWidth / 2, window.innerWidth - t.offsetWidth - 8)}px`;
  requestAnimationFrame(() => t.classList.add('show'));
  setTimeout(() => { t.classList.remove('show'); setTimeout(() => t.remove(), 250); }, 1400);
}

export function createModal() {
  // Image thumbnails (in a sent message, or attached in the composer): hovering shows a larger
  // preview next to it, clicking opens it full size.
  const isThumb = (el) => el?.tagName === 'IMG' && el.closest('.thumbs, .thumb, .ref');
  let peek = null;
  function hidePeek() { peek?.remove(); peek = null; }
  document.addEventListener('mouseover', (ev) => {
    const img = isThumb(ev.target) ? ev.target : null;
    if (!img) return hidePeek();
    if (peek?.dataset.src === img.src) return;
    hidePeek();
    peek = h('div', 'img-peek');
    peek.dataset.src = img.src;
    const big = h('img');
    big.src = img.src;
    peek.append(big);
    document.body.append(peek);
    const place = () => { if (peek) placeNear(peek, img.getBoundingClientRect(), { gap: 8 }); }; // below the thumbnail, or above it when there is no room
    if (big.complete) place(); else big.onload = place;
  });
  document.addEventListener('scroll', hidePeek, true);
  document.addEventListener('click', (ev) => {
    if (!isThumb(ev.target)) return;
    ev.stopPropagation();
    hidePeek();
    const body = openModal('Image');
    body.parentElement.classList.add('media-modal');
    body.classList.add('img-full');
    const img = h('img');
    img.src = ev.target.src;
    body.append(img);
  }, true);

  let onModalClose = null; // what closing the open dialog also does (e.g. stop a login it started)
  let onModalLeave = null; // the open dialog's own way out (a fade), played before ✕, Esc or a click outside closes it: a promise
  let leaving = null; // the dialog on its way out
  let modalFrom = null; // where the keys were before the dialog: they go back there when it closes
  function openModal(title) {
    closeModal();
    hideLayer();
    modalFrom = document.activeElement;
    const back = h('div', 'modal-back');
    back.id = 'modal';
    const m = h('div', 'modal');
    m.tabIndex = -1;
    // The keys go to the dialog (typed behind it, they went to the input: ↑ recalled history, Enter sent), unless
    // whoever opened it puts them in a field of its own. Its lists of rows (Past sessions, /model) take ↑ ↓ and Enter.
    queueMicrotask(() => { if (back.isConnected && !back.contains(document.activeElement)) m.focus({ preventScroll: true }); });
    back.addEventListener('keydown', (ev) => {
      if (imeKey(ev) || ev.defaultPrevented) return;
      const rows = [...m.querySelectorAll('.hrow')].filter((r) => r.offsetParent);
      if (!rows.length) return;
      const at = rows.indexOf(document.activeElement);
      if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
        ev.preventDefault();
        const next = rows[Math.max(0, Math.min(rows.length - 1, at < 0 ? (ev.key === 'ArrowDown' ? 0 : rows.length - 1) : at + (ev.key === 'ArrowDown' ? 1 : -1)))];
        next.tabIndex = -1;
        next.focus();
        next.scrollIntoView({ block: 'nearest' });
      } else if (ev.key === 'Enter' && at >= 0) { ev.preventDefault(); rows[at].click(); }
    });
    const head = h('div', 'modal-head');
    const x = h('button', null, '✕');
    x.onclick = leaveModal;
    const t = h('span', 'modal-title', title);
    t.title = title; // (a long path is cut short)
    head.append(t, x);
    const body = h('div', 'modal-body');
    m.append(head, body);
    back.append(m);
    // A click on the backdrop closes it, if the press started there too: not text selected in the dialog
    // and let go over the backdrop.
    let pressed = false;
    back.onmousedown = (ev) => { pressed = ev.target === back; };
    back.onclick = (ev) => { if (ev.target === back && pressed) leaveModal(); };
    document.body.append(back);
    return body;
  }
  function closeModal() {
    if (!$('modal')) return;
    const then = onModalClose;
    onModalClose = null;
    onModalLeave = null;
    leaving = null;
    then?.();
    $('modal').remove();
    const from = modalFrom;
    modalFrom = null;
    // (a field the keys were in: btw's follow-up, a page's editor; a link or button in the conversation gives them to the input, as before)
    const field = from?.isConnected && !from.disabled && from.offsetParent && (from.matches('input, textarea, [contenteditable]:not([contenteditable="false"])') || from.closest('#btw'));
    if (field) from.focus({ preventScroll: true }); else $('input').focus();
  }
  // Closes the dialog the way its user does: after its way out, if it has one (closed at once otherwise).
  function leaveModal() {
    const back = $('modal');
    if (!back || leaving === back) return;
    const go = onModalLeave;
    if (!go) return closeModal();
    leaving = back;
    Promise.resolve().then(go).catch(() => {}).then(() => { if ($('modal') === back) closeModal(); });
  }
  return {
    openModal, closeModal, leaveModal,
    onClose: (fn) => { onModalClose = fn; }, // (what closing the open dialog also does)
    onLeave: (fn) => { onModalLeave = fn; }, // (its way out)
  };
}
