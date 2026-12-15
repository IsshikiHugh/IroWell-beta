// The UI Skills page (opened from Settings): what the agent is told in every IroWell session, whatever its engine.
// The system prompt has two parts: IroWell's own, about this web UI (system-prompt.md), and the user's style (how
// to write: language, tone), kept by this client on this computer and given to every server at once. The skills are
// each skill's description, how it is used and its text. IroWell's part and the skills are skills/ in the client's
// checkout, which servers only ever get from the client (install, update; another host gets them as last
// committed). An edit not saved yet stays as a draft while the page is closed, until saved or reverted.
import { h, markdown, highlight, langOf, imeKey } from './render.js';
import { holdToRun, holding } from './hold.js';
import { fullPage, askFor } from './page.js';

const MODES = [
  ['passive', 'Passive', 'The agent uses it on its own when it fits; not a / command'],
  ['both', 'Agent and /', 'The agent uses it on its own, and you can run /irowell:<name>'],
  ['command', '/ only', 'Only when you run /irowell:<name>; the agent doesn\'t see it'],
  ['off', 'Off', 'Neither: the agent doesn\'t see it and it isn\'t a command'],
];
const MODE_TAG = { passive: 'passive', both: 'agent + /', command: '/ only', off: 'off' };
const PROMPT = ':prompt', STYLE = ':style'; // the system prompt's two parts' keys (no skill name starts with ":")

// A text being edited, or its rendering (the reply renderer: a diagram draws as it would in a reply).
// `mode`: 'edit' or 'preview'; `onMode`: the other one was picked.
export function textArea({ value, mode, onMode, onInput, placeholder }) {
  const box = h('div', 'sk-text');
  const tabs = h('div', 'sk-tabs');
  for (const [m, label] of [['edit', 'Edit'], ['preview', 'Preview']]) {
    const t = h('button', mode === m ? 'on' : '', label);
    t.type = 'button';
    t.onclick = () => onMode(m);
    tabs.append(t);
  }
  box.append(tabs);
  if (mode === 'preview') {
    const p = markdown(value);
    p.classList.add('sk-preview');
    box.append(p);
  } else {
    const ta = h('textarea', 'sk-area');
    ta.value = value;
    ta.spellcheck = false;
    ta.placeholder = placeholder;
    ta.oninput = () => onInput(ta.value);
    box.append(ta);
  }
  return box;
}

// "+ New …" at the foot of a list, which turns into a box for the name: Enter makes it (`create(name)`,
// false when refused: the box stays), Escape or leaving it empty puts the button back.
export function newItemRow(label, placeholder, create) {
  const box = h('div', 'sk-new');
  const add = h('button', 'sk-add', label);
  add.type = 'button';
  add.onclick = () => {
    const input = h('input');
    input.placeholder = placeholder;
    input.spellcheck = false;
    const done = async (go) => {
      const name = input.value.trim();
      if (go && name) {
        if (!await create(name)) input.focus();
        return;
      }
      box.replaceChildren(add);
    };
    input.onkeydown = (ev) => { if (imeKey(ev)) return; if (ev.key === 'Enter') done(true); else if (ev.key === 'Escape') done(false); };
    input.onblur = () => { if (!input.value.trim()) done(false); };
    box.replaceChildren(input);
    input.focus();
  };
  box.append(add);
  return box;
}

