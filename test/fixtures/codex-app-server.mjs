// Small 0.174.0 JSONL peer: no accounts, network or model calls. What a message says is what it does (SAYS, below);
// files in its state folder switch the rest:
//   provider-mode (key|env|…)  sandbox-only  manual-review-only  refuse-turns  block-unload  background-<thread>
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';

if (process.argv.includes('--version')) { console.log('codex-cli 0.174.0'); process.exit(); }
const dir = process.env.IRO_TEST_CODEX_STATE;
fs.mkdirSync(dir, { recursive: true });
const at = (name) => path.join(dir, name), is = (name) => fs.existsSync(at(name));
const log = (row) => fs.appendFileSync(at('wire.jsonl'), JSON.stringify({ pid: process.pid, ...row }) + '\n');
const read = (id) => JSON.parse(fs.readFileSync(at(`${id}.json`), 'utf8'));
// (whole at once: a suite reads it meanwhile, cold.mjs)
const save = (t) => { fs.writeFileSync(at(`${t.id}.json.tmp`), JSON.stringify(t)); fs.renameSync(at(`${t.id}.json.tmp`), at(`${t.id}.json`)); };
const threads = () => fs.readdirSync(dir).filter((n) => n.endsWith('.json')).map((n) => JSON.parse(fs.readFileSync(at(n), 'utf8'))).filter((t) => t.turns);
const write = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const notify = (method, params) => write({ method, params });
const now = () => Math.floor(Date.now() / 1000);
log({ method: 'launched', argv: process.argv.slice(2) });

const loaded = new Set(), requests = new Map(), timers = new Map(), toolCalls = new Map(); // request id -> { thread, item? }
let requestId = 100, roots = [];
const response = (t) => ({ thread: t, model: 'fixture-model', cwd: t.cwd, reasoningEffort: 'medium', sandbox: { type: 'readOnly' }, approvalPolicy: 'on-request', activePermissionProfile: { id: ':read-only' } });
const textOf = (turn) => turn.items[0].content.find((x) => x.type === 'text').text;

