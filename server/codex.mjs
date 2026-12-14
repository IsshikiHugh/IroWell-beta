import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { COLD_MS, COLD_TOKENS, codexTurnItems, queuedSessionCommand } from './shared.mjs';
import { CodexRpc, codexInstallation } from './codex-rpc.mjs';
import { CODEX_PRICES, codexModelUsage, codexSpend } from './codex-usage.mjs';
import { accountKey } from './usage.mjs';

const UI_INSTRUCTIONS = 'The user reads this conversation in IroWell, a web UI. Use Markdown links with absolute paths for local files. Use Markdown links for web URLs.';
const CODEX_TEXT_FORMAT = `## Codex messages in IroWell
Use IroWell block markers in the text of every user-visible message, including short updates. Codex's message phase and IroWell's block markers both apply.

- In commentary, start progress updates with \`:::log\`.
- In the final answer, start with \`:::reply\`.
- If the user needs to answer a question or take action, put it in a separate \`:::ask[1]\` block. Number further questions in order within the message.

Put each opening marker on its own line, leave a blank line above and below the block body, and end each block with \`:::\` on its own line before sending the message. For example, a one-line final answer is:

:::reply

The tests passed.

:::`;
const approvals = new Set(['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/permissions/requestApproval', 'item/tool/requestUserInput', 'mcpServer/elicitation/request']);
// IroWell's skill scripts, run for Codex: a command in Codex's sandbox can't reach IroWell's socket (read-only:
// EPERM), so a thread started here has this tool (dynamicTools: kept with the thread, through unload and resume),
// and Codex asks IroWell to run it (item/tool/call). The scripts are the ones a Claude session runs itself.
const SCRIPTS = { progress: 'progress/progress.mjs', workplace: 'workplace/workplace.mjs', port: 'remote/port.mjs', sessions: 'session-context/sessions.mjs', peers: 'session-context/peers.mjs' };
const SCRIPT_TOOL = { type: 'function', name: 'irowell',
  description: 'Runs one of the IroWell skills\' scripts outside the sandbox and returns what it prints. Use it in place of the `node …/<script>.mjs <args>` command an IroWell skill '
    + '(progress, workplace, remote, session-context) tells you to run: `script` is the script\'s name without `.mjs`, `args` the arguments of that command, one string each.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['script', 'args'],
    properties: { script: { type: 'string', enum: Object.keys(SCRIPTS) }, args: { type: 'array', items: { type: 'string' } } } } };
const busy = s => s.starting || s.turnId || s.pending.size || s.outbox.length || (s.reports.length && !s.reportsHeld) || s.recovering || s.runningCommand || s.detaching;
const read = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } };
// What went wrong, readable: Node has no name for a full quota ("Unknown system error -122", "UNKNOWN: unknown error").
const reason = e => e.errno === -os.constants.errno.EDQUOT ? 'Disk quota exceeded' : e.errno === -os.constants.errno.ENOSPC ? 'No space left on device' : e.message;

function providerInfo(config) {
  const id = config.model_provider || 'openai', p = config.model_providers?.[id] || {};
  // Only display fields cross into the UI; provider config can contain credentials and headers.
  let baseUrl = null;
  if (p.base_url) {
    const url = new URL(p.base_url);
    url.username = url.password = url.search = url.hash = '';
    baseUrl = url.toString();
  }
  return { id, name: p.name || id, custom: !['openai', 'ollama', 'lmstudio'].includes(id), baseUrl,
    envKey: p.requires_openai_auth ? null : p.env_key || null };
}

function permissionSettings(s) {
  if (!s.permissions) return s.nativePermissionSettings;
  const builtin = s.permissions.startsWith(':');
  return { ...s.nativePermissionSettings, permissions: s.permissions,
    ...(builtin ? { approvalPolicy: s.permissions === ':danger-full-access' ? 'never' : 'on-request', approvalsReviewer: s.approvalsReviewer || 'user' } : {}) };
}

const nativePermissions = config => config.default_permissions || { 'read-only': ':read-only', 'workspace-write': ':workspace', 'danger-full-access': ':danger-full-access' }[config.sandbox_mode];
const sandboxPermission = { readOnly: ':read-only', workspaceWrite: ':workspace', dangerFullAccess: ':danger-full-access' };

