// Long-lived daemon on the remote host. Owns every session, of every engine (engines/), so they keep
// running when the laptop disconnects. Clients talk newline-delimited JSON over
// a Unix socket (reached through `ssh host node attach.mjs`, no TCP port).
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHost } from './daemon/host.mjs';
import { createLocal } from './daemon/local.mjs';
import { alive, log, nativeOf, pidAlive, procsOf, readPrompt, reply, resolveDir, shownOf, userPath, writeJson } from './daemon/util.mjs';
import { createMedia } from './daemon/media.mjs';
import { createBtw } from './daemon/btw.mjs';
import { createFolders } from './daemon/folders.mjs';
import { createSettings } from './daemon/settings.mjs';
import { createCore } from './core/index.mjs';
import { openEngine } from './engines/registry.mjs';
import { claudeEngine } from './engines/claude/index.mjs';
import codexEngine from './engines/codex/index.mjs';
import geminiEngine from './engines/gemini/index.mjs';
import { PROTOCOL, MAX_IMAGES, CODE_FILES, conversation, fingerprint, lines, privateDir, fireTimers, moveClock, later, every, sessionNotes, isSessionMessage, taskNotifications, readRange, writeFileAtomic, isPort, isHostReport, hostNotes } from './shared.mjs';
import { ago, grep, oneLine, outline, show, stamp, turnsOf } from './history.mjs';
import { KEEP_DAYS, engineUsage } from './usage.mjs';
import { createSlackLink } from './slack.mjs';
import { createForward } from './forward.mjs';
import { createAutoHost } from './autohost.mjs';
import { machine } from './machine.mjs';
import { createFiles } from './daemon/files.mjs';
import { createReach } from './daemon/reach.mjs';
import { createPeers } from './daemon/peers.mjs';
import { createLists } from './daemon/lists.mjs';
import { createWorkplace } from './daemon/workplace.mjs';
import { createProcesses } from './daemon/processes.mjs';
import { createUnits } from './daemon/units.mjs';
import { createJobs } from './daemon/jobs.mjs';
import { createHandover } from './daemon/handover.mjs';

// Set once the daemon listens. Until then an error nobody caught ends it (see process.on('uncaughtException')).
let startedUp = false;
// IRO_ROOT: this machine's folder, when several share ~/.iro-coding (client/root.mjs finds it, and hands it on)
const DIR = process.env.IRO_DIR || process.env.IRO_ROOT || path.join(os.homedir(), '.iro-coding');
const SOCK = path.join(DIR, 'daemon.sock');
const BOOT = randomUUID(); // lets clients notice a daemon restart
// The node this daemon runs on is on PATH, for the npm it asks (checkSdk) and for what sessions run
// (`node …/progress.mjs`), also when the client's --remote-node named one the login shell's PATH doesn't
// have (set up in .bashrc only, say). Last on it: a project's own node still comes first.
{
  const bin = path.dirname(process.execPath), dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  if (!dirs.includes(bin)) process.env.PATH = [...dirs, bin].join(path.delimiter);
}
// The release folder this daemon runs from (releases/r<time> on a host; see client/client.mjs).
const RELEASE = path.basename(path.dirname(fileURLToPath(import.meta.url)));
// What a session is told about the web UI it is shown in: skills/, next to this file in a release (the client
// copies it there) and beside server/ in a checkout. system-prompt.md goes into the engine's system prompt; the
// skills (skills/<name>/SKILL.md, named irowell:<name>) are given to every session, each engine taking them its
// own way. Both are read as each session starts, so an edit in a checkout (the client's UI Skills
// page writes there) reaches the next session without a restart.
// (IRO_SKILLS_DIR: another folder, for the tests)
const SKILLS_DIR = process.env.IRO_SKILLS_DIR || [new URL('./skills/', import.meta.url), new URL('../skills/', import.meta.url)].map(fileURLToPath).find((d) => fs.existsSync(d));
const UI_PROMPT_FILE = SKILLS_DIR && path.join(SKILLS_DIR, 'system-prompt.md');
// IroWell's tools, given to every session (see sessionTool).
const TOOLS_FILE = fileURLToPath(new URL('./tools.mjs', import.meta.url));
// The notes a message IroWell sent stands for ([]: the user wrote it): background jobs that ended, other sessions'
// messages, Auto Host's reports.
const notesIn = (text) => (/^<(task-notification|session-message|auto-host)>/.test(text.trimStart())
  ? text.trimStart().split(/(?<=<\/(?:task-notification|session-message|auto-host)>)\s*/).flatMap((b) => (isSessionMessage(b) ? sessionNotes(b) : isHostReport(b) ? hostNotes(b) : taskNotifications(b))) : []);