// ---- a turn's steps, told and kept ----
const step = (t, turn, item, how = 'completed') => notify(`item/${how}`, { threadId: t.id, turnId: turn.id, item });
// A step of the turn that runs: begun, changed or ended. Kept with the thread.
function change(threadId, item, how) {
  const t = read(threadId), turn = t.turns.at(-1), i = turn.items.findIndex((x) => x.id === item.id);
  if (i < 0) turn.items.push(item); else item = turn.items[i] = { ...turn.items[i], ...item };
  save(t);
  if (how) step(t, turn, item, how);
}
const later = (id, fn, ms = 80) => timers.set(id, setTimeout(fn, ms));
// The plan's limits, as an answer brings them (IRO_TEST_CODEX_LIMITS); none to a message that says "Through a gateway".
const limits = (turn) => (/Through a gateway/.test(textOf(turn)) ? { primary: null, secondary: null } : { primary: null, secondary: null, ...JSON.parse(process.env.IRO_TEST_CODEX_LIMITS || '{"primary":{"usedPercent":25,"windowDurationMins":300,"resetsAt":2000000000}}') });
const kept = (w) => w && { used_percent: w.usedPercent, window_minutes: w.windowDurationMins, resets_at: w.resetsAt };
function usage(t, turn) {
  const last = { totalTokens: 42000, inputTokens: 40000, cachedInputTokens: 30000, outputTokens: 2000, reasoningOutputTokens: 500 };
  t.total = Object.fromEntries(Object.entries(last).map(([k, n]) => [k, n + (t.total?.[k] || 0)]));
  notify('thread/tokenUsage/updated', { threadId: t.id, turnId: turn.id, tokenUsage: { last, total: t.total, modelContextWindow: 200000 } });
  notify('account/rateLimits/updated', { rateLimits: { limitId: 'codex', ...limits(turn) } });
  // (and in the log Codex keeps of every conversation but an ephemeral one, which it keeps nowhere)
  if (t.ephemeral) return;
  const file = path.join(process.env.CODEX_HOME || dir, 'sessions', `rollout-${t.id}.jsonl`), old = fs.existsSync(file), line = (type, payload) => JSON.stringify({ timestamp: new Date().toISOString(), type, payload }) + '\n';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const row = (u) => ({ input_tokens: u.inputTokens, cached_input_tokens: u.cachedInputTokens, output_tokens: u.outputTokens, total_tokens: u.totalTokens });
  fs.appendFileSync(file, (old ? '' : line('session_meta', { id: t.id, model_provider: 'openai' })) + line('turn_context', { model: turn.model || 'fixture-model' })
    + line('event_msg', { type: 'token_count', info: { last_token_usage: row(last), total_token_usage: row(t.total) }, rate_limits: { limit_id: 'codex', primary: kept(limits(turn).primary), secondary: kept(limits(turn).secondary) } }));
}
function over(threadId, status = 'completed', error) {
  const t = read(threadId), turn = t.turns.at(-1);
  if (turn?.status !== 'inProgress') return;
  clearTimeout(timers.get(threadId));
  for (const [id, r] of requests) if (r.thread === threadId) { requests.delete(id); notify('serverRequest/resolved', { threadId, requestId: id }); }
  if (status === 'completed') usage(t, turn);
  Object.assign(turn, { status, completedAt: now(), ...(error ? { error: { message: error } } : {}) });
  t.status = { type: 'idle' };
  save(t);
  notify('turn/completed', { threadId, turn });
}
// The reply, in pieces, and the end of the turn.
function reply(threadId, text) {
  const t = read(threadId), turn = t.turns.at(-1);
  if (turn?.status !== 'inProgress') return;
  text ??= `Answer: ${textOf(turn).replace(/<task-notification>[\s\S]*/, 'noted')}`;
  const item = { id: `${turn.id}-answer`, type: 'agentMessage', phase: 'final_answer', text };
  step(t, turn, { ...item, text: '' }, 'started');
  for (const delta of [text.slice(0, 8), text.slice(8)]) if (delta) notify('item/agentMessage/delta', { threadId, turnId: turn.id, itemId: item.id, delta });
  change(threadId, item, 'completed');
  over(threadId);
}
// Codex asks its client: the turn goes on with the answer.
function request(t, method, params, item) {
  const id = ++requestId;
  requests.set(id, { thread: t.id, method, item });
  write({ id, method, params: { threadId: t.id, turnId: t.turns.at(-1).id, startedAtMs: Date.now(), ...params } });
}
const shell = (turn, command, more) => ({ id: `${turn.id}-tool`, type: 'commandExecution', command: `/bin/zsh -lc '${command}'`, aggregatedOutput: null, exitCode: null, status: 'inProgress', ...more });
function asks(t, turn, method, params, thread = t) {
  const item = shell(turn, 'echo approved', { cwd: t.cwd });
  change(t.id, item, 'started');
  request(thread, method, { itemId: item.id, ...params, ...(thread === t ? {} : { turnId: turn.id }) }, item.id);
}

