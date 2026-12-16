// A full page in place of the conversation, opened from Settings (UI Skills, Output style): a bar with its
// title, a line about it and the way back, then what `build()` gives. ⌘/Ctrl-S calls `save` while it shows.
// It is made the first time it shows; <main> has the class `mode` while it does (style/pages.css).
import { h, button, highlight, langOf } from './render.js';

export function fullPage({ id, mode, title, sub, build, save }) {
  let view = null;
  const main = () => document.querySelector('main');
  function make() {
    view = h('section', null, null, { id, hidden: true });
    const bar = h('div', 'usage-bar');
    const head = h('div', 'sk-title');
    head.append(h('h2', null, title), h('div', 'sk-sub', sub));
    bar.append(head, button('← Back to the session', hide));
    view.append(bar, ...build());
    // (on the document: a redraw can take the focus off the page's controls)
    document.addEventListener('keydown', (ev) => {
      if (!view.hidden && (ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 's') { ev.preventDefault(); save(); }
    });
    main().prepend(view);
  }
  // Its <section>.
  function show() {
    if (!view) make();
    main().classList.add(mode);
    view.hidden = false;
    return view;
  }
  function hide() {
    if (!view || view.hidden) return;
    view.hidden = true;
    main().classList.remove(mode);
  }
  return { show, hide };
}

// A list-and-editor page on fullPage (UI Skills, Plugins): a list on the left (nav.sk-list), what is picked in it on
// the right (.sk-edit), then what `below()` gives under both. Each time it shows: `opened(section)`, then `load()`
// reads what it lists; its error, if that could not be had, is said in place of the two (`failed()` does the rest),
// else `draw()` draws them. A redraw put off while a hold was under way (hold.js) comes when it ends.
export function listPage({ opened, load, failed, draw, below = () => [], ...opts }) {
  const panes = () => [h('nav', 'sk-list'), h('div', 'sk-edit')];
  const page = fullPage({ ...opts, build: () => {
    const wrap = h('div', 'sk-wrap');
    wrap.append(...panes());
    wrap.addEventListener('holdend', () => setTimeout(draw));
    return [wrap, ...below()];
  } });
  async function show() {
    const view = page.show();
    opened(view);
    const error = await load();
    if (view.hidden) return;
    if (error) {
      view.querySelector('.sk-wrap').replaceChildren(h('div', 'sk-error', error));
      return void failed();
    }
    if (!view.querySelector('.sk-list')) view.querySelector('.sk-wrap').replaceChildren(...panes());
    draw();
  }
  return { show, hide: page.hide };
}

// An entry of the list: its name, then `tag` (its class sk-tag and `tagCls`); `pick()` on a click.
export function listItem(name, { tag, tagCls = '', cls = '', title, pick }) {
  const b = button(null, pick, { cls: 'sk-item' + cls, title });
  b.append(h('span', 'sk-name', name));
  if (tag) b.append(h('span', `sk-tag ${tagCls}`, tag));
  return b;
}

// The options of a choice as cards, each with its radio button (`options`: [value, label, hint]; `value`: the one
// picked); `pick(value)` when another one is.
export function choiceCards(name, options, value, pick) {
  const box = h('div', 'sk-modes');
  for (const [v, label, hint] of options) {
    const l = h('label', 'sk-mode' + (value === v ? ' on' : ''));
    l.append(h('input', null, null, { type: 'radio', name, checked: value === v, onchange: () => pick(v) }), h('b', null, label), h('span', null, hint));
    box.append(l);
  }
  return box;
}

// A button for each of the files `names`, which shows the file in a dialog (`openModal(title)`), titled with its path in
// `dir`, as `read(name)` gives its text (null: nothing to show).
export function fileButtons(names, { dir, title, read, openModal }) {
  const box = h('div', 'sk-files');
  for (const name of names) {
    box.append(button(name, async () => {
      const text = await read(name);
      if (text == null) return;
      openModal(`${dir}/${name}`).append(h('pre', 'sk-file', null, { innerHTML: `<code class="hljs">${highlight(text, langOf(name))}</code>` }));
    }, { title }));
  }
  return box;
}

// `post(type)`'s answer, { data } or { error }. A client or server from before the command answers 400
// for it: then the error is `old`, what to do about it, instead of a bare status code.
export async function askFor(post, type, old) {
  const out = await post(type);
  return out.error != null && /\b400$/.test(out.error) ? { error: old } : out;
}
