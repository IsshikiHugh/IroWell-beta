// Codex, run through its app-server (one process for all its conversations here, ./rpc.mjs). It keeps its own history,
// configuration and login; what is kept here (host.home) is only which thread is open, whose subagent a thread is, and
// the pictures sent. What its messages mean is in ./translate.mjs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { accessValueProblem } from '../contract.mjs';
import { defineEngine } from '../registry.mjs';
import { within } from '../util.mjs';
import { CodexRpc, codexInstallation } from './rpc.mjs';
import support from './support.mjs';
import { INSIDE, accountOf, accessOf, bareCommand, configProfile, deltaOf, itemEvent, modelsOf, picture, profileId, profileSettings, readEvents, requestOf, SANDBOX, serverOf, startedBy, tokensOf, turnEnd, windowsOf } from './translate.mjs';
import { codexRows, costOf, saidLimits } from './usage.mjs';
import { PAGE, PRICES, pageName, parsePage } from './prices.mjs';
import { priceLearner } from '../../prices-learn.mjs';

// Codex has rules of its own about what it says when (its message phases): how IroWell's blocks go with them.
const TEXT_FORMAT = `## Codex messages in IroWell
Use IroWell block markers in the text of every user-visible message, including short updates. Codex's message phase and IroWell's block markers both apply.

- In commentary, start progress updates with \`:::log\`.
- In the final answer, start with \`:::reply\`.
- If the user needs to answer a question or take action, put it in a separate \`:::ask[1]\` block. Number further questions in order within the message.

Put each opening marker on its own line, leave a blank line above and below the block body, and end each block with \`:::\` on its own line before sending the message. For example, a one-line final answer is:

:::reply

The tests passed.

:::`;
const ANSWER_MS = 15000; // (how long a conversation may take to be let go of)
const readJson = (file, none) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return none; } };
const runs = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; } };

// Where IroWell installs its own Codex, under an engine's folder (`home`).
export const installationIn = (home) => codexInstallation(path.join(home, 'runtimes'));
// Whether IroWell installed a Codex runtime in `home` before (any version).
const installedBefore = (home) => { const root = path.join(home, 'runtimes'); return fs.existsSync(root) && fs.readdirSync(root).some((n) => n.startsWith('codex-')); };

export default defineEngine({ ...support, create });

