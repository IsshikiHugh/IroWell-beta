// The interface between IroWell and an engine (Claude Code, Codex, …): the one list of everything that differs
// from engine to engine. A difference that is not here is not allowed. It says:
//   FEATURES  what an engine may or may not support, and what the page does without it
//   OPS       what IroWell asks of an engine
//   EVENTS    what an engine reports (in what order: order.mjs)
//   HOST      what IroWell gives an engine
//   ACCESS    the permissions control: one field, with any number of parallel groups of options
// An engine answers every feature (server/engines/<id>/support.mjs, checked by registry.mjs); docs/engines.md is made
// from the answers. A feature is supported whole or not at all. What an engine may leave out without the page doing
// anything else (a command's description, its output while it runs) is no feature but a field with a `?`: shown when it
// is there. What IroWell can do by itself for every engine (output styles, defaults, skills) is not here.
// Nothing is imported here, so the page can load this file too.
// (Read by server/core and the page for every engine but Claude and Codex, whose sessions move over to it one by one.)

// ---- answers -------------------------------------------------------------------------------------------------
// `true`, or one of these. The page treats both the same; they differ in what can be done about it.
export const no = (why) => ({ can: 'no', why }); // the engine can't do it
export const todo = (why) => ({ can: 'todo', why }); // the engine can; IroWell's side of it is missing or not complete

// ---- features ------------------------------------------------------------------------------------------------
// What the page does without a feature:
export const WITHOUT = {
  grey: 'the control stays where it is, greyed out, with the reason as its tooltip',
  absent: 'nothing is shown, and no space is left for it',
  fallback: 'IroWell does it another way',
  note: 'the main function works; the page says what is missing before it is used',
};
export const AREAS = {
  core: 'Required',
  account: 'Engine and account',
  config: 'Configuration',
  session: 'Sessions',
  input: 'Input',
  content: 'Conversation',
  asks: 'Requests to the user',
  live: 'Live state',
  helper: 'Background helpers',
};
const need = (shows) => ({ area: 'core', shows, required: true });
// (needs: features it makes no sense without: an engine has both, or not this one)
const may = (area, shows, how, text = '', needs = []) => ({ area, shows, without: { how, text }, needs });
export const FEATURES = {
  'runtime': need('Whether the engine is installed, its version and path, or why it can’t run'),
  'session.start': need('Start a conversation, with IroWell’s system prompt (message format, output style) and skills'),
  'session.resume': need('Continue one by its native id, with the same'),
  'session.stop': need('End one'),
  'session.tools': need('IroWell’s own tools (the user’s other sessions: list, read, send to), as an MCP server the model can call without asking'),
  'turn.send': need('Send a text, with what IroWell has to tell the engine (your change to the progress list…), and get a turn'),
  'turn.interrupt': need('Stop the running turn (ending the process is allowed)'),
  'item.text': need('The reply’s text (in one piece is enough)'),
  'turn.end': need('How a turn ended (done, interrupted, or failed and why) and the tokens it used'),

  'runtime.install': may('account', 'Install button in Settings', 'note', 'how to install it by hand'),
  'account': may('account', 'Account and plan, signing in and out', 'grey'),
  'usage.limits': may('account', 'Plan limits in the usage card, /usage and the Usage page, with their history and forecast', 'grey'),
  'usage.spend': may('account', 'Tokens and cost on the Usage page', 'grey'),

  'model.list': may('config', 'Models and their effort levels', 'grey', 'shows the current model’s name'),
  'model.switch': may('config', 'A message can go to another model or effort than the last one', 'grey', '', ['model.list']),
  'access': may('config', 'Permissions control and ⇧Tab', 'grey'),
  'mcp.status': may('config', 'MCP servers: state, tools, what went wrong', 'grey'),
  'mcp.manage': may('config', 'MCP servers: add, change, remove, switch on and off, sign in, reconnect', 'grey', '', ['mcp.status']),

  'fork': may('session', '/branch, and Branch from here', 'grey'),
  'rewind': may('session', 'Rewind to here (the conversation; files stay as they are)', 'grey'),
  'history': may('session', 'Past sessions: the list, and reading one that isn’t attached', 'grey'),
  'history.rename': may('session', 'A new title shown in the engine’s own list', 'fallback', 'IroWell keeps the new title in its own list', ['history']),

  'input.images': may('input', 'Pasting images', 'grey'),
  'input.commands': may('input', 'The engine’s own commands and skills, offered in the composer', 'absent'),
  'compact': may('input', '/compact, and a line where the context was compacted', 'grey'),

  'stream.text': may('content', 'The reply appears as it is written', 'fallback', 'it comes in one piece, and the page types it out'),
  'item.thinking': may('content', 'Thinking steps', 'absent'),
  'item.tool': may('content', 'Tool cards, diffs of changed files, “Changed N files”', 'absent'),
  'item.subagent': may('content', 'A subagent’s steps inside its card', 'fallback', 'in one flat list', ['item.tool']),
  'notice': may('content', 'What a hook said, the API being retried, actions refused without asking you', 'absent'),

  'ask.permission': may('asks', 'Approval card, with the engine’s own choices and what to do instead', 'note', '“doesn’t ask while it runs; the permissions control decides”'),
  'ask.question': may('asks', 'Question card (choices, your own answer, skip); an MCP server’s form or authorization page', 'absent', 'the engine can only ask in its reply'),

  'context': may('live', 'How full the context is, and what fills it', 'grey'),
  'tasks': may('live', 'Background tasks: the list, stopping one, which session a process left running belongs to', 'absent'),
  'side': may('live', '/btw', 'grey'),
  'suggest': may('live', 'A guess at your next message', 'fallback', 'IroWell asks the engine’s helper agent (helper.agent) for one, quick'),

  'helper.agent': may('helper', 'An agent of IroWell’s own: a temporary session in a folder, with limited tools or none', 'fallback', 'another engine on this host, or greyed out'),
};