// `ctx`: { call, post: { data } or { error } without an alert, openModal, ask, serverId(): the tab's server }
export function createSkillsPage(ctx) {
  let data = null; // { prompt: { text, version }, style: { text, version }, skills: [...], servers: [...] }
  let sel = PROMPT;
  let mode = 'edit'; // or 'preview', for the text being edited
  const drafts = new Map(); // key -> the fields as edited (only while they differ from the file)
  // A list on the left, the editor on the right, where it applies underneath.
  const page = fullPage({
    id: 'skillsView', mode: 'skills-mode', title: 'UI Skills', save,
    sub: 'What the agent is told in every session: the system prompt and the skills. Servers get them from this client.',
    build: () => {
      const wrap = h('div', 'sk-wrap');
      wrap.append(h('nav', 'sk-list'), h('div', 'sk-edit'));
      wrap.addEventListener('holdend', () => setTimeout(draw));
      return [wrap, h('div', 'sk-servers')];
    },
  });
  let view = null; // its <section>, once shown

  const item = (key) => (key === PROMPT ? data?.prompt : key === STYLE ? data?.style : data?.skills.find((s) => s.name === key));
  const fieldsOf = (key) => {
    const it = item(key);
    if (!it) return null;
    return key === PROMPT || key === STYLE ? { text: it.text } : { description: it.description, mode: it.mode, body: it.body };
  };
  const current = (key) => drafts.get(key) || fieldsOf(key);
  const dirty = (key) => drafts.has(key);
  function edit(key, patch) {
    const next = { ...current(key), ...patch };
    const saved = fieldsOf(key);
    if (saved && Object.keys(saved).every((k) => saved[k] === next[k])) drafts.delete(key);
    else drafts.set(key, next);
    drawList();
    drawFoot();
  }

  // Its error, if the list could not be had. A client started before this page existed doesn't know the
  // command: it needs a restart.
  async function load() {
    const out = await askFor(ctx.post, 'uiSkills', 'This client was started before the UI Skills page existed: restart it (client.mjs), then open the page again.');
    if (out.error != null) return out.error;
    data = out.data;
    for (const k of [...drafts.keys()]) if (!item(k)) drafts.delete(k); // its skill is gone from disk
    if (!item(sel)) sel = PROMPT;
  }

  function drawList() {
    const nav = view.querySelector('.sk-list');
    const entry = (key, name, tag, hint) => {
      const b = h('button', 'sk-item' + (key === sel ? ' on' : '') + (dirty(key) ? ' dirty' : ''));
      b.type = 'button';
      b.title = hint;
      b.append(h('span', 'sk-name', name));
      if (tag) b.append(h('span', `sk-tag ${tag.replace(/\W+/g, '')}`, tag));
      b.onclick = () => { sel = key; mode = 'edit'; draw(); };
      return b;
    };
    nav.replaceChildren(
      h('div', 'sk-head', 'System prompt'),
      entry(PROMPT, 'IroWell UI', '', 'The first part: what the agent should know about this web UI (skills/system-prompt.md)'),
      entry(STYLE, 'Your style', '', 'The second part: how the agent writes for you (language, tone), kept on this computer'),
      h('div', 'sk-head', 'Skills'),
      ...data.skills.map((s) => entry(s.name, s.name, MODE_TAG[s.mode] || '?', s.description)),
      newSkillRow(),
    );
  }

  const newSkillRow = () => newItemRow('+ New skill', 'name, like show-files', async (name) => {
    if (await ctx.call('uiSkillNew', { name }) === undefined) return false;
    await load();
    sel = name; mode = 'edit';
    draw();
    return true;
  });

  function drawEditor() {
    const ed = view.querySelector('.sk-edit');
    const f = current(sel);
    const area = (value, onInput, placeholder) => textArea({ value, mode, onMode: (m) => { mode = m; drawEditor(); }, onInput, placeholder });
    if (sel === PROMPT || sel === STYLE) {
      // (the two parts go out as one text, IroWell's first: what each is about, and the size of the whole)
      const other = current(sel === PROMPT ? STYLE : PROMPT)?.text || '';
      const tokens = Math.ceil((f.text.trim().length + other.trim().length) / 4);
      const whole = `Both parts make one system prompt, added to the agent's in every IroWell session whatever its engine, so it rides along with every request (about ${tokens} tokens together).`;
      ed.replaceChildren(
        h('div', 'sk-ed-head', sel === PROMPT ? 'System prompt · IroWell UI' : 'System prompt · Your style'),
        h('div', 'sk-note', sel === PROMPT
          ? `The first part: what the agent needs to know about this web UI in any reply; anything for one kind of task belongs in a skill. ${whole}`
          : `The second part, after IroWell's: how the agent writes for you (the language to reply in, tone, length). Kept on this computer and given to every server it connects to. ${whole}`),
        area(f.text, (text) => edit(sel, { text }), sel === PROMPT ? 'What the agent should know about this UI in every reply' : 'How the agent should write: language, tone, length…'),
      );
    } else {
      const s = item(sel);
      const desc = h('textarea', 'sk-desc');
      desc.value = f.description;
      desc.rows = 3;
      desc.oninput = () => { edit(sel, { description: desc.value }); count.textContent = `${desc.value.trim().length} characters`; };
      const count = h('span', 'sk-count', `${f.description.trim().length} characters`);
      const modes = h('div', 'sk-modes');
      for (const [m, label, hint] of MODES) {
        const l = h('label', 'sk-mode' + (f.mode === m ? ' on' : ''));
        const r = h('input');
        r.type = 'radio';
        r.name = 'sk-mode';
        r.checked = f.mode === m;
        r.onchange = () => { edit(sel, { mode: m }); drawEditor(); };
        l.append(r, h('b', null, label), h('span', null, hint.replace('<name>', s.name)));
        modes.append(l);
      }
      const parts = [
        h('div', 'sk-ed-head', `irowell:${s.name}`),
        h('div', 'sk-label', 'Description'),
        h('div', 'sk-note', 'Always in the agent\'s context: it decides whether the agent loads the skill, so say when to use it, not what it is.'),
        desc, count,
        h('div', 'sk-label', 'How it is used'), modes,
        h('div', 'sk-label', 'Text'),
        h('div', 'sk-note', 'What the agent reads once it loads the skill.'),
        area(f.body, (body) => edit(sel, { body }), 'How to do it'),
      ];
      if (s.files.length) {
        const files = h('div', 'sk-files');
        for (const name of s.files) {
          const b = h('button', null, name);
          b.type = 'button';
          b.title = 'Look at it (the page doesn\'t edit the files beside SKILL.md)';
          b.onclick = async () => {
            const text = await ctx.call('uiSkillFile', { name: s.name, file: name });
            if (text == null) return;
            const body = ctx.openModal(`skills/${s.name}/${name}`);
            const pre = h('pre', 'sk-file');
            pre.innerHTML = `<code class="hljs">${highlight(text, langOf(name))}</code>`;
            body.append(pre);
          };
          files.append(b);
        }
        parts.push(h('div', 'sk-label', 'Files beside it'), files);
      }
      ed.replaceChildren(...parts);
    }
    const foot = h('div', 'sk-foot');
    ed.append(foot);
    drawFoot();
  }

  function drawFoot() {
    const foot = view.querySelector('.sk-foot');
    if (!foot) return;
    const d = dirty(sel);
    const revert = h('button', null, 'Revert');
    revert.type = 'button';
    revert.disabled = !d;
    holdToRun(revert, () => { // it drops your changes: held for half a second (hold.js)
      drafts.delete(sel);
      draw();
    });
    const saveBtn = h('button', 'primary', 'Save');
    saveBtn.type = 'button';
    saveBtn.disabled = !d;
    saveBtn.onclick = save;
    foot.replaceChildren(h('span', 'sk-state', d ? 'Not saved' : 'Saved'), revert, saveBtn);
  }

  async function save() {
    if (!dirty(sel)) return;
    const key = sel, f = drafts.get(key), it = item(key);
    const body = key === PROMPT || key === STYLE ? { text: f.text, version: it.version } : { name: key, ...f, version: it.version };
    const d = await ctx.call(key === STYLE ? 'uiStyleSave' : 'uiSkillSave', body);
    if (d === undefined) { // refused (the file changed on disk, an empty description…): the draft stays
      await load();
      return draw();
    }
    data = d;
    drafts.delete(key);
    draw();
    const state = view.querySelector('.sk-state');
    if (state) state.textContent = 'Saved · the next session uses it';
  }

  // Where these files apply: a session reads skills/ as it starts; a server runs the copy it was last
  // installed or updated with.
  function drawServers() {
    const box = view.querySelector('.sk-servers');
    if (sel === STYLE) { // (given to each server as soon as it is saved, or the server connects)
      const said = { ok: 'new sessions get it', older: 'runs an older IroWell, without styles: Reconnect to update', newer: 'has a newer one, from another computer', failed: 'could not be given it: it is given again when it connects', away: 'gets it when it connects again' };
      const rows = (data.servers || []).map((s) => {
        const r = h('div', 'sk-server' + (s.style === 'ok' ? ' ok' : ''));
        r.append(h('span', 'dot'), h('b', null, s.host), h('span', null, said[s.style] || said.ok));
        return r;
      });
      return box.replaceChildren(h('div', 'sk-head', 'Where it applies'), ...(rows.length ? rows : [h('div', 'muted', 'Not connected to a server.')]));
    }
    const rows = (data.servers || []).map((s) => {
      const r = h('div', 'sk-server' + (s.current && !s.uncommitted ? ' ok' : ''));
      r.append(h('span', 'dot'), h('b', null, s.host),
        h('span', null, !s.current ? 'runs older files (or older server code)' : s.uncommitted ? 'runs the files as last committed' : 'new sessions get these files'));
      if (!s.current) r.append(h('span', 'muted', 'the update installs by itself: Reconnect to update, when it shows'));
      else if (s.uncommitted) r.append(h('span', 'muted', 'edits reach it once they are committed'));
      return r;
    });
    box.replaceChildren(h('div', 'sk-head', 'Where it applies'), ...(rows.length ? rows : [h('div', 'muted', 'Not connected to a server.')]));
  }

  function draw() {
    if (holding(view)) return; // not under a Revert being held (a refused Save reloads): drawn again when it ends
    drawList();
    drawEditor();
    drawServers();
  }

  async function show() {
    view = page.show();
    const error = await load();
    if (view.hidden) return;
    if (error) {
      view.querySelector('.sk-wrap').replaceChildren(h('div', 'sk-error', error));
      view.querySelector('.sk-servers').replaceChildren();
      data = null;
      return;
    }
    if (!view.querySelector('.sk-list')) view.querySelector('.sk-wrap').replaceChildren(h('nav', 'sk-list'), h('div', 'sk-edit'));
    draw();
  }
  // (opened on `key`: a part of the system prompt, or a skill; none: where it was left)
  const at = (key) => { if (key) { sel = key; mode = 'edit'; } };
  return { show, hide: page.hide, at };
}
