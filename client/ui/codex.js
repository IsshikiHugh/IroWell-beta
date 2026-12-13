import { h, markdown, toolCard, unifiedDiff } from './render.js';
import { enhanceSelect } from './dropdown.js';

const button = (text, run, cls = '') => { const b = h('button', cls, text); b.type = 'button'; b.onclick = run; return b; };
const pretty = value => typeof value === 'string' ? value : JSON.stringify(value, null, 2);

const permissionLabels = {
  ':read-only': ['Read only', 'Read files; ask before changes outside the sandbox', 'default'],
  ':workspace': ['Auto · workspace', 'Edit files and run commands in the workspace; ask before going outside it', 'acceptEdits'],
  ':danger-full-access': ['Full access', 'No sandbox restrictions or approval prompts', 'bypassPermissions'],
};
export function codexPermissionValue(s, options = {}) {
  const permission = s.permissions || s.nativePermissions || (s.permissionLabel === 'External sandbox' ? '' : options.defaultPermissions);
  const reviewer = s.permissions ? s.approvalsReviewer : s.effectiveReviewer || options.approvalsReviewer;
  return permission === ':workspace' && reviewer === 'auto_review' ? 'auto-review' : permission || '';
}
export const codexPermissionSettings = value => ({ permissions: value === 'auto-review' ? ':workspace' : value || null, approvalsReviewer: value === 'auto-review' ? 'auto_review' : null });
export function codexPermissionOptions(options = {}) {
  const { requirements } = options;
  const allowed = (policy, reviewer) => (!requirements?.allowedApprovalPolicies || requirements.allowedApprovalPolicies.includes(policy))
    && (!requirements?.allowedApprovalsReviewers || requirements.allowedApprovalsReviewers.includes(reviewer));
  const choices = [];
  for (const p of options.permissions || []) {
    const [label, description, tone] = permissionLabels[p.id] || [p.id, p.description || '', 'default'];
    choices.push({ value: p.id, label, description: p.description || description, tone,
      disabled: p.allowed === false || (!!permissionLabels[p.id] && !allowed(p.id === ':danger-full-access' ? 'never' : 'on-request', 'user')) });
    if (p.id === ':workspace') choices.push({ value: 'auto-review', label: 'Auto-review · Approve for me', tone: 'auto',
      description: 'Automatically review requests to go outside the workspace; keep sandbox restrictions', disabled: p.allowed === false || !allowed('on-request', 'auto_review') });
  }
  return choices;
}
export const codexNativeModel = (models, options) => options?.model || models.find(m => m.isDefault)?.value || '';
export function codexNativeEffort(model, options) {
  const effort = options?.effort;
  return model?.supportedReasoningEfforts?.some(e => e.reasoningEffort === effort) ? effort : model?.defaultReasoningEffort || '';
}
export function codexAuthLabel(a) {
  const p = a.provider;
  return p?.envKey ? `Authentication: environment variable ${p.envKey}`
    : a.requiresOpenaiAuth === false ? 'Authentication: provider configuration; no OpenAI sign-in required'
    : a.account ? `${p?.custom ? 'Native Codex credential: ' : ''}${a.account.type === 'chatgpt' ? (p?.custom ? 'ChatGPT' : 'ChatGPT subscription') : 'API key'}${a.account.email ? ' · ' + a.account.email : ''}${a.account.planType ? ' · ' + a.account.planType : ''}`
    : p?.custom ? 'Native Codex account credential: unavailable' : 'Not signed in';
}

// Native items retain their identities from streaming through history/reconnect.
// Tool calls and thinking go in the turn's steps line, as a Claude session's (step, stepChanged: ui/app.js).
// Keep the first fragment's position in the replay, but render the accumulated text once
// per run of deltas for an item. A snapshot of that item starts a new run.
export function codexReplay(events, from) {
  const fragments = new Map(), replay = [];
  for (let i = from; i < events.length; i++) {
    const e = events[i];
    if (e.kind === 'codex_delta') {
      const key = e.itemId;
      const fragment = fragments.get(key);
      if (fragment?.method === e.method) {
        fragment.delta += e.delta;
        continue;
      }
      const copy = { ...e };
      fragments.set(key, copy);
      replay.push(copy);
      continue;
    }
    if (e.kind === 'codex_item') fragments.delete(e.item.id);
    if (e.kind === 'codex_turn') fragments.clear();
    replay.push(e);
  }
  return replay;
}

