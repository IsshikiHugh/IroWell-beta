// Press and hold: an action that used to ask first runs once its control is held for half a second, while a
// fill grows across the control. Letting go early, or sliding off it, drops it (the fill runs back); a
// plain click does nothing. Enter or Space held on the focused control works the same way.
const HOLD_MS = 500;

let active = null; // { el, timer, end }
// Whether a hold is under way (inside `box`): a list redrawn every second waits for it.
export const holding = (box) => !!active && (!box || box.contains(active.el));

// `when()`: whether it is a hold right now (else the control's own click does its other job).
// `onStart` / `onEnd(done)`: around the hold, e.g. to show what it will do.
// `ms`: how long the hold takes; `ring`: a ring drawn round the (round) control fills instead, clockwise;
// `grace`: a press let go within it is a plain click, the control's own; the fill starts after it, and `ms` counts from there
//   (a press let go later, before the end, does nothing);
// `keys`: Enter and Space held work too (false: they do the control's own job).
export function holdToRun(el, run, { when = () => true, onStart, onEnd, ms = HOLD_MS, ring = false, grace = 0, keys = true } = {}) {
  el.classList.add(ring ? 'hold-ring' : 'hold');
  el.style.setProperty('--hold-ms', `${ms}ms`);
  if (grace) el.style.setProperty('--hold-grace', `${grace}ms`);
  if (ring) el.insertAdjacentHTML('beforeend', '<svg class="hold-ring-svg" viewBox="0 0 44 44" aria-hidden="true"><circle cx="22" cy="22" r="20.5" pathLength="100"/></svg>');
  let swallow = false; // the click that ends a hold is not a click
  el.addEventListener('click', (ev) => { if (swallow) { swallow = false; ev.stopImmediatePropagation(); ev.preventDefault(); } }, true);
  const start = () => {
    swallow = false;
    if (active || el.disabled || !when()) return false;
    el.classList.add('holding');
    // Done only if the control is still on the page: one taken off meanwhile (the ⏻ as the connection drops)
    // misses the pointerup, and would run although you let go early. Either way the hold ends.
    active = { el, at: performance.now(), timer: setTimeout(() => stop(el.isConnected), grace + ms) };
    onStart?.();
    return true;
  };
  // (→ whether the press was a click: let go within `grace`)
  const stop = (done) => {
    if (active?.el !== el) return false;
    clearTimeout(active.timer);
    const click = !done && performance.now() - active.at < grace;
    active = null;
    el.classList.remove('holding');
    onEnd?.(done);
    el.dispatchEvent(new CustomEvent('holdend', { bubbles: true }));
    if (done || (grace && !click)) swallow = true;
    if (done) run();
    return click;
  };
  el.addEventListener('pointerdown', (ev) => { if (ev.button === 0 && start()) ev.preventDefault(); });
  for (const t of ['pointerup', 'pointerleave', 'pointercancel']) el.addEventListener(t, () => stop(false));
  // A hold by Enter or Space: the key, held on past the end of it, does nothing more until it is let go (its
  // repeats would click the control: Detach, done, then the same button reattaching at once).
  let keyHeld = false;
  if (keys) el.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter' && ev.key !== ' ') return;
    if (keyHeld || active?.el === el || (!ev.repeat && start())) { keyHeld = true; ev.preventDefault(); ev.stopPropagation(); }
  });
  if (keys) el.addEventListener('keyup', (ev) => {
    if (ev.key !== 'Enter' && ev.key !== ' ') return;
    if (keyHeld) { keyHeld = false; ev.preventDefault(); } // (Space clicks as it comes up)
    if (stop(false)) el.click();
  });
  el.addEventListener('blur', () => { keyHeld = false; stop(false); });
  el.addEventListener('contextmenu', (ev) => { if (when()) ev.preventDefault(); }); // a long touch is not a right click
  return { start, stop };
}
