// What server/daemon.mjs and client/main.mjs both need and must do alike: the fingerprint that tells
// an outdated server, reading a stream line by line, and the plan-usage math. A release carries it.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createHash } from 'node:crypto';

// The code of server/ a release carries (package*.json: npm rewrites them)
export const CODE_FILES = ['daemon.mjs', 'attach.mjs', 'install.sh', 'shared.mjs', 'slack.mjs', 'forward.mjs', 'autohost.mjs', 'machine.mjs', 'usage.mjs', 'pricing.mjs', 'prices-learn.mjs', 'tools.mjs', 'history.mjs',
  'daemon/files.mjs', 'daemon/handover.mjs', 'daemon/jobs.mjs', 'daemon/lists.mjs', 'daemon/peers.mjs',
  'daemon/processes.mjs', 'daemon/reach.mjs', 'daemon/units.mjs', 'daemon/workplace.mjs',
  'daemon/btw.mjs', 'daemon/folders.mjs', 'daemon/media.mjs', 'daemon/settings.mjs', 'daemon/util.mjs', 'daemon/host.mjs', 'daemon/local.mjs',
  'core/index.mjs', 'engines/contract.mjs', 'engines/order.mjs', 'engines/registry.mjs',
  'engines/forms.mjs', 'engines/util.mjs',
  'engines/claude/cli.mjs', 'engines/claude/index.mjs', 'engines/claude/prices.mjs', 'engines/claude/support.mjs', 'engines/claude/transcripts.mjs', 'engines/claude/translate.mjs', 'engines/claude/usage.mjs',
  'engines/codex/index.mjs', 'engines/codex/prices.mjs', 'engines/codex/rpc.mjs', 'engines/codex/runtime.json', 'engines/codex/support.mjs', 'engines/codex/translate.mjs', 'engines/codex/usage.mjs',
  'engines/gemini/acp.mjs', 'engines/gemini/index.mjs', 'engines/gemini/prices.mjs', 'engines/gemini/support.mjs', 'engines/gemini/translate.mjs', 'engines/gemini/usage.mjs'];