// ---- what a message does (else: its own words, as the reply) ----
const SAYS = {
  hold() {},
  'stream-hold'(t, turn) {
    const item = { id: `${turn.id}-answer`, type: 'agentMessage', phase: 'commentary', text: '' };
    step(t, turn, item, 'started');
    notify('item/agentMessage/delta', { threadId: t.id, turnId: turn.id, itemId: item.id, delta: 'Still working' });
    change(t.id, { ...item, text: 'Still working' });
  },
  crash() { setTimeout(() => process.exit(9), 20); },
  malformed() { setTimeout(() => process.stdout.write('not json\n'), 20); },
  fail(t) { later(t.id, () => over(t.id, 'failed', 'The model is overloaded'), 20); },
  // (what the model is given besides the message)
  given(t, turn, p) {
    const skills = roots.flatMap((r) => { try { return fs.readdirSync(r).map((n) => path.join(r, n, 'SKILL.md')).filter((f) => fs.existsSync(f)); } catch { return []; } });
    reply(t.id, JSON.stringify({ instructions: t.instructions, skills, tools: t.tools, notes: Object.values(p.additionalContext || {}).map((x) => x.value), images: p.input.filter((x) => x.type === 'localImage' && fs.existsSync(x.path)).length }));
  },
  think(t, turn) {
    const item = { id: `${turn.id}-thought`, type: 'reasoning', summary: [], content: [] };
    step(t, turn, item, 'started');
    notify('item/reasoning/summaryTextDelta', { threadId: t.id, turnId: turn.id, itemId: item.id, summaryIndex: 0, delta: 'About the question' });
    change(t.id, { ...item, summary: ['About the question'] }, 'completed');
    reply(t.id);
  },
  run(t, turn) {
    // (where every command asks first, as a thread that asked for "untrusted" has it here)
    if (t.policy === 'untrusted') return asks(t, turn, 'item/commandExecution/requestApproval', { command: 'ls', cwd: t.cwd, availableDecisions: ['accept', 'decline'] });
    const item = shell(turn, 'ls', { cwd: t.cwd });
    change(t.id, item, 'started');
    notify('item/commandExecution/outputDelta', { threadId: t.id, turnId: turn.id, itemId: item.id, delta: 'a.txt\n' });
    change(t.id, { ...item, aggregatedOutput: 'a.txt\n', exitCode: 0, status: 'completed' }, 'completed');
    reply(t.id);
  },
  edit(t, turn) {
    const item = { id: `${turn.id}-edit`, type: 'fileChange', status: 'inProgress', changes: [{ path: path.join(t.cwd, 'new.txt'), kind: { type: 'add' }, diff: 'one\ntwo\n' }, { path: path.join(t.cwd, 'old.txt'), kind: { type: 'update', move_path: null }, diff: '@@ -1 +1 @@\n-a\n+b\n' }] };
    change(t.id, item, 'started');
    change(t.id, { ...item, status: 'completed' }, 'completed');
    reply(t.id);
  },
  retry(t, turn) { notify('error', { threadId: t.id, turnId: turn.id, willRetry: true, error: { message: 'The stream broke off' } }); reply(t.id); },
  // (a command that goes on after the turn)
  background(t, turn) {
    const item = shell(turn, 'npm run dev', { cwd: t.cwd });
    change(t.id, item, 'started');
    fs.writeFileSync(at(`background-${t.id}`), item.id);
    reply(t.id);
  },
  approve: (t, turn) => asks(t, turn, 'item/commandExecution/requestApproval', { command: 'echo approved', cwd: t.cwd, availableDecisions: ['accept', 'decline'] }),
  permissions: (t, turn) => asks(t, turn, 'item/permissions/requestApproval', { permissions: { network: { enabled: true } } }),
  'unknown-request': (t, turn) => asks(t, turn, 'item/future/requestApproval', {}),
  'child-approve'(t, turn) {
    const child = `${t.id}-child`;
    notify('thread/started', { thread: { id: child, parentThreadId: t.id } });
    asks(t, turn, 'item/commandExecution/requestApproval', { threadId: child, command: 'echo approved', cwd: t.cwd, availableDecisions: ['accept', 'decline'] });
  },
  // (a subagent: the call that starts it, its thread, a step and a reply in that thread, and the call done, naming it)
  spawn(t, turn) {
    const child = `${t.id}-sub`, call = { id: `${turn.id}-spawn`, type: 'collabAgentToolCall', tool: 'spawnAgent', status: 'inProgress', senderThreadId: t.id, receiverThreadIds: [], prompt: 'Look around', agentsStates: {} };
    change(t.id, call, 'started');
    notify('thread/started', { thread: { id: child, parentThreadId: t.id } });
    const own = { threadId: child, turnId: `${child}-turn` }, ask = { id: `${child}-ask`, type: 'userMessage', content: [{ type: 'text', text: 'Look around' }] };
    const ls = shell(turn, 'ls', { id: `${child}-ls`, cwd: t.cwd }), done = { ...ls, aggregatedOutput: 'a.txt\n', exitCode: 0, status: 'completed' }, said = { id: `${child}-say`, type: 'agentMessage', text: 'All fine' };
    // (its own thread, kept as Codex keeps it, but listed only as its parent's: thread/list leaves it out)
    save({ id: child, cwd: t.cwd, parentThreadId: t.id, historyMode: 'paginated', status: { type: 'idle' }, turns: [{ id: own.turnId, status: 'completed', items: [ask, done, said] }] });
    notify('item/completed', { ...own, item: ask });
    notify('item/started', { ...own, item: ls });
    notify('item/completed', { ...own, item: done });
    notify('item/completed', { ...own, item: said });
    change(t.id, { ...call, status: 'completed', receiverThreadIds: [child], agentsStates: { [child]: { status: 'completed', message: 'All fine' } } }, 'completed');
    reply(t.id);
  },
  question: (t, turn) => request(t, 'item/tool/requestUserInput', { itemId: `${turn.id}-q`, questions: [{ id: 'color', header: 'Color', question: 'Choose a color', options: [{ label: 'Blue', description: 'Cool' }] }] }),
  form: (t) => request(t, 'mcpServer/elicitation/request', { mode: 'form', serverName: 'fixture', message: 'A form', requestedSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } }),
};
function say(t, turn, p) {
  const text = p.input[0].text;
  if (Object.hasOwn(SAYS, text)) return SAYS[text](t, turn, p);
  if (text.startsWith('tool ')) { // (a dynamic tool of the thread: Codex asks its client to run it, and goes on with the answer)
    const item = { id: `${turn.id}-tool`, type: 'dynamicToolCall', tool: 'irowell', namespace: null, arguments: JSON.parse(text.slice(5)), status: 'inProgress', contentItems: null, success: null };
    change(t.id, item, 'started');
    const id = ++requestId;
    toolCalls.set(id, { thread: t.id, item: item.id });
    return write({ id, method: 'item/tool/call', params: { threadId: t.id, turnId: turn.id, callId: item.id, namespace: null, tool: item.tool, arguments: item.arguments } });
  }
  if (/^(sub)?leave /.test(text)) { // (a command, or a subagent's, that leaves the script it names running on its own)
    const script = text.slice(text.indexOf(' ') + 1), thread = text.startsWith('sub') ? randomUUID() : t.id;
    if (thread !== t.id) notify('thread/started', { thread: { id: thread, parentThreadId: t.id } });
    const item = shell(turn, `nohup node ${script} &`, { cwd: t.cwd });
    notify('item/started', { threadId: thread, turnId: turn.id, item });
    execFileSync('/bin/sh', ['-c', '"$0" "$1" >/dev/null 2>&1 &', process.execPath, script], { env: { ...process.env, CODEX_THREAD_ID: thread }, stdio: 'ignore' });
    notify('item/completed', { threadId: thread, turnId: turn.id, item: { ...item, status: 'completed', exitCode: 0 } });
  }
  later(t.id, () => reply(t.id));
}
// An answer to a request.
function answered(id, result) {
  const { thread, method, item } = requests.get(id);
  requests.delete(id);
  notify('serverRequest/resolved', { threadId: thread, requestId: id });
  const no = ['decline', 'cancel'].includes(result?.decision);
  if (item) change(thread, { id: item, status: no ? 'declined' : 'completed', ...(no ? {} : { aggregatedOutput: 'approved\n', exitCode: 0 }) }, 'completed');
  later(thread, () => reply(thread, method === 'item/tool/requestUserInput' ? `Answer: ${JSON.stringify(result?.answers || null)}` : undefined), 40); // (time for what to do instead)
}