// Codex owns its history/config/credentials. This file only stores IroWell presentation and unsent input.
// `uiPrompt()`: the system prompt IroWell gives its sessions (skills/system-prompt.md and the remote machine's
// note), Claude's and Codex's alike; `skillsDir`: IroWell's skills (skills/), offered to Codex beside its own;
// `workOf(s)`: the worktree a session works in (shown beside its title).
// What a Claude session is told through its hooks, a Codex one gets as its next turn's additional context:
// `turnNotes(s)`: { name: text } to go with the user's message (their changes to the progress list);
// `toolRan(s, input)`: text about a tool that just ran ('' for none: it ran in another worktree than the one shown).
// What a session leaves running on its own is the daemon's to follow, as a Claude session's: `procsOf(s)` lists it,
// `commandRan(s, item, ended)` tells of each command as it starts and ends, `ended(s)` that the session is over here
// (what it left running stops). One that ends is put in `s.reports` ([{ text, done }]), then report(s) sends it;
// `notesOf(text)`: such a report's notes, as the page shows them ([] for what you wrote).
export function createCodex({ dir, sessions, remote, emit, partial, resetEvents, resolveDir, addFolder, holdMs, saveMedia, shownOf, closeShells = () => {}, uiPrompt = () => '', skillsDir = null, workOf = () => null,
  turnNotes = () => ({}), toolRan = () => '', suggests = () => false, procsOf = () => [], commandRan = () => {}, ended = () => {}, notesOf = () => [] }) {
  const home = path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
  const stateDir = path.join(dir, 'codex', createHash('sha256').update(home).digest('hex').slice(0, 12));
  const recordsDir = path.join(stateDir, 'threads');
  const recordPath = id => path.join(recordsDir, createHash('sha256').update(id).digest('hex') + '.json');
  const records = () => fs.existsSync(recordsDir) ? Object.fromEntries(fs.readdirSync(recordsDir).filter(f => f.endsWith('.json')).map(f => { const r = read(path.join(recordsDir, f)); return [r.nativeSessionId, r]; })) : {};
  const installation = codexInstallation(dir), rpc = new CodexRpc(installation);
  // IroWell's skills (irowell:mermaid, progress…) are found as Codex's own are, from this release's skills/.
  if (skillsDir) rpc.afterStart = r => r.request('skills/extraRoots/set', { extraRoots: [skillsDir] });
  const instructions = () => [uiPrompt() || UI_INSTRUCTIONS, CODEX_TEXT_FORMAT,
    skillsDir && `(In this session the \`irowell:*\` skills are the skills in ${skillsDir}, listed by their names without the \`irowell:\` prefix. `
      + `When you have the \`${SCRIPT_TOOL.name}\` tool, run their scripts with it, not in a shell: a sandboxed command may not reach IroWell.)`]
    .filter(Boolean).join('\n\n');
  const turnItems = new Map(); // session -> items of its current turn
  const starting = new Map(), nonces = new Map(), closing = new Map(), children = new Map();
  // Subagent -> its session's thread: what a subagent leaves running carries its own thread's id, and can outlive
  // this runtime and this daemon, so the session's record has them too (`subagents`). Read at the first question.
  let roots = null;
  const adopt = r => { for (const id of r.subagents || []) roots.set(id, r.nativeSessionId); };
  function rootOf(id) {
    if (!roots) { roots = new Map(); for (const r of Object.values(records())) adopt(r); }
    return roots.get(id) || id;
  }
  // The name and folder of a thread that was a session here, or null.
  const labelOf = id => { const r = read(recordPath(id)); return r.managed ? { title: r.title, cwd: r.cwd } : null; };
  const dropped = new Map(); // (threads let go of without waiting for Codex to unload them: their leases go when it does)
  const requestKey = id => `${process.pid}:${id}`;
  let loginId = null, changingAccount = false, account = null, limits = null, gotLimits = null;
  const own = () => [...sessions.values()].filter(s => s.engine === 'codex');
  const leases = new Set();
  const leasePath = id => path.join(stateDir, `lease-${createHash('sha256').update(id).digest('hex')}`);
  function claim(id) {
    if (leases.has(id)) return;
    const file = leasePath(id);
    fs.mkdirSync(stateDir, { recursive: true });
    if (fs.existsSync(file)) {
      const owner = read(file);
      let running = false;
      if (owner.pid) try { process.kill(owner.pid, 0); running = true; } catch (e) { running = e.code !== 'ESRCH'; }
      if (running) throw new Error('Another IroWell runtime still owns this Codex conversation');
      fs.rmSync(file, { force: true });
    }
    try { fs.writeFileSync(file, JSON.stringify({ pid: rpc.proc.pid }), { flag: 'wx', mode: 0o600 }); }
    catch (e) { throw new Error(`Cannot open this conversation: ${reason(e)} (${file})`); }
    leases.add(id);
  }
  function unclaim(id) { if (leases.delete(id)) fs.rmSync(leasePath(id), { force: true }); }
  const find = id => own().find(s => s.nativeSessionId === id && !s.closed);
  const event = (s, e) => emit(s.id, { engine: 'codex', nativeSessionId: s.nativeSessionId, ...e });
  // Throws when the disk won't take it (nothing half-written stays).
  function write(s, extra = {}) {
    if (!s.nativeSessionId) return;
    fs.mkdirSync(recordsDir, { recursive: true });
    const file = recordPath(s.nativeSessionId), previous = read(file);
    const record = { ...previous, nativeSessionId: s.nativeSessionId, cwd: s.cwd, title: s.title, color: s.color, t: s.lastMsgAt || s.created || previous.t,
      ...(s.pending ? { model: s.modelChoice, effort: s.effortChoice, permissions: s.permissions, approvalsReviewer: s.approvalsReviewer, outbox: s.outbox } : {}), ...extra };
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (e) {
      try { fs.rmSync(tmp, { force: true }); } catch {}
      throw e;
    }
  }
  // The record is for a later start: a disk that won't take it (a full quota) never stops the conversation, which
  // goes on from memory. Said once, until a save goes through again (each one writes the whole record).
  function save(s, extra) {
    try { write(s, extra); s.unsaved = false; } catch (e) {
      if (s.unsaved) return;
      s.unsaved = true;
      console.error(new Date().toISOString(), `[${s.id}] cannot save the Codex session: ${reason(e)}`);
      event(s, { kind: 'error', text: `IroWell cannot save this session's queue and settings: ${reason(e)}. The session goes on; free some space, or they are lost if the server restarts.` });
    }
  }
  const state = (s, value) => { s.state = value; event(s, { kind: 'state', state: value }); };
  const queueChanged = s => { save(s); event(s, { kind: 'queue', items: s.outbox.filter(m => m.qid !== s.announced).map(m => ({ qid: m.qid, text: m.text, images: m.images.length })) }); };
  const requireSession = sid => {
    const s = sessions.get(sid);
    if (!s || s.engine !== 'codex' || s.closed) throw new Error('Codex session is not running');
    return s;
  };
  async function validatePermissions(s) {
    const [list, { requirements }] = await Promise.all([rpc.call('permissionProfile/list', { cwd: s.cwd }), rpc.call('configRequirements/read')]);
    if (s.permissions && !list.data.some(p => p.id === s.permissions && p.allowed !== false)) throw new Error('This permission profile is not available');
    if (s.approvalsReviewer && !['user', 'auto_review'].includes(s.approvalsReviewer)) throw new Error('Unknown approval reviewer');
    const selected = permissionSettings(s);
    if (selected?.approvalsReviewer && requirements?.allowedApprovalsReviewers && !requirements.allowedApprovalsReviewers.includes(selected.approvalsReviewer)) throw new Error('This approval reviewer is not allowed on this host');
    if (selected?.approvalPolicy && requirements?.allowedApprovalPolicies && !requirements.allowedApprovalPolicies.some(p => JSON.stringify(p) === JSON.stringify(selected.approvalPolicy))) throw new Error('This approval policy is not allowed on this host');
  }
  function create(args, sid = randomUUID().slice(0, 8)) {
    const s = { id: sid, engine: 'codex', nativeSessionId: args.nativeSessionId, cwd: args.cwd, title: args.title || args.text?.trim().slice(0, 60) || 'New session',
      modelChoice: args.model, effortChoice: args.effort, permissions: args.permissions, approvalsReviewer: args.approvalsReviewer,
      color: args.color, state: 'idle', created: Date.now(), pending: new Map(), tasks: new Map(), bash: new Map(), reports: [], outbox: args.outbox || [],
      items: new Map(), sent: new Set(args.sent || []), starting: true };
    s.done = new Promise(resolve => { s.finished = resolve; });
    sessions.set(sid, s);
    return s;
  }
  function effective(s, result) {
    s.nativeSessionId = result.thread.id;
    s.model = result.model;
    s.effort = result.reasoningEffort;
    s.cwd = result.cwd || result.thread.cwd || s.cwd;
    s.permissionLabel = result.activePermissionProfile?.title || result.activePermissionProfile?.id
      || (result.sandbox?.type === 'externalSandbox' ? 'External sandbox' : undefined);
    s.nativePermissions = result.activePermissionProfile?.id;
    s.approvalPolicy = result.approvalPolicy;
    s.effectiveReviewer = result.approvalsReviewer;
    s.historyMode = result.thread.historyMode;
    s.starting = false;
  }
  async function threadParams(args) {
    const { config } = await rpc.call('config/read', { cwd: args.cwd });
    const nativePermissionSettings = { permissions: nativePermissions(config) || ':workspace',
      approvalPolicy: config.approval_policy || 'on-request', approvalsReviewer: config.approvals_reviewer || 'user' };
    return { nativePermissionSettings, params: { cwd: args.cwd, config: { thread_unload_delay_secs: 0 }, ...(args.model ? { model: args.model } : {}),
      ...(args.permissions ? permissionSettings({ ...args, nativePermissionSettings }) : {}),
      developerInstructions: [config.developer_instructions, instructions()].filter(Boolean).join('\n\n') } };
  }
  async function open(args, sid, method = 'thread/start') {
    const cwd = resolveDir(args.cwd);
    if (!cwd) throw new Error(`Not a directory on this host: ${args.cwd}`);
    const { params, nativePermissionSettings } = await threadParams({ ...args, cwd });
    const s = create({ ...args, cwd }, sid);
    s.nativePermissionSettings = nativePermissionSettings;
    const loaded = leases.has(args.nativeSessionId); // (its row ended on an unknown result: this runtime still has the thread, see drain)
    try {
      if (method === 'thread/resume') claim(args.nativeSessionId);
      const result = await rpc.call(method, { ...params, ...(args.nativeSessionId ? { threadId: args.nativeSessionId, excludeTurns: true } : { serviceName: 'irowell', ...(skillsDir ? { dynamicTools: [SCRIPT_TOOL] } : {}) }),
        ...(method === 'thread/fork' ? { deferGoalContinuation: true } : {}), ...(args.at ? { lastTurnId: args.at } : {}) });
      // Notifications may arrive before the response: thread/started contains the identity.
      effective(s, result);
      if (!args.permissions) s.nativePermissionSettings = { permissions: s.nativePermissions, approvalPolicy: result.approvalPolicy, approvalsReviewer: result.approvalsReviewer };
      if (method !== 'thread/resume') claim(s.nativeSessionId);
      if (method === 'thread/start' && args.title) {
        await rpc.call('thread/name/set', { threadId: s.nativeSessionId, name: s.title }).catch(() => {}); // (save keeps it for IroWell)
      }
      addFolder(s.cwd);
      event(s, { kind: 'created', cwd: s.cwd, title: s.title, nonce: args.nonce, model: s.model, modelChoice: s.modelChoice, effort: s.effort, effortChoice: s.effortChoice,
        color: s.color, permissions: s.permissions, approvalsReviewer: s.approvalsReviewer, historyMode: s.historyMode, resumed: method !== 'thread/start', fromUi: true });
      save(s, { hidden: false, managed: true }); // (after 'created': what it may have to say needs the row)
      event(s, { kind: 'init', model: s.model, effort: s.effort, permissionLabel: s.permissionLabel,
        nativePermissions: s.nativePermissions || sandboxPermission[result.sandbox?.type], effectiveReviewer: s.effectiveReviewer, historyMode: s.historyMode });
      if (method !== 'thread/start') {
        const page = await history(s.nativeSessionId).catch(e => { event(s, { kind: 'error', text: e.message }); return { turns: [], cursor: null }; });
        s.finishedTurn ||= page.turns.findLast(t => t.status !== 'inProgress')?.id; // (what a side question is asked after, until a turn of this daemon's ends)
        s.answeredAt = (page.turns.findLast(t => t.completedAt)?.completedAt || 0) * 1000;
        event(s, { kind: 'codex_history', ...page });
        event(s, { kind: 'sys', subtype: method === 'thread/fork' ? 'branched' : 'resumed' });
        const last = page.turns.at(-1);
        if (method === 'thread/resume' && loaded && last?.status === 'inProgress' && !s.turnId && s.finishedTurn !== last.id) {
          s.turnId = last.id; turnItems.set(s.id, new Map((last.items || []).map(item => [item.id, item])));
          state(s, 'running');
        }
      }
      if (s.outbox.length) { s.recovering = true; queueChanged(s); }
      return s;
    } catch (e) {
      // A timed-out resume may have loaded the thread. Release its lease only after confirmed unload.
      s.starting = false;
      if (leases.has(s.nativeSessionId)) await release(s).catch(() => {});
      sessions.delete(s.id); s.finished(); throw e;
    }
  }
  // (a report of IroWell's, which Codex keeps as a message of yours: shown as what it is)
  function withNotes(item) {
    const notes = item.type === 'userMessage' ? notesOf(item.content.filter(x => x.type === 'text').map(x => x.text).join('\n')) : [];
    return notes.length ? { ...item, notes } : item;
  }
  async function history(threadId, cursor) {
    const mode = find(threadId)?.historyMode || (await rpc.call('thread/read', { threadId, includeTurns: false })).thread.historyMode;
    const noted = turns => turns.map(t => ({ ...t, items: t.items?.map(withNotes) }));
    if (mode === 'legacy') { const r = await rpc.call('thread/read', { threadId, includeTurns: true }); return { turns: noted(r.thread.turns), cursor: null, historyMode: mode }; }
    const page = await rpc.call('thread/turns/list', { threadId, limit: 30, sortDirection: 'desc', itemsView: 'full', ...(cursor ? { cursor } : {}) });
    return { turns: noted(page.data).reverse(), cursor: page.nextCursor || null, historyMode: mode };
  }
  async function resume(args, sid) {
    const id = args.nativeSessionId;
    const existing = find(id);
    if (existing) return { sid: existing.id, existing: true };
    const upstream = [...remote()].find(([, r]) => r.engine === 'codex' && r.nativeSessionId === id && !r.closed);
    if (upstream) return { sid: upstream[0], existing: true };
    if (starting.has(id)) return starting.get(id);
    const record = read(recordPath(id));
    if (roots) adopt(record); // (subagents another daemon's runtime started)
    if (!record?.managed && !args.confirmStopped) throw new Error('Confirm the original Codex client has stopped, or continue in a new branch.');
    const work = (async () => {
      const old = own().find(s => s.nativeSessionId === id && s.closed);
      if (old) await old.done;
      const s = await open({ ...record, ...args }, sid, 'thread/resume');
      return { sid: s.id };
    })();
    starting.set(id, work);
    try { return await work; } finally { starting.delete(id); }
  }
  // A conversation gone cold (see the daemon's coldContext): { idle, tokens }, or null. OpenAI keeps the cache half an
  // hour at least and longer when it can, so after an hour it may be gone, where Claude's is.
  function coldContext(s, text) {
    if (busy(s) || text.trim() === '/compact') return null;
    const idle = s.answeredAt ? Date.now() - s.answeredAt : 0, tokens = s.tokenUsage?.last?.totalTokens || 0;
    return idle >= COLD_MS && tokens >= COLD_TOKENS ? { idle, tokens } : null;
  }
  async function send(s, input) {
    if (changingAccount) throw new Error('Complete or cancel Codex sign-in before sending');
    if (s.detaching || s.runningCommand === 'clear') throw new Error('Wait for the session to finish closing');
    const qid = input.messageId || randomUUID();
    if (s.sent.has(qid)) return;
    const was = input.cold === 'ask' && coldContext(s, input.text);
    if (was) return { cold: was };
    s.sent.add(qid);
    s.recovering = false; // (a queue that was held goes on, in its order, with this message behind it)
    const images = (Array.isArray(input.images) ? input.images : []).filter(im =>
      /^image\/(png|jpeg|gif|webp)$/.test(im?.media_type) && typeof im.data === 'string' && im.data.length < 7_000_000).slice(0, 5);
    const compactFirst = input.cold === 'compact' && !busy(s); // (asked about just now: not held either)
    const canHold = !busy(s) && holdMs > 0 && !compactFirst;
    if (compactFirst) s.outbox.push({ qid: randomUUID(), text: '/compact', images: [] });
    const message = { qid, text: input.text, images, skills: input.skills || [], shown: shownOf(input.shown) };
    s.outbox.push(message);
    if (canHold) {
      announce(s, message);
      s.hold = setTimeout(() => { s.hold = null; void drain(s).catch(() => {}); }, holdMs);
      queueChanged(s);
      return;
    }
    if (s.hold) { clearTimeout(s.hold); s.hold = null; }
    queueChanged(s);
    await drain(s);
  }
  function announce(s, message) {
    state(s, 'running');
    s.turnStart = Date.now();
    s.announced = message.qid;
    const images = message.images.map(im => ({ media_type: im.media_type, ...saveMedia(im), placed: !!im.placed, label: im.label }));
    event(s, { kind: 'user_text', text: message.text, uuid: message.qid, images, shown: message.shown });
  }
  // The same for a report: a turn headed by its notes, as a Claude session's (the daemon's trigger()).
  function announceReport(s, message) {
    s.turnStart = Date.now();
    s.announced = message.qid;
    notesOf(message.text).forEach((note, i) => event(s, { kind: 'notify', ...note, uuid: message.qid, turn: !i }));
    state(s, 'running');
  }
  function report(s) { s.reportsHeld = false; void drain(s).catch(() => {}); }
  function retract(s, text) {
    if (!s.announced) return;
    event(s, { kind: 'unsent', uuid: s.announced, ...text });
    s.announced = null;
  }
  function bindTurn(s, id) {
    if (!id || !s.announced) return;
    event(s, { kind: 'codex_bind_turn', turnId: id, uuid: s.announced });
    s.announced = null;
  }
  async function drain(s) {
    if (s.closed || s.detaching || s.hold || s.starting || s.turnId || s.pending.size || s.recovering || s.releasing || s.runningCommand) return;
    // (what ended meanwhile is told after the messages you queued, all of it together)
    if (!s.outbox.length && (!s.reports.length || s.reportsHeld || changingAccount)) return;
    const reports = s.outbox.length ? null : s.reports.splice(0);
    const message = reports ? { qid: randomUUID(), text: reports.map(r => r.text).join('\n\n'), images: [] } : s.outbox[0];
    if (message.command) {
      s.outbox.shift();
      s.runningCommand = message.command.name;
      queueChanged(s);
      try { await runQueued(s, message.command); }
      catch (e) { event(s, { kind: 'error', text: `/${message.command.name}: ${e.message}` }); }
      finally { s.runningCommand = null; void drain(s).catch(() => {}); }
      return;
    }
    s.starting = true;
    let dispatched = false;
    try {
      const input = [{ type: 'text', text: message.text }];
      for (const { name, path } of message.skills || []) input.push({ type: 'skill', name, path });
      for (const im of message.images) {
        if (!/^image\/(png|jpeg|gif|webp)$/.test(im.media_type) || typeof im.data !== 'string') throw new Error('Unsupported image');
        const bytes = Buffer.from(im.data, 'base64');
        const file = path.join(stateDir, 'images', createHash('sha256').update(bytes).digest('hex') + '.' + im.media_type.slice(6));
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, bytes, { mode: 0o600 });
        input.push({ type: 'localImage', path: file });
      }
      if (reports) announceReport(s, message);
      else if (!s.announced) announce(s, message);
      s.lastMsgAt = Date.now();
      const params = { threadId: s.nativeSessionId, input, clientUserMessageId: message.qid,
        ...permissionSettings(s), model: s.modelChoice || s.model };
      // (always Codex's default mode: plan mode is not offered, and a thread may have been left in it by another client)
      params.collaborationMode = { mode: 'default', settings: { model: s.modelChoice || s.model, reasoning_effort: s.effortChoice || s.effort || null, developer_instructions: null } };
      // /compact: Codex's own summary of the conversation so far, in place of a turn of the model's.
      const compact = s.compacting = message.text.trim() === '/compact' && input.length === 1;
      // What IroWell has to tell Codex with this message (a map replaces the last turn's: none of it is said twice).
      if (!compact) {
        const notes = { ...turnNotes(s), ...(reports ? { 'irowell:report': 'This message was not written by the user: IroWell reports that something this session left running in the background has ended. Go on from it as the work needs; with nothing to do, say so in a line.' } : {}), ...(s.notes?.length ? { 'irowell:workplace': s.notes.join('\n\n') } : {}) };
        s.notes = []; s.workplaceAsked?.clear();
        params.additionalContext = Object.fromEntries(Object.entries(notes).filter(([, text]) => text).map(([name, value]) => [name, { kind: 'application', value }]));
      }
      // Remove only after dispatch. An unknown result is never retried automatically.
      const began = compact && new Promise(resolve => { s.onTurnStarted = resolve; });
      const response = compact ? rpc.request('thread/compact/start', { threadId: s.nativeSessionId }) : rpc.request('turn/start', params);
      dispatched = true;
      if (!reports) { s.outbox.shift(); queueChanged(s); }
      const { turn } = await response; // (a compaction answers with none: its turn is told as it starts)
      // (which is a moment after the answer: a message sent in between would be lost, so the next one waits for it)
      if (compact) await Promise.race([began, new Promise(resolve => { setTimeout(resolve, 10000).unref(); })]);
      if (s.announced === message.qid) bindTurn(s, turn?.id);
      if (turn && s.finishedTurn !== turn.id) s.turnId = turn.id;
      for (const r of reports || []) r.done();
    } catch (e) {
      if (s.closed) throw e; // (the runtime stopped: its 'exit' has ended the session)
      if (dispatched && s.announced !== message.qid) return; // (its turn has started: only the answer to the request is missing)
      if (dispatched && e.code == null) { // no answer: whether Codex took it is not known, so the session shows as ended
        lost(s, e.message);
        throw e;
      }
      if (reports) { // (it did not start: told again once a turn has ended)
        retract(s);
        s.reports.unshift(...reports); s.reportsHeld = true;
        state(s, 'idle');
        event(s, { kind: 'error', text: `Codex was not told that a background job has ended: ${reason(e)}. It is told after the next turn.` });
        return;
      }
      // It did not start: it waits at the head of the queue, until the next message or its own Send now.
      retract(s);
      if (dispatched) s.outbox.unshift(message);
      s.recovering = true;
      queueChanged(s); state(s, 'idle');
      event(s, { kind: 'error', text: `Not sent: ${reason(e)}. The message is kept in the queue.` });
    } finally {
      s.starting = false;
      if (!s.recovering && !s.turnId) void drain(s).catch(() => {});
    }
  }
  function sessionChoices(s) {
    return { model: s.modelChoice, effort: s.effortChoice,
      permissions: s.permissions, approvalsReviewer: s.approvalsReviewer };
  }
  async function runQueued(s, command) {
    if (command.name === 'branch') {
      const { sid } = await handlers.branch(null, { sid: s.id, title: command.args, at: s.finishedTurn });
      partial(s.id, { op: 'branched', to: sid });
      return;
    }
    if (command.name === 'detach') return handlers.close(null, { sid: s.id });

    const first = s.outbox.findIndex(message => !message.command);
    const next = first >= 0 ? await open({ cwd: s.cwd, title: s.title, ...sessionChoices(s) }) : null;
    if (next) next.runningCommand = 'clear';
    let messages;
    try { messages = await close(s, { unload: false }); }
    catch (e) {
      if (next) await handlers.archive(null, { sid: next.id }).catch(() => {});
      throw e;
    }
    if (next) {
      next.outbox = (messages || s.outbox).slice(first);
      for (const message of next.outbox) next.sent.add(message.qid);
      next.runningCommand = null;
      queueChanged(next);
    }
    partial(s.id, { op: 'cleared', next: next?.id || null });
    await handlers.archive(null, { sid: s.id });
    if (next) void drain(next).catch(() => {});
  }
  // The next prompt, as Codex itself guesses it after a turn: the input's grey suggestion, as a Claude session's
  // (there a small model's guess, predictNext). A Codex without predictions gives none.
  function predict(s, turnId) {
    if (!suggests() || s.outbox.length) return;
    rpc.call('thread/prediction/request', { threadId: s.nativeSessionId, sourceTurnId: turnId }).catch(() => {});
  }
  // A question about the conversation that leaves it as it is (/btw): Codex's model answers from the thread's
  // context, while a turn runs too, and nothing of it is added to the thread.
  async function sample(s, prompt) {
    if (!s || s.closed || !s.nativeSessionId) throw new Error('Reattach this conversation to ask about it');
    const turn = s.turnId || s.finishedTurn;
    if (!turn) throw new Error('/btw needs a conversation to ask about: send a message first');
    const r = await rpc.call('thread/sample', { threadId: s.nativeSessionId, expectedTurnId: turn, prompt, allowInProgressTurn: true }, 180000);
    if (!r.text) throw new Error('Codex gave no answer to the side question');
    return r.text;
  }
  // The session's managed background terminals, as the Tasks tab lists a Claude session's background tasks.
  async function tasksOf(s) {
    const r = await rpc.call('thread/backgroundTerminals/list', { threadId: s.nativeSessionId });
    s.tasks = new Map(r.data.map(t => [t.itemId, { id: t.itemId, description: t.command, status: 'running', type: 'local_bash', background: true }]));
    return [...s.tasks.values()];
  }
  // Told to the page when they may have changed: a command has ended (it may have left one running), a turn has, one was stopped.
  async function showTasks(s) {
    if (s.closed) return;
    const had = s.tasks.size;
    try { const tasks = await tasksOf(s); if (tasks.length || had) partial(s.id, { op: 'tasks', tasks, procs: procsOf(s) }); } catch {}
  }
  // A command or an edit of the session's own (not a subagent's) is done: what there is to say about it goes with the next turn.
  function ran(s, p) {
    const item = p.item, sub = p.threadId !== s.nativeSessionId;
    if (item.type === 'commandExecution') void showTasks(s);
    const inputs = item.type === 'commandExecution' ? [{ tool_name: 'Bash', cwd: item.cwd, tool_input: { command: item.command } }]
      : item.type === 'fileChange' ? (item.changes || []).map(c => ({ tool_name: 'Write', cwd: s.cwd, tool_input: { file_path: c.path } })) : [];
    for (const input of inputs) {
      const text = toolRan(s, { ...input, ...(sub ? { agent_id: p.threadId } : {}) });
      if (text) (s.notes ||= []).push(text);
    }
  }
  function clearApprovals(s) {
    for (const rid of s.pending.keys()) event(s, { kind: 'codex_approval_done', rid });
    s.pending.clear();
    turnItems.delete(s.id);
  }
  rpc.on('notification', ({ method, params: p }) => {
    if (method === 'account/login/completed') { loginId = null; changingAccount = false; partial('', { op: 'codex-login', ...p }); return; }
    if (method === 'account/updated') { account = limits = null; partial('', { op: 'codex-account' }); return; }
    if (method === 'account/rateLimits/updated') { limits = p; gotLimits?.({ windows: windowsOf(p) }); return; }
    if (method === 'thread/started' && p.thread.parentThreadId) {
      const root = children.get(p.thread.parentThreadId) || p.thread.parentThreadId, s = find(root);
      children.set(p.thread.id, root);
      rootOf(root); roots.set(p.thread.id, root);
      if (s) save(s, { subagents: [...(read(recordPath(root)).subagents || []), p.thread.id].slice(-200) });
      return;
    }
    if (method === 'thread/closed') { closing.get(p.threadId)?.(); dropped.get(p.threadId)?.(); children.delete(p.threadId); return; }
    const child = children.get(p.threadId);
    const s = find(child || p.threadId);
    if (!s) return;
    if (child) {
      if (method.startsWith('turn/') || method === 'thread/tokenUsage/updated') return;
      p = { ...p, nativeTurnId: p.turnId, turnId: s.turnId, sourceThreadId: p.threadId };
    }
    if (method === 'turn/started') { bindTurn(s, p.turn.id); s.turnId = p.turn.id; s.onTurnStarted?.(); turnItems.set(s.id, new Map((p.turn.items || []).map(item => [item.id, item]))); state(s, 'running'); }
    else if (method === 'turn/completed') {
      s.turnId = null; s.finishedTurn = p.turn.id; s.answeredAt = Date.now(); s.onStopped?.();
      const items = new Map(turnItems.get(s.id));
      clearApprovals(s);
      for (const item of p.turn.items || []) items.set(item.id, withNotes(item));
      const summary = codexTurnItems([...items.values()], { outputs: false });
      event(s, { kind: 'codex_turn', turn: p.turn, summary });
      state(s, 'idle'); save(s);
      s.reportsHeld = false;
      void showTasks(s);
      if (p.turn.status === 'completed' && !s.compacting) predict(s, p.turn.id);
      void drain(s).catch(() => {});
    } else if (method === 'item/started' || method === 'item/completed') {
      p.item = withNotes(p.item);
      if (p.item.type === 'commandExecution') commandRan(s, p.item, method === 'item/completed');
      s.items.set(p.item.id, p.item);
      event(s, { kind: 'codex_item', item: p.item, turnId: p.turnId, sourceThreadId: p.sourceThreadId, completed: method === 'item/completed' });
      if (!child && (method === 'item/completed' || p.item.type === 'userMessage')) turnItems.get(s.id)?.set(p.item.id, p.item);
      if (method === 'item/completed') ran(s, p);
    } else if (method.startsWith('item/') && /delta$/i.test(method)) {
      const item = s.items.get(p.itemId);
      if (item) {
        const key = method.includes('outputDelta') ? 'aggregatedOutput' : 'text';
        s.items.set(p.itemId, { ...item, [key]: (item[key] || '') + (p.delta || '') });
      }
      event(s, { kind: 'codex_delta', itemId: p.itemId, turnId: p.turnId, delta: p.delta || '', method });
    } else if (method === 'item/fileChange/patchUpdated') {
      const item = { ...s.items.get(p.itemId), id: p.itemId, type: 'fileChange', changes: p.changes };
      s.items.set(item.id, item); event(s, { kind: 'codex_item', item, turnId: p.turnId });
    } else if (method === 'item/mcpToolCall/progress') event(s, { kind: 'codex_progress', itemId: p.itemId, turnId: p.turnId, message: p.message });
    else if (method === 'turn/diff/updated') event(s, { kind: 'codex_diff', ...p });
    else if (method === 'thread/tokenUsage/updated') { s.tokenUsage = p.tokenUsage; event(s, { kind: 'stats', ...stats(s) }); } // (the page's context meter, as a Claude session's stats)
    else if (method === 'thread/prediction/updated') {
      const text = p.result?.type === 'completed' ? (p.result.text || '').trim().split('\n')[0] : '';
      if (text && p.sourceTurnId === s.finishedTurn && s.state === 'idle' && !s.outbox.length) event(s, { kind: 'suggest', text: text.slice(0, 200) }); // (else: the user moved on)
    } else if (method === 'serverRequest/resolved') {
      const rid = requestKey(p.requestId);
      if (!s.pending.delete(rid)) return;
      event(s, { kind: 'codex_approval_done', rid });
      if (!s.pending.size) state(s, s.turnId ? 'running' : 'idle');
    } else if (method === 'error') event(s, { kind: 'error', text: p.error?.message || 'Codex reported an error' });
  });
  rpc.on('request', ({ id, method, params }) => {
    const s = find(children.get(params.threadId) || params.threadId);
    if (method === 'item/tool/call') { // (the thread it comes from is the session the script is run for, as a command of that thread's)
      const say = (text, success) => rpc.answer(id, { contentItems: [{ type: 'inputText', text }], success });
      const file = params.tool === SCRIPT_TOOL.name && skillsDir && SCRIPTS[params.arguments?.script];
      if (!s || !file) return void say(s ? `No IroWell script ${JSON.stringify(params.arguments?.script)}: one of ${Object.keys(SCRIPTS).join(', ')}` : 'This conversation is not open in IroWell', false);
      const args = Array.isArray(params.arguments.args) ? params.arguments.args.map(String) : [];
      execFile(process.execPath, [path.join(skillsDir, file), ...args], { cwd: s.cwd, timeout: 60000, maxBuffer: 2 << 20, env: { ...process.env, CODEX_THREAD_ID: params.threadId, CLAUDE_CODE_SESSION_ID: '' } },
        (e, out, err) => say([out, err].map(x => String(x || '').trim()).filter(Boolean).join('\n') || (e ? e.message : '(done)'), !e));
      return;
    }
    if (!s || !approvals.has(method)) { rpc.reject(id, 'IroWell does not support this request'); return; }
    const rid = requestKey(id);
    s.pending.set(rid, { id, method, params });
    event(s, { kind: 'codex_approval', rid, method, params: children.has(params.threadId) ? { ...params, nativeTurnId: params.turnId, turnId: s.turnId } : params });
    if (params.isBlocking !== false) state(s, 'waiting');
  });
  // Ends a session whose conversation can't go on as it is: its row shows it, with Reattach.
  function lost(s, why) {
    clearTimeout(s.hold); s.hold = null;
    retract(s);
    clearApprovals(s); s.turnId = null; s.onStopped?.();
    event(s, { kind: 'error', text: `${why}. Reattach to read the saved conversation; no input was resent.` });
    state(s, 'ended'); s.closed = true; s.finished(); save(s);
    over(s);
  }
  // (what only a running session needs)
  function over(s) { clearTimeout(s.reportTimer); s.reports = []; s.bash.clear(); }
  rpc.on('exit', why => {
    changingAccount = false; loginId = null;
    children.clear();
    for (const id of [...leases]) unclaim(id);
    for (const done of [...closing.values(), ...dropped.values()]) done();
    closing.clear(); dropped.clear();
    for (const s of own().filter(s => !s.closed)) { lost(s, why); ended(s); }
  });
  async function drop(s) {
    const id = s.nativeSessionId;
    clearApprovals(s);
    if (leases.has(id)) dropped.set(id, () => { dropped.delete(id); unclaim(id); });
    const r = await rpc.call('thread/unsubscribe', { threadId: id });
    if (r.status === 'notLoaded') dropped.get(id)?.();
  }
  async function release(s) {
    if (s.turnId || s.pending.size || s.starting || (!s.detaching && s.outbox.length) || s.releasing) return false;
    s.releasing = true;
    let timer;
    try {
      // Descendants and managed terminals must finish before the old writer can be released.
      const terminals = await rpc.call('thread/backgroundTerminals/list', { threadId: s.nativeSessionId });
      const descendants = await rpc.call('thread/list', { ancestorThreadId: s.nativeSessionId, limit: 100 });
      if (terminals.data.length || terminals.nextCursor || descendants.nextCursor || descendants.data.some(t => t.status?.type === 'active')) return false;
      const unloaded = new Promise(resolve => {
        closing.set(s.nativeSessionId, () => resolve(true));
        timer = setTimeout(() => resolve(false), 15000);
      });
      const r = await rpc.call('thread/unsubscribe', { threadId: s.nativeSessionId });
      const ok = r.status === 'notLoaded' || await unloaded;
      if (!ok) await rpc.call('thread/resume', { threadId: s.nativeSessionId, excludeTurns: true });
      else unclaim(s.nativeSessionId);
      return ok;
    } finally { clearTimeout(timer); closing.delete(s.nativeSessionId); s.releasing = false; }
  }
  // Ends the session here. unload: wait until Codex has unloaded the thread (another runtime may take it over next);
  // without, it is only unsubscribed (archived: nobody takes it over), as Codex unloads an idle thread only about a
  // minute after its last subscriber leaves, and its lease goes then.
  async function close(s, { unload = true } = {}) {
    if (s.detaching) throw new Error('This session is already detaching');
    s.detaching = true;
    let timer;
    try {
      if (s.turnId) {
        const stopped = new Promise((resolve, reject) => {
          s.onStopped = resolve;
          timer = setTimeout(() => reject(new Error('Codex is still stopping; try detaching again after the turn ends')), 10000);
        });
        await Promise.all([rpc.call('turn/interrupt', { threadId: s.nativeSessionId, turnId: s.turnId }), stopped]);
      }
      if (s.closed) return;
      await rpc.call('thread/backgroundTerminals/clean', { threadId: s.nativeSessionId });
      if (!unload) await drop(s);
      else if (!await release(s)) throw new Error('Codex still has background work; the session remains attached.');
      clearTimeout(s.hold); s.hold = null;
      retract(s);
      const messages = s.outbox;
      s.outbox = []; queueChanged(s);
      s.closed = true; state(s, 'ended'); s.finished(); event(s, { kind: 'closed' });
      over(s); ended(s);
      return messages;
    } finally {
      clearTimeout(timer); delete s.onStopped; s.detaching = false;
      if (!s.closed) void drain(s).catch(() => {});
    }
  }
  function approve(s, { rid, result, allow, answers, by }) {
    const p = s.pending.get(rid);
    if (!p) throw new Error('This request has already been answered or expired');
    if (!result && typeof allow === 'boolean') {
      if (p.method === 'item/tool/requestUserInput' && !p.params.questions.some(q => q.isSecret)) {
        result = { answers: Object.fromEntries(p.params.questions.filter(q => allow && Object.hasOwn(answers || {}, q.question))
          .map(q => [q.id, { answers: [answers[q.question]] }])) };
      } else if (p.method === 'item/permissions/requestApproval') {
        result = { scope: 'turn', permissions: allow ? p.params.permissions : {} };
      } else if (p.method.endsWith('Execution/requestApproval') || p.method.endsWith('Change/requestApproval')) {
        const offered = p.params.availableDecisions || ['accept', 'decline', 'cancel'];
        result = { decision: allow ? 'accept' : offered.includes('decline') ? 'decline' : 'cancel' };
      }
    }
    if (p.method.endsWith('Execution/requestApproval') || p.method.endsWith('Change/requestApproval')) {
      const choices = p.params.availableDecisions || ['accept', 'acceptForSession', 'decline', 'cancel'];
      if (!choices.some(x => JSON.stringify(x) === JSON.stringify(result?.decision))) throw new Error('That decision was not offered by Codex');
    } else if (p.method === 'item/permissions/requestApproval') {
      // UI offers the requested grant as a whole, or an empty grant. Never accepts invented permissions.
      if (!result || !['turn', 'session'].includes(result.scope) || ![JSON.stringify({}), JSON.stringify(p.params.permissions)].includes(JSON.stringify(result.permissions))) throw new Error('Invalid permission grant');
    } else if (p.method === 'item/tool/requestUserInput' && (!result?.answers || typeof result.answers !== 'object')) throw new Error('Answers are required');
    else if (p.method === 'mcpServer/elicitation/request' && !['accept', 'decline', 'cancel'].includes(result?.action)) throw new Error('Invalid form response');
    rpc.answer(p.id, result);
    s.pending.delete(rid);
    const answered = p.method === 'item/tool/requestUserInput' && Object.keys(result.answers).length > 0;
    const accepted = answered || result.decision === 'accept' || result.decision === 'acceptForSession'
      || result.action === 'accept' || Object.keys(result.permissions || {}).length > 0;
    event(s, { kind: 'codex_approval_done', rid, cancelled: false, allow: !!accepted, by, answers });
    if (!s.pending.size) state(s, s.turnId ? 'running' : 'idle');
  }
  const handlers = {
    async new(_c, args) {
      if (changingAccount) throw new Error('Complete or cancel Codex sign-in before starting a conversation');
      if (!args.blank && !args.text?.trim()) throw new Error('First message is empty');
      if (args.nonce && nonces.has(args.nonce)) return nonces.get(args.nonce);
      const title = typeof args.title === 'string' ? args.title.trim() : '';
      const work = (async () => { const s = await open({ ...args, title }); if (!args.blank) await send(s, args).catch(() => {}); return { sid: s.id }; })();
      if (args.nonce) nonces.set(args.nonce, work);
      return work;
    },
    resume: (_c, args) => resume(args),
    codexContextList: (c, args) => handlers.history(c, { all: true, cursor: args.cursor }),
    async codexContextTurns(_c, { nativeSessionId, cursor }) {
      const page = await history(nativeSessionId, cursor);
      return { cursor: page.cursor, turns: page.turns.map(turn => {
        const { prompt, replies, tools, reports } = codexTurnItems(turn.items);
        return { at: turn.startedAt ? turn.startedAt * 1000 : 0, prompt: prompt || reports.map(title => `(report: ${title})`).join('\n'), items: [
          ...replies.map(reply => ({ kind: 'text', text: reply.text })),
          ...tools.map(tool => ({ ...tool, kind: 'tool' })),
        ] };
      }) };
    },
    transcript: (_c, args) => history(args.nativeSessionId, args.cursor),
    async history(_c, args) {
      const result = await rpc.call('thread/list', { cwd: args.cwd, cursor: args.cursor, limit: 50, sourceKinds: ['cli', 'vscode', 'appServer', ...(args.all ? ['exec', 'unknown'] : [])] });
      const saved = records();
      return { data: result.data.filter(t => t.id && !t.parentThreadId).map(t => ({ engine: 'codex', nativeSessionId: t.id, title: t.name || saved[t.id]?.title || t.preview || 'Codex session', cwd: t.cwd,
        lastModified: t.updatedAt * 1000, fromUi: !!saved[t.id]?.managed, source: 'Codex', openAs: find(t.id)?.id, historyMode: t.historyMode })), nextCursor: result.nextCursor };
    },
    send: (_c, args) => send(requireSession(args.sid), args),
    async queue(_c, args) {
      const s = requireSession(args.sid);
      if (s.detaching || s.runningCommand === 'clear') throw new Error('Wait for the session to finish closing');
      if (args.op === 'add') {
        const command = queuedSessionCommand(args.text);
        if (!command) throw new Error('That command can\'t be queued');
        if (args.ifBusy && !busy(s)) return { runNow: true };
        s.outbox.push({ qid: randomUUID(), text: args.text.trim(), images: [], command });
        queueChanged(s);
        void drain(s).catch(() => {});
        return;
      }
      const i = s.outbox.findIndex(m => m.qid === args.qid && m.qid !== s.announced);
      if (i < 0) throw new Error('That message is no longer queued');
      const [m] = s.outbox.splice(i, 1);
      if (!s.outbox.length) s.recovering = false;
      if (args.op === 'remove') { queueChanged(s); return { ...m, parts: [m] }; }
      s.outbox.unshift(m); s.recovering = false; queueChanged(s);
      if (s.turnId) await rpc.call('turn/interrupt', { threadId: s.nativeSessionId, turnId: s.turnId });
      else await drain(s);
    },
    approve: (_c, args) => approve(requireSession(args.sid), args),
    interrupt(_c, args) {
      const s = requireSession(args.sid);
      if (s.hold) {
        clearTimeout(s.hold); s.hold = null;
        if (!args.reclaim) return drain(s);
        const message = s.outbox.shift();
        retract(s);
        s.turnStart = null;
        queueChanged(s); state(s, 'idle');
        void drain(s).catch(() => {});
        return { unsent: { ...message, parts: [message] } };
      }
      if (s.turnId) return rpc.call('turn/interrupt', { threadId: s.nativeSessionId, turnId: s.turnId });
    },
    async branch(_c, args) {
      const src = sessions.get(args.sid);
      const nativeSessionId = src?.nativeSessionId || args.nativeSessionId;
      if (!nativeSessionId) throw new Error('Nothing to branch yet: send a message first');
      const record = src ? null : read(recordPath(nativeSessionId));
      const choices = src ? sessionChoices(src) : { model: record.model, effort: record.effort,
        permissions: record.permissions, approvalsReviewer: record.approvalsReviewer };
      const title = typeof args.title === 'string' ? args.title.trim().slice(0, 120) : '';
      const s = await open({ ...args, ...choices, nativeSessionId, cwd: src?.cwd || args.cwd,
        title: title || `${src?.title || args.sourceTitle || record?.title || 'Session'} (branch)` }, undefined, 'thread/fork');
      return { sid: s.id };
    },
    async rewind(_c, args) {
      const s = requireSession(args.sid);
      if (busy(s)) throw new Error('Finish or interrupt the current turn and remove queued messages before reverting');
      if (s.historyMode !== 'paginated') throw new Error('Conversation revert requires paginated Codex history');
      if (!args.confirmConversationOnly) throw new Error('Reverting conversation history does not restore files');
      await rpc.call('thread/revert', { threadId: s.nativeSessionId, beforeTurnId: args.turnId });
      const page = await history(s.nativeSessionId);
      s.finishedTurn = page.turns.at(-1)?.id;
      s.answeredAt = 0; // (how long the conversation is now, Codex tells only after its next turn)
      resetEvents(s.id); s.items.clear();
      event(s, { kind: 'codex_reset', ...page });
      return { text: args.text || '' };
    },
    async setModel(_c, { sid, model }) {
      const s = requireSession(sid); s.modelChoice = model || undefined; s.effortChoice = undefined; save(s);
      event(s, { kind: 'meta', model: s.modelChoice || '', effort: '' }); return { nextTurn: true };
    },
    setEffort(_c, { sid, effort }) { const s = requireSession(sid); s.effortChoice = effort || undefined; save(s); event(s, { kind: 'meta', effort }); },
    async setPermissions(_c, { sid, permissions, approvalsReviewer }) {
      const s = requireSession(sid);
      await validatePermissions({ ...s, permissions, approvalsReviewer });
      s.permissions = permissions; s.approvalsReviewer = approvalsReviewer || null; save(s); event(s, { kind: 'meta', permissions, approvalsReviewer: s.approvalsReviewer });
    },
    async models() { const r = await rpc.call('model/list'); return r.data.map(m => ({ ...m, value: m.model, resolvedModel: m.model })); },
    async engineOptions(_c, { cwd } = {}) {
      const [config, permissions, skills, requirements] = await Promise.all([
        rpc.call('config/read', { cwd }), rpc.call('permissionProfile/list', { cwd }), rpc.call('skills/list', { cwds: cwd ? [cwd] : [] }), rpc.call('configRequirements/read')]);
      const keys = ['model', 'model_reasoning_effort', 'model_provider', 'default_permissions', 'sandbox_mode', 'approval_policy', 'approvals_reviewer'];
      return { model: config.config.model, effort: config.config.model_reasoning_effort, provider: providerInfo(config.config), permissions: permissions.data, defaultPermissions: nativePermissions(config.config),
        sources: Object.fromEntries(keys.map(key => [key, config.origins?.[key]?.name || null])),
        approvalPolicy: config.config.approval_policy, approvalsReviewer: config.config.approvals_reviewer, skills: skills.data, requirements: requirements.requirements };
    },
    async engineSkills(_c, { cwd, forceReload = false }) {
      return rpc.call('skills/list', { cwds: [resolveDir(cwd)], forceReload });
    },
    async engineEnvironment(_c, { cwd, sid } = {}) {
      const s = sessions.get(sid);
      const threadId = s?.engine === 'codex' && !s.closed ? s.nativeSessionId : undefined;
      const mcp = [];
      let cursor;
      do {
        const page = await rpc.call('mcpServerStatus/list', { threadId, cursor, limit: 100, detail: 'toolsAndAuthOnly' });
        mcp.push(...page.data.map(p => ({ name: p.name, runtimeStatus: p.runtimeStatus, authStatus: p.authStatus })));
        cursor = page.nextCursor;
      } while (cursor);
      return { mcp, threadId };
    },
    async engineAccount(_c, { cwd } = {}) {
      const [result, { config }] = await Promise.all([rpc.call('account/read'), rpc.call('config/read', { cwd })]);
      const provider = providerInfo(config);
      account = result.account;
      // (asked whatever the provider: a provider defined in config.toml may still run on the host's ChatGPT login,
      // e.g. a local proxy, and account/read then says no account; without a ChatGPT login Codex answers an error)
      limits = await rpc.call('account/rateLimits/read').catch(() => null);
      return { account, limits, provider, requiresOpenaiAuth: result.requiresOpenaiAuth, home, ...installation.status() };
    },
    codexImage(_c, { path: file }) {
      const mime = { '.png': 'image/png', '.jpeg': 'image/jpeg', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' }[path.extname(file).toLowerCase()];
      if (!mime || fs.statSync(file).size > 10 * 1024 * 1024) throw new Error('Image preview unavailable');
      return { media_type: mime, data: fs.readFileSync(file).toString('base64') };
    },
    async codexInfo() { await installation.check().catch(() => {}); return { ...installation.status(), home }; }, // (the version of the user's own Codex, asked)
    codexInstall() {
      void installation.install().then(() => partial('', { op: 'codex-install', ...installation.status() }), () => partial('', { op: 'codex-install', ...installation.status() }));
      return installation.status();
    },
    async authLogin(_c, args) {
      if (own().some(s => !s.closed && busy(s)) || [...remote()].some(([, r]) => r.engine === 'codex' && !r.closed)) throw new Error('Wait for Codex work and upgrades to finish before changing the shared login');
      const p = args.apiKey ? { type: 'apiKey', apiKey: args.apiKey } : { type: args.device ? 'chatgptDeviceCode' : 'chatgpt' };
      if (changingAccount) throw new Error('A Codex login is already in progress');
      changingAccount = true;
      try {
        const r = await rpc.call('account/login/start', p);
        if (changingAccount) { loginId = r.loginId || null; changingAccount = !!loginId; }
        return r;
      } catch (e) { changingAccount = false; throw e; }
    },
    async authCancel() { if (loginId) await rpc.call('account/login/cancel', { loginId }); loginId = null; changingAccount = false; },
    async authLogout() {
      if (own().some(s => !s.closed && busy(s)) || [...remote()].some(([, r]) => r.engine === 'codex' && !r.closed)) throw new Error('Wait for Codex work and upgrades to finish before signing out');
      if (changingAccount) throw new Error('Complete or cancel Codex sign-in first');
      changingAccount = true;
      try { await rpc.call('account/logout'); account = limits = null; } finally { changingAccount = false; }
    },
    async status(_c, { sid }) {
      const s = requireSession(sid);
      const [a, mcp] = await Promise.all([rpc.call('account/read'), rpc.call('mcpServerStatus/list')]);
      return { ...stats(s), state: s.state, account: a.account, mcp: mcp.data, host: os.hostname() };
    },
    stats: (_c, { sid }) => stats(requireSession(sid)),
    async activity(_c, { sid }) {
      const s = requireSession(sid);
      return { state: s.state, turnStart: s.turnStart, tasks: await tasksOf(s), procs: procsOf(s) };
    },
    // (the page's own commands aside: what a Codex session takes as a message)
    commands: () => [{ name: 'compact', description: 'Summarize the conversation so far, to free its context window' }],
    // A managed background terminal of the session, stopped (the Tasks tab).
    async stopTask(_c, { sid, taskId }) {
      const s = requireSession(sid), r = await rpc.call('thread/backgroundTerminals/list', { threadId: s.nativeSessionId });
      const t = r.data.find(t => t.itemId === taskId);
      if (!t) throw new Error('That task is no longer running');
      await rpc.call('thread/backgroundTerminals/terminate', { threadId: s.nativeSessionId, processId: t.processId });
      void showTasks(s);
    },
    // /usage: the plan's limits, and what this conversation used (its subagents' too), as every engine's (daemon.mjs).
    async usage(_c, { sid }) {
      const s = requireSession(sid), id = s.nativeSessionId;
      const [a, rates, models] = await Promise.all([rpc.call('account/read'), rpc.call('account/rateLimits/read').catch(() => null),
        codexModelUsage(home, [id, ...(read(recordPath(id)).subagents || [])])]);
      // (no rollout to read yet, or not where it is looked for: the totals Codex told, with no price)
      const t = s.tokenUsage?.total;
      if (!models.length && t) models.push({ model: s.modelChoice || s.model || '', input: t.inputTokens - (t.cachedInputTokens || 0), cache: t.cachedInputTokens || 0, output: t.outputTokens, cost: null });
      const plan = a.account?.planType;
      return { plan: plan ? `ChatGPT ${plan[0].toUpperCase()}${plan.slice(1)}` : '', windows: windowsOf(rates, true), models };
    },
    // The context window as the page's panel draws it (Claude's getContextUsage): Codex tells what the last request took.
    context(_c, { sid }) {
      const s = requireSession(sid), u = s.tokenUsage?.last, max = s.tokenUsage?.modelContextWindow;
      if (!u || !max) throw new Error('Codex has not reported this conversation\'s context usage yet: it does after a turn');
      const cached = u.cachedInputTokens || 0, reasoning = u.reasoningOutputTokens || 0;
      const part = (name, tokens, color) => ({ name, tokens: Math.max(0, tokens), color, kind: 'used' });
      return { totalTokens: u.totalTokens, maxTokens: max, percentage: u.totalTokens / max * 100, model: s.modelChoice || s.model || '',
        categories: [part('Input, cached', cached, 'blue'), part('Input, new', (u.inputTokens || 0) - cached, 'cyan'), part('Reasoning', reasoning, 'purple'),
          part('Output', (u.outputTokens || 0) - reasoning, 'claude'), { name: 'Free space', tokens: Math.max(0, max - u.totalTokens), kind: 'free' }] };
    },
    async rename(_c, args) {
      const s = sessions.get(args.sid) || { ...read(recordPath(args.nativeSessionId)), nativeSessionId: args.nativeSessionId, id: args.sid };
      s.title = String(args.title).trim().slice(0, 120);
      await rpc.call('thread/name/set', { threadId: s.nativeSessionId, name: s.title }); save(s); event(s, { kind: 'meta', title: s.title });
    },
    setColor(_c, args) {
      const s = sessions.get(args.sid) || { ...read(recordPath(args.nativeSessionId)), nativeSessionId: args.nativeSessionId, id: args.sid };
      s.color = args.color || null; save(s); event(s, { kind: 'meta', color: s.color });
    },
    async close(_c, { sid, reclaim }) {
      const messages = await close(requireSession(sid));
      const parts = (messages || []).filter(message => !message.command);
      if (!parts.length) return;
      const text = parts.map(message => message.text).join('\n\n');
      const skills = parts.flatMap(message => message.skills || []);
      const unsent = { text, parts, skills };
      if (reclaim) return { unsent };
      partial(sid, { op: 'unsent-input', ...unsent });
    },
    async archive(_c, args) {
      const s = sessions.get(args.sid) || { ...read(recordPath(args.nativeSessionId)), id: args.sid, nativeSessionId: args.nativeSessionId };
      if (s.pending && !s.closed) await close(s, { unload: false });
      closeShells(args.sid);
      try { write(s, { hidden: true }); } catch (e) { throw new Error(`Cannot archive the session: ${reason(e)}`); } // (unsaved, it would be back after a restart)
      event(s, { kind: 'archived' });
    },
  };
  function stats(s) {
    const usage = s.tokenUsage?.last, max = s.tokenUsage?.modelContextWindow;
    return { engine: 'codex', nativeSessionId: s.nativeSessionId, cwd: s.cwd, title: s.title, model: s.modelChoice || s.model,
      effort: s.effortChoice || s.effort, permissions: s.permissions, approvalsReviewer: s.approvalsReviewer, permissionLabel: s.permissionLabel,
      ctx: usage && max ? { used: usage.totalTokens, max, pct: usage.totalTokens / max * 100 } : null, tokenUsage: s.tokenUsage, work: workOf(s) };
  }
  // The windows of Codex's plan limits ([{ label?, used, resets, minutes }], the times in ms): those of its own bucket,
  // or (`all`) every bucket's.
  function windowsOf(r, all = false) {
    const by = r?.rateLimitsByLimitId || (r?.rateLimits ? { codex: r.rateLimits } : {});
    return Object.entries(by).filter(([id]) => all || id === 'codex').flatMap(([id, b]) => [b?.primary, b?.secondary].filter(w => Number.isFinite(w?.usedPercent))
      .map(w => ({ ...(id === 'codex' ? {} : { label: b.limitName || id }), used: w.usedPercent, ...(Number.isFinite(w.resetsAt) ? { resets: w.resetsAt * 1000 } : {}), ...(w.windowDurationMins ? { minutes: w.windowDurationMins } : {}) })));
  }
  // Codex's side of the plan usage (engineUsage, ./usage.mjs). `gotLimits`: where a reading it reports by itself goes.
  const usage = {
    id: 'codex', prices: CODEX_PRICES, spend: codexSpend(home, (...a) => console.error(...a)), up: () => !!rpc.proc,
    // (asked whatever the provider, see engineAccount; without a ChatGPT login Codex answers an error: no limits)
    async ask() {
      const { account: a } = await rpc.call('account/read');
      return { account: accountKey(a?.email && `codex ${a.email}`), windows: windowsOf(await rpc.call('account/rateLimits/read').catch(() => null)) };
    },
  };
  return {
    usage, onLimits(fn) { gotLimits = fn; },
    handlers, rpc, installation, release, validatePermissions, sample, report, rootOf, labelOf,
    canMove: s => !busy(s),
    async handover(s) {
      if (!await release(s)) return null;
      s.closed = true; s.finished();
      return { engine: 'codex', nativeSessionId: s.nativeSessionId, cwd: s.cwd, title: s.title, color: s.color, model: s.modelChoice, effort: s.effortChoice, permissions: s.permissions, approvalsReviewer: s.approvalsReviewer, sent: [...s.sent] };
    },
    takeOver: args => resume({ ...args, confirmStopped: true }, args.sid),
    dormant() {
      const running = new Set([...remote()].filter(([, r]) => r.engine === 'codex' && !r.closed).map(([, r]) => r.nativeSessionId));
      for (const [id, r] of Object.entries(records())) {
        if (r.hidden || running.has(id)) continue;
        const sid = randomUUID().slice(0, 8);
        emit(sid, { kind: 'created', engine: 'codex', nativeSessionId: id, cwd: r.cwd, title: r.title, color: r.color, dormant: true, lastActive: r.t, fromUi: !!r.managed });
        emit(sid, { kind: 'closed', engine: 'codex', nativeSessionId: id });
      }
    },
  };
}