export function createCodexFeed({ startTurn, startReport, turn, preamble, sendApproval, loadImage, completed, plan, step, stepChanged }) {
  const turns = new Map(), items = new Map(), pending = new Map(), images = new Set();
  const questions = new Map();
  function question(e) {
    startTurn(e);
    questions.set(e.uuid, turn());
  }
  // A report of something that ended (the daemon's, not a message of yours) heads its own turn.
  function report(e) {
    startReport(e);
    questions.set(e.uuid, turn());
  }
  function ensure(id, item) {
    if (!turns.has(id) && item?.notes) {
      item.notes.forEach((note, i) => startReport({ ...note, turn: !i }));
      turn().codexId = id; turns.set(id, turn());
    } else if (!turns.has(id)) {
      const text = item?.content?.filter(x => x.type === 'text').map(x => x.text).join('\n') || (item?.type === 'contextCompaction' ? '/compact' : 'Codex');
      startTurn({ text, turnId: id, uuid: item?.id, engine: 'codex' });
      const t = turn(); t.codexId = id; turns.set(id, t);
    } else if (item?.type === 'userMessage' && !item.notes && !turns.get(id).shownByIroWell) {
      turns.get(id).sec.querySelector('.turn-q-text').textContent = item.content.filter(x => x.type === 'text').map(x => x.text).join('\n');
    }
    return turns.get(id);
  }
  function update(item, turnId, done = false) {
    const t = ensure(turnId, item);
    if (item.type === 'userMessage') {
      if (t.shownByIroWell) return;
      if (!images.has(item.id)) {
        images.add(item.id);
        const row = h('div', 'thumbs');
        for (const part of item.content || []) {
          if (part.type === 'image') { const im = h('img'); im.src = part.url; im.loading = 'lazy'; row.append(im); }
          else if (part.type === 'localImage') {
            const im = h('img'); im.alt = part.path; im.loading = 'lazy'; row.append(im);
            loadImage(part.path).then(r => { if (r) im.src = `data:${r.media_type};base64,${r.data}`; });
          }
        }
        if (row.childNodes.length) t.sec.querySelector('.turn-q-scroll').append(row);
      }
      return;
    }
    // (Codex keeps most of its reasoning to itself: an item with no summary has nothing to show, and is no step)
    const thought = item.type === 'reasoning' ? item.text || (item.summary || []).join('\n') || items.get(item.id)?.thought : null;
    if (item.type === 'reasoning' && !thought) return;
    const isStep = !['agentMessage', 'contextCompaction'].includes(item.type);
    let entry = items.get(item.id);
    if (!entry) {
      const el = h('div', 'codex-item');
      entry = { el, item }; items.set(item.id, entry);
      if (!isStep) { t.group = null; t.body.append(el); } // (text ends a run of steps; a step is put in once drawn, below)
    }
    entry.item = item;
    const { el } = entry;
    el.dataset.item = item.id;
    if (item.type === 'agentMessage') {
      el.classList.toggle('codex-commentary', item.phase === 'commentary');
      const text = markdown(item.text || '', item.phase === 'commentary' ? 'log' : ''); text.classList.add('assistant');
      el.replaceChildren(text);
    } else if (item.type === 'contextCompaction') {
      el.replaceChildren(h('div', 'meta divider', 'context compacted')); // (as in a Claude conversation)
    } else if (item.type === 'reasoning') {
      const open = el.querySelector('details')?.open;
      const detail = h('details', 'thinking');
      entry.thought = thought;
      detail.append(h('summary', null, 'Thinking'), markdown(thought));
      detail.open = open || false; el.replaceChildren(detail);
    } else {
      if (!entry.api) {
        const tool = item.type === 'commandExecution' ? { name: 'Bash', input: { command: item.command, description: item.command?.match(/(?:^|[\s'"])(rg|git|npm|node|python3?|cat|ls|sed)\b/)?.[1] || 'Run command' } }
          : item.type === 'fileChange' ? { name: 'File changes' }
          : item.type === 'mcpToolCall' ? { name: `mcp__${item.server}__${item.tool}`, input: item.arguments }
          : item.type === 'webSearch' ? { name: 'WebSearch', input: { query: item.query } }
          // (IroWell's skill scripts, run for Codex outside its sandbox: shown as the command a Claude session runs)
          : item.type === 'dynamicToolCall' ? { name: 'Bash', input: { command: [item.tool, item.arguments?.script, ...(item.arguments?.args || [])].filter(Boolean).join(' '), description: `IroWell ${item.arguments?.script || item.tool}` } }
          : item.type === 'collabAgentToolCall' ? { name: 'Agent', input: { description: item.tool, prompt: item.prompt } }
          : { name: item.type, input: item };
        entry.api = toolCard({ id: item.id, ...tool, quietErrors: true });
        el.replaceChildren(entry.api.card);
      }
      const api = entry.api, failed = !!item.exitCode || item.status === 'failed' || item.success === false;
      if (item.type === 'fileChange') {
        const body = api.card.querySelector('.tool-body'); body.replaceChildren();
        for (const change of item.changes || []) body.append(markdown(`[${change.path}](${change.path})`), unifiedDiff(change.diff || ''));
        api.card.querySelector('.tool-sum').textContent = (item.changes || []).map(c => c.path.split('/').pop()).join(', ');
      } else {
        const content = item.type === 'commandExecution' ? item.aggregatedOutput || ''
          : item.type === 'mcpToolCall' ? pretty(item.result || item.error || '')
          : item.type === 'dynamicToolCall' ? (item.contentItems || []).map(c => c.text || '').join('\n')
          : item.type === 'collabAgentToolCall' ? Object.values(item.agentsStates || {}).map(a => `${a.status}${a.message ? '\n' + a.message : ''}`).join('\n')
          : item.type === 'webSearch' ? item.query || pretty(item.action) : pretty(item);
        api.setResult({ content, is_error: failed });
      }
      api.card.classList.toggle('running', !done);
      api.card.classList.toggle('done', done && !failed);
      api.card.classList.toggle('error', failed);
    }
    if (isStep && !entry.placed) { entry.placed = true; step(t, entry.el, entry.api); } // (thinking: no api)
    else if (entry.api) stepChanged(entry.api);
  }
  function addHistory(page) {
    for (const t of page.turns || []) {
      for (const item of t.items || []) update(item, t.id, t.status !== 'inProgress');
      finish(t);
    }
  }
  function finish(t) {
    const row = turns.get(t.id);
    if (!row) return;
    row.lastUuid = t.status === 'inProgress' ? null : t.id;
    row.foot.replaceChildren(h('span', 'meta', { inProgress: 'Working…', completed: 'Completed', interrupted: 'Interrupted', failed: 'Failed' }[t.status] || ''));
    if (t.error?.message) row.body.append(h('div', 'err', t.error.message));
    completed?.(t);
  }
  function event(e) {
    if (e.kind === 'codex_history' || e.kind === 'codex_reset') addHistory(e);
    else if (e.kind === 'codex_bind_turn') {
      const row = questions.get(e.uuid);
      if (!row) return;
      row.codexId = e.turnId;
      row.shownByIroWell = true;
      turns.set(e.turnId, row);
      questions.delete(e.uuid);
    }
    else if (e.kind === 'codex_item') update(e.item, e.turnId, e.completed);
    else if (e.kind === 'codex_delta') {
      const prior = items.get(e.itemId)?.item;
      const command = e.method.includes('commandExecution');
      const item = { ...(prior || { id: e.itemId, type: command ? 'commandExecution' : e.method.includes('reasoning') ? 'reasoning' : 'agentMessage' }) };
      const field = command ? 'aggregatedOutput' : 'text'; item[field] = (item[field] || '') + e.delta;
      update(item, e.turnId);
    } else if (e.kind === 'codex_progress') {
      const entry = items.get(e.itemId);
      if (entry) { let p = entry.el.querySelector('.codex-progress'); if (!p) { p = h('div', 'codex-progress'); entry.el.append(p); } p.textContent = e.message; }
    } else if (e.kind === 'codex_turn') finish(e.turn);
    else if (e.kind === 'codex_plan') plan(e.plan || []);
    else if (e.kind === 'codex_diff') {
      const t = ensure(e.turnId);
      let d = t.body.querySelector('.codex-turn-diff');
      if (!d) {
        d = toolCard({ id: e.turnId + '-diff', name: 'Changes', input: { description: 'Files changed this turn' } }).card;
        d.classList.add('codex-turn-diff', 'done'); d.classList.remove('running'); t.body.append(d);
      }
      d.querySelector('.tool-body').replaceChildren(unifiedDiff(e.diff));
    } else if (e.kind === 'codex_approval') {
      if (pending.has(e.rid)) return;
      const card = approvalCard(e, result => sendApproval(e.rid, result));
      let api = items.get(e.params.itemId)?.api;
      if (!api) {
        api = toolCard({ id: e.rid, name: e.method.includes('requestUserInput') ? 'AskUserQuestion' : 'Approval', input: { questions: e.params.questions } });
        (e.params.turnId ? ensure(e.params.turnId).body : preamble()).append(api.card);
      }
      api.setApproval(card); stepChanged(api); // (its steps line opens, and says it waits on you)
      pending.set(e.rid, { card, api });
    } else if (e.kind === 'codex_approval_done') {
      const request = pending.get(e.rid);
      if (request) { request.card.replaceChildren(h('span', 'meta', 'Request resolved')); request.card.classList.add('settled'); request.api.card.classList.remove('asking');
        stepChanged(request.api);
        pending.delete(e.rid); }
    }
  }
  return { event, question, report };
}

function approvalCard(e, send) {
  const p = e.params, card = h('div', 'approval codex-approval');
  const title = p.reason || (e.method.includes('requestUserInput') ? 'Codex needs your answer' : 'Codex needs your approval');
  if (!e.method.includes('requestUserInput')) card.append(h('div', 'ask', title));
  const actions = h('div', 'btns');
  const submit = async result => {
    for (const b of actions.querySelectorAll('button')) b.disabled = true;
    try { await send(result); } finally { for (const b of actions.querySelectorAll('button')) b.disabled = false; }
  };
  if (e.method === 'item/tool/requestUserInput') {
    const fields = new Map();
    for (const q of p.questions) {
      const field = h('div', 'q'); field.append(h('div', 'qtext', q.question));
      const opts = h('div', 'opts');
      const input = h(q.isSecret ? 'input' : 'textarea', 'other'); if (q.isSecret) input.type = 'password'; else input.rows = 1; input.placeholder = 'Type your own answer'; input.setAttribute('aria-label', q.question);
      for (const o of q.options || []) {
        const lab = h('label', 'opt'), radio = h('input'), text = h('span', 'opt-text');
        radio.type = 'radio'; radio.name = `${e.rid}-${q.id}`; radio.value = o.label;
        text.append(h('span', 'opt-label', o.label)); if (o.description) text.append(h('span', 'desc', o.description));
        lab.append(radio, text); opts.append(lab);
      }
      opts.onchange = () => { input.value = ''; };
      input.oninput = () => { opts.querySelectorAll('input').forEach(r => { r.checked = false; }); };
      field.append(opts, input); card.append(field); fields.set(q.id, () => input.value || opts.querySelector('input:checked')?.value || '');
    }
    actions.append(button('Submit', () => submit({ answers: Object.fromEntries([...fields].map(([id, read]) => [id, { answers: [read()] }])) }), 'primary'));
  } else if (e.method === 'item/permissions/requestApproval') {
    card.append(h('pre', null, pretty(p.permissions)));
    actions.append(button('Allow this turn', () => submit({ permissions: p.permissions, scope: 'turn' }), 'primary'),
      button('Allow this session', () => submit({ permissions: p.permissions, scope: 'session' })), button('Deny', () => submit({ permissions: {}, scope: 'turn' })));
  } else if (e.method === 'mcpServer/elicitation/request') {
    card.append(h('div', null, p.message || 'MCP request'));
    const fields = [];
    if (p.url) {
      const a = h('a', null, 'Open authorization page ↗');
      if (/^https?:\/\//.test(p.url)) a.href = p.url;
      a.target = '_blank'; a.rel = 'noopener noreferrer'; card.append(a);
    }
    for (const [name, schema] of Object.entries(p.requestedSchema?.properties || {})) {
      const label = h('label', null, schema.title || name);
      const multiple = schema.type === 'array';
      const choices = schema.oneOf || schema.enum?.map((value, i) => ({ const: value, title: schema.enumNames?.[i] || String(value) }))
        || schema.items?.anyOf || schema.items?.enum?.map(value => ({ const: value, title: String(value) }));
      const json = !choices && !['string', 'boolean', 'integer', 'number'].includes(schema.type);
      const input = h(choices ? 'select' : json ? 'textarea' : 'input');
      if (choices) {
        input.multiple = multiple;
        for (const c of choices) { const o = h('option', null, c.title || c.const); o.value = c.const; o.selected = multiple ? schema.default?.includes(c.const) : schema.default === c.const; input.append(o); }
      } else if (!json) input.type = schema.type === 'boolean' ? 'checkbox' : ['integer', 'number'].includes(schema.type) ? 'number' : schema.format === 'email' ? 'email' : 'text';
      if (schema.type === 'boolean') input.checked = schema.default === true;
      else if (!choices && schema.default != null) input.value = json ? pretty(schema.default) : schema.default;
      if (schema.description) input.title = schema.description;
      for (const [key, attr] of [['minLength', 'minLength'], ['maxLength', 'maxLength'], ['minimum', 'min'], ['maximum', 'max']]) if (schema[key] != null) input[attr] = schema[key];
      if (schema.type === 'number') input.step = 'any';
      input.required = p.requestedSchema?.required?.includes(name) && schema.type !== 'boolean';
      const value = () => choices && multiple ? [...input.selectedOptions].map(o => o.value) : json ? JSON.parse(input.value) : schema.type === 'boolean' ? input.checked : ['number', 'integer'].includes(schema.type) ? Number(input.value) : input.value;
      input.oninput = () => input.setCustomValidity('');
      label.append(input); card.append(label); fields.push({ name, input, value });
    }
    actions.append(button('Submit', () => {
      const content = {};
      for (const f of fields) {
        if (!f.input.reportValidity()) return;
        if (!f.input.required && !f.input.value && f.input.type !== 'checkbox') continue;
        try { content[f.name] = f.value(); } catch { f.input.setCustomValidity('Enter valid JSON for this field'); f.input.reportValidity(); return; }
      }
      submit({ action: 'accept', ...(p.mode === 'url' ? {} : { content }) });
    }, 'primary'), button('Decline', () => submit({ action: 'decline' })), button('Cancel', () => submit({ action: 'cancel' })));
  } else {
    if (p.command) card.append(h('pre', null, p.command));
    if (p.cwd) card.append(h('div', 'muted', p.cwd));
    if (p.grantRoot) card.append(h('div', null, `Write scope: ${p.grantRoot}`));
    if (p.additionalPermissions) card.append(h('pre', null, pretty(p.additionalPermissions)));
    const labels = { accept: 'Allow once', acceptForSession: 'Allow this session', decline: 'Deny', cancel: 'Cancel turn' };
    const choices = p.availableDecisions || ['accept', 'acceptForSession', 'decline', 'cancel'];
    for (const decision of choices) {
      const label = typeof decision === 'string' ? labels[decision] || decision : 'Apply persistent rule';
      if (typeof decision === 'object') card.append(h('pre', null, pretty(decision)));
      actions.append(button(label, () => submit({ decision }), decision === 'accept' ? 'primary' : ''));
    }
  }
  card.append(actions); return card;
}

// `mount(el)`: puts the controls in the status line (they are there only while a Codex session is open).
// Which Codex this host runs: the one IroWell installed, or the user's own (its path), and its version.
export const codexRuntimeLabel = info => `${info.source === 'local' ? `Your Codex (${info.path})` : 'Codex'} ${info.version} · ${info.platform || ''}`;

export function createCodexControls({ call, session, host, defaults, mount, redraw, openModal, onClose, ask, modeView, modeItem }) {
  const controls = h('div', 'codex-controls');
  const model = h('select'), effort = h('select'), mode = h('select'), permissions = h('select');
  model.id = 'codexModel'; effort.id = 'codexEffort'; mode.id = 'codexMode'; permissions.id = 'codexPermissions';
  const option = (select, value, label) => { const o = h('option', null, label); o.value = value; select.append(o); return o; };
  for (const [el, title] of [[model, 'Model'], [effort, 'Reasoning effort'], [mode, 'Work mode'], [permissions, 'Permissions']]) { el.title = title; el.setAttribute('aria-label', title); }
  const MODES = [['default', 'Execute', 'Make changes and run commands'], ['plan', 'Plan', 'Discuss a plan before implementation']];
  for (const [value, label, description] of MODES) option(mode, value, label).title = description;
  model.className = effort.className = 'dd-native';
  // Model and effort share the picker. Mode and permissions each have a dropdown.
  controls.append(model, effort, mode, permissions);
  const menus = [mode, permissions].map(el => enhanceSelect(el, { className: 'dd-modepick', button: modeView, item: modeItem }));
  const catalogs = new Map();
  let key = '', loaded = null, error = null, refreshAccount = null;
  function reset() { catalogs.clear(); key = ''; loaded = error = null; }
  async function change(type, values) {
    const { s, sid } = session();
    if (s.draft) {
      Object.assign(s, values);
      s[{ setModel: 'modelSet', setEffort: 'effortSet', setMode: 'modeSet', setPermissions: 'permissionsSet' }[type]] = true;
      if (type === 'setModel') s.effortSet = true;
    }
    else {
      s.codexSettingsPending = true; redraw();
      try { const r = await call(type, { sid, engine: 'codex', ...values }); if (r !== undefined) Object.assign(s, values); }
      finally { s.codexSettingsPending = false; redraw(); }
    }
    redraw();
  }
  model.onchange = () => change('setModel', { model: model.value, modelChoice: model.value, effort: '', effortChoice: '' });
  effort.onchange = () => change('setEffort', { effort: effort.value, effortChoice: effort.value });
  mode.onchange = () => change('setMode', { mode: mode.value, modeSet: true });
  permissions.onchange = async () => {
    if (permissions.value === ':danger-full-access' && !await ask('Codex can access files and run commands without sandbox restrictions or approval prompts.', { ok: 'Enable full access' })) return redraw();
    change('setPermissions', codexPermissionSettings(permissions.value));
  };
  // The models and native options Codex has for a folder of this host; else { error } (Codex's own, e.g. a
  // configuration it can't read), or null (not connected). A failure isn't kept: the next look asks again.
  function catalog(cwd) {
    const k = `${host()}\n${cwd}`;
    if (!catalogs.has(k)) {
      let why = '';
      const failed = e => { why ||= e; };
      catalogs.set(k, Promise.all([
        call('models', { engine: 'codex' }, { quiet: true, failed }), call('engineOptions', { engine: 'codex', cwd }, { quiet: true, failed }),
      ]).then(([models, options]) => {
        if (models?.length && options) return { models, options };
        catalogs.delete(k);
        if (models && options) return { error: 'Codex returned no models. Reopen this panel to retry.' };
        return why ? { error: why } : null;
      }));
    }
    return catalogs.get(k);
  }
  async function load(s) {
    const k = `${host()}\n${s.cwd}`;
    if (key !== k) { key = k; loaded = null; error = null; }
    const data = await catalog(s.cwd);
    if (key !== k) return;
    if (!data?.models) { error = data?.error || 'Open Codex account to install or diagnose'; redraw(); return; }
    loaded = data; redraw(); // (the whole status line: its Model & effort button shows what came)
  }
  function render() {
    const { s } = session();
    controls.hidden = s?.engine !== 'codex';
    if (controls.hidden) { controls.remove(); return; }
    if (!controls.isConnected) mount(controls);
    const k = `${host()}\n${s.cwd}`;
    if (key !== k || (!loaded && !error)) void load(s);
    const models = loaded?.models || [];
    const value = s.modelChoice || s.model || codexNativeModel(models, loaded?.options);
    const current = models.find(m => m.value === value);
    model.replaceChildren();
    for (const m of models) option(model, m.value, m.displayName || m.value);
    if (value && !current) option(model, value, value);
    model.value = value;
    effort.replaceChildren();
    for (const e of current?.supportedReasoningEfforts || []) option(effort, e.reasoningEffort, e.reasoningEffort);
    const reasoning = s.effortChoice || s.effort || codexNativeEffort(current, loaded?.options);
    if (reasoning && ![...effort.options].some(o => o.value === reasoning)) option(effort, reasoning, reasoning);
    effort.value = reasoning;
    mode.value = s.mode || 'default';
    permissions.replaceChildren();
    const permission = codexPermissionValue(s, loaded?.options);
    const profiles = codexPermissionOptions(loaded?.options);
    if (!profiles.some(p => p.value === permission)) {
      const label = s.permissionLabel?.trim();
      const profileLabel = permission === 'auto-review' ? 'Auto-review' : permissionLabels[permission]?.[0];
      const current = option(permissions, permission, profileLabel || (label && !label.startsWith('{') ? label : permission || 'Permissions'));
      current.hidden = current.disabled = true;
    }
    for (const p of profiles) {
      const o = option(permissions, p.value, p.label); o.dataset.tone = p.tone || 'default'; o.title = p.description; o.disabled = !!p.disabled;
    }
    permissions.value = permission;
    for (const el of [model, effort, mode, permissions]) el.disabled = !loaded || !!s.pending || s.codexSettingsPending || s.closed || s.state === 'ended';
    for (const menu of menus) menu.refresh();
    controls.title = error || (s.state === 'running' || s.state === 'waiting' ? 'Changes apply to the next turn' : 'Uses the execution machine’s native Codex configuration');
  }
  async function showAccount({ cwd = session().s?.cwd } = {}) {
    const body = openModal('Codex · provider, account and runtime');
    let timer, login;
    onClose(() => { refreshAccount = null; clearTimeout(timer); if (login) void call('authCancel', { engine: 'codex' }); });
    async function draw() {
      const info = await call('codexInfo');
      if (!info || !body.isConnected) return;
      body.replaceChildren(h('div', 'muted', codexRuntimeLabel(info)), h('div', 'muted', info.home));
      if (!info.installed || info.installing || (info.source !== 'local' && info.error)) {
        body.append(h('p', null, info.error || 'Install Codex to use it on this host.'), button(info.installing ? 'Installing…' : 'Install on this host', async () => { await call('codexInstall'); draw(); }, 'primary'));
        body.querySelector('button').disabled = info.installing;
        if (info.installing) timer = setTimeout(draw, 1500);
        return;
      }
      let why = '';
      const a = await call('engineAccount', { engine: 'codex', cwd }, { failed: e => { why = e; } });
      if (why && body.isConnected) body.append(h('p', 'err', why), button('Try again ↻', () => draw()));
      if (!a || !body.isConnected) return;
      const p = a.provider;
      if (p) {
        body.append(h('p', null, `${p.custom ? 'Using custom model provider' : 'Model provider'}: ${p.id}${p.name !== p.id ? ' · ' + p.name : ''}`));
        if (p.baseUrl) body.append(h('p', null, 'API endpoint: ' + p.baseUrl));
      }
      body.append(h('p', null, codexAuthLabel(a)));
      const buckets = a.limits?.rateLimitsByLimitId || (a.limits?.rateLimits ? { codex: a.limits.rateLimits } : {});
      const limited = Object.keys(buckets).length > 0;
      if (p?.custom) body.append(h('p', 'muted', 'Uses this host’s native Codex provider settings, including changes made by cc-switch.' + (limited ? ' The limits below are those of the host’s ChatGPT login.' : ' Balance and usage are managed by your provider.')));
      for (const [name, bucket] of Object.entries(buckets)) for (const w of [bucket.primary, bucket.secondary].filter(Boolean)) {
        body.append(h('div', 'codex-limit', `${bucket.limitName || name} · ${w.windowDurationMins ?? '?'} min · ${w.usedPercent ?? '?'}% used${w.resetsAt ? ' · resets ' + new Date(w.resetsAt * 1000).toLocaleString() : ''}`));
      }
      if (!p?.custom && !limited) body.append(h('div', 'muted', 'Subscription limits unavailable'));
      const startLogin = async params => {
        if (a.account && !await ask('This changes the native Codex login on this host, including other Codex clients.', { ok: 'Change login' })) return;
        const r = await call('authLogin', { engine: 'codex', ...params });
        if (!r) return;
        if (!body.isConnected) { if (r.loginId) await call('authCancel', { engine: 'codex' }); return; }
        if (r.type === 'apiKey') { reset(); redraw(); return draw(); }
        login = r.loginId;
        body.replaceChildren(h('p', null, 'Complete sign-in in your browser.'));
        const link = h('a', null, 'Open sign-in page ↗'); link.href = r.verificationUrl || r.authUrl; link.target = '_blank'; link.rel = 'noopener noreferrer'; body.append(link);
        if (r.userCode) body.append(h('pre', null, r.userCode));
        body.append(button('I have completed sign-in', async () => { login = null; reset(); redraw(); await draw(); }));
      };
      const loginControls = p?.custom ? h('details') : body;
      if (p?.custom) { loginControls.append(h('summary', null, 'Manage native Codex login')); body.append(loginControls); }
      loginControls.append(button('Sign in with ChatGPT', () => startLogin({ device: host() !== 'local' }), 'primary'));
      if (host() !== 'local') loginControls.append(h('p', 'muted', 'If device login is disabled, enable it in ChatGPT security settings, or use codex login over an SSH forward of localhost:1455.'));
      const keyInput = h('input'); keyInput.type = 'password'; keyInput.placeholder = 'API key (billed separately)'; keyInput.autocomplete = 'off';
      loginControls.append(keyInput, button('Use API key', () => { const apiKey = keyInput.value; keyInput.value = ''; if (apiKey) startLogin({ apiKey }); }));
      if (a.account) loginControls.append(button('Sign out', async () => { if (await ask('This signs out native Codex on this host, including other Codex clients.', { ok: 'Sign out' })) { await call('authLogout', { engine: 'codex' }); draw(); } }));
    }
    refreshAccount = async d => { if (d.op === 'codex-login') login = null; await draw(); if (d.error && body.isConnected) body.append(h('p', 'err', d.error)); };
    await draw();
  }
  return { el: controls, render, showAccount, reset,
    // What the status line's button shows: the model and effort a Codex session runs (or will).
    label() {
      return { name: model.selectedOptions[0]?.textContent || 'Model', effort: effort.value, disabled: model.disabled };
    },
    // The model panel's Codex side for session `s` (one that runs Codex, or a draft that would): its models,
    // the efforts each takes, what is picked, and how a pick is applied (to the open session). Null when Codex
    // can't be asked on this host (not installed, say).
    async picker(s) {
      const data = await catalog(s.cwd);
      if (!data?.models) return data;
      if (error && key === `${host()}\n${s.cwd}`) { loaded = data; error = null; redraw(); } // (it failed before: asked again, it answered)
      const codex = s.engine === 'codex', def = codex ? {} : defaults();
      const value = (codex ? s.modelChoice || s.model : def.model) || codexNativeModel(data.models, data.options);
      const findModel = id => data.models.find(m => m.value === id);
      const fallback = id => codexNativeEffort(findModel(id), data.options);
      const effort = (codex ? s.effortChoice || s.effort : def.effort) || fallback(value);
      const choices = value && !findModel(value) ? [{ value }, ...data.models] : data.models;
      return { choices, value, effort, fallback, efforts(value) {
          return (findModel(value)?.supportedReasoningEfforts || []).map(e => [e.reasoningEffort, e.reasoningEffort, e.description || '']);
        }, async apply(next, reasoning) {
          if (next && next !== value) await change('setModel', { model: next, modelChoice: next, effort: '', effortChoice: '' });
          if ((reasoning !== effort || next !== value) && findModel(next)?.supportedReasoningEfforts?.some(e => e.reasoningEffort === reasoning)) {
            await change('setEffort', { effort: reasoning, effortChoice: reasoning });
          }
        } };
    }, catalog,
    onPartial(d) {
      if (d.op === 'codex-install' || d.op === 'codex-account' || d.op === 'codex-login') { reset(); redraw(); }
      if (d.op !== 'codex-limits') void refreshAccount?.(d);
    } };
}
