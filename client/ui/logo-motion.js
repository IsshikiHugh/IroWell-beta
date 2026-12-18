// The logo in motion (designed in notes/logo/anim, "W2‴"). One turn takes 4 s and leaves the logo a quarter
// turn on, which looks just the same, so turns run back to back and always end on the logo itself:
//   1. 0–1.2 s, the wind-up: each line turns back 24° about its middle and moves 2.6 in (a 井 grid) while the
//      whole turns back 20°: easy at first, slower and slower, still creeping when it lets go;
//   2. 1.2–2.4 s, the release: on to the pinwheel (each line +34°, 4.2 in; the whole at 65°), held 0.3 s;
//   3. 2.7–3.5 s, back to the logo (the whole at 90°), held 0.5 s.
// Every frame redraws the weave: each line loses the line lying over it, widened by the gap, so the
// crossings stay right however the lines move. The turning stops only between turns, never half way.
// A small logo (the sidebar's, the feed's) is not redrawn as it turns: its frames are drawn once, side by side on a
// canvas, and the browser's compositor shows them one after another (an animation of the canvas's position), so the
// page's own thread does no work while it turns. Redrawn every frame (an SVG with masks), the logo under a session
// that runs for hours kept a fifth of a core busy in Firefox the whole time. A large one (the usage page's, turning
// only while something loads) is still redrawn each frame: its frames would take too much memory.
import { LOGO_BARS, LOGO_GAP, LOGO_VIEWBOX } from './logo.js';
import { svg } from './render.js';

const TURN = 4000; // ms
const deg = Math.PI / 180;
function bezier(x1, y1, x2, y2) { // CSS cubic-bezier
  const bx = (t) => 3 * x1 * t * (1 - t) ** 2 + 3 * x2 * t * t * (1 - t) + t ** 3;
  const by = (t) => 3 * y1 * t * (1 - t) ** 2 + 3 * y2 * t * t * (1 - t) + t ** 3;
  return (x) => {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    let lo = 0, hi = 1;
    for (let k = 0; k < 30; k++) { const m = (lo + hi) / 2; if (bx(m) < x) lo = m; else hi = m; }
    return by((lo + hi) / 2);
  };
}
// [from, to] (ms into the turn), the shape it moves to (phi: each line's turn and d: how far in, about its own
// middle; th: the whole's turn, degrees clockwise), and how it moves; between moves it holds still.
const MOVES = [
  [0, 1200, { phi: -24, d: 2.6, th: -20 }, bezier(0.5, 0, 0.1, 1)],
  [1200, 2400, { phi: 34, d: 4.2, th: 65 }, bezier(0.45, 0, 0.25, 1)],
  [2700, 3500, { phi: 0, d: 0, th: 90 }, bezier(0.65, 0, 0.35, 1)],
];
const REST = { phi: 0, d: 0, th: 0 };
function shapeAt(ms) {
  let s = REST;
  for (const [a, b, to, ease] of MOVES) {
    if (ms <= a) break;
    if (ms >= b) { s = to; continue; }
    const t = ease((ms - a) / (b - a));
    return { phi: s.phi + (to.phi - s.phi) * t, d: s.d + (to.d - s.d) * t, th: s.th + (to.th - s.th) * t };
  }
  return s;
}