// IroWell's state folder (~/.iro-coding), made and kept private: only this user enters it. It holds what no
// one else may read (pasted images, logs of tool inputs, side questions) or change (the releases and the socket
// a client runs and talks to as this user). A folder made with a loose umask (a shared server's 022 or 002)
// is closed on the next start. (attach.mjs does the same on its own: it runs without the rest of server/.)
export function privateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if ((fs.statSync(dir).mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
}

// How long the user has to allow a session's reach into another folder or server (client/main.mjs allowPeer), and how
// long that is allowed after its last use.
export const PEER_ALLOW_MS = 90e3, GRANT_MS = 4 * 3600e3;
// How long send_to_session waits for the answer, when asked to (and how much longer a call that does may take).
export const SEND_WAIT_MS = 10 * 60e3;

// Timers a test can run at once, so no suite waits out a delay. `later(name, ms, fn)` is setTimeout(fn, ms) (cleared with
// clearTimeout as usual), `every(name, ms, fn)` setInterval; with IRO_TEST_TIMERS set (test/lib.mjs sets it for every
// suite), fireTimers(name) runs now each one of that name still pending (an `every` once, and it goes on): the daemon's
// and the client's `testFire` command. Outside the tests both are the plain ones.
const testTimers = new Map(); // name -> Set of { t, fn, once }
const track = (name, fn, once, make) => {
  if (!process.env.IRO_TEST_TIMERS) return make(fn);
  let set = testTimers.get(name);
  if (!set) testTimers.set(name, (set = new Set()));
  const e = { fn, once };
  e.t = make(() => { if (once) set.delete(e); fn(); });
  set.add(e);
  return e.t;
};
export const later = (name, ms, fn) => track(name, fn, true, (f) => setTimeout(f, ms));
export const every = (name, ms, fn) => track(name, fn, false, (f) => setInterval(f, ms));
export function fireTimers(name) {
  if (!process.env.IRO_TEST_TIMERS) throw new Error('testFire: only in the tests');
  let n = 0;
  for (const e of [...(testTimers.get(name) ?? [])]) {
    if (e.t._destroyed) { testTimers.get(name).delete(e); continue; } // (cleared meanwhile: Node marks a Timeout so)
    if (e.once) { clearTimeout(e.t); testTimers.get(name).delete(e); }
    n++;
    e.fn();
  }
  return n;
}
// A wait that is a time compared, not a timer (the usage API asked again 5, 10 and 15 minutes after it refused): `clock()`
// is Date.now(); with IRO_TEST_TIMERS a test moves it on (moveClock, the daemon's `testClock`) instead of waiting.
let skew = 0;
export const clock = () => Date.now() + skew;
export function moveClock(ms) {
  if (!process.env.IRO_TEST_TIMERS) throw new Error('testClock: only in the tests');
  return (skew += Number(ms) || 0);
}

// A message one session sends another (IroWell's send_to_session): the text the engine is given, which says who sent it,
// and the note it shows as (the page's bubble for another session's message). `from`: { title, folder, server, id }.
const SM = 'session-message';
const unclose = (t) => String(t).replace(new RegExp(`</(${SM}|from|body)>`, 'g'), '</ $1>'); // (no text can end its block early)
export function sessionMessage(from, text) {
  const who = `“${from.title}” in ${from.folder}${from.server ? ` on ${from.server}` : ''}${from.id ? ` (session ${from.id})` : ''}`;
  return `<${SM}>\n<from>${unclose(who)}</from>\n<body>\n${noMentions(unclose(text))}\n</body>\n</${SM}>`;
}
export function sessionNotes(text) {
  const out = [];
  for (const m of String(text).matchAll(new RegExp(`<${SM}>\\s*<from>([^]*?)</from>\\s*<body>\\n?([^]*?)\\n?</body>\\s*</${SM}>`, 'g'))) {
    const body = m[2].trim(), who = m[1].trim();
    out.push({ source: 'session', from: (/^“([^”]*)”/.exec(who)?.[1] || who).slice(0, 80) || 'Another session', title: body.split('\n')[0].slice(0, 200), body: `${body}\n\n— from ${who}` });
  }
  return out;
}
export const isSessionMessage = (text) => String(text).trimStart().startsWith(`<${SM}>`);
// Auto Host's report to the session that hosts another (./autohost.mjs): the text the engine is given, and the note it
// shows as. No text in it can end its block early.
const AL = 'auto-host';
// (every tag a message from IroWell is split by, daemon.mjs notesIn, besides the report's own)
const unhost = (t) => String(t).replace(new RegExp(`</(${AL}|title|body|session-message|task-notification)>`, 'g'), '</ $1>');
export const hostReport = (title, body) => `<${AL}>\n<title>${unhost(title)}</title>\n<body>\n${noMentions(unhost(body))}\n</body>\n</${AL}>`;
export const isHostReport = (text) => String(text).trimStart().startsWith(`<${AL}>`);
export function hostNotes(text) {
  const out = [];
  for (const m of String(text).matchAll(new RegExp(`<${AL}>\\s*<title>([^]*?)</title>\\s*<body>\\n?([^]*?)\\n?</body>\\s*</${AL}>`, 'g'))) out.push({ source: 'other', from: 'Auto Host', title: m[1].trim().slice(0, 200), body: m[2].trim() });
  return out;
}
// IroWell's report of background work that ended (written as Claude Code writes its own, which its engine reads the
// same way): a <task-notification> as a note ({ source, taskId, status, title, exit?, body, toolUses?, durationMs? }),
// or null. `taskId` is not shown.
export function taskNotification(text) {
  text = String(text);
  if (!text.trimStart().startsWith('<task-notification>')) return null;
  const tag = (t) => (new RegExp(`<${t}>([\\s\\S]*?)</${t}>`).exec(text)?.[1] ?? '').trim();
  const num = (t) => { const v = tag(t); return v ? Number(v) : undefined; };
  const summary = tag('summary'), exit = /exit code (\d+)/.exec(summary);
  const named = /^(Agent|Background command|Monitor|Workflow) "([\s\S]*)" \w+/.exec(summary); // Agent "Find X" finished
  const body = tag('result'), MAX = 8000;
  const note = { source: named?.[1] === 'Agent' ? 'agent' : 'task', taskId: tag('task-id'), status: tag('status'), title: named?.[2] || summary,
    exit: exit ? Number(exit[1]) : undefined, body: body.length > MAX ? `${body.slice(0, MAX)}\n… (${body.length - MAX} more chars)` : body, toolUses: num('tool_uses'), durationMs: num('duration_ms') };
  return Object.fromEntries(Object.entries(note).filter(([, v]) => v !== undefined && v !== null && v !== ''));
}
// Every note of a message that holds several (reports of jobs that ended together).
export const taskNotifications = (text) => String(text).split(/(?<=<\/task-notification>)\s*/).map(taskNotification).filter(Boolean);
// A conversation gone cold: idle this long and with this much context, the next message has all of it written to the
// API's cache again, and the page asks first.
export const COLD_MS = 3600e3, COLD_TOKENS = 100_000;
// What the page and a daemon say to each other, as a number: raised when a page could no longer work with a daemon of
// before (2: Codex's sessions follow the engine contract; 3: every engine's do). A page shows an older daemon only its Update.
export const PROTOCOL = 3;
// How many images a message may have. A daemon says its own in its hello (`maxImages`); one that doesn't is from when it
// was 5, and drops the ones beyond: MAX_IMAGES_BEFORE.
export const MAX_IMAGES = 20, MAX_IMAGES_BEFORE = 5;
// Text from elsewhere, put in a user message to Claude: an @ that starts a word gets a zero-width space after it,
// so Claude Code reads no `@path` in it as a file to attach (it does so before any permission check).
export const noMentions = (text) => String(text).replace(/(^|\s)@/g, '$1@\u200b');

// What `file` holds, as JSON: `dflt` when it can't be read, holds null, or (`dflt` not null) holds JSON of another kind
// than `dflt` (an array for [], an object for {}).
const jsonKind = (v) => (Array.isArray(v) ? 'array' : typeof v);
export const readJson = (file, dflt) => {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8')) ?? dflt;
    return dflt == null || jsonKind(v) === jsonKind(dflt) ? v : dflt;
  } catch { return dflt; }
};
// `text` into `file` by way of a file beside it, renamed over it: never a half-written file for a reader.
// Throws when it can't (and removes what it wrote).
export function writeFileAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, text);
    // (the file keeps its permissions: a settings.json made 600 for the keys in it stays so)
    try { fs.chmodSync(tmp, fs.statSync(file).mode & 0o7777); } catch {}
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw e;
  }
}