// ---- shapes --------------------------------------------------------------------------------------------------
// 'str' 'num' 'bool' 'any'; one('a','b'); list(shape); map(shape) (any keys); either(shape, …); { key: shape }, where
// 'key?' may be left out. A key the shape doesn't have is an error: that is what keeps one engine's extras out.
export const one = (...values) => ({ $one: values });
export const list = (of) => ({ $list: of });
export const map = (of) => ({ $map: of });
export const either = (...of) => ({ $either: of });
// What is wrong with `value` (null: nothing), with the place in it.
export function mismatch(value, shape, at = 'value') {
  const isObject = value != null && typeof value === 'object' && !Array.isArray(value);
  if (shape === 'any') return null;
  if (shape === 'str') return typeof value === 'string' ? null : `${at}: not a text`;
  if (shape === 'num') return Number.isFinite(value) ? null : `${at}: not a number`;
  if (shape === 'bool') return typeof value === 'boolean' ? null : `${at}: not true or false`;
  if (shape.$one) return shape.$one.includes(value) ? null : `${at}: ${JSON.stringify(value)} is none of ${shape.$one.join(', ')}`;
  if (shape.$either) {
    const why = shape.$either.map((s) => mismatch(value, s, at));
    return why.includes(null) ? null : why.join('; or ');
  }
  if (shape.$list) {
    if (!Array.isArray(value)) return `${at}: not a list`;
    for (let i = 0; i < value.length; i++) { const why = mismatch(value[i], shape.$list, `${at}[${i}]`); if (why) return why; }
    return null;
  }
  if (!isObject) return `${at}: not an object`;
  if (shape.$map) {
    for (const [k, v] of Object.entries(value)) { const why = mismatch(v, shape.$map, `${at}.${k}`); if (why) return why; }
    return null;
  }
  const keys = new Map(Object.entries(shape).map(([k, s]) => [k.replace(/\?$/, ''), { s, optional: k.endsWith('?') }]));
  for (const k of Object.keys(value)) if (!keys.has(k)) return `${at}.${k}: not in the contract`;
  for (const [k, { s, optional }] of keys) {
    if (value[k] === undefined) { if (optional) continue; return `${at}.${k}: missing`; }
    const why = mismatch(value[k], s, `${at}.${k}`);
    if (why) return why;
  }
  return null;
}

