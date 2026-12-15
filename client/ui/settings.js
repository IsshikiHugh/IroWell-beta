// The Settings panel, a tab each. General: the page's theme colour and the engine a new session starts on
// (kept on the server the page is on), and what holds across hosts (UI plugins, the Slack app, kept on
// this computer and sent to every server). One per engine: what a new session of it starts with on this server
// (model, effort, permissions), and its own features (the others' as their declarations offer them). Each change is saved as soon as it
// is made. Unset values follow the engine's own configuration, which IroWell never edits.
import { h } from './render.js';
import { ask } from './dialog.js';

export function openSettings(ctx) {
  let st = ctx.getSettings();
  const host = ctx.serverName() || 'this server';
  const body = ctx.openModal('Settings');
  body.classList.add('settings');
  body.parentElement.style.width = 'min(620px, 100%)';
  const tabs = h('div', 'set-tabs'), content = h('div');
  tabs.setAttribute('role', 'tablist'); tabs.setAttribute('aria-label', 'Settings category');
  body.append(h('div', 'set-note', host), tabs, content);
  const button = (label, run) => { const b = h('button', 'set-open', label); b.type = 'button'; b.onclick = run; return b; };
  const note = text => h('div', 'set-note', text);
  const group = text => h('h4', null, text);
  const link = (label, hint, text, open) => {
    const r = h('div', 'set-row'), info = h('div', 'set-text');
    info.append(h('div', 'set-label', label), h('div', 'set-hint', hint));
    r.append(info, button(`${text} →`, open)); return r;
  };
  const select = (name, options, value, save) => {
    const el = h('select', 'set-select'); el.name = name; el.save = save;
    for (const entry of options) {
      const { value: v, label, disabled, description } = Array.isArray(entry) ? { value: entry[0], label: entry[1] } : entry;
      const o = h('option', null, label); o.value = v; o.disabled = !!disabled; o.title = description || ''; el.append(o);
    }
    if (value && ![...el.options].some(o => o.value === value)) { const o = h('option', null, `${value} (not currently listed)`); o.value = value; el.append(o); }
    el.value = value || ''; return el;
  };
  const row = (label, hint, control) => {
    const r = h('label', 'set-row'), info = h('span', 'set-text'), saved = h('span', 'set-saved');
    info.append(h('span', 'set-label', label), typeof hint === 'string' ? h('span', 'set-hint', hint) : hint);
    r.append(info, saved, control);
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

  async function general(pane) {
    const engine = select('default-engine', [['', 'Remember per project'], ['claude', 'Claude (Anthropic)'], ...ctx.engines.map((e) => [e.id, `${e.label} (${e.vendor})`])], st.defaultEngine, v => save({ defaultEngine: v || null }));
    engine.disabled = !('defaultEngine' in st);
    pane.append(group(`On this host (${host})`),
      row('Theme colour', 'The page colour when a session has none of its own (/color)', select('theme', [['', 'Clay (built in)'], ...ctx.colors.map(n => [n, n[0].toUpperCase() + n.slice(1)])], st.color, v => ctx.setThemeColor(v))),
      row('New session engine', engine.disabled ? 'Reconnect to update this server first' : 'Remember each project’s last choice, or start with a fixed engine', engine),
      group('Across hosts'),
      link('UI skills', 'The system prompt and skills that tell every engine what this web UI can show', 'Manage', ctx.openSkills),
      link('UI plugins', 'IroWell widgets and the servers they appear on', 'Manage', ctx.openPlugins));
    const slack = await ctx.call('slackState', {}, { quiet: true });
    if (slack && pane.isConnected) pane.append(...slackSection(slack, { call: ctx.call }));
  }
  async function claude(pane) {
    pane.append(note('Loading Claude models…'));
    const models = await ctx.models();
    if (!pane.isConnected) return;
    pane.replaceChildren(note(`Defaults apply to new Claude sessions on ${host}.`), group('New session defaults'));
    if (!models.length) pane.append(note('Claude models are unavailable on this host.'));
    const def = st.defaults;
    const saveDefault = key => value => save({ engine: 'claude', defaults: { [key]: value || null } });
    pane.append(
      row('Model', 'Follow Claude Code, or set an IroWell default', select('claude-model', [['', 'Use Claude config'], ...models.map(m => [m.value, m.displayName || m.value])], def.model, saveDefault('model'))),
      row('Effort', 'How much it thinks before answering', select('claude-effort', [['', 'Use Claude config'], ...ctx.efforts], def.effort, saveDefault('effort'))),
      row('Permission mode', 'How a new Claude session asks before it acts', select('claude-mode', [['', 'Use Claude config'], ...ctx.modes], def.mode, async v => {
        if (v === 'bypassPermissions' && !await ask(null, { ok: 'Bypass permissions' })) return false;
        return saveDefault('mode')(v);
      })), group('Claude features'),
      link('Output style', 'Shared with Claude Code on this host', 'Open', ctx.openStyles),
      row('Sampling interval', 'How often plan usage is recorded on this host (every engine’s), whether the page is open or not',
        select('sampling', st.intervals.map(m => [String(m), m === 60 ? 'Every hour' : `Every ${m} minutes`]), String(st.usageInterval), v => save({ usageInterval: Number(v) }))));
  }
  // An engine on the contract (engines.js): its runtime and account, what its new sessions start with here, and its MCP
  // servers, each where the engine has it.
  async function engineTab(pane, e) {
    const has = (f) => e.supports[f] === true, op = (name, args = {}) => ctx.call('engine', { engine: e.id, op: name, args }, { quiet: true });
    pane.append(note(`Loading ${e.label}…`));
    const [rt, models, access] = await Promise.all([op('runtime'), has('model.list') ? op('models', { cwd: ctx.cwd }) : null, has('access') ? op('access', { cwd: ctx.cwd }) : null]);
    if (!pane.isConnected) return;
    pane.replaceChildren(link('Runtime & account', rt?.ok ? `${e.label} ${rt.version || ''}`.trim() : rt?.why || `${e.label} can’t run on ${host}`, 'Open', () => ctx.openAccount(e.id)));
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
    const mcp = details('MCP servers');
    mcp.append(note('Loading…'));
    mcp.ontoggle = async () => {
      if (!mcp.open || mcp.dataset.loaded) return;
      mcp.dataset.loaded = 'true';
      const r = await op('mcp', { cwd: ctx.cwd, ...(ctx.engine === e.id && ctx.nativeSessionId ? { id: ctx.nativeSessionId } : {}) });
      if (!mcp.isConnected) return;
      if (!r) { delete mcp.dataset.loaded; mcp.lastChild.textContent = 'Could not read them: close and open to try again'; return; }
      const state = { connected: 'Connected', starting: 'Connecting', failed: 'Failed', signin: 'Needs sign-in', off: 'Off', unknown: 'State unknown' };
      mcp.lastChild.remove();
      if (!r.servers.length) mcp.append(note('None'));
      for (const x of r.servers) mcp.append(note([x.name, state[x.state], x.why].filter(Boolean).join(' · ')));
    };
    pane.append(mcp);
  }
  async function show(name) {
    st = ctx.getSettings();
    for (const tab of tabs.children) tab.setAttribute('aria-selected', String(tab.dataset.tab === name));
    const pane = h('div', 'set-content'); pane.id = `settings-${name}`; pane.setAttribute('role', 'tabpanel'); pane.setAttribute('aria-labelledby', `settings-tab-${name}`);
    content.replaceChildren(pane);
    const e = ctx.engines.find((x) => x.id === name);
    await (e ? engineTab(pane, e) : { general, claude }[name](pane));
  }
  for (const name of ['general', 'claude', ...ctx.engines.map((e) => e.id)]) {
    const tab = button(name === 'general' ? 'General' : name === 'claude' ? 'Claude' : ctx.engines.find((e) => e.id === name).label, () => show(name));
    tab.className = 'set-tab'; tab.dataset.tab = name; tab.id = `settings-tab-${name}`;
    tab.setAttribute('role', 'tab'); tab.setAttribute('aria-controls', `settings-${name}`); tabs.append(tab);
  }
  void show(ctx.engine || 'general');
}

// The Slack app forward mode goes through (server/slack.mjs), the same on every server (the client keeps it and gives
// it to each, client/main.mjs): its tokens are never shown, only whether they are set.
function slackSection(slack, { call }) {
  const out = [];
  const head = h('div', 'set-row');
  const copy = h('a', null, 'Copy the app manifest');
  copy.href = '#';
  copy.className = 'set-link';
  copy.onclick = async (ev) => {
    ev.preventDefault();
    try { await navigator.clipboard.writeText(slack.manifest || ''); copy.textContent = 'Copied'; } catch { copy.textContent = 'Could not copy'; }
    setTimeout(() => { copy.textContent = 'Copy the app manifest'; }, 1500);
  };
  head.append(h('div', 'set-text set-label set-sub', 'Slack'), copy);
  out.push(head);
  const field = (label, id, placeholder, set) => {
    const r = h('div', 'set-row set-field');
    const lab = h('label', 'set-text set-label', label);
    lab.htmlFor = id;
    const inp = h('input', 'set-token');
    inp.id = id;
    inp.autocomplete = 'off';
    inp.spellcheck = false;
    inp.placeholder = set ? `${placeholder} (saved)` : placeholder;
    r.append(lab, inp);
    out.push(r);
    return inp;
  };
  const app = field('App token', 'slackApp', 'xapp-…', slack.appToken);
  const bot = field('Bot token', 'slackBot', 'xoxb-…', slack.botToken);
  const member = field('Your member ID', 'slackMember', 'U0123ABCD', false);
  member.value = slack.userId || '';
  const foot = h('div', 'set-row set-foot');
  const saved = h('span', 'set-saved');
  const save = h('button', 'primary', 'Save');
  save.type = 'button';
  const note = (text, ms = 1500) => { saved.textContent = text; clearTimeout(note.t); note.t = setTimeout(() => { saved.textContent = ''; }, ms); };
  save.onclick = async () => {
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
    app.value = bot.value = '';
    app.placeholder = 'xapp-… (saved)';
    bot.placeholder = 'xoxb-… (saved)';
    disconnect.hidden = false;
    note('Saved');
  };
  // Slack taken off: the tokens and the member ID go, here and on every server (as a change to them goes).
  const disconnect = h('button', null, 'Disconnect');
  disconnect.type = 'button';
  disconnect.title = 'Take the Slack tokens and member ID off';
  disconnect.hidden = !(slack.appToken || slack.botToken || slack.userId);
  disconnect.onclick = async () => {
    if (!await ask(null, { ok: 'Disconnect Slack' })) return;
    disconnect.disabled = true;
    const r = await call('slackClear');
    disconnect.disabled = false;
    if (!r) return;
    slack = r;
    app.value = bot.value = member.value = '';
    app.placeholder = 'xapp-…';
    bot.placeholder = 'xoxb-…';
    disconnect.hidden = true;
    note('Disconnected');
  };
  foot.append(saved, disconnect, save);
  out.push(foot);
  return out;
}