// `len` bytes of `file` from `pos` on (zeros past its end).
export function readRange(file, pos, len) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, pos);
    return buf;
  } finally { fs.closeSync(fd); }
}

// What an editor or the OS leaves in a folder (Finder's .DS_Store, vim's swap files, emacs' backups and
// locks, a half-written file): not part of skills/, so a fingerprint doesn't change with it.
const LITTER = /^(\.DS_Store|.*\.sw[po]|.*~|#.*#|\.#.*|.*\.tmp)$/;
export const isLitter = (name) => LITTER.test(name);
// Every regular file under `dir`, as paths relative to it (with /, on Windows too), sorted.
export function filesUnder(dir, rel = '') {
  return fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((e) => {
    const f = rel ? `${rel}/${e.name}` : e.name;
    return e.isDirectory() ? filesUnder(dir, f) : e.isFile() && !LITTER.test(e.name) ? [f] : [];
  }).sort();
}

// The fingerprint of a server: `code`, [[name, contents], …] of CODE_FILES in that order, and skills/:
// the files of the folder `skills` as they are now, or [[path, contents], …] sorted by path (null: none).
// 12 hex characters.
export function fingerprint(code, skills) {
  const h = createHash('sha1');
  for (const [name, data] of code) h.update(name + '\0').update(data);
  const list = typeof skills === 'string' ? filesUnder(skills).map((f) => [f, fs.readFileSync(path.join(skills, f))]) : skills || [];
  for (const [f, data] of list) h.update(`skills/${f}\0`).update(data);
  return h.digest('hex').slice(0, 12);
}

// A 'data' listener that calls `fn` with each complete, non-empty line.
// Only the new chunk is searched: a 48 MB message (pasted images) arrives in ~750 chunks, and
// rescanning the whole buffer each time would stall the event loop for seconds.
// `part`: called after each chunk with how much of a line still unfinished has arrived.
export function lines(fn, part) {
  let buf = '';
  return (chunk) => {
    let from = 0, i;
    while ((i = chunk.indexOf('\n', from)) >= 0) {
      const l = (buf + chunk.slice(from, i)).trim();
      buf = '';
      from = i + 1;
      if (l) fn(l);
    }
    buf += chunk.slice(from);
    part?.(buf.length);
  };
}
// A line of a daemon's as the object it is, or null. Text a login profile prints without a newline (a
// terminal title, a printf in .bash_profile) comes glued to the front of the daemon's first line, the
// hello: such a line is read from its first `{"`.
export function parseLine(l) {
  let m = null;
  try { m = JSON.parse(l); } catch {
    const i = l.indexOf('{"');
    if (i > 0) try { m = JSON.parse(l.slice(i)); } catch {}
  }
  return m && typeof m === 'object' ? m : null;
}
// One command to a daemon over a connection of its own (`io`: the daemon's socket, or an ssh running
// attach.mjs), sent as id 1 once the daemon has said hello. Resolves to { hello, reply } when the reply
// has come; reply is null when the connection closed first, or `timeout` ms passed. `io` is left as it
// is. (`part`: as for client/main.mjs `request`.)
export function askDaemon(io, cmd, { timeout = 0, part } = {}) {
  const [input, output] = io.stdin ? [io.stdin, io.stdout] : [io, io];
  return new Promise((resolve) => {
    let hello = null, size = 0;
    const end = (reply) => { clearTimeout(timer); resolve({ hello, reply }); };
    const timer = timeout && setTimeout(() => end(null), timeout);
    output.setEncoding('utf8');
    output.on('data', lines((l) => {
      const m = parseLine(l);
      if (m?.type === 'hello') { hello = m; input.write(JSON.stringify({ ...cmd, id: 1, ...(part && { sized: true }) }) + '\n'); }
      else if (m?.type === 'replySize' && m.id === 1) size = m.size;
      else if (m?.type === 'reply' && m.id === 1) { if (size) part?.(size, size); end(m); } // (all in: a short one has its size too)
    }, (n) => { if (n && size) part?.(n, size); }));
    if (input !== io) input.on('error', () => {}); // (ssh gone: 'close' follows)
    io.on('error', () => {}); // no daemon (a socket), no ssh: 'close' follows
    io.on('close', () => end(null));
  });
}

// ---- a port at localhost: the Ports dialog asks the client of its side (client/main.mjs) and the daemon of the host's ----
export const isPort = (n) => Number.isInteger(n) && n >= 1 && n <= 65535;
// The ports of a list a page sent, each once (at most 100).
export const portList = (xs) => [...new Set((Array.isArray(xs) ? xs : []).map(Number).filter(isPort))].slice(0, 100);
// What `probe(host)` says of each loopback address.
export const onLoopback = (probe) => Promise.all(['127.0.0.1', '::1'].map(probe));
// The code of the error that listening on `port` at `host` meets, or null: it could (and stopped). Nothing connects.
export const listenError = (port, host) => new Promise((resolve) => {
  const s = net.createServer();
  s.once('error', (e) => resolve(e.code));
  s.listen({ port, host, exclusive: true }, () => s.close(() => resolve(null)));
});
// Whether something answers on `port` at `host` (connected to, within a second).
export const portAnswers = (port, host) => new Promise((resolve) => {
  const s = net.connect({ port, host });
  s.setTimeout(1000, () => { s.destroy(); resolve(false); });
  s.once('connect', () => { s.destroy(); resolve(true); });
  s.once('error', () => resolve(false));
});

// ---- plan usage: a reading is { pct, resets, minutes? } of one limit (the short one, 5 hours, or the long one, a week) ----
// A limit's reading as it may be kept, or null: a level of 0 or more, a reset that is a date or none, and how long its
// window is when that is not the usual 5 hours or week.
export const reading = (w) => (w && typeof w.pct === 'number' && w.pct >= 0 && (w.resets == null || !Number.isNaN(Date.parse(w.resets))) ? { pct: w.pct, resets: w.resets ?? null, ...(w.minutes > 0 ? { minutes: w.minutes } : {}) } : null);
// An older reading: from an earlier window, or lower within the same one (the level only rises).
export function olderReading(cur, prev) {
  if (cur?.pct == null || prev?.pct == null || !cur.resets || !prev.resets) return false;
  const d = new Date(cur.resets) - new Date(prev.resets);
  return d < -2 * 60 * 1000 || (Math.abs(d) < 2 * 60 * 1000 && cur.pct < prev.pct);
}
// Estimate for the rest of the weekly cycle, from `samples` ({ t, five, week }, oldest first): the line
// through the level now and the level 24 hours before (read between the two samples around that moment;
// the window's first sample when the window is younger than that), carried on to its reset. The UI draws
// it dashed, and backwards as well.
export function weekForecast(samples) {
  const xs = samples.filter((x) => x.week?.pct != null && x.week.resets);
  const last = xs[xs.length - 1];
  if (!last) return { week: null };
  const resets = new Date(last.week.resets).getTime();
  const win = xs.filter((x) => Math.abs(new Date(x.week.resets) - resets) < 2 * 60e3);
  const ago = last.t - 24 * 3600e3;
  const after = win.findIndex((x) => x.t > ago);
  const before = after > 0 ? win[after - 1] : null;
  const from = before ? { t: ago, pct: before.week.pct + ((win[after].week.pct - before.week.pct) * (ago - before.t)) / (win[after].t - before.t) } : { t: win[0].t, pct: win[0].week.pct };
  const slope = last.t - from.t >= 3600e3 ? Math.max(0, (last.week.pct - from.pct) / (last.t - from.t)) : 0; // percent per millisecond
  const pct = last.week.pct;
  const hitAt = pct >= 100 ? last.t : slope > 0 ? Math.round(last.t + (100 - pct) / slope) : null;
  const atReset = Math.min(100, pct + slope * Math.max(0, resets - last.t));
  return { week: { t: last.t, pct, resets: last.week.resets, slopePerHour: slope * 3600e3, hitAt: hitAt && hitAt <= resets ? hitAt : null, atReset } };
}

// The events of the log as what reads them (forward mode) wants them: of the contract's ({ kind: 'ev', ev }) a request
// as an `approval` (`ask`: the contract's; a permission with the tool it is for: `tool`, the one thing it acts on, `one`,
// and `description`), its end as an `approval_done`, the main text as `said`, a tool as `working` and a turn's end as
// `turn_end` ({ status, error }); null for what it has no use for; the others as they are. One per daemon: it keeps what
// each open request offered, and the steps under way (a permission is for one of them).
export function conversation() {
  const asks = new Map(), steps = new Map(); // rid -> the request; `sid item` -> the tool step running
  return (e) => {
    if (e.kind !== 'ev') return e;
    const ev = e.ev, base = { sid: e.sid, engine: e.engine, nativeSessionId: e.nativeSessionId, seq: e.seq };
    if (e.past) return null;
    switch (ev.type) {
      case 'ask': {
        if (ev.kind === 'form' || ev.questions?.some((q) => q.secret)) return null;
        asks.set(ev.id, ev);
        if (ev.kind !== 'permission') return { ...base, kind: 'approval', rid: ev.id, ask: ev };
        const t = ev.item && steps.get(`${e.sid} ${ev.item}`);
        return { ...base, kind: 'approval', rid: ev.id, ask: ev, tool: t?.name || ev.text, one: t && (t.command || t.path || t.files?.[0]?.path || t.url || t.query), description: t ? [ev.text, ev.why].filter(Boolean).join('\n') : ev.why };
      }
      case 'ask.done': {
        const a = asks.get(ev.id);
        asks.delete(ev.id);
        if (!a) return null;
        const tone = a.choices?.find((c) => c.id === ev.choice)?.tone;
        const labels = ev.answers && Object.fromEntries(Object.entries(ev.answers).map(([id, list]) => {
          const q = a.questions?.find((x) => x.id === id);
          return [q?.text || id, list.map((v) => q?.options.find((o) => o.id === v)?.label || v).join(', ')];
        }));
        return { ...base, kind: 'approval_done', rid: ev.id, cancelled: ev.how === 'gone', allow: ev.how === 'answered' && (a.kind === 'permission' ? tone !== 'deny' : !!labels && Object.keys(labels).length > 0), ...(labels ? { answers: labels } : {}) };
      }
      case 'item':
        if (ev.kind === 'tool') { if (ev.phase === 'end') steps.delete(`${e.sid} ${ev.id}`); else steps.set(`${e.sid} ${ev.id}`, ev); } // (every step ends, a cut one too)
        if (ev.parent) return null;
        if (ev.kind === 'text' && ev.phase === 'end') return { ...base, kind: 'said', text: ev.text };
        return ev.kind === 'tool' && ev.phase === 'start' ? { ...base, kind: 'working' } : null;
      case 'notice': return ev.level === 'error' ? { ...base, kind: 'error', text: ev.text } : null; // (a refusal: rate limited, say)
      case 'turn.end': return { ...base, kind: 'turn_end', status: { done: 'success', interrupted: 'interrupted', failed: 'error' }[ev.how], ...(ev.error ? { error: ev.error } : {}) };
      default: return null;
    }
  };
}
// The slash commands that change a session wait in the same queue as its messages.
export function queuedSessionCommand(text) {
  const match = /^\/(clear|detach|branch)(?:\s+([\s\S]*))?$/.exec(String(text || '').trim());
  return match ? { name: match[1], args: match[2] || '' } : null;
}
