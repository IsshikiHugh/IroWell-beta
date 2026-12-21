// An engine without a model, for the tests: in this process, no network. It supports everything, and any feature can be
// switched off, so the page's behaviour is tested without Claude or Codex, and a missing feature by leaving it out.
//   fakeEngine({ id, label, without: ['fork', …] or { fork: 'why' }, script, pace })
// What it answers is a list of steps, found by the first rule that matches the message: `script` (a list of rules, or
// the path of a module with one as its default export, read afresh each turn), then the built-in ones (RULES). A rule is
// { match: RegExp or (text, ctx) => bool, steps: [ … ] or (match, ctx) => [ … ] }. The steps (see STEP):
//   { text }  { thinking }             said in pieces (whole: true, in one: a long answer only read at its end)
//   { tool: 'command', command, output, name?, ms?, ask?, failed?, steps?, run? }   a card; ask: needs a yes first; steps: a
//                                      subagent's; run: the command really runs (sh, in the session's folder, with its env)
//   { question: [ … ] }  { form: { … } }   asks, and goes on with { then: (answer) => [ steps ] }
//   { wait: ms, until? }  { event: { … } }   a pause (until: () => bool, over as soon as it says so); any event of the contract
//                                      (a pause is the tests' timer `gate`, else `name`, else 'fakeWait': server/shared.mjs later)
//   … gate: 'name' (on a wait, or a tool with ms)  the pause also ends when a test fires the name (test/lib.mjs fire(name),
//                                      server/shared.mjs later): a step the suite lets go of, not one it waits out
//   { task: 'text', ms?, run? }        a background task that outlives the turn, and wakes the session when it is done: a
//                                      turn headed by its note; run: a command that really runs, the task ends with it
//   { note: { source, title, … } }     what the engine read that you didn't write (the contract's note item)
//   { self: [ steps ], ms? }           a turn the engine begins by itself, `ms` after this one (another session's message,
//                                      a schedule firing: begin it with a note)
//   { write: { path, text } }          a file written for real (in the session's folder; show it with an edit step)
//   { use: { tool, args } }            one of IroWell's tools called, as the model would: its MCP server (the session's
//                                      `tools`) started, asked, stopped; its card shows what it said
//   { fail: 'why' }  { crash: 'why' }  the turn fails; the engine's side dies
// A folder may have defaults of its own, as an engine's settings there: `.fake-engine.json` in it, { access }.
// A command run for real carries FAKE_SESSION, the conversation's id, as a real engine's tools carry theirs: what it
// leaves running is the session's (ownerOf). A side question (/btw) is answered by the script's rules marked `side: true`
// (and only by those; ctx.side is true, the answer is the text of their steps), else it says the prompt back. `used` in
// a conversation's file is how full its context is (a test makes a conversation long by it; a compaction empties it),
// told as soon as the conversation is open again.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { FEATURES, OPS, accessValueProblem, featuresOf, no } from '../contract.mjs';
import { defineEngine, supports } from '../registry.mjs';
import { later as timer } from '../../shared.mjs';

const MODELS = [
  { id: 'large', label: 'Large', description: 'For hard work', context: 200000, efforts: ['low', 'medium', 'high', 'max'].map((id) => ({ id, label: id[0].toUpperCase() + id.slice(1) })), effort: 'medium', cacheMs: 3600000 },
  { id: 'small', label: 'Small', description: 'Fast', context: 100000, cacheMs: 300000 },
];
const ACCESS = { groups: [{ id: 'mode', label: 'Permissions', options: [
  { id: 'ask', label: 'Ask', description: 'Asks before it changes anything', tone: 'ask', cycle: true },
  { id: 'auto', label: 'Auto', description: 'Asks only when it has to', tone: 'auto', cycle: true },
  { id: 'open', label: 'Everything', description: 'Never asks', tone: 'open', confirm: 'Let it do everything without asking?' },
] }], default: { mode: 'ask' } };
const COMMANDS = [{ name: 'review', kind: 'command', description: 'Review the changes' }, { name: 'sketch', kind: 'skill', path: '/skills/sketch/SKILL.md', description: 'Draw a sketch' }];
const CHOICES = [{ id: 'yes', label: 'Allow', tone: 'allow' }, { id: 'always', label: 'Always allow', tone: 'always', scope: 'this session' }, { id: 'no', label: 'Deny', tone: 'deny' }];
const TOOL_NAMES = { command: 'Shell', read: 'Read', edit: 'Edit', search: 'Search', fetch: 'Fetch', websearch: 'Web search', agent: 'Agent', mcp: 'MCP', skill: 'Skill', other: 'Tool' };