// ---- permissions ---------------------------------------------------------------------------------------------
// One control with k ≥ 1 groups; a choice in one says nothing about the others. Claude has one (its permission mode),
// Codex one (its permission profile). The value is { [group id]: option id }.
//   tone      how the option is coloured, by how much it lets through
//   confirm   a question asked before it is switched to
//   cycle     ⇧Tab goes through these (one group's only)
//   disabled  why it can't be chosen here
// `default`: what the engine's own configuration has chosen.
export const ACCESS = {
  groups: list({ id: 'str', label: 'str', options: list({
    id: 'str', label: 'str', 'description?': 'str', 'tone?': one('ask', 'auto', 'open'), 'confirm?': 'str', 'cycle?': 'bool', 'disabled?': 'str' }) }),
  'default?': map('str'),
};
export const ACCESS_VALUE = map('str');
// What is wrong with a description of the control (null: nothing), beyond its shape.
export function accessProblem(access) {
  const why = mismatch(access, ACCESS, 'access');
  if (why) return why;
  if (!access.groups.length) return 'access.groups: at least one is needed';
  const twice = (ids) => ids.find((id, i) => ids.indexOf(id) !== i);
  const dup = twice(access.groups.map((g) => g.id));
  if (dup) return `access: two groups are called ${dup}`;
  for (const g of access.groups) {
    if (!g.options.length) return `access.${g.id}: no options`;
    const same = twice(g.options.map((o) => o.id));
    if (same) return `access.${g.id}: two options are called ${same}`;
  }
  if (access.groups.filter((g) => g.options.some((o) => o.cycle)).length > 1) return 'access: ⇧Tab can go through one group only';
  return access.default ? accessValueProblem(access, access.default, true) : null;
}
// What is wrong with a choice (`partial`: groups may be left out).
export function accessValueProblem(access, value, partial = false) {
  const why = mismatch(value, ACCESS_VALUE, 'choice');
  if (why) return why;
  for (const [group, option] of Object.entries(value)) {
    const g = access.groups.find((x) => x.id === group);
    if (!g) return `choice: no group ${group}`;
    const o = g.options.find((x) => x.id === option);
    if (!o) return `choice.${group}: no option ${option}`;
    if (o.disabled) return `choice.${group}: ${o.disabled}`;
  }
  const left = !partial && access.groups.find((g) => !(g.id in value));
  return left ? `choice.${left.id}: missing` : null;
}

