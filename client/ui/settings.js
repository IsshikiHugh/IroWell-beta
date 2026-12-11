// The Settings panel, in three tabs. General: the page's theme colour and the engine a new session starts on
// (kept on the server the page is on), and what holds across hosts (UI plugins, away mode's settings, kept on
// this computer and sent to every server). Claude and Codex: what a new session of that engine starts with on
// this server (model, effort, permissions), and that engine's own features. Each change is saved as soon as it
// is made. A default left on "Use … config" follows the engine's own configuration, which IroWell never edits.
import { h } from './render.js';
import { ask } from './dialog.js';
import { textArea } from './skills.js';
import { codexPermissionOptions, codexPermissionValue, codexPermissionSettings, codexAuthLabel, codexRuntimeLabel } from './codex.js';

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
  const source = origin => {
    if (!origin) return 'native config';
    const label = { user: 'user config', project: 'project config', system: 'system config', sessionFlags: 'runtime override', packagedDefaults: 'Codex default', mdm: 'managed config', enterpriseManaged: 'managed config' }[origin.type] || 'managed config';
    return origin.profile ? `${label} · ${origin.profile}` : label;
  };

  async function general(pane) {
    const engine = select('default-engine', [['', 'Remember per project'], ['claude', 'Claude (Anthropic)'], ['codex', 'Codex (OpenAI)']], st.defaultEngine, v => save({ defaultEngine: v || null }));
    engine.disabled = !('defaultEngine' in st);
    pane.append(group(`On this host (${host})`),
      row('Theme colour', 'The page colour when a session has none of its own (/color)', select('theme', [['', 'Clay (built in)'], ...ctx.colors.map(n => [n, n[0].toUpperCase() + n.slice(1)])], st.color, v => ctx.setThemeColor(v))),
      row('New session engine', engine.disabled ? 'Reconnect to update this server first' : 'Remember each project’s last choice, or start with a fixed engine', engine),
      group('Across hosts'),
      link('UI skills', 'The system prompt and skills that tell Claude and Codex what this web UI can show', 'Manage', ctx.openSkills),
      link('UI plugins', 'IroWell widgets and the servers they appear on', 'Manage', ctx.openPlugins));
    // (away mode's own: none from a server that has no away mode)
    const [away, slack] = await Promise.all([ctx.call('awayState', {}, { quiet: true }), ctx.call('awaySlack', {}, { quiet: true })]);
    if (away && pane.isConnected) pane.append(...awaySection(away, slack, { row, link, call: ctx.call, openModal: ctx.openModal }));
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
      row('Sampling interval', 'Record Claude subscription usage on this host, whether the page is open or not',
        select('sampling', st.intervals.map(m => [String(m), m === 60 ? 'Every hour' : `Every ${m} minutes`]), String(st.usageInterval), v => save({ usageInterval: Number(v) }))));
  }
  async function codex(pane) {
    if (!('codexDefaults' in st)) {
      pane.append(note('Reconnect to update this server before changing Codex defaults.')); return;
    }
    pane.append(note('Loading Codex configuration…'));
    const info = await ctx.call('codexInfo', {}, { quiet: true });
    if (!pane.isConnected) return;
    if (!info?.installed || info.error) {
      pane.replaceChildren(note(info?.error || 'Codex is not installed on this host.'), button('Install or diagnose Codex →', () => ctx.openCodexAccount(ctx.cwd))); return;
    }
    const [options, models, account] = await Promise.all([
      ctx.call('engineOptions', { engine: 'codex', cwd: ctx.cwd }, { quiet: true }),
      ctx.call('models', { engine: 'codex' }, { quiet: true }),
      ctx.call('engineAccount', { engine: 'codex', cwd: ctx.cwd }, { quiet: true }),
    ]);
    if (!pane.isConnected) return;
    if (!options || !models) {
      pane.replaceChildren(note('Could not read Codex configuration.'), button('Open diagnostics →', () => ctx.openCodexAccount(ctx.cwd))); return;
    }
    pane.replaceChildren(note(ctx.cwd ? `Native configuration preview: ${ctx.cwd}` : 'Native configuration preview: host defaults'));
    const provider = options.provider;
    pane.append(link('Model provider', `${provider.custom ? 'Custom model provider' : 'Model provider'}: ${provider.name}${provider.name !== provider.id ? ` · ${provider.id}` : ''}`, 'Account & details', () => ctx.openCodexAccount(ctx.cwd)));
    if (provider.baseUrl) pane.append(note('API endpoint: ' + provider.baseUrl));
    if (account) pane.append(note(codexAuthLabel(account)));
    if (provider.custom) pane.append(note('Follows native provider settings, including cc-switch. Balance and billing are managed by the provider.'));
    const defaults = h('div');
    const footer = note(`Defaults apply to new Codex sessions on ${host}. Existing conversations keep their settings.`);
    function paintDefaults() {
      const def = st.codexDefaults || {}, selected = models.find(m => m.value === (def.model || options.model));
      const effective = (value, key) => {
        const nativeKey = { effort: 'model_reasoning_effort', permissions: options.sources?.default_permissions ? 'default_permissions' : 'sandbox_mode' }[key] || key;
        const origin = options.sources?.[nativeKey];
        const hint = h('span', 'set-hint', `Effective: ${value || 'Codex default'} · ${def[key] ? 'IroWell default' : source(origin)}`);
        hint.title = origin?.file || origin?.dotCodexFolder || '';
        if (key === 'effort' && value === 'ultra') hint.append(ctx.effortBars(value));
        return hint;
      };
      const update = async values => {
        const ok = await save({ engine: 'codex', cwd: ctx.cwd, defaults: values });
        if (ok) { paintDefaults(); footer.textContent = `Saved · Applies to new Codex sessions on ${host}.`; }
        return ok;
      };
      const permissionOptions = codexPermissionOptions(options), permissionValue = codexPermissionValue(def);
      const permissionLabel = permissionValue ? permissionOptions.find(p => p.value === permissionValue)?.label || permissionValue : permissionOptions[0].label.replace(/^Default(?: · )?/, '') || 'Codex default';
      permissionOptions[0].label = 'Use Codex config';
      defaults.replaceChildren(group('New session defaults'),
        row('Model', effective(selected?.displayName || def.model || options.model, 'model'), select('codex-model', [['', 'Use Codex config'], ...models.map(m => [m.value, m.displayName || m.value])], def.model, v => update({ model: v || null, effort: null }))),
        row('Effort', effective(def.effort || options.effort, 'effort'), select('codex-effort', [['', 'Use Codex config'], ...(selected?.supportedReasoningEfforts || []).map(e => [e.reasoningEffort, e.reasoningEffort])], def.effort, v => update({ effort: v || null }))),
        row('Work mode', 'Execute a task, or discuss a plan first', select('codex-mode', [['default', 'Execute'], ['plan', 'Plan']], def.mode || 'default', v => update({ mode: v }))),
        row('Permissions', effective(permissionLabel, 'permissions'), select('codex-permissions', permissionOptions, permissionValue, async v => {
          if (v === ':danger-full-access' && !await ask('New Codex sessions would run without sandbox restrictions or approval prompts.', { ok: 'Enable full access' })) return false;
          return update(codexPermissionSettings(v));
        })));
    }
    paintDefaults(); pane.append(defaults, group('Native environment'));
    const environment = details('Skills & MCP');
    environment.append(note('Reading the native environment…'));
    environment.ontoggle = async () => {
      if (!environment.open || environment.dataset.loaded) return;
      environment.dataset.loaded = 'true';
      const result = await ctx.call('engineEnvironment', { engine: 'codex', cwd: ctx.cwd, sid: ctx.sid });
      if (!result || !environment.isConnected) { delete environment.dataset.loaded; return; }
      environment.querySelector('.set-note').remove();
      environment.append(group('Skills'));
      const skills = result.skills.flatMap(entry => entry.skills);
      if (!skills.length) environment.append(note('No native skills found for this project.'));
      for (const skill of skills) {
        const entry = details(`${skill.name} · ${skill.scope}${skill.enabled ? '' : ' · disabled'}`);
        entry.append(note(skill.description), h('code', 'set-path', skill.path)); environment.append(entry);
      }
      for (const entry of result.skills) for (const error of entry.errors || []) environment.append(note(`${error.path}: ${error.message}`));
      environment.append(group(result.threadId ? 'MCP · current session' : 'MCP · host configuration'));
      if (!result.threadId) environment.append(note('Open a Codex session to inspect its MCP connections for this project.'));
      if (!result.mcp.length) environment.append(note('No MCP servers found.'));
      for (const server of result.mcp) {
        const status = { notStarted: 'Not started', starting: 'Connecting', connected: 'Connected', authenticationRequired: 'Authentication required', failed: 'Connection failed', cancelled: 'Cancelled', disabled: 'Disabled' }[server.runtimeStatus] || 'Connection status unavailable';
        const auth = { notLoggedIn: 'Not signed in', bearerToken: 'API token', oAuth: 'OAuth', unsupported: 'No sign-in support' }[server.authStatus] || server.authStatus;
        environment.append(note(`${server.name} · ${status} · ${auth}`));
      }
    };
    const runtime = details('Configuration & runtime');
    runtime.append(note(codexRuntimeLabel(info)), h('code', 'set-path', info.home),
      note('New sessions resolve native configuration for their own project. This does not change existing sessions or write to Codex configuration.'),
      button('Re-read native configuration ↻', async () => { ctx.refreshCodex(); await show('codex'); }));
    pane.append(environment, runtime, footer);
  }
  async function show(name) {
    st = ctx.getSettings();
    for (const tab of tabs.children) tab.setAttribute('aria-selected', String(tab.dataset.tab === name));
    const pane = h('div', 'set-content'); pane.id = `settings-${name}`; pane.setAttribute('role', 'tabpanel'); pane.setAttribute('aria-labelledby', `settings-tab-${name}`);
    content.replaceChildren(pane);
    await ({ general, claude, codex })[name](pane);
  }
  for (const name of ['general', 'claude', 'codex']) {
    const tab = button(name === 'general' ? 'General' : name === 'claude' ? 'Claude' : 'Codex', () => show(name));
    tab.className = 'set-tab'; tab.dataset.tab = name; tab.id = `settings-tab-${name}`;
    tab.setAttribute('role', 'tab'); tab.setAttribute('aria-controls', `settings-${name}`); tabs.append(tab);
  }
  void show(ctx.engine || 'general');
}