// (remotePrompt: what a session is told besides while the user is on another computer; see "where the user is")
const uiPrompt = () => [readPrompt(UI_PROMPT_FILE), preferences.style().text.trim(), remotePrompt()].filter(Boolean).join('\n\n');
// Fingerprint of this release's code (CODE_FILES, beside this file) as it started and of skills/ as it is
// now (what the next session gets): the client takes the same one of its checkout (client/main.mjs) to
// spot an outdated server.
// Every connection's hello has it, a skill script's too: taken again at most every CODE_MS, unless `fresh`.
// (one that is missing counts as empty: the server then only looks outdated, and an update brings it)
const SOURCE = CODE_FILES.map((f) => { try { return [f, fs.readFileSync(new URL(`./${f}`, import.meta.url))]; } catch { return [f, '']; } });
const CODE_MS = 5000;
let codeTaken = null; // { at, code }
function code(fresh = false) {
  if (!fresh && codeTaken && Date.now() - codeTaken.at < CODE_MS) return codeTaken.code;
  codeTaken = { at: Date.now(), code: fingerprint(SOURCE, SKILLS_DIR || null) };
  return codeTaken.code;
}
// The engines of this server, as the core runs them (none but the tests' with IRO_TEST_ENGINES_ONLY).
const ENGINES = process.env.IRO_TEST_ENGINES_ONLY ? [] : [claudeEngine(), codexEngine, geminiEngine];
// An engine opened for one question alone (the flags below), in its own folder.
const alone = (engine) => openEngine(engine, { home: path.join(DIR, 'engines', engine.id), event: () => {}, narrow: () => {}, log: () => {}, skills: () => skillList() });
// Whether the engines installed here run, and those of `ids` (comma-separated) whether installed or not, as each one's
// runtime says (its contract's `runtime`; installed: it says where): '' if they do, else why the first that doesn't.
// (`packaged`: those whose packages npm installed beside this file instead; one it skipped is no engine at all.) Nothing is written.
const packagedHere = (engine) => !!engine.packages?.every((p) => fs.existsSync(new URL(`./node_modules/${p}/package.json`, import.meta.url)));
async function runtimesWhy(ids = '', { packaged = false } = {}) {
  const named = ids.split(',');
  for (const engine of ENGINES) {
    if (packaged && !packagedHere(engine)) continue;
    const r = await alone(engine).runtime();
    if (!r.ok && (packaged || r.path || named.includes(engine.id))) return r.why || `${engine.label} does not run`;
  }
  return '';
}
// `node daemon.mjs --check-engines [ids]` (install.sh, and a retiring daemon before it starts this release): exits 0
// when the engines installed here and those named run, else 1 with why. Nothing else of the daemon runs.
// `--check-packages` (install.sh): the same of the engines that come in this release's packages (engine.packages).
if (['--check-engines', '--check-packages'].includes(process.argv[2])) {
  const why = await runtimesWhy(process.argv[2] === '--check-engines' ? process.argv[3] : '', { packaged: process.argv[2] === '--check-packages' });
  if (why) console.error(why);
  process.exit(why ? 1 : 0);
}
// `node daemon.mjs --engine-packages` (install.sh, the client): the npm packages that are engines' runtimes, one a line:
// an update fetches their newest.
if (process.argv[2] === '--engine-packages') {
  for (const engine of ENGINES) for (const p of engine.packages || []) console.log(p);
  process.exit(0);
}
// `node daemon.mjs --prepare-engines` (install.sh, the client, as the server is updated): each engine that installs its own
// runtime brings this release's version, where it was installed before (its `install` with `update`). Exits 1 if one
// couldn't, with why; the others are ready all the same.
if (process.argv[2] === '--prepare-engines') {
  let failed = false;
  for (const engine of ENGINES.filter((e) => e.supports['runtime.install'] === true)) {
    try { await alone(engine).install({ update: true }); } catch (e) { failed = true; console.error(`could not prepare ${engine.label}: ${e.message}`); }
  }
  process.exit(failed ? 1 : 0);
}
// Who you are on this host, for the avatar on your messages: git's user.name, else the login name.
let USER_NAME = '';
try { USER_NAME = execFileSync('git', ['config', '--global', 'user.name'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).toString().trim(); } catch {}
if (!USER_NAME) try { USER_NAME = os.userInfo().username; } catch {}

// While starting, such an error ends the daemon: a half-started one would never listen nor exit (its timers
// keep it up), and every attach would start another. Once it listens, it is logged and the daemon goes on.
const uncaught = (what) => (e) => {
  log(what, e);
  if (!startedUp) process.exit(1);
};
process.on('uncaughtException', uncaught('uncaught'));
process.on('unhandledRejection', uncaught('unhandled'));

// ---- event log: every UI-visible change is an event with a global seq ----
const events = [];
let seq = 0;
const subscribers = new Set(); // clients that have synced and get live events
const taps = []; // what else reads every event as it is logged (forward mode)
const rawTaps = []; // the same, as the log has them (Auto Host)
// (`replay`: an event of the past logged again — a transcript's history, the previous daemon's log in an update —
// not something happening now: it is read, never acted on)
const conversationEvent = conversation();
const tap = (raw, replay = false) => {
  for (const t of rawTaps) try { t(raw, replay); } catch (err) { log('event tap', err); }
  const e = conversationEvent(raw);
  if (!e) return;
  for (const t of taps) try { t(e, replay); } catch (err) { log('event tap', err); }
};

const line = (obj) => JSON.stringify(obj) + '\n';
// (lines: a 'data' listener that calls its function with each complete line, from ./shared.mjs)
const toSubscribers = (l) => { for (const c of subscribers) c.write(l); };

// Streaming deltas are live-only: not logged, not replayed.
function partial(sid, p) {
  if (!handover.movedAway(sid)) toSubscribers(line({ type: 'partial', sid, ...p }));
}

function emit(sid, ev, replay = false) {
  if (handover.movedAway(sid)) return; // the new daemon carries this session on, under the same sid
  const s = sessions.get(sid);
  return logged({ type: 'event', seq: ++seq, sid, ts: Date.now(), ...(s ? { engine: s.engine, nativeSessionId: s.nativeSessionId } : {}), ...ev }, replay);
}
// An event into the log: to the pages, and to what else reads it. Its seq.
function logged(e, replay) {
  events.push(e);
  toSubscribers(line(e));
  tap(e, replay);
  return e.seq;
}

// ---- sessions ----
const sessions = new Map();
let autohost = null; // (Auto Host: ./autohost.mjs, set up below)
const HOLD_MS = Number(process.env.IRO_HOLD_MS ?? 5000);
// The sessions of every engine (server/engines), run by the core: Claude's, Codex's, and those IRO_TEST_ENGINES names, a
// module with the tests' own (a list of declarations, its default export; with IRO_TEST_ENGINES_ONLY, those alone: the
// page's suites). The core guesses at the next message while a page is open and Settings lets it. Each engine's account,
// as the core hears it, is what that engine's plan usage is kept by (usages).
const ALL_ENGINES = [...ENGINES, ...(process.env.IRO_TEST_ENGINES ? (await import(pathToFileURL(process.env.IRO_TEST_ENGINES).href)).default : [])];
let usages = new Map(); // engine id -> its usage (engineUsage: below, once the core is up)
const core = createCore({ dir: DIR, hostName: os.hostname(), sessions, remote: () => handover.remote, emit, partial, log, holdMs: HOLD_MS,
  signinMs: Number(process.env.IRO_AUTH_POLL_MS) || 15000, // (shorter in the tests)
  onAccount: (engine, a, key) => usages.get(engine)?.know(key), resolveDir, addFolder: (d) => folderStore.add(d), saveMedia: (im) => media.save(im), shownOf, defaultsOf: (engine) => preferences.defaultsOf(engine),
  engines: ALL_ENGINES,
  resetEvents: (sid, seqs) => forgetEvents(seqs), workOf: (s) => workplace(s),
  instructions: () => uiPrompt(), skills: () => skillList(), unpicked: () => skillList(true).map((x) => x.path),
  // (a message goes: from here on, another worktree is said again, once each, until the next one: workplaceNote)
  turnNotes: (s) => { s.workplaceAsked?.clear(); return [progressNews(s.nativeSessionId)].filter(Boolean); },
  toolRan: (s, e) => workplaceNote(s, e),
  suggests: () => preferences.suggest() && subscribers.size > 0, procsOf: (s) => procsOf(s), commandRan: (s, e, ended) => noteCommand(s, e, ended), ended: (s, how) => leftovers(s, how),
  toolsOf: (sid) => ({ name: 'irowell', command: process.execPath, args: [TOOLS_FILE], env: { IRO_SID: sid, IRO_DIR: DIR } }),
  notesOf: (text) => notesIn(text), viaOf: (engine, id, turn) => autohost?.viaOf(engine, id, turn) || '' });
// Events taken out of the log, here and in the copies of those that have them.
function forgetEvents(seqs) {
  const gone = new Set(seqs), keep = events.filter((e) => !gone.has(e.seq));
  events.length = 0;
  for (const e of keep) events.push(e);
  toSubscribers(line({ type: 'compact', removed: seqs, replaced: [] }));
}
// IroWell's skills, as an engine is told of them: { name, description, path } of each skills/<name>/SKILL.md. With
// `unpicked`, only those the user doesn't pick (user-invocable: false).
function skillList(unpicked = false) {
  let names = [];
  try { names = fs.readdirSync(SKILLS_DIR); } catch {}
  return names.flatMap((n) => {
    const file = path.join(path.resolve(SKILLS_DIR), n, 'SKILL.md');
    try {
      const text = fs.readFileSync(file, 'utf8'), head = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] || '';
      if (unpicked && !/^user-invocable:\s*false\s*$/m.test(head)) return [];
      return [{ name: n, description: /^description:\s*(.+)$/m.exec(head)?.[1].trim().replace(/^(["'])([\s\S]*)\1$/, '$2') || '', path: file }];
    } catch { return []; }
  });
}
const processes = createProcesses({
  get core() { return core; },
  get ALL_ENGINES() { return ALL_ENGINES; },
  get nativeOf() { return nativeOf; },
  get sessions() { return sessions; },
  get subscribers() { return subscribers; },
  get alive() { return alive; },
  get moving() { return handover.moving; },
  get reportable() { return jobs.reportable; },
  jobEnded,
  procEndNote,
  get forgetJob() { return jobs.forgetJob; },
  noteJobs,
  get pidAlive() { return pidAlive; },
  get log() { return log; },
  stopUnitsOf,
  get remote() { return handover.remote; },
  unitsLeft,
  get retiring() { return handover.retiring; },
  get toSubscribers() { return toSubscribers; },
  get line() { return line; }
});
function leftovers(...args) { return processes.leftovers(...args); }
function liveCids(...args) { return processes.liveCids(...args); }
function sendLeftBehind(...args) { return processes.sendLeftBehind(...args); }
function procScan(...args) { return processes.procScan(...args); }
function scanProcs(...args) { return processes.scanProcs(...args); }
function leftBehindList(...args) { return processes.leftBehindList(...args); }
function leftBehind(...args) { return processes.leftBehind(...args); }
function descendsFrom(...args) { return processes.descendsFrom(...args); }
function stopProcs(...args) { return processes.stopProcs(...args); }
function scriptSession(...args) { return processes.scriptSession(...args); }

const units = createUnits({
  get DIR() { return DIR; },
  get log() { return log; },
  get sessions() { return sessions; },
  get alive() { return alive; },
  get processes() { return processes; },
  get moving() { return handover.moving; },
  get core() { return core; },
  get subscribers() { return subscribers; },
  get retiring() { return handover.retiring; },
  liveCids,
  jobEnded,
  sendLeftBehind
});
function procEndNote(...args) { return units.procEndNote(...args); }
function stopUnitsOf(...args) { return units.stopUnitsOf(...args); }
function unitsLeft(...args) { return units.unitsLeft(...args); }
function unitScan(...args) { return units.unitScan(...args); }

const jobs = createJobs({
  get DIR() { return DIR; },
  get units() { return units; },
  get processes() { return processes; },
  get retiring() { return handover.retiring; },
  get pidAlive() { return pidAlive; },
  get log() { return log; },
  get alive() { return alive; },
  get moving() { return handover.moving; },
  get core() { return core; },
  unitScan
});
function noteCommand(...args) { return jobs.noteCommand(...args); }
function jobEnded(...args) { return jobs.jobEnded(...args); }
function noteJobs(...args) { return jobs.noteJobs(...args); }

const media = createMedia({
  DIR, eachEvent: () => events, retiring: () => handover.retiring, exiting: () => exiting,
});

// ---- plan usage: the history (sampled on the hour and the half hour) and the level on screen ----
// Every engine's is kept the same way (./usage.mjs): its own limits op answers; it is asked at most once per USAGE_GAP,
// whoever asks (the sampler, a client coming back to the page), except that the sampler's first ask in a slot goes.
const USAGE_GAP = (Number(process.env.IRO_USAGE_GAP_MIN) || 5) * 60 * 1000;
// An update has begun (set by retire, below): this daemon hands its sessions over and stops writing shared files.
// Declared up here: the usage set up below asks it while the module is still loading.
// (IRO_NO_USAGE_RECORD: a test that brings its own usage history: nothing is sampled.)
const USAGE_FILES = { write: writeFileAtomic, off: () => !!handover.retiring, idle: !!process.env.IRO_NO_USAGE_RECORD, log };
// One sample per interval (Settings: 30 minutes by default), taken on the local clock (:00 and :30), looked at every minute.
const sampleAll = () => {
  if (handover.retiring) return; // an update has begun: the new daemon keeps the history, one writer only
  const now = new Date(), every = preferences.usageInterval(), slot = new Date(now).setMinutes(now.getMinutes() - (now.getMinutes() % every), 0, 0);
  for (const u of usages.values()) void u.sample(slot, every);
};
const pruneUsage = () => { for (const u of usages.values()) u.store.prune(); };
setTimeout(sampleAll, 20 * 1000);
setInterval(sampleAll, 60 * 1000);
// Once soon after the start as well: a daemon replaced by an update within 6 hours would never prune.
setTimeout(pruneUsage, 60 * 1000);
setInterval(pruneUsage, 6 * 3600 * 1000);

const folderStore = createFolders({
  DIR, core, sessions, partial, liveOwn: () => handover.liveOwn(), remote: () => handover.remote,
  someEvent: (test) => events.some(test), close: (client, args) => handlers.close(client, args),
});
const preferences = createSettings({ DIR, core, partial, sampleAll });
const btw = createBtw({ DIR, core, sessions, partial });

const files = createFiles({
  get log() { return log; },
  get userPath() { return userPath; },
  get sessions() { return sessions; }
});
function browse(...args) { return files.browse(...args); }
function fuzzy(...args) { return files.fuzzy(...args); }
function listFiles(...args) { return files.listFiles(...args); }
function readForView(...args) { return files.readForView(...args); }

// ---- client commands ----
// A command with an `id` is a request: its return value (or thrown error) is sent back as a reply.
// ---- each engine's usage: its plan's limits, sampled, and what its work on this machine cost (engineUsage, ./usage.mjs) ----
const told = (engine) => (account, limits) => partial('', { op: 'limitsOf', engine, account, limits });
usages = new Map(core.usages().map((u) => [u.id, engineUsage({ ...USAGE_FILES, ...u, dir: DIR, gap: USAGE_GAP, told: told(u.id) })]));
core.onLimits((id, r) => usages.get(id).got(r));
const usageOf = (engine) => usages.get(engine) || (() => { throw new Error(engine ? `No engine ${engine} here` : 'Say which engine’s usage'); })();
// What every engine gives client.mjs in a dump, by engine.
const everyEngine = async (give) => Object.fromEntries(await Promise.all([...usages].map(async ([id, u]) => [id, await give(u)])));
// client.mjs collects these totals from every machine it connects to and keeps them all on the computer
// it runs on (costDump), under each machine's id: a daemon only ever counts its own machine. What Claude
// and Codex keep in a home that machines share (client/root.mjs) each of them reads, so there the id is the home's, or that
// work would count once for each.
const SHARED_DIR = path.join(DIR, '..', '..');
const MACHINE_FILE = path.join(path.basename(path.dirname(DIR)) === 'hosts' && path.basename(SHARED_DIR) === '.iro-coding' ? SHARED_DIR : DIR, 'machine');
let MACHINE = '';
try { MACHINE = fs.readFileSync(MACHINE_FILE, 'utf8').trim(); } catch {}
if (!MACHINE) { MACHINE = randomUUID(); try { fs.writeFileSync(MACHINE_FILE, MACHINE + '\n'); } catch {} }

const handlers = {
  // client.mjs's heartbeat: a connection that stops answering is dropped and made again (any reply
  // does; a daemon from before this answers "doesn't know").
  ping() { return null; },
  // (the tests: run the pending timers of a name now; server/shared.mjs later. The connection asking is no client of
  // the UI's meanwhile: an idle exit fired so is not kept off by it.)
  testFire(c, { name }) {
    const was = handover.clients.delete(c);
    try { return fireTimers(name); } finally { if (was && !c.destroyed) handover.clients.add(c); }
  },
  // (and move its clock on by `ms`: server/shared.mjs clock)
  testClock(c, { ms }) { return moveClock(ms); },
  // Replay history, then start live events. Same tick => no gap, no reordering.
  sync(c, { since = 0, boot }) {
    if (boot !== BOOT) since = 0;
    // A client that comes back to this daemon still has the log up to `since` as it was then. A trim while it
    // was away (compactEvents) took rows out that it never heard of: one archived meanwhile would stay on its
    // pages, detached. It is told what of its copy is left (as runs of seqs) and the rows trimmed to stubs.
    if (since > 0) {
      const kept = [];
      for (const e of events) {
        if (e.seq > since) break;
        const last = kept.at(-1);
        if (last && last[1] === e.seq - 1) last[1] = e.seq; else kept.push([e.seq, e.seq]);
      }
      c.write(line({ type: 'compact', upTo: since, kept, removed: [], replaced: events.filter((e) => e.seq <= since && e.compacted) }));
    }
    // How far each session's turns have been looked at goes ahead of the log: a 'seen' comes long after the
    // turn end it covers, and a page drawing in between would show that turn as news for a moment.
    const ends = {};
    for (const e of events) if (e.kind === 'seen' && e.seq > since) ends[e.sid] = e.end;
    if (Object.keys(ends).length) c.write(line({ type: 'seen', ends }));
    for (const e of events) if (e.seq > since) c.write(line(e));
    core.live((m) => c.write(line(m)));
    subscribers.add(c);
    core.checkSignins(); // (the UI's connection: not a skill's script, nor a one-off command's)
  },
  // Background work per session, for the sidebar colours.
  async overview() {
    procScan();
    const mine = [...sessions.values()].map((s) => ({ sid: s.id, tasks: core.tasksOf(s).length, procs: procsOf(s).length }));
    const theirs = await Promise.all([...handover.links].map((l) => l.request({ type: 'overview' }).then((r) => r.data || [])));
    return [...mine, ...theirs.flat().filter((x) => handover.remote.get(x.sid))];
  },
  // Left running (the dialog by the server's name): what sessions that have ended left behind, and stopping one
  // of those jobs (its top process and every process of it under that).
  leftRunning() {
    const scan = scanProcs();
    if (!scan) throw new Error(processes.NO_SCAN);
    sendLeftBehind(scan); // (the pages are told what it saw: a count lagging behind the list until the next scan reads wrong)
    return leftBehindList(scan);
  },
  stopLeftRunning(c, { pid, unit }) {
    if (unit) {
      if (![...unitsLeft().values()].flat().some((u) => u.unit === unit)) throw new Error('That unit is no longer running, or its session is');
      log(`stopping unit ${unit}, left running by a session that has ended`);
      return units.stopUnit(unit);
    }
    const scan = scanProcs();
    if (!scan) throw new Error(processes.NO_SCAN);
    const top = [...leftBehind(scan).values()].flat().find((p) => p.pid === pid);
    if (!top) throw new Error('That process is no longer running, or its session is');
    const procs = scan.list.filter((p) => p.cid === top.cid && descendsFrom(p.pid, pid, scan.info));
    log(`stopping ${procs.length} process(es) left running by session ${top.cid}: ${top.cmd.slice(0, 80)}`);
    stopProcs(procs); // (the page hears when they have gone: leftRunning)
  },
  // Stop one of a session's background processes (a unit: systemctl stop). The engine isn't told it ended.
  async killProc(c, { sid, pid, unit }) {
    const s = sessions.get(sid);
    const p = s && procsOf(s).find((x) => (unit ? x.unit === unit : !x.unit && x.pid === pid));
    if (!p) throw new Error('Not one of this session\'s background processes');
    const key = p.unit ? `unit:${[...units.unitRuns.values()].find((u) => u.unit === p.unit)?.inv}` : `proc:${p.pid}@${p.started}`;
    (s.quiet ||= new Set()).add(key);
    try {
      if (p.unit) return await units.stopUnit(p.unit);
      // The whole job, as Left running stops one: its top process and every process of it under that (a
      // `bash run.sh` stopped alone leaves its python on as the job's new top), SIGKILL after the grace.
      const scan = scanProcs();
      const procs = scan ? scan.list.filter((x) => x.cid === processes.cidOf(s) && descendsFrom(x.pid, pid, scan.info)) : [];
      if (!procs.some((x) => x.pid === pid)) { process.kill(pid, 'SIGTERM'); setTimeout(procScan, 1500); return; } // (no scan: the top one, as before)
      stopProcs(procs);
    } catch (e) { s.quiet.delete(key); throw e; } // (it runs on: its end is news)
  },
  // A page has shown the turn of this session that ended at `end` (its result's ts): no page shows it as news
  // any more (the sidebar dot's two rings), in any browser.
  seen(c, { sid, end }) {
    const s = session(sid);
    if (typeof end !== 'number' || end <= (s.seenEnd || 0)) return;
    s.seenEnd = end;
    emit(sid, { kind: 'seen', end });
  },
  async complete(c, { sid, cwd, query: q = '' }) {
    const dir = sessions.get(sid)?.cwd || (cwd && resolveDir(cwd)); // a draft has only its folder
    if (!dir) throw new Error('No such session');
    q = String(q);
    return /^(~|\.\.)$|^(~|\.{1,2})?\//.test(q) ? browse(dir, q) : fuzzy(await listFiles(dir), q);
  },
  // A slice of a file, base64, for the file viewer (images, video, big text): read in chunks so a big
  // file streams over the ssh pipe with progress instead of one giant message.
  // `size` and `mtime` (ms): the file as the first chunk found it (its reply's), so the pieces of one read are of
  // one version of the file: one written over meanwhile (a plot a training run keeps saving) fails, and is
  // read again, instead of making a blob of two versions. (A page from before this sends neither.)
  readChunk(c, { path: p, offset = 0, length = 1 << 20, size, mtime }) {
    const file = userPath(p);
    const st = fs.statSync(file);
    if (!st.isFile()) throw new Error('Not a file');
    if ((size != null && Number(size) !== st.size) || (mtime != null && Number(mtime) !== st.mtimeMs)) throw new Error('The file changed while it was being read: open it again');
    const n = Math.max(0, Math.min(Number(length) || 0, 4 << 20, st.size - offset));
    const buf = readRange(file, Number(offset) || 0, n);
    return { size: st.size, mtime: st.mtimeMs, offset, data: buf.toString('base64'), eof: offset + n >= st.size };
  },
  // Plan usage and spend, of the engine a page asks about. The level on screen now;
  // the engine is asked too (at most once per USAGE_GAP), and a newer answer is pushed when it comes.
  limits(c, { engine } = {}) {
    const u = usageOf(engine);
    void u.ask();
    return u.store.level();
  },
  usageHistory(c, { engine, days = 7 } = {}) { return usageOf(engine).store.history(Number(days) || 7); },
  // What the work on this machine cost at API rates, by half hour, over the last KEEP_DAYS. (The page asks
  // client.mjs, which adds up the machines of the account; costDump is the same for it, with whose totals they are.)
  usageCost(c, { engine } = {}) { return usageOf(engine).spend(); },
  // (`prices`: which table priced them; when it changes the client takes the totals as they are, lower ones too.)
  async costDump() {
    return { machine: MACHINE, engines: await everyEngine(async (u) => { const spent = await u.spend().catch(() => []); return { prices: u.prices, slots: spent, noPrice: u.noPrice }; }) }; // (prices, noPrice: of that spend)
  },
  // For client.mjs, which evens out the usage history of the machines it is connected to: the samples on
  // file here with the account they belong to, and those another machine of that account has that this one
  // lacks (see usageStore's merge). An account that isn't known, or not the same, merges nothing.
  async usageDump(c, { days } = {}) {
    const dump = (u) => ({ account: u.account, samples: u.store.history(Number(days) || KEEP_DAYS) });
    return { engines: await everyEngine(dump) };
  },
  usageMerge(c, { engine, account, samples }) {
    const u = usageOf(engine);
    if (!u.account || account !== u.account) throw new Error('The samples are of another account');
    return { added: u.store.merge(samples) };
  },
  // Estimate for the rest of the weekly cycle (weekForecast, ./shared.mjs).
  usageForecast(c, { engine } = {}) { return usageOf(engine).store.forecast(); },
  // Where a path mentioned in the conversation really is: relative ones are taken from the session directory.
  stat(c, { sid, path: p }) {
    const file = files.sessionPath(sid, p);
    try {
      const st = fs.statSync(file);
      return { path: file, exists: true, dir: st.isDirectory(), size: st.size, mtime: st.mtimeMs };
    } catch {
      return { path: file, exists: false };
    }
  },
  readFile(c, { sid, path: p }) {
    return readForView(files.sessionPath(sid, p));
  },
  ...media.handlers,
  ...btw.handlers,
  ...folderStore.handlers,
  getSettings: preferences.handlers.getSettings,
  styleSet: preferences.handlers.styleSet,
  // The fingerprint as of now: a daemon that reads a checkout's skills/ follows its edits (see code()).
  serverCode() { return code(true); },
  // This server's CPU, memory, GPUs and (`procs`) processes: the machine plugin's (machine.mjs).
  machine(c, { procs }) { return machine({ procs: !!procs }); },
  setSettings: preferences.handlers.setSettings,
  setSuggest: preferences.handlers.setSuggest,
};

const handover = createHandover({
  get sessions() { return sessions; },
  get alive() { return alive; },
  btwBusy: btw.busy,
  get core() { return core; },
  partial,
  get procsOf() { return procsOf; },
  reply,
  get log() { return log; },
  get handlers() { return handlers; },
  claimHost: () => hostLock.claim(),
  get DIR() { return DIR; },
  get BOOT() { return BOOT; },
  get SOCK() { return SOCK; },
  releaseLock: () => hostLock.releaseLock(),
  get events() { return events; },
  get subscribers() { return subscribers; },
  nextSequence: () => ++seq,
  logged,
  get line() { return line; },
  get toSubscribers() { return toSubscribers; },
  emit,
  get pidAlive() { return pidAlive; },
  get exiting() { return exiting; },
  dispatch,
  get RELEASE() { return RELEASE; }
});
function forward(...args) { return handover.forward(...args); }
function adoptFrom(...args) { return handover.adoptFrom(...args); }
function pruneReleases(...args) { return handover.pruneReleases(...args); }

function session(sid) {
  const s = sessions.get(sid);
  if (!s) throw new Error('No such session');
  return s;
}

// A command run as a page runs it (so one for a session still on the previous daemon is forwarded there):
// its reply's data, or it throws the reply's error.
function call(cmd) {
  return new Promise((resolve, reject) => dispatch({
    write(l) {
      const m = JSON.parse(l);
      if (m.type === 'reply') (m.error != null ? reject(new Error(m.error)) : resolve(m.data));
      else if (m.type === 'error') reject(new Error(m.text));
    },
  }, { ...cmd, id: 0 }));
}

function dispatch(c, cmd) {
  if (cmd.sid && handover.transferring.has(cmd.sid)) { handover.transferring.get(cmd.sid).then(() => dispatch(c, cmd)); return; }
  // Auto Host: what a page may not send a hosted session (refused here, before it is forwarded anywhere), and the host's
  // tool, its pause and its end, done by this daemon whichever runs the host's session.
  const refused = autohost.guard(cmd), own = cmd.type === 'sessionTool' ? cmd.tool === 'auto_host' : ['autoHostStop', 'autoHostPause', 'autoHostResume'].includes(cmd.type);
  const r = !refused && !own && cmd.sid && handover.remote.get(cmd.sid);
  // (A branch is made here even from a session that still lives on the previous daemon: a session born
  // there would never reach us, its events being relayed only for sessions we adopted. It needs only the
  // transcript, which the page names.)
  if (r && cmd.type !== 'branch') return forward(c, cmd, r.link);
  let out;
  try {
    if (refused) throw new Error(refused);
    // A session being handed over answers "moved" once the new daemon knows it (which then runs the command).
    out = own ? (cmd.type === 'sessionTool' ? autohost.tool(cmd.sid, cmd.args) : handlers[cmd.type](c, cmd)) : cmd.sid && handover.moving.has(cmd.sid) ? handover.moving.get(cmd.sid).then(() => {
      if (sessions.has(cmd.sid)) return handlers[cmd.type](c, cmd);
      throw new Error(handover.MOVED);
    }) : handlers[cmd.type](c, cmd);
  } catch (e) {
    out = Promise.reject(e);
  }
  if (out === handover.SENT) return;
  if (cmd.id == null) {
    Promise.resolve(out).catch((e) => reply(c, { type: 'error', text: String(e?.message || e) }));
    return;
  }
  // `sized` (client.mjs, for an answer it shows arriving: the Usage page's sync bar): the length of the
  // reply's line goes right ahead of it.
  const answer = (obj) => {
    const l = line(obj);
    if (cmd.sized) c.write(line({ type: 'replySize', id: cmd.id, size: l.length }));
    c.write(l);
  };
  Promise.resolve(out).then(
    (data) => answer({ type: 'reply', id: cmd.id, data: data ?? null }),
    (e) => answer({ type: 'reply', id: cmd.id, error: String(e?.message || e) }),
  );
}

const reach = createReach({
  get DIR() { return DIR; },
  get SKILLS_DIR() { return SKILLS_DIR; },
  get readPrompt() { return readPrompt; },
  get line() { return line; },
  get handlers() { return handlers; },
  writeJson,
  get clients() { return handover.clients; },
  get uiPrompt() { return uiPrompt; }
});
function remotePrompt(...args) { return reach.remotePrompt(...args); }
function askClients(...args) { return reach.askClients(...args); }

const peers = createPeers({
  askClients,
  get clients() { return handover.clients; },
  get reach() { return reach; },
  get core() { return core; },
  get notesIn() { return notesIn; },
  get handlers() { return handlers; },
  get sessions() { return sessions; },
  get procsOf() { return procsOf; },
  hosted: (engine, cid) => autohost.hosted(engine, cid), hosts: (...a) => autohost.hosts(...a)
});

const lists = createLists({
  get DIR() { return DIR; },
  writeJson,
  partial,
  get log() { return log; },
  get handlers() { return handlers; },
  scriptSession
});
function progressNews(...args) { return lists.progressNews(...args); }

const workplaceModule = createWorkplace({
  get DIR() { return DIR; },
  get SKILLS_DIR() { return SKILLS_DIR; },
  get lists() { return lists; },
  get nativeOf() { return nativeOf; },
  get log() { return log; },
  get handlers() { return handlers; },
  scriptSession,
  get sessions() { return sessions; },
  get alive() { return alive; },
  writeJson
});
function workplace(...args) { return workplaceModule.workplace(...args); }
function workplaceNote(...args) { return workplaceModule.workplaceNote(...args); }

// ---- forward mode (./forward.mjs): a session's conversation goes on in a Slack thread, on this daemon's connection ----
const slackHooks = {};
const slackLink = createSlackLink({ DIR, log, retiring: () => !!handover.retiring || exiting, hooks: slackHooks });
Object.assign(handlers, slackLink.handlers);
const fwd = createForward({ DIR, log, events, call, partial, retiring: () => !!handover.retiring || exiting, link: slackLink });
taps.push(fwd.tap);
Object.assign(handlers, fwd.handlers);
Object.assign(slackHooks, { wants: fwd.wants, heard: fwd.heard, clicked: fwd.clicked, changed: fwd.changed });
// ---- Auto Host (./autohost.mjs): a session that hosts another for the user ----
autohost = createAutoHost({ DIR, log, core, sessions, events, call, partial, retiring: () => !!handover.retiring || exiting, link: slackLink, notesOf: notesIn, forwarded: (cid) => fwd.has(cid) });
rawTaps.push(autohost.tap);
Object.assign(handlers, autohost.handlers);

function onClient(c) {
  handover.clients.add(c);
  const drop = () => { subscribers.delete(c); handover.clients.delete(c); reach.reach.delete(c); };
  c.on('close', drop);
  c.on('error', drop);
  c.setEncoding('utf8');
  whenReady.then(() => serve(c)); // (unread data waits in the socket meanwhile)
}
// A client that has taken nothing of what waits for it for STALL_MS is gone (a laptop asleep behind an ssh
// that hasn't noticed yet): it is dropped, so its backlog doesn't grow in memory.
// A live one reconnects and syncs. Only no progress at all counts, so a slow link is never cut.
const STALL_MS = Number(process.env.IRO_STALL_MS) || 60_000;
setInterval(() => {
  const now = Date.now();
  for (const c of handover.clients) {
    const sent = c.bytesWritten - c.writableLength; // grows as writes complete
    if (!c.writableLength || sent !== c.sentMark) { c.sentMark = sent; c.sentAt = now; continue; }
    if (now - c.sentAt > STALL_MS) { log(`a client took nothing for ${STALL_MS / 1000} s (${c.writableLength} bytes waiting): dropped`); c.destroy(); }
  }
}, 5000).unref();
// Commands between client.mjs and daemons only: the page can't send these (client.mjs forwards the
// page only what `hello` lists).
const INTERNAL = new Set(['sync', 'ping', 'retire', 'adopt', 'adopted', 'usageDump', 'usageMerge', 'costDump', 'reach', 'portRequest', 'portReply', 'portsBusy', 'sessionTool', 'sessionToolFor', 'peersReply', 'uiPrompt', 'progressCli', 'workplaceCli', 'slackConfig', 'slackConfigSet', 'styleSet']);
function serve(c) {
  if (c.destroyed) return;
  reply(c, { type: 'hello', boot: BOOT, seq, pid: process.pid, host: os.hostname(), code: code(), home: os.homedir(), dir: DIR, runtimes, signins: core.signins(), user: USER_NAME, release: RELEASE,
    engines: core.ids(), protocol: PROTOCOL, maxImages: MAX_IMAGES,
    sessionVars: processes.SESSION_VARS, // (for a skill's script: scriptSession)
    commands: Object.keys(handlers).filter((n) => !INTERNAL.has(n)) });
  c.on('data', lines((l) => {
    let cmd;
    try { cmd = JSON.parse(l); } catch (e) { log('bad command', l.slice(0, 200), e); return; }
    // (who sent a message is the daemon's to say: Slack, Auto Host. A retiring daemon takes it from the new one's forward.)
    if (cmd && typeof cmd === 'object' && !handover.retiring) delete cmd.via;
    if (Object.hasOwn(handlers, cmd.type)) dispatch(c, cmd);
    else if (cmd.id != null) reply(c, { type: 'reply', id: cmd.id, error: `The server doesn't know "${cmd.type}": click Update server in the UI` });
  }));
}

// An engine that comes with the server's own packages (Claude Code, in the Agent SDK): whether updating the server would
// bring a newer one (its runtime's `newer`). Asked at start and every 6 hours (quietly skipped when offline); the client
// offers the update while one is. { engine id: { name, version: what runs here, newer: what the update brings } }
let runtimes = {};
async function checkRuntimes() {
  const next = {};
  for (const e of core.handlers.engines()) {
    if (e.supports.runtime !== true) continue;
    try {
      const r = await core.handlers.engine(null, { engine: e.id, op: 'runtime', args: { newer: true } });
      if (r.newer) next[e.id] = { name: r.newer.name, version: r.version || '', newer: r.newer.version };
    } catch {}
  }
  if (JSON.stringify(next) === JSON.stringify(runtimes)) return;
  runtimes = next;
  partial('', { op: 'runtimes', runtimes });
}
later('runtimes', 3000, checkRuntimes);
core.checkSignins(); // (each engine's sign-in, before a page asks: an engine's account is what its usage is kept by)
setInterval(checkRuntimes, 6 * 3600 * 1000).unref?.();

// ---- start: refuse to run twice, clean up a stale socket ----
try { privateDir(DIR); } catch (e) { fs.mkdirSync(DIR, { recursive: true }); log(`could not make ${DIR} private: ${e.message}`); } // (see shared.mjs)
// The release this daemon runs becomes the one new daemons start from (`current`: after a reboot, a crash
// or an idle exit), and its attach.mjs the one clients run. install.sh leaves both alone for an update, which
// may be prepared and never switched to. (Not in a checkout: it has no releases.)
function makeCurrent() {
  const rel = path.join(DIR, 'releases', RELEASE), cur = path.join(DIR, 'current'), attach = path.join(DIR, 'attach.mjs');
  try { if (fs.realpathSync(path.dirname(fileURLToPath(import.meta.url))) !== fs.realpathSync(rel)) return; } catch { return; }
  try { if (fs.readlinkSync(cur) === `releases/${RELEASE}`) return; } catch {}
  try { // (each put in place by a rename: never a moment without one)
    fs.rmSync(`${cur}.${process.pid}`, { force: true });
    fs.symlinkSync(`releases/${RELEASE}`, `${cur}.${process.pid}`);
    fs.renameSync(`${cur}.${process.pid}`, cur);
    writeFileAtomic(attach, fs.readFileSync(path.join(rel, 'attach.mjs')));
    log('current release:', RELEASE);
  } catch (e) { log('cannot make this release current:', e.message); }
}

// Clients are served once the sessions of any retiring daemon are adopted and the log is complete.
let ready;
const whenReady = new Promise((r) => (ready = r));
async function start() {
  makeCurrent();
  for (const f of fs.readdirSync(DIR)) if (/^old-[0-9a-f]{8}\.sock$/.test(f)) await adoptFrom(path.join(DIR, f));
  core.dormant();
  autohost.started({ update: handover.links.size > 0 }); // (links: the daemons this one took sessions from)
  compactEvents(); // (a log just adopted, trimmed before a client takes it all)
  ready();
  for (const l of handover.links) l.sock.write(line({ type: 'adopted' }));
  pruneReleases();
}
// ---- stopping: Stop server in the UI, `client.mjs --stop`, or idle exit ----
// Every session is closed (they come back as detached rows, resumable) and the socket removed, so the
// next attach starts a fresh daemon. Clients are told first: a stop they asked for is no connection
// loss, so they don't reconnect (which would start a new daemon right away).
let exiting = false;
async function stopDaemon(why) {
  if (exiting) return;
  exiting = true;
  log(`${why}: exiting`);
  server?.close();
  fs.rmSync(handover.retiring?.sock || SOCK, { force: true });
  hostLock.releaseLock(); // the next daemon may start while this one closes its sessions
  hostLock.release(); // (on another machine too)
  for (const c of handover.clients) c.write(line({ type: 'shutdown' }));
  for (const l of handover.links) l.request({ type: 'shutdown' }); // a daemon still finishing sessions of an older release
  await Promise.race([core.stop(), new Promise((r) => setTimeout(r, 10000))]);
  await Promise.all([...processes.stopping]); // what they left running is stopped (GRACE_MS at most)
  setTimeout(() => process.exit(0), 200); // (lets the last writes go out)
}
handlers.shutdown = () => {
  const n = handover.liveOwn().length + [...handover.remote.values()].filter((r) => !r.closed).length;
  setImmediate(() => stopDaemon('asked to stop')); // after the reply
  return { sessions: n };
};

// An unused daemon exits after IRO_IDLE_HOURS (72 by default; 0 = never). Unused means no client
// attached and nothing going on: no turn, question waiting for approval, queued message, background
// task or process, or btw answer.
const IDLE_MS = Number(process.env.IRO_IDLE_HOURS ?? 72) * 3600e3;
let lastActive = Date.now();
function idleCheck() {
  if (exiting) return;
  if (handover.clients.size || handover.links.size || handover.retiring || handover.moving.size || handover.btwBusy() || handover.liveOwn().some(handover.busy)) { lastActive = Date.now(); return; }
  if (Date.now() - lastActive >= IDLE_MS) stopDaemon(`idle for ${+(IDLE_MS / 3600e3).toFixed(3)} h`);
}
if (IDLE_MS > 0) every('idleExit', Math.max(1000, Math.min(10 * 60e3, IDLE_MS / 4)), idleCheck);

// ---- the event log stays as big as the live sessions ----
// A session whose CLI is gone keeps only what draws its sidebar row: its 'created' (turned into a
// detached row that reads its conversation from the transcript when opened, as after a restart),
// title changes, its last state and 'closed'. A row superseded by a reattach (same conversation,
// newer sid) or archived goes entirely. A session an update handed over begins again under its sid ('created', then its
// conversation read again): what it had before that goes too, or each update would leave one more copy of the whole
// conversation (the pages empty the row at its 'created'). Only deletes, never reorders: a client's `since` stays valid.
// Clients that synced earlier keep what they have; client.mjs trims its cache from 'compact'.
const COMPACT_MS = Number(process.env.IRO_COMPACT_MS) || 60_000;
// (a conversation, by its engine and the engine's id for it)
const keyOf = (x) => (x?.engine && x.nativeSessionId ? `${x.engine}:${x.nativeSessionId}` : null);
function compactEvents() {
  const info = new Map(); // sid -> { created: its last, cid, archived, state, last: when it was last active }
  const again = new Set(); // the sids with more than one 'created'
  for (const e of events) {
    const x = info.get(e.sid) || info.set(e.sid, {}).get(e.sid);
    if (e.kind === 'created') { if (x.created) again.add(e.sid); x.created = e; x.last = e.usedAt || x.last; }
    if (e.kind === 'init' || e.kind === 'created') x.cid = keyOf(e) || x.cid;
    if (e.kind === 'archived') x.archived = true;
    if (e.kind === 'state') x.state = e;
    if (e.kind === 'user_text' || (e.kind === 'ev' && e.ev.type === 'turn.end' && !e.past)) x.last = e.ts; // as the page counts activity
  }
  const newest = new Map(); // conversation -> seq of its newest row's 'created'
  for (const [sid, x] of info) {
    const row = sessions.get(sid);
    const cid = keyOf(row) || x.cid;
    if (cid && x.created && x.created.seq > (newest.get(cid) ?? 0)) newest.set(cid, x.created.seq);
  }
  const drop = new Set(), stub = new Map(); // sid -> the kept 'state' event
  for (const [sid, x] of info) {
    if (!sid || alive(sessions.get(sid)) || handover.remote.has(sid) || handover.moving.has(sid)) continue;
    const row = sessions.get(sid);
    const cid = keyOf(row) || x.cid;
    // (no 'created' left: an earlier pass dropped the row, and this came in after, e.g. its CLI's end)
    if (!x.created || x.archived || (cid && newest.get(cid) !== x.created.seq)) drop.add(sid);
    else stub.set(sid, x.state); // again for one trimmed before: what came in since goes too
  }
  // A row that goes takes its session with it, once its CLI has ended (until then a resume waits on its
  // `done`; the end is an event of that row, so a later pass gets here again). A command for its sid then finds no
  // such session.
  for (const sid of drop) if (sessions.get(sid)?.state === 'ended') sessions.delete(sid);
  if (!drop.size && !stub.size && !again.size) return;
  // (when it was last active is in what goes: kept with the row, for when it is detached)
  for (const sid of again) { const x = info.get(sid); if (x.last) x.created.usedAt = x.last; }
  const removed = [], replaced = [];
  const keep = events.filter((e) => {
    const ok = drop.has(e.sid) || (again.has(e.sid) && e.seq < info.get(e.sid).created.seq) ? false
      : !stub.has(e.sid) || e.kind === 'created' || e.kind === 'meta' || e.kind === 'closed' || e === stub.get(e.sid);
    if (!ok) removed.push(e.seq);
    return ok;
  });
  for (const sid of stub.keys()) {
    const x = info.get(sid), s = sessions.get(sid);
    if (x.created.compacted) continue;
    Object.assign(x.created, { dormant: true, compacted: true, nativeSessionId: s?.nativeSessionId || (x.cid ? x.cid.slice(x.cid.indexOf(":") + 1) : x.created.nativeSessionId), lastActive: x.last || x.created.lastActive || x.created.ts });
    delete x.created.resumed; // (its 'resumed' line went with the rest)
    delete x.created.nonce;
    if (s?.color) x.created.color = s.color;
    replaced.push(x.created);
  }
  if (!removed.length && !replaced.length) return;
  events.length = 0;
  for (const e of keep) events.push(e); // (not push(...keep): past ~100k arguments that throws, with the log already emptied)
  toSubscribers(line({ type: 'compact', removed, replaced }));
}
every('compact', COMPACT_MS, compactEvents); // (the tests: fire('compact'))

createLocal({
  DIR, liveOwn: () => handover.liveOwn(), quiet: handover.quiet, busy: handover.busy,
  btwBusy: handover.btwBusy, forwarded: (cid) => fwd.has(cid) || autohost.has(cid), close: (client, args) => handlers.close(client, args),
  retiring: () => handover.retiring,
});
const hostLock = createHost({ DIR, retiring: () => handover.retiring, exiting: () => exiting });

// Whether a daemon listens on socket `p`.
const listening = (p) => new Promise((resolve) => {
  const c = net.connect(p);
  c.once('connect', () => { c.destroy(); resolve(true); });
  c.once('error', () => resolve(false));
});

// The page's commands for conversations are the core's. One that names neither a session nor an engine (a script's, say)
// is for the default engine (Settings → General).
const defaultEngine = () => (core.has(preferences.defaultEngine()) ? preferences.defaultEngine() : core.ids()[0]);
for (const [type, handle] of Object.entries(core.handlers)) {
  handlers[type] = (c, args) => {
    const s = sessions.get(args.sid);
    if (s && args.engine && args.engine !== s.engine) throw new Error('The conversation engine cannot be changed');
    return handle(c, s || args.engine ? args : { ...args, engine: defaultEngine() });
  };
}

// Signing in to an MCP server: the engine gives the page to open, whose sign-in ends by sending the browser to a port at
// localhost on this host (`redirect_uri`, where the engine listens for it). The browser is on the user's computer: when
// this host is another one, that port is forwarded there first, at the same number (the address is the engine's to
// choose), through the user's IroWell client, as a session's port.mjs asks for one.
const callbackPort = (link) => {
  try {
    const back = new URL(new URL(link).searchParams.get('redirect_uri') || '');
    const port = Number(back.port || (back.protocol === 'http:' ? 80 : 443));
    return ['localhost', '127.0.0.1', '[::1]'].includes(back.hostname) && isPort(port) ? port : 0;
  } catch { return 0; }
};
{
  const ask = handlers.engine;
  handlers.engine = async (c, args) => {
    const out = await ask(c, args);
    const port = args?.op === 'mcpLogin' && reach.reach.get(c)?.remote && callbackPort(out?.open);
    if (!port) return out;
    const r = await handlers.portRequest(c, { port, local: port }).catch((e) => { throw new Error(`The sign-in comes back to port ${port} of this server, which could not be forwarded to your computer: ${e.message}`); });
    if (!r.here && r.local !== port) throw new Error(`The sign-in comes back to port ${port} of this server, and port ${port} on your computer is taken: free it, then sign in again`);
    return out;
  };
}

let server;
const probe = net.connect(SOCK);
probe.on('connect', () => { log('daemon already running'); process.exit(0); });
probe.on('error', async () => {
  fs.mkdirSync(DIR, { recursive: true });
  const elsewhere = hostLock.elsewhere();
  if (elsewhere) { log(`IroWell runs on ${elsewhere}, which shares ${DIR} with this machine: not starting here`); process.exit(1); }
  // Started to take over from a retiring daemon (an update), this one first checks that the engines installed here
  // and those of the sessions it hands over (IRO_TAKEOVER_ENGINES) run: with one that doesn't, every session it took
  // would fail at once, so it leaves them where they are. (The retiring daemon asked the same before it retired.)
  // A socket left by a daemon that died is no one to take over from.
  const retiringSocks = fs.readdirSync(DIR).filter((f) => /^old-[0-9a-f]{8}\.sock$/.test(f)).map((f) => path.join(DIR, f));
  if ((await Promise.all(retiringSocks.map(listening))).some(Boolean)) {
    const why = await runtimesWhy(process.env.IRO_TAKEOVER_ENGINES);
    if (why) { log('not taking over the sessions:', why); process.exit(1); }
  }
  if (!hostLock.takeLock()) { log('another daemon is starting'); process.exit(0); }
  fs.rmSync(SOCK, { force: true }); // left by a daemon that died (we hold the lock: nobody else listens there)
  server = net.createServer(onClient);
  server.on('error', (e) => { log('cannot listen on', SOCK, e.message); process.exit(1); });
  server.listen(SOCK, () => {
    fs.chmodSync(SOCK, 0o600);
    log('daemon listening on', SOCK, 'pid', process.pid);
    hostLock.claim();
    setInterval(hostLock.claim, 20e3);
    startedUp = true; // (from here an uncaught error is only logged)
    start().catch((e) => { log('start failed', e); ready(); });
  });
});
