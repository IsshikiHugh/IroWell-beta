// What every engine's sessions have alike, done once: the sessions and their log, the queue and the moment a message is
// held, what runs and what waits for the user, titles and colours, branching, going back, ending and coming back. An
// engine (server/engines) is only asked for what its contract says, and only tells what happened; nothing here knows
// which one it is. (Claude's sessions still run in daemon.mjs, until they move over.)
//
// The log of a session (the daemon's `emit`) holds an engine's events as they are, { kind: 'ev', ev }, beside IroWell's
// own: created, init (its native id), user_text (a message as it is sent), state, queue, meta, unsent, rewound, error,
// narrow, suggest, closed, archived. An event also says
//   of      (turn.start) the user_text that the turn answers: shown already, so the turn's own `user` item is left out
//   past    it is the conversation from before, read again
//   ms      (turn.end) how long the turn took
// Text as it is written goes to the pages live, as partials: { op: 'text', item, of, text }.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { COLD_TOKENS, MAX_IMAGES, queuedSessionCommand, later } from '../shared.mjs';
import { KEEP_DAYS, accountKey, slotsOf } from '../usage.mjs';
import { OPS } from '../engines/contract.mjs';
import { openEngine } from '../engines/registry.mjs';
import { clip } from '../engines/util.mjs';

const MAX_TEXT = 20000; // (of one tool's output or diff: the log is replayed on every reconnect)
const IMAGE = /^image\/(png|jpeg|gif|webp)$/;
const OBJ = '\uFFFC'; // (where an image stands in a message's text)
// (what goes with a report that a background job ended; one of another kind says what it is itself)
const ENDED = 'This message was not written by the user: IroWell reports that something this session left running in the background has ended. Go on from it as the work needs; with nothing to do, say so in a line.';
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
// What the page may ask of an engine itself, by the contract's names; the rest IroWell asks for it.
const ASKABLE = Object.entries(OPS).filter(([name, o]) => o.scope === 'engine' && !['start', 'resume', 'fork', 'agent', 'ownerOf', 'history', 'read', 'rename'].includes(name)).map(([name]) => name);

