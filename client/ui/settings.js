// The Settings panel, a tab each. General: the page's theme colour and the engine a new session starts on
// (kept on the server the page is on), and what holds across hosts (the system prompt, UI skills and plugins, the
// Slack app, kept on this computer and sent to every server). One per engine: what a new session of it starts with on this server
// (model, effort, permissions), and its own features (the others' as their declarations offer them). Each change is saved as soon as it
// is made. Unset values follow the engine's own configuration, which IroWell never edits.
import { h, button, onEnter, webUrl } from './render.js';
import { ask } from './dialog.js';

export function openSettings(ctx) {
  let st = ctx.getSettings();
  const host = ctx.serverName() || 'this server';
  const body = ctx.openModal('Settings');
  body.classList.add('settings');
  body.parentElement.style.width = 'min(620px, 100%)';
  const tabs = h('div', 'set-tabs', null, { role: 'tablist', 'aria-label': 'Settings category' }), content = h('div');
  body.append(h('div', 'set-note', host), tabs, content);
  const note = text => h('div', 'set-note', text);
  const group = text => h('h4', null, text);
  // A row's text (in `tag`s): its name, then what it is (a line, or a node).
  const about = (tag, label, hint) => { const t = h(tag, 'set-text'); t.append(h(tag, 'set-label', label), typeof hint === 'string' ? h(tag, 'set-hint', hint) : hint); return t; };
  const link = (label, hint, text, open) => {
    const r = h('div', 'set-row');
    r.append(about('div', label, hint), button(`${text} →`, open, { cls: 'set-open' })); return r;
  };
  const select = (name, options, value, save) => {
    const el = h('select', 'set-select', null, { name, save });
    for (const entry of options) {
      const { value: v, label, disabled, description } = Array.isArray(entry) ? { value: entry[0], label: entry[1] } : entry;
      el.append(h('option', null, label, { value: v, disabled: !!disabled, title: description || '' }));
    }
    if (value && ![...el.options].some(o => o.value === value)) el.append(h('option', null, `${value} (not currently listed)`, { value }));
    el.value = value || ''; return el;
  };
  const row = (label, hint, control) => {
    const r = h('label', 'set-row'), saved = h('span', 'set-saved');
    r.append(about('span', label, hint), saved, control);
    let last = control.value;
    control.onchange = async () => {
      saved.textContent = ''; control.disabled = true;
      try {
        const ok = await control.save(control.value);
        if (!ok) control.value = last; else last = control.value;
        saved.textContent = ok ? 'Saved' : '';
        setTimeout(() => { saved.textContent = ''; }, 1500);
      } finally { control.disabled = false; }
    };
    return r;
  };
  const details = title => { const el = h('details', 'set-details'); el.append(h('summary', null, title)); return el; };
  const save = async values => { const result = await ctx.call('setSettings', values); if (!result) return false; st = result; return true; };
  const enabled = (id) => !st.disabledEngines?.includes(id);

  async function general(pane) {
    const engine = select('default-engine', [['', 'Remember per project'], ...ctx.engines.filter((e) => enabled(e.id)).map((e) => [e.id, `${e.label} (${e.vendor})`])], st.defaultEngine, v => save({ defaultEngine: v || null }));
    pane.append(group(`On this host (${host})`),
      row('Theme colour', 'The page colour when a session has none of its own (/color)', select('theme', [['', 'Clay (built in)'], ...ctx.colors.map(n => [n, n[0].toUpperCase() + n.slice(1)])], st.color, v => ctx.setThemeColor(v))),
      row('New session engine', 'Remember each project’s last choice, or start with a fixed engine', engine),
      row('Sampling interval', 'How often plan usage is recorded on this host (every engine’s), whether the page is open or not',
        select('sampling', st.intervals.map(m => [String(m), m === 60 ? 'Every hour' : `Every ${m} minutes`]), String(st.usageInterval), v => save({ usageInterval: Number(v) }))),
      group('Across hosts'),
      link('System prompt', 'Added in every session, whatever its engine: IroWell’s part about this web UI, then your style (language, tone)', 'Edit', () => ctx.openSkills(':style')),
      link('UI skills', 'The skills that tell every engine what this web UI can show', 'Manage', () => ctx.openSkills()),
      link('UI plugins', 'IroWell widgets and the servers they appear on', 'Manage', ctx.openPlugins));
    const slack = await ctx.call('slackState', {}, { quiet: true });
    if (slack && pane.isConnected) pane.append(...slackSection(slack, { call: ctx.call }));
  }
  // Whether the engine is switched on here: off, the page shows it nowhere but in Settings. The last one on stays on.
  function enabledRow(e) {
    const r = h('label', 'set-row'), saved = h('span', 'set-saved');
    const box = h('input', null, null, { type: 'checkbox', name: `${e.id}-enabled`, checked: enabled(e.id) });
    const last = () => enabled(e.id) && ctx.engines.every((x) => x.id === e.id || !enabled(x.id));
    const lock = () => { box.disabled = last(); box.title = box.disabled ? 'One engine at least stays enabled' : ''; };
    box.onchange = async () => {
      saved.textContent = ''; box.disabled = true;
      const ok = await save({ engine: e.id, enabled: box.checked });
      if (!ok) box.checked = enabled(e.id);
      saved.textContent = ok ? 'Saved' : '';
      setTimeout(() => { saved.textContent = ''; }, 1500);
      lock();
    };
    lock();
    r.append(about('span', 'Enabled', `Off: ${e.label} is hidden everywhere but here (new sessions, models, usage)`), saved, box);
    return r;
  }
  // An engine on the contract (engines.js): whether it is on, its runtime and account, what its new sessions start with
  // here, and its MCP servers, each where the engine has it.
  async function engineTab(pane, e) {
    const has = (f) => e.supports[f] === true, op = (name, args = {}) => ctx.call('engine', { engine: e.id, op: name, args }, { quiet: true });
    const on = enabledRow(e), loading = note(`Loading ${e.label}…`);
    pane.append(on, loading);
    const [rt, models, access] = await Promise.all([op('runtime'), has('model.list') ? op('models', { cwd: ctx.cwd }) : null, has('access') ? op('access', { cwd: ctx.cwd }) : null]);
    if (!loading.isConnected) return;
    loading.replaceWith(link('Runtime & account', rt?.ok ? `${e.label} ${rt.version || ''}`.trim() : rt?.why || `${e.label} can’t run on ${host}`, 'Open', () => ctx.openAccount(e.id)));
    if (!rt?.ok) return;
    const own = `Use ${e.label} config`, defaults = h('div');
    const update = (values) => save({ engine: e.id, defaults: values }).then((ok) => { if (ok) paint(); return ok; });
    function paint() {
      const def = st.engineDefaults?.[e.id] || {}, list = models?.models || [];
      const model = list.find((m) => m.id === (def.model || models?.default));
      defaults.replaceChildren(group('New session defaults'), note(`Defaults apply to new ${e.label} sessions on ${host}.`));
      if (has('model.list')) defaults.append(
        row('Model', models ? `${e.label}’s own: ${list.find((m) => m.id === models.default)?.label || models.default || 'its default'}` : `${e.label} gives no list of models here`,
          select(`${e.id}-model`, [['', own], ...list.map((m) => [m.id, m.label])], def.model, (v) => update({ model: v || null, effort: null }))),
        row('Effort', 'How much it thinks before answering', select(`${e.id}-effort`, [['', own], ...(model?.efforts || []).map((x) => [x.id, x.label])], def.effort, (v) => update({ effort: v || null }))));
      for (const g of access?.groups || []) {
        defaults.append(row(g.label, `${e.label}’s own: ${g.options.find((o) => o.id === access.default?.[g.id])?.label || 'its default'}`,
          select(`${e.id}-access-${g.id}`, [['', own], ...g.options.map((o) => ({ value: o.id, label: o.label, description: o.description, disabled: !!o.disabled }))], def.access?.[g.id], async (v) => {
            const o = g.options.find((x) => x.id === v);
            if (o?.confirm && !await ask(o.confirm, { ok: o.label })) return false;
            const next = { ...def.access };
            if (v) next[g.id] = v; else delete next[g.id];
            return update({ access: Object.keys(next).length ? next : null });
          })));
      }
    }
    paint();
    pane.append(defaults);
    pane.append(group('Environment'));
    if (!has('mcp.status')) return void pane.append(row('MCP servers', e.supports['mcp.status']?.why || `${e.label} doesn’t say`, h('span')));
    const mcp = details('MCP servers'), list = h('div');
    mcp.append(list);
    list.append(note('Loading…'));
    // Each server with its controls, and a row to add one. Without mcp.manage the controls are there, greyed, with the
    // engine's reason. After each change the list is read again; what the change said stays on its row (the add row: '').
    const where = { cwd: ctx.cwd, ...(ctx.engine === e.id && ctx.nativeSessionId ? { id: ctx.nativeSessionId } : {}) };
    const off = has('mcp.manage') ? '' : e.supports['mcp.manage']?.why || `${e.label} doesn’t say`;
    const state = { connected: 'Connected', starting: 'Connecting', failed: 'Failed', signin: 'Needs sign-in', off: 'Off', unknown: 'State unknown' };
    const said = new Map();
    const control = (el) => { if (off) { el.disabled = true; el.title = off; } return el; };
    const say = (info, name) => { const s = said.get(name); if (s) info.append(h('div', `set-hint${s.bad ? ' err' : ''}`, s.text)); };
    async function act(name, opName, args, done) {
      said.delete(name);
      for (const el of list.querySelectorAll('button, input')) el.disabled = true; // (one change at a time: the list is drawn again after it)
      let why;
      const r = await ctx.call('engine', { engine: e.id, op: opName, args }, { failed: (x) => { why = x; } });
      if (why) said.set(name, { text: why, bad: true });
      else if (r !== undefined) { const text = done?.(r); if (text) said.set(name, { text }); }
      await draw();
      return !why && r !== undefined;
    }
    const server = (x) => {
      const r = h('div', 'set-row'), info = about('div', x.name, [state[x.state], x.why].filter(Boolean).join(' · ')), on = x.state !== 'off', a = { name: x.name };
      say(info, x.name);
      r.append(info);
      if (x.state === 'signin') {
        r.append(control(button('Sign in', () => {
          const tab = window.open('', '_blank'); // (opened on the click, so no popup blocker stops it)
          void act(x.name, 'mcpLogin', { ...a, cwd: where.cwd }, (got) => {
            // (only a web address is opened: the blank tab is this page's own, and a javascript: one would run as it)
            if (!webUrl(got.open)) { tab?.close(); return 'The server gave no web page to sign in on'; }
            if (tab) { tab.opener = null; tab.location.href = got.open; }
            return 'Sign in on the page that opened, then come back and Reconnect';
          }).then((ok) => { if (!ok) tab?.close(); });
        }, { cls: 'set-open' })));
      }
      r.append(control(button('Reconnect', () => act(x.name, 'mcpReconnect', { ...a, ...where }), { cls: 'set-open' })),
        control(button(on ? 'Switch off' : 'Switch on', () => act(x.name, 'mcpSwitch', { ...a, on: !on, ...where }), { cls: 'set-open' })),
        control(button('Remove', async () => { if (await ask(null, { ok: `Remove ${x.name}` })) await act(x.name, 'mcpRemove', { ...a, cwd: where.cwd }); }, { cls: 'set-open' })));
      return r;
    };
    const typed = { name: '', line: '' }; // (what is in the add row, kept over the redraw; gone once it is added)
    const adder = () => {
      const r = h('div', 'set-row set-add'), info = h('div', 'set-text');
      const field = (key, label) => control(h('input', 'set-token', null, { placeholder: label, value: typed[key], autocomplete: 'off', spellcheck: false, 'aria-label': label,
        oninput: (ev) => { typed[key] = ev.target.value; }, onkeydown: onEnter(() => add.click()) }));
      const add = control(button('Add', async () => {
        const name = typed.name.trim(), config = serverConfig(typed.line);
        if (!name || !config) {
          said.set('', { text: !name ? 'Give it a name' : config === null ? 'A quote isn’t closed' : 'Give the command or URL', bad: true });
          return void r.replaceWith(adder());
        }
        add.disabled = true;
        await act('', 'mcpSave', { name, cwd: where.cwd, config }, () => { typed.name = typed.line = ''; });
      }, { cls: 'set-open' }));
      info.append(field('name', 'Name'), field('line', 'Command or URL'));
      say(info, '');
      r.append(info, add);
      return r;
    };
    async function draw() {
      const r = await op('mcp', where);
      if (!mcp.isConnected) return;
      if (!r) { delete mcp.dataset.loaded; list.replaceChildren(note('Could not read them: close and open to try again')); return; }
      list.replaceChildren(...(r.servers.length ? r.servers.map(server) : [note('None')]), adder());
    }
    mcp.ontoggle = () => {
      if (!mcp.open || mcp.dataset.loaded) return;
      mcp.dataset.loaded = 'true';
      void draw();
    };
    pane.append(mcp);
  }
  async function show(name) {
    st = ctx.getSettings();
    for (const tab of tabs.children) tab.setAttribute('aria-selected', String(tab.dataset.tab === name));
    const pane = h('div', 'set-content', null, { id: `settings-${name}`, role: 'tabpanel', 'aria-labelledby': `settings-tab-${name}` });
    content.replaceChildren(pane);
    const e = ctx.engines.find((x) => x.id === name);
    await (e ? engineTab(pane, e) : general(pane));
  }
  for (const name of ['general', ...ctx.engines.map((e) => e.id)]) {
    tabs.append(button(name === 'general' ? 'General' : ctx.engines.find((e) => e.id === name).label, () => show(name),
      { cls: 'set-tab', dataset: { tab: name }, id: `settings-tab-${name}`, role: 'tab', 'aria-controls': `settings-${name}` }));
  }
  void show(ctx.engines.some((e) => e.id === ctx.engine) ? ctx.engine : 'general');
}

