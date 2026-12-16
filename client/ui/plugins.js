// The Plugins page (opened from Settings): the plugins in this client's checkout (plugins/<name>/), where
// each one's widget shows (on every server, on the ones picked, or nowhere) and the order of the widgets
// (the list's: drag a plugin to move it). The local client keeps both (client/main.mjs, "plugins"); a change
// is saved as it is made, and the widgets are drawn again. A plugin's files can be looked at, not edited.
import { h } from './render.js';
import { listPage, listItem, choiceCards, fileButtons, askFor } from './page.js';
import { dragTo } from './layer.js';

const WHERE = [
  ['all', 'Every server', 'Its widget shows whichever server a tab is on'],
  ['some', 'Some servers', 'Only on the servers ticked below'],
  ['off', 'Off', 'Its widget shows nowhere'],
];
const kindOf = (where) => (Array.isArray(where) ? 'some' : where);
const tagOf = (p) => (p.error ? 'error' : p.where === 'off' ? 'off' : Array.isArray(p.where) ? `${p.where.length} server${p.where.length === 1 ? '' : 's'}` : 'every server');

// `ctx`: { call, post: { data } or { error } without an alert, openModal, onChange(): the widgets to draw again }
// (data.current: the tab's server, which Some servers starts with)
export function createPluginsPage(ctx) {
  let data = null; // { plugins: [...], servers: [{ id, host, detail }] }
  let sel = null; // the plugin shown
  let view = null;
  const page = listPage({
    id: 'pluginsView', mode: 'plugins-mode', title: 'Plugins', save: () => {}, load, draw,
    sub: 'What plugins add to this page: plugins/ in this client\'s checkout. Their widgets sit above the Usage card, in the order of this list.',
    opened: (v) => { view = v; },
    failed: () => { data = null; },
  });
  const plugin = () => data?.plugins.find((p) => p.name === sel);

  async function load() {
    const out = await askFor(ctx.post, 'pluginPage', 'This client was started before the Plugins page existed: restart it (client.mjs), then open the page again.');
    if (out.error != null) return out.error;
    data = out.data;
    if (!plugin()) sel = data.plugins[0]?.name ?? null;
  }

  let drag = null; // the name of the plugin being dragged
  async function move(names) {
    const by = new Map(data.plugins.map((p) => [p.name, p]));
    data.plugins = names.map((n) => by.get(n)); // (shown at once; then as the client has it)
    draw();
    const d = await ctx.call('pluginOrder', { names });
    if (d === undefined) await load(); else data = d;
    draw();
    ctx.onChange();
  }

  async function set(where) {
    const d = await ctx.call('pluginSet', { name: sel, where });
    if (d === undefined) await load(); // (refused: drawn as it is kept)
    else data = d;
    draw();
    ctx.onChange();
  }

  function drawList() {
    const nav = view.querySelector('.sk-list');
    nav.replaceChildren(h('div', 'sk-head', 'Plugins'), ...data.plugins.map((p) => {
      const tag = tagOf(p);
      const b = listItem(p.name, { tag, tagCls: tag === 'off' || tag === 'error' ? tag : '', cls: p.name === sel ? ' on' : '', title: p.description || p.title, pick: () => { sel = p.name; draw(); } });
      // Dragged onto another plugin's upper half it goes above that one, onto its lower half below.
      b.draggable = true;
      dragTo(b, { root: nav, keep: true, accepts: () => drag != null,
        start: () => { drag = p.name; return ['text/plain', p.name]; },
        end: () => { drag = null; },
        mark: (lower) => (drag !== p.name ? (lower ? 'drop-below' : 'drop-above') : ''),
        drop: (lower) => {
          if (drag === p.name) return;
          const names = data.plugins.map((x) => x.name).filter((n) => n !== drag);
          names.splice(names.indexOf(p.name) + (lower ? 1 : 0), 0, drag);
          if (names.join() !== data.plugins.map((x) => x.name).join()) move(names);
        } });
      return b;
    }));
    if (!data.plugins.length) nav.append(h('div', 'sk-note', 'None yet: a plugin is a folder in plugins/ with plugin.json and ui.js.'));
  }

  function drawDetail() {
    const ed = view.querySelector('.sk-edit');
    const p = plugin();
    if (!p) return ed.replaceChildren(h('div', 'sk-note', 'No plugin to show.'));
    const parts = [h('div', 'sk-ed-head', p.title), h('div', 'sk-note', `plugins/${p.name}/`)];
    if (p.error) parts.push(h('div', 'pl-error', p.error));
    if (p.description) parts.push(h('div', 'pl-desc', p.description));
    const kind = kindOf(p.where);
    // (Some servers starts from the tab's own, when nothing was ticked before)
    parts.push(h('div', 'sk-label', 'Where it shows'), choiceCards('pl-where', WHERE, kind, (k) => set(k === 'some' ? (Array.isArray(p.where) ? p.where : [data.current].filter(Boolean)) : k)));
    if (kind === 'some') {
      const ticked = new Set(p.where);
      // the servers the page knows, and any ticked one it no longer lists
      const servers = [...data.servers, ...p.where.filter((id) => !data.servers.some((s) => s.id === id)).map((id) => ({ id, host: id.replace(/^ssh:/, ''), detail: '' }))];
      const list = h('div', 'pl-servers');
      for (const s of servers) {
        const l = h('label', 'hall');
        const box = h('input', null, null, { type: 'checkbox', checked: ticked.has(s.id), onchange: () => set(box.checked ? [...p.where, s.id] : p.where.filter((id) => id !== s.id)) });
        l.append(box, h('span', null, s.id === 'local' ? 'This machine' : s.host));
        if (s.detail && s.id !== 'local') l.append(h('span', 'pl-detail', s.detail));
        list.append(l);
      }
      parts.push(list);
    }
    if (p.files?.length) {
      parts.push(h('div', 'sk-label', 'Files'), fileButtons(p.files, { dir: `plugins/${p.name}`, title: 'Look at it (the page doesn\'t edit a plugin\'s files)',
        read: (file) => ctx.call('pluginFile', { name: p.name, file }), openModal: ctx.openModal }));
    }
    ed.replaceChildren(...parts);
  }

  function draw() {
    drawList();
    drawDetail();
  }

  return { show: page.show, hide: page.hide };
}