// ---- what its client asks ----
const provider = () => (is('provider-mode') ? fs.readFileSync(at('provider-mode'), 'utf8') : '');
const CUSTOM = (mode) => ({ model_provider: 'custom', model_providers: { custom: { name: 'Fixture Gateway', base_url: 'https://user:fixture-secret@gateway.example.invalid/v1?key=fixture-secret', env_key: 'GATEWAY_API_KEY', requires_openai_auth: mode !== 'env', http_headers: { 'X-Api-Key': 'fixture-secret' } } } });
const account = () => (is('account') ? JSON.parse(fs.readFileSync(at('account'), 'utf8')) : { type: 'chatgpt', email: 'fixture@example.invalid', planType: 'plus' });
const signIn = (a) => { fs.writeFileSync(at('account'), JSON.stringify(a)); notify('account/updated', {}); };
const skill = (cwd, name, description, scope, file, enabled = true) => ({ name, description, scope, enabled, path: path.join(scope === 'repo' ? cwd : dir, file) });
const page = (all, { cursor, limit }, most = limit) => { const start = Number(cursor) || 0, data = all.slice(start, start + Math.min(limit || 50, most || 50)); return { data, nextCursor: start + data.length < all.length ? String(start + data.length) : null }; };
// What config/value/write changed (kept in its state folder, read back with the rest of config/read), and the MCP servers
// signed in to. A server of that configuration is listed as 0.173 lists one outside a thread: no state, only its sign-in.
const edits = () => (is('config-edits.json') ? JSON.parse(fs.readFileSync(at('config-edits.json'), 'utf8')) : {});
const signedIn = () => (is('mcp-signed-in') ? fs.readFileSync(at('mcp-signed-in'), 'utf8').split('\n').filter(Boolean) : []);
function edit({ keyPath, value, mergeStrategy }) {
  const all = edits(), keys = keyPath.split('.'), last = keys.pop();
  let o = all;
  for (const k of keys) o = o[k] && typeof o[k] === 'object' ? o[k] : (o[k] = {});
  if (value === null) delete o[last];
  else o[last] = mergeStrategy === 'upsert' && o[last] && typeof o[last] === 'object' ? { ...o[last], ...value } : value;
  fs.writeFileSync(at('config-edits.json'), JSON.stringify(all));
  return { status: 'ok', version: 'fixture', filePath: path.join(process.env.CODEX_HOME || dir, 'config.toml') };
}
const configured = (p) => Object.entries(edits().mcp_servers || {}).map(([name, c]) => ({ name, tools: {}, resources: [], resourceTemplates: [],
  authStatus: c.url ? (signedIn().includes(name) ? 'oAuth' : 'notLoggedIn') : 'unsupported', runtimeStatus: p.threadId ? (c.enabled === false ? 'disabled' : 'connected') : null }));
