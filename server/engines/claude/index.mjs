// Claude Code, run through the Agent SDK: a CLI of its own for each conversation (./cli.mjs), fed one message at a time.
// It keeps its own history (the transcripts, ./transcripts.mjs), configuration and login; what is kept here (host.home)
// is only where a conversation was taken back to (rewinds.json). What its messages mean is in ./translate.mjs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { accessValueProblem } from '../contract.mjs';
import { mcpForm } from '../forms.mjs';
import { defineEngine } from '../registry.mjs';
import support from './support.mjs';
import { AUTH_BIN, CLAUDE_BIN, CLAUDE_DIR, HAIKU_TURN, checkCli, newerSdk, defaultMode, getSessionMessages, inbox, listSessions, oneShot, query, renameSession, setting, thinkingArgs } from './cli.mjs';
import { PROJECTS, readRange, transcriptEntries, transcriptEntry, transcriptIndex, transcriptMeta, withSchedules } from './transcripts.mjs';
import { PRICES_VERSION, fromApi, fromMessage, spendRows, windowsOf as limitWindows } from './usage.mjs';
import { byOf, commandOutput, createReader, endOf, limitNotice, noticeOf, originNote, parseNotifications, placeImages, pointOf, readEvents, some, sumTokens, taskNote, textOf, toolItem } from './translate.mjs';