const RULES = [
  { match: /^Reply with just: ([^]+)/, steps: (m) => [{ text: m[1] }] },
  { match: /^Think, then say ([^]+)/, steps: (m) => [{ thinking: 'Let me see. Yes.' }, { text: m[1] }] },
  { match: /^Run (?:`([^`]+)`|(.+))$/, steps: (m) => [{ tool: 'command', command: m[1] || m[2], describe: 'Run it', output: 'one\ntwo\n', exit: 0 }, { text: 'It ran.' }] },
  { match: /^Ask before (.+)/, steps: (m) => [{ tool: 'command', command: m[1], output: 'done\n', exit: 0, ask: `Run ${m[1]}?` }, { text: 'That was all.' }] },
  { match: /^Change (\S+)/, steps: (m) => [{ tool: 'edit', files: [{ path: m[1], how: 'change', added: 1, removed: 1, diff: '@@ -1 +1 @@\n-old\n+new\n' }] }, { text: 'Changed.' }] },
  { match: /^Ask me/, steps: () => [{ question: [{ id: 'colour', title: 'Colour', text: 'Which colour?', own: true, options: [{ id: 'red', label: 'Red' }, { id: 'blue', label: 'Blue', description: 'Like the sea' }] }],
    then: (a) => [{ text: a.how === 'answered' && a.answers ? `You chose ${Object.values(a.answers).flat().join(', ')}.` : 'You skipped it.' }] }] },
  { match: /^Use an agent/, steps: () => [{ tool: 'agent', prompt: 'Look around', describe: 'Look around', agent: 'explorer', output: 'All fine.', steps: [{ text: 'Looking.' }, { tool: 'read', path: '/etc/hosts', output: 'localhost' }] }, { text: 'The agent is done.' }] },
  { match: /^Work for (\d+)/, steps: (m) => [{ text: 'Working.' }, { wait: Number(m[1]) }, { text: 'Finished.' }] },
  { match: /^Leave (.+) running/, steps: (m) => [{ task: m[1] }, { text: 'It runs in the background.' }] },
  { match: /^Fail/, steps: () => [{ text: 'Trying.' }, { fail: 'the model is overloaded' }] },
  { match: /^Crash/, steps: () => [{ text: 'Trying.' }, { crash: 'the engine’s process ended' }] },
  { match: /^Show a notice/, steps: () => [{ event: { type: 'notice', code: 'retry', level: 'warn', text: 'Overloaded; trying again' } }, { text: 'It worked the second time.' }] },
  // (all the engine was given, for the tests that want to know whether it arrived)
  { match: /^What were you given/, steps: (m, ctx) => [{ whole: true, text: JSON.stringify({ instructions: ctx.instructions, skills: ctx.skills, tools: ctx.tools, env: ctx.env, notes: ctx.message.notes, images: (ctx.message.images || []).map((i) => i.type), named: ctx.message.skills, model: ctx.model, effort: ctx.effort, access: ctx.access }) }] },
  { match: /^Use (list_servers|list_sessions|read_session|send_to_session|auto_host)\b\s*([^]*)$/, steps: (m) => [{ use: { tool: m[1], args: m[2].trim() ? JSON.parse(m[2]) : {} } }, { text: 'Used it.' }] },
  { match: /^How many turns/, steps: (m, ctx) => [{ text: `${ctx.turns.length} before this one` }] },
  { match: /./s, steps: () => [{ text: 'OK' }] },
];

// One call of a tool of an MCP server run over stdio (`server`: the contract's TOOLS_SERVER): { text, failed }.
function callTool(server, name, args, signal) {
  return new Promise((resolve, reject) => {
    const p = spawn(server.command, server.args, { env: { ...process.env, ...server.env }, stdio: ['pipe', 'pipe', 'ignore'] });
    let buf = '';
    const stop = () => { p.kill(); reject(signal.reason); };
    signal?.addEventListener('abort', stop, { once: true });
    const done = (r) => { signal?.removeEventListener('abort', stop); p.stdin.end(); p.kill(); resolve(r); };
    const write = (m) => p.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
    p.on('error', (e) => done({ text: `The tools could not start: ${e.message}`, failed: true }));
    p.on('close', () => done({ text: 'The tools ended without an answer', failed: true }));
    p.stdout.on('data', (d) => {
      buf += d;
      for (let i; (i = buf.indexOf('\n')) >= 0;) {
        const m = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        if (m.id === 1) { write({ method: 'notifications/initialized' }); write({ id: 2, method: 'tools/call', params: { name, arguments: args } }); }
        else if (m.id === 2) done(m.error ? { text: m.error.message, failed: true } : { text: (m.result.content || []).map((x) => x.text || '').join('\n'), failed: !!m.result.isError });
      }
    });
    write({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake', version: '1' } } });
  });
}

const tokens = (text) => Math.max(1, Math.ceil(String(text).length / 4));
const folderOwn = (cwd) => { try { return JSON.parse(fs.readFileSync(path.join(cwd, '.fake-engine.json'), 'utf8')) || {}; } catch { return {}; } };
const accessIn = (cwd) => ({ ...ACCESS.default, ...folderOwn(cwd).access });

export function fakeEngine({ id = 'fake-a', label = 'Fake A', vendor = 'Nobody', without = [], script = [], pace = 2 } = {}) {
  const off = Array.isArray(without) ? Object.fromEntries(without.map((f) => [f, 'switched off'])) : { ...without };
  for (const [f, { needs = [] }] of Object.entries(FEATURES)) { const n = needs.find((x) => off[x]); if (n) off[f] ||= off[n]; } // (what needs it goes too)
  return defineEngine({
    id, label, vendor, env: ['FAKE_SESSION'],
    supports: Object.fromEntries(Object.keys(FEATURES).map((f) => [f, off[f] ? no(off[f]) : true])),
    create(host) { return create(host, (f) => supports(this, f), { script, pace }); },
  });
}

function create(host, can, { script, pace }) {
  fs.mkdirSync(host.home, { recursive: true });
  const fileOf = (id) => path.join(host.home, `${path.basename(id)}.json`);
  const load = (id) => { try { return JSON.parse(fs.readFileSync(fileOf(id), 'utf8')); } catch { throw new Error(`no conversation ${id}`); } };
  const save = (c) => fs.writeFileSync(fileOf(c.id), JSON.stringify(c));
  const all = () => fs.readdirSync(host.home).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(path.join(host.home, f), 'utf8')));
  // What it isn't able to do is not left half done: only the operations of features it has.
  const only = (scope, api) => Object.fromEntries(Object.entries(api).filter(([n]) => OPS[n].scope === scope && OPS[n].for.some(can)));

  let installed = true;
  let who = { signedIn: true, name: 'Test', email: 'test@example.com', plan: 'Pro', method: 'browser' };
  let signing = null;
  const servers = new Map([['files', { state: 'connected', tools: ['list', 'open'] }], ['tickets', { state: 'signin', why: 'not signed in' }]]);
  const server = (name) => servers.get(name) || (() => { throw new Error(`no MCP server ${name}`); })();
  const ends = (minutes) => Math.ceil((Date.now() + 1) / (minutes * 60000)) * minutes * 60000;
  const windows = () => [{ id: '5h', label: '5 hours', used: 20, resets: ends(300), minutes: 300 }, { id: 'week', label: 'Week', used: 45, resets: ends(10080), minutes: 10080 }];
  const signedIn = (next) => { who = next; if (can('account')) host.event(null, { type: 'account', account: who }); };
  const live = new Map(); // native id -> the session that runs it

  function open(c, { sid, instructions, skills, tools, settings = {}, env = {} }) {
    const S = {
      sid, instructions, skills, tools, env, access: accessIn(c.cwd), effort: 'medium', model: 'large', ...settings,
      c, get turns() { return c.turns; }, get cwd() { return c.cwd; }, run: null, asks: new Map(), tasks: [], timers: new Set(), stops: new Map(), over: false, allowed: new Set(),
    };
    // An event goes out only if the engine has the features for it; a subagent's steps stand among the others then.
    const emit = (e, run = S.run) => {
      if (S.over) return false;
      if (e.parent && !can('item.subagent')) { const { parent, ...flat } = e; e = flat; }
      if (e.type === 'ask' && e.item && !can('item.tool')) { const { item, ...rest } = e; e = rest; }
      if (!featuresOf(e).every(can)) return false;
      host.event(sid, e);
      // Kept as it is read again: an item where it began, as it is now.
      if (run && ['turn.start', 'item', 'turn.end', 'notice', 'ask', 'ask.done'].includes(e.type)) {
        const { log } = run, kept = e.type === 'item' ? { ...e, phase: 'end' } : e, at = e.type === 'item' ? log.findIndex((x) => x.type === 'item' && x.id === e.id) : -1;
        if (at < 0) log.push(kept); else log[at] = kept;
        if (e.type !== 'item' || e.phase === 'end') save(c);
      }
      return true;
    };
    const used = () => c.used ?? 20000 + c.turns.length * 1500;
    const max = () => MODELS.find((m) => m.id === S.model)?.context || 200000;
    const own = (o) => Object.fromEntries(Object.entries(o).filter(([k]) => !['model', 'effort'].includes(k) || can('model.list')).filter(([k]) => k !== 'access' || can('access')));
    const say = () => emit({ type: 'settings', settings: own({ model: S.model, ...(MODELS.find((m) => m.id === S.model)?.efforts ? { effort: S.effort } : {}), access: S.access }) });
    // A command run for real: its output and exit code (Stop ends it).
    const sh = (command, signal) => new Promise((resolve, reject) => {
      const p = spawn('sh', ['-c', command], { cwd: S.cwd, env: { ...process.env, ...S.env, FAKE_SESSION: c.id }, stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '';
      p.stdout.on('data', (d) => (output += d));
      p.stderr.on('data', (d) => (output += d));
      const stop = () => { p.kill('SIGTERM'); reject(signal.reason); };
      signal?.addEventListener('abort', stop, { once: true });
      p.on('close', (code) => { signal?.removeEventListener('abort', stop); resolve({ output, exit: code ?? 1 }); });
    });
    const pause = (ms, signal, name) => new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      const go = () => { signal?.removeEventListener('abort', stop); resolve(); }, t = name ? timer(name, ms, go) : setTimeout(go, ms);
      const stop = () => { clearTimeout(t); reject(signal.reason); };
      signal?.addEventListener('abort', stop, { once: true });
    });

    // ---- one turn ----
    async function turn(by, message, steps) {
      const abort = new AbortController();
      const run = S.run = { turn: randomUUID(), log: [], abort, open: new Map(), out: 0, message };
      c.turns.push({ turn: run.turn, events: run.log });
      c.at = Date.now();
      const t = run.turn;
      let how = 'done', error, dead = '';
      const item = (phase, i) => {
        if (phase === 'end') run.open.delete(i.id); else run.open.set(i.id, i);
        return emit({ type: 'item', turn: t, phase, at: Date.now(), ...i });
      };
      // Asked and not answered when the turn ends: the request is gone.
      const ask = (a) => new Promise((resolve, reject) => {
        const q = { type: 'ask', id: randomUUID(), turn: t, ...a };
        if (!emit(q)) return resolve(null);
        const gone = () => { S.asks.delete(q.id); emit({ type: 'ask.done', id: q.id, how: 'gone' }); reject(abort.signal.reason); };
        S.asks.set(q.id, (answer) => { S.asks.delete(q.id); abort.signal.removeEventListener('abort', gone); emit({ type: 'ask.done', id: q.id, how: 'answered', ...answer }); resolve({ how: 'answered', ...answer }); });
        abort.signal.addEventListener('abort', gone, { once: true });
      });
      const pieces = async (i, of, field, text, whole) => {
        for (const part of (whole ? [String(text)] : String(text).match(/[^]{1,12}/g)) || []) {
          i[field] = (i[field] || '') + part;
          if (emit({ type: 'delta', item: i.id, of, text: part }) || of === 'text') await pause(pace, abort.signal);
        }
      };
      async function play(list, parent) {
        const inside = parent ? { parent } : {};
        for (const s of list) {
          if (abort.signal.aborted) throw abort.signal.reason;
          if (s.text != null) {
            const i = { id: randomUUID(), kind: 'text', text: '', ...inside };
            item('start', i);
            await pieces(i, 'text', 'text', s.text, s.whole);
            run.out += tokens(s.text);
            item('end', i);
          } else if (s.thinking != null) {
            const i = { id: randomUUID(), kind: 'thinking', text: '', ...inside };
            item('start', i);
            await pieces(i, 'thinking', 'text', s.thinking);
            item('end', i);
          } else if (s.tool) {
            const { ask: wants, ms = 0, gate, steps: within, output, exit, failed, run: real, ...shown } = s;
            const i = { id: randomUUID(), kind: 'tool', name: TOOL_NAMES[s.tool], ...shown, ...inside };
            item('start', i);
            const key = `${s.tool} ${s.command || ''}`;
            if (wants && S.access.mode === 'ask' && !S.allowed.has(key)) {
              const a = await ask({ kind: 'permission', item: i.id, text: wants === true ? `Use ${i.name}?` : wants, choices: CHOICES });
              if (a?.choice === 'always') S.allowed.add(key);
              if (a && !['yes', 'always'].includes(a.choice)) { item('end', { ...i, failed: true, ...(s.tool === 'edit' || s.tool === 'websearch' ? {} : { output: `Denied${a.reason ? `: ${a.reason}` : ''}` }) }); if (a.reason) await play([{ text: `Then: ${a.reason}` }], parent); continue; }
            }
            if (within) await play(within, i.id);
            if (real && s.tool === 'command') {
              const r = await sh(s.command, abort.signal);
              if (r.output) await pieces(i, 'output', 'output', r.output);
              item('end', { ...i, output: r.output, exit: r.exit, ...(r.exit ? { failed: true } : {}) });
              continue;
            }
            if (output != null) await pieces(i, 'output', 'output', output);
            if (ms) await pause(ms, abort.signal, gate);
            item('end', { ...i, ...(exit != null ? { exit } : {}), ...(failed ? { failed: true } : {}) });
          } else if (s.question || s.form) {
            const a = await ask(s.question ? { kind: 'question', questions: s.question } : { kind: 'form', ...s.form });
            await play(s.then?.(a || { how: 'gone' }) || [], parent);
          } else if (s.wait != null) {
            if (!s.until) await pause(s.wait, abort.signal, s.gate || s.name || 'fakeWait');
            else for (const by = Date.now() + s.wait; !s.until() && Date.now() < by;) await pause(50, abort.signal);
          } else if (s.event) emit({ ...(s.event.type === 'notice' ? { turn: t } : {}), ...s.event });
          else if (s.task) background(s.task, s.ms, s.run);
          else if (s.note) item('end', { id: randomUUID(), kind: 'note', ...s.note, ...inside });
          else if (s.self) later(s.self, s.ms);
          else if (s.write) fs.writeFileSync(path.resolve(S.cwd, s.write.path), s.write.text);
          else if (s.use) {
            const i = { id: randomUUID(), kind: 'tool', tool: 'mcp', name: `${S.tools.name}: ${s.use.tool}`, server: S.tools.name, input: s.use.args || {}, ...inside };
            item('start', i);
            const r = await callTool(S.tools, s.use.tool, s.use.args || {}, abort.signal);
            item('end', { ...i, output: r.text, ...(r.failed ? { failed: true } : {}) });
          }
          else if (s.fail) throw new Error(s.fail);
          else if (s.crash) { dead = s.crash; throw new Error(s.crash); }
          else throw new Error(`the fake engine has no such step: ${JSON.stringify(s)}`);
        }
      }
      emit({ type: 'turn.start', turn: t, by, at: Date.now() });
      try {
        if (message) item('end', { id: randomUUID(), kind: 'user', text: message.text, ...(message.images ? { images: message.images } : {}) });
        await play(await steps());
      } catch (e) {
        if (abort.signal.aborted) how = 'interrupted'; else { how = 'failed'; error = e.message; }
        for (const i of [...run.open.values()].reverse()) item('end', i.kind === 'tool' ? { ...i, failed: true } : i);
      }
      if (message) emit({ type: 'context', used: used(), max: max() });
      if (can('usage.limits')) host.event(null, { type: 'limits', windows: windows() });
      S.run = null; // (the next message may come as soon as this one's end is told)
      emit({ type: 'turn.end', turn: t, how, ...(error ? { error } : {}), tokens: { input: used(), output: run.out, cached: used() - 1500 }, cost: 0.01, at: Date.now() }, run);
      if (dead) { emit({ type: 'gone', why: dead }); end(); } else if (how === 'done' && message) emit({ type: 'suggestion', text: 'And now the tests', turn: t });
    }
    // Starts a turn and gives its id, as soon as it has one.
    function begin(by, message, steps) {
      if (S.over) throw new Error('the session has ended');
      if (S.run) throw new Error('a turn is running');
      const done = turn(by, message, steps), { turn: t } = S.run;
      S.running = done;
      return { turn: t };
    }

    // ---- background tasks, and turns it begins by itself ----
    function background(text, ms = 60000, command) {
      const task = { id: randomUUID(), text, kind: 'command', state: 'running', since: Date.now() };
      S.tasks.push(task);
      emit({ type: 'tasks', tasks: S.tasks.map((x) => ({ ...x })) });
      // (told once the turn that runs is over, in a turn of its own headed by what it said)
      const report = async (note) => {
        while (S.run) await S.running;
        if (S.over || !settle(task.id, note.status === 'failed' ? 'failed' : 'done')) return;
        begin('report', null, () => [{ note: { source: 'task', title: text, ...note } }, { text: `${text} is done.` }]);
      };
      if (command) {
        const stop = new AbortController();
        S.stops.set(task.id, stop);
        sh(command, stop.signal).then((r) => { S.stops.delete(task.id); report({ status: r.exit ? 'failed' : 'completed', exit: r.exit, ...(r.output.trim() ? { body: r.output } : {}) }); }, () => {});
        return;
      }
      const t = setTimeout(() => { S.timers.delete(t); report({ status: 'completed' }); }, ms);
      S.timers.add(t);
    }
    function later(steps, ms = 0) {
      const t = setTimeout(async () => {
        S.timers.delete(t);
        while (S.run) await S.running;
        if (!S.over) begin('self', null, () => steps);
      }, ms);
      S.timers.add(t);
    }
    function settle(id, state) {
      const task = S.tasks.find((x) => x.id === id && x.state === 'running');
      if (!task) return false;
      task.state = state;
      return emit({ type: 'tasks', tasks: S.tasks.map((x) => ({ ...x })) }) || true;
    }
    function end() { S.over = true; live.delete(c.id); for (const t of S.timers) clearTimeout(t); for (const x of S.stops.values()) x.abort(new Error('the session has ended')); }
    async function interrupt() { S.run?.abort.abort(new Error('interrupted')); await S.running; }

    // The suite's rules, as they are now.
    const scripted = async () => (typeof script === 'string' ? (await import(`${pathToFileURL(script).href}?${Date.now()}`)).default : script);
    const matches = (r, text, ctx) => (typeof r.match === 'function' ? r.match(text, ctx) : r.match.exec(text));

    live.set(c.id, S);
    save(c);
    emit({ type: 'session', id: c.id });
    say();
    if (c.turns.length) emit({ type: 'context', used: used(), max: max() }); // (what it goes on with)
    return only('session', {
      async send(message) {
        const { model, effort, access, text } = message;
        if (access) { const why = accessValueProblem(ACCESS, access); if (why) throw new Error(why); }
        if (model && !MODELS.some((m) => m.id === model)) throw new Error(`no model ${model}`);
        Object.assign(S, model ? { model } : {}, effort ? { effort } : {}, access ? { access } : {});
        if (model || effort || access) say();
        if (!c.title) { c.title = text.split('\n')[0].slice(0, 60) || 'New session'; emit({ type: 'title', text: c.title }); }
        const ctx = { ...S, turns: c.turns.slice(), cwd: c.cwd, message };
        return begin('user', message, async () => {
          for (const r of [...(await scripted()).filter((x) => !x.side), ...RULES]) {
            const m = matches(r, text, ctx);
            if (m) return typeof r.steps === 'function' ? r.steps(m, ctx) : r.steps;
          }
          return [{ text: 'OK' }];
        });
      },
      async setAccess({ access }) {
        const why = accessValueProblem(ACCESS, access);
        if (why) throw new Error(why);
        S.access = access;
        say();
        return { from: 'now' };
      },
      interrupt,
      async stop() { await interrupt(); end(); },
      async answer({ id, ...answer }) { const a = S.asks.get(id); if (!a) throw new Error('that request is settled already'); a(answer); },
      async compact({ text } = {}) {
        delete c.used;
        begin('user', null, () => [{ wait: pace }, { event: { type: 'notice', code: 'compacted', level: 'info', text: text ? `Compacted, keeping ${text}` : 'Compacted' } }]);
        await S.running;
      },
      async rewind({ to }) {
        if (S.run) throw new Error('a turn is running');
        const at = c.turns.findIndex((x) => x.turn === to);
        if (at < 0) throw new Error(`no turn ${to}`);
        c.turns.splice(at);
        save(c);
      },
      async context() { const n = used(); return { used: n, max: max(), parts: [{ label: 'System prompt', tokens: 5000 }, { label: 'Messages', tokens: n - 5000 }] }; },
      async side({ prompt, onText }) {
        const ctx = { ...S, turns: c.turns.slice(), cwd: c.cwd, side: true, message: { text: prompt } };
        let text = `On the side: ${prompt}`;
        for (const r of (await scripted()).filter((x) => x.side)) {
          const m = matches(r, prompt, ctx);
          if (m) { text = (typeof r.steps === 'function' ? r.steps(m, ctx) : r.steps).filter((x) => x.text != null).map((x) => x.text).join('\n'); break; }
        }
        for (const p of text.match(/[^]{1,12}/g) || []) { await pause(pace); onText?.(p); }
        return { text };
      },
      async stopTask({ id }) { if (!settle(id, 'stopped')) throw new Error('that task is over'); S.stops.get(id)?.abort(new Error('stopped')); },
    });
  }

  const fresh = (a, from = {}) => ({ id: randomUUID(), cwd: a.cwd, title: '', at: Date.now(), turns: [], ...from });
  return only('engine', {
    async runtime() { return installed ? { ok: true, version: '1.0.0', path: '/usr/bin/fake' } : { ok: false, why: 'not installed' }; },
    async install({ update = false } = {}) { if (!update) installed = true; },
    async account() { return who; },
    async login({ method, id, answer }) {
      if (!method && !id) return { methods: [{ id: 'browser', label: 'In the browser' }, { id: 'key', label: 'API key' }] };
      if (method === 'browser') { signing = { id: randomUUID(), method }; return { id: signing.id, open: 'https://example.com/login', code: 'ABCD-1234', ask: { label: 'Code from the page' } }; }
      if (method === 'key') { signing = { id: randomUUID(), method }; return { id: signing.id, ask: { label: 'API key', secret: true } }; }
      if (!signing || id !== signing.id) throw new Error('that sign-in is over');
      if (!answer || answer === 'wrong') throw new Error('that did not work; try again');
      signedIn({ signedIn: true, name: 'Test', email: 'test@example.com', plan: 'Pro', method: signing.method });
      signing = null;
      return { done: true };
    },
    async loginCancel({ id }) { if (signing?.id === id) signing = null; },
    async logout() { signedIn({ signedIn: false }); },
    async limits() { return { windows: windows() }; },
    async spend({ from, to = Infinity, id }) {
      const ends = all().filter((c) => !id || c.id === id).flatMap((c) => c.turns.flatMap((t) => t.events)).filter((e) => e.type === 'turn.end' && e.at >= from && e.at <= to);
      return { rows: ends.map((e) => ({ at: e.at, model: 'large', tokens: e.tokens, ...(e.cost != null ? { cost: e.cost } : {}) })) };
    },
    async models() { return { models: MODELS, default: 'large' }; },
    async access({ cwd } = {}) { return cwd ? { ...ACCESS, default: accessIn(cwd) } : ACCESS; },
    async mcp() { return { servers: [...servers].map(([name, s]) => ({ name, ...s })) }; },
    async mcpSave({ name }) { servers.set(name, { state: 'connected', tools: [] }); },
    async mcpRemove({ name }) { server(name); servers.delete(name); },
    async mcpSwitch({ name, on }) { server(name).state = on ? 'connected' : 'off'; },
    async mcpLogin({ name }) { Object.assign(server(name), { state: 'connected', tools: ['find'], why: undefined }); return { open: `https://example.com/mcp${process.env.IRO_FAKE_MCP_CALLBACK ? `?redirect_uri=${encodeURIComponent(`http://localhost:${process.env.IRO_FAKE_MCP_CALLBACK}/callback`)}` : ''}` }; }, // (IRO_FAKE_MCP_CALLBACK: the port its sign-in would come back to)
    async mcpReconnect({ name }) { server(name).state = 'connected'; },
    async commands() { return { commands: COMMANDS }; },
    async history({ cwd, cursor, limit = 50 }) {
      const list = all().filter((c) => c.turns.length && (!cwd || c.cwd === cwd)).sort((a, b) => b.at - a.at), from = Number(cursor || 0);
      return { sessions: list.slice(from, from + limit).map((c) => ({ id: c.id, title: c.title, cwd: c.cwd, at: c.at, inUse: live.has(c.id) ? 'yes' : 'no' })), ...(list.length > from + limit ? { cursor: String(from + limit) } : {}) };
    },
    async read({ id }) { return { events: load(id).turns.flatMap((t) => t.events) }; },
    async rename({ id, title }) { const c = live.get(id)?.c || load(id); c.title = title; save(c); },
    ownerOf({ env }) { return env.FAKE_SESSION ? { id: env.FAKE_SESSION } : {}; },
    async agent({ prompt, tools = [], approve, system, sessionTools, signal }) {
      if (/^This is the end of a session between a user and a coding assistant/.test(prompt)) return { text: 'And now the tests' }; // (IroWell's guess at the next message)
      if (/^What were you given/.test(prompt)) return { text: JSON.stringify({ instructions: system, skills: [], tools: sessionTools, images: [] }) }; // (as a session says it)
      const use = sessionTools && prompt.match(/^Use (list_servers|list_sessions|read_session|send_to_session|auto_host)\b\s*([^]*)$/);
      if (use) return { text: (await callTool(sessionTools, use[1], use[2].trim() ? JSON.parse(use[2]) : {}, signal)).text };
      const said = [];
      for (const name of tools) {
        if (signal?.aborted) throw new Error('stopped');
        const ok = approve ? await approve({ name, input: { prompt } }) : true;
        said.push(ok === true ? `used ${name}` : `could not use ${name}: ${ok}`);
      }
      return { text: [`About “${prompt}”`, ...said].join('; ') };
    },
    async start(a) { return open(fresh(a), a); },
    async resume(a) {
      if (live.has(a.id)) throw new Error('that conversation is open already');
      const c = load(a.id);
      // (a turn the engine died in has no end: it gets one)
      for (const t of c.turns) if (t.events.length && t.events.at(-1).type !== 'turn.end') t.events.push({ type: 'turn.end', turn: t.turn, how: 'interrupted', tokens: { input: 0, output: 0 }, at: Date.now() });
      return open(c, a);
    },
    async fork(a) {
      const from = load(a.id), at = a.at ? from.turns.findIndex((t) => t.turn === a.at) : from.turns.length - 1;
      if (at < 0 && a.at) throw new Error(`no turn ${a.at}`);
      return open(fresh(a, { title: from.title, turns: from.turns.slice(0, at + 1) }), a);
    },
  });
}