function create(host) {
  const codexHome = path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
  const installation = installationIn(host.home), rpc = new CodexRpc(installation);
  // (a model the price table lacks: its row from OpenAI's page)
  const learned = priceLearner({ engine: 'codex', table: PRICES, url: PAGE, parse: parsePage, name: pageName, file: path.join(host.home, 'prices-learned.json'), log: host.log });
  const live = new Map(); // thread id -> the session that has it open
  const early = new Map(); // thread id -> what was told of it before it was known here
  let opening = 0;

  // ---- subagents: a thread of its own each, which can outlive the daemon ----
  const TREE = path.join(host.home, 'subagents.json'); // { subagent: its session's thread }
  const tree = new Map(Object.entries(readJson(TREE, {})));
  const rootOf = (id) => tree.get(id) || id;
  function adopt(child, parent) {
    tree.set(child, rootOf(parent));
    while (tree.size > 2000) tree.delete(tree.keys().next().value);
    try { fs.writeFileSync(TREE, JSON.stringify(Object.fromEntries(tree)), { mode: 0o600 }); } catch (e) { host.log(`subagents: ${e.message}`); }
  }

  // ---- one thread, one runtime: a file says whose it is, so that the next daemon's waits for this one's to let go ----
  const held = new Set(), leaving = new Map(); // ids of this runtime; id -> the wait for Codex to unload it
  const leaseOf = (id) => path.join(host.home, `open-${createHash('sha256').update(id).digest('hex').slice(0, 32)}.json`);
  async function claim(id) {
    if (leaving.has(id)) await within(leaving.get(id).wait, ANSWER_MS);
    if (held.has(id)) return true; // (still loaded here)
    for (let until = Date.now() + ANSWER_MS; ;) {
      const pid = readJson(leaseOf(id), {}).pid;
      if (!pid || !runs(pid)) break;
      if (Date.now() > until) throw new Error('Another IroWell on this host still has this conversation open');
      await new Promise((r) => setTimeout(r, 200));
    }
    try { fs.writeFileSync(leaseOf(id), JSON.stringify({ pid: rpc.proc.pid }), { mode: 0o600 }); } catch (e) { host.log(`cannot note that ${id} is open: ${e.message}`); }
    held.add(id);
    return false;
  }
  function letGo(id) {
    if (held.delete(id)) fs.rmSync(leaseOf(id), { force: true });
    leaving.get(id)?.done();
    leaving.delete(id);
  }

  // ---- IroWell's skills, found as Codex's own are; their scripts run outside Codex's sandbox ----
  let roots = '';
  async function offer(skills) {
    const dirs = [...new Set(skills.map((s) => path.dirname(path.dirname(s.path))))];
    if (roots !== dirs.join('\n')) { await rpc.call('skills/extraRoots/set', { extraRoots: dirs }); roots = dirs.join('\n'); }
  }
  // { the script's name: its file }: each *.mjs beside a SKILL.md.
  const scriptsOf = (skills) => Object.fromEntries(skills.flatMap((s) => { const dir = path.dirname(s.path); try { return fs.readdirSync(dir).filter((f) => f.endsWith('.mjs')).map((f) => [f.slice(0, -4), path.join(dir, f)]); } catch { return []; } }));
  // (a command in Codex's sandbox can't reach IroWell's socket, so a thread started here has this tool: kept with the
  // thread, and Codex asks IroWell to run it, item/tool/call)
  const scriptTool = (names) => ({ type: 'function', name: 'irowell',
    description: 'Runs one of the IroWell skills\' scripts outside the sandbox and returns what it prints. Use it in place of the `node …/<script>.mjs <args>` command an IroWell skill '
      + 'tells you to run: `script` is the script\'s name without `.mjs`, `args` the arguments of that command, one string each.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['script', 'args'], properties: { script: { type: 'string', enum: names }, args: { type: 'array', items: { type: 'string' } } } } });

  // ---- a session's events ----
  const emit = (S, e) => { if (!S.over) host.event(S.sid, e); };
  function tellSettings(S) {
    const now = { ...(S.model ? { model: S.model } : {}), ...(S.effort ? { effort: S.effort } : {}), ...(S.profile ? { access: { profile: S.profile } } : {}) }, text = JSON.stringify(now);
    if (text !== S.told) { S.told = text; emit(S, { type: 'settings', settings: now }); }
  }
  // A turn begins: as Codex says so, or as it answers the request that started it, whichever comes first.
  function begin(S, t, by = S.asked ? 'user' : startedBy(t)) {
    if (S.run?.id === t.id || S.ended.has(t.id)) return;
    if (S.run) end(S, { id: S.run.id, status: 'interrupted' });
    S.run = { id: t.id, items: new Map(), before: S.usage?.total || (S.fresh ? {} : null), cost: 0, at: Date.now() };
    emit(S, { type: 'turn.start', turn: t.id, by, at: t.startedAt ? t.startedAt * 1000 : S.run.at });
    for (const i of t.items || []) item(S, i, i.type === 'userMessage' ? 'end' : 'start');
    S.began?.();
  }
  function item(S, i, phase, cut = false, { thread, parent } = {}) {
    const run = S.run;
    if (!run) return;
    const own = run.items.get(i.id) || { i: {}, told: false, done: false, said: '' };
    run.items.set(i.id, own);
    if (thread) own.thread = thread;
    own.parent ||= parent;
    if (own.done) return;
    own.i = { ...own.i, ...i };
    // (cut off before Codex had put it together: what came so far is all there is)
    if (phase === 'end' && own.said) {
      if (['agentMessage', 'plan'].includes(own.i.type)) own.i.text ||= own.said;
      if (own.i.type === 'commandExecution') own.i.aggregatedOutput ||= own.said;
      if (own.i.type === 'reasoning' && !own.i.summary?.length && !own.i.content?.length) own.i.summary = [own.said];
    }
    const e = itemEvent(own.i, { turn: run.id, phase: phase === 'start' && own.told ? 'update' : phase, cwd: S.cwd, time: own.at ??= Date.now(), image: picture, cut });
    if (!e) return;
    if (e.type === 'item' && own.parent) e.parent = own.parent;
    own.told = own.told || e.type === 'item';
    own.done = e.type !== 'item' || e.phase === 'end';
    emit(S, e);
  }
  function settleAll(S) { for (const id of S.asks.keys()) emit(S, { type: 'ask.done', id, how: 'gone' }); S.asks.clear(); }
  function end(S, t) {
    if (S.run?.id !== t.id) { if (S.ended.has(t.id)) return; begin(S, t); }
    const run = S.run, cut = t.status !== 'completed';
    for (const i of t.items || []) if (i.status !== 'inProgress') item(S, i, 'end', cut);
    for (const own of [...run.items.values()].reverse()) if (own.told && !own.done) item(S, own.i, 'end', cut);
    settleAll(S);
    S.run = null; // (the next message may come as soon as this one's end is told)
    S.last = t.id;
    S.ended.add(t.id);
    emit(S, turnEnd(t, { tokens: tokensOf(run.used && S.usage, run.before), cost: run.used && run.cost != null ? run.cost : undefined, time: Date.now() }));
    S.stopped?.();
    void showTasks(S);
  }
  // Codex can't go on with it here: the row shows it.
  function lose(S, why) {
    if (S.over) return;
    if (S.run) end(S, { id: S.run.id, status: 'failed', error: { message: why } }); else settleAll(S);
    emit(S, { type: 'gone', why });
    S.over = true;
    live.delete(S.id);
    S.stopped?.();
  }

  // ---- background terminals: the commands that run on ----
  async function showTasks(S) {
    if (S.over) return;
    let list;
    try { list = (await rpc.call('thread/backgroundTerminals/list', { threadId: S.id })).data; } catch { return; }
    if (S.over || (!list.length && !S.tasks.size)) return;
    S.tasks = new Map(list.map((t) => [t.itemId, { processId: t.processId, since: S.tasks.get(t.itemId)?.since || Date.now() }]));
    emit(S, { type: 'tasks', tasks: list.map((t) => ({ id: t.itemId, text: bareCommand(t.command), kind: 'command', state: 'running', item: t.itemId, since: S.tasks.get(t.itemId).since })) });
  }

  // ---- what Codex says by itself ----
  rpc.on('notification', ({ method, params: p }) => {
    switch (method) {
      case 'account/login/completed':
        if (signing && (!p.loginId || p.loginId === signing.id)) Object.assign(signing, p.success ? { done: true } : { error: p.error || 'The sign-in failed' });
        return void account().then((a) => host.event(null, { type: 'account', account: a }), () => {});
      case 'account/updated': return void account().then((a) => host.event(null, { type: 'account', account: a }), () => {});
      // (of Codex's own limit: another product's comes by itself too, and is in the records, see limits)
      case 'account/rateLimits/updated': return (p.rateLimits.limitId || 'codex') === 'codex' ? host.event(null, { type: 'limits', windows: windowsOf(p) }) : undefined;
      case 'thread/started':
        if (p.thread.parentThreadId) { adopt(p.thread.id, p.thread.parentThreadId); spawnedBy(live.get(rootOf(p.thread.id)), p.thread.id, p.thread.parentThreadId); }
        return;
      case 'thread/closed': return letGo(p.threadId);
    }
    if (!p?.threadId) return;
    if (helpers.has(p.threadId)) return helperTold(helpers.get(p.threadId), method, p);
    const root = rootOf(p.threadId), S = live.get(root);
    if (!S || S.waiting) { if (S || opening) { if (!early.has(root)) early.set(root, []); early.get(root).push([method, p]); } return; }
    told(S, method, p, root !== p.threadId);
  });
  // A subagent's steps go inside the card of the call that started it: its thread is that call's receiver (said once the
  // call is done), or, until then, the newest start of an agent in its parent's thread that has none yet. (One whose start
  // wasn't seen here, as after a restart, stands among the session's own steps.)
  function spawnedBy(S, thread, parent) {
    if (!S || S.spawned.has(thread)) return;
    const calls = [...(S.run?.items.values() || [])].filter((o) => o.i.type === 'collabAgentToolCall' && o.i.tool === 'spawnAgent' && (o.thread || S.id) === parent);
    const free = calls.reverse().find((o) => ![...S.spawned.values()].includes(o.i.id));
    if (free) S.spawned.set(thread, free.i.id);
  }
  function spawned(S, i) {
    if (i.type === 'collabAgentToolCall' && i.tool === 'spawnAgent') for (const t of i.receiverThreadIds || []) S.spawned.set(t, i.id);
  }
  // (`sub`: of a subagent. Its steps stand among the session's own, in the turn that runs; its turns and usage don't.)
  function told(S, method, p, sub) {
    if (sub && (method.startsWith('turn/') || method.startsWith('thread/'))) return;
    const mine = S.run && (sub || !p.turnId || p.turnId === S.run.id); // (else: of a turn that is over)
    const from = sub ? { thread: p.threadId, parent: S.spawned.get(p.threadId) } : {};
    if (sub && p.item?.type === 'userMessage') return; // (a subagent's prompt: on the card that started it)
    switch (method) {
      case 'turn/started': return begin(S, p.turn);
      case 'turn/completed': return end(S, p.turn);
      case 'item/started': if (mine) { spawned(S, p.item); item(S, p.item, p.item.type === 'userMessage' ? 'end' : 'start', false, from); } return;
      case 'item/completed':
        if (mine) { spawned(S, p.item); item(S, p.item, 'end', false, from); }
        if (p.item.type === 'commandExecution' && (S.tasks.size || S.run)) void showTasks(S); // (it may have left one running, or be one that ended)
        return;
      case 'item/fileChange/patchUpdated': if (mine) item(S, { ...S.run.items.get(p.itemId)?.i, id: p.itemId, type: 'fileChange', changes: p.changes }, 'start'); return;
      case 'thread/tokenUsage/updated': {
        const { last, total, modelContextWindow: max } = p.tokenUsage;
        if (S.run && JSON.stringify(total) !== JSON.stringify(S.usage?.total)) { const usd = costOf(S.model, last); S.run.used = true; S.run.cost = usd == null || S.run.cost == null ? null : S.run.cost + usd; }
        S.usage = p.tokenUsage;
        if (max) emit(S, { type: 'context', used: last.totalTokens, max });
        return;
      }
      case 'thread/settings/updated': {
        const t = p.threadSettings;
        Object.assign(S, { model: t.model || S.model, effort: t.effort || S.effort });
        return tellSettings(S);
      }
      case 'serverRequest/resolved': {
        const id = askId(p.requestId);
        if (S.asks.delete(id)) emit(S, { type: 'ask.done', id, how: 'gone' });
        return;
      }
      case 'error': if (p.willRetry) notice(S, 'retry', 'warn', p.error?.message || 'Codex is trying again'); return; // (else the turn ends with it)
      case 'hook/completed': {
        const said = (p.run.entries || []).filter((x) => x.kind !== 'context').map((x) => x.text), bad = ['failed', 'blocked', 'stopped'].includes(p.run.status);
        if (said.length || bad) notice(S, 'hook', bad ? 'warn' : 'info', [`Hook (${p.run.eventName})`, said.join('\n') || p.run.statusMessage || p.run.status].join(': '));
        return;
      }
      case 'item/autoApprovalReview/completed':
        if (p.review?.status === 'denied') notice(S, 'denied', 'warn', [`Not allowed: ${actionText(p.action)}`, p.review.rationale].filter(Boolean).join('\n'), p.targetItemId);
        return;
    }
    const d = deltaOf(method, p), own = d?.text && mine && S.run.items.get(p.itemId);
    if (!own?.told || own.done) return;
    own.said += d.text;
    emit(S, { type: 'delta', item: p.itemId, ...d });
  }
  const notice = (S, code, level, text, id) => emit(S, { type: 'notice', code, level, text, at: Date.now(), ...(S.run ? { turn: S.run.id } : {}), ...(id && S.run?.items.get(id)?.told ? { item: id } : {}) });
  const actionText = (a) => a?.command || (a?.argv && [a.program, ...a.argv.slice(1)].join(' ')) || (a?.files && `change ${a.files.join(', ')}`) || (a?.host && `connect to ${a.host}`) || (a?.toolName && `${a.server} · ${a.toolName}`) || a?.reason || 'an action';

  // ---- an agent of IroWell's own: an ephemeral thread (never on disk, in no history), in a read-only sandbox ----
  // Codex asks before each command it doesn't know to be safe (a plain read runs as it is) and before each change:
  // `approve` answers each, yes or why not; with no tools every one is declined. Its last words are the answer.
  const helpers = new Map(); // thread id -> { text, done(error) }
  function helperTold(H, method, p) {
    if (method === 'item/completed' && p.item?.type === 'agentMessage' && p.item.text) H.text = p.item.text;
    if (method === 'turn/completed') H.done(p.turn?.status === 'completed' ? null : new Error(p.turn?.error?.message || `It stopped (${p.turn?.status})`));
  }
  async function helperAsked(H, id, method, p) {
    if (method !== 'item/commandExecution/requestApproval' && method !== 'item/fileChange/requestApproval') return rpc.reject(id, 'Not here: this agent only asks to run commands');
    const tool = method.startsWith('item/fileChange') ? { name: 'edit', input: { changes: p.changes || null } } : { name: 'command', input: { command: p.command ? bareCommand(p.command) : '' } };
    let ok;
    try { ok = H.tools.length && H.approve ? await H.approve(tool) : 'This agent has no tools'; } catch (e) { ok = e.message; }
    rpc.answer(id, { decision: ok === true ? 'accept' : 'decline' });
  }
  // (IroWell's tools, as Codex is given an MCP server: the user's own are kept beside it)
  const toolsServer = (t) => ({ command: t.command, args: t.args, env: t.env, default_tools_approval_mode: 'approve', tool_timeout_sec: 900 });
  async function agent({ prompt, cwd, tools = [], approve, system, sessionTools, quick, signal }) {
    await rpc.start();
    const { thread, model } = await rpc.call('thread/start', { cwd, ephemeral: true, approvalPolicy: 'untrusted', sandbox: 'read-only', serviceName: 'irowell', ...(system ? { developerInstructions: system } : {}),
      ...(sessionTools ? { config: { [`mcp_servers.${sessionTools.name}`]: toolsServer(sessionTools) } } : {}) });
    let turn = null;
    const H = { text: '', tools, approve };
    const over = new Promise((resolve, reject) => { H.done = (e) => (e ? reject(e) : resolve()); });
    over.catch(() => {}); // (awaited below; not an unhandled rejection meanwhile)
    helpers.set(thread.id, H);
    const stop = () => { if (turn) rpc.call('turn/interrupt', { threadId: thread.id, turnId: turn }).catch(() => {}); H.done(new Error('Stopped')); };
    signal?.addEventListener('abort', stop, { once: true });
    try {
      // (quick: the thread's model at the least reasoning it offers)
      const RANK = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'], rank = (e) => (RANK.includes(e.id) ? RANK.indexOf(e.id) : RANK.length);
      const least = quick && model && ((await models({ cwd }).catch(() => null))?.models.find((m) => m.id === model)?.efforts || []).reduce((a, e) => (!a || rank(e) < rank(a) ? e : a), null)?.id;
      ({ turn: { id: turn } } = await rpc.call('turn/start', { threadId: thread.id, input: [{ type: 'text', text: prompt }],
        ...(least ? { collaborationMode: { mode: 'default', settings: { model, reasoning_effort: least, developer_instructions: null } } } : {}) }));
      await over;
      return { text: H.text };
    } finally {
      signal?.removeEventListener('abort', stop);
      helpers.delete(thread.id);
      rpc.call('thread/unsubscribe', { threadId: thread.id }).catch(() => {});
    }
  }

  // ---- what Codex asks ----
  const askId = (id) => `${rpc.proc?.pid}-${id}`;
  rpc.on('request', ({ id, method, params: p }) => {
    if (helpers.has(p.threadId)) return helperAsked(helpers.get(p.threadId), id, method, p);
    const S = live.get(rootOf(p.threadId));
    if (method === 'item/tool/call') return runScript(S, id, p);
    const r = S && requestOf(method, p);
    if (!r) return rpc.reject(id, 'IroWell does not support this request');
    const ask = askId(id);
    S.asks.set(ask, { id, ...r });
    emit(S, { type: 'ask', id: ask, ...(S.run ? { turn: S.run.id } : {}), ...(S.run?.items.get(p.itemId)?.told ? { item: p.itemId } : {}), ...r.ask });
  });
  // (the thread it comes from is the session the script is run for, as a command of that thread's)
  function runScript(S, id, { threadId, tool, arguments: a }) {
    const say = (text, success) => rpc.answer(id, { contentItems: [{ type: 'inputText', text }], success });
    const file = tool === 'irowell' && S?.scripts[a?.script];
    if (!file) return say(S ? `No IroWell script ${JSON.stringify(a?.script)}: one of ${Object.keys(S.scripts).join(', ')}` : 'This conversation is not open in IroWell', false);
    execFile(process.execPath, [file, ...(Array.isArray(a.args) ? a.args.map(String) : [])], { cwd: S.cwd, timeout: 60000, maxBuffer: 2 << 20, env: { ...process.env, CODEX_THREAD_ID: threadId, CLAUDE_CODE_SESSION_ID: '' } },
      (e, out, err) => { try { say([out, err].map((x) => String(x || '').trim()).filter(Boolean).join('\n') || (e ? e.message : '(done)'), !e); } catch {} }); // (the runtime may have stopped)
  }
  rpc.on('exit', (why) => {
    roots = '';
    signing = null;
    for (const id of [...held]) letGo(id);
    for (const S of [...live.values()]) if (!S.waiting) lose(S, why);
  });

  // ---- a session ----
  // IroWell's tools, as one of the thread's MCP servers (beside the user's own: a key of that table, not the table): they ask
  // the user themselves where they must, so Codex runs them without asking, and lets a call wait while the user is asked.
  async function open(method, a) {
    opening++;
    let S = null;
    try {
      await rpc.start();
      await offer(a.skills);
      const { config } = await rpc.call('config/read', { cwd: a.cwd });
      const native = { permissions: configProfile(config) || ':workspace', approvalPolicy: config.approval_policy || 'on-request', approvalsReviewer: config.approvals_reviewer || 'user' };
      const chosen = a.settings?.access?.profile, scripts = scriptsOf(a.skills);
      S = { sid: a.sid, id: method === 'thread/resume' ? a.id : null, cwd: a.cwd, scripts, native, waiting: true, over: false, run: null, ended: new Set(), asks: new Map(), tasks: new Map(), spawned: new Map(), fresh: method === 'thread/start', profile: chosen, chosen: !!chosen };
      if (S.id && live.has(S.id)) throw new Error('This conversation is open already');
      if (S.id) live.set(S.id, S);
      const loaded = S.id && await claim(S.id); // (a session that ended without a word from Codex: this runtime still has the thread)
      const r = await rpc.call(method, { cwd: a.cwd, config: { thread_unload_delay_secs: 0, [`mcp_servers.${a.tools.name}`]: toolsServer(a.tools) }, ...(a.settings?.model ? { model: a.settings.model } : {}), ...(chosen ? { ...native, ...profileSettings(chosen) } : {}),
        developerInstructions: [config.developer_instructions, a.instructions, TEXT_FORMAT, roots && `(In this session the \`irowell:*\` skills are the skills in ${roots.split('\n').join(', ')}. `
          + 'When you have the `irowell` tool, run their scripts with it, not in a shell: a sandboxed command may not reach IroWell.)'].filter(Boolean).join('\n\n'),
        ...(method === 'thread/start' ? { serviceName: 'irowell', ...(Object.keys(scripts).length ? { dynamicTools: [scriptTool(Object.keys(scripts))] } : {}) } : { threadId: a.id, excludeTurns: true }),
        ...(method === 'thread/fork' ? { deferGoalContinuation: true, ...(a.at ? { lastTurnId: a.at } : {}) } : {}) });
      const sandbox = r.activePermissionProfile?.id || SANDBOX[r.sandbox?.type];
      Object.assign(S, { id: r.thread.id, cwd: r.cwd || a.cwd, model: r.model, effort: a.settings?.effort || r.reasoningEffort });
      if (!chosen) Object.assign(S, { profile: sandbox && profileId(sandbox, r.approvalsReviewer), native: { permissions: r.activePermissionProfile?.id, approvalPolicy: r.approvalPolicy || native.approvalPolicy, approvalsReviewer: r.approvalsReviewer || native.approvalsReviewer } }); // (as it runs, said with every turn)
      live.set(S.id, S);
      if (method !== 'thread/resume') await claim(S.id);
      let on = null;
      if (method !== 'thread/start') {
        const [last, before] = await lastTurns(S.id, r.thread.historyMode, 2).catch((e) => { host.log(`[${a.sid}] the last turns: ${e.message}`); return []; });
        on = loaded && last?.status === 'inProgress' ? last : null;
        S.last = (on ? before : last)?.id;
      }
      S.waiting = false;
      emit(S, { type: 'session', id: S.id });
      if (r.thread.historyMode === 'legacy') host.narrow(S.sid, 'rewind', 'Codex keeps this conversation in an older form, which can’t be taken back');
      if (r.sandbox?.type === 'externalSandbox') host.narrow(S.sid, 'access', 'Codex runs in a sandbox of this host’s own');
      tellSettings(S);
      if (on) begin(S, on, 'user');
      for (const [m, p] of early.get(S.id) || []) told(S, m, p, rootOf(p.threadId) !== p.threadId);
      return handle(S);
    } catch (e) {
      if (S) { S.over = true; if (live.get(S.id) === S) live.delete(S.id); if (held.has(S.id)) void unload(S.id).catch(() => {}); } // (one whose answer is late may be loaded)
      throw e;
    } finally { if (S?.id) early.delete(S.id); if (!--opening) early.clear(); }
  }
  // Lets Codex unload a thread; its lease goes when it has.
  async function unload(id) {
    if (!leaving.has(id)) { let done; const wait = new Promise((r) => { done = r; }); leaving.set(id, { wait, done }); }
    const { wait } = leaving.get(id);
    const { status } = await rpc.call('thread/unsubscribe', { threadId: id });
    if (status === 'notLoaded') letGo(id);
    await within(wait, ANSWER_MS);
  }
  const lastTurns = async (id, mode, limit) => (mode === 'legacy' ? (await rpc.call('thread/read', { threadId: id, includeTurns: true })).thread.turns.slice(-limit).reverse()
    : (await rpc.call('thread/turns/list', { threadId: id, limit, sortDirection: 'desc', itemsView: 'full' })).data);
  const checked = async (S, access) => { const why = accessValueProblem(await accessIn(S.cwd), access); if (why) throw new Error(why); return access.profile; };

  function handle(S) {
    const idle = () => { if (S.over) throw new Error('This conversation has ended'); if (S.run) throw new Error('A turn is running'); };
    return {
      async send({ text, notes = [], images = [], skills = [], model, effort, access }) {
        idle();
        if (access) Object.assign(S, { profile: await checked(S, access), chosen: true });
        if (model) S.model = model;
        if (model || effort) S.effort = effort || (model ? (await models({ cwd: S.cwd })).models.find((m) => m.id === model)?.effort : S.effort);
        const input = [{ type: 'text', text }, ...skills.map(({ name, path: file }) => ({ type: 'skill', name, path: file })), ...images.map((im) => ({ type: 'localImage', path: keep(im) }))];
        S.asked = true;
        try {
          const { turn } = await rpc.call('turn/start', { threadId: S.id, input, clientUserMessageId: randomUUID(), ...S.native, ...(S.chosen ? profileSettings(S.profile) : {}), model: S.model,
            // (always Codex's default mode: plan mode is not offered, and a thread may have been left in it by another client)
            collaborationMode: { mode: 'default', settings: { model: S.model, reasoning_effort: S.effort || null, developer_instructions: null } },
            // (a map replaces the last turn's: none of it is said twice)
            additionalContext: Object.fromEntries(notes.map((value, i) => [`irowell:${i + 1}`, { kind: 'application', value }])) });
          begin(S, turn);
          tellSettings(S);
          return { turn: turn.id };
        } catch (e) {
          if (S.run) return { turn: S.run.id }; // (it has started: only the answer to the request is missing)
          // No answer: whether Codex took it is not known, and it must not be sent twice.
          if (e.code == null && !S.over) lose(S, e.message);
          throw e;
        } finally { S.asked = false; }
      },
      async setAccess({ access }) {
        Object.assign(S, { profile: await checked(S, access), chosen: true });
        tellSettings(S);
        return { from: S.run ? 'next' : 'now' };
      },
      async interrupt() { const t = S.run?.id; if (t) await rpc.call('turn/interrupt', { threadId: S.id, turnId: t }).catch((e) => { if (S.run?.id === t) throw e; }); },
      async stop() {
        if (S.run) {
          const ended = new Promise((r) => { S.stopped = r; });
          await rpc.call('turn/interrupt', { threadId: S.id, turnId: S.run.id });
          if (S.run) await within(ended, 10000);
          if (S.run) throw new Error('Codex is still stopping its turn: try again in a moment');
        }
        if (S.over) return;
        S.over = true;
        live.delete(S.id);
        await rpc.call('thread/backgroundTerminals/clean', { threadId: S.id }).catch((e) => host.log(`[${S.sid}] background terminals: ${e.message}`));
        await unload(S.id).catch((e) => host.log(`[${S.sid}] unload: ${e.message}`));
      },
      async answer({ id, choice, answers, reason }) {
        const a = S.asks.get(id);
        if (!a) throw new Error('This request has already been answered or expired');
        if (a.ask.kind === 'permission' && !a.ask.choices.some((c) => c.id === choice)) throw new Error('That choice was not offered by Codex');
        rpc.answer(a.id, a.reply({ choice, answers }));
        S.asks.delete(id);
        const secret = new Set(a.ask.questions?.filter((q) => q.secret).map((q) => q.id)); // (not kept in any log)
        emit(S, { type: 'ask.done', id, how: 'answered', ...(choice ? { choice } : {}), ...(answers ? { answers: Object.fromEntries(Object.entries(answers).map(([k, v]) => [k, secret.has(k) ? ['•••'] : v])) } : {}), ...(reason ? { reason } : {}) });
        // (its answers have no room for what to do instead: it goes into the turn)
        if (reason && S.run) await rpc.call('turn/steer', { threadId: S.id, expectedTurnId: S.run.id, input: [{ type: 'text', text: reason }] }).catch((e) => notice(S, 'info', 'warn', `Codex was not told “${reason}”: ${e.message}`));
      },
      async compact({ text } = {}) {
        idle();
        const began = new Promise((r) => { S.began = r; });
        S.asked = true;
        try {
          await rpc.call('thread/compact/start', { threadId: S.id });
          await within(began, 10000); // (told a moment after the answer: a message sent in between would be lost)
        } finally { S.asked = false; S.began = null; }
        if (text) notice(S, 'info', 'info', `Codex takes no instructions for this: “${text}” was not used`);
      },
      async rewind({ to }) {
        idle();
        await rpc.call('thread/revert', { threadId: S.id, beforeTurnId: to });
        S.last = (await lastTurns(S.id, 'paginated', 1))[0]?.id;
      },
      async context() {
        const u = S.usage?.last, max = S.usage?.modelContextWindow;
        if (!u || !max) throw new Error('Codex has not said yet how full this conversation’s context is: it does after a turn');
        const cached = u.cachedInputTokens || 0, thinking = u.reasoningOutputTokens || 0;
        return { used: u.totalTokens, max, parts: [['Input, cached', cached], ['Input, new', (u.inputTokens || 0) - cached], ['Reasoning', thinking], ['Output', (u.outputTokens || 0) - thinking]].map(([label, n]) => ({ label, tokens: Math.max(0, n) })) };
      },
      // Codex's model answers from the thread's context, while a turn runs too, and nothing of it is added to the thread.
      async side({ prompt }) {
        const at = S.run?.id || S.last;
        if (!at) throw new Error('/btw needs a conversation to ask about: send a message first');
        const { text } = await rpc.call('thread/sample', { threadId: S.id, expectedTurnId: at, prompt, allowInProgressTurn: true }, 180000);
        if (!text) throw new Error('Codex gave no answer to the side question');
        return { text };
      },
      async stopTask({ id }) {
        const t = (await rpc.call('thread/backgroundTerminals/list', { threadId: S.id })).data.find((x) => x.itemId === id);
        if (!t) throw new Error('That task is no longer running');
        await rpc.call('thread/backgroundTerminals/terminate', { threadId: S.id, processId: t.processId });
        await showTasks(S);
      },
    };
  }
  // (Codex takes a picture by its path, and shows it from there when the conversation is read again)
  function keep({ type, data }) {
    const bytes = Buffer.from(data, 'base64'), file = path.join(host.home, 'images', `${createHash('sha256').update(bytes).digest('hex')}.${type.slice(6)}`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes, { mode: 0o600 });
    return file;
  }

  // ---- the engine itself ----
  const all = async (method, params = {}) => { const out = []; let cursor; do { const r = await rpc.call(method, { ...params, ...(cursor ? { cursor } : {}) }); out.push(...r.data); cursor = r.nextCursor; } while (cursor); return out; };
  const config = async (cwd) => (await rpc.call('config/read', cwd ? { cwd } : {})).config;
  async function models({ cwd } = {}) { const [list, own] = await Promise.all([all('model/list'), config(cwd)]); return modelsOf(list, own); }
  async function accessIn(cwd) {
    const [profiles, own, { requirements }] = await Promise.all([all('permissionProfile/list', cwd ? { cwd } : {}), config(cwd), rpc.call('configRequirements/read')]);
    return accessOf(profiles, own, requirements);
  }
  async function account() { const [a, own] = await Promise.all([rpc.call('account/read'), config()]); return accountOf(a, own); }
  async function setServer(name, key, value) {
    if (!/^[\w-]+$/.test(name)) throw new Error('Codex takes only letters, digits, _ and - in a server’s name');
    await rpc.call('config/value/write', { keyPath: `mcp_servers.${name}${key}`, value, mergeStrategy: 'replace' });
    await rpc.call('config/mcpServer/reload');
  }
  let signing = null; // the sign-in under way: { id, done?, error? }, or { method: 'key' }
  // A subagent's steps, read from its own thread, follow the call that started it, inside its card, as they were told
  // (its prompt is on that card already). A thread that can't be read any more leaves the card as it is.
  async function withSubagents(turns, depth = 0) {
    if (depth > 4) return turns;
    for (const t of turns) {
      const out = [];
      for (const i of t.items || []) {
        out.push(i);
        if (i.type !== 'collabAgentToolCall' || i.tool !== 'spawnAgent') continue;
        for (const child of i.receiverThreadIds || []) {
          const sub = await turnsOf(child).then((r) => withSubagents(r.turns, depth + 1), () => []);
          for (const x of sub.flatMap((st) => st.items || [])) if (x.type !== 'userMessage') out.push({ ...x, [INSIDE]: x[INSIDE] || i.id });
        }
      }
      t.items = out;
    }
    return turns;
  }
  const turnsOf = async (id) => {
    const { thread } = await rpc.call('thread/read', { threadId: id, includeTurns: false });
    const turns = thread.historyMode === 'legacy' ? (await rpc.call('thread/read', { threadId: id, includeTurns: true })).thread.turns : (await all('thread/turns/list', { threadId: id, limit: 50, sortDirection: 'desc', itemsView: 'full' })).reverse();
    const on = live.get(id)?.run?.id; // (the turn that runs is told as it goes)
    return { thread, turns: turns.filter((t) => t.id !== on) };
  };
  return {
    async runtime() {
      let why = '';
      try { await installation.check(); } catch (e) { why = e.message; }
      const s = installation.status();
      return { ok: s.installed && !why, ...(s.installed ? { version: s.version } : {}), ...(s.path ? { path: s.path } : {}), ...(why ? { why } : {}) };
    },
    // (update: where IroWell installed one before, this release's version comes too, and runs from then on)
    async install({ update = false } = {}) {
      if (!update) return installation.install();
      if (!installedBefore(host.home)) return;
      if (installation.status().source !== 'pinned') await installation.install(); else await installation.check();
    },
    agent,
    account,
    async login({ method, id, answer }) {
      if (method === 'key') { signing = { id: randomUUID(), method }; return { id: signing.id, ask: { label: 'API key (billed separately)', secret: true } }; }
      if (method) {
        const r = await rpc.call('account/login/start', { type: method === 'code' ? 'chatgptDeviceCode' : 'chatgpt' });
        signing = { id: r.loginId };
        return { id: r.loginId, open: r.verificationUrl || r.authUrl, ...(r.userCode ? { code: r.userCode } : {}) };
      }
      if (!id) return { methods: [{ id: 'browser', label: 'ChatGPT', description: 'in a browser on this host' }, { id: 'code', label: 'ChatGPT, with a code', description: 'in any browser; it has to be allowed in ChatGPT’s security settings' }, { id: 'key', label: 'API key', description: 'billed separately' }] };
      if (signing?.id !== id) throw new Error('That sign-in is over: start again');
      if (signing.method === 'key') { if (!answer?.trim()) throw new Error('Enter the key'); await rpc.call('account/login/start', { type: 'apiKey', apiKey: answer.trim() }); } else if (signing.error) throw new Error(signing.error);
      else if (!signing.done) throw new Error('Not signed in yet: finish in the browser first');
      signing = null;
      return { done: true };
    },
    async loginCancel({ id }) { const s = signing; if (s?.id !== id) return; signing = null; if (!s.method) await rpc.call('account/login/cancel', { loginId: id }); },
    async logout() { await rpc.call('account/logout'); },
    // As its answers brought them, whatever the provider; never by account/rateLimits/read, which asks for the ChatGPT login
    // on the host, whether or not the work runs on it.
    async limits() { return { windows: windowsOf({ rateLimitsByLimitId: await saidLimits(codexHome) }) }; },
    async spend({ from, to = Date.now(), id }) {
      const rows = await rowsOf({ from, to, ids: id && [id, ...[...tree].filter(([, root]) => root === id).map(([child]) => child)] });
      void learned.poke();
      return { prices: PRICES.version, rows };
    },
    models,
    access: ({ cwd }) => accessIn(cwd),
    // (outside a thread Codex says no state; one its configuration switches off is off, listed or not)
    async mcp({ cwd, id }) {
      const [list, own] = await Promise.all([all('mcpServerStatus/list', { ...(live.has(id) ? { threadId: id } : {}), limit: 100, detail: 'toolsAndAuthOnly' }), config(cwd)]);
      const off = Object.entries(own.mcp_servers || {}).filter(([, c]) => c?.enabled === false).map(([name]) => name);
      const servers = list.map(serverOf).map((x) => (off.includes(x.name) ? { name: x.name, state: 'off' } : x));
      return { servers: [...servers, ...off.filter((name) => !servers.some((x) => x.name === name)).map((name) => ({ name, state: 'off' }))] };
    },
    // The servers are Codex's own configuration (config.toml, mcp_servers.<name>), changed through its app-server, which
    // then starts them again. (A name is a key of that table: letters, digits, _ and -.)
    async mcpSave({ name, config: c }) {
      await setServer(name, '', c.url ? { url: c.url, ...(c.headers ? { http_headers: c.headers } : {}) } : { command: c.command, ...(c.args?.length ? { args: c.args } : {}), ...(c.env ? { env: c.env } : {}) });
    },
    mcpRemove: ({ name }) => setServer(name, '', null), // (null takes the key out)
    mcpSwitch: ({ name, on }) => setServer(name, '.enabled', on),
    async mcpLogin({ name }) { return { open: (await rpc.call('mcpServer/oauth/login', { name })).authorizationUrl }; },
    async mcpReconnect() { await rpc.call('config/mcpServer/reload'); },
    async commands({ cwd }) {
      await rpc.start();
      await offer(host.skills()); // (IroWell's are listed too, before any of its threads has opened)
      const { data } = await rpc.call('skills/list', { cwds: cwd ? [cwd] : [], forceReload: true });
      return { commands: data.flatMap((x) => x.skills).filter((s) => s.enabled).map((s) => ({ name: s.name, kind: 'skill', path: s.path, ...(s.description ? { description: s.description } : {}) })) };
    },
    async history({ cwd, cursor, limit = 50, all: every }) {
      const r = await rpc.call('thread/list', { ...(cwd ? { cwd } : {}), ...(cursor ? { cursor } : {}), limit, sourceKinds: ['cli', 'vscode', 'appServer', ...(every ? ['exec', 'unknown'] : [])] });
      return { sessions: r.data.filter((t) => t.id && !t.parentThreadId).map((t) => ({ id: t.id, title: t.name || t.preview || 'Codex session', cwd: t.cwd, at: t.updatedAt * 1000, ...(t.gitInfo?.branch ? { branch: t.gitInfo.branch } : {}), inUse: live.has(t.id) ? 'yes' : 'unknown' })), ...(r.nextCursor ? { cursor: r.nextCursor } : {}) };
    },
    async read({ id, cwd }) { const { thread, turns } = await turnsOf(id); return { events: readEvents(await withSubagents(turns), { cwd: thread.cwd || cwd, image: picture }) }; },
    async rename({ id, title }) { await rpc.call('thread/name/set', { threadId: id, name: title }); },
    // (a process under another Codex, the thread open in a terminal or the desktop app too, is that one's, unless the
    // conversation started it: `nohup codex exec …`)
    ownerOf({ env, ancestors = [] }) {
      const thread = env.CODEX_THREAD_ID;
      return thread ? { id: rootOf(thread), ...(ancestors.some((a) => !a.own && /(?:^|\/)codex(?: |$)/.test(a.cmd)) ? { attached: true } : {}) } : {};
    },
    start: (a) => open('thread/start', a),
    resume: (a) => open('thread/resume', a),
    fork: (a) => open('thread/fork', a),
  };

  function rowsOf(which) { return (rowsOf.read ||= codexRows(codexHome, host.log))(which); }
}
