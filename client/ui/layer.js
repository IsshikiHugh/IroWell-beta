// Menus and popovers (a right-click menu, a dropdown, the model panel): one open at a time. Opening
// one closes the other, and a mousedown outside it (and outside the button that opened it) closes it.
// Dialogs close it too when they open (app.js openModal, picker.js).
// Also here: where a popover goes beside what it belongs to (placeNear), dragging an edge to resize (dragEdge), and
// dragging something to another place in a list (dragTo).

let open = null; // { el, anchor, onClose }

// `onClose(how)` takes it down: `how` is what hideLayer was given, or 'outside' for a click elsewhere.
export function showLayer(el, { anchor = null, onClose } = {}) {
  hideLayer();
  open = { el, anchor, onClose };
}
export function hideLayer(how) {
  if (!open) return;
  const l = open;
  open = null;
  l.onClose?.(how);
}
export const isLayer = (el) => !!el && open?.el === el;

document.addEventListener('mousedown', (ev) => {
  if (open && !open.el.contains(ev.target) && !open.anchor?.contains(ev.target)) hideLayer('outside');
}, true);

// Puts `el` (position: fixed, already in the page) beside `at` ({ left, top, right, bottom }; a point has left === right,
// top === bottom): below it when it fits, else above; its left edge at at.left (`align: 'end'`: its right edge at
// at.right); kept 8 px inside the window. `gap`: px between them. (`above`: above first, for a button at the foot of
// the window.) Returns where it went: { left, top, below }.
export function placeNear(el, at, { gap = 4, align = 'start', above = false } = {}) {
  const w = el.offsetWidth, ht = el.offsetHeight;
  const below = above ? at.top - gap - ht < 8 : at.bottom + gap + ht <= innerHeight - 8;
  // (fitting on neither side: moved up into the window, its top at 8 px when it is taller than the window)
  const top = Math.max(8, Math.min(below ? at.bottom + gap : at.top - gap - ht, innerHeight - ht - 8));
  const left = Math.max(8, Math.min(align === 'end' ? at.right - w : at.left, innerWidth - w - 8));
  el.style.top = `${top}px`;
  el.style.left = `${left}px`;
  return { left, top, below };
}

// Dragging `grip` resizes (or moves) something: pointerdown starts (pointer capture), `onMove(ev, start)` on each move
// (`start`: the pointerdown event), `cls` on <body> meanwhile (cursor, no text selection), `onEnd(ev)` on pointerup or
// pointercancel. `skip(start)`: true leaves that press alone (a button inside the grip). Returns nothing. (Persisting
// the size stays with the caller.)
export function dragEdge(grip, { cls, onMove, onEnd, skip }) {
  grip.addEventListener('pointerdown', (start) => {
    if (skip?.(start)) return;
    start.preventDefault();
    grip.setPointerCapture(start.pointerId); // (the moves and the release come to the grip wherever the pointer goes)
    document.body.classList.add(cls);
    const move = (ev) => onMove(ev, start);
    const end = (ev) => {
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', end);
      grip.removeEventListener('pointercancel', end);
      document.body.classList.remove(cls);
      onEnd?.(ev);
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', end);
    grip.addEventListener('pointercancel', end);
  });
}

// Dragging something to another place in a list (the progress and to-do lists, the Plugins page, bookmarks): `el` is
// dragged by `grip` (itself unless said) and marked .dragging meanwhile; `start(ev)` begins a drag and gives its data
// ([type, text]; nothing: no drag), `end()` comes after it. What is dragged over `el`, if it `accepts()` it, is marked
// by `mark(past)` (drop-above, drop-below, drop-before, drop-after or drop-into; '' for none) and, dropped there, given
// to `drop(past)`, `past` saying whether the pointer is past el's middle (down, or with `axis: 'x'` across). The marks
// are cleared in `root`. `own`: those events stop at `el` (a bookmark in its section); `keep`: a drop it doesn't
// take is still kept from the page (no text dropped into an item being reworded).
const DROPS = ['drop-above', 'drop-below', 'drop-before', 'drop-after', 'drop-into'];
export function dragTo(el, { root, grip = el, axis = 'y', own = false, keep = false, start, end, accepts, mark, drop }) {
  const past = (ev) => { const r = el.getBoundingClientRect(); return axis === 'x' ? ev.clientX > r.left + r.width / 2 : ev.clientY > r.top + r.height / 2; };
  const unmark = () => { for (const x of root.querySelectorAll(DROPS.map((c) => `.${c}`).join())) x.classList.remove(...DROPS); };
  grip.ondragstart = (ev) => {
    const data = start(ev);
    if (!data) return;
    ev.dataTransfer.effectAllowed = 'move';
    ev.dataTransfer.setData(...data);
    el.classList.add('dragging');
  };
  grip.ondragend = () => { el.classList.remove('dragging'); unmark(); end(); };
  const take = (ev) => {
    if (!accepts()) return false;
    ev.preventDefault();
    if (own) ev.stopPropagation();
    unmark();
    return true;
  };
  el.ondragover = (ev) => { if (!take(ev)) return; const m = mark(past(ev)); if (m) el.classList.add(m); };
  el.ondrop = (ev) => { if (take(ev)) drop(past(ev)); else if (keep) ev.preventDefault(); };
}