// An MCP server from the one field it is given in: an http(s) address, or a command line, split as a shell splits it
// (quotes and backslashes; no variables or globs). undefined: nothing in it; null: a quote isn't closed.
function serverConfig(text) {
  const line = text.trim();
  if (!line) return undefined;
  if (/^https?:\/\/\S+$/i.test(line)) return { url: line };
  const words = [];
  let word = null, quote = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote === "'") { if (c === "'") quote = ''; else word += c; continue; }
    if (c === '\\' && i + 1 < line.length && (!quote || '"\\$`'.includes(line[i + 1]))) { word = (word ?? '') + line[++i]; continue; }
    if (quote === '"') { if (c === '"') quote = ''; else word += c; continue; }
    if (c === '"' || c === "'") { quote = c; word ??= ''; continue; }
    if (/\s/.test(c)) { if (word !== null) words.push(word); word = null; continue; }
    word = (word ?? '') + c;
  }
  if (quote) return null;
  if (word !== null) words.push(word);
  const [command, ...args] = words;
  return args.length ? { command, args } : { command };
}

// The Slack app forward mode goes through (server/slack.mjs), the same on every server (the client keeps it and gives
// it to each, client/main.mjs): its tokens are never shown, only whether they are set.
function slackSection(slack, { call }) {
  const out = [];
  const head = h('div', 'set-row');
  const copy = h('a', 'set-link', 'Copy the app manifest', { href: '#' });
  copy.onclick = async (ev) => {
    ev.preventDefault();
    try { await navigator.clipboard.writeText(slack.manifest || ''); copy.textContent = 'Copied'; } catch { copy.textContent = 'Could not copy'; }
    setTimeout(() => { copy.textContent = 'Copy the app manifest'; }, 1500);
  };
  head.append(h('div', 'set-text set-label set-sub', 'Slack'), copy);
  out.push(head);
  const field = (label, id, placeholder, set) => {
    const r = h('div', 'set-row set-field');
    const inp = h('input', 'set-token', null, { id, autocomplete: 'off', spellcheck: false });
    inp.saved = (on) => { inp.value = ''; inp.placeholder = on ? `${placeholder} (saved)` : placeholder; }; // (emptied, it says whether one is kept)
    inp.saved(set);
    r.append(h('label', 'set-text set-label', label, { htmlFor: id }), inp);
    out.push(r);
    return inp;
  };
  const app = field('App token', 'slackApp', 'xapp-…', slack.appToken);
  const bot = field('Bot token', 'slackBot', 'xoxb-…', slack.botToken);
  const member = field('Your member ID', 'slackMember', 'U0123ABCD', false);
  member.value = slack.userId || '';
  const foot = h('div', 'set-row set-foot');
  const saved = h('span', 'set-saved');
  const note = (text, ms = 1500) => { saved.textContent = text; clearTimeout(note.t); note.t = setTimeout(() => { saved.textContent = ''; }, ms); };
  const save = button('Save', async () => {
    const body = {};
    if (app.value.trim()) body.appToken = app.value.trim();
    if (bot.value.trim()) body.botToken = bot.value.trim();
    if (member.value.trim() && member.value.trim() !== (slack.userId || '')) body.userId = member.value.trim();
    // (an empty field keeps what is saved: emptied, nothing is taken off; Disconnect does that)
    if (!Object.keys(body).length) return note(member.value.trim() || !slack.userId ? 'Nothing to save' : 'Nothing to save: Disconnect takes it off', 3000);
    save.disabled = true;
    const r = await call('slackSet', body); // (Slack is asked first: a token it refuses is said so, and not kept)
    save.disabled = false;
    if (!r) return;
    slack = r;
    app.saved(true); bot.saved(true);
    disconnect.hidden = false;
    note('Saved');
  }, { cls: 'primary' });
  // Slack taken off: the tokens and the member ID go, here and on every server (as a change to them goes).
  const disconnect = button('Disconnect', async () => {
    if (!await ask(null, { ok: 'Disconnect Slack' })) return;
    disconnect.disabled = true;
    const r = await call('slackClear');
    disconnect.disabled = false;
    if (!r) return;
    slack = r;
    app.saved(false); bot.saved(false); member.value = '';
    disconnect.hidden = true;
    note('Disconnected');
  }, { title: 'Take the Slack tokens and member ID off', hidden: !(slack.appToken || slack.botToken || slack.userId) });
  foot.append(saved, disconnect, save);
  out.push(foot);
  return out;
}