// `engines`: their declarations. The daemon's part:
//   sessions, remote(), emit, partial, log       its table, the sessions still on a retiring daemon, its log and pages
//   resetEvents(sid, seqs)                        takes events out of the log
//   resolveDir, addFolder, saveMedia, shownOf, workOf
//   instructions(), skills()                      what every conversation is told, IroWell's skills
//   unpicked()                                    the paths of IroWell's skills the user doesn't pick (user-invocable: false)
//   toolsOf(sid)                                  IroWell's tools for that session, or for an agent of IroWell's (the contract's TOOLS_SERVER)
//   turnNotes(s)                                  [text] to go with a message (the user's changes to the progress list…)
//   toolRan(s, item)                              what there is to say about a tool that ran ('' for nothing)
//   suggests()                                    whether anyone wants a guess at the next message
//   commandRan(s, item, ended), ended(s, how)     for what the session leaves running (`how`: closed, lost — it ended by
//                                                 itself —, or archived after it had ended)
//   notesOf(text)                                 the notes of a report that IroWell sent as a message ([]: it is the user's)
//   defaultsOf(engine)                            what its new sessions start with here (Settings): for one reopened that chose nothing
//   viaOf(engine, id, turn)                       who sent the message that began a past turn of that conversation, when it
//                                                 was not the user ('autohost': Auto Host, ../autohost.mjs), else ''
export function createCore({ dir, hostName = '', engines, sessions, remote = () => new Map(), emit, partial, log = () => {}, holdMs = 0, signinMs = 15000, onAccount = () => {}, resetEvents, resolveDir, addFolder = () => {},
  saveMedia = () => ({}), shownOf = () => undefined, workOf = () => null, instructions = () => '', skills = () => [], toolsOf = () => null, turnNotes = () => [], toolRan = () => '', suggests = () => false,
  procsOf = () => [], commandRan = () => {}, ended = () => {}, notesOf = () => [], defaultsOf = () => null, viaOf = () => '', unpicked = () => [] }) {
  const declared = new Map(engines.map((e) => [e.id, e]));
  const running = new Map(); // engine id -> its operations
  const helpers = new Map(); // id of an agent of IroWell's own that runs -> { engine, cwd, title } (agent below)
  const api = (id) => {
    const engine = declared.get(id);
    if (!engine) throw new Error(`no engine ${id} on this server`);
    if (!running.has(id)) {
      const home = path.join(dir, 'engines', id);
      fs.mkdirSync(home, { recursive: true });
      running.set(id, openEngine(engine, { home, event: (sid, e) => (sid == null ? ofAccount(id, e) : sessions.has(sid) && onEvent(sessions.get(sid), e)), narrow: (sid, feature, why) => narrow(sessions.get(sid), feature, why), log: (text) => log(`[${id}]`, text), skills: () => skills() },
        (text) => log(`[${id}] breaks the contract:`, text)));
    }
    return running.get(id);
  };
  const mine = (s) => !!s && declared.has(s.engine);
  const own = () => [...sessions.values()].filter(mine);
  const openHere = (engine, id) => own().find((s) => s.engine === engine && s.nativeSessionId === id && !s.closed); // (the session that has it open)
  const open = (sid) => {
    const s = sessions.get(sid);
    if (!mine(s) || s.closed || s.starting) throw new Error('This session is not running');
    return s;
  };
  // Why a session lacks a feature ('' when it has it), and the refusal.
  const missing = (s, feature) => api(s.engine).missing(feature, s.id);
  const needs = (s, feature) => { const why = missing(s, feature); if (why) throw new Error(why); };

  // ---- what is kept of each session: how it shows, how it runs, what waits to be sent ----
  const recordFile = (engine, id) => path.join(dir, 'sessions', engine, `${createHash('sha256').update(id).digest('hex').slice(0, 32)}.json`);
  const recordOf = (engine, id) => (id && readJson(recordFile(engine, id))) || null;
  const records = (engine) => { try { const d = path.join(dir, 'sessions', engine); return fs.readdirSync(d).filter((f) => f.endsWith('.json')).map((f) => readJson(path.join(d, f))).filter((r) => r?.id); } catch { return []; } };
  function write(engine, id, change) {
    const file = recordFile(engine, id), tmp = `${file}.${process.pid}.tmp`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      fs.writeFileSync(tmp, JSON.stringify({ ...recordOf(engine, id), engine, id, ...change }), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
  }
  // A disk that won't take it (a full quota) never stops the conversation: said once, until a save goes through again.
  function save(s, change = {}) {
    if (!s.nativeSessionId) return;
    try {
      write(s.engine, s.nativeSessionId, { cwd: s.cwd, title: s.title, color: s.color, t: s.lastMsgAt || s.created, settings: s.choice, used: s.used, outbox: s.outbox, ...change });
      s.unsaved = false;
    } catch (e) {
      if (s.unsaved) return;
      s.unsaved = true;
      log(`[${s.id}] cannot be saved`, e);
      event(s, { kind: 'error', text: `IroWell cannot save this session's queue and settings: ${e.message}. The session goes on; free some space, or they are lost if the server restarts.` });
    }
  }

  // ---- the log ----
  const event = (s, e, replay) => emit(s.id, { engine: s.engine, nativeSessionId: s.nativeSessionId, ...e }, replay);
  const setState = (s, state) => { if (s.state !== state) { s.state = state; event(s, { kind: 'state', state }); } };
  // What it does by what it is in the middle of.
  const settleState = (s) => setState(s, s.pending.size ? 'waiting' : s.turn || s.announced ? 'running' : 'idle');
  const showQueue = (s) => { save(s); event(s, { kind: 'queue', items: s.outbox.filter((m) => m.qid !== s.announced).map((m) => ({ qid: m.qid, text: m.text, images: m.images.length, ...(m.via ? { via: m.via } : {}) })) }); };
  // An item as the log keeps it: no image data, no endless output.
  // (a message's last k images stand at its text's k marks, OBJ: placed, as the page sent them)
  const kept = (e) => { const placed = e.kind === 'user' && e.images ? Math.min(e.images.length, e.text.split(OBJ).length - 1) : 0; return { ...e, ...(e.output != null ? { output: clip(e.output, MAX_TEXT) } : {}), ...(e.files ? { files: e.files.map((f) => (f.diff ? { ...f, diff: clip(f.diff, 200000) } : f)) } : {}),
    ...(e.images ? { images: e.images.map((im, i) => ({ media_type: im.type, ...saveMedia({ media_type: im.type, data: im.data }), ...(i >= e.images.length - placed ? { placed: true } : {}) })) } : {}) }; };
  // A message that is IroWell's report of something that ended shows as what it is.
  function asNotes(e) {
    const notes = e.kind === 'user' ? notesOf(e.text) : [];
    return notes.length ? notes.map(({ source, title, body, status, exit }, i) => ({ type: 'item', kind: 'note', phase: 'end', id: `${e.id}:${i}`, turn: e.turn, at: e.at, source, title, body, status, exit })) : [e];
  }
  // Where each turn begins in the log (going back cuts there).
  const mark = (s, turn, seq) => { if (!s.begins.has(turn)) s.begins.set(turn, seq); };
  function narrow(s, feature, why) { if (s) { if (s.starting) s.early.push(() => narrow(s, feature, why)); else event(s, { kind: 'narrow', feature, why }); } }
  function ofAccount(id, e) {
    if (e.type === 'limits') return gotLimits?.(id, { windows: e.windows });
    if (e.type === 'account') gotSignin(id, e.account);
    partial('', { op: 'engine', engine: id, ev: e });
  }
  // Whether each engine with an account is signed in here, as its account last said: the page's notice (and a command
  // to sign in from a terminal, where the engine has one). Asked when a page connects (at most once a minute) and when
  // the engine reports its account; while one is signed out, asked again every `signinMs`, so the notice goes soon
  // after a sign-in elsewhere. An engine that can't answer (not installed) has no notice.
  const signins = new Map(); // engine id -> { signedIn, command? }
  let signinTimer = null, signinAt = 0;
  const who = new Map(); // engine id -> { key: whose its usage is (accountKey), at: when its account said so }
  const keyOf = (id, a) => (a?.signedIn === false ? '' : accountKey(a?.id || ((a?.email || a?.name) && `${id} ${a.email || a.name}`)));
  function gotSignin(id, a) {
    const now = { signedIn: a?.signedIn !== false, ...(a?.signedIn === false && a.command ? { command: a.command } : {}) }, was = signins.get(id);
    signins.set(id, now);
    if (a) who.set(id, { key: keyOf(id, a), at: Date.now() });
    onAccount(id, a || { signedIn: true }, a ? keyOf(id, a) : undefined);
    if (!was || was.signedIn !== now.signedIn || was.command !== now.command) partial('', { op: 'signin', engine: id, label: declared.get(id).label, ...now });
    clearTimeout(signinTimer);
    if ([...signins.values()].some((x) => !x.signedIn)) signinTimer = setTimeout(() => checkSignins(true), signinMs);
  }
  function checkSignins(outOnly = false) {
    if (!outOnly) { if (Date.now() - signinAt < 60e3 && ![...signins.values()].some((x) => !x.signedIn)) return; signinAt = Date.now(); }
    for (const [id, e] of declared) {
      if (e.supports.account !== true || (outOnly && signins.get(id)?.signedIn !== false)) continue;
      Promise.resolve().then(() => api(id).account()).then((a) => gotSignin(id, a), () => {});
    }
  }
  let gotLimits = null; // where the limits an engine reports by itself go (engineUsage, ../usage.mjs)
  const can = (id, feature) => !api(id).missing(feature);
  // The engines a process may belong to: those that have background tasks and run or ran conversations here. One that
  // runs counts at once (a scan on Linux keeps what it was told of a process); whether one ran here is looked at again
  // every few seconds (a scan asks for each process).
  let askedAt = 0, ran = new Set();
  const owners = () => {
    if (Date.now() - askedAt > 5000) {
      askedAt = Date.now();
      ran = new Set([...declared.keys()].filter((id) => fs.existsSync(path.join(dir, 'sessions', id))));
    }
    return [...declared.values()].filter((e) => e.supports.tasks === true && (running.has(e.id) || ran.has(e.id))).map((e) => e.id);
  };

  // ---- what an engine reports ----
  function onEvent(s, e) {
    if (s.closed) return;
    if (s.starting) return void s.early.push(() => onEvent(s, e)); // (its row comes first)
    switch (e.type) {
      case 'session':
        if (s.nativeSessionId === e.id) return;
        // (a conversation that starts over under a new id, taken back to its first message: the old one is no row of its own)
        if (s.nativeSessionId) try { write(s.engine, s.nativeSessionId, { hidden: true }); } catch {}
        s.nativeSessionId = e.id;
        event(s, { kind: 'init' });
        return save(s);
      case 'turn.start': {
        const of = e.by === 'user' ? s.announced : null; // (a turn the engine began by itself, while a message waits: not that message's)
        s.turn = e.turn;
        s.turnOf = of;
        s.turnStart = of ? s.turnStart ?? e.at ?? Date.now() : e.at || Date.now();
        if (of) s.announced = null;
        s.items.clear();
        s.turnSaid = '';
        s.turnAsked = of ? s.asked : null; // (what the user asked in it: a guess at the next message follows)
        s.guess?.abort();
        if (s.reportsSending && e.by === 'user') { s.reportTurn = { turn: e.turn, reports: s.reportsSending }; s.reportsSending = null; }
        mark(s, e.turn, of ? s.announcedSeq : event(s, { kind: 'ev', ev: e }));
        if (of) event(s, { kind: 'ev', ev: e, of });
        return settleState(s);
      }
      case 'item': {
        if (e.kind === 'user' && s.turnOf) return; // (shown as it was sent)
        const was = s.items.get(e.id);
        // (what runs now: its text so far, for a page that connects; a step's kind and command, for stopIfSleeping)
        if (e.phase === 'end') s.items.delete(e.id);
        else s.items.set(e.id, { of: was?.of, text: was?.text || '', kind: e.kind, since: was?.since || Date.now(), ...(e.kind === 'tool' ? { tool: e.tool, command: e.command, parent: e.parent } : e.parent ? { parent: e.parent } : {}) });
        for (const x of asNotes(e)) event(s, { kind: 'ev', ev: kept(x) });
        if (e.kind === 'text' && e.phase === 'end' && !e.parent) s.said = s.turnSaid = e.text;
        if (e.kind === 'tool' && e.phase !== 'update') {
          if (e.tool === 'command') commandRan(s, e, e.phase === 'end');
          const say = e.phase === 'end' && toolRan(s, e);
          if (say) s.notes.push(say);
        }
        return;
      }
      case 'delta': {
        const i = s.items.get(e.item);
        if (i) { i.of = e.of; i.text += e.text; }
        return partial(s.id, { op: 'text', item: e.item, of: e.of, text: e.text });
      }
      case 'turn.end': {
        const ms = Date.now() - (s.turnStart || Date.now());
        s.turn = s.turnOf = s.turnStart = null;
        s.lastTurn = e.turn;
        if (e.how === 'done' && s.turnAsked && s.turnSaid && missing(s, 'suggest') && !missing(s, 'helper.agent')) void guess(s, e.turn, s.turnAsked, s.turnSaid);
        s.answeredAt = Date.now();
        s.items.clear();
        s.pending.clear();
        for (const [k, n] of [['input', e.tokens.input], ['cache', (e.tokens.cached || 0) + (e.tokens.written || 0)], ['output', e.tokens.output], ['cost', e.cost], ['ms', ms]]) if (n != null) s.used[k] = (s.used[k] || 0) + n;
        event(s, { kind: 'ev', ev: e, ms });
        event(s, { kind: 'stats', ...statsOf(s) });
        settleState(s);
        save(s);
        s.reportsHeld = false;
        if (s.reportTurn?.turn === e.turn) { for (const r of s.reportTurn.reports) r.answered?.({ how: e.how, error: e.error, text: s.turnSaid || '' }); s.reportTurn = null; }
        s.onEnd?.();
        // (on the next tick: a turn that ends because the session is gone is followed by that, and nothing more is sent)
        return void setImmediate(() => void drain(s));
      }
      case 'ask': s.pending.set(e.id, e); event(s, { kind: 'ev', ev: e }); return settleState(s);
      case 'ask.done': s.pending.delete(e.id); event(s, { kind: 'ev', ev: e }); return settleState(s);
      case 'settings': s.settings = { ...s.settings, ...e.settings }; return void event(s, { kind: 'ev', ev: e });
      case 'context': s.context = { used: e.used, max: e.max, pct: (e.used / e.max) * 100 }; return void event(s, { kind: 'stats', ...statsOf(s) });
      case 'tasks': s.tasks = new Map(e.tasks.map((t) => [t.id, t])); return showTasks(s);
      case 'title': if (!s.named) retitle(s, e.text); return;
      case 'suggestion': if (suggests() && !s.turn && !s.outbox.length && (!e.turn || e.turn === s.lastTurn)) event(s, { kind: 'suggest', text: e.text.slice(0, 200) }); return;
      case 'gone': return lost(s, e.why);
      case 'limits': case 'account': return ofAccount(s.engine, e);
      default: event(s, { kind: 'ev', ev: e.text != null ? { ...e, text: clip(e.text, MAX_TEXT) } : e });
    }
  }
  const TASK = { command: 'local_bash', agent: 'local_agent', other: 'other' };
  const tasksOf = (s) => [...s.tasks.values()].filter((t) => t.state === 'running').map((t) => ({ id: t.id, description: t.text, type: TASK[t.kind], status: 'running', started: t.since, background: true }));
  const showTasks = (s) => partial(s.id, { op: 'tasks', tasks: tasksOf(s), procs: procsOf(s) });
  function retitle(s, title) { s.title = title.trim().slice(0, 120) || s.title; save(s); event(s, { kind: 'meta', title: s.title }); }

  // ---- starting, coming back, branching ----
  const starting = new Map(), asked = new Map(); // native id -> the resume under way; a page's nonce -> its session
  async function start(op, args, sid = randomUUID().slice(0, 8)) {
    const engine = api(args.engine), cwd = resolveDir(args.cwd);
    if (!cwd) throw new Error(`Not a directory on this host: ${args.cwd}`);
    const choice = Object.fromEntries(Object.entries(args.settings || {}).filter(([, v]) => v));
    const s = { id: sid, engine: args.engine, nativeSessionId: op === 'resume' ? args.id : null, cwd, title: args.title || 'New session', named: !!args.named, color: args.color || null,
      choice, settings: {}, state: 'idle', created: Date.now(), starting: true, early: [], begins: new Map(), items: new Map(), pending: new Map(), tasks: new Map(), bash: new Map(), reports: [], notes: [],
      outbox: args.outbox || [], sent: new Set(args.sent || []), used: op === 'start' ? {} : { ...args.used }, turn: null, announced: null };
    s.done = new Promise((resolve) => { s.finished = resolve; });
    sessions.set(sid, s);
    try {
      s.run = await engine[op]({ sid, cwd, instructions: instructions(), skills: skills(), tools: toolsOf(sid), ...(Object.keys(choice).length ? { settings: choice } : {}), ...(args.env ? { env: args.env } : {}),
        ...(args.id ? { id: args.id } : {}), ...(args.at ? { at: args.at } : {}) });
    } catch (e) { sessions.delete(sid); s.finished(); throw e; }
    addFolder(cwd);
    event(s, { kind: 'created', cwd, title: s.title, nonce: args.nonce, color: s.color, choice, resumed: op !== 'start' });
    if (s.nativeSessionId) event(s, { kind: 'init' });
    s.starting = false;
    if (op !== 'start') {
      let first = '';
      if (!missing(s, 'history')) try {
        for (const e of (await engine.read({ id: args.id, cwd })).events) { if (!first && e.type === 'item' && e.kind === 'user') first = e.text.trim(); past(s, e, args.at); }
      } catch (e) { event(s, { kind: 'error', text: `The conversation so far could not be read: ${e.message}` }); }
      // (no title given, none kept here: named by its first message, as a new session is)
      if (!args.title && first) retitle(s, first.split('\n')[0].slice(0, 60));
      event(s, { kind: 'sys', subtype: op === 'fork' ? 'branched' : 'resumed' });
    }
    for (const f of s.early.splice(0)) f();
    save(s, { hidden: false });
    if (s.outbox.length) { s.recovering = true; showQueue(s); }
    if (!missing(s, 'model.list')) engine.models({ cwd }).then((r) => { s.models = r; }, () => {}); // (how long its context stays cached)
    return s;
  }
  // A past event, with who sent the message of a turn when it was not the user (viaOf).
  const sentBy = (engine, id, e) => { const via = e.type === 'item' && e.kind === 'user' && e.turn && viaOf(engine, id, e.turn); return via ? { ...e, via } : e; };
  // One event of the conversation as it was before: shown, not acted on.
  function past(s, e, until) {
    if (s.pastOver) return;
    e = sentBy(s.engine, s.nativeSessionId, e);
    if (e.type === 'turn.end') { s.lastTurn = e.turn; s.answeredAt = e.at || 0; if (until && e.turn === until) s.pastOver = true; }
    for (const x of e.type === 'item' ? asNotes(e).map(kept) : [e]) { const seq = event(s, { kind: 'ev', ev: x, past: true }, true); if (e.turn) mark(s, e.turn, seq); }
  }
  async function resume(args, sid) {
    const { engine, nativeSessionId: id } = args;
    const here = openHere(engine, id);
    if (here) return { sid: here.id, existing: true };
    const there = [...remote()].find(([, r]) => r.engine === engine && r.nativeSessionId === id && !r.closed);
    if (there) return { sid: there[0], existing: true };
    const key = `${engine}:${id}`;
    // (what it chose, else what this conversation last ran with here, else the defaults from Settings)
    const r = recordOf(engine, id), chose = (x) => (x && Object.values(x).some(Boolean) ? x : null);
    const settings = chose(args.settings) || chose(r?.settings) || chose(defaultsOf(engine)) || undefined;
    if (!starting.has(key)) starting.set(key, start('resume', { ...r, named: true, ...args, settings, id }, sid).then((s) => ({ sid: s.id })).finally(() => starting.delete(key)));
    return starting.get(key);
  }

  // ---- messages: one turn each, in order ----
  const busy = (s) => !!(s.starting || s.turn || s.announced || s.pending.size || s.outbox.length || (s.reports.length && !s.reportsHeld) || s.recovering || s.sending || s.command || s.leaving);
  // A conversation whose cached context is gone by now (see the daemon's coldContext): { idle, tokens }, or null.
  function cold(s, text) {
    // (the model it runs: its id, else the engine's default, as the list names them)
    const list = s.models?.models || [], ms = (list.find((m) => m.id === (s.choice.model || s.settings.model)) || list.find((m) => m.id === s.models.default) || list.find((m) => m.cacheMs))?.cacheMs;
    if (!ms || busy(s) || /^\/compact(\s|$)/.test(text.trim())) return null;
    const idle = s.answeredAt ? Date.now() - s.answeredAt : 0;
    return idle >= ms && (s.context?.used || 0) >= COLD_TOKENS ? { idle, tokens: s.context.used } : null;
  }
  const message = (input) => ({ qid: input.messageId || randomUUID(), text: String(input.text || ''), images: (Array.isArray(input.images) ? input.images : []).filter((im) => IMAGE.test(im?.media_type) && typeof im.data === 'string').slice(0, MAX_IMAGES),
    skills: input.skills || [], shown: shownOf(input.shown), ...(input.via ? { via: input.via } : {}) });
  async function send(s, input) {
    if (s.leaving) throw new Error('Wait for the session to finish closing');
    const m = message(input);
    if (!m.text.trim() && !m.images.length) return;
    if (m.images.length) needs(s, 'input.images');
    if (s.sent.has(m.qid)) return;
    const was = input.cold === 'ask' && cold(s, m.text);
    if (was) return { cold: was };
    s.sent.add(m.qid);
    if (s.sent.size > 500) s.sent.delete(s.sent.values().next().value);
    s.recovering = false; // (a queue that was held goes on, in its order, with this message behind it)
    const quiet = !busy(s);
    if (input.cold === 'compact' && quiet) s.outbox.push(message({ text: '/compact' }));
    s.outbox.push(m);
    if (quiet && s.outbox.length === 1 && holdMs > 0 && input.hold !== false && !isCompact(s, m)) { // held for a moment: a Stop before then takes it back
      announce(s, m);
      s.hold = later('hold', holdMs, () => { s.hold = null; void drain(s); }); // (the tests: fire('hold'))
      return showQueue(s);
    }
    if (s.hold) { clearTimeout(s.hold); s.hold = null; }
    showQueue(s);
    await drain(s);
  }
  function announce(s, m) {
    s.turnStart = s.lastMsgAt = Date.now();
    s.announced = m.qid;
    s.asked = m.text;
    s.announcedSeq = event(s, { kind: 'user_text', text: m.text, uuid: m.qid, images: m.images.map((im) => ({ media_type: im.media_type, ...saveMedia(im), placed: !!im.placed, label: im.label })), shown: m.shown, ...(m.via ? { via: m.via } : {}) });
    if (!s.named && s.title === 'New session') retitle(s, m.text.trim().split('\n')[0].slice(0, 60));
    settleState(s);
  }
  // The message held is taken back, as if never sent: { ...the message, parts, first (the one a new session began with) }.
  function takeBack(s) {
    clearTimeout(s.hold); s.hold = null;
    const m = s.outbox.shift();
    retract(s);
    settleState(s);
    showQueue(s);
    void drain(s);
    return { ...m, parts: [m], ...(m.qid === s.opening ? { first: true } : {}) };
  }
  // The message shown as sent is taken back, as if never sent.
  function retract(s, more) {
    if (!s.announced) return;
    event(s, { kind: 'unsent', uuid: s.announced, ...more });
    resetEvents(s.id, [s.announcedSeq]);
    s.announced = s.turnStart = null;
  }
  const isCompact = (s, m) => /^\/compact(\s|$)/.test(m.text.trim()) && !m.images.length && !missing(s, 'compact');
  async function drain(s) {
    if (s.closed || s.leaving || s.hold || s.starting || s.turn || s.pending.size || s.recovering || s.sending || s.command) return;
    if (!s.outbox.length && (!s.reports.length || s.reportsHeld)) return;
    // (what ended meanwhile is told after the messages you queued, all of it together)
    const reports = s.outbox.length ? null : s.reports.splice(0);
    const m = reports ? message({ text: reports.map((r) => r.text).join('\n\n') }) : s.outbox.shift();
    if (m.command) {
      s.command = m.command.name;
      showQueue(s);
      try { await COMMANDS[m.command.name](s, m.command.args); } catch (e) { event(s, { kind: 'error', text: `/${m.command.name}: ${e.message}` }); }
      s.command = null;
      return void drain(s);
    }
    s.sending = true;
    let why = null;
    try {
      const compact = !reports && isCompact(s, m);
      if (reports) {
        s.announced = m.qid;
        s.turnStart = Date.now();
        notesOf(m.text).forEach((n, i) => { const seq = event(s, { kind: 'notify', ...n, uuid: m.qid, turn: !i }); if (!i) s.announcedSeq = seq; });
        settleState(s);
      } else if (!compact && !s.announced) announce(s, m); // (a compaction is no message: it shows as its line)
      if (!reports) showQueue(s);
      if (compact) await s.run.compact({ text: m.text.trim().slice('/compact'.length).trim() || undefined });
      else {
        const notes = [...turnNotes(s), ...s.notes.splice(0), ...new Set((reports || []).map((r) => r.note || ENDED))];
        const { model, effort } = missing(s, 'model.switch') ? {} : s.choice;
        // (the images placed in the text last, in their order: the contract's k last images stand at the text's k marks)
        const images = [...m.images.filter((im) => !im.placed), ...m.images.filter((im) => im.placed)].map((im) => ({ type: im.media_type, data: im.data }));
        // (a report whose sender waits for the answer: told when the turn it begins ends, `answered`)
        if (reports?.some((r) => r.answered)) s.reportsSending = reports;
        const { turn } = await s.run.send({ text: m.text, ...(notes.length ? { notes } : {}), ...(images.length ? { images } : {}),
          ...(m.skills.length && !missing(s, 'input.commands') ? { skills: m.skills } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}) });
        if (s.reportsSending) { s.reportTurn = { turn, reports: s.reportsSending }; s.reportsSending = null; } // (its turn.start not heard yet)
      }
      for (const r of reports || []) r.done?.();
    } catch (e) { why = e; }
    s.sending = false;
    s.reportsSending = null; // (not taken: they wait in the queue again, below)
    if (!why || s.closed) return void drain(s);
    // The engine did not take it: it waits at the head of the queue, until the next message or its own Send now.
    log(`[${s.id}] not sent`, why);
    retract(s);
    if (reports) { s.reports.unshift(...reports); s.reportsHeld = true; } else { s.outbox.unshift(m); s.recovering = true; }
    settleState(s);
    showQueue(s);
    event(s, { kind: 'error', text: reports ? `The engine was not told that a background job has ended: ${why.message}. It is told after the next turn.` : `Not sent: ${why.message}. The message is kept in the queue.` });
  }
  // The commands that change the session wait their turn in the queue like a message. The pages that have it open are
  // told what to open instead (live only: a replayed log must not move anyone).
  const COMMANDS = {
    async branch(s, title) { const { sid } = await branch({ sid: s.id, title }); partial(s.id, { op: 'branched', to: sid }); },
    async detach(s) { await handlers.close(null, { sid: s.id }); },
    // What was queued behind it goes on in a fresh session, with the same title and settings.
    async clear(s) {
      const rest = s.outbox.splice(0);
      while (rest[0]?.command) rest.shift();
      let next = null;
      try { if (rest.length) next = await start('start', { engine: s.engine, cwd: s.cwd, title: s.title, named: true, settings: { ...s.choice, ...(s.settings.access ? { access: s.settings.access } : {}) } }); }
      catch (e) { s.outbox = rest; showQueue(s); throw e; } // (the folder is gone, say: they stay here)
      partial(s.id, { op: 'cleared', next: next?.id || null });
      await handlers.archive(null, { sid: s.id });
      if (!next) return;
      next.outbox = rest;
      showQueue(next);
      void drain(next);
    },
  };
  async function branch({ sid, nativeSessionId: id, at, title, nonce, engine, cwd }) {
    const s = sessions.get(sid), from = s?.nativeSessionId || id;
    if (!from) throw new Error('Nothing to branch yet: send a message first');
    if (s) needs(s, 'fork');
    if (s?.turn && !s.lastTurn && !at) throw new Error('Nothing to branch yet: wait for the first answer');
    const r = s || recordOf(engine, from) || { engine, cwd, title: 'Session' };
    const next = await start('fork', { engine: r.engine, cwd: r.cwd, id: from, at: at || (s?.turn ? s.lastTurn : undefined), nonce, named: true, title: String(title || '').trim().slice(0, 120) || `${r.title} (branch)`, settings: s ? s.choice : r.settings, color: undefined });
    return { sid: next.id };
  }

  // ---- ending ----
  const textOf = (messages) => { const parts = messages.filter((m) => !m.command); return parts.length ? { text: parts.map((m) => m.text).join('\n\n'), parts, skills: parts.flatMap((m) => m.skills || []) } : null; };
  function over(s) {
    clearTimeout(s.hold); clearTimeout(s.reportTimer);
    for (const r of [...s.reports, ...(s.reportTurn?.reports || []), ...(s.reportsSending || [])]) r.answered?.({ how: 'gone' });
    s.reportTurn = s.reportsSending = null;
    s.hold = null;
    s.reports = [];
    s.bash.clear();
    s.pending.clear();
    s.turn = null;
    s.closed = true;
    s.finished();
    s.onEnd?.();
  }
  // Its engine's side ended on its own: its row shows it, with Reattach, and keeps what was queued.
  function lost(s, why) {
    retract(s);
    event(s, { kind: 'error', text: `${why}. Reattach to go on; nothing was sent again.` });
    setState(s, 'ended');
    save(s);
    over(s);
    ended(s, 'lost');
  }
  async function leave(s, { quietly = false } = {}) {
    if (s.leaving) throw new Error('This session is already closing');
    s.leaving = true;
    clearTimeout(s.hold); s.hold = null;
    retract(s);
    try { await s.run.stop(); } catch (e) { if (!s.closed) { s.leaving = false; throw e; } }
    const left = s.outbox;
    s.outbox = [];
    if (s.closed) return left;
    save(s);
    if (!quietly) { if (left.length) event(s, { kind: 'queue', items: [] }); setState(s, 'ended'); }
    over(s);
    if (!quietly) { event(s, { kind: 'closed' }); ended(s, 'closed'); }
    return left;
  }

  // ---- the page's commands ----
  // Of a session that runs, or of one that only its record tells of.
  const known = ({ sid, engine, nativeSessionId: id }) => {
    const s = sessions.get(sid);
    if (mine(s)) return { s, engine: s.engine, id: s.nativeSessionId };
    if (!declared.has(engine) || !id) throw new Error('No such session');
    return { s: null, engine, id };
  };
  const handlers = {
    // What each engine is called and what it supports, for the page (a feature: true, or { can, why }).
    engines: () => engines.map(({ id, label, vendor, icon, supports: has }) => ({ id, label, vendor, ...(icon ? { icon } : {}), supports: has })),
    // An operation of an engine itself (its models, its account…), by the contract's name.
    async engine(_c, { engine, op, args = {} }) {
      if (!ASKABLE.includes(op)) throw new Error(`no such operation: ${op}`);
      const run = api(engine)[op];
      if (!run) throw new Error(OPS[op].for.map((f) => api(engine).missing(f)).find(Boolean));
      if (op !== 'commands') return run(args);
      // (IroWell's skills that are not for the user to pick, user-invocable: false, are left out for every engine, as
      // Claude Code leaves them out itself)
      const r = await run(args), hidden = new Set(unpicked());
      return { ...r, commands: r.commands.filter((c) => !c.path || !hidden.has(c.path)) };
    },
    async new(_c, args) {
      if (!args.blank && !String(args.text || '').trim() && !args.images?.length) throw new Error('First message is empty');
      if (args.nonce && asked.has(args.nonce)) return asked.get(args.nonce);
      const title = typeof args.title === 'string' ? args.title.trim().slice(0, 120) : '';
      const work = start('start', { ...args, id: undefined, title, named: !!title }).then((s) => {
        if (!args.blank) { s.opening = args.messageId || randomUUID(); void send(s, { ...args, messageId: s.opening }).catch((e) => event(s, { kind: 'error', text: e.message })); }
        return { sid: s.id };
      });
      if (args.nonce) asked.set(args.nonce, work);
      return work;
    },
    resume: (_c, args) => resume(args),
    branch: (_c, args) => branch(args),
    send: (_c, args) => send(open(args.sid), args),
    async queue(_c, { sid, op, qid, text, ifBusy }) {
      const s = open(sid);
      if (s.leaving) throw new Error('Wait for the session to finish closing');
      if (op === 'add') {
        const command = queuedSessionCommand(text);
        if (!command) throw new Error('That command can\'t be queued');
        if (ifBusy && !busy(s)) return { runNow: true };
        s.outbox.push({ ...message({ text: text.trim() }), command });
        showQueue(s);
        return void drain(s);
      }
      const i = s.outbox.findIndex((m) => m.qid === qid && m.qid !== s.announced);
      if (i < 0) throw new Error('That message is no longer queued');
      const [m] = s.outbox.splice(i, 1);
      if (op === 'remove') { if (!s.outbox.length) s.recovering = false; showQueue(s); return { ...m, parts: [m] }; }
      const held = !!s.hold; // (the message held goes first: it is the turn this one cuts short)
      clearTimeout(s.hold); s.hold = null;
      s.outbox.splice(held ? 1 : 0, 0, m);
      s.recovering = false;
      showQueue(s);
      if (held) await drain(s);
      if (s.turn) await s.run.interrupt(); else if (!held) await drain(s);
    },
    // Stop. A message still held is taken back instead, its text returned for the input (for a page that puts it back:
    // `reclaim`); the first message of a new session takes the session with it (archived, as if never started).
    async interrupt(_c, { sid, reclaim }) {
      const s = open(sid);
      if (s.hold) {
        if (!reclaim) { clearTimeout(s.hold); s.hold = null; return drain(s); }
        const unsent = takeBack(s);
        if (unsent.first) void handlers.archive(null, { sid }).catch((e) => log(`[${sid}] archive`, e.message));
        return { unsent };
      }
      if (s.turn) await s.run.interrupt();
    },
    async answer(_c, { sid, rid: id, choice, answers, reason }) {
      const s = open(sid);
      if (!s.pending.has(id)) throw new Error('This request has already been answered or expired');
      await s.run.answer({ id, ...(choice ? { choice } : {}), ...(answers ? { answers } : {}), ...(reason?.trim() ? { reason: reason.trim().slice(0, 4000) } : {}) });
    },
    // The model and effort the next message goes to.
    choose(_c, { sid, model, effort }) {
      const s = open(sid);
      needs(s, 'model.switch');
      s.choice = { ...s.choice, ...(model !== undefined ? { model: model || undefined, effort: undefined } : {}), ...(effort !== undefined ? { effort: effort || undefined } : {}) };
      save(s);
      event(s, { kind: 'meta', choice: s.choice });
    },
    async setAccess(_c, { sid, access }) {
      const s = open(sid);
      needs(s, 'access');
      const r = await s.run.setAccess({ access });
      s.choice = { ...s.choice, access };
      save(s);
      event(s, { kind: 'meta', choice: s.choice });
      return s.turn ? r : { from: 'now' };
    },
    // The turn from `turn` on and all after it, taken back. A turn that runs is stopped first. A message still held
    // (`qid`, the message rewound to) never reached the engine: taken back, that is all there is to do; one held behind
    // an earlier message rewound to comes back too ({ unsent }: for the input, after that one).
    async rewind(_c, { sid, turn, qid }) {
      const s = open(sid);
      if (s.hold && qid && qid === s.announced) return { unsent: takeBack(s) };
      needs(s, 'rewind');
      const from = s.begins.get(turn);
      if (from == null) throw new Error('That turn is no longer in the conversation');
      if (s.sending || s.command) throw new Error('A message is being sent: try again in a moment');
      const unsent = s.hold ? takeBack(s) : null;
      s.command = 'rewind'; // (nothing of the queue goes meanwhile)
      try {
        if (s.turn) { const stopped = new Promise((r) => { s.onEnd = r; }); await s.run.interrupt(); if (s.turn) await stopped; s.onEnd = null; }
        await s.run.rewind({ to: turn });
        for (const [t, seq] of s.begins) if (seq >= from) s.begins.delete(t);
        s.lastTurn = [...s.begins.keys()].at(-1);
        s.answeredAt = 0; // (how long the conversation is now, the engine tells after its next turn)
        event(s, { kind: 'rewound', from });
      } finally { s.command = null; void drain(s); }
      if (unsent) return { unsent };
    },
    rename(_c, args) {
      const { s, engine, id } = known(args), title = String(args.title || '').trim().slice(0, 120);
      if (!title) return;
      if (s) { s.named = true; retitle(s, title); } else { write(engine, id, { title }); emit(args.sid, { kind: 'meta', engine, nativeSessionId: id, title }); }
      if (id && !api(engine).missing('history.rename', s?.id)) return api(engine).rename({ id, title, cwd: s?.cwd }).catch((e) => log(`[${engine}] rename`, e.message));
    },
    setColor(_c, args) {
      const { s, engine, id } = known(args), color = args.color || null;
      if (s) { s.color = color; save(s); } else write(engine, id, { color });
      emit(args.sid, { kind: 'meta', engine, nativeSessionId: id, color });
    },
    async close(_c, { sid, reclaim }) {
      const unsent = textOf(await leave(open(sid)));
      if (!unsent) return;
      if (reclaim) return { unsent };
      partial(sid, { op: 'unsent-input', ...unsent });
    },
    async archive(_c, args) {
      const { s, engine, id } = known(args);
      if (s && !s.closed) await leave(s);
      else if (id) ended({ id: args.sid, engine, nativeSessionId: id, cwd: s?.cwd }, 'archived'); // (what it left running when it ended)
      if (id) write(engine, id, { hidden: true });
      emit(args.sid, { kind: 'archived', engine, nativeSessionId: id });
    },
    async history(_c, { engine, cwd, cursor, limit, all }) {
      if (api(engine).missing('history')) throw new Error(api(engine).missing('history'));
      const { sessions: list, cursor: next } = await api(engine).history({ ...(cwd ? { cwd } : {}), ...(cursor ? { cursor } : {}), limit: limit || 50, ...(all ? { all: true } : {}) });
      // (one IroWell ran, its record kept: not in another client unless the engine says so)
      return { data: list.map((x) => { const r = recordOf(engine, x.id); return { engine, nativeSessionId: x.id, title: r?.title || x.title, cwd: x.cwd, lastModified: x.at, gitBranch: x.branch, inUse: x.inUse === 'unknown' && r?.cwd ? 'no' : x.inUse, openAs: own().find((s) => s.nativeSessionId === x.id && !s.closed)?.id }; }), nextCursor: next || null };
    },
    // The conversation of one that isn't open here, as its log would have it.
    async transcript(_c, { engine, nativeSessionId: id, cwd }) {
      const { events } = await api(engine).read({ id, ...(cwd ? { cwd } : {}) });
      return events.map((e) => sentBy(engine, id, e)).flatMap((e) => (e.type === 'item' ? asNotes(e).map(kept) : [e])).map((ev) => ({ kind: 'ev', ev, past: true }));
    },
    stats: (_c, { sid }) => statsOf(open(sid)),
    // /status and /mcp: the session, the account and the MCP servers, as the page shows Claude's.
    async status(_c, { sid }) {
      const s = open(sid), engine = api(s.engine), st = statsOf(s);
      const [who, mcp] = await Promise.all([can(s.engine, 'account') ? engine.account().catch(() => null) : null,
        can(s.engine, 'mcp.status') ? engine.mcp({ cwd: s.cwd, ...(s.nativeSessionId ? { id: s.nativeSessionId } : {}) }).then((r) => r.servers, () => null) : null]);
      return { engine: s.engine, nativeSessionId: s.nativeSessionId, cwd: s.cwd, model: st.model, state: s.state, host: hostName,
        ...(who ? { account: { email: who.email, organization: who.name, subscriptionType: who.plan } } : {}),
        ...(mcp ? { mcp: mcp.map((x) => ({ name: x.name, status: x.state, ...(x.why ? { error: x.why } : {}) })) } : {}) };
    },
    // /usage: the plan's limits, and what this conversation used, as every engine's (daemon.mjs).
    async usage(_c, { sid }) {
      const s = open(sid), { input = 0, cache = 0, output = 0, cost = null } = s.used, engine = api(s.engine);
      const [who, { windows }] = await Promise.all([can(s.engine, 'account') ? engine.account() : {}, can(s.engine, 'usage.limits') ? engine.limits() : { windows: [] }]);
      const named = windows.map(({ label, ...w }, i) => (w.minutes && windows.findIndex((x) => x.minutes === w.minutes) === i ? w : { ...w, label })); // (the length says it, but for a second one as long)
      return { plan: who.plan || '', windows: named, models: input || output ? [{ model: statsOf(s).model || '', input: input - cache, cache, output, cost }] : [] };
    },
    async context(_c, { sid }) { const s = open(sid); needs(s, 'context'); return s.run.context(); },
    activity(_c, { sid }) { const s = open(sid); return { state: s.state, turnStart: s.turnStart, tasks: tasksOf(s), procs: procsOf(s) }; },
    async stopTask(_c, { sid, taskId }) { await open(sid).run.stopTask({ id: taskId }); },
  };
  // ---- a guess at the next message, for an engine that doesn't make one itself: one quick question to its helper
  // agent after a turn of the user's, at most two at once, none past a minute ----
  const guessing = new Set();
  async function guess(s, turn, asked, said) {
    if (!suggests()) return;
    const stop = s.guess = new AbortController(), timer = setTimeout(() => stop.abort(), 60000);
    guessing.add(stop);
    if (guessing.size > 2) { const old = guessing.values().next().value; guessing.delete(old); old.abort(); }
    const prompt = 'This is the end of a session between a user and a coding assistant.\n\n'
      + `User: ${asked.slice(-1500)}\n\nAssistant: ${said.slice(-3000)}\n\n`
      + 'Write the message the user will most likely send next: a natural follow-up request, at most 15 words, '
      + 'in the user\'s language, no quotes. Reply with only that message. Reply with just - only if the work is '
      + 'clearly finished and nothing would naturally follow.';
    let text = '';
    try { ({ text } = await api(s.engine).agent({ prompt, cwd: s.cwd, quick: true, signal: stop.signal })); } catch (e) { if (!stop.signal.aborted) log(`[${s.id}] guess: ${e.message}`); return; } finally { clearTimeout(timer); guessing.delete(stop); if (s.guess === stop) s.guess = null; }
    text = String(text || '').trim().split('\n')[0].replace(/^["'“]|["'”]$/g, '').trim();
    if (text && text !== '-' && !stop.signal.aborted && suggests() && s.lastTurn === turn && !s.turn && !s.outbox.length) event(s, { kind: 'suggest', text: text.slice(0, 200) });
  }
  // What the page's status line shows.
  const statsOf = (s) => {
    const work = workOf(s), { input, output, cost, ms } = s.used;
    return { engine: s.engine, nativeSessionId: s.nativeSessionId, cwd: s.cwd, title: s.title, ctx: s.context || null, work, branch: work?.branch, model: s.choice.model || s.settings.model, effort: s.choice.effort || s.settings.effort,
      session: input == null ? null : { inTok: input, outTok: output, cost, durationMs: ms } };
  };

  return {
    // (a command's `id` is its request's: a conversation is named by `nativeSessionId`, a request to the user by `rid`)
    handlers, has: (engine) => declared.has(engine), ids: () => [...declared.keys()],
    // Whose a process is, by its environment (`vars`), as an engine says: { engine, id, attached }, or null. Asked of the
    // engines that keep conversations here; `engine`: of that one alone, with the processes above it (`ancestors`).
    ownerOf(vars, ancestors, engine) {
      for (const id of engine ? [engine] : owners()) {
        if (declared.get(id)?.supports.tasks !== true) continue; // (an engine with no tasks says nothing of processes)
        const r = api(id).ownerOf({ env: vars, ...(ancestors ? { ancestors } : {}) });
        if (r.id) return { engine: id, id: r.id, attached: !!r.attached, ...(r.runtime ? { runtime: r.runtime } : {}) };
      }
      return null;
    },
    report(s) { s.reportsHeld = false; void drain(s); },
    // ---- the conversations here, for IroWell's tools (daemon.mjs: sessionTool) ----
    // Every engine's past conversations ({ engine, id, title, cwd, at, inUse, open: the session that runs it here }), the
    // newest first. (`query`: of the id, folder or title)
    async conversations({ query = '', limit = 400 } = {}) {
      const q = String(query).toLowerCase(), out = [];
      for (const [engine, e] of declared) {
        if (e.supports.history !== true) continue;
        let list = [];
        try { list = (await api(engine).history({ limit: 400 })).sessions; } catch (err) { log(`[${engine}] its conversations: ${err.message}`); continue; }
        for (const x of list) out.push({ engine, ...x });
      }
      // (one that runs here and is too new for its engine's list yet)
      for (const s of own()) if (s.nativeSessionId && !s.closed && !out.some((x) => x.engine === s.engine && x.id === s.nativeSessionId)) out.push({ engine: s.engine, id: s.nativeSessionId, title: s.title, cwd: s.cwd, at: s.lastMsgAt || s.created });
      for (const x of out) { const s = openHere(x.engine, x.id); if (s) Object.assign(x, { open: s, title: s.named ? s.title : x.title || s.title }); }
      return out.filter((x) => !q || [x.id, x.cwd, x.title].some((v) => String(v || '').toLowerCase().includes(q))).sort((a, b) => b.at - a.at).slice(0, limit);
    },
    // The conversation an id (or its start) names: one of conversations(), or it throws.
    async find(prefix) {
      const p = String(prefix || '').trim();
      if (p.length < 4) throw new Error('Give a session’s id, or at least its first 8 characters (list_sessions shows them)');
      const hits = (await this.conversations()).filter((x) => x.id.startsWith(p));
      if (hits.length > 1 && !hits.some((x) => x.id === p)) throw new Error(`"${p}" is the start of ${hits.length} sessions’ ids: ${hits.map((x) => x.id).join(', ')}`);
      if (!hits.length) throw new Error(`No session here has an id that starts with "${p}"`);
      return hits.find((x) => x.id === p) || hits[0];
    },
    // Its events (the contract's `read`).
    async read(x) {
      if (missing({ engine: x.engine, id: null }, 'history')) throw new Error(`${declared.get(x.engine).label} can’t read its conversations`);
      return (await api(x.engine).read({ id: x.id, cwd: x.cwd })).events.map((e) => sentBy(x.engine, x.id, e));
    },
    // Stops the turn of session `sid` when all it does is wait: its only steps under way are commands of its own (no
    // subagent's) that `test(command)` passes, nothing is written or asked meanwhile. Looked at and stopped in one go, so
    // nothing else begins in between. Whether it was stopped.
    async stopIfSleeping(sid, test) {
      const s = sessions.get(sid);
      if (!mine(s) || s.closed || s.starting) throw new Error('That session does not run on this daemon');
      const steps = [...s.items.values()];
      if (!s.turn || s.pending.size || !steps.length || !steps.every((i) => i.kind === 'tool' && i.tool === 'command' && !i.parent && test(String(i.command || '')))) return false;
      await s.run.interrupt();
      return true;
    },
    // A report to that conversation (`{ text, note, answered? }`: the message, what the engine is told it is, and what is
    // told how the turn it begins ended: { how, error?, text: its answer }, how 'gone' if the session ended first), as a
    // turn of its own once it is free: opened here first if it isn't. Gives the session it went to.
    async deliver(x, report) {
      let s = openHere(x.engine, x.id);
      if (!s) {
        if (x.inUse === 'yes') throw new Error('That session is open in another program (a terminal, say): IroWell can’t send to it');
        const { sid } = await resume({ engine: x.engine, nativeSessionId: x.id, cwd: x.cwd });
        s = sessions.get(sid);
        if (!mine(s)) throw new Error('That session runs on the daemon before this one: try again once the update is over');
      }
      if (s.leaving) throw new Error('That session is closing');
      s.reports.push(report);
      s.reportsHeld = false;
      void drain(s);
      return s;
    },
    // An agent of IroWell's own (the contract's helper.agent: `prompt`, `cwd`, `tools`, `approve`, `system`, `signal`): a
    // temporary session in a folder, which leaves no conversation, with IroWell's tools as a session has them (helper(id)
    // is who it is to them: { engine, cwd, title }). `engine`: the one to run it, else another here that can. Gives its answer.
    async agent({ engine, title = 'An agent of IroWell’s', ...a }) {
      const id = [engine, ...declared.keys()].find((x) => declared.has(x) && can(x, 'helper.agent'));
      if (!id) throw new Error('No engine here can run an agent of IroWell’s');
      const hid = `helper-${randomUUID()}`, tools = toolsOf(hid);
      helpers.set(hid, { engine: id, cwd: a.cwd, title });
      try { return await api(id).agent({ ...a, ...(tools ? { sessionTools: tools } : {}) }); } finally { helpers.delete(hid); }
    },
    helper: (hid) => helpers.get(hid),
    // What a session runs in the background (its tasks, as the Tasks tab lists them), and the tab told again of them
    // and of its processes (`s.procs`, `s.units`: set by the process scan).
    tasksOf, showTasks,
    // Each engine's side of the plan usage (engineUsage, ../usage.mjs). One that never ran a conversation here has no records to read.
    // (noPrice: the models of the last spend's answers that have no price)
    usages: () => [...declared.keys()].map((id) => { let prices = '', noPrice = []; return {
      id, up: () => running.has(id) && can(id, 'usage.limits') && signins.get(id)?.signedIn !== false, prices: () => prices, noPrice: () => noPrice,
      async spend(from = Date.now() - KEEP_DAYS * 24 * 3600 * 1000) {
        if ((!running.has(id) && !records(id).length) || !can(id, 'usage.spend')) return [];
        const r = await api(id).spend({ from });
        prices = r.prices || '';
        noPrice = [...new Set(r.rows.filter((x) => x.cost == null && x.model).map((x) => x.model))].sort();
        return slotsOf(r.rows);
      },
      // (whose: as its account last said, if within the last half hour, else asked)
      async ask({ costly = false } = {}) {
        let had = who.get(id);
        if (!(had && Date.now() - had.at < 30 * 60e3) && can(id, 'account')) who.set(id, had = { key: keyOf(id, await api(id).account()), at: Date.now() });
        const account = had?.key || '';
        if (!can(id, 'usage.limits')) return { account, windows: [] };
        const r = await api(id).limits(costly ? { costly } : {});
        return { account, windows: r.windows, ...(r.retry ? { retry: r.retry } : {}) };
      },
    }; }),
    onLimits(fn) { gotLimits = fn; },
    // Each engine's sign-in, for a page's hello ({ id: { signedIn, command? } }); asked again for a page that connects.
    signins: () => Object.fromEntries([...signins].map(([id, x]) => [id, { label: declared.get(id).label, ...x }])), checkSignins: () => checkSignins(),
    // A question on the side (/btw): { text }.
    async side(s, prompt, onText) { if (!mine(s) || s.closed) throw new Error('Reattach this conversation to ask about it'); needs(s, 'side'); return (await s.run.side({ prompt, ...(onText ? { onText } : {}) })).text; },
    // The name and folder of a conversation that was a session here, or null; whose a process is, by its environment.
    labelOf(id) { for (const e of declared.keys()) { const r = recordOf(e, id); if (r) return { title: r.title, cwd: r.cwd }; } return null; },
    // What the pages that connect now have missed of the texts being written.
    live(tell) { for (const s of own()) if (!s.closed) for (const [item, i] of s.items) if (i.text) tell({ type: 'partial', sid: s.id, op: 'text', item, of: i.of, text: i.text, whole: true }); },
    // An update: a quiet session ends here, and the next daemon goes on with it under the same sid.
    canMove: (s) => !busy(s) && !tasksOf(s).length,
    async handover(s) {
      await leave(s, { quietly: true });
      return { engine: s.engine, nativeSessionId: s.nativeSessionId, cwd: s.cwd, title: s.title, color: s.color, settings: s.choice, used: s.used, sent: [...s.sent] };
    },
    takeOver: (m) => resume({ engine: m.engine, nativeSessionId: m.nativeSessionId, cwd: m.cwd, title: m.title, color: m.color, settings: m.settings, used: m.used, sent: m.sent }, m.sid),
    // The sessions of before, as detached rows.
    dormant() {
      const there = new Set([...remote()].filter(([, r]) => !r.closed).map(([, r]) => `${r.engine}:${r.nativeSessionId}`));
      for (const engine of declared.keys()) for (const r of records(engine).sort((a, b) => (a.t || 0) - (b.t || 0))) {
        if (r.hidden || there.has(`${engine}:${r.id}`)) continue;
        const sid = randomUUID().slice(0, 8);
        emit(sid, { kind: 'created', engine, nativeSessionId: r.id, cwd: r.cwd, title: r.title, color: r.color, dormant: true, lastActive: r.t });
        emit(sid, { kind: 'closed', engine, nativeSessionId: r.id });
      }
    },
    async stop() { await Promise.all(own().filter((s) => !s.closed && !s.starting).map((s) => { const left = textOf(s.outbox); return leave(s).then(() => { if (left) event(s, { kind: 'unsent', uuid: null, text: left.text, parts: left.parts.map(({ images, ...p }) => p) }); }).catch((e) => log(`[${s.id}] stop`, e)); })); },
  };
}