// ---- what an engine reports ----------------------------------------------------------------------------------
// `tool` says which card is drawn; `name` (the engine's own name for it) is only text on the card.
const TOOL = {
  command: { command: 'str', 'cwd?': 'str', 'describe?': 'str', 'output?': 'str', 'exit?': 'num', 'background?': 'bool' },
  read: { path: 'str', 'from?': 'num', 'lines?': 'num', 'output?': 'str' },
  edit: { files: list({ path: 'str', how: one('add', 'change', 'delete', 'move'), 'to?': 'str', 'added?': 'num', 'removed?': 'num', 'diff?': 'str' }) },
  search: { query: 'str', 'path?': 'str', 'output?': 'str' },
  fetch: { url: 'str', 'output?': 'str' },
  websearch: { query: 'str', 'links?': list({ url: 'str', 'title?': 'str' }) },
  agent: { prompt: 'str', 'describe?': 'str', 'agent?': 'str', 'model?': 'str', 'output?': 'str' },
  mcp: { server: 'str', 'input?': 'any', 'output?': 'str' },
  skill: { skill: 'str', 'input?': 'str', 'output?': 'str' },
  other: { 'input?': 'any', 'output?': 'str' },
};
export const TOOLS = Object.keys(TOOL);
// (guess: the engine doesn't say, so its translation counted the text)
// `input` is all the prompt: what was read from the cache (cached) and written to it (written) included, each counted in
// one of the two only. `output` is all that was put out, the reasoning (thinking) included. Every engine counts so, and
// prices them by its maker's API prices in one way (../pricing.mjs).
const TOKENS = { input: 'num', output: 'num', 'cached?': 'num', 'written?': 'num', 'thinking?': 'num', 'guess?': 'bool' };
const IMAGE = { type: 'str', data: 'str' };
// An item's own fields, by kind. (An engine's own to-do list and plans are not reported.) `turn`, `parent` and `phase`
// are the same for all (an item in the history is at 'end').
const ITEM = {
  user: { text: 'str', 'images?': list(IMAGE) },
  // What the engine read that you didn't write: a subagent or a background task reporting back, another session's message,
  // a schedule firing. One of these begins a turn that is not by `user`; in the middle of a turn, where it was read.
  note: { source: one('agent', 'task', 'session', 'wakeup', 'other'), title: 'str', 'from?': 'str', 'body?': 'str', 'status?': 'str', 'exit?': 'num', 'toolUses?': 'num', 'durationMs?': 'num' },
  text: { text: 'str' },
  thinking: { 'text?': 'str' },
};
const itemOf = (kind, own) => ({ type: one('item'), id: 'str', turn: 'str', kind: one(kind), phase: one('start', 'update', 'end'), 'parent?': 'str', 'at?': 'num', ...own });
const itemShapes = {
  ...Object.fromEntries(Object.entries(ITEM).map(([k, own]) => [k, itemOf(k, own)])),
  ...Object.fromEntries(Object.entries(TOOL).map(([tool, own]) => [`tool:${tool}`,
    itemOf('tool', { tool: one(tool), name: 'str', 'failed?': 'bool', 'images?': list(IMAGE), ...own })])),
};
const CHOICE = { id: 'str', label: 'str', 'tone?': one('allow', 'always', 'deny'), 'scope?': 'str' };
const ASK = {
  permission: { text: 'str', choices: list(CHOICE), 'why?': 'str' },
  question: { questions: list({ id: 'str', text: 'str', 'title?': 'str', 'many?': 'bool', 'own?': 'bool', 'secret?': 'bool', options: list({ id: 'str', label: 'str', 'description?': 'str', 'preview?': 'str' }) }) },
  form: { text: 'str', 'url?': 'str', 'fields?': list({ id: 'str', label: 'str', kind: one('text', 'number', 'bool', 'choice', 'choices'), 'description?': 'str', 'required?': 'bool', 'options?': list({ id: 'str', label: 'str' }), 'value?': 'any' }) },
};
const askShapes = Object.fromEntries(Object.entries(ASK).map(([k, own]) => [k, { type: one('ask'), id: 'str', kind: one(k), 'turn?': 'str', 'item?': 'str', ...own }]));
const WINDOW = { id: 'str', label: 'str', used: 'num', 'resets?': 'num', 'minutes?': 'num' }; // (used: 0 to 100)
// (id: who the account is, for IroWell's records and never shown, as plan usage is kept by account; command: signed
// out, what signs in from a terminal on the host, shown with the page's notice)
const ACCOUNT = { signedIn: 'bool', 'id?': 'str', 'name?': 'str', 'email?': 'str', 'plan?': 'str', 'method?': 'str', 'provider?': 'str', 'command?': 'str' };
const SETTINGS = { 'model?': 'str', 'effort?': 'str', 'access?': ACCESS_VALUE };
export const EVENTS = {
  // The engine's own id for the session, as soon as it has one: what resume, fork and read take.
  'session': { shape: { type: one('session'), id: 'str' } },
  'turn.start': { shape: { type: one('turn.start'), turn: 'str', by: one('user', 'report', 'self'), 'at?': 'num' } },
  'item': { by: (e) => (e.kind === 'tool' ? `tool:${e.tool}` : e.kind), shapes: itemShapes },
  // Shown as it comes, never logged: the item's last event has the whole text.
  'delta': { shape: { type: one('delta'), item: 'str', of: one('text', 'thinking', 'output'), text: 'str' } },
  'turn.end': { shape: { type: one('turn.end'), turn: 'str', how: one('done', 'interrupted', 'failed'), 'error?': 'str', tokens: TOKENS, 'cost?': 'num', 'at?': 'num' } },
  'ask': { by: (e) => e.kind, shapes: askShapes },
  'ask.done': { shape: { type: one('ask.done'), id: 'str', how: one('answered', 'gone'), 'choice?': 'str', 'answers?': map(list('str')), 'reason?': 'str' } },
  'notice': { shape: { type: one('notice'), code: one('info', 'hook', 'retry', 'denied', 'compacted'), level: one('info', 'warn', 'error'), text: 'str', 'turn?': 'str', 'item?': 'str', 'at?': 'num' } },
  'context': { shape: { type: one('context'), used: 'num', max: 'num' } },
  'tasks': { shape: { type: one('tasks'), tasks: list({ id: 'str', text: 'str', kind: one('command', 'agent', 'other'), state: one('running', 'done', 'failed', 'stopped'), 'item?': 'str', 'since?': 'num' }) } },
  'limits': { shape: { type: one('limits'), windows: list(WINDOW) } },
  'account': { shape: { type: one('account'), account: ACCOUNT } },
  'settings': { shape: { type: one('settings'), settings: SETTINGS } },
  'title': { shape: { type: one('title'), text: 'str' } },
  'suggestion': { shape: { type: one('suggestion'), text: 'str', 'turn?': 'str' } },
  'gone': { shape: { type: one('gone'), why: 'str' } }, // the engine's side of the session has ended, unasked (not after stop)
};
export function eventProblem(e) {
  const def = Object.hasOwn(EVENTS, e?.type) ? EVENTS[e.type] : null;
  if (!def) return `event ${JSON.stringify(e?.type)}: not in the contract`;
  if (!def.by) return mismatch(e, def.shape, e.type);
  const kind = def.by(e);
  return Object.hasOwn(def.shapes, kind) ? mismatch(e, def.shapes[kind], `${e.type} ${kind}`) : `${e.type} ${kind}: not in the contract`;
}
// The features an event is part of: an engine may report it only if it supports them all.
const USES = {
  'session': () => [], 'turn.start': () => [], 'title': () => [], 'settings': () => [], 'gone': () => [],
  'item': (e) => [...({ user: [], note: [], text: ['item.text'], thinking: ['item.thinking'], tool: ['item.tool'] }[e.kind] || []), ...(e.parent ? ['item.subagent'] : [])],
  'delta': (e) => [{ text: 'stream.text', thinking: 'item.thinking', output: 'item.tool' }[e.of]],
  'turn.end': () => ['turn.end'],
  'ask': (e) => [e.kind === 'permission' ? 'ask.permission' : 'ask.question'],
  'ask.done': () => [],
  'notice': (e) => ({ info: [], compacted: ['compact'] }[e.code] || ['notice']),
  'context': () => ['context'], 'tasks': () => ['tasks'],
  'limits': () => ['usage.limits'], 'account': () => ['account'], 'suggestion': () => ['suggest'],
};
export const featuresOf = (e) => USES[e.type](e);

