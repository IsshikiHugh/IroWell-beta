// Bookmarks: the web pages you keep, in sections. The tile is a bookmark sign; a click opens them all,
// a filter on top. Click one to open it in a new tab (Enter opens the first one the filter leaves).
// Drag a bookmark to another place or section, and a section by its heading. What you keep stays on this
// computer, with the local client (api.save: plugin-data/bookmarks.json), never on a server.
import { h, button, imeKey } from '/ui/render.js';
import { holdToRun } from '/ui/hold.js';
import { dragTo } from '/ui/layer.js';

let data = { sections: [] }; // { sections: [{ name, items: [{ title, url }] }] }
let changes = 0; // edits made here: a read that started before one doesn't put back what was there

const host = (url) => { try { return new URL(url).host.replace(/^www\./, ''); } catch { return url; } };
// "openreview.net" → "https://openreview.net/"; "localhost:6006" → "http://localhost:6006/"
function normalUrl(text) {
  const t = text.trim();
  if (!t) return '';
  const u = /^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : (/^(localhost|127\.|\[?::1)/.test(t) ? 'http://' : 'https://') + t;
  try { return new URL(u).href; } catch { return u; }
}
const valid = (data) => data && Array.isArray(data.sections) && data.sections.every((s) => s && typeof s.name === 'string' && Array.isArray(s.items));

// A page's own icon (the local client fetches it: api.siteIcon), asked once per page load and again each time
// the bookmark is saved; until it comes, and when there is none, the site's letter on a light tint of its own
// hue (the letter a darker shade of it).
const HUES = [18, 40, 95, 150, 190, 215, 260, 320];
const icons = new Map(); // url → Promise<data: URL | null>
let iconApi = null;
function mono(item, size) {
  let n = 0;
  for (const c of host(item.url)) n = (n * 31 + c.charCodeAt(0)) >>> 0;
  const hue = HUES[n % HUES.length];
  const m = h('span', 'bm-mono', (item.title.replace(/^[^\p{L}\p{N}]+/u, '')[0] || host(item.url)[0] || '·').toUpperCase());
  m.style.cssText = `width:${size}px;height:${size}px;font-size:${Math.round(size * 0.5)}px;background:hsl(${hue} 38% 90%);color:hsl(${hue} 30% 36%)`;
  if (iconApi) {
    if (!icons.has(item.url)) icons.set(item.url, iconApi.siteIcon(item.url).catch(() => null));
    icons.get(item.url).then((src) => {
      if (!src) return;
      const img = h('img', null, null, { alt: '', onload: () => { m.replaceChildren(img); m.classList.add('bm-icon'); } });
      img.src = src; // (one the browser can't draw keeps the letter)
    });
  }
  return m;
}

async function load(api) {
  const n = changes;
  const d = await api.load();
  if (changes !== n) return; // (a null then: the first save is not on disk yet)
  if (valid(d)) data = d;
  else if (d == null) data = { sections: [{ name: 'Bookmarks', items: [] }] };
}

export default {
  tile(el, api) {
    iconApi = api;
    el.classList.add('bm-tile');
    el.innerHTML = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" aria-hidden="true"><path d="M4 2.5h8v11l-4-3-4 3z"/></svg>';
    load(api).catch((e) => console.warn('bookmarks:', e.message)); // (read early: the page opens with them)
  },

  open(el, api) {
    const q = h('input', 'bm-q', null, { spellcheck: false });
    const list = h('div', 'bm-sections');
    const newSec = button('+ New section', null, { cls: 'bm-newsec' });
    const err = h('div', 'bm-err');
    el.append(q, list, newSec, err);

    let editing = null; // { s, i } a bookmark being edited (i: null for a new one), or { s, rename: true }
    let drag = null; // { s, i } a bookmark being dragged, or { s } a section

    async function change(fn) {
      fn();
      changes++;
      editing = null;
      draw();
      try { await api.save(data); err.textContent = ''; } catch (e) {
        // (another tab saved meanwhile: its bookmarks are shown, and this change is to be made again on them; done
        // over again by position, it could land on another bookmark than the one meant)
        if (e.conflict !== undefined && (valid(e.conflict) || e.conflict == null)) {
          if (valid(e.conflict)) data = e.conflict;
          changes++;
          editing = null;
          draw();
          err.textContent = 'Not saved: the bookmarks were changed in another tab meanwhile. They are shown as they are now: make the change again.';
        } else err.textContent = `Not saved: ${e.message}`;
      }
    }
    const go = (url) => { window.open(url, '_blank', 'noopener'); api.close(); };

    // A bookmark's fields, in place of it (or at the end of its section, for a new one).
    function form(s, i) {
      const it = i == null ? { title: '', url: '' } : data.sections[s].items[i];
      const f = h('form', 'bm-form');
      const title = h('input', null, null, { placeholder: 'Title', value: it.title, spellcheck: false });
      const url = h('input', null, null, { placeholder: 'https://…', value: it.url, spellcheck: false });
      const save = h('button', 'primary', i == null ? 'Add' : 'Save');
      const cancel = button('Cancel', () => { editing = null; draw(); });
      f.onsubmit = (ev) => {
        ev.preventDefault();
        const u = normalUrl(url.value);
        if (!u) return url.focus();
        const item = { title: title.value.trim() || host(u), url: u };
        icons.set(u, api.siteIcon(u, true).catch(() => null)); // (drawn when it comes)
        change(() => { if (i == null) data.sections[s].items.push(item); else data.sections[s].items[i] = item; });
      };
      f.onkeydown = (ev) => { if (ev.key === 'Escape') { ev.stopPropagation(); cancel.click(); } };
      f.append(title, url, save, cancel);
      setTimeout(() => (i == null ? url : title).focus(), 0);
      return f;
    }

    function moveItem(to, at) { // the dragged bookmark to section `to`, before its bookmark `at` (its end: length)
      const { s, i } = drag;
      if (s === to && (at === i || at === i + 1)) return;
      change(() => {
        const [it] = data.sections[s].items.splice(i, 1);
        data.sections[to].items.splice(s === to && at > i ? at - 1 : at, 0, it);
      });
    }

    function chip(s, i, it) {
      const a = h('a', 'bm-chip', null, { href: it.url, target: '_blank', rel: 'noopener', title: it.url, draggable: true,
        onclick: (ev) => { if (!ev.metaKey && !ev.ctrlKey && !ev.shiftKey) setTimeout(() => api.close(), 0); } });
      const edit = button('✎', (ev) => { ev.preventDefault(); ev.stopPropagation(); editing = { s, i }; draw(); }, { cls: 'bm-act', title: 'Edit' });
      const x = button('✕', (ev) => { ev.preventDefault(); ev.stopPropagation(); change(() => data.sections[s].items.splice(i, 1)); }, { cls: 'bm-act bm-x', title: 'Remove' });
      a.append(mono(it, 20), h('span', 'bm-t', it.title), edit, x);
      // Dropped on a bookmark's left half it goes before that one, on its right half after.
      dragTo(a, { root: list, axis: 'x', own: true, accepts: () => drag?.i != null,
        start: (ev) => {
          if (q.value) return void ev.preventDefault(); // (filtered, the order isn't all there)
          drag = { s, i };
          return ['text/uri-list', it.url];
        },
        end: () => { drag = null; },
        mark: (after) => (drag.s !== s || drag.i !== i ? (after ? 'drop-after' : 'drop-before') : ''),
        drop: (after) => moveItem(s, i + (after ? 1 : 0)) });
      return a;
    }

    function section(s) {
      const sec = data.sections[s];
      const box = h('section', 'bm-sec');
      const head = h('div', 'bm-head');
      if (editing?.s === s && editing.rename) {
        const name = h('input', 'bm-rename', null, { value: sec.name, spellcheck: false });
        const done = (keep) => {
          if (editing?.s !== s) return;
          const v = name.value.trim();
          if (keep && v && v !== sec.name) change(() => { sec.name = v; });
          else { editing = null; draw(); }
        };
        name.onkeydown = (ev) => { if (imeKey(ev)) return; if (ev.key === 'Enter') done(true); else if (ev.key === 'Escape') { ev.stopPropagation(); done(false); } };
        name.onblur = () => done(true);
        head.append(name);
        setTimeout(() => { name.focus(); name.select(); }, 0);
      } else {
        head.draggable = true;
        head.title = 'Drag to move the section';
        head.append(h('span', 'bm-name', sec.name), h('span', 'bm-n', String(sec.items.length)));
        const ren = button('✎', () => { editing = { s, rename: true }; draw(); }, { cls: 'bm-act', title: 'Rename' });
        const del = button('✕', null, { cls: 'bm-act bm-x', title: sec.items.length ? `Remove the section and its ${sec.items.length} bookmark${sec.items.length === 1 ? '' : 's'} (hold)` : 'Remove the section (hold)' });
        holdToRun(del, () => change(() => data.sections.splice(s, 1)));
        head.append(ren, del);
      }
      // A section dragged onto another goes above or below it; a bookmark dropped on a section (not on one of
      // its bookmarks) goes to its end.
      dragTo(box, { root: list, grip: head, accepts: () => !!drag,
        start: (ev) => {
          if (q.value) return void ev.preventDefault();
          drag = { s };
          return ['text/plain', sec.name];
        },
        end: () => { drag = null; },
        mark: (below) => (drag.i != null ? 'drop-into' : drag.s !== s ? (below ? 'drop-below' : 'drop-above') : ''),
        drop: (below) => {
          if (drag.i != null) return moveItem(s, sec.items.length);
          const from = drag.s, to = s + (below ? 1 : 0);
          if (to === from || to === from + 1) return;
          change(() => { const [x] = data.sections.splice(from, 1); data.sections.splice(to > from ? to - 1 : to, 0, x); });
        } });
      const chips = h('div', 'bm-chips');
      // The filter's words in a bookmark's title or address, or in its section's name.
      const words = q.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
      const hit = (it) => words.every((w) => `${sec.name} ${it.title} ${it.url}`.toLowerCase().includes(w));
      sec.items.forEach((it, i) => {
        if (words.length && !hit(it)) return;
        chips.append(editing?.s === s && editing.i === i ? form(s, i) : chip(s, i, it));
      });
      if (words.length) head.querySelector('.bm-n')?.replaceChildren(String(chips.childElementCount));
      if (editing?.s === s && editing.i === null && !editing.rename) chips.append(form(s, null));
      else if (!words.length) { // a new bookmark's place, after the last one
        const add = button(null, () => { editing = { s, i: null }; draw(); }, { cls: 'bm-add', title: 'Add a bookmark' });
        add.append(h('span', 'bm-mono', '+'));
        chips.append(add);
      }
      if (words.length && !chips.childElementCount) return null; // nothing here matches
      box.append(head, chips);
      return box;
    }

    function draw() {
      const all = data.sections.reduce((n, s) => n + s.items.length, 0);
      q.placeholder = all ? `Filter ${all} bookmark${all === 1 ? '' : 's'}` : 'Filter';
      list.replaceChildren(...data.sections.map((_, s) => section(s)).filter(Boolean));
      list.classList.toggle('filtered', !!q.value);
    }

    q.oninput = draw;
    q.onkeydown = (ev) => {
      if (ev.key !== 'Enter' || imeKey(ev)) return; // (an input method's Enter takes its word)
      const first = list.querySelector('a.bm-chip');
      if (first) go(first.href);
    };
    newSec.onclick = () => change(() => { data.sections.push({ name: 'New section', items: [] }); }).then(() => {
      editing = { s: data.sections.length - 1, rename: true };
      draw();
    });

    draw();
    setTimeout(() => q.focus(), 0);
    // (not drawn over a form or a name being typed: it is drawn again when that ends)
    load(api).then(() => { if (!editing) draw(); }, (e) => { err.textContent = `Could not read the bookmarks: ${e.message}`; });
  },
};