const ANSWERS = {
  initialize: () => ({ userAgent: 'fixture/0.174.0' }),
  initialized() {},
  'skills/extraRoots/set'(p) { roots = p.extraRoots; fs.writeFileSync(at('extra-roots.txt'), JSON.stringify(roots)); return {}; },
  'config/read': () => ({ config: { model: 'fixture-model', model_reasoning_effort: 'medium', sandbox_mode: 'read-only', developer_instructions: 'Keep native instructions.', ...(provider() ? CUSTOM(provider()) : {}), ...edits() },
    origins: { model: { name: { type: 'user', file: path.join(process.env.CODEX_HOME || dir, 'config.toml') }, version: 'fixture' } } }),
  'permissionProfile/list': () => ({ data: [{ id: ':read-only', allowed: true }, { id: ':workspace', allowed: true }, { id: ':danger-full-access', allowed: false }], nextCursor: null }),
  'configRequirements/read': () => ({ requirements: is('manual-review-only') ? { allowedApprovalsReviewers: ['user'] } : null }),
  'model/list': () => ({ data: [['fixture-model', 'Fixture model', ['medium', 'high']], ['fixture-mini', 'Fixture mini', ['low', 'medium']]].map(([id, displayName, efforts], i) => ({ id, model: id, displayName, isDefault: !i, defaultReasoningEffort: 'medium', supportedReasoningEfforts: efforts.map((reasoningEffort) => ({ reasoningEffort })) })), nextCursor: null }),
  'skills/list'(p) {
    const cwd = p.cwds?.[0] || dir;
    return { data: [{ cwd, errors: [], skills: [skill(cwd, 'fixture-skill', 'Native fixture skill', 'user', 'skills/fixture/SKILL.md'), skill(cwd, 'fixture-skill', 'Project fixture skill', 'repo', '.agents/skills/fixture/SKILL.md'),
      skill(cwd, 'disabled-skill', 'Disabled fixture skill', 'user', 'skills/disabled/SKILL.md', false),
      // (the extra roots' skills, as Codex names those of a plugin's folder: IroWell's)
      ...(roots || []).flatMap((r) => { try { return fs.readdirSync(r).filter((n) => fs.existsSync(path.join(r, n, 'SKILL.md'))).map((n) => ({ name: `irowell:${n}`, description: '', scope: 'user', enabled: true, path: path.join(r, n, 'SKILL.md') })); } catch { return []; } })] }] };
  },
  'mcpServerStatus/list': (p) => ({ data: [{ name: 'fixture-mcp', authStatus: 'notLoggedIn', runtimeStatus: p.threadId ? 'authenticationRequired' : null }, ...configured(p)], nextCursor: null }),
  'config/value/write': (p) => edit(p),
  'config/mcpServer/reload': () => ({}),
  'mcpServer/oauth/login'(p) {
    if (!edits().mcp_servers?.[p.name]?.url) throw Error(`No MCP server named '${p.name}' found, or it does not sign in`);
    const loginId = randomUUID();
    setTimeout(() => { fs.appendFileSync(at('mcp-signed-in'), `${p.name}\n`); notify('mcpServer/oauthLogin/completed', { name: p.name, success: true, loginId }); }, 100);
    return { authorizationUrl: `https://example.invalid/mcp-authorize?server=${encodeURIComponent(p.name)}`, loginId };
  },
  'account/login/start'(p) {
    if (p.type === 'apiKey') { signIn({ type: 'apiKey' }); return { type: 'apiKey' }; }
    return p.type === 'chatgptDeviceCode' ? { type: p.type, loginId: 'fixture-login', verificationUrl: 'https://example.invalid/login', userCode: 'TEST-CODE' } : { type: 'chatgpt', loginId: 'fixture-login', authUrl: 'https://example.invalid/login' };
  },
  'account/login/cancel': () => ({}),
  'account/logout'() { signIn(null); return {}; },
  'account/read'() { const mode = provider(); return { account: mode === 'env' ? null : mode === 'key' ? { type: 'apiKey' } : account(), requiresOpenaiAuth: mode !== 'env' }; },
  // (the ChatGPT login's, whoever the work runs on: IroWell never shows these)
  'account/rateLimits/read': () => ({ rateLimitsByLimitId: { codex: { primary: { usedPercent: 99, windowDurationMins: 300, resetsAt: 2000000000 } } } }),
  'thread/start': (p) => opened(p),
  'thread/fork': (p) => opened(p, read(p.threadId)),
  'thread/read': (p) => ({ thread: read(p.threadId) }),
  'thread/resume'(p) { // (what its last request took is told again, as 0.173 does)
    const t = read(p.threadId);
    loaded.add(t.id);
    t.instructions = p.developerInstructions;
    t.tools = Object.keys(p.config || {}).filter((k) => k.startsWith('mcp_servers.')).map((k) => k.slice('mcp_servers.'.length));
    save(t);
    if (t.usage) setTimeout(() => notify('thread/tokenUsage/updated', { threadId: t.id, turnId: t.turns.at(-1).id, tokenUsage: { last: t.usage, total: t.usage, modelContextWindow: 400000 } }));
    return response(t);
  },
  'thread/turns/list': (p) => page([...read(p.threadId).turns].reverse(), p, 2),
  'thread/list': (p) => ({ data: p.ancestorThreadId ? [] : threads().filter((t) => !t.ephemeral && !t.parentThreadId && (!p.cwd || t.cwd === p.cwd)), nextCursor: null }), // (an ephemeral one is never listed, nor a subagent's)
  'thread/name/set'(p) { save({ ...read(p.threadId), name: p.name }); return {}; },
  'thread/revert'(p) { const t = read(p.threadId); t.turns = t.turns.slice(0, t.turns.findIndex((x) => x.id === p.beforeTurnId)); save(t); return { thread: t }; },
  'thread/unsubscribe'({ threadId }) {
    if (is('block-unload')) return { status: 'unsubscribed' };
    if (!loaded.delete(threadId)) return { status: 'notLoaded' };
    setTimeout(() => { log({ method: 'unloaded', threadId }); notify('thread/closed', { threadId }); }, 250);
    return { status: 'unsubscribed' };
  },
  'thread/backgroundTerminals/list': ({ threadId: id }) => ({ data: is(`background-${id}`) ? [{ itemId: fs.readFileSync(at(`background-${id}`), 'utf8') || 'bg', command: 'fixture background process', processId: '42', cwd: read(id).cwd }] : [], nextCursor: null }),
  'thread/backgroundTerminals/clean'(p) { fs.rmSync(at(`background-${p.threadId}`), { force: true }); return {}; },
  'thread/backgroundTerminals/terminate'(p) { if (p.processId !== '42') throw Error('No such terminal'); fs.rmSync(at(`background-${p.threadId}`), { force: true }); return {}; },
  'thread/compact/start'({ threadId }) { // (as 0.173 does: a turn of its own, with one contextCompaction item, told only by notifications, the first a moment after the answer)
    const turn = { id: randomUUID(), status: 'inProgress', startedAt: now(), items: [] }, item = { id: randomUUID(), type: 'contextCompaction' };
    setTimeout(() => { const t = read(threadId); t.turns.push(turn); delete t.usage; save(t); notify('turn/started', { threadId, turn }); step(t, turn, item, 'started'); }, 30);
    setTimeout(() => { change(threadId, item, 'completed'); const t = read(threadId); Object.assign(t.turns.at(-1), { status: 'completed', completedAt: now() }); save(t); notify('turn/completed', { threadId, turn: t.turns.at(-1) }); }, 110);
    return {};
  },
  'thread/sample'(p) { // (answers from the thread as it is, and adds nothing to it)
    const t = read(p.threadId);
    if (!loaded.has(t.id)) throw Error('Thread is not loaded');
    if (t.turns.at(-1)?.id !== p.expectedTurnId) throw Error('expectedTurnId is not the latest turn');
    return { sourceTurnId: p.expectedTurnId, responseId: 'resp-fixture', text: `Aside: ${p.prompt.split('\n').at(-1)}` };
  },
  'turn/interrupt'(p) { over(p.threadId, 'interrupted'); return {}; },
  'turn/steer'(p) {
    if (read(p.threadId).turns.at(-1)?.status !== 'inProgress') throw Error('no active turn to steer');
    change(p.threadId, { id: randomUUID(), type: 'userMessage', content: p.input }, 'completed');
    return { turnId: p.expectedTurnId };
  },
  'turn/start'(p) {
    if (!loaded.has(p.threadId)) throw Error('Thread is not loaded');
    if (is('refuse-turns')) throw Error('The model is overloaded');
    const text = p.input[0].text;
    if (text === 'crash before answering') process.exit(9);
    const t = read(p.threadId), turn = { id: randomUUID(), status: 'inProgress', startedAt: now(), model: p.model, items: [{ id: randomUUID(), type: 'userMessage', content: p.input }] };
    t.turns.push(turn);
    t.status = { type: 'active' };
    save(t);
    if (text === 'no answer') return new Promise(() => {}); // (taken, but the client is never told)
    notify('turn/started', { threadId: t.id, turn });
    step(t, turn, turn.items[0], 'started');
    say(t, turn, p);
    notify('turn/plan/updated', { threadId: t.id, turnId: turn.id, plan: [{ step: 'Check fixture', status: 'completed' }] });
    notify('turn/diff/updated', { threadId: t.id, turnId: turn.id, diff: '--- a/example.txt\n+++ b/example.txt\n@@ -0,0 +1 @@\n+fixture\n' });
    return { turn };
  },
};
function opened(p, source) {
  let turns = source?.turns || [];
  if (p.lastTurnId) turns = turns.slice(0, turns.findIndex((t) => t.id === p.lastTurnId) + 1);
  const t = { id: randomUUID(), sessionId: source?.sessionId || 'tree-id', cwd: p.cwd, historyMode: 'paginated', preview: 'Fixture conversation', name: null, createdAt: Date.now() / 1000, updatedAt: Date.now() / 1000, status: { type: 'idle' }, turns, instructions: p.developerInstructions, tools: Object.keys(p.config || {}).filter((k) => k.startsWith('mcp_servers.')).map((k) => k.slice('mcp_servers.'.length)), ...(p.ephemeral ? { ephemeral: true } : {}), ...(p.approvalPolicy ? { policy: p.approvalPolicy } : {}) };
  save(t);
  loaded.add(t.id);
  return !p.permissions && is('sandbox-only') ? { ...response(t), activePermissionProfile: undefined, sandbox: { type: 'workspaceWrite', writableRoots: [], networkAccess: true } } : response(t);
}

readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  const m = JSON.parse(line);
  log(m);
  if (!m.method && toolCalls.has(m.id)) {
    const { thread, item } = toolCalls.get(m.id);
    toolCalls.delete(m.id);
    change(thread, { id: item, status: 'completed', ...m.result }, 'completed');
    return reply(thread);
  }
  if (!m.method) { if (requests.has(m.id)) answered(m.id, m.result); return; }
  try {
    if (!Object.hasOwn(ANSWERS, m.method)) throw Error(`Unsupported fixture method ${m.method}`);
    const result = await ANSWERS[m.method](m.params || {});
    if (m.id != null) write({ id: m.id, result });
  } catch (e) { write({ id: m.id, error: { code: -32602, message: e.message } }); }
}).on('close', () => process.exit());