// a clockwise turn on screen (y points down)
const turn = ([x, y], a) => { const c = Math.cos(a), s = Math.sin(a); return [x * c - y * s, x * s + y * c]; };
const C = [32, 32];
// each line's middle, and the way out from the centre through it
const MID = LOGO_BARS.map((b) => {
  const xs = b.map((p) => p[0]), ys = b.map((p) => p[1]);
  return [(Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2];
});
const OUT = MID.map(([x, y]) => { const n = Math.hypot(x - C[0], y - C[1]); return [(x - C[0]) / n, (y - C[1]) / n]; });
function paths({ phi, d, th }) {
  return LOGO_BARS.map((bar, i) => 'M' + bar.map((p) => {
    const q = turn([p[0] - MID[i][0], p[1] - MID[i][1]], phi * deg);
    const r = turn([q[0] + MID[i][0] - OUT[i][0] * d - C[0], q[1] + MID[i][1] - OUT[i][1] * d - C[1]], th * deg);
    return (r[0] + C[0]).toFixed(3) + ' ' + (r[1] + C[1]).toFixed(3);
  }).join('L') + 'Z');
}

const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches; // (as the sidebar's dots: no motion then)

// The frames of one turn: every 1/60 s while the logo moves, one for each hold (the times a frame begins, in ms).
const FRAME_MS = 1000 / 60;
const FRAME_AT = (() => {
  const at = [];
  let from = 0;
  for (const [a, b] of MOVES) {
    if (a > from) at.push(from); // (the hold before this move)
    for (let t = a; t < b - 1e-6; t += FRAME_MS) at.push(t);
    from = b;
  }
  at.push(from); // (the last hold, to the turn's end)
  return at;
})();
// What a frame shows past the viewBox: the turning lines reach 4.1 past it (antialiasing a little more).
const [VB_X, , VB_W] = LOGO_VIEWBOX.split(' ').map(Number);
const PAST = 4.6 / VB_W;
const SPRITE_MAX = 64; // css px: a logo larger than this is redrawn each frame

// The frames of a turn, side by side (cols x rows) on `c`, each `size` device px square, the logo's viewBox drawn
// `scale` device px a unit, from (ox, oy) in the frame, in `color`.
function drawFrames(c, { size, scale: k, ox, oy, cols, color }) {
  const rows = Math.ceil(FRAME_AT.length / cols);
  c.width = cols * size; c.height = rows * size;
  const g = c.getContext('2d');
  const one = document.createElement('canvas');
  one.width = one.height = size;
  const o = one.getContext('2d');
  FRAME_AT.forEach((t, n) => {
    const d = paths(shapeAt(t)).map((p) => new Path2D(p));
    for (let i = 0; i < 4; i++) { // line i, less the line over it widened by the gap (as the SVG's mask i)
      o.setTransform(1, 0, 0, 1, 0, 0);
      o.globalCompositeOperation = 'source-over';
      o.clearRect(0, 0, size, size);
      o.setTransform(k, 0, 0, k, ox - VB_X * k, oy - VB_X * k);
      o.fillStyle = color;
      o.fill(d[i]);
      o.globalCompositeOperation = 'destination-out';
      o.lineWidth = 2 * LOGO_GAP; o.lineJoin = 'miter'; o.miterLimit = 10;
      o.fill(d[(i + 1) % 4]); o.stroke(d[(i + 1) % 4]);
      g.drawImage(one, (n % cols) * size, Math.floor(n / cols) * size);
    }
  });
  return rows;
}

// The logo drawn into `host` (in currentColor), able to turn. `id` prefixes its mask ids (unique per copy on a page).
//   hold(reason, on): turn for as long as any reason holds; when the last one goes, the turn under way ends first.
//   once(): one turn (a turn under way counts as it).
//   settled(): resolves when the logo stands still (at once if it does).
//   cancel(): back at rest at once, the turn under way dropped (what it turned for never happened).
// While it turns, its box (.logo-motion) has the class `turning`.
export class LogoMotion {
  constructor(host, id) {
    this.svg = svg('svg', { viewBox: LOGO_VIEWBOX, 'aria-hidden': 'true' });
    const defs = svg('defs');
    this.lines = []; this.cuts = [];
    for (let i = 0; i < 4; i++) {
      const m = svg('mask', { id: `${id}-m${i}`, maskUnits: 'userSpaceOnUse', x: -32, y: -32, width: 128, height: 128 });
      const cut = svg('path', { fill: '#000', stroke: '#000', 'stroke-width': 2 * LOGO_GAP, 'stroke-linejoin': 'miter', 'stroke-miterlimit': 10 });
      m.append(svg('rect', { x: -32, y: -32, width: 128, height: 128, fill: '#fff' }), cut);
      defs.append(m); this.cuts.push(cut);
    }
    this.svg.append(defs);
    for (let i = 0; i < 4; i++) { const p = svg('path', { fill: 'currentColor', mask: `url(#${id}-m${i})` }); this.svg.append(p); this.lines.push(p); }
    // the frames, over the logo, shown while it turns
    this.box = document.createElement('span');
    this.box.className = 'logo-motion';
    this.frames = document.createElement('span');
    this.frames.className = 'logo-frames';
    this.sheet = document.createElement('canvas');
    this.frames.append(this.sheet);
    this.box.append(this.svg, this.frames);
    host.replaceChildren(this.box);
    this.reasons = new Set();
    this.running = false;
    this.waiters = [];
    this.drawn = ''; // what the sheet holds (its size, colour)
    this.draw(REST);
  }
  draw(shape) {
    const d = paths(shape);
    for (let i = 0; i < 4; i++) { this.lines[i].setAttribute('d', d[i]); this.cuts[i].setAttribute('d', d[(i + 1) % 4]); }
  }
  hold(reason, on) {
    if (!on) { this.reasons.delete(reason); return; }
    this.reasons.add(reason);
    this.start();
  }
  once() { this.start(); }
  settled() { return this.running ? new Promise((r) => this.waiters.push(r)) : Promise.resolve(); }
  start() {
    if (this.running || still()) return;
    this.running = true;
    this.t0 = performance.now();
    if (this.play()) this.timer = setTimeout(this.lap, TURN);
    else this.raf = requestAnimationFrame(this.frame);
  }
  cancel() {
    this.reasons.clear();
    if (!this.running) return;
    this.stop(true);
  }
  stop(draw) {
    this.running = false;
    cancelAnimationFrame(this.raf);
    clearTimeout(this.timer);
    this.anim?.cancel();
    this.anim = null;
    this.box.classList.remove('turning');
    if (draw) this.draw(REST);
    for (const r of this.waiters.splice(0)) r();
  }
  // The frames shown one after another by the compositor, for as long as it turns (false: a logo not shown, or large).
  play() {
    if (typeof this.sheet.animate !== 'function') return false;
    const r = this.svg.getBoundingClientRect();
    if (!r.width || r.width > SPRITE_MAX) return false;
    const dpr = devicePixelRatio || 1;
    // A frame is a whole number of css px (`side`): the logo, and round it `pad` for the turning lines. The browser
    // puts the logo (an SVG), and a canvas, on whole css px (rounded): the frames' box goes where the logo is drawn.
    const w = Math.round(r.width), pad = Math.ceil(w * PAST), side = w + 2 * pad, size = Math.round(side * dpr);
    const color = getComputedStyle(this.svg).color;
    const cols = Math.ceil(Math.sqrt(FRAME_AT.length));
    const key = [w, dpr, color].join();
    this.placed = this.place(r);
    if (key !== this.drawn) {
      this.rows = drawFrames(this.sheet, { size, scale: w * dpr / VB_W, ox: pad * dpr, oy: pad * dpr, cols, color });
      this.drawn = key;
    }
    Object.assign(this.frames.style, { width: `${side}px`, height: `${side}px`,
      left: `${Math.round(r.left) - r.left - pad}px`, top: `${Math.round(r.top) - r.top - pad}px` });
    Object.assign(this.sheet.style, { width: `${cols * side}px`, height: `${this.rows * side}px` });
    const at = (n) => `translate(${-(n % cols) * side}px, ${-Math.floor(n / cols) * side}px)`;
    const keys = FRAME_AT.map((t, n) => ({ offset: t / TURN, transform: at(n), easing: 'steps(1, end)' }));
    keys.push({ offset: 1, transform: at(FRAME_AT.length - 1) });
    this.anim = this.sheet.animate(keys, { duration: TURN, iterations: Infinity });
    this.box.classList.add('turning');
    return true;
  }
  // The logo's size, colour and place as its frames see them.
  place(r = this.svg.getBoundingClientRect()) {
    return [r.width, r.left % 1, r.top % 1, devicePixelRatio, getComputedStyle(this.svg).color].join();
  }
  // The end of a turn (the frames turn on by themselves): another one if it is still held, else it stops on the logo.
  // Going on, the frames are drawn again if the logo has another size, colour or place now (a theme switched, say: a
  // turn ends on the logo itself, so new frames take over unseen); a logo no longer shown is redrawn each frame.
  // (a timer can come late, a hidden tab's much later: a turn that has ended is over, held or not)
  lap = () => {
    if (!this.svg.isConnected) return this.stop(false); // taken off the page
    if (!this.reasons.size) return this.stop(true);
    const now = performance.now();
    this.t0 += Math.max(1, Math.floor((now - this.t0) / TURN)) * TURN;
    if (this.placed !== this.place()) {
      this.anim.cancel(); this.anim = null;
      this.box.classList.remove('turning');
      if (!this.play()) { this.raf = requestAnimationFrame(this.frame); return; }
    }
    this.timer = setTimeout(this.lap, Math.max(0, this.t0 + TURN - now));
  };
  // A logo redrawn every frame: a large one, or one not shown (it goes on as frames once it is shown again, from the
  // next turn). (a frame can come late, a hidden tab's much later: a turn that has ended is over, held or not)
  frame = (now) => {
    if (!this.svg.isConnected) return this.stop(false); // taken off the page
    let t = now - this.t0;
    if (t >= TURN) {
      if (!this.reasons.size) return this.stop(true);
      const n = Math.floor(t / TURN);
      this.t0 += n * TURN; t -= n * TURN;
      if (this.play()) { this.draw(REST); this.timer = setTimeout(this.lap, Math.max(0, this.t0 + TURN - performance.now())); return; }
    }
    this.draw(shapeAt(t));
    this.raf = requestAnimationFrame(this.frame);
  };
}