// ---- what an engine is given ----------------------------------------------------------------------------------
// The argument of `create(host)`. Events go to the session they are about, by the `sid` it was started with (none: the
// account's own, limits and account). What one session can't do though the engine can (a conversation in an old format…)
// is narrowed, never widened.
export const HOST = {
  event: '(sid, event) an event of EVENTS',
  narrow: '(sid, feature, why) this session lacks an optional feature its engine has; why null: it has it again',
  log: '(text) a line for the log',
  home: 'a folder of the engine’s own, kept between runs',
  skills: '() IroWell’s skills, as a session is given them: [{ name, description, path }] (an engine that lists skills lists these too)',
};

// ---- what is asked of an engine ------------------------------------------------------------------------------
// An operation exists if and only if the engine supports one of the features in `for`. `uses`: an argument that is
// given only to an engine with that feature. A session operation belongs to what start, resume and fork return.
// What has no place of its own in an engine, its adapter puts where the model reads it: the system prompt in the first
// message, the skills in the system prompt (name, description, path), the notes in the message.
// `tools`: IroWell's tools, an MCP server run as `command args` with `env` over stdio, given to the model under `name`;
// IroWell asks the user itself before a call that needs it, so the engine runs them without asking (and lets a call take
// minutes: the user may be asked first).
const TOOLS_SERVER = { name: 'str', command: 'str', args: list('str'), env: map('str') };
const SESSION = { sid: 'str', cwd: 'str', instructions: 'str', skills: list({ name: 'str', description: 'str', path: 'str' }), tools: TOOLS_SERVER, 'settings?': SETTINGS, 'env?': map('str') };
const op = (scope, features, args, result, uses = {}) => ({ scope, for: features, args, result, uses });
const DONE = 'any'; // (nothing is read from the result)
const HANDLE = 'any'; // (an object with the session operations, checked by name)
const SERVER = { name: 'str' };
export const OPS = {
  // (`newer`, asked for: of an engine that comes with IroWell's own packages, the newer one an update of the server brings,
  // if one is out: its name and version)
  runtime: op('engine', ['runtime'], { 'newer?': 'bool' }, { ok: 'bool', 'version?': 'str', 'path?': 'str', 'why?': 'str', 'newer?': { name: 'str', version: 'str' } }),
  // (update: the server is being updated (daemon.mjs --prepare-engines): where one of IroWell's was installed before, the
  // version this release pins comes too; nothing where none was)
  install: op('engine', ['runtime.install'], { 'update?': 'bool' }, DONE),
  account: op('engine', ['account'], {}, ACCOUNT),
  // One step of signing in: what to show next. `answer` is what the user put in the step before.
  login: op('engine', ['account'], { 'method?': 'str', 'id?': 'str', 'answer?': 'str' },
    { 'id?': 'str', 'done?': 'bool', 'methods?': list({ id: 'str', label: 'str', 'description?': 'str' }), 'open?': 'str', 'code?': 'str', 'ask?': { label: 'str', 'secret?': 'bool' } }),
  loginCancel: op('engine', ['account'], { id: 'str' }, DONE),
  logout: op('engine', ['account'], {}, DONE),
  // What the Usage page is drawn from (../usage.mjs): the limits are sampled on the clock, and the rows (an answer each, or
  // a half hour's together; no cost: no price is known for the model) are added up by half hour.
  // limits: it throws when it can't tell now (it is asked again later); `retry`: nor now, and it is not to be asked again
  // before then; no windows: the login has no limits. `costly`: it may spend a little of the plan to learn them (a short
  // message), asked once in a sample's slot when nothing else told them in time.
  limits: op('engine', ['usage.limits'], { 'costly?': 'bool' }, { windows: list(WINDOW), 'retry?': 'num' }),
  spend: op('engine', ['usage.spend'], { from: 'num', 'to?': 'num', 'id?': 'str' }, { rows: list({ at: 'num', model: 'str', tokens: TOKENS, 'cost?': 'num' }), 'prices?': 'str' }), // (id: of this conversation alone, its subagents with it; prices: which price table made the costs)
  // (default: what the engine's own configuration has chosen; cacheMs: how long the context stays cached after a turn)
  models: op('engine', ['model.list'], { 'cwd?': 'str' }, { models: list({ id: 'str', label: 'str', 'description?': 'str', 'context?': 'num', 'efforts?': list({ id: 'str', label: 'str' }), 'effort?': 'str', 'cacheMs?': 'num' }), 'default?': 'str' }),
  access: op('engine', ['access'], { 'cwd?': 'str' }, ACCESS),
  mcp: op('engine', ['mcp.status'], { 'cwd?': 'str', 'id?': 'str' }, { servers: list({ name: 'str', state: one('connected', 'starting', 'failed', 'signin', 'off', 'unknown'), 'tools?': list('str'), 'why?': 'str', 'from?': 'str' }) }),
  mcpSave: op('engine', ['mcp.manage'], { ...SERVER, 'cwd?': 'str', config: either({ command: 'str', 'args?': list('str'), 'env?': map('str') }, { url: 'str', 'headers?': map('str') }) }, DONE),
  mcpRemove: op('engine', ['mcp.manage'], { ...SERVER, 'cwd?': 'str' }, DONE),
  mcpSwitch: op('engine', ['mcp.manage'], { ...SERVER, on: 'bool', 'cwd?': 'str', 'id?': 'str' }, DONE),
  mcpLogin: op('engine', ['mcp.manage'], { ...SERVER, 'cwd?': 'str' }, { open: 'str' }),
  mcpReconnect: op('engine', ['mcp.manage'], { ...SERVER, 'cwd?': 'str', 'id?': 'str' }, DONE), // (cwd: where a server of that folder's configuration is)
  commands: op('engine', ['input.commands'], { 'cwd?': 'str', 'id?': 'str' }, { commands: list({ name: 'str', kind: one('command', 'skill'), 'path?': 'str', 'description?': 'str', 'args?': 'str' }) }),
  // (all: those no person began too, as a script's `codex exec`)
  history: op('engine', ['history'], { 'cwd?': 'str', 'cursor?': 'str', 'limit?': 'num', 'all?': 'bool' },
    { sessions: list({ id: 'str', title: 'str', cwd: 'str', at: 'num', 'branch?': 'str', 'inUse?': one('yes', 'no', 'unknown') }), 'cursor?': 'str' }),
  read: op('engine', ['history'], { id: 'str', 'cwd?': 'str' }, { events: list('any') }), // (EVENTS, in the order things began: each item once, as it ended, no deltas; a request with how it was settled)
  rename: op('engine', ['history.rename'], { id: 'str', title: 'str', 'cwd?': 'str' }, DONE),
  // The native id a process's environment names, and whether it is still part of something the engine runs elsewhere (a
  // tool call of the conversation open in another client of its own), which is not left behind. `ancestors`: the processes
  // above it, nearest first, each with whether it is itself one of this conversation's. `runtime`: the pid of the engine's
  // process that started it, where the environment names it: while that runs (and is the one that started it) the
  // process is the conversation's, whoever runs it; once it is gone, it was left behind, of a conversation of IroWell's
  // or not. Answered at once, not by a promise: a scan asks it of every process.
  ownerOf: op('engine', ['tasks'], { env: map('str'), 'ancestors?': list({ cmd: 'str', own: 'bool' }) }, { 'id?': 'str', 'attached?': 'bool', 'runtime?': 'num' }),
  agent: op('engine', ['helper.agent'], { prompt: 'str', cwd: 'str', 'tools?': list('str'), 'approve?': 'any', 'system?': 'str', 'sessionTools?': TOOLS_SERVER, 'quick?': 'bool', 'signal?': 'any' }, { text: 'str' }, { sessionTools: 'session.tools' }), // (approve: asked before each tool, ({ name, input }) → true, or why not; no tools: one question, one answer. sessionTools: IroWell's tools, as a session has them, never asked about. quick: a short answer, wanted soon and cheaply: the engine's smallest model, or its least reasoning)
  start: op('engine', ['session.start'], SESSION, HANDLE, { tools: 'session.tools' }),
  resume: op('engine', ['session.resume'], { ...SESSION, id: 'str' }, HANDLE, { tools: 'session.tools' }),
  fork: op('engine', ['fork'], { ...SESSION, id: 'str', 'at?': 'str' }, HANDLE, { tools: 'session.tools' }), // (at: the last turn it keeps, none: all of them; the turns keep their ids)

  // A message is put together whole: the text, and all that goes with it. It is sent only while no turn runs (IroWell
  // keeps the queue: the next one may come the moment turn.end is reported), and an engine that fails here has not taken it. Its turn begins with it, as the `user` item: the
  // text alone, without the notes.
  send: op('session', ['turn.send'], { text: 'str', 'notes?': list('str'), 'images?': list(IMAGE), 'skills?': list({ name: 'str', path: 'str' }), 'model?': 'str', 'effort?': 'str', 'access?': ACCESS_VALUE }, { turn: 'str' },
    { images: 'input.images', skills: 'input.commands', model: 'model.switch', effort: 'model.switch', access: 'access' }),
  setAccess: op('session', ['access'], { access: ACCESS_VALUE }, { from: one('now', 'next') }), // (while a turn runs; next: it holds from the next message)
  interrupt: op('session', ['turn.interrupt'], {}, DONE),
  stop: op('session', ['session.stop'], {}, DONE), // (a running turn ends first, interrupted; nothing is reported after it)
  // (reason: what to do instead; an engine whose answers have no room for it sends it as a message: into the turn, or the next one)
  answer: op('session', ['ask.permission', 'ask.question'], { id: 'str', 'choice?': 'str', 'answers?': map(list('str')), 'reason?': 'str' }, DONE),
  compact: op('session', ['compact'], { 'text?': 'str' }, DONE),
  rewind: op('session', ['rewind'], { to: 'str' }, DONE), // (to: the first turn taken back)
  context: op('session', ['context'], {}, { used: 'num', max: 'num', parts: list({ label: 'str', tokens: 'num' }) }),
  side: op('session', ['side'], { prompt: 'str', 'onText?': 'any' }, { text: 'str' }), // (onText: called as it is written, where the engine can)
  stopTask: op('session', ['tasks'], { id: 'str' }, DONE),
};