const COLD_MS = 3600e3; // (how long the API keeps a conversation cached after an answer)
const within = (p, ms, else_) => { let t; return Promise.race([p, new Promise((r) => { t = setTimeout(() => r(else_), ms); t.unref?.(); })]).finally(() => clearTimeout(t)); };
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
function writeJson(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  try { fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 }); fs.renameSync(tmp, file); } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
}
const plainText = (s) => s.replace(/\x1b\]8;;[^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');

// The permission mode is the one choice: Claude Code's own modes (plan mode is not offered).
const MODES = [
  { id: 'default', label: 'Ask before edits', description: 'Asks before editing files or running commands', tone: 'ask', cycle: true },
  { id: 'acceptEdits', label: 'Accept edits', description: 'Edits files without asking; still asks for commands', tone: 'auto', cycle: true },
  { id: 'auto', label: 'Auto mode', description: 'A classifier approves safe actions and asks about the rest', tone: 'auto', cycle: true },
  { id: 'bypassPermissions', label: 'Bypass permissions', description: 'Runs every tool without asking', tone: 'open', confirm: 'Claude will run every tool without asking you first.' },
];
// The CLI's models without its "Default" entry where that is one of the others under another name (the page names
// the model, never "Default"), and the one its settings pick here.
function modelsOf(raw, cwd) {
  const def = raw.find((m) => m.value === 'default'), same = def && raw.find((m) => m !== def && m.resolvedModel === def.resolvedModel);
  const list = same ? raw.filter((m) => m !== def) : raw, set = cwd && setting(cwd, (x) => x.model);
  return { list, default: list.find((m) => m.value === set)?.value || same?.value || def?.value };
}
const accessIn = (cwd) => ({ groups: [{ id: 'mode', label: 'Permissions', options: MODES }], default: { mode: defaultMode(cwd || os.homedir()) } });

// What a CLI of a conversation is started with, besides the conversation: Claude Code's own system prompt with
// IroWell's after it, IroWell's skills (the plugins they are in) and tools (an MCP server of its own), the permission mode from the settings (the SDK would
// force "default"), Stop sparing background tasks (they are stopped one by one), and Bypass permissions allowed.
// A side question's CLI is started with the same: the API's cache of the conversation only serves a request that
// begins exactly alike.
function baseOptions(a, { model, effort, mode } = {}) {
  const plugins = [...new Set(a.skills.map((s) => path.dirname(path.dirname(s.path))))].filter((d) => fs.existsSync(path.join(d, '.claude-plugin'))).map((d) => ({ type: 'local', path: d }));
  return {
    cwd: a.cwd,
    systemPrompt: { type: 'preset', preset: 'claude_code', ...(a.instructions ? { append: a.instructions } : {}) },
    ...(plugins.length ? { plugins } : {}),
    // A comment sent to Claude on an artifact is first checked against the permission to reply. In auto mode that
    // check asks the classifier, which a headless CLI reports as unavailable, and the comment is then dropped without
    // a word: allowing the tool by rule lets the comment start a turn, as in the terminal.
    // IroWell's tools ask the user themselves where they must: they run without Claude Code asking too.
    allowedTools: ['ArtifactComments', `mcp__${a.tools.name}`],
    mcpServers: { [a.tools.name]: { type: 'stdio', command: a.tools.command, args: a.tools.args, env: a.tools.env } },
    // Not offered here, for any engine: plan mode, and the engine's own to-do list.
    disallowedTools: ['EnterPlanMode', 'ExitPlanMode', 'TodoWrite', 'TaskCreate', 'TaskGet', 'TaskUpdate', 'TaskList'],
    // (the Artifact tools and forked subagents, which a headless CLI leaves out, unless the environment says otherwise)
    env: { ...process.env, CLAUDE_CODE_ARTIFACT: process.env.CLAUDE_CODE_ARTIFACT ?? '1', CLAUDE_CODE_FORK_SUBAGENT: process.env.CLAUDE_CODE_FORK_SUBAGENT ?? '1', ...a.env },
    resolvePermissionModeInCli: true,
    perTaskStopAffordance: true,
    allowDangerouslySkipPermissions: true,
    includePartialMessages: true,
    ...(model ? { model } : {}),
    ...(mode ? { permissionMode: mode } : {}),
    ...(effort ? { effort } : {}),
  };
}
// The rules an "Always allow" writes, in a line.
function scopeOf(updates) {
  const rules = updates.flatMap((u) => (u.rules || []).map((r) => (r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName)));
  const dirs = updates.flatMap((u) => u.directories || []);
  const where = { session: 'for this session', localSettings: 'in this folder’s local settings', projectSettings: 'in this project’s settings', userSettings: 'in your settings' }[updates[0]?.destination] || '';
  return [[...rules, ...dirs].join(', '), where].filter(Boolean).join(' ') || 'from now on';
}

export function claudeEngine(deps = {}) { return defineEngine({ ...support, create: (host) => create(host, deps) }); }
export default claudeEngine();

// What /usage shows (the plan's windows, the session's totals), asked of a running CLI: an API the SDK marks experimental.
const usageOf = (q) => {
  const fn = q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
  return typeof fn === 'function' ? fn.call(q, { skipBehaviors: true }) : Promise.reject(new Error('This SDK version has no usage API'));
};
// Its plan windows as the contract has them (none when the login has no plan limits).
const windowsOf = (u) => limitWindows((u?.rate_limits_available !== false && u?.rate_limits) || {});

// `deps`: suggests() whether anyone wants a guess at the next message.
function create(host, { suggests = () => false } = {}) {
  const live = new Map(); // native id -> the session that has it open
  const all = new Set(); // every session open here

  // ---- where a conversation was taken back to: its CLI goes on from that answer at the next message ----
  const REWINDS = path.join(host.home, 'rewinds.json'), BEFORE = path.join(host.home, '..', '..', 'rewinds.json'); // (where IroWell kept them before)
  const points = () => readJson(REWINDS) || readJson(BEFORE) || {};
  const pointAt = (id) => (id && points()[id]) || undefined;
  function setPoint(id, uuid) {
    if (!id) return;
    const now = points();
    if (uuid) now[id] = uuid; else if (id in now) delete now[id]; else return;
    try { writeJson(REWINDS, now); } catch (e) { host.log(`rewind point: ${e.message}`); }
  }

  // ---- a session's events ----
  const emit = (S, e) => { if (!S.over) host.event(S.sid, e); };
  const tellSettings = (S) => {
    const now = some({ model: S.model, effort: S.effort }), text = JSON.stringify({ ...now, mode: S.mode });
    if (text !== S.told) { S.told = text; emit(S, { type: 'settings', settings: { ...now, ...(S.mode ? { access: { mode: S.mode } } : {}) } }); }
  };
  const notice = (S, n, item) => n && emit(S, { type: 'notice', ...n, at: Date.now(), ...(S.run ? { turn: S.run.id } : {}), ...(item && (S.started.has(item) || S.turnOfUse.has(item)) ? { item } : {}) });
  // The turn an item is in: the one running, or for a subagent's step, the turn its agent was called in.
  const turnOf = (S, parent) => (parent && S.turnOfUse.get(parent)) || S.run?.id;

  // A turn begins: `by` the user (a message sent from here), a report, or Claude itself.
  function begin(S, id, by) {
    if (S.run?.id === id) return;
    if (S.run) end(S, null); // (another one came in its middle: what ran is over)
    S.run = { id, by, at: Date.now(), stopped: false, said: '', used: new Map() };
    emit(S, { type: 'turn.start', turn: id, by, at: S.run.at });
    if (by === 'user') {
      const m = S.sending?.uuid === id ? S.sending.msg : null;
      if (m) emit(S, { type: 'item', id, turn: id, kind: 'user', phase: 'end', text: m.text, ...(m.images?.length ? { images: m.images } : {}), at: S.run.at });
      S.held.clear(); // (a report not shown yet goes in with the message: Claude reads it there)
      S.sending?.began();
    }
  }
  // Notes of what woke Claude (a report, a schedule, another session): a turn of their own, or in the one running.
  function wake(S, id, notes = []) {
    const held = [...S.held.values()];
    S.held.clear();
    const byTask = new Map(held.map((n) => [n.taskId, n]));
    const list = [...held.filter((h) => !notes.some((n) => n.taskId && n.taskId === h.taskId)), ...notes.map((n) => (n.taskId && byTask.has(n.taskId) ? { ...byTask.get(n.taskId), ...n } : n))]
      .filter((n) => !(n.taskId && S.shownTasks.has(n.taskId)));
    if (!S.run) begin(S, id || randomUUID(), list.length ? byOf(list[0]) : 'self');
    list.forEach(({ taskId, ...n }) => {
      if (taskId) S.shownTasks.add(taskId);
      emit(S, { type: 'item', id: `${id || randomUUID()}:${S.noteN++}`, turn: S.run.id, kind: 'note', phase: 'end', ...n, at: Date.now() });
    });
  }
  // What is written as it comes (text, thinking), by the subagent it is of ('' for the conversation's own).
  const streamsOf = (S, parent = '') => { if (!S.streams.has(parent)) S.streams.set(parent, { open: [], byIndex: new Map(), mid: null }); return S.streams.get(parent); };
  function streamed(S, ev, parent) {
    const st = streamsOf(S, parent || '');
    if (ev.type === 'message_start') { st.mid = ev.message?.id || null; st.byIndex.clear(); return; }
    if (ev.type === 'content_block_start') {
      const kind = ev.content_block?.type;
      if (kind !== 'text' && kind !== 'thinking') return;
      if (!parent && !S.run) wake(S, null);
      const turn = turnOf(S, parent);
      if (!turn) return;
      const id = st.mid ? `${st.mid}:${ev.index}` : `${S.sid}-live-${++S.liveN}`, own = { id, kind, text: '', turn, parent };
      st.open.push(own);
      st.byIndex.set(ev.index, own);
      S.started.add(id);
      emit(S, { type: 'item', id, turn, kind, phase: 'start', ...(kind === 'text' ? { text: '' } : {}), ...(parent ? { parent } : {}), at: Date.now() });
      return;
    }
    if (ev.type === 'content_block_delta') {
      const own = st.byIndex.get(ev.index), d = ev.delta, text = d?.type === 'text_delta' ? d.text : d?.type === 'thinking_delta' ? d.thinking : '';
      if (!own || !text || own.done) return;
      own.text += text;
      emit(S, { type: 'delta', item: own.id, of: own.kind, text });
    }
  }
  // An item's id, for a text or thought of an answer: the one its stream began, when it was streamed.
  const liveId = (S) => (b, parent, n, mid) => {
    const st = streamsOf(S, parent || ''), i = st.open.findIndex((x) => x.kind === b.type);
    if (i < 0) return `${mid}:${n}`;
    const [own] = st.open.splice(i, 1);
    own.done = true;
    return own.id;
  };
  function said(S, items) {
    for (const e of items) {
      if (e.kind === 'tool' && e.phase === 'start') S.turnOfUse.set(e.id, e.turn);
      if (e.kind === 'thinking' && !e.text && !S.started.has(e.id)) continue; // (a thought Claude Code kept to itself)
      if (e.kind === 'text' && !e.parent && S.run && e.turn === S.run.id) S.run.said = e.text;
      if (e.phase === 'end') S.started.delete(e.id); else S.started.add(e.id);
      emit(S, e);
    }
  }
  // The turn ends: `m` is its result (none: it was cut short by another, or the CLI is gone).
  function end(S, m, failed) {
    const run = S.run;
    if (!run) return;
    // What was still being written ends as it is; the tools still running are cut off (a subagent's in the background go on).
    for (const st of S.streams.values()) {
      for (const own of st.open.filter((x) => x.turn === run.id)) { own.done = true; S.started.delete(own.id); emit(S, { type: 'item', id: own.id, turn: own.turn, kind: own.kind, phase: 'end', ...(own.kind === 'text' || own.text ? { text: own.text } : {}), ...(own.parent ? { parent: own.parent } : {}) }); }
      st.open = st.open.filter((x) => x.turn !== run.id);
    }
    const cut = new Set();
    for (const [id, u] of S.reader.uses) if (!u.parent || cut.has(u.parent)) { if (S.turnOfUse.get(id) === run.id || !S.turnOfUse.has(id)) cut.add(id); }
    for (const id of cut) {
      const u = S.reader.uses.get(id);
      S.reader.uses.delete(id);
      if (!u.quiet && S.started.has(id)) { S.started.delete(id); emit(S, toolItem(u.use, { turn: run.id, parent: u.parent, phase: 'end', result: { content: '', is_error: true } })); }
    }
    for (const [id, a] of S.asks) { emit(S, { type: 'ask.done', id, how: 'gone' }); a.resolve({ behavior: 'deny', message: 'The turn ended before it was answered.' }); }
    S.asks.clear();
    let cost;
    if (m?.total_cost_usd != null) { const d = m.total_cost_usd - (S.cost || 0); S.cost = m.total_cost_usd; if (d >= 0) cost = d; }
    const how = m ? endOf(m, run.stopped) : failed ? { how: 'failed', error: failed } : { how: run.stopped ? 'interrupted' : 'done' };
    S.run = null; // (the next message may come as soon as this one's end is told)
    S.lastTurn = run.id;
    emit(S, { type: 'turn.end', turn: run.id, ...how, tokens: sumTokens([...run.used.values()]), ...(cost != null ? { cost } : {}), at: Date.now() });
    S.ended?.();
    if (m) void after(S, run, how);
  }
  // After a turn: how full the context is, the effort it ran at, a guess at the next message.
  async function after(S, run, how) {
    const q = S.q;
    if (!q || S.over) return;
    const [ctx, cfg, use] = await Promise.all([q.getContextUsage({ detail: 'summary' }).catch(() => null), q.getSettings().catch(() => null), usageOf(q).catch(() => null)]);
    if (S.over) return;
    if (ctx?.maxTokens) emit(S, { type: 'context', used: ctx.totalTokens, max: ctx.maxTokens });
    // (the turn has just made its API calls: the plan's windows as they stand now)
    const windows = windowsOf(use);
    if (windows.length) host.event(null, { type: 'limits', windows });
    if (cfg?.applied && !S.chosenEffort) { S.effort = cfg.applied.effort || undefined; tellSettings(S); }
    if (how.how === 'done' && run.by === 'user' && run.said && S.prompt) void guess(S, run.id, S.prompt, run.said);
  }

  // ---- a guess at the next message: a CLI of its own each (hundreds of MB), at most two at once, none past a minute ----
  const guessing = new Set();
  async function guess(S, turn, prompt, answer) {
    if (!suggests()) return;
    const ask = 'This is the end of a session between a user and a coding assistant.\n\n'
      + `User: ${prompt.slice(-1500)}\n\nAssistant: ${answer.slice(-3000)}\n\n`
      + 'Write the message the user will most likely send next: a natural follow-up request, at most 15 words, '
      + 'in the user\'s language, no quotes. Reply with only that message. Reply with just - only if the work is '
      + 'clearly finished and nothing would naturally follow.';
    let text = '', q;
    try {
      try { S.guess?.close(); } catch {}
      await oneShot({ prompt: ask, options: { cwd: S.cwd, ...HAIKU_TURN } }, async (x) => {
        S.guess = q = x;
        guessing.add(q);
        if (guessing.size > 2) { const old = guessing.values().next().value; guessing.delete(old); try { old.close(); } catch {} }
        for await (const m of q) {
          if (m.type === 'assistant' && m.message.model !== '<synthetic>') text += textOf(m.message.content);
          if (m.type === 'result') break;
        }
      }, 60000);
    } catch (e) { if (S.lastTurn === turn && !S.run) host.log(`[${S.sid}] guess: ${e.message}`); return; } finally { if (q) guessing.delete(q); if (S.guess === q) S.guess = null; }
    text = text.trim().split('\n')[0].replace(/^["'“]|["'”]$/g, '').trim();
    if (text && text !== '-' && S.lastTurn === turn && !S.run) emit(S, { type: 'suggestion', text: text.slice(0, 200), turn });
  }

  // ---- background tasks ----
  const STATE = { running: 'running', pending: 'running', completed: 'done', failed: 'failed', killed: 'failed', stopped: 'stopped' };
  function showTasks(S) {
    const list = [...S.tasks.values()].filter((t) => t.background);
    if (!list.length && !S.toldTasks) return;
    S.toldTasks = list.some((t) => t.state === 'running');
    emit(S, { type: 'tasks', tasks: list.map((t) => ({ id: t.id, text: t.description || 'Task', kind: t.agent ? 'agent' : /bash|command/.test(t.type || '') ? 'command' : 'other', state: STATE[t.state] || 'running', ...(t.use && S.turnOfUse.has(t.use) ? { item: t.use } : {}), since: t.started })) });
  }
  function task(S, m) {
    const t = S.tasks.get(m.task_id) || { id: m.task_id, started: Date.now(), state: 'running' };
    switch (m.subtype) {
      case 'task_started': Object.assign(t, { description: m.description, type: m.subagent_type || m.task_type || m.workflow_name || 'task', agent: !!m.subagent_type || /agent/.test(m.task_type || ''), background: !!m.is_backgrounded, use: m.tool_use_id }); break;
      case 'task_updated':
        if (m.patch?.status) t.state = m.patch.status;
        if (m.patch?.description) t.description = m.patch.description;
        if (m.patch?.is_backgrounded != null) t.background = m.patch.is_backgrounded;
        break;
      case 'task_progress': t.description = m.description || t.description; break;
      case 'task_notification': {
        t.state = m.status;
        // A background task reporting back: Claude reads it in the turn running, or starts one for it.
        if (t.background && !S.shownTasks.has(m.task_id)) {
          let tail;
          if (!t.agent && m.output_file) try { const size = fs.statSync(m.output_file).size, n = Math.min(size, 4000); tail = (size > n ? '…' : '') + readRange(m.output_file, size - n, n).toString('utf8'); } catch {}
          S.held.set(m.task_id, taskNote(m, t, tail));
        }
        break;
      }
    }
    S.tasks.set(t.id, t);
    if (S.tasks.size > 200) for (const [id, x] of S.tasks) { if (S.tasks.size <= 150) break; if (x.state !== 'running' && x.state !== 'pending') S.tasks.delete(id); }
    showTasks(S);
  }

  // ---- what Claude Code says ----
  function told(S, m) {
    switch (m.type) {
      case 'system': return system(S, m);
      case 'stream_event': return streamed(S, m.event, m.parent_tool_use_id);
      case 'rate_limit_event': {
        const i = m.rate_limit_info || {};
        if (!i.status || i.status === S.limitStatus) return;
        const was = S.limitStatus;
        S.limitStatus = i.status;
        if (was || i.status !== 'allowed') notice(S, limitNotice(i));
        return;
      }
      case 'command_lifecycle': {
        const uuid = m.command_uuid;
        if (m.state !== 'started' || !uuid) return;
        if (S.sent.has(uuid)) return begin(S, uuid, 'user');
        if (S.shown.has(uuid)) return;
        // A command the CLI queued itself (a schedule firing, another session's message): its transcript has its text
        // and where it came from, written at about the same moment. Looked for now, and a few times more.
        S.shown.add(uuid);
        const e = entryOf(S, uuid);
        if (e) return wake(S, uuid, [originNote(e.origin, e.turnOrigin, e.message?.content, (id) => S.tasks.get(id))].filter(Boolean));
        wake(S, uuid);
        S.awaiting = uuid;
        for (const ms of [100, 300, 1000, 3000]) setTimeout(() => {
          if (S.awaiting !== uuid) return;
          const x = entryOf(S, uuid);
          if (!x) return;
          S.awaiting = null;
          const n = originNote(x.origin, x.turnOrigin, x.message?.content, (id) => S.tasks.get(id));
          if (n && S.run) wake(S, uuid, [n]);
        }, ms);
        return;
      }
      case 'user': return user(S, m);
      case 'assistant': {
        const parent = m.parent_tool_use_id || undefined;
        if (m.message?.model === '<synthetic>' && /not logged in/i.test(textOf(m.message.content))) void account().then((a) => host.event(null, { type: 'account', account: a }), () => {});
        if (!parent && !S.run) wake(S, null);
        // (the turn's tokens: each answer's own, once, as a transcript's are counted (readEvents), not the result's)
        if (!parent && S.run && m.message?.usage && m.message.model !== '<synthetic>') S.run.used.set(m.message.id || m.uuid, m.message.usage);
        const turn = turnOf(S, parent);
        if (turn) said(S, S.reader.assistant(m, turn, Date.now()));
        return;
      }
      case 'result':
        if (m.parent_tool_use_id) return;
        if (!S.run) { if (m.total_cost_usd != null) S.cost = m.total_cost_usd; return; }
        return end(S, m);
    }
  }
  function system(S, m) {
    switch (m.subtype) {
      case 'init':
        if (m.session_id && m.session_id !== S.id) {
          if (S.id && live.get(S.id) === S) live.delete(S.id);
          S.id = m.session_id;
          live.set(S.id, S);
          emit(S, { type: 'session', id: S.id });
        }
        if (S.resumeAt) { setPoint(S.id, null); S.resumeAt = null; } // (the transcript now goes on from the rewind point)
        S.mode = m.permissionMode === 'plan' ? 'default' : m.permissionMode || S.mode;
        S.model ||= (S.models && modelsOf(S.models).list.find((x) => x.resolvedModel === m.model)?.value) || m.model;
        S.file = null;
        return tellSettings(S);
      case 'status': if (m.permissionMode) { S.mode = m.permissionMode; tellSettings(S); } return;
      case 'task_started': case 'task_updated': case 'task_progress': case 'task_notification': return task(S, m);
      case 'background_tasks_changed': {
        const alive = new Set((m.tasks || []).map((x) => x.task_id));
        for (const x of m.tasks || []) S.tasks.set(x.task_id, Object.assign(S.tasks.get(x.task_id) || { id: x.task_id, started: Date.now(), state: 'running' }, { description: x.description, type: S.tasks.get(x.task_id)?.type || x.task_type, background: true }));
        for (const [id, x] of S.tasks) if (x.background && !alive.has(id) && x.state === 'running') x.state = 'completed';
        return showTasks(S);
      }
      case 'local_command_output': return notice(S, { code: 'info', level: 'info', text: String(m.content ?? '').slice(0, 4000) });
      default: return notice(S, noticeOf(m), m.tool_use_id);
    }
  }
  function user(S, m) {
    const content = m.message?.content, parent = m.parent_tool_use_id || undefined;
    if (m.isReplay) {
      // The CLI repeats each message it takes in: those sent from here are shown already; the rest came from elsewhere.
      if (parent) return;
      if (S.sent.has(m.uuid)) return begin(S, m.uuid, 'user');
      if (S.shown.has(m.uuid) && S.awaiting !== m.uuid) return;
      const notes = parseNotifications(content), note = notes.length ? null : originNote(m.origin, null, content, (id) => S.tasks.get(id));
      if (!notes.length && !note) return;
      S.shown.add(m.uuid);
      if (S.awaiting === m.uuid) S.awaiting = null;
      return wake(S, m.uuid, notes.length ? notes : [note]);
    }
    if (!parent) {
      const notes = parseNotifications(content);
      if (notes.length) { if (!m.uuid || !S.shown.has(m.uuid)) { if (m.uuid) S.shown.add(m.uuid); wake(S, m.uuid, notes); } return; }
      if (/^\s*\[Request interrupted by user/.test(textOf(content))) { if (S.run) S.run.stopped = true; return; }
      const out = commandOutput(content);
      if (out) return notice(S, { code: 'info', level: 'info', text: out.slice(0, 4000) });
    }
    const blocks = Array.isArray(content) ? content.filter((b) => b.type === 'tool_result') : [];
    if (!blocks.length) return;
    const turn = S.turnOfUse.get(blocks[0].tool_use_id) || S.run?.id;
    if (!turn) return;
    said(S, S.reader.results(m, turn, Date.now(), m.tool_use_result));
  }
  // A user entry of the conversation's transcript, once it is written.
  function entryOf(S, uuid) {
    S.file ||= S.id && transcriptIndex().get(S.id);
    return S.file ? transcriptEntry(S.file, uuid) : null;
  }

  // ---- what Claude Code asks ----
  function asked(S, tool, input, opts) {
    if (opts.signal?.aborted) return Promise.resolve({ behavior: 'deny', message: 'Request aborted' });
    const id = randomUUID(), item = opts.toolUseID && S.started.has(opts.toolUseID) ? opts.toolUseID : undefined;
    let ask, suggestions;
    if (tool === 'AskUserQuestion' && Array.isArray(input?.questions)) {
      ask = { kind: 'question', questions: input.questions.map((q, i) => ({ id: String(i), text: String(q.question || ''), ...some({ title: q.header }), ...(q.multiSelect ? { many: true } : {}), own: true,
        options: (q.options || []).map((o) => ({ id: String(o.label), label: String(o.label), ...some({ description: o.description, preview: o.preview }) })) })) };
    } else {
      suggestions = opts.suppressAlwaysAllowRule ? undefined : opts.suggestions?.length ? opts.suggestions : undefined;
      const rule = opts.matchedAskRule && (opts.matchedAskRule.ruleContent ? `${opts.matchedAskRule.toolName}(${opts.matchedAskRule.ruleContent})` : opts.matchedAskRule.toolName);
      const why = [opts.description, opts.decisionReason, opts.blockedPath && `Outside the folders it may use: ${opts.blockedPath}`, rule && `Your rule ${rule} asks first`].filter(Boolean).join('\n');
      ask = { kind: 'permission', text: opts.title || `Allow ${tool}?`, ...(why ? { why } : {}),
        choices: [{ id: 'allow', label: 'Allow', tone: 'allow' }, ...(suggestions ? [{ id: 'always', label: 'Always allow', tone: 'always', scope: scopeOf(suggestions) }] : []), { id: 'deny', label: 'Deny', tone: 'deny' }] };
    }
    return new Promise((resolve) => {
      S.asks.set(id, { resolve, input, suggestions, ask });
      emit(S, { type: 'ask', id, ...(S.run ? { turn: S.run.id } : {}), ...(item ? { item } : {}), ...ask });
      opts.signal?.addEventListener('abort', () => {
        if (!S.asks.delete(id)) return;
        emit(S, { type: 'ask.done', id, how: 'gone' });
        resolve({ behavior: 'deny', message: 'Request aborted' });
      }, { once: true });
    });
  }

  // An MCP server asks for input (a form, or a page to open).
  function formAsked(S, request, { signal } = {}) {
    const form = mcpForm(request);
    if (!form || signal?.aborted) return Promise.resolve({ action: 'decline' });
    const id = randomUUID();
    return new Promise((resolve) => {
      S.asks.set(id, { resolve: (r) => resolve(r.behavior === 'deny' ? { action: 'decline' } : r), form, ask: form.ask });
      emit(S, { type: 'ask', id, ...(S.run ? { turn: S.run.id } : {}), ...form.ask });
      signal?.addEventListener('abort', () => {
        if (!S.asks.delete(id)) return;
        emit(S, { type: 'ask.done', id, how: 'gone' });
        resolve({ action: 'cancel' });
      }, { once: true });
    });
  }

  // ---- a session: its CLI ----
  // `a`: the contract's session arguments; `how`: { resume, fork, at } for what it goes on from.
  async function open(a, how = {}) {
    const S = { sid: a.sid, cwd: a.cwd, args: a, id: how.resume && !how.fork ? how.resume : null, over: false, run: null, q: null, box: inbox(),
      model: a.settings?.model === 'default' ? undefined : a.settings?.model, effort: a.settings?.effort, chosenEffort: !!a.settings?.effort, mode: a.settings?.access?.mode || defaultMode(a.cwd),
      sent: new Set(), shown: new Set(), shownTasks: new Set(), held: new Map(), tasks: new Map(), asks: new Map(), started: new Set(), turnOfUse: new Map(), streams: new Map(),
      reader: null, noteN: 0, liveN: 0, notes: [], cost: 0, resumeAt: undefined, from: how };
    S.reader = createReader({ idOf: liveId(S) });
    if (S.id && live.has(S.id)) throw new Error('This conversation is open already');
    // A conversation taken back that has not gone on since: its CLI goes on from the rewind point.
    if (how.resume) S.resumeAt = how.at || pointAt(how.resume);
    all.add(S);
    if (S.id) live.set(S.id, S);
    try {
      await run(S);
      S.q.supportedModels().then((l) => { S.models = l; }, () => {}); // (the list ids its model goes by, see init)
    } catch (e) { S.over = true; all.delete(S); if (S.id && live.get(S.id) === S) live.delete(S.id); throw e; }
    if (S.id) emit(S, { type: 'session', id: S.id });
    tellSettings(S);
    if (S.id) void contextOf(S);
    return handle(S);
  }
  // The context a conversation goes on with, as soon as it is open (whether it has gone cold is asked before the first message).
  async function contextOf(S) {
    const c = await S.q?.getContextUsage({ detail: 'summary' }).catch(() => null);
    if (c?.maxTokens && !S.over && !S.run) emit(S, { type: 'context', used: c.totalTokens, max: c.maxTokens });
  }
  // Starts the CLI (and starts it again for a rewind): it reads S.box until it is closed.
  async function run(S) {
    const a = S.args, from = S.from;
    S.box = inbox();
    S.q = query({
      prompt: S.box,
      options: {
        ...baseOptions(a, { model: S.model, effort: S.effort, mode: S.mode }),
        // Each message the CLI takes in comes back on its stream (a report, another session's message too).
        extraArgs: { 'replay-user-messages': null, ...thinkingArgs(a.cwd) },
        includeHookEvents: true,
        agentProgressSummaries: true,
        ...(from.resume ? { resume: S.id && !from.fork ? S.id : from.resume } : {}),
        ...(from.fork && !S.id ? { forkSession: true } : {}),
        ...(S.resumeAt ? { resumeSessionAt: S.resumeAt } : {}),
        canUseTool: (tool, input, opts) => asked(S, tool, input, opts),
        onElicitation: (request, opts) => formAsked(S, request, opts),
        // What IroWell has to tell Claude goes with the message (see send).
        hooks: { UserPromptSubmit: [{ hooks: [async () => { const notes = S.notes.splice(0); return notes.length ? { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: notes.join('\n\n') } } : {}; }] }] },
        stderr: (d) => host.log(`[${S.sid}] stderr ${d.trimEnd()}`),
      },
    });
    const q = S.q;
    S.cost = 0;
    void (async () => {
      let why = 'Claude Code stopped';
      try {
        for await (const m of q) {
          if (q !== S.q) break;
          try { told(S, m); } catch (e) { host.log(`[${S.sid}] cannot handle ${m?.type}/${m?.subtype}: ${e.stack || e.message}`); }
        }
      } catch (e) { why = String(e?.message || e); }
      if (q !== S.q || S.over || S.closing) { S.exited?.(); return; }
      // Its CLI is gone, unasked.
      end(S, null, why);
      emit(S, { type: 'gone', why });
      S.over = true;
      all.delete(S);
      if (live.get(S.id) === S) live.delete(S.id);
      S.sending?.failed(new Error(why));
      S.exited?.();
    })();
  }
  async function close(S) {
    S.closing = true;
    const done = new Promise((r) => { S.exited = r; });
    try { S.guess?.close(); } catch {}
    try { S.q?.close(); } catch {}
    await within(done, 10000);
    S.closing = false;
  }
  const checked = (S, access) => { const why = accessValueProblem(accessIn(S.cwd), access, true); if (why) throw new Error(why); return access.mode; };

  function handle(S) {
    const open_ = () => { if (S.over) throw new Error('This conversation has ended'); };
    const idle = () => { open_(); if (S.run) throw new Error('A turn is running'); };
    // A message into the CLI; done when its turn has begun (a turn of Claude's own that runs meanwhile goes first).
    async function deliver(content, m) {
      if (S.run) await new Promise((r) => { S.ended = () => { S.ended = null; r(); }; });
      const uuid = randomUUID();
      S.sent.add(uuid);
      if (S.sent.size > 500) S.sent.delete(S.sent.values().next().value);
      const began = new Promise((resolve, reject) => { S.sending = { uuid, msg: m, began: resolve, failed: reject }; });
      try {
        S.box.push({ type: 'user', uuid, message: { role: 'user', content }, parent_tool_use_id: null });
        await began;
        return { turn: uuid };
      } finally { S.sending = null; }
    }
    return {
      async send({ text, notes = [], images = [], model, effort, access }) {
        open_(); // (a turn of Claude's own that began meanwhile goes first: see deliver)
        try { S.guess?.close(); } catch {}
        if (access) { const mode = checked(S, access); if (mode && mode !== S.mode) { await S.q.setPermissionMode(mode); S.mode = mode; } }
        if (model && model !== S.model) { await S.q.setModel(model); S.model = model; if (!effort) { S.effort = undefined; S.chosenEffort = false; } }
        if (effort && effort !== S.effort) { await S.q.applyFlagSettings({ effortLevel: effort }); Object.assign(S, { effort, chosenEffort: true }); }
        tellSettings(S);
        S.notes = notes;
        S.prompt = text;
        const content = images.length || text.includes('￼') ? placeImages(text, images) : text;
        return deliver(content, { text, images });
      },
      async setAccess({ access }) {
        const mode = checked(S, access);
        if (mode && mode !== S.mode) await S.q.setPermissionMode(mode);
        S.mode = mode || S.mode;
        tellSettings(S);
        return { from: 'now' };
      },
      async interrupt() { if (S.run) { S.run.stopped = true; await S.q.interrupt(); } },
      async stop() {
        if (S.over) return;
        if (S.run) {
          const ended = new Promise((r) => { S.ended = () => { S.ended = null; r(); }; });
          S.run.stopped = true;
          await S.q.interrupt().catch(() => {});
          if (S.run) await within(ended, 10000);
          if (S.run) end(S, null);
        }
        S.over = true;
        all.delete(S);
        if (live.get(S.id) === S) live.delete(S.id);
        await close(S);
      },
      async answer({ id, choice, answers, reason }) {
        const a = S.asks.get(id);
        if (!a) throw new Error('This request has already been answered or expired');
        if (a.ask.kind === 'permission' && !a.ask.choices.some((c) => c.id === choice)) throw new Error('That choice was not offered by Claude Code');
        let r;
        if (a.ask.kind === 'form') {
          const content = a.form.content(answers); // (a wrong value throws here: the form stays open)
          S.asks.delete(id);
          emit(S, { type: 'ask.done', id, how: 'answered', ...(answers ? { answers } : {}), ...(reason ? { reason } : {}) });
          return a.resolve(content ? { action: 'accept', ...(a.ask.url ? {} : { content }) } : { action: 'decline' });
        }
        if (a.ask.kind === 'question') {
          r = answers && Object.keys(answers).length
            ? { behavior: 'allow', updatedInput: { ...a.input, answers: Object.fromEntries(a.ask.questions.filter((q) => answers[q.id]?.length).map((q) => [q.text, answers[q.id].join(', ')])) } }
            : { behavior: 'deny', message: reason || 'The user skipped the question.' };
        } else if (choice === 'deny') r = { behavior: 'deny', message: reason || 'The user denied this action.' };
        else r = { behavior: 'allow', updatedInput: a.input, ...(choice === 'always' && a.suggestions ? { updatedPermissions: a.suggestions } : {}) };
        S.asks.delete(id);
        emit(S, { type: 'ask.done', id, how: 'answered', ...(choice ? { choice } : {}), ...(answers ? { answers } : {}), ...(reason ? { reason } : {}) });
        a.resolve(r);
      },
      async compact({ text } = {}) {
        open_();
        await deliver(`/compact${text ? ` ${text}` : ''}`, null);
      },
      // The CLI starts again, going on from the answer before turn `to` (none: a fresh conversation).
      async rewind({ to }) {
        idle();
        const base = S.id || S.from.resume;
        if (!base) throw new Error('Nothing to rewind yet');
        const messages = await getSessionMessages(base, { dir: S.cwd }).catch(() => []);
        const cut = S.resumeAt ? messages.slice(0, messages.findIndex((x) => x.uuid === S.resumeAt) + 1 || messages.length) : messages;
        const point = pointOf(cut, to);
        if (point === undefined) throw new Error('That turn is not in the conversation’s transcript');
        await close(S);
        for (const [id, x] of S.tasks) if (x.state === 'running') S.tasks.set(id, { ...x, state: 'stopped' });
        showTasks(S);
        if (point) {
          S.resumeAt = point;
          if (S.id) { setPoint(S.id, point); S.from = { resume: S.id }; } // (a branch not written to yet stays a copy of its original's, up to the point)
        } else { S.resumeAt = undefined; S.from = {}; S.id = null; } // (back to the first message: a fresh conversation)
        await run(S);
      },
      async context() {
        const c = await S.q.getContextUsage({ detail: 'summary' });
        return { used: c.totalTokens, max: c.maxTokens, parts: (c.categories || []).filter((x) => x.kind ? x.kind === 'used' : !/free/i.test(x.name)).map((x) => ({ label: x.name, tokens: x.tokens })) };
      },
      // A fork of the conversation that answers once and is closed: started as the session runs, tools included (the
      // API then serves the conversation from its cache), with every tool refused by a hook.
      async side({ prompt, onText }) {
        const base = S.id || S.from.resume;
        if (!base) throw new Error('/btw needs a conversation to ask about: send a message first');
        const no = 'A side question runs no tools: answer from the conversation.';
        let said = '', answer = null;
        await oneShot({ prompt: (() => { const b = inbox(); b.push({ type: 'user', message: { role: 'user', content: prompt }, parent_tool_use_id: null }); return b; })(),
          options: { ...baseOptions(S.args, { model: S.model, effort: S.effort, mode: S.mode }), extraArgs: thinkingArgs(S.cwd), resume: base, forkSession: true, persistSession: false, maxTurns: 5,
            ...(S.resumeAt ? { resumeSessionAt: S.resumeAt } : {}),
            canUseTool: async () => ({ behavior: 'deny', message: no }),
            hooks: { PreToolUse: [{ hooks: [async () => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: no } })] }] },
            stderr: (d) => host.log(`[${S.sid} btw] stderr ${d.trimEnd()}`) } }, async (q) => {
          for await (const m of q) {
            if (m.type === 'stream_event' && m.event.type === 'content_block_delta' && m.event.delta?.type === 'text_delta' && !m.parent_tool_use_id) onText?.(m.event.delta.text);
            else if (m.type === 'assistant' && !m.parent_tool_use_id) said += textOf(m.message.content);
            else if (m.type === 'result') { answer = said || (m.subtype === 'success' ? String(m.result || '') : `(${m.subtype})`); break; }
          }
        });
        if (answer == null) throw new Error('The side conversation stopped before answering');
        return { text: answer };
      },
      async stopTask({ id }) {
        if (!S.tasks.has(id)) throw new Error('That task is no longer running');
        await S.q.stopTask(id);
      },
    };
  }

  // ---- the engine itself ----
  // A CLI started only to ask (the models, MCP servers, commands) when none of this folder runs: closed at once.
  const probes = new Map(); // what -> { at, answer }
  async function ask(what, cwd, fn) {
    const S = [...all].find((x) => x.q && !x.over && (!cwd || x.cwd === cwd));
    if (S) return fn(S.q);
    const key = `${what}\n${cwd || ''}`, hit = probes.get(key);
    if (hit && Date.now() - hit.at < 60000) return hit.answer;
    const answer = oneShot({ prompt: inbox(), options: { cwd: cwd || os.homedir(), persistSession: false } }, fn, 30000);
    probes.set(key, { at: Date.now(), answer });
    answer.catch(() => probes.delete(key));
    return answer;
  }
  // A change to the MCP servers is made where they are used: in the conversation `id` names if it runs here, else in one
  // of this folder, else in a CLI started for it there. The list a CLI was asked for before is out of date then.
  const serversChanged = () => { for (const k of probes.keys()) if (k.startsWith('mcp\n')) probes.delete(k); };
  async function onServers(cwd, id, fn) {
    const S = (id && live.get(id)) || [...all].find((x) => x.q && !x.over && (!cwd || x.cwd === cwd));
    try { return S?.q && !S.over ? await fn(S.q) : await oneShot({ prompt: inbox(), options: { cwd: cwd || os.homedir(), persistSession: false } }, fn, 30000); } finally { serversChanged(); }
  }
  // `claude mcp …` in `cwd`: what adds servers to Claude Code's own configuration and takes them out. What went wrong is
  // the last line it said.
  const mcpCli = (args, cwd) => new Promise((resolve, reject) => execFile(AUTH_BIN, ['mcp', ...args], { cwd: cwd || os.homedir(), timeout: 30000 }, (e, out, err) => {
    serversChanged();
    if (!e) return resolve(out);
    reject(new Error(plainText(`${out}\n${err}`).trim().split('\n').filter((l) => l.trim()).pop() || e.message));
  }));
  // Signing in to a server: `claude mcp login`, which opens the server's sign-in page through $BROWSER (which only writes
  // the link down) and waits for that page to call back to a port on this host; given up after 10 minutes.
  const mcpSignIns = new Map(); // server name -> its `claude mcp login`
  async function mcpSignIn(name, cwd) {
    mcpSignIns.get(name)?.kill();
    const linkFile = path.join(host.home, `mcp-link-${process.pid}-${randomUUID()}`);
    const proc = spawn(AUTH_BIN, ['mcp', 'login', name], { cwd: cwd || os.homedir(), stdio: 'pipe', env: { ...process.env, BROWSER: browserScript(), IRO_LOGIN_LINK: linkFile } });
    mcpSignIns.set(name, proc);
    let out = '', ended = '', link = '';
    // (the link: the one it gave $BROWSER, else one it printed that is not this host's own callback)
    const find = () => {
      try { link ||= fs.readFileSync(linkFile, 'utf8').trim(); } catch {}
      link ||= (plainText(out).match(/https?:\/\/\S+/g) || []).find((u) => { try { return !['localhost', '127.0.0.1'].includes(new URL(u).hostname); } catch { return false; } }) || '';
      return link;
    };
    for (const x of [proc.stdout, proc.stderr]) { x.setEncoding('utf8'); x.on('data', (d) => { out += d; }); }
    proc.stdin.on('error', () => {});
    const timer = setTimeout(() => proc.kill(), 10 * 60 * 1000);
    timer.unref?.();
    const fin = (why) => {
      find();
      ended ||= why;
      clearTimeout(timer);
      fs.rmSync(linkFile, { force: true });
      if (mcpSignIns.get(name) === proc) mcpSignIns.delete(name);
      serversChanged();
    };
    proc.on('error', (e) => fin(e.message));
    proc.on('exit', (code, sig) => fin(code === 0 ? 'done' : `it ended (${sig || code})`));
    for (let t = 0; t < 200 && !find() && !ended; t++) await new Promise((r) => setTimeout(r, 100));
    if (link) return { open: link };
    proc.kill();
    const said = plainText(out).trim().split('\n').filter((l) => l.trim()).pop();
    throw new Error(said || (ended === 'done' ? `${name} gave no sign-in page` : ended ? `Claude Code’s sign-in ${ended}` : 'Claude Code gave no sign-in page'));
  }
  // (`claude auth status` names a subscription by its id)
  const PLANS = { pro: 'Claude Pro', max: 'Claude Max', team: 'Claude Team', enterprise: 'Claude Enterprise' };
  // (the SDK's own binary: the host may have no `claude` on PATH, and both share ~/.claude)
  const LOGIN_CMD = CLAUDE_BIN ? `${CLAUDE_BIN.startsWith(os.homedir() + path.sep) ? '~' + CLAUDE_BIN.slice(os.homedir().length) : CLAUDE_BIN} auth login` : '';
  function account() {
    return new Promise((resolve, reject) => execFile(AUTH_BIN, ['auth', 'status', '--json'], { timeout: 20000 }, (e, out) => {
      let st;
      try { st = JSON.parse(out); } catch { return reject(new Error(e?.message || 'Claude Code did not say who is signed in')); }
      resolve(st.loggedIn === true ? some({ signedIn: true, id: `${st.email || ''}\n${st.orgId || ''}`, email: st.email, name: st.orgName, plan: PLANS[st.subscriptionType] || st.subscriptionType, method: st.authMethod, provider: st.apiProvider && st.apiProvider !== 'firstParty' ? st.apiProvider : undefined })
        : some({ signedIn: false, command: LOGIN_CMD }));
    }));
  }
  // The $BROWSER a sign-in's CLI is given: it writes the link it was to open into $IRO_LOGIN_LINK.
  function browserScript() {
    const file = path.join(host.home, 'login-browser.sh');
    fs.writeFileSync(file, '#!/bin/sh\nprintf \'%s\\n\' "$1" > "$IRO_LOGIN_LINK"\n');
    fs.chmodSync(file, 0o755);
    return file;
  }
  // Signing in: `claude auth login`, whose link's page gives a code to paste back (from any browser). The CLI also
  // opens a link through $BROWSER whose page calls back to a port on this host: BROWSER is a script that only writes it
  // down, so no browser starts here.
  let signing = null; // { id, proc, out, ended: { ok, error }|null, done }
  function stopSigning() { if (!signing) return; signing.cancelled = true; signing.proc.kill(); signing = null; }
  async function startSigning(method) {
    stopSigning();
    if (!CLAUDE_BIN && !AUTH_BIN) throw new Error('No Claude Code on this server to sign in with');
    const linkFile = path.join(host.home, `login-link-${process.pid}`);
    fs.rmSync(linkFile, { force: true });
    const proc = spawn(AUTH_BIN, ['auth', 'login', ...(method === 'console' ? ['--console'] : [])], { stdio: 'pipe', env: { ...process.env, BROWSER: browserScript(), IRO_LOGIN_LINK: linkFile } });
    const l = signing = { id: randomUUID(), proc, out: '', ended: null };
    for (const s of [proc.stdout, proc.stderr]) { s.setEncoding('utf8'); s.on('data', (d) => { l.out += d; }); }
    proc.stdin.on('error', () => {});
    l.done = new Promise((done) => {
      const fin = (ok, error) => {
        clearTimeout(l.timer);
        fs.rmSync(linkFile, { force: true });
        l.ended = { ok, error };
        done(l.ended);
        if (!l.cancelled) void account().then((a) => host.event(null, { type: 'account', account: a }), () => {});
      };
      proc.on('error', (e) => fin(false, e.message));
      // (a wrong code ends it too: "Login failed: …", after the prompt on the same line)
      proc.on('exit', (code, sig) => fin(code === 0, code === 0 ? '' : plainText(l.out).trim().split('\n').pop().replace(/^.*?>\s*/, '') || `It ended (${sig || code})`));
    });
    let link = '';
    for (let t = 0; t < 200 && !link && !l.ended; t++) {
      link = (plainText(l.out).match(/https:\/\/\S+/g) || []).find((u) => !/localhost|127\.0\.0\.1/.test(decodeURIComponent(u))) || '';
      if (!link) await new Promise((r) => setTimeout(r, 100));
    }
    if (!link) { const why = l.ended?.error || 'Claude Code printed no sign-in link'; if (signing === l) stopSigning(); throw new Error(why); }
    l.timer = setTimeout(() => { if (signing === l) stopSigning(); }, 15 * 60 * 1000);
    l.timer.unref?.();
    return { id: l.id, open: link, ask: { label: 'Code from the sign-in page' } };
  }

  return {
    async runtime({ newer = false } = {}) {
      const [r, out] = await Promise.all([checkCli(), newer && newerSdk().catch(() => null)]);
      return { ok: !r.why, ...(r.version ? { version: r.version } : {}), ...(CLAUDE_BIN ? { path: CLAUDE_BIN } : {}), ...(r.why ? { why: r.why } : {}), ...(out ? { newer: out } : {}) };
    },
    account,
    async login({ method, id, answer }) {
      if (method) return startSigning(method);
      if (!id) return { methods: [{ id: 'claude', label: 'Claude subscription', description: 'Pro, Max, Team or Enterprise' }, { id: 'console', label: 'Anthropic Console', description: 'API billing' }] };
      const l = signing;
      if (l?.id !== id) throw new Error('That sign-in is over: start again');
      if (answer?.trim() && !l.ended) {
        // (one it can't read it says, and reads another: the sign-in goes on)
        const from = l.out.length;
        l.proc.stdin.write(`${answer.trim()}\n`);
        for (let t = 0; t < 300 && !l.ended; t++) {
          const bad = /^.*invalid code.*$/im.exec(plainText(l.out.slice(from)));
          if (bad) throw new Error(bad[0].trim());
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      if (!l.ended) throw new Error(answer ? 'That code was not taken yet: try again in a moment' : 'Not signed in yet: finish on the sign-in page first');
      if (signing === l) signing = null;
      if (!l.ended.ok) throw new Error(l.ended.error || 'The sign-in failed');
      return { done: true };
    },
    async loginCancel({ id }) { if (signing?.id === id) stopSigning(); },
    async logout() {
      await new Promise((resolve, reject) => execFile(AUTH_BIN, ['auth', 'logout'], { timeout: 20000 }, (e, out, err) => (e ? reject(new Error(String(err || e.message).trim())) : resolve())));
      void account().then((a) => host.event(null, { type: 'account', account: a }), () => {});
    },
    // The plan's windows: a running CLI's answer has them all; else the usage API's, else a CLI's started to ask (which
    // renews the login as it asks). `costly`: a message to the smallest model, whose answer carries them.
    async limits({ costly = false } = {}) {
      const S = [...all].find((x) => x.q && !x.over);
      const u = S && await usageOf(S.q).catch(() => null);
      if (u?.rate_limits || u?.rate_limits_available === false) return { windows: windowsOf(u) };
      if (costly) return { windows: await fromMessage((fn) => oneShot({ prompt: 'El Psy Congroo', options: { cwd: os.homedir(), ...HAIKU_TURN } }, fn, 60e3)) };
      const api = await fromApi(CLAUDE_DIR);
      if (api) return api;
      if (process.env.IRO_TEST_USAGE_API) throw new Error('no login for the usage API'); // (the tests' API: no CLI behind it)
      const v = await ask('usage', null, usageOf);
      if (!v?.rate_limits && v?.rate_limits_available !== false) throw new Error('Claude Code said nothing of the limits');
      return { windows: windowsOf(v) };
    },
    async spend({ from, to, id }) { return { prices: PRICES_VERSION, rows: await spendRows(process.env.IRO_COST_DIR || PROJECTS, { from, ...(to ? { to } : {}), ...(id ? { id } : {}) }) }; },
    async models({ cwd } = {}) {
      const { list, default: def } = modelsOf(await ask('models', cwd, (q) => q.supportedModels()), cwd || os.homedir());
      return { ...some({ default: def }), models: list.map((m) => ({ id: m.value, label: m.displayName || m.value, ...some({ description: m.description }),
        ...(m.supportsEffort !== false && m.supportedEffortLevels?.length ? { efforts: m.supportedEffortLevels.map((e) => ({ id: e, label: e[0].toUpperCase() + e.slice(1) })) } : {}), cacheMs: COLD_MS })) };
    },
    access: ({ cwd } = {}) => accessIn(cwd),
    async mcp({ cwd, id }) {
      const S = id && live.get(id), list = S ? await S.q.mcpServerStatus() : await ask('mcp', cwd, (q) => q.mcpServerStatus());
      const STATE = { connected: 'connected', pending: 'starting', failed: 'failed', 'needs-auth': 'signin', disabled: 'off' };
      return { servers: list.map((x) => ({ name: x.name, state: STATE[x.status] || 'unknown', ...(x.tools?.length ? { tools: x.tools.map((t) => t.name || String(t)) } : {}), ...some({ why: x.error, from: x.scope }) })) };
    },
    // Added to the user's own configuration (as `claude mcp add --scope user`); one of that name there is replaced.
    async mcpSave({ name, cwd, config: c }) {
      const json = JSON.stringify(c.url ? { type: 'http', url: c.url, ...some({ headers: c.headers }) } : { type: 'stdio', command: c.command, args: c.args || [], ...some({ env: c.env }) });
      const add = () => mcpCli(['add-json', '--scope', 'user', name, json], cwd);
      await add().catch(async (e) => {
        if (!/already exists/i.test(e.message)) throw e;
        await mcpCli(['remove', '--scope', 'user', name], cwd);
        await add();
      });
    },
    // Taken out of the configuration it is in (a server of claude.ai, a plugin or the managed settings is not Claude
    // Code's to take out).
    async mcpRemove({ name, cwd }) {
      const scope = (await ask('mcp', cwd, (q) => q.mcpServerStatus()).catch(() => [])).find((x) => x.name === name)?.scope;
      if (scope && !['local', 'user', 'project'].includes(scope)) throw new Error(`${name} comes from ${scope === 'claudeai' ? 'claude.ai' : `its ${scope} configuration`}: take it out there`);
      await mcpCli(['remove', ...(scope ? ['--scope', scope] : []), name], cwd);
    },
    mcpSwitch: ({ name, on, cwd, id }) => onServers(cwd, id, (q) => q.toggleMcpServer(name, on)),
    mcpReconnect: ({ name, cwd, id }) => onServers(cwd, id, (q) => q.reconnectMcpServer(name)),
    mcpLogin: ({ name, cwd }) => mcpSignIn(name, cwd),
    async commands({ cwd, id }) {
      const S = id && live.get(id), list = S ? await S.q.supportedCommands() : await ask('commands', cwd, (q) => q.supportedCommands());
      return { commands: list.map((c) => ({ name: c.name, kind: c.builtin ? 'command' : 'skill', ...some({ description: c.description, args: c.argumentHint }) })) };
    },
    async history({ cwd, limit = 50, all: every }) {
      const index = transcriptIndex(), list = await listSessions(cwd ? { dir: cwd, includeWorktrees: false, limit: 400 } : { limit: 400 });
      const want = cwd && path.resolve(cwd), out = [];
      for (const x of list.sort((a, b) => b.lastModified - a.lastModified)) {
        const meta = transcriptMeta(index.get(x.sessionId));
        if (!meta.hasMessages) continue; // (empty stubs)
        if (!every && (meta.entrypoint === 'sdk-cli' || meta.entrypoint === 'sdk-py')) continue; // (a script's `claude -p`)
        const dir = x.cwd || meta.cwd || '';
        if (want && path.resolve(dir) !== want) continue; // (not its subfolders or worktrees)
        out.push({ id: x.sessionId, title: x.customTitle || x.firstPrompt?.trim().slice(0, 60) || x.summary || 'Session', cwd: dir, at: x.lastModified, ...some({ branch: x.gitBranch }), inUse: live.has(x.sessionId) ? 'yes' : 'unknown' });
        if (out.length >= limit) break;
      }
      return { sessions: out };
    },
    async read({ id, cwd }) {
      const messages = await getSessionMessages(id, cwd ? { dir: cwd } : {});
      const S = live.get(id), on = S?.run && !S.over; // (the turn that runs is told as it goes)
      const users = transcriptEntries(id);
      const events = readEvents(withSchedules(messages, users), { users, until: S?.resumeAt || pointAt(id) });
      if (!on) return { events };
      const start = events.findIndex((e) => e.type === 'turn.start' && e.turn === S.run.id);
      return { events: start < 0 ? events : events.slice(0, start) };
    },
    async rename({ id, title, cwd }) { await renameSession(id, title, cwd ? { dir: cwd } : {}); },
    // (a process under a Claude Code that isn't one of this conversation's own, the conversation open in a terminal too, is that one's)
    ownerOf({ env, ancestors = [] }) {
      const id = env.CLAUDE_CODE_SESSION_ID, cli = /^\d+$/.test(env.CLAUDE_PID || '') ? Number(env.CLAUDE_PID) : 0; // (its Bash tool says which CLI ran it)
      return id && /^[0-9a-f-]{36}$/.test(id) ? { id, ...(cli ? { runtime: cli } : {}), ...(ancestors.some((a) => !a.own && /(?:^|\/)claude(?:\s|$)/.test(a.cmd)) ? { attached: true } : {}) } : {};
    },
    async agent({ prompt, cwd, tools = [], approve, system, sessionTools, signal }) {
      let text = '';
      await oneShot({ prompt, options: { cwd, tools, maxTurns: tools.length || sessionTools ? 30 : 1, persistSession: false, ...(system ? { systemPrompt: system } : {}),
        ...(sessionTools ? { allowedTools: [`mcp__${sessionTools.name}`], mcpServers: { [sessionTools.name]: { type: 'stdio', command: sessionTools.command, args: sessionTools.args, env: sessionTools.env } } } : {}),
        ...(approve ? { canUseTool: async (name, input) => { const ok = await approve({ name, input }); return ok === true ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: String(ok || 'Not allowed') }; } } : {}) } }, async (q) => {
        signal?.addEventListener('abort', () => { try { q.close(); } catch {} }, { once: true });
        for await (const m of q) {
          if (m.type === 'assistant' && !m.parent_tool_use_id && m.message.model !== '<synthetic>') text = textOf(m.message.content) || text;
          if (m.type === 'result') { if (m.subtype !== 'success') throw new Error(endOf(m).error || 'It stopped'); break; }
        }
      });
      return { text };
    },
    start: (a) => open(a),
    resume: (a) => open(a, { resume: a.id }),
    // (a copy of the conversation, up to the end of turn `at`, under an id of its own at its first message)
    async fork(a) {
      let at = pointAt(a.id); // (all of it, of one taken back since its last message: up to the rewind point)
      if (a.at) {
        at = pointOf(await getSessionMessages(a.id, { dir: a.cwd }), a.at, { after: true });
        if (!at) throw new Error('That point of the conversation is not in its transcript');
      }
      return open(a, { resume: a.id, fork: true, at });
    },
  };
}