// Away mode (server/away.mjs), the same on every server (so under Global: the client keeps it and gives it to each,
// client/main.mjs): how long a request waits for you before it is reminded and then given up, the Slack app it reaches
// you through (its tokens are never shown, only whether they are set), and the away agent's prompt. Its rows sit under
// a heading of their own within the group.
function awaySection(away, slack, { row, link, call, openModal }) {
  const minutes = (key, value) => {
    const el = h('input', 'set-num');
    el.type = 'number';
    el.min = '1';
    el.value = String(value);
    el.save = async (v) => !!(await call('awaySettings', { [key]: Number(v) }));
    return el;
  };
  const title = (text) => { const r = h('div', 'set-row'); r.append(h('div', 'set-text set-label set-sub', text)); return r; };
  const out = [
    title('Away mode'),
    row('Alignment check remind after', '', minutes('alignRemindMin', away.alignRemindMin)),
    row('Give up alignment and continue after', '', minutes('giveUpMin', away.giveUpMin)),
    link('Away agent prompt', 'What the away agent is told to do for you while you are away', 'Edit', () => editAgentPrompt({ call, openModal })),
  ];
  const head = h('div', 'set-row');
  const copy = h('a', null, 'Copy the app manifest');
  copy.href = '#';
  copy.className = 'set-link';
  copy.onclick = async (ev) => {
    ev.preventDefault();
    try { await navigator.clipboard.writeText(slack?.manifest || ''); copy.textContent = 'Copied'; } catch { copy.textContent = 'Could not copy'; }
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
  const app = field('App token', 'awayApp', 'xapp-…', slack?.appToken);
  const bot = field('Bot token', 'awayBot', 'xoxb-…', slack?.botToken);
  const member = field('Your member ID', 'awayMember', 'U0123ABCD', false);
  member.value = slack?.userId || '';
  const foot = h('div', 'set-row set-foot');
  const saved = h('span', 'set-saved');
  const save = h('button', 'primary', 'Save');
  save.type = 'button';
  const note = (text, ms = 1500) => { saved.textContent = text; clearTimeout(note.t); note.t = setTimeout(() => { saved.textContent = ''; }, ms); };
  save.onclick = async () => {
    const body = {};
    if (app.value.trim()) body.appToken = app.value.trim();
    if (bot.value.trim()) body.botToken = bot.value.trim();
    if (member.value.trim() && member.value.trim() !== (slack?.userId || '')) body.userId = member.value.trim();
    // (an empty field keeps what is saved: emptied, nothing is taken off; Disconnect does that)
    if (!Object.keys(body).length) return note(member.value.trim() || !slack?.userId ? 'Nothing to save' : 'Nothing to save: Disconnect takes it off', 3000);
    save.disabled = true;
    const r = await call('awaySlackSet', body); // (Slack is asked first: a token it refuses is said so, and not kept)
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
  disconnect.hidden = !(slack?.appToken || slack?.botToken || slack?.userId);
  disconnect.onclick = async () => {
    if (!await ask(null, { ok: 'Disconnect Slack' })) return;
    disconnect.disabled = true;
    const r = await call('awaySlackClear');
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

let promptDraft = null; // { text, over }: the away agent's prompt as edited and not saved, over the prompt it was read as
// The away agent's prompt, as the UI skills' system prompt is edited. Saved, it is what the next agent starts with
// (one running keeps its own); saved empty, the one it comes with is back.
async function editAgentPrompt({ call, openModal }) {
  let p = await call('awayAgentPrompt'); // { text, own } (after a save: as saved)
  if (!p) return;
  const body = openModal('Away agent prompt');
  body.parentElement.style.width = 'min(760px, 100%)';
  // (closed with edits not saved, Esc or a click beside it: they are kept, as the UI Skills page keeps its own, and
  // the next opening goes on from them; one made over a prompt that has changed since is dropped)
  const draft = promptDraft?.over === p.text ? promptDraft.text : null;
  let value = draft ?? p.text, mode = 'edit';
  const holder = h('div');
  const draw = () => holder.replaceChildren(textArea({ value, mode, onMode: (m) => { mode = m; draw(); },
    onInput: (v) => { value = v; promptDraft = v === p.text ? null : { text: v, over: p.text }; }, placeholder: 'Empty: the prompt it comes with' }));
  draw();
  const foot = h('div', 'set-row set-foot');
  const saved = h('span', 'set-saved');
  if (draft != null) saved.textContent = 'Not saved yet';
  const save = h('button', 'primary', 'Save');
  save.type = 'button';
  save.onclick = async () => {
    save.disabled = true;
    // (the prompt it comes with, saved unchanged, is sent as empty: then each server uses its own, which an update may change)
    const r = await call('awayAgentPromptSet', { text: !p.own && value.trim() === p.text.trim() ? '' : value });
    save.disabled = false;
    if (!r) return;
    p = r;
    value = r.text;
    promptDraft = null;
    draw();
    saved.textContent = 'Saved: the next away agent starts with it';
    setTimeout(() => { saved.textContent = ''; }, 2500);
  };
  foot.append(saved, save);
  body.append(holder, foot);
}
