// Long-lived daemon on the remote host. Owns every Claude session so they keep
// running when the laptop disconnects. Clients talk newline-delimited JSON over
// a Unix socket (reached through `ssh host node attach.mjs`, no TCP port).
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { randomUUID, createHash } from 'node:crypto';
import { execFileSync, execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createCore } from './core/index.mjs';
import { claudeEngine } from './engines/claude/index.mjs';
import { AUTH_BIN, CLAUDE_BIN, CLAUDE_DIR, HAIKU_TURN, checkCli, defaultMode, inbox, listSessions, oneShot, setting, settingFiles } from './engines/claude/cli.mjs';
import { PROJECTS, readRange } from './engines/claude/transcripts.mjs';
import { PRICES_VERSION, readCost, transcriptFiles } from './engines/claude/usage.mjs';
import { parseNotifications } from './engines/claude/translate.mjs';
import codexEngine, { installationIn } from './engines/codex/index.mjs';
import { CodexRpc } from './engines/codex/rpc.mjs';
import { handoverOf, migrate, relay } from './core/legacy.mjs';
import { PROTOCOL, CODE_FILES, conversation, fingerprint, lines, privateDir, PEER_ALLOW_MS, realOrNearest, within as inside, noMentions, toolPaths } from './shared.mjs';
import { KEEP_DAYS, accountKey, engineUsage, tally, usageStore } from './usage.mjs';
import { createSlackLink } from './slack.mjs';
import { createForward } from './forward.mjs';
import { machine } from './machine.mjs';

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
// What Claude is told about the web UI it is shown in: skills/, next to this file in a release (the client
// copies it there) and beside server/ in a checkout. system-prompt.md is appended to Claude Code's system
// prompt; the rest is a Claude Code plugin named irowell, whose skills (skills/<name>/SKILL.md) every
// session loads. Both are read as each session starts, so an edit in a checkout (the client's UI Skills
// page writes there) reaches the next session without a restart.
// (IRO_SKILLS_DIR: another folder, for the tests)
const SKILLS_DIR = process.env.IRO_SKILLS_DIR || [new URL('./skills/', import.meta.url), new URL('../skills/', import.meta.url)].map(fileURLToPath).find((d) => fs.existsSync(d));
const UI_PROMPT_FILE = SKILLS_DIR && path.join(SKILLS_DIR, 'system-prompt.md');
const readPrompt = (file) => { try { return fs.readFileSync(file, 'utf8').trim(); } catch { return ''; } };
// (remotePrompt: what a session is told besides while the user is on another computer; see "where the user is")
const uiPrompt = () => [readPrompt(UI_PROMPT_FILE), remotePrompt()].filter(Boolean).join('\n\n');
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
// The SDK ships its own Claude Code; it doesn't auto-update like the terminal's `claude`. The daemon
// compares it with the newest SDK on npm, and the UI offers "Update server" when it falls behind.
const SDK = { version: null, cc: null, latest: null, latestCc: null };
try {
  const pkg = JSON.parse(fs.readFileSync(new URL('./node_modules/@anthropic-ai/claude-agent-sdk/package.json', import.meta.url), 'utf8'));
  Object.assign(SDK, { version: pkg.version, cc: pkg.claudeCodeVersion || null });
} catch {}
// Whether that Claude Code is logged in here, asked of it (`claude auth status`): without a login every
// turn ends at once with "Not logged in", so the UI says so up front, with the command that logs in.
// `cmd` is the SDK's own binary: the host may have no `claude` on PATH (both share ~/.claude).
const AUTH = { loggedIn: null, cmd: '' };
// Which Claude account that login is (a fingerprint, not the address): plan usage belongs to an account, so
// two machines only compare their usage samples when this agrees. '' while unknown.
let ACCOUNT = process.env.IRO_TEST_ACCOUNT || '';
// `node daemon.mjs --check-cli` (install.sh): exits 0 when this release's Claude Code runs, else 1 with what
// is wrong. Nothing else of the daemon runs.
if (process.argv[2] === '--check-cli') {
  const { why } = await checkCli();
  if (why) console.error(why);
  process.exit(why ? 1 : 0);
}
if (process.argv[2] === '--prepare-codex') {
  try {
    const home = path.join(DIR, 'engines', 'codex'), had = [path.join(home, 'runtimes'), path.join(DIR, 'runtimes')];
    if (had.some((root) => fs.existsSync(root) && fs.readdirSync(root).some(n => n.startsWith('codex-')))) {
      const runtime = installationIn(home);
      if (runtime.status().source !== 'pinned') await runtime.install(); // (an earlier pinned one: the new version too)
      await runtime.check();
    }
    process.exit(0);
  } catch (e) { console.error(e.message); process.exit(1); }
}
if (process.argv[2] === '--check-engines') {
  try {
    const engines = (process.argv[3] || '').split(',');
    if (engines.includes('claude')) { const { why } = await checkCli(); if (why) throw new Error(why); }
    if (engines.includes('codex')) { const rpc = new CodexRpc(installationIn(path.join(DIR, 'engines', 'codex'))); await rpc.start(); await rpc.stop(); }
    process.exit(0);
  } catch (e) { console.error(e.message); process.exit(1); }
}
if (CLAUDE_BIN) AUTH.cmd = `${CLAUDE_BIN.startsWith(os.homedir() + path.sep) ? '~' + CLAUDE_BIN.slice(os.homedir().length) : CLAUDE_BIN} auth login`;
let authTimer = null, authAt = 0;
const AUTH_POLL_MS = Number(process.env.IRO_AUTH_POLL_MS) || 15000; // (IRO_AUTH_POLL_MS: shorter in the tests)
function checkAuth() {
  if (!CLAUDE_BIN) return;
  authAt = Date.now();
  execFile(AUTH_BIN, ['auth', 'status', '--json'], { timeout: 20000 }, (e, stdout) => {
    let loggedIn;
    try {
      const st = JSON.parse(stdout);
      loggedIn = st.loggedIn === true;
      if (!process.env.IRO_TEST_ACCOUNT) ACCOUNT = loggedIn ? accountKey(st.email, st.orgId) : '';
    } catch { // (it couldn't tell, e.g. it timed out: keep what we had, and while logged out ask again)
      if (AUTH.loggedIn === false) { clearTimeout(authTimer); authTimer = setTimeout(checkAuth, AUTH_POLL_MS); }
      return;
    }
    // Until it is logged in, ask again every 15 s, so the notice goes away soon after you log in.
    clearTimeout(authTimer);
    if (!loggedIn) authTimer = setTimeout(checkAuth, AUTH_POLL_MS);
    if (loggedIn === AUTH.loggedIn) return;
    AUTH.loggedIn = loggedIn;
    const l = line({ type: 'partial', sid: '', op: 'auth', auth: AUTH });
    for (const c of clients) c.write(l); // every client, also one between its hello and its sync
  });
}
// A client connecting for the UI (its sync) has it asked again, at most once a minute (it starts a ~250 MB
// CLI): a logout from a terminal since shows when the client connects. While logged out, checkAuth asks
// every 15 s itself. (Claude's engine telling of its login, a turn that answers "Not logged in" say, asks too: see tell.)
function recheckAuth() {
  if (AUTH.loggedIn !== false && Date.now() - authAt >= 60e3) checkAuth();
}
// Who you are on this host, for the avatar on your messages: git's user.name, else the login name.
let USER_NAME = '';
try { USER_NAME = execFileSync('git', ['config', '--global', 'user.name'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).toString().trim(); } catch {}
if (!USER_NAME) try { USER_NAME = os.userInfo().username; } catch {}

// State files are shared with a daemon of the previous version while it hands its sessions over (see
// "rolling updates"), so every write re-reads the file and changes only its own entry.
// A file that holds JSON of another shape than `dflt` (an array for [], an object for {}) reads as `dflt`.
const jsonKind = (v) => (Array.isArray(v) ? 'array' : typeof v);
const readJson = (file, dflt) => {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8')) ?? dflt;
    return dflt == null || jsonKind(v) === jsonKind(dflt) ? v : dflt;
  } catch { return dflt; }
};
// `text` into `file` by way of a file beside it, renamed over it: never a half-written file for a reader.
// Throws when it can't (and removes what it wrote).
function writeFileAtomic(file, text) {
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
function writeJson(file, value) {
  try { writeFileAtomic(file, JSON.stringify(value)); } catch (e) { log('cannot save', file, e.message); }
}
// Read the file afresh, change it with `fn` (in place, or return the new value), and save it.
// `fn` returning false leaves the file as it was. Returns the value as saved (or as read).
function updateJson(file, dflt, fn) {
  const v = readJson(file, dflt);
  const r = fn(v);
  if (r === false) return v;
  writeJson(file, r ?? v);
  return r ?? v;
}
// A path as the user writes it: `~` is the home directory, a relative one is in `base` (default home).
const expandHome = (p) => String(p ?? '').replace(/^~(?=$|\/)/, os.homedir());
const userPath = (p, base = os.homedir()) => path.resolve(base, expandHome(p));
const log = (...a) => console.log(new Date().toISOString(), ...a);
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
// (`replay`: an event of the past logged again — a transcript's history, the previous daemon's log in an update —
// not something happening now: it is read, never acted on)
const conversationEvent = conversation();
const tap = (raw, replay = false) => { const e = conversationEvent(raw); if (!e) return; for (const t of taps) try { t(e, replay); } catch (err) { log('event tap', err); } };

const line = (obj) => JSON.stringify(obj) + '\n';
// (lines: a 'data' listener that calls its function with each complete line, from ./shared.mjs)

// Streaming deltas are live-only: not logged, not replayed.
function partial(sid, p) {
  if (movedAway(sid)) return;
  const l = line({ type: 'partial', sid, ...p });
  for (const c of subscribers) c.write(l);
}

function emit(sid, ev, replay = false) {
  if (movedAway(sid)) return; // the new daemon carries this session on, under the same sid
  const s = sessions.get(sid);
  const e = { type: 'event', seq: ++seq, sid, ts: Date.now(), ...(s ? { engine: s.engine, nativeSessionId: s.nativeSessionId } : {}), ...ev };
  events.push(e);
  const l = line(e);
  for (const c of subscribers) c.write(l);
  tap(e, replay);
  return e.seq;
}

// ---- sessions ----
const sessions = new Map();
const HOLD_MS = Number(process.env.IRO_HOLD_MS ?? 5000);
// The sessions of every engine (server/engines), run by the core: Claude's, Codex's, and those IRO_TEST_ENGINES names, a
// module with the tests' own (a list of declarations, its default export). Claude's guesses at the next message while a
// page is open and Settings lets it, and takes the plan's windows from IroWell's own record when no session runs.
// (Claude's login changing, as its engine tells: the notice on every page asks again whether it is logged in)
const tell = (sid, p) => { if (p.op === 'engine' && p.engine === 'claude' && p.ev?.type === 'account') checkAuth(); partial(sid, p); };
const core = createCore({ dir: DIR, hostName: os.hostname(), sessions, remote: () => remote, emit, partial: tell, log, holdMs: HOLD_MS, resolveDir, addFolder: (d) => addFolder(d), saveMedia, shownOf, defaultsOf: (engine) => settings.engineDefaults?.[engine] || null,
  engines: [claudeEngine({ suggests: () => settings.suggest && subscribers.size > 0, limits: () => planWindows() }), codexEngine, ...(process.env.IRO_TEST_ENGINES ? (await import(pathToFileURL(process.env.IRO_TEST_ENGINES).href)).default : [])],
  closeShells(sid) { for (const t of shellsOf(sid)) closeShell(t); }, resetEvents: (sid, seqs) => forgetEvents(seqs), workOf: (s) => workplace(s),
  instructions: () => uiPrompt(), skills: () => skillList(),
  turnNotes: (s) => [progressNews(s.nativeSessionId).hookSpecificOutput?.additionalContext].filter(Boolean),
  toolRan: (s, e) => (e.tool === 'command' ? [{ tool_name: 'Bash', cwd: e.cwd || s.cwd, tool_input: { command: e.command } }] : e.tool === 'edit' ? e.files.map((f) => ({ tool_name: 'Write', cwd: s.cwd, tool_input: { file_path: f.path } })) : [])
    .map((x) => workplaceCheck(s, { ...x, ...(e.parent ? { agent_id: e.parent } : {}) }).hookSpecificOutput?.additionalContext).filter(Boolean).join('\n\n'),
  suggests: () => settings.suggest && subscribers.size > 0, procsOf: (s) => procsOf(s), commandRan: (s, e, ended) => noteCommand(s, e, ended), ended: (s, how) => leftovers(s, how),
  notesOf: (text) => (text.trimStart().startsWith('<task-notification>') ? parseNotifications(text) : []) });
// Events taken out of the log, here and in the copies of those that have them.
function forgetEvents(seqs) {
  const gone = new Set(seqs), keep = events.filter((e) => !gone.has(e.seq));
  events.length = 0;
  for (const e of keep) events.push(e);
  for (const c of subscribers) c.write(line({ type: 'compact', removed: seqs, replaced: [] }));
}
// IroWell's skills, as an engine is told of them: { name, description, path } of each skills/<name>/SKILL.md.
function skillList() {
  let names = [];
  try { names = fs.readdirSync(SKILLS_DIR); } catch {}
  return names.flatMap((n) => {
    const file = path.join(path.resolve(SKILLS_DIR), n, 'SKILL.md');
    try { return [{ name: n, description: /^description:\s*(.+)$/m.exec(fs.readFileSync(file, 'utf8'))?.[1].trim().replace(/^(["'])([\s\S]*)\1$/, '$2') || '', path: file }]; } catch { return []; }
  });
}
// The id a session's engine knows its conversation by.
const nativeOf = (s) => s.nativeSessionId || null;
const alive = (s) => !!s && !s.closed && s.state !== 'ended'; // its CLI runs here (not detached)

// ---- output styles (Settings → Output style): Claude Code's own, shared with the terminal's `claude` ----
// A style is a Markdown file in ~/.claude/output-styles: front matter (name, description,
// keep-coding-instructions) and the text Claude Code sends with the first message of a session. Which one
// is used is `outputStyle` in ~/.claude/settings.json (none: Default); a folder's own .claude settings can
// pick another for the sessions there. Claude Code reads both as a session starts.
// (IRO_STYLES_HOME: another folder in place of ~/.claude, for the tests)
const STYLES_HOME = process.env.IRO_STYLES_HOME || CLAUDE_DIR;
const STYLES_DIR = path.join(STYLES_HOME, 'output-styles');
const STYLE_SETTINGS = path.join(STYLES_HOME, 'settings.json');
const BUILT_IN_STYLES = [
  { name: 'Default', setting: 'default', description: 'Claude Code\'s own: made for getting software work done.' },
  { name: 'Explanatory', setting: 'Explanatory', description: 'Explains its choices with short "Insights" while it works.' },
  { name: 'Learning', setting: 'Learning', description: 'Learn by doing: shares Insights, and asks you to write small pieces of code yourself.' },
];
const styleVersion = (text) => createHash('sha1').update(text).digest('hex').slice(0, 12);
// { name, description, keepCoding, body, rest: front matter lines it doesn't know, kept as they are }
function parseStyle(text, file) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  const out = { name: path.basename(file, '.md'), description: '', keepCoding: false, body: m ? text.slice(m[0].length) : text, rest: [] };
  const value = (v) => { v = v.trim(); try { return /^["']/.test(v) ? (v[0] === '"' ? JSON.parse(v) : v.slice(1, -1).replaceAll("''", "'")) : v; } catch { return v; } };
  for (const line of m ? m[1].split(/\r?\n/) : []) {
    const kv = /^([\w-]+):(.*)$/.exec(line);
    if (kv?.[1] === 'name' && value(kv[2])) out.name = value(kv[2]);
    else if (kv?.[1] === 'description') out.description = value(kv[2]);
    else if (kv?.[1] === 'keep-coding-instructions') out.keepCoding = /^true$/i.test(value(kv[2]));
    else out.rest.push(line);
  }
  out.body = out.body.replace(/^\r?\n/, '');
  return out;
}
const styleText = ({ name, description, keepCoding, body, rest = [] }) =>
  ['---', `name: ${JSON.stringify(name)}`, `description: ${JSON.stringify(description)}`, `keep-coding-instructions: ${keepCoding ? 'true' : 'false'}`, ...rest, '---', '', body.trim(), ''].join('\n');
// The user's styles, by file name: { file, name, description, keepCoding, body, version, rest }.
function userStyles() {
  let files = [];
  try { files = fs.readdirSync(STYLES_DIR).filter((f) => f.endsWith('.md')).sort((a, b) => a.localeCompare(b)); } catch {}
  return files.flatMap((file) => {
    try {
      const text = fs.readFileSync(path.join(STYLES_DIR, file), 'utf8');
      return [{ file, ...parseStyle(text, file), version: styleVersion(text) }];
    } catch { return []; }
  });
}
function userStyle(file, version) {
  const s = typeof file === 'string' && userStyles().find((x) => x.file === file);
  if (!s) throw new Error('That style is no longer in ~/.claude/output-styles');
  if (version != null && s.version !== version) throw new Error('That style was changed on disk since the page read it: Revert to see it as it is now');
  return s;
}
// The settings file as written, and `outputStyle` in it. A file that is not JSON is never written over.
function styleSettings() {
  let text = '';
  try { text = fs.readFileSync(STYLE_SETTINGS, 'utf8'); } catch { return { json: {}, active: 'default' }; }
  let json;
  try { json = JSON.parse(text); } catch {}
  if (!json || typeof json !== 'object' || Array.isArray(json)) return { json: null, active: 'default' };
  return { json, active: typeof json.outputStyle === 'string' && json.outputStyle ? json.outputStyle : 'default' };
}
function useStyle(setting) {
  const { json } = styleSettings();
  if (!json) throw new Error(`${STYLE_SETTINGS} is not JSON: it is left as it is`);
  if (setting === 'default') delete json.outputStyle; else json.outputStyle = setting;
  // (through a link, the file it points to is written: a settings.json kept in a dotfiles repo stays there)
  let file = STYLE_SETTINGS;
  try { file = fs.realpathSync(STYLE_SETTINGS); } catch { fs.mkdirSync(STYLES_HOME, { recursive: true }); }
  writeFileAtomic(file, JSON.stringify(json, null, 2) + '\n');
}
// What the Output style page shows: { styles: [{ name, setting, description, builtIn } or a user's style],
// active: the `outputStyle` setting ('default' when none), dir: where the user's styles are }
function stylesShown() {
  const mine = userStyles().map(({ rest, ...s }) => ({ ...s, setting: s.name }));
  const home = os.homedir();
  const dir = STYLES_DIR.startsWith(home + path.sep) ? `~${STYLES_DIR.slice(home.length)}` : STYLES_DIR;
  return { styles: [...BUILT_IN_STYLES.map((s) => ({ ...s, builtIn: true })), ...mine], active: styleSettings().active, dir };
}
const styleNameTaken = (name) => [...BUILT_IN_STYLES, ...userStyles()].some((s) => s.name.toLowerCase() === name.toLowerCase());

// What a session's CLI is started with that decides which tools it has, and so what its system prompt says.
// The Artifact tools and forked subagents, which a headless CLI leaves out, are turned on unless the
// environment says otherwise (CLAUDE_CODE_ARTIFACT=0 / _FORK_SUBAGENT=0). `plugins`: the skills for
// showing things in this UI, which the terminal's `claude` doesn't get.
const procsOf = (s) => [...(s.procs || []), ...(s.units || [])];

// ---- the processes of sessions ----
// Every process a session's tools start carries something of its conversation in its environment, and keeps it when it
// is left running on its own (nohup/setsid/`&`): whose it is, each engine says (its ownerOf: Claude's carry their
// session's CLAUDE_CODE_SESSION_ID, Codex's their thread's CODEX_THREAD_ID, a subagent's its own thread's, which counts
// as its session's). From that: what a live session runs beside its engine (its Tasks tab), what a session that ends
// leaves running (stopped with it), and what sessions that have ended left behind all the same (Left running).
// Linux reads /proc; a Mac asks `ps -E`, which shows the environment of the user's own processes, except
// for the system's own programs (/bin/sleep, say: those go unseen). An app a session opened on a Mac (`open
// deck.pptx` starting PowerPoint) is the user's from then on: it is none of the session's processes.
const APP = /\.app\/Contents\//;
const HAS_PROC = fs.existsSync('/proc/self/environ');
let bootTime = 0;
try { bootTime = Number(/btime (\d+)/.exec(fs.readFileSync('/proc/stat', 'utf8'))[1]); } catch {}
function procStat(pid) {
  try {
    const st = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const rest = st.slice(st.lastIndexOf(')') + 2).split(' ');
    return { ppid: Number(rest[1]), pgrp: Number(rest[2]), tpgid: Number(rest[5]), start: bootTime + Number(rest[19]) / 100, zombie: rest[0] === 'Z' };
  } catch { return null; }
}
const ENV_VAR = /(?:^|[\0 ])([A-Za-z_][A-Za-z0-9_]*)=([^\0 ]*)/g;
const envMap = (env) => Object.fromEntries([...env.matchAll(ENV_VAR)].map((m) => [m[1], m[2]]));
// Whose a process is, by its environment: { cid, engine, env }, or null (`env`: what that engine is asked again about
// it, see attached).
function ownerIn(env) {
  const vars = envMap(env), o = core.ownerOf(vars);
  return o ? { cid: o.id, engine: o.engine, env: vars, ...(o.runtime ? { runtime: o.runtime } : {}) } : null;
}
// The id a session's processes are known by: its engine's id for its conversation.
const cidOf = nativeOf;
// The conversation that started this daemon (from a terminal session, say) is none of ours: its processes are left
// alone. Asked of every engine as the daemon starts, before what it runs is started from an environment without it.
const ourOwners = (() => {
  const vars = { ...process.env };
  for (const k of ['CLAUDE_CODE_SESSION_ID', 'CLAUDE_PID']) delete process.env[k];
  return new Set(core.ids().map((e) => core.ownerOf(vars, null, e)?.id).filter(Boolean));
})();
const startedUs = (cid) => !!cid && ourOwners.has(cid);
// Every process of a session: { list: [{ pid, ppid, start (ms), cid, cli, codex, cmd }], info(pid): { ppid,
// start } of any process, or null, cmd(pid): its command }. Null when the scan failed (`ps` timed out on a busy Mac, say): what
// runs is not known, which is not "nothing".
// What each process's environment says ({ start, owner, sure }), by pid: a scan used to read every
// process's environ (thousands of reads every 10 s on the event loop, and an exception for each one of
// another user's). An environment is fixed at exec, so it is read when a process is first seen (maybe
// between its fork and its exec) and once more on the next scan, then kept while that pid has the same
// start time (a later process that takes the pid is read afresh: the scan is also what stops processes).
let procEnvs = new Map();
const cmdline = (pid) => { try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim(); } catch { return ''; } };
function scanProcs() {
  const list = [];
  if (HAS_PROC) {
    let dirs;
    try { dirs = fs.readdirSync('/proc'); } catch { return null; }
    const seen = new Map();
    for (const d of dirs) {
      if (!/^\d+$/.test(d)) continue;
      const st = procStat(d);
      if (!st || st.zombie) continue; // (exited, not yet reaped: its environ reads empty, and the kept one must not list it)
      let pe = procEnvs.get(d);
      if (!pe || pe.start !== st.start || !pe.sure) {
        const again = !!pe && pe.start === st.start;
        pe = { start: st.start, owner: null, sure: again };
        try { pe.owner = ownerIn(fs.readFileSync(`/proc/${d}/environ`, 'latin1')); } catch {}
      }
      seen.set(d, pe);
      if (!pe.owner) continue;
      list.push({ pid: Number(d), ppid: st.ppid, start: Math.round(st.start * 1000), ...pe.owner, cmd: cmdline(d).slice(0, 300) });
    }
    procEnvs = seen; // (pids that are gone drop out)
    return { list, cmd: cmdline, info: (pid) => { const st = procStat(pid); return st && { ppid: st.ppid, start: Math.round(st.start * 1000) }; } };
  }
  // (two lists: the commands alone, and the commands with their environment after them)
  const ps = (args) => { try { return execFileSync('ps', args, { encoding: 'utf8', timeout: 5000, maxBuffer: 64 << 20, env: { ...process.env, LC_ALL: 'C' } }); } catch { return null; } };
  const cmds = ps(['-axww', '-o', 'pid=,ppid=,lstart=,command=']), envs = cmds && ps(['-axwwE', '-o', 'pid=,command=']);
  if (!envs) return null;
  const all = new Map();
  for (const l of cmds.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\w+ \w+\s+\d+ [\d:]+ \d+)\s+(.*)$/.exec(l);
    if (m) all.set(Number(m[1]), { ppid: Number(m[2]), start: Date.parse(m[3]), cmd: m[4] });
  }
  for (const l of envs.split('\n')) {
    const owner = ownerIn(l), pid = Number(/^\s*(\d+)/.exec(l)?.[1]), p = owner && all.get(pid);
    if (p && !APP.test(p.cmd)) list.push({ pid, ppid: p.ppid, start: p.start, ...owner, cmd: p.cmd.slice(0, 300) });
  }
  return { list, cmd: (pid) => all.get(pid)?.cmd || '', info: (pid) => all.get(pid) || null };
}
function descendsFrom(pid, ancestor, info) {
  for (let p = pid, i = 0; p > 1 && i < 64; i++) {
    if (p === ancestor) return true;
    p = info(p)?.ppid ?? 0;
  }
  return false;
}
// Still under what runs its session, as a tool call or an MCP server is: this daemon (the engine's runtime, a skill's
// script run for it), or what that engine says is its own (its CLI or a client of its own that has the conversation
// open too, in a terminal say, or a daemon of before an update).
function attached(p, scan) {
  const ancestors = [];
  for (let at = p.ppid, i = 0; at > 1 && i < 64; i++) {
    if (at === process.pid) return true;
    ancestors.push({ cmd: scan.cmd(at), own: scan.list.some((x) => x.pid === at && x.cid === p.cid) });
    at = scan.info(at)?.ppid ?? 0;
  }
  return !!core.ownerOf(p.env, ancestors, p.engine)?.attached;
}
// Whether the engine's process that started `p` still runs: its pid, not taken by a later process since (a Mac's start
// times are to the second).
const runtimeRuns = (p, info) => { const c = info(p.runtime); return !!c && c.start <= p.start + 1000; };
// A process's start (ms), asked for by itself (when a whole scan failed), or 0.
function startOf(pid) {
  if (HAS_PROC) { const st = procStat(pid); return st ? Math.round(st.start * 1000) : 0; }
  try { return Date.parse(execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000, env: { ...process.env, LC_ALL: 'C' } }).trim()) || 0; } catch { return 0; }
}
const NO_SCAN = 'The processes could not be listed just now (the machine is busy): try again';
// Each job once, by its top process: { pid, ppid, cmd, started, children }.
function jobs(procs) {
  const pids = new Set(procs.map((p) => p.pid));
  return procs.filter((p) => !pids.has(p.ppid))
    .map((p) => ({ pid: p.pid, ppid: p.ppid, cmd: p.cmd, started: p.start, children: procs.filter((c) => c.ppid === p.pid).length }));
}

// Processes a live session left running on its own: they carry its id but no longer descend from its CLI.
// Scanned every 10 s, and the list of what ended sessions left behind with them.
let lastScan = null; // (the last scan that worked: Left running is told of the units with it)
function procScan() {
  const byId = new Map();
  for (const s of sessions.values()) if (cidOf(s)) byId.set(cidOf(s), s);
  if (!byId.size && !subscribers.size) return;
  const scan = scanProcs();
  if (!scan) return; // (this round is skipped: the pages keep what they were told)
  lastScan = scan;
  const found = new Map();
  for (const p of scan.list) {
    const s = byId.get(p.cid);
    if (!s) continue;
    if (attached(p, scan)) continue;
    if (!found.has(s)) found.set(s, []);
    found.get(s).push(p);
  }
  for (const s of sessions.values()) {
    const mine = found.get(s) || [];
    const roots = jobs(mine);
    const key = roots.map((p) => p.pid).join(',');
    const byPid = new Map(mine.map((p) => [p.pid, p]));
    if (key !== (s.procKey || '')) {
      // A job that has ended (none of its processes is left: a top process that exits leaves the ones under it
      // as the job's new top) reports back to Claude, as a background task does.
      if (alive(s) && !moving.has(s.id)) {
        for (const j of s.procs || []) {
          const was = s.procPids?.get(j.pid) || [j.pid];
          if (was.some((pid) => byPid.has(pid) || runs(pid))) continue;
          if (reportable(j)) jobEnded(s, { ...j, key: `proc:${j.pid}@${j.started}` }, () => procEndNote(j), () => forgetJob(j));
        }
        noteJobs(s, roots);
      }
      s.procKey = key;
      s.procs = roots;
      core.showTasks(s);
    }
    // (each job's processes, as this scan saw them)
    const pids = new Map();
    for (const p of mine) {
      let top = p;
      for (let i = 0; i < 64 && byPid.has(top.ppid); i++) top = byPid.get(top.ppid);
      (pids.get(top.pid) || pids.set(top.pid, []).get(top.pid)).push(p.pid);
    }
    s.procPids = pids;
  }
  sendLeftBehind(scan);
}
const SCAN_MS = Number(process.env.IRO_SCAN_MS) || 10000; // (IRO_SCAN_MS: tests scan more often)
setInterval(procScan, SCAN_MS);

// ---- what a session leaves running stops with it ----
// When a session's CLI is gone for good (detached, archived, the server stopped, or it ended by itself), the
// processes it started go too: SIGTERM, then SIGKILL for those still there after GRACE_MS. Not on an
// update: the next daemon goes on with the session, and with them.
const GRACE_MS = Number(process.env.IRO_KILL_GRACE_MS) || 5000; // (IRO_KILL_GRACE_MS: shorter in the tests)
const stopping = new Set(); // the stops under way (a daemon that is stopping waits for them)
// Whether a process still runs: a zombie (it has exited, and no parent has reaped it: a container with no init
// to collect orphans, say) has not, though signals still reach it.
function runs(pid) { return pidAlive(pid) && !procStat(pid)?.zombie; }
function stopProcs(procs) {
  for (const p of procs) try { process.kill(p.pid, 'SIGTERM'); } catch {}
  const job = (async () => {
    const left = () => procs.filter((p) => runs(p.pid));
    const t0 = Date.now(); // (by the clock: on a busy machine each wait takes longer than it asks)
    while (Date.now() < t0 + GRACE_MS && left().length) await new Promise((r) => setTimeout(r, 250));
    if (!left().length) return;
    // (the same processes, by pid and start: not a later one that took the pid. With no scan, each one's
    // start is asked for by itself)
    const scan = scanProcs();
    const still = scan && new Set(scan.list.map((p) => `${p.pid}@${p.start}`));
    for (const p of left()) if (still ? still.has(`${p.pid}@${p.start}`) : startOf(p.pid) === p.start) try { process.kill(p.pid, 'SIGKILL'); } catch {}
  })();
  stopping.add(job);
  job.finally(() => { stopping.delete(job); setTimeout(procScan, 500); });
  return job;
}
function stopLeftovers(s) {
  const cid = cidOf(s);
  if (!cid || startedUs(cid)) return;
  const scan = scanProcs();
  if (!scan) return log(`[${s.id}] what it left running could not be looked up (the process scan failed): it shows in Left running`);
  // (another engine's runtime goes on, and looks after what is still under it; the one it names, unless it is this
  // session's own, ending now)
  const procs = scan.list.filter((p) => p.cid === cid && p.pid !== process.pid
    && !(p.runtime ? runtimeRuns(p, scan.info) && !descendsFrom(p.runtime, process.pid, scan.info) : attached(p, scan)));
  if (!procs.length) return;
  log(`[${s.id}] stopping what it left running: ${jobs(procs).map((p) => `${p.pid} ${p.cmd.slice(0, 80)}`).join(' | ')}`);
  stopProcs(procs);
}

// What a session leaves running when it ends (`how`): its processes, unless it was archived after it had ended (they are
// in Left running); and its units when it is detached or archived (not when it ended by itself), unless another copy of
// it runs here (a reattach: they are that one's now).
function leftovers(s, how) {
  if (how !== 'archived') stopLeftovers(s);
  const cid = cidOf(s);
  if (how === 'lost' || !cid || [...sessions.values()].some((x) => x !== s && x.engine === s.engine && cidOf(x) === cid && alive(x))) return;
  stopUnitsOf(cid);
}

// ---- Left running: what sessions that have ended left behind all the same ----
// (this daemon killed, say) A process whose session runs nowhere here and that nothing of its engine's runs above. Not
// this daemon's own processes, nor those of the conversation that started it. Of a conversation that was never a session
// here (one in a terminal) only where its engine names the process that started it, and that is gone: else whether a
// terminal still has the conversation open can't be told.
function liveCids() {
  const ids = new Set();
  for (const s of sessions.values()) if (cidOf(s) && (alive(s) || moving.has(s.id))) ids.add(cidOf(s));
  for (const r of remote.values()) if (!r.closed && cidOf(r)) ids.add(cidOf(r));
  return ids;
}
function leftBehind(scan) {
  const live = liveCids();
  const left = scan.list.filter((p) => !startedUs(p.cid) && !live.has(p.cid) && !descendsFrom(p.pid, process.pid, scan.info)
    && (p.runtime ? !runtimeRuns(p, scan.info) : core.labelOf(p.cid) && !attached(p, scan)));
  const by = new Map();
  for (const p of left) (by.get(p.cid) || by.set(p.cid, []).get(p.cid)).push(p);
  return by; // cid -> its processes
}
// The session's name and folder: of a row here, else as its record has them.
function sessionLabel(cid) {
  const s = [...sessions.values()].filter((x) => cidOf(x) === cid).pop();
  return s ? { title: s.title, cwd: s.cwd } : core.labelOf(cid);
}
// [{ cid, title, cwd, procs: jobs }], the newest session first.
async function leftBehindList(scan) {
  const groups = [...leftBehind(scan)].map(([cid, procs]) => ({ cid, procs: jobs(procs) }));
  for (const [cid, units] of unitsLeft()) {
    const g = groups.find((x) => x.cid === cid);
    if (g) g.procs.push(...units); else groups.push({ cid, procs: units });
  }
  groups.sort((a, b) => Math.max(...b.procs.map((p) => p.started)) - Math.max(...a.procs.map((p) => p.started)));
  for (const g of groups) Object.assign(g, sessionLabel(g.cid) || {});
  return groups;
}
let leftKey = '';
async function sendLeftBehind(scan) {
  if (retiring) return; // (the new daemon tells the pages)
  const by = leftBehind(scan);
  const key = [...by, ...unitsLeft()].map(([cid, procs]) => `${cid}:${procs.map((p) => p.unit || p.pid).join(',')}`).sort().join(' ');
  if (key === leftKey) return;
  leftKey = key;
  const list = await leftBehindList(scan);
  if (leftKey !== key) return; // (a newer list was sent meanwhile: this one is older)
  for (const c of subscribers) c.write(line({ type: 'partial', sid: '', op: 'leftRunning', list }));
}
// ---- systemd units: what a session started with `systemd-run --user` ----
// A unit runs under the user's systemd, in an environment of its own: it carries no session id, so procScan
// can't tell whose it is (Claude starts long runs this way so they outlive the session's processes). Each
// transient unit that runs is bound to a session once, and remembered in units/<invocation id>.json ({ unit,
// cid, cmd, started, cwd }; a file each, so two daemons handing over never write over each other's): to the
// session whose Bash call started it (its result says "Running as unit: <it>", or the call names it with
// systemd-run --unit), or, for one started before (another daemon, a terminal session), by the systemd-run
// command that names it in a transcript, written within minutes before it started. A bound unit is one of
// its session's background processes (the Tasks tab), and when it ends Claude hears of it as of a background task
// (jobEnded). Detaching or archiving the session stops it (stopUnitsOf); a session that ends otherwise (by itself,
// the server stopped) leaves it running, in Left running.
const UNITS_DIR = path.join(DIR, 'units');
const execFileP = promisify(execFile);
const SYSTEMD_ENV = { ...process.env, LC_ALL: 'C', SYSTEMD_COLORS: '0', SYSTEMD_PAGER: '', PAGER: 'cat' };
const runSd = async (cmd, args, ms = 10000) => (await execFileP(cmd, args, { encoding: 'utf8', timeout: ms, maxBuffer: 64 << 20, env: SYSTEMD_ENV })).stdout;
const unitName = (unit) => unit.replace(/\.service$/, '');
const reEsc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// `unit` by its name as a word of `cmd` (exp1 is not in exp10)
const wordIn = (cmd, unit) => new RegExp(`(?:^|[^\\w.@:-])${reEsc(unitName(unit))}(?:\\.service)?(?=$|[^\\w.@:-])`).test(cmd);
// `cmd` starts it: systemd-run with --unit / -u naming it (in the same command of a line of them)
const namesUnit = (cmd, unit) => new RegExp(`\\bsystemd-run\\b[^;&|\\n]*?(?:--unit(?:=|\\s+)|\\s-u\\s*)['"]?${reEsc(unitName(unit))}(?:\\.service)?['"]?(?=$|[\\s;&|)])`).test(cmd);
// the units a systemd-run call's output says it started
const startedUnits = (text) => [...String(text).matchAll(/Running as unit:? ([\w@:.\\-]+\.service)/g)].map((m) => m[1]);
const unitFile = (inv) => path.join(UNITS_DIR, `${inv}.json`);
let bound = {}; // inv -> entry: as units/ was at the last scan, with this daemon's own changes since
function readUnits() {
  const all = {};
  let names = [];
  try { names = fs.readdirSync(UNITS_DIR); } catch {}
  for (const f of names) {
    if (!/^[0-9a-f]{32}\.json$/.test(f)) continue;
    const e = readJson(path.join(UNITS_DIR, f), null);
    if (e?.unit && e.cid) all[f.slice(0, -5)] = e;
  }
  return (bound = all);
}
function saveUnit(inv, entry) { // (null: forget it)
  if (!/^[0-9a-f]{32}$/.test(inv)) return;
  try {
    if (entry) { fs.mkdirSync(UNITS_DIR, { recursive: true }); writeFileAtomic(unitFile(inv), JSON.stringify(entry)); bound[inv] = entry; }
    else { fs.rmSync(unitFile(inv), { force: true }); delete bound[inv]; }
  } catch (e) { log('units:', e.message); }
}
// A systemd monotonic time (µs since boot) as a wall clock time (ms).
const fromMono = (us) => Math.round(Date.now() - (os.uptime() * 1000 - Number(us) / 1000));
// When a Bash call's window ends: its result, or (one run in the background, whose result comes at once) ten
// minutes on; one that never got a result counts as over after ten minutes too.
const callEnd = (c) => (c.bg || !c.t1 ? Math.min(Date.now(), c.t0 + 600e3) : c.t1);
// How long after a Bash call's window a unit it started may show as started (IRO_UNIT_BIND_MS: shorter in the tests).
const BIND_MS = Number(process.env.IRO_UNIT_BIND_MS) || 5000;

let unitsOn = null, unitsAsked = 0; // whether the user's systemd answers (asked again every 10 minutes when not)
let unitsFailing = false; // (systemctl failed last time: said once in the log, not every 10 s)
let unitRuns = new Map(); // inv -> { unit, inv, pid, started, cmd, cwd }: the transient units that run (the last scan)
const unitsLooked = new Set(); // invs not bound by a Bash call, looked for in the transcripts already
let unitScanning = false, unitSearch = null;
// The transient services that run: Map inv -> unit.
async function listUnits() {
  const names = (await runSd('systemctl', ['--user', 'list-units', '--type=service', '--state=active,activating,deactivating,reloading', '--no-legend', '--plain', '--no-pager']))
    .split('\n').map((l) => l.trim().split(/\s+/)[0]).filter((n) => /^[\w@:.\\-]+\.service$/.test(n || ''));
  const out = new Map();
  if (!names.length) return out;
  const text = await runSd('systemctl', ['--user', 'show', '-p', 'Id,InvocationID,MainPID,ActiveEnterTimestampMonotonic,ExecMainStartTimestampMonotonic,Transient,Description,WorkingDirectory,ActiveState', '--', ...names]);
  for (const block of text.split(/\n\s*\n/)) {
    const p = {};
    for (const l of block.split('\n')) { const i = l.indexOf('='); if (i > 0) p[l.slice(0, i)] = l.slice(i + 1); }
    if (p.Transient !== 'yes' || !p.InvocationID || !/^(active|activating|deactivating|reloading)$/.test(p.ActiveState || '')) continue;
    const mono = Number(p.ActiveEnterTimestampMonotonic) || Number(p.ExecMainStartTimestampMonotonic) || 0;
    const cwd = (p.WorkingDirectory || '').replace(/^!/, ''); // (systemd's "!": the home folder, or none)
    out.set(p.InvocationID, { unit: p.Id, inv: p.InvocationID, pid: Number(p.MainPID) || 0, started: mono ? fromMono(mono) : Date.now(), cmd: (p.Description || '').slice(0, 2000), cwd });
  }
  return out;
}
// The live session whose Bash call started unit `u`, or null when none (or more than one) did: its output
// names the unit; else its command does (systemd-run --unit); else, for a unit systemd named itself
// (run-u123), the one session running systemd-run then.
function bashOf(u) {
  const said = new Set(), named = new Set(), any = new Set();
  for (const s of sessions.values()) {
    if (!alive(s) || !cidOf(s) || moving.has(s.id)) continue;
    for (const c of s.bash?.values() || []) {
      if (u.started < c.t0 - 2000 || u.started > callEnd(c) + BIND_MS) continue;
      if (c.units?.includes(u.unit)) said.add(s);
      else if (namesUnit(c.cmd, u.unit)) named.add(s);
      else if (/\bsystemd-run\b/.test(c.cmd)) any.add(s);
    }
  }
  const one = (set) => (set.size === 1 ? [...set][0] : null);
  return said.size ? one(said) : named.size ? one(named) : /^run-/.test(u.unit) ? one(any) : null;
}
// For units no Bash call here started: the session of the systemd-run command that names each in a transcript,
// written within five minutes before it started, or hours before when its output says it started it (those first). Read once per unit,
// in the transcripts written to since the first of them started.
async function searchTranscripts(list) {
  const since = Math.min(...list.map((u) => u.started)) - 60e3;
  const recent = [];
  for (const f of transcriptFiles(path.join(CLAUDE_DIR, 'projects'), { subagents: true })) {
    try { if ((await fs.promises.stat(f)).mtimeMs >= since) recent.push(f); } catch {}
  }
  const files = [];
  for (let i = 0; i < recent.length; i += 200) {
    const args = ['-lF', ...list.flatMap((u) => ['-e', unitName(u.unit)]), '--', ...recent.slice(i, i + 200)];
    try { files.push(...(await runSd('grep', args, 300e3)).split('\n').filter(Boolean)); } catch (e) { files.push(...String(e.stdout || '').split('\n').filter(Boolean)); } // (1: none; 2: some unreadable)
  }
  const calls = new Map(); // tool_use id -> { cid, t, cmd }
  const said = new Map(); // tool_use id -> the units its output says it started
  for (const f of files) {
    try {
      const rl = readline.createInterface({ input: fs.createReadStream(f, 'utf8'), crlfDelay: Infinity });
      for await (const l of rl) {
        const use = l.includes('systemd-run') && l.includes('"tool_use"'), result = l.includes('Running as unit');
        if (!use && !result) continue;
        let m;
        try { m = JSON.parse(l); } catch { continue; }
        for (const b of Array.isArray(m.message?.content) ? m.message.content : []) {
          // (the same call can come again in an entry with no time: the one with its time counts)
          if (b.type === 'tool_use' && typeof b.input?.command === 'string' && /\bsystemd-run\b/.test(b.input.command) && Date.parse(m.timestamp)) calls.set(b.id, { cid: m.sessionId, t: Date.parse(m.timestamp), cmd: b.input.command });
          else if (b.type === 'tool_result') said.set(b.tool_use_id, startedUnits(typeof b.content === 'string' ? b.content : JSON.stringify(b.content)));
        }
      }
    } catch {}
  }
  log(`units: ${list.map((u) => u.unit).join(' ')} looked for in ${recent.length} transcript(s): named in ${files.length}, ${calls.size} systemd-run call(s)`);
  for (const u of list) {
    let best = null;
    for (const [id, c] of calls) {
      if (c.t > u.started + 10000 || !c.cid || !namesUnit(c.cmd, u.unit)) continue;
      const sure = !!said.get(id)?.includes(u.unit);
      if (c.t < u.started - (sure ? 6 * 3600e3 : 300e3)) continue; // (a call whose output says so may have waited first)
      if (!best || sure > best.sure || (sure === best.sure && c.t > best.t)) best = { ...c, sure };
    }
    if (best && unitRuns.has(u.inv) && !bound[u.inv]) {
      saveUnit(u.inv, { unit: u.unit, cid: best.cid, cmd: u.cmd, started: u.started, cwd: u.cwd, how: 'transcript' });
      log(`unit ${u.unit} bound to session ${best.cid} (its transcript)`);
    }
  }
}
const unitJob = (u) => ({ pid: u.pid, unit: u.unit, name: unitName(u.unit), cmd: u.cmd, started: u.started, children: 0 });
async function unitScan() {
  if (unitScanning || (!sessions.size && !subscribers.size)) return;
  if (unitsOn === false && Date.now() - unitsAsked < 600e3) return;
  unitScanning = true;
  try {
    if (!unitsOn) {
      unitsAsked = Date.now();
      unitsOn = await runSd('systemctl', ['--user', 'show-environment'], 5000).then(() => true, () => false);
      if (!unitsOn) return;
    }
    let runs;
    try { runs = await listUnits(); } catch (e) {
      if (!unitsFailing) log('units: systemctl failed:', String(e.message).split('\n')[0]);
      unitsFailing = true;
      return;
    }
    unitsFailing = false;
    unitRuns = runs;
    readUnits();
    // new ones: bound to the session whose Bash call started them, else looked for in the transcripts
    const unknown = [];
    for (const u of runs.values()) {
      if (bound[u.inv] || unitsLooked.has(u.inv)) continue;
      const s = bashOf(u);
      if (s) {
        saveUnit(u.inv, { unit: u.unit, cid: cidOf(s), cmd: u.cmd, started: u.started, cwd: u.cwd, how: 'bash' });
        log(`[${s.id}] unit ${u.unit} bound (its Bash call)`);
      } else if (Date.now() - u.started > 2 * BIND_MS) { // (a Bash call's result may still be on its way)
        unitsLooked.add(u.inv);
        if (!retiring) unknown.push(u); // (the new daemon looks)
      }
    }
    if (unknown.length) {
      const prev = unitSearch || Promise.resolve();
      unitSearch = prev.then(() => searchTranscripts(unknown)).catch((e) => log('units: transcript search', e.message));
    }
    // those that have ended: reported to their session (a live one here), and forgotten
    const live = liveCids();
    for (const [inv, e] of Object.entries(bound)) {
      if (runs.has(inv)) continue;
      const s = [...sessions.values()].find((x) => cidOf(x) === e.cid && alive(x) && !moving.has(x.id));
      if (s) jobEnded(s, { ...e, inv, key: `unit:${inv}`, name: unitName(e.unit) }, () => unitEndNote(e, inv), () => saveUnit(inv, null));
      else if (!retiring && !live.has(e.cid)) saveUnit(inv, null);
    }
    // each live session's units, for its Tasks tab
    for (const s of sessions.values()) {
      const list = alive(s) && cidOf(s) ? [...runs.values()].filter((u) => bound[u.inv]?.cid === cidOf(s)).map(unitJob) : [];
      const key = list.map((u) => u.unit + u.pid).join(',');
      if (key !== (s.unitKey || '')) { s.unitKey = key; s.units = list; core.showTasks(s); }
    }
    if (lastScan) sendLeftBehind(lastScan);
  } finally { unitScanning = false; }
}
setInterval(unitScan, SCAN_MS);
// Units bound to sessions that run nowhere here: cid -> [jobs], for Left running.
function unitsLeft() {
  const by = new Map(), live = liveCids(), own = process.env.CLAUDE_CODE_SESSION_ID;
  for (const u of unitRuns.values()) {
    const cid = bound[u.inv]?.cid;
    if (!cid || cid === own || live.has(cid)) continue;
    (by.get(cid) || by.set(cid, []).get(cid)).push(unitJob(u));
  }
  return by;
}
const stopUnit = async (unit) => { await runSd('systemctl', ['--user', 'stop', '--no-block', '--', unit]); setTimeout(unitScan, 1500); };
// The session was detached or archived: the units it started stop too (systemctl stop: SIGTERM, then SIGKILL past
// the unit's stop timeout). Claude is not told: its session is gone.
function stopUnitsOf(cid) {
  if (!cid || startedUs(cid)) return;
  const units = [...unitRuns.values()].filter((u) => bound[u.inv]?.cid === cid);
  if (!units.length) return;
  log(`stopping the units of session ${cid}, detached: ${units.map((u) => u.unit).join(' ')}`);
  for (const u of units) stopUnit(u.unit).catch((e) => log(`units: stopping ${u.unit}:`, String(e.message).split('\n')[0]));
}

// A journal message: text, or the bytes journald keeps for a line with control characters (a progress bar's
// \r, colours), as the line's last state with the colours taken out.
const journalText = (m) => {
  const t = typeof m === 'string' ? m : Array.isArray(m) ? Buffer.from(m).toString('utf8') : '';
  return t.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split('\r').filter((x) => x.trim()).pop() || '';
};
// What a unit's end says: how it ended (its journal; systemd's own record when the unit is still loaded) and
// the end of what it printed, to the journal or to the file its command sends it to. systemd logs a non-zero
// exit and a signal it counts as a failure; an exit 0 and a SIGTERM/SIGINT/SIGHUP/SIGPIPE are both "Succeeded."
async function unitEndNote(e, inv) {
  let code = null, signal = null, result = '', stopped = false, succeeded = false;
  const lines = [];
  try {
    const out = await runSd('journalctl', ['--user', '-o', 'json', '--no-pager', '-n', '400', `USER_INVOCATION_ID=${inv}`, '+', `_SYSTEMD_INVOCATION_ID=${inv}`]);
    for (const l of out.split('\n')) {
      let j;
      try { j = JSON.parse(l); } catch { continue; }
      if (j.USER_INVOCATION_ID === inv) { // systemd about the unit
        const msg = journalText(j.MESSAGE);
        if (j.EXIT_CODE === 'exited' && j.EXIT_STATUS != null) code = Number(j.EXIT_STATUS);
        else if (j.EXIT_CODE && j.EXIT_STATUS != null) signal = Number(j.EXIT_STATUS);
        if (j.UNIT_RESULT) result = j.UNIT_RESULT;
        if (/^Stopping /.test(msg)) stopped = true;
        if (/: Succeeded\.$/.test(msg)) succeeded = true;
      } else if (j._SYSTEMD_INVOCATION_ID === inv) {
        const t = journalText(j.MESSAGE);
        if (t) lines.push(t);
      }
    }
  } catch {}
  if (code == null && signal == null && !stopped && !succeeded) {
    try {
      const p = Object.fromEntries((await runSd('systemctl', ['--user', 'show', '-p', 'InvocationID,Result,ExecMainCode,ExecMainStatus', '--', e.unit])).split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
      if (p.InvocationID === inv && Number(p.ExecMainCode)) { // (CLD_EXITED = 1, else a signal)
        if (Number(p.ExecMainCode) === 1) code = Number(p.ExecMainStatus); else signal = Number(p.ExecMainStatus);
        result = p.Result || result;
      }
    } catch {}
  }
  // the file the command writes to (`> log`, `>> log`, `&> log`): what the journal doesn't have
  let file = null, tail = lines.slice(-40).join('\n');
  const to = [...e.cmd.matchAll(/(?:^|[^\d<>&])&?>>?\s*([^\s;&|<>'"]+)/g)].map((m) => m[1]).filter((f) => f !== '/dev/null').pop();
  if (to) {
    file = path.isAbsolute(to) ? to : path.join(e.cwd || os.homedir(), to);
    try {
      const st = fs.statSync(file);
      if (!st.isFile()) throw new Error('not a file'); // (a FIFO would hold the read up)
      const n = Math.min(st.size, 4000);
      tail = (st.size > n ? '…' : '') + readRange(file, st.size - n, n).toString('utf8');
    } catch { file = null; }
  }
  const name = unitName(e.unit);
  const how = code != null ? (code ? `failed with exit code ${code}` : 'completed (exit code 0)')
    : signal != null ? `was killed by signal ${signal}`
    : stopped ? 'was stopped (systemctl stop)'
    : succeeded ? 'ended without an error (exit 0, or SIGTERM/SIGINT/SIGHUP)'
    : result && result !== 'success' ? `failed (${result})` : 'ended';
  const status = code === 0 || (succeeded && !stopped) ? 'completed' : code != null || signal != null || (result && result !== 'success') ? 'failed' : stopped ? 'killed' : 'ended';
  const body = [`systemd unit ${e.unit} ${how}.`, `Command: ${e.cmd}`,
    tail.trim() ? `Last lines of ${file || `its journal (journalctl --user -u ${e.unit})`}:\n${tail.trim()}` : `Its journal: journalctl --user -u ${e.unit}`].join('\n');
  return { taskId: `unit-${name}-${inv.slice(0, 8)}`, status, summary: `Background command "${name}" ${how}`, body };
}
// A process left running has ended: what it printed and how it ended are its own (nothing here waited for it).
function procEndNote(j) {
  const cmd = j.cmd.replace(/\s+/g, ' ').trim().replace(/^\/\S*\//, ''); // (its program by name, not path)
  return { taskId: `proc-${j.pid}`, status: 'ended', summary: `Background command "${cmd.length > 80 ? cmd.slice(0, 79) + '…' : cmd}" ended`,
    body: `Process ${j.pid}, which this session left running on its own, has exited (how it ended is not known here).\nCommand: ${j.cmd}` };
}

// ---- processes left running that report back ----
// Only a job a Bash call of the session started (one that ran when the job started and names its script or
// program) reports its end: not what a tool started for itself (an ssh master, a credential cache). Which jobs
// those are is kept in jobs/<pid>-<start> (the session's id), so a daemon taking the session over knows them.
const JOBS_DIR = path.join(DIR, 'jobs');
const jobFile = (j) => path.join(JOBS_DIR, `${j.pid}-${j.started}`);
// The words of a job's command a Bash call would have: its scripts and files, else its program.
function jobWords(cmd) {
  const parts = cmd.split(/\s+/).filter(Boolean);
  const files = parts.slice(1).filter((w) => w.length >= 4 && !w.startsWith('-') && /[./_]/.test(w) && !/[(){}=]/.test(w)).map((w) => path.basename(w)).filter((w) => w.length >= 3);
  const prog = path.basename(parts[0] || '');
  return files.length ? files : prog.length >= 3 ? [prog] : [];
}
function noteJobs(s, roots) {
  for (const j of roots) {
    if (s.procs?.some((p) => p.pid === j.pid && p.started === j.started)) continue; // (seen before)
    const words = jobWords(j.cmd);
    const by = words.length && [...(s.bash?.values() || [])].some((c) => j.started >= c.t0 - 2000 && j.started <= callEnd(c) + 5000 && words.some((w) => c.cmd.includes(w)));
    if (!by) continue;
    try { fs.mkdirSync(JOBS_DIR, { recursive: true }); fs.writeFileSync(jobFile(j), cidOf(s) || ''); } catch {}
  }
}
const reportable = (j) => fs.existsSync(jobFile(j));
const forgetJob = (j) => { try { fs.rmSync(jobFile(j), { force: true }); } catch {} };
// (files of jobs that are gone: dropped by the main daemon now and then)
setInterval(() => {
  if (retiring) return;
  let names = [];
  try { names = fs.readdirSync(JOBS_DIR); } catch { return; }
  for (const f of names) { const pid = Number(f.split('-')[0]); if (pid && !pidAlive(pid)) try { fs.rmSync(path.join(JOBS_DIR, f), { force: true }); } catch {} }
}, 3600e3).unref?.();

// ---- jobs reporting back ----
// A unit or a process left running that ends tells Claude, as a background task's end does: a note at the head
// of a turn of its own. A busy session hears it once its turn is over, after the messages you queued, and
// several that ended meanwhile go together. Not when it was stopped from here, or by the session itself.
// A Bash call that kills or stops something: kill, pkill, killall, fuser -k, systemctl stop/kill/restart.
// (each a whole word: not `grep -c killed`, `python killer.py` or "OOM killed?")
const STOPS = /(?:^|[\s;&|(`])(?:(?:kill|pkill|killall)(?=$|[\s;&|)`])|fuser\s|systemctl\s+(?:--user\s+)?(?:stop|kill|restart)\b|tmux\s+kill-)/;
// Stopped by the session itself: a call that kills or stops something was running, or ended in the last 30 s
// (the end shows at the next scan, 10 s later), or a call since the job started names it (its pid, its unit,
// a file of its command) in a kill or stop.
function stoppedBySession(s, job) {
  for (const c of s.bash?.values() || []) {
    if (c.t0 <= job.started || !STOPS.test(c.cmd)) continue; // (one that started before the job: a relaunch, not its stop)
    if (!c.t1 || Date.now() - c.t1 < 30000) return true;
    if (Date.now() - c.t0 > 3600e3) continue;
    if (job.unit ? wordIn(c.cmd, job.unit) : job.pid && new RegExp(`(?:^|\\D)${job.pid}(?:\\D|$)`).test(c.cmd)) return true;
    if (!job.unit && jobWords(job.cmd).some((w) => w.length >= 5 && c.cmd.includes(w))) return true;
  }
  return false;
}
async function jobEnded(s, job, noteOf, done = () => {}) {
  if (s.reported?.has(job.key)) return;
  (s.reported ||= new Set()).add(job.key);
  if (s.reported.size > 200) s.reported.delete(s.reported.values().next().value);
  if (s.quiet?.delete(job.key) || stoppedBySession(s, job)) { log(`[${s.id}] ${job.key} ended (stopped on purpose: not reported)`); return done(); }
  let note;
  try { note = await noteOf(); } catch (e) { log(`[${s.id}] ${job.key}: ${e.message}`); return; }
  log(`[${s.id}] ${job.key} ended: ${note.summary}`);
  if (!alive(s) || moving.has(s.id)) return; // (a unit's: the daemon the session moved to reports it)
  const text = ['<task-notification>', `<task-id>${note.taskId}</task-id>`, `<status>${note.status}</status>`, `<summary>${note.summary}</summary>`,
    `<result>${note.body}</result>`, '</task-notification>'].join('\n');
  (s.reports ||= []).push({ text, done });
  // (a moment later: the others that ended in the same scan, whose notes are still being read, go with it)
  clearTimeout(s.reportTimer);
  s.reportTimer = setTimeout(() => core.report(s), 1500);
}
// Each command of a session (what it ran, when, the units its output says it started), as it starts and as it ends:
// what started a unit or a process, and what stopped one. An engine may give the shell it ran it with around it
// (Codex: /bin/zsh -lc '…').
function noteCommand(s, item, ended) {
  const c = s.bash.get(item.id);
  if (ended) {
    if (!c) return;
    c.t1 = Date.now();
    if (/\bsystemd-run\b/.test(c.cmd) && item.output) { c.units = startedUnits(item.output); setTimeout(unitScan, 1000); }
    return;
  }
  if (c) return; // (told of it again as it goes on)
  const cmd = String(item.command || '').replace(/^\S*sh\s+-l?c\s+(['"])([\s\S]*)\1$/, '$2');
  s.bash.set(item.id, { cmd: cmd.slice(0, 4000), t0: Date.now(), t1: 0, bg: !!item.background });
  for (const [id, x] of s.bash) if (s.bash.size > 300 || Date.now() - x.t0 > 3600e3) s.bash.delete(id); else break;
}

// ---- images of sent messages: media/<sha1>, named by the event log (pruned once nothing names them) ----
const MEDIA_DIR = path.join(DIR, 'media');
const MEDIA_REF = /^[0-9a-f]{40}$/;
// { ref } once on disk; the image itself in the event when it can't be written (a full disk, say).
function saveMedia(im) {
  const bytes = Buffer.from(im.data, 'base64');
  const ref = createHash('sha1').update(bytes).digest('hex');
  try {
    fs.mkdirSync(MEDIA_DIR, { recursive: true });
    fs.writeFileSync(path.join(MEDIA_DIR, ref), bytes, { flag: 'wx' });
  } catch (e) {
    if (e.code !== 'EEXIST') { log('cannot save an image', e.message); return { data: im.data }; }
    try { const now = new Date(); fs.utimesSync(path.join(MEDIA_DIR, ref), now, now); } catch {} // (in use again: not pruned)
  }
  return { ref };
}
// Files no event names any more (their session was trimmed from the log, archived, or the daemon restarted).
// Only the main daemon prunes: a retiring one doesn't know the images of the sessions that moved on, and a
// file younger than MEDIA_GRACE is kept (it may belong to a message still on its way into the log).
const MEDIA_GRACE = 15 * 60e3;
function pruneMedia() {
  if (retiring || exiting) return;
  const used = new Set();
  for (const e of events) if (e.kind === 'user_text') for (const im of e.images || []) if (im.ref) used.add(im.ref);
  let names = [];
  try { names = fs.readdirSync(MEDIA_DIR); } catch { return; }
  for (const n of names) {
    if (!MEDIA_REF.test(n) || used.has(n)) continue;
    try { if (Date.now() - fs.statSync(path.join(MEDIA_DIR, n)).mtimeMs > MEDIA_GRACE) fs.rmSync(path.join(MEDIA_DIR, n), { force: true }); } catch {}
  }
}
setInterval(pruneMedia, 10 * 60e3).unref();

// A message with quotes, as the page draws it: the text as typed, each quote named in it (<q1>) and the quotes
// themselves ({ label, quote, code }), so the request shows q1 where Claude got the quote's text. Null if it isn't
// one (then the page draws the text Claude got).
function shownOf(v) {
  if (!v || typeof v.text !== 'string' || v.text.length > 100_000 || !Array.isArray(v.quotes) || !v.quotes.length || v.quotes.length > 50) return null;
  const quotes = v.quotes.filter((q) => q && /^q\d{1,3}$/.test(q.label) && typeof q.quote === 'string' && q.quote.length <= 200_000)
    .map((q) => ({ label: q.label, quote: q.quote, ...(q.code ? { code: true } : {}) }));
  return quotes.length ? { text: v.text, quotes } : null;
}

// "~/x", "x" (relative to home) and "/abs/x" all work.
function resolveDir(input) {
  const dir = userPath((input || '').trim() || '~');
  try {
    // The real path, as the CLI records it in transcripts: symlinked spellings are the same folder.
    if (fs.statSync(dir).isDirectory()) return fs.realpathSync(dir);
  } catch {}
  return null;
}

// ---- status line: model, effort, context, plan limits, session totals ----
const limitWindow = (x) => (x && x.utilization != null ? { pct: x.utilization, resets: x.resets_at } : null);
// The plan level, from the usage API's answer or the CLI's rate_limits (both name the windows alike).
const levelOf = (x) => ({ five: limitWindow(x.five_hour), week: limitWindow(x.seven_day) });
// What /usage shows (plan limits, session totals), asked of the CLI of query `q`: an API the SDK marks experimental.
async function cliUsage(q) {
  const fn = q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
  if (typeof fn !== 'function') throw new Error('This SDK version has no usage API');
  return fn.call(q, { skipBehaviors: true });
}

// ---- plan usage: the history (sampled on the hour and the half hour) and the level on screen ----
// The usage API is the endpoint the terminal status line uses, with the CLI's own OAuth token
// (Linux: ~/.claude/.credentials.json). It is asked at most once per USAGE_GAP, whoever asks (the
// sampler, a client coming back to the page), except that the sampler's first ask in a slot goes.
const USAGE_GAP = (Number(process.env.IRO_USAGE_GAP_MIN) || 5) * 60 * 1000;
// What is kept of it and pushed is every engine's the same (./usage.mjs); how Claude's is asked is below.
// (IRO_NO_USAGE_RECORD: a test that brings its own usage history, and asks no API.)
const USAGE_FILES = { write: writeFileAtomic, off: () => !!retiring, idle: !!process.env.IRO_NO_USAGE_RECORD, log };
const claudeLog = usageStore({ ...USAGE_FILES, file: path.join(DIR, 'usage.jsonl'), told: (limits) => partial('', { op: 'limits', limits }) });
// (IRO_TEST_USAGE_API: the tests' own usage API, which needs no login and has no CLI behind it.)
const USAGE_API = process.env.IRO_TEST_USAGE_API || 'https://api.anthropic.com/api/oauth/usage';
let retryUntil = 0; // (a 429's Retry-After: not asked before that)
async function usageFromApi() {
  let oauth = process.env.IRO_TEST_USAGE_API ? { accessToken: 'test' } : null;
  if (!oauth) try { oauth = JSON.parse(fs.readFileSync(path.join(CLAUDE_DIR, '.credentials.json'), 'utf8')).claudeAiOauth; } catch {}
  // macOS keeps Claude Code's login in the Keychain, not in a file: without this a laptop records
  // nothing while no session is open.
  if (!oauth?.accessToken && process.platform === 'darwin' && !process.env.CLAUDE_CONFIG_DIR) {
    try {
      const raw = await new Promise((resolve, reject) => execFile('security', ['find-generic-password', '-a', os.userInfo().username, '-s', 'Claude Code-credentials', '-w'],
        { timeout: 5000 }, (e, out) => (e ? reject(e) : resolve(out)))); // (not on the event loop)
      oauth = JSON.parse(raw).claudeAiOauth;
    } catch {}
  }
  // The token lives a few hours and only a running CLI renews it: once it has run out (no session
  // open all night) or the API says it is no good, a CLI is asked instead, and it renews the login as
  // it asks. Not when the API refuses otherwise (429 for hours on end, as it does): the CLI asks the
  // same API, so that is a second request for the same refusal.
  if (!oauth?.accessToken || (oauth.expiresAt && oauth.expiresAt < Date.now() + 60e3)) return usageFromCli();
  try {
    const r = await fetch(USAGE_API, {
      headers: { authorization: `Bearer ${oauth.accessToken}`, 'anthropic-beta': 'oauth-2025-04-20', 'content-type': 'application/json' },
      signal: AbortSignal.timeout(8000),
    });
    if (r.ok) return { t: Date.now(), ...levelOf(await r.json()) };
    log('usage API', r.status);
    if (r.status === 401) return usageFromCli();
    const after = r.status === 429 ? Number(r.headers.get('retry-after')) || 0 : 0;
    if (after > 0) retryUntil = Date.now() + Math.min(after * 1000, 6 * 3600 * 1000);
  } catch (e) { log('usage API', e.message); }
  return null;
}
// The plan usage as /usage shows it, from a CLI started only to ask and closed before any message.
async function usageFromCli() {
  if (process.env.IRO_TEST_USAGE_API) return null;
  try {
    const u = await oneShot({ prompt: inbox(), options: { cwd: os.homedir(), persistSession: false, settingSources: [] } }, cliUsage, 30e3);
    if (!u?.rate_limits) { log('usage from CLI: none'); return null; }
    return { t: Date.now(), ...levelOf(u.rate_limits) };
  } catch (e) {
    log('usage from CLI', e.message);
    return null;
  }
}
// The plan usage without the usage API: the answer to any message carries it (the CLI passes it on as a
// rate_limit_event: a fraction, and the reset in seconds). So one message goes to the smallest model, and
// the CLI is closed as soon as the numbers are in. This spends a little of the plan, hence only for a slot
// the usage API gave nothing for (see sampleUsage).
// (IRO_TEST_USAGE_TURN: what the message brings back in the tests, with no CLI and no message.)
function eventLimits(info) {
  const win = (w) => (w && w.utilization != null ? { pct: Math.round(w.utilization * 100), resets: w.resetsAt ? new Date(w.resetsAt * 1000).toISOString() : null } : null);
  const five = win(info?.unifiedWindows?.five_hour), week = win(info?.unifiedWindows?.seven_day);
  return five || week ? { t: Date.now(), five, week } : null;
}
async function usageFromTurn() {
  if (process.env.IRO_TEST_USAGE_TURN) return eventLimits(JSON.parse(process.env.IRO_TEST_USAGE_TURN));
  try {
    const got = await oneShot({ prompt: 'El Psy Congroo', options: { cwd: os.homedir(), ...HAIKU_TURN } }, async (q) => {
      for await (const m of q) {
        const got = m.type === 'rate_limit_event' && eventLimits(m.rate_limit_info);
        if (got) return got;
        if (m.type === 'result') break;
      }
      return null;
    }, 60e3);
    if (got) return got;
  } catch (e) { log('usage from a message', e.message); return null; }
  log('usage from a message: none');
  return null;
}
// A query that brought nothing is made again USAGE_RETRY later: after 5 minutes, then 10, then 15, and
// then no more (until the sampler's next slot, which starts over).
const USAGE_RETRY = [1, 2, 3].map((n) => n * USAGE_GAP);
let askedAt = 0, asking = null, lastApi = null;
let fails = 0, nextAt = 0; // the queries in a row that brought nothing, and when the next one may go
const span = (t) => (t < 60000 ? `${Math.round(t / 1000)} s` : `${Math.round(t / 60000)} min`);
// The usage API, unless it was asked less than `gap` ago or is not due yet after a query that brought
// nothing: then the answer it gave last (or null).
function askUsage(gap = USAGE_GAP) {
  if (asking) return asking;
  const now = Date.now();
  if (now - askedAt < gap || now < Math.max(nextAt, retryUntil) || process.env.IRO_NO_USAGE_RECORD) return Promise.resolve(lastApi);
  askedAt = now;
  asking = usageFromApi().catch((e) => { log('usage API', e.message); return null; }).then((l) => {
    asking = null;
    if (l) { fails = 0; nextAt = 0; lastApi = l; claudeLog.setLevel(l); return lastApi; }
    nextAt = fails < USAGE_RETRY.length ? Date.now() + USAGE_RETRY[fails] : Infinity;
    fails++;
    const next = Math.max(nextAt, retryUntil);
    log(next === Infinity ? `usage: nothing after ${fails} queries, not asked again` : `usage: nothing, asked again in ${span(next - Date.now())}`);
    return lastApi;
  });
  return asking;
}
// One sample per interval (Settings: 30 minutes by default), taken on the local clock (:00 and :30).
// It looks every minute, so a slot a sleeping laptop, a restart or a failed query missed is filled as
// soon as it can be. A sample is stamped with its slot, even when it was filled late (the API refused at
// :30 and answered at :35), so the charts only ever show samples on the clock. While the API gives
// nothing, the level on screen will do, if it was read within the slot (a session's turn ended in it: its
// numbers came with the API calls it made). And once no query is left that would come before the slot
// ends (all three made again for nothing, or a slot too short for them, or a Retry-After past its end),
// a message is sent for the numbers (usageFromTurn), once per slot.
let slotNow = 0, slotTurn = 0; // the slot those queries are for, and the one a message went out for
async function sampleUsage() {
  if (retiring) return; // an update has begun: the new daemon keeps the history, one writer only
  if (AUTH.loggedIn === false) return; // (not logged in: every way of asking fails, and each starts a CLI)
  const now = new Date();
  const every = settings.usageInterval;
  const slot = new Date(now).setMinutes(now.getMinutes() - (now.getMinutes() % every), 0, 0);
  if (slotNow !== slot) { slotNow = slot; fails = 0; nextAt = 0; }
  if (claudeLog.lastAt() >= slot) return;
  const l = await askUsage(Math.min(USAGE_GAP, now - slot));
  const shown = claudeLog.level();
  let got = l && l.t >= slot ? l : shown && shown.t >= slot ? shown : null;
  if (!got && slotTurn !== slot && Math.max(nextAt, retryUntil) >= slot + every * 60e3) {
    slotTurn = slot;
    log('usage: asked with a message');
    got = await usageFromTurn();
    claudeLog.setLevel(got);
  }
  if (got) claudeLog.record({ ...got, t: slot });
}

// The other engines' samples, on the same clock.
const sampleOthers = () => {
  if (retiring) return;
  const now = new Date(), slot = new Date(now).setMinutes(now.getMinutes() - (now.getMinutes() % settings.usageInterval), 0, 0);
  for (const u of usages.values()) void u.sample?.(slot);
};
const sampleAll = () => { void sampleUsage(); sampleOthers(); };
const pruneUsage = () => { for (const u of usages.values()) u.store.prune(); };
setTimeout(sampleAll, 20 * 1000);
setInterval(sampleAll, 60 * 1000);
// Once soon after the start as well: a daemon replaced by an update within 6 hours would never prune.
setTimeout(pruneUsage, 60 * 1000);
setInterval(pruneUsage, 6 * 3600 * 1000);

// ---- folders in the sidebar ----
// The directories the UI lists. Removing one unregisters it here and detaches its live sessions; its
// sessions and Claude's memory of them stay on disk, so adding the folder back brings its history back too.
const FOLDERS_FILE = path.join(DIR, 'folders.json');
const folderList = (v) => (Array.isArray(v) ? v : null); // (a folders.json of another shape: none yet)
let folders = folderList(readJson(FOLDERS_FILE, null));
function changeFolders(fn) {
  let changed = false;
  folders = folderList(updateJson(FOLDERS_FILE, folders, (all) => { const r = fn(folderList(all) ?? []); changed = r !== false; return r; })) ?? [];
  if (changed) partial('', { op: 'folders', folders });
}
const addFolder = (dir) => changeFolders((all) => !all.includes(dir) && [...all, dir]);
// Directories of recent sessions on this host, newest first (for the folder picker, and the first start).
async function recentDirs(limit = 20) {
  const seen = new Set();
  for (const x of await listSessions({ limit: 300 })) {
    const d = x.cwd;
    if (!d || seen.has(d) || !resolveDir(d)) continue;
    seen.add(d);
    if (seen.size >= limit) break;
  }
  return [...seen];
}

// ---- settings ----
const SETTINGS_FILE = path.join(DIR, 'settings.json');
// `suggest`: whether the engines guess the next message. `engineDefaults`: what a new session of each engine starts with
// (by engine: { model, effort, access }; a missing one follows the engine's own). `usageInterval`: minutes between plan-usage samples (a divisor of 60, so samples sit on the clock).
// `color`: the page's theme colour while it is on this machine (none: the built-in one).
const USAGE_INTERVALS = [5, 10, 15, 20, 30, 60];
const settings = { suggest: true, usageInterval: 30, ...readJson(SETTINGS_FILE, {}) };
if (!USAGE_INTERVALS.includes(settings.usageInterval)) settings.usageInterval = 30;
migrate.settings(settings); // (the defaults of before, Claude's `defaults` and Codex's `codexDefaults`, as the contract's)
const shownSettings = () => ({ suggest: settings.suggest, usageInterval: settings.usageInterval, engineDefaults: settings.engineDefaults || {},
  defaultEngine: settings.defaultEngine || null, intervals: USAGE_INTERVALS, color: settings.color || null });

// ---- /btw threads ----
// btw.json is shared with the other daemon of an update (see "rolling updates"): while a session is still on
// the previous daemon, its threads change there. So a save writes only its own thread into the file as it is
// now, and a thread not in use here (no process, no question running) is read from the file again when it is
// asked or listed.
const BTW_FILE = path.join(DIR, 'btw.json');
// bid -> { bid, claudeSessionId, engine, cwd, created, messages: [{ role, text }], busy }: `claudeSessionId` is the
// engine's id for the conversation (so named in btw.json from before other engines; one without `engine` is Claude's).
const btwThreads = new Map(readJson(BTW_FILE, []).filter((t) => t?.bid).map((t) => [t.bid, t]));
function saveBtw(t) {
  const { bid, claudeSessionId, cwd, created, messages, engine } = t;
  updateJson(BTW_FILE, [], (saved) => {
    const all = new Map(saved.map((x) => [x.bid, x])); // the other threads stay as saved (by either daemon)
    all.set(bid, { bid, claudeSessionId, cwd, created, messages, ...(engine ? { engine } : {}) });
    return [...all.values()].sort((a, b) => b.created - a.created).slice(0, 300);
  });
}
// The thread as the file has it (`saved`), unless it is in use here.
function btwFresh(saved) {
  const here = btwThreads.get(saved.bid);
  if (here?.busy) return here;
  if (here) return Object.assign(here, saved);
  btwThreads.set(saved.bid, saved);
  return saved;
}
function btwThread(bid) {
  const saved = readJson(BTW_FILE, []).find((x) => x.bid === bid);
  return saved ? btwFresh(saved) : btwThreads.get(bid);
}
// A conversation's id the page sent, else null.
const btwSessionId = (id) => (typeof id === 'string' && /^[\w-]{8,64}$/.test(id) ? id : null);

// Each question is the engine's (core.side): it answers from the conversation as it is, a question at a time, each
// with the thread's earlier questions and answers in the prompt. Claude's starts a fork of the conversation for it, as
// the session itself runs, tools and all (so the API serves the conversation from its cache) but every tool refused.
function btwAsk(t, text) {
  const out = (p) => partial(t.sid, { bid: t.bid, ...p });
  const engine = t.engine || 'claude';
  // (the live copy of the session first: one whose engine ended is still listed before its reattached copy)
  const same = (x) => x.engine === engine && nativeOf(x) === t.claudeSessionId;
  t.sid = ([...sessions.values()].find((x) => same(x) && alive(x)) || [...sessions.values()].find((x) => same(x) && !x.closed))?.id || t.sid;
  const PREFIX = '(Side question. Answer briefly from what you already know in this conversation; do not use tools: none runs here.)\n\n';
  const earlier = t.messages.slice(0, -1);
  const recap = earlier.length
    ? 'Earlier in this side discussion:\n' + earlier.map((m) => `${m.role === 'user' ? 'Q' : 'A'}: ${m.text}`).join('\n') + '\n\nNext question: '
    : '';
  const s = sessions.get(t.sid);
  core.side(s && same(s) ? s : null, PREFIX + recap + text, (x) => out({ op: 'btw', text: x })).then((answer) => {
    t.messages.push({ role: 'assistant', text: answer, at: Date.now() });
    t.busy = false;
    saveBtw(t);
    out({ op: 'btw-done', text: answer });
  }, (e) => {
    log(`[btw ${t.bid}] failed`, e?.message || e);
    t.busy = false;
    t.messages.pop(); // the question never got an answer; let it be asked again
    saveBtw(t);
    out({ op: 'btw-done', error: String(e?.message || e) });
  });
}

// ---- files: @-mention completion and the file viewer ----
const fileCache = new Map(); // cwd -> { at, files, lower, listing }
const SKIP_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'venv', '.cache', 'dist', 'build', '.next', '.mypy_cache']);

// The files of `cwd` for @ completion: { files, lower } (lower-cased copies, made once, not per keystroke).
// Listed off the event loop (git ls-files on a big repo, or a walk of a big home folder, took seconds
// during which no session moved). A stale list is answered at once while a fresh one is made.
function listFiles(cwd) {
  const hit = fileCache.get(cwd);
  if (hit?.files && Date.now() - hit.at < 30000) return hit;
  if (!hit?.listing) {
    const listing = readFiles(cwd).catch(() => []).then((all) => {
      const entry = { at: Date.now(), files: all, lower: all.map((p) => p.toLowerCase()) };
      fileCache.set(cwd, entry);
      return entry;
    });
    fileCache.set(cwd, { ...hit, listing });
  }
  const now = fileCache.get(cwd);
  return now.files ? now : now.listing;
}
async function readFiles(cwd) {
  let files;
  try {
    // Bounded: a hung network mount must not leave completion waiting for good.
    const out = await new Promise((resolve, reject) => execFile('git', ['ls-files', '-co', '--exclude-standard'], { cwd, maxBuffer: 64 << 20, timeout: 5000 },
      (e, stdout) => (e ? reject(e) : resolve(stdout))));
    files = out.split('\n').filter(Boolean).slice(0, 50000);
  } catch (e) {
    files = [];
    if (e.killed && e.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') { log(`git ls-files in ${cwd} took over 5 s: no @ completion there for now`); return files; }
    const end = Date.now() + 5000;
    const walk = async (dir, rel, depth) => {
      if (depth > 8 || files.length >= 20000 || Date.now() > end) return;
      let ents;
      try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        if (files.length >= 20000) return;
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) await walk(path.join(dir, e.name), r, depth + 1); }
        else if (e.isFile()) files.push(r);
      }
    };
    // (a readdir that never returns, on a dead mount: completion goes on with what was found)
    await Promise.race([walk(cwd, '', 0), new Promise((r) => setTimeout(r, 6000))]);
    files = files.slice();
  }
  const dirs = new Set();
  for (const f of files) for (let i = f.indexOf('/'); i >= 0; i = f.indexOf('/', i + 1)) dirs.add(f.slice(0, i + 1));
  return [...dirs, ...files];
}

// Subsequence match; prefer hits in the file name, then shorter paths.
function fuzzy({ files: paths, lower }, q, limit = 30) {
  q = q.toLowerCase();
  if (!q) return paths.filter((p) => !p.slice(0, -1).includes('/')).slice(0, limit);
  const scored = [];
  for (let k = 0; k < paths.length; k++) {
    const p = paths[k], lp = lower[k];
    let i = 0, j = 0;
    while (i < lp.length && j < q.length) { if (lp[i] === q[j]) j++; i++; }
    if (j < q.length) continue;
    const base = lp.slice(lp.lastIndexOf('/', lp.length - 2) + 1);
    const score = (base.includes(q) ? 0 : lp.includes(q) ? 1000 : 2000) + p.length;
    scored.push([score, p]);
  }
  return scored.sort((a, b) => a[0] - b[0]).slice(0, limit).map((x) => x[1]);
}

// `/abs`, `~/x`, `./x`, `../x`: the entries of that folder, kept in the user's spelling.
function browse(cwd, q, limit = 50) {
  if (q === '~' || q === '..') q += '/';
  const cut = q.lastIndexOf('/') + 1;
  const head = q.slice(0, cut), name = q.slice(cut).toLowerCase();
  const dir = userPath(head, cwd);
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  const isDir = (e) => e.isDirectory() || (e.isSymbolicLink() && (() => { try { return fs.statSync(path.join(dir, e.name)).isDirectory(); } catch { return false; } })());
  const hits = ents
    .filter((e) => e.name.toLowerCase().startsWith(name) && (name.startsWith('.') || !e.name.startsWith('.')))
    .map((e) => head + e.name + (isDir(e) ? '/' : ''))
    .sort((a, b) => b.endsWith('/') - a.endsWith('/') || a.localeCompare(b));
  return hits.slice(0, limit);
}

const MAX_VIEW = 1 << 20;

// A path from the conversation: `~` is the home directory, a relative one is in the session's directory.
const sessionPath = (sid, p) => userPath(p, sessions.get(sid)?.cwd);

function readForView(file) {
  const st = fs.statSync(file);
  if (!st.isFile()) throw new Error('Not a file');
  const buf = readRange(file, 0, Math.min(st.size, MAX_VIEW));
  if (buf.subarray(0, 8000).includes(0)) return { path: file, size: st.size, binary: true };
  return { path: file, size: st.size, text: buf.toString('utf8'), truncated: st.size > MAX_VIEW };
}

// ---- shells: plain terminals a session opens in its folder ----
// Each runs your login shell in a pseudo-terminal made by python3 (on every macOS and Linux host; no
// native module to build): stdin and stdout are the terminal, fd 3 takes "<cols> <rows>" resizes, and
// the shell's pid comes first on stderr. It starts in the session's folder even when your startup files
// cd elsewhere (a config.fish's `cd ~`): fish runs `cd` with -C, after its config and before the first
// prompt; zsh and bash read your files through the small ones in SHELL_INIT, which cd last. Any other
// shell is sent ` cd '<folder>'` once its first prompt is up, unless you have typed by then.
// A shell outlives the page (a reload or another tab shows its recent output) but not the daemon:
// when the daemon goes (an update included) python3 sees its stdin close and hangs the shell up.
const PTY_PY = `
import os, pty, sys, select, fcntl, termios, struct, signal
cols, rows, home = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3]
def size(fd, c, r): fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', r, c, 0, 0))
pid, fd = pty.fork()
if pid == 0:
    size(0, cols, rows)
    sh = os.environ.get('SHELL') or '/bin/sh'
    name, init, args = os.path.basename(sh), os.environ.pop('IRO_SHELL_INIT', ''), [sh, '-l']
    if name == 'fish':
        args = [sh, '-l', '-C', "cd '%s'" % home.replace('\\\\', '\\\\\\\\').replace("'", "\\\\'")]
    elif name == 'zsh' and init:
        os.environ.update(IRO_ZDOTDIR=os.environ.get('ZDOTDIR') or os.environ.get('HOME', ''), ZDOTDIR=init + '/zsh', IRO_CD=home)
    elif name == 'bash' and init:
        os.environ['IRO_CD'] = home
        args = [sh, '--rcfile', init + '/bashrc', '-i']
    os.execvp(sh, args)
sys.stderr.write('pid %d\\n' % pid); sys.stderr.flush()
def put(f, b):
    while b: b = b[os.write(f, b):]
watch, ctl = [0, fd, 3], b''
while True:
    try: ready = select.select(watch, [], [])[0]
    except InterruptedError: continue
    if fd in ready:
        try: b = os.read(fd, 65536)
        except OSError: b = b''
        if not b: break
        put(1, b)
    if 0 in ready:
        b = os.read(0, 65536)
        if not b:
            os.kill(pid, signal.SIGHUP); break
        put(fd, b)
    if 3 in ready:
        b = os.read(3, 4096)
        if not b: watch.remove(3)
        ctl += b
        while b'\\n' in ctl:
            l, ctl = ctl.split(b'\\n', 1)
            try:
                c, r = map(int, l.split()); size(fd, c, r)
            except ValueError: pass
try: st = os.waitpid(pid, 0)[1]
except ChildProcessError: st = 0
sys.exit(os.WEXITSTATUS(st) if os.WIFEXITED(st) else 128 + os.WTERMSIG(st))
`;
const SHELL_INIT = path.join(DIR, 'shell-init');
// zsh: ZDOTDIR points here; each file reads yours (from your ZDOTDIR, kept in IRO_ZDOTDIR), the last one cds.
const zshStage = (f) => `IRO_WRAP=$ZDOTDIR\nZDOTDIR=$IRO_ZDOTDIR\n[[ -f $ZDOTDIR/${f} ]] && source $ZDOTDIR/${f}\nIRO_ZDOTDIR=$ZDOTDIR\nZDOTDIR=$IRO_WRAP\n`;
const SHELL_INIT_FILES = {
  'zsh/.zshenv': zshStage('.zshenv'),
  'zsh/.zprofile': zshStage('.zprofile'),
  'zsh/.zshrc': zshStage('.zshrc'),
  'zsh/.zlogin': 'ZDOTDIR=$IRO_ZDOTDIR\n[[ -f $ZDOTDIR/.zlogin ]] && source $ZDOTDIR/.zlogin\nunset IRO_WRAP IRO_ZDOTDIR\n[[ -n $IRO_CD ]] && builtin cd -- $IRO_CD\nunset IRO_CD\n',
  // bash: an interactive shell's rcfile that reads what a login shell would, then cds.
  bashrc: '[ -f /etc/profile ] && . /etc/profile\n'
    + 'if [ -f ~/.bash_profile ]; then . ~/.bash_profile; elif [ -f ~/.bash_login ]; then . ~/.bash_login; elif [ -f ~/.profile ]; then . ~/.profile; elif [ -f ~/.bashrc ]; then . ~/.bashrc; fi\n'
    + '[ -n "$IRO_CD" ] && builtin cd -- "$IRO_CD"\nunset IRO_CD\n',
};
function shellInit() {
  try {
    for (const [f, text] of Object.entries(SHELL_INIT_FILES)) {
      const p = path.join(SHELL_INIT, f);
      if (fs.existsSync(p) && fs.readFileSync(p, 'utf8') === text) continue;
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, text);
    }
    return SHELL_INIT;
  } catch (e) {
    log('shell init files', e.message);
    return '';
  }
}
const SHELL_KEEP = 200_000; // characters of recent output a (re)opened tab is shown
// Bytes waiting to go out to a page past which a shell's output waits until they have gone (a `yes` would
// fill the daemon's memory, and what Ctrl-C prints would queue behind it).
const SHELL_HIGH = 1 << 20;
const shells = new Map(); // tid -> { tid, sid, name, proc, buf, total, out, timer, exited, paused }
const shellView = (t) => ({ tid: t.tid, name: t.name, exited: t.exited ?? null });
const shellsOf = (sid) => [...shells.values()].filter((t) => t.sid === sid);
const sendShells = (sid) => partial(sid, { op: 'shells', shells: shellsOf(sid).map(shellView) });
function shellOf(sid, tid) {
  const t = shells.get(tid);
  if (!t || t.sid !== sid) throw new Error('No such shell');
  return t;
}
// Output reaches the page in small batches; `at` (characters so far) lets a tab that just read the
// recent output skip what that read already had.
function shellOut(t, d) {
  if (!t.settled) { clearTimeout(t.quiet); t.quiet = setTimeout(() => homeIn(t), 300); } // the first prompt is up when output pauses
  // (cut back only once it is half as long again: not a SHELL_KEEP copy for every chunk)
  t.buf += d;
  if (t.buf.length > SHELL_KEEP * 1.5) t.buf = t.buf.slice(-SHELL_KEEP);
  t.total += d.length;
  t.out += d;
  t.timer ??= setTimeout(() => {
    partial(t.sid, { op: 'shell', tid: t.tid, data: t.out, at: t.total });
    t.out = '';
    t.timer = null;
    shellHold(t);
  }, 8);
}
// The shell's output waits while a page's connection has more than SHELL_HIGH to send, until it has sent
// it or gone. One 'drain'/'close' pair per connection resumes every shell waiting on it.
const shellsHeld = new Map(); // connection -> the shells paused until it drains
function shellHold(t) {
  const full = !t.paused && [...subscribers].find((c) => c.writableLength > SHELL_HIGH);
  if (!full) return;
  t.paused = true;
  t.proc.stdout.pause();
  let held = shellsHeld.get(full);
  if (!held) {
    shellsHeld.set(full, held = new Set());
    const go = () => {
      full.off('drain', go).off('close', go);
      shellsHeld.delete(full);
      for (const x of held) { x.paused = false; x.proc.stdout.resume(); }
      for (const x of held) shellHold(x); // (another page still behind)
    };
    full.on('drain', go).on('close', go);
  }
  held.add(t);
}
function openShell(sid, cwd, cols, rows) {
  const base = path.basename(process.env.SHELL || 'sh');
  // The lowest number no open tab has (`zsh`, `zsh 2` …): after the first closes, the next is `zsh` again, not a
  // second `zsh 2`.
  const taken = new Set(shellsOf(sid).map((x) => x.name));
  let n = 1;
  while (taken.has(n > 1 ? `${base} ${n}` : base)) n++;
  const t = { tid: randomUUID().slice(0, 8), sid, name: n > 1 ? `${base} ${n}` : base, buf: '', total: 0, out: '', timer: null, exited: null };
  const size = (v, d) => String(Math.max(2, Math.min(1000, Math.floor(Number(v)) || d)));
  const home = fs.realpathSync(cwd);
  t.proc = spawn('python3', ['-c', PTY_PY, size(cols, 80), size(rows, 24), home], {
    cwd, stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    env: { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: 'IroWell', IRO_SHELL_INIT: shellInit() },
  });
  t.settled = ['fish', 'zsh', 'bash'].includes(base); // these start there themselves (above)
  t.proc.stdout.setEncoding('utf8');
  t.proc.stdout.on('data', (d) => shellOut(t, d));
  t.proc.stderr.setEncoding('utf8');
  t.proc.stderr.on('data', (d) => {
    const m = t.pid == null && /^pid (\d+)\n/.exec(d);
    if (m) { t.pid = Number(m[1]); d = d.slice(m[0].length); }
    if (d.trim()) log(`[shell ${t.tid}] ${d.trimEnd()}`);
  });
  t.dir = cwd;
  setTimeout(() => homeIn(t), 5000); // (a shell that has printed nothing by then)
  for (const s of [t.proc.stdin, t.proc.stdio[3]]) s.on('error', () => {}); // it has exited
  const ended = (code, why) => {
    if (t.exited != null) return;
    t.exited = code;
    shellOut(t, `\r\n\x1b[2m[${why}]\x1b[0m\r\n`);
    sendShells(t.sid); // (not `sid`: a reattach moves the shell to its new row)
  };
  t.proc.on('error', (e) => ended(-1, e.code === 'ENOENT' ? 'a shell needs python3 on this host' : e.message));
  t.proc.on('exit', (code, sig) => ended(code ?? -1, `exited${code ? ` with ${code}` : sig ? ` (${sig})` : ''}`));
  shells.set(t.tid, t);
  sendShells(sid);
  return t;
}
// The folder a process is in: /proc on Linux, lsof on a Mac.
function cwdOf(pid) {
  if (fs.existsSync(`/proc/${pid}/cwd`)) return Promise.resolve(fs.promises.realpath(`/proc/${pid}/cwd`).catch(() => null));
  return new Promise((done) => execFile('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], { timeout: 3000 }, (e, out) => done(e ? null : /^n(.*)$/m.exec(out)?.[1] ?? null)));
}
async function homeIn(t) {
  if (t.settled) return;
  t.settled = true;
  clearTimeout(t.quiet);
  if (t.typed || t.exited != null || t.pid == null) return;
  const [now, want] = await Promise.all([cwdOf(t.pid), fs.promises.realpath(t.dir).catch(() => t.dir)]);
  if (now && now !== want && !want.includes("'") && !t.typed && t.exited == null) t.proc.stdin.write(` cd '${want}'\r`);
}
function closeShell(t) {
  shells.delete(t.tid);
  if (t.exited == null) { t.proc.stdin.end(); t.proc.kill('SIGHUP'); }
  sendShells(t.sid);
}

// ---- client commands ----
// A command with an `id` is a request: its return value (or thrown error) is sent back as a reply.
// ---- what the work would cost at API rates, read off the transcripts on this machine
// Every answer in a transcript carries its token counts, priced by the table below as it stood at the
// time of the answer. $ per million tokens, from https://platform.claude.com/docs/en/about-claude/pricing
// (checked 2026-10-17; the update-prices skill in .claude/skills keeps it current). A row: the model ids it
// covers (a pattern), input, output, cache read; `long`: the prices of a request whose prompt (input,
// cache read and cache write together) is over `over` tokens; `since`: when the prices took effect (UTC).
// An answer takes the first row that covers its model and had taken effect by then; a row with no `since`
// has always held. So a new price goes in as a row above the old one, its `since` the day it took effect
// or, when that isn't known, the day it was put in here (the work before keeps the old price); a wrong
// price is mended where it stands, which reprices the work before too.
// A cache write costs 1.25× the input price (kept 5 minutes) or 2× (kept an hour), fast mode twice the lot.
// A model no row covers costs nothing here: its tokens are counted as unpriced. (IRO_TEST_PRICES: the tests' own table, as JSON.)
const COST_ROOT = process.env.IRO_COST_DIR || PROJECTS; // (the tests point it at their own transcripts)
// $ and tokens per half hour on this machine over the last KEEP_DAYS: sessions, and the subagents each ran
// (<session>/subagents/*.jsonl).
const claudeSpend = tally({ days: KEEP_DAYS, log, read: readCost, files: () => [...transcriptFiles(COST_ROOT, { subagents: true })].flatMap((f) => { try { return [[f, fs.statSync(f)]]; } catch { return []; } }) });
// The usage of each engine here: Claude's, and the others' (engineUsage, ./usage.mjs).
const told = (engine) => (account, limits) => partial('', { op: 'limitsOf', engine, account, limits }); // (a client from before this takes no notice; client.mjs passes it on as `limits`)
// (Claude's windows, as a session reports them after each turn: the level on screen)
const windowLevel = (windows) => {
  const w = (id) => { const x = windows.find((y) => y.id === id); return x ? { pct: x.used, resets: x.resets ? new Date(x.resets).toISOString() : null } : null; };
  return { t: Date.now(), five: w('five'), week: w('week') };
};
// The plan's windows as IroWell's own record has them (the level on screen, else the usage API), if they are recent: for
// Claude's limits while no session of it runs here.
async function planWindows() {
  const fresh = (l) => (l && Date.now() - l.t < USAGE_GAP ? l : null);
  const l = fresh(claudeLog.level()) || fresh(await askUsage());
  const win = (id, label, minutes, w) => (w && w.pct != null ? [{ id, label, minutes, used: w.pct, ...(w.resets ? { resets: Date.parse(w.resets) } : {}) }] : []);
  const out = l ? [...win('five', '5 hours', 300, l.five), ...win('week', 'Week', 7 * 24 * 60, l.week)] : [];
  return out.length ? out : null;
}
const usages = new Map([['claude', { store: claudeLog, ask: askUsage, get account() { return ACCOUNT; }, spend: claudeSpend, prices: PRICES_VERSION, got: (r) => claudeLog.setLevel(windowLevel(r.windows)) }]]);
for (const u of core.usages()) if (!usages.has(u.id)) usages.set(u.id, engineUsage({ ...USAGE_FILES, ...u, dir: DIR, gap: USAGE_GAP, told: told(u.id) }));
core.onLimits((id, r) => usages.get(id).got(r));
const usageOf = (engine = 'claude') => usages.get(engine) || (() => { throw new Error('Unknown engine'); })();
// What every engine but Claude gives client.mjs in a dump, by engine.
const others = async (give) => Object.fromEntries(await Promise.all([...usages].filter(([id]) => id !== 'claude').map(async ([id, u]) => [id, await give(u)])));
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
  // Shells: listed per session; opened in its folder; their recent output read back on (re)open.
  shellList(c, { sid }) { return shellsOf(sid).map(shellView); },
  // Whether a shell here runs something (a training run, say): an update ends this daemon's shells, and the page
  // asks before it does. { busy }
  shellBusy() { return { busy: shellJobs() }; },
  shellOpen(c, { sid, cwd, cols, rows }) {
    const dir = resolveDir(sessions.get(sid)?.cwd || cwd);
    if (!sid || !dir) throw new Error('No folder to open a shell in');
    return shellView(openShell(sid, dir, cols, rows));
  },
  shellRead(c, { sid, tid }) { const t = shellOf(sid, tid); return { data: t.buf.slice(-SHELL_KEEP), at: t.total }; },
  shellInput(c, { sid, tid, data }) {
    const t = shellOf(sid, tid);
    if (t.exited == null && typeof data === 'string') { t.typed = true; t.proc.stdin.write(data); }
  },
  shellResize(c, { sid, tid, cols, rows }) {
    const t = shellOf(sid, tid);
    if (t.exited == null && cols > 0 && rows > 0) t.proc.stdio[3].write(`${Math.floor(cols)} ${Math.floor(rows)}\n`);
  },
  shellRename(c, { sid, tid, name }) {
    const t = shellOf(sid, tid);
    const v = String(name || '').trim().slice(0, 60);
    if (v) { t.name = v; sendShells(sid); }
  },
  shellClose(c, { sid, tid }) { closeShell(shellOf(sid, tid)); },
  // client.mjs's heartbeat: a connection that stops answering is dropped and made again (any reply
  // does; a daemon from before this answers "doesn't know").
  ping() { return null; },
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
    recheckAuth(); // (the UI's connection: not a skill's script, nor a one-off command's)
  },
  // Background work per session, for the sidebar colours.
  async overview() {
    procScan();
    const mine = [...sessions.values()].map((s) => ({ sid: s.id, tasks: core.tasksOf(s).length, procs: procsOf(s).length }));
    const theirs = await Promise.all([...links].map((l) => l.request({ type: 'overview' }).then((r) => r.data || [])));
    return [...mine, ...theirs.flat().filter((x) => remote.get(x.sid))];
  },
  // Left running (the dialog by the server's name): what sessions that have ended left behind, and stopping one
  // of those jobs (its top process and every process of it under that).
  leftRunning() {
    const scan = scanProcs();
    if (!scan) throw new Error(NO_SCAN);
    sendLeftBehind(scan); // (the pages are told what it saw: a count lagging behind the list until the next scan reads wrong)
    return leftBehindList(scan);
  },
  stopLeftRunning(c, { pid, unit }) {
    if (unit) {
      if (![...unitsLeft().values()].flat().some((u) => u.unit === unit)) throw new Error('That unit is no longer running, or its session is');
      log(`stopping unit ${unit}, left running by a session that has ended`);
      return stopUnit(unit);
    }
    const scan = scanProcs();
    if (!scan) throw new Error(NO_SCAN);
    const top = [...leftBehind(scan).values()].flat().find((p) => p.pid === pid);
    if (!top) throw new Error('That process is no longer running, or its session is');
    const procs = scan.list.filter((p) => p.cid === top.cid && descendsFrom(p.pid, pid, scan.info));
    log(`stopping ${procs.length} process(es) left running by session ${top.cid}: ${top.cmd.slice(0, 80)}`);
    stopProcs(procs); // (the page hears when they have gone: leftRunning)
  },
  // Stop one of a session's background processes (a unit: systemctl stop). Claude isn't told it ended.
  async killProc(c, { sid, pid, unit }) {
    const s = sessions.get(sid);
    const p = s && procsOf(s).find((x) => (unit ? x.unit === unit : !x.unit && x.pid === pid));
    if (!p) throw new Error('Not one of this session\'s background processes');
    const key = p.unit ? `unit:${[...unitRuns.values()].find((u) => u.unit === p.unit)?.inv}` : `proc:${p.pid}@${p.started}`;
    (s.quiet ||= new Set()).add(key);
    try {
      if (p.unit) return await stopUnit(p.unit);
      // The whole job, as Left running stops one: its top process and every process of it under that (a
      // `bash run.sh` stopped alone leaves its python on as the job's new top), SIGKILL after the grace.
      const scan = scanProcs();
      const procs = scan ? scan.list.filter((x) => x.cid === cidOf(s) && descendsFrom(x.pid, pid, scan.info)) : [];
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
  // Plan usage and spend, of the engine a page asks about (Claude's, when it doesn't say). The level on screen now;
  // the engine is asked too (at most once per USAGE_GAP), and a newer answer is pushed when it comes.
  limits(c, { engine } = {}) {
    const u = usageOf(engine);
    void u.ask();
    return u.store.level();
  },
  usageHistory(c, { engine, days = 7 } = {}) { return usageOf(engine).store.history(Number(days) || 7); },
  // What the work on this machine cost at API rates, by half hour (Claude's: over the last KEEP_DAYS). (The page asks
  // client.mjs, which adds up the machines of the account; costDump is the same for it, with whose totals they are.)
  usageCost(c, { engine } = {}) { return usageOf(engine).spend(); },
  // (`prices`: which table priced them; when it changes the client takes the totals as they are, lower ones too.)
  async costDump() {
    const [slots, engines] = await Promise.all([claudeSpend(), others(async (u) => { const spent = await u.spend().catch(() => []); return { prices: u.prices, slots: spent }; })]); // (prices: of that spend)
    return { account: ACCOUNT, machine: MACHINE, prices: PRICES_VERSION, slots, engines };
  },
  // For client.mjs, which evens out the usage history of the machines it is connected to: the samples on
  // file here with the account they belong to, and those another machine of that account has that this one
  // lacks (see usageStore's merge). An account that isn't known, or not the same, merges nothing.
  async usageDump(c, { days } = {}) {
    const dump = (u) => ({ account: u.account, samples: u.store.history(Number(days) || KEEP_DAYS) });
    return { ...dump(usageOf()), engines: await others(dump) };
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
    const file = sessionPath(sid, p);
    try {
      const st = fs.statSync(file);
      return { path: file, exists: true, dir: st.isDirectory(), size: st.size, mtime: st.mtimeMs };
    } catch {
      return { path: file, exists: false };
    }
  },
  readFile(c, { sid, path: p }) {
    return readForView(sessionPath(sid, p));
  },
  // An image of a sent message, by the ref its event names (base64).
  media(c, { ref }) {
    if (!MEDIA_REF.test(String(ref))) throw new Error('No such image');
    try { return { data: fs.readFileSync(path.join(MEDIA_DIR, ref)).toString('base64') }; } catch { throw new Error('That image is gone'); }
  },
  // /btw: side conversations on a throwaway fork of the session (no tools, never saved as a session),
  // so they can run while the main turn is busy and never show up in it. Follow-ups continue the thread.
  // A detached conversation is not asked about (its threads can still be read: btwList).
  btw(c, { sid, text, bid }) {
    const s = sessions.get(sid);
    if (!s || s.closed || !alive(s)) throw new Error('Reattach this conversation to ask about it');
    const id = nativeOf(s);
    if (!id) throw new Error('/btw needs a conversation to ask about: send a message first');
    if (typeof text !== 'string' || !text.trim()) throw new Error('Usage: /btw <question>');
    let t = bid && btwThread(bid);
    if (bid && !t) throw new Error('That side thread is gone');
    if (!t) {
      t = { bid: randomUUID().slice(0, 8), sid: s.id, claudeSessionId: id, engine: s.engine, cwd: s.cwd, created: Date.now(), messages: [] };
      btwThreads.set(t.bid, t);
    }
    if (t.busy) throw new Error('Still answering the previous question');
    t.messages.push({ role: 'user', text, at: Date.now() });
    t.busy = true;
    saveBtw(t);
    btwAsk(t, text);
    return { bid: t.bid };
  },
  btwList(c, { sid, nativeSessionId, claudeSessionId }) {
    const id = (sessions.get(sid) && nativeOf(sessions.get(sid))) || btwSessionId(nativeSessionId || claudeSessionId);
    if (id) for (const t of readJson(BTW_FILE, [])) if (t.claudeSessionId === id) btwFresh(t); // (some may be from the other daemon)
    return [...btwThreads.values()]
      .filter((t) => id && t.claudeSessionId === id)
      .sort((a, b) => b.created - a.created)
      .map(({ bid, created, messages, busy }) => ({ bid, created, messages, busy: !!busy }));
  },
  // The sidebar's folders. The first time, they are the directories of recent sessions from this UI.
  async folders() {
    folders = folderList(readJson(FOLDERS_FILE, folders)); // (the other daemon may have changed them during an update)
    if (!folders) {
      const first = [...new Set([...sessions.values()].map((s) => s.cwd))];
      for (const d of await recentDirs(8).catch(() => [])) if (!first.includes(d)) first.push(d);
      changeFolders((all) => [...new Set([...first, ...all])]); // (one a session begun meanwhile has added stays)
    }
    return folders;
  },
  addFolder(c, { path: p }) {
    const dir = resolveDir(p);
    if (!dir) throw new Error(`Not a directory on this host: ${p}`);
    addFolder(dir);
    return { path: dir, folders };
  },
  // Its live sessions are detached: nothing keeps running where the sidebar can't show it.
  async removeFolder(c, { path: p }) {
    const own = liveOwn().filter((s) => s.cwd === p).map((s) => s.id);
    // (One still on the previous daemon is known here by its events only.)
    const there = [...remote].filter(([sid]) => events.some((e) => e.sid === sid && e.kind === 'created' && e.cwd === p));
    const theirs = there.filter(([, r]) => !r.closed).map(([sid]) => sid);
    await Promise.all(own.map(sid => handlers.close(c, { sid })));
    await Promise.all(theirs.map(async sid => { const r = await remote.get(sid).link.request({ type: 'close', sid }); if (r.error) throw new Error(r.error); }));
    changeFolders((all) => all.filter((d) => d !== p));
    for (const t of [...shells.values()]) if (t.dir === p) closeShell(t); // its shells too (as archive closes a row's), of every row there
    // The shells of a row on the previous daemon live there (in the row's folder): they are closed there.
    for (const [sid, r] of there) {
      r.link.request({ type: 'shellList', sid }).then((m) => {
        for (const t of m.data || []) r.link.request({ type: 'shellClose', sid, tid: t.tid });
      });
    }
    return { folders };
  },
  // Subdirectories of a directory, for the folder picker.
  ls(c, { path: p }) {
    const dir = resolveDir(p);
    if (!dir) throw new Error(`Not a directory on this host: ${p}`);
    let dirs = [];
    try {
      dirs = fs.readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory() || (e.isSymbolicLink() && resolveDir(path.join(dir, e.name))))
        .map((e) => e.name).sort((a, b) => a.localeCompare(b)).slice(0, 2000);
    } catch (e) { throw new Error(`Cannot list ${dir}: ${e.code || e.message}`); }
    return { path: dir, dirs };
  },
  recentDirs() { return recentDirs(20); },
  // What a new session starts with in `cwd` when Settings names no default: the mode and effort Claude's own settings give.
  claudeDefaults(c, { cwd }) {
    const dir = resolveDir(cwd) || os.homedir();
    // modelSettings: an effort per model, which beats the plain effortLevel.
    const modelEfforts = {};
    for (const f of settingFiles(dir).reverse()) {
      const ms = readJson(f, {})?.modelSettings;
      for (const [m, v] of Object.entries(ms && typeof ms === 'object' ? ms : {})) if (typeof v?.effortLevel === 'string') modelEfforts[m] = v.effortLevel;
    }
    return { mode: defaultMode(dir), effort: setting(dir, (j) => j?.effortLevel), modelEfforts };
  },
  getSettings() { return shownSettings(); },
  // Settings → Output style (see "output styles"). Each command answers with the page's new list (stylesShown).
  outputStyles() { return stylesShown(); },
  // A new style of the user's, empty, named `name` (its file: the name, made safe for a file name).
  outputStyleNew(c, { name }) {
    name = typeof name === 'string' ? name.trim() : '';
    if (!name || name.length > 80 || /[\r\n]/.test(name)) throw new Error('Give the style a name of one line');
    if (styleNameTaken(name)) throw new Error(`There is already a style named ${name}`);
    const base = name.replace(/[\\/:*?"<>|\x00-\x1f]+/g, '-').replace(/^[.\s-]+|[.\s-]+$/g, '') || 'style';
    let file = `${base}.md`;
    for (let i = 2; fs.existsSync(path.join(STYLES_DIR, file)); i++) file = `${base}-${i}.md`;
    fs.mkdirSync(STYLES_DIR, { recursive: true });
    writeFileAtomic(path.join(STYLES_DIR, file), styleText({ name, description: '', keepCoding: true, body: '' }));
    return { ...stylesShown(), file };
  },
  // A user's style saved (`version`: as the page read it; a file changed since is not written over).
  outputStyleSave(c, { file, version, description, keepCoding, body }) {
    const s = userStyle(file, version);
    if (typeof description !== 'string' || typeof body !== 'string') throw new Error('A style is text');
    if (body.length > 200000) throw new Error('That is too long for an output style');
    writeFileAtomic(path.join(STYLES_DIR, s.file), styleText({ ...s, description: description.replace(/\s+/g, ' ').trim(), keepCoding: !!keepCoding, body }));
    return stylesShown();
  },
  // A user's style removed; if it was the one in use, Default is used again.
  outputStyleDelete(c, { file, version }) {
    const s = userStyle(file, version);
    fs.rmSync(path.join(STYLES_DIR, s.file));
    if (styleSettings().active === s.name) useStyle('default');
    return stylesShown();
  },
  // The style new sessions use (`setting`: a style's `setting`, 'default' for Default).
  outputStyleUse(c, { setting }) {
    if (typeof setting !== 'string' || !stylesShown().styles.some((s) => s.setting === setting)) throw new Error('No such style');
    useStyle(setting);
    return stylesShown();
  },
  // The fingerprint as of now: a daemon that reads a checkout's skills/ follows its edits (see code()).
  serverCode() { return code(true); },
  // This server's CPU, memory, GPUs and (`procs`) processes: the machine plugin's (machine.mjs).
  machine(c, { procs }) { return machine({ procs: !!procs }); },
  // The defaults for new sessions of `engine` ({ model, effort, access }; null/'' clears one), the usage sampling interval,
  // and the page's theme colour on this machine (a colour name or #rrggbb; null/'' for the built-in one).
  async setSettings(c, { engine = 'claude', cwd, defaults, defaultEngine, usageInterval, color }) {
    if (!core.has(engine)) throw new Error('Unknown engine');
    if (defaults) {
      // ({ model, effort, access }: checked by the engine when a session starts with them)
      const next = { ...settings.engineDefaults?.[engine], ...defaults };
      for (const k of Object.keys(next)) if (!['model', 'effort', 'access'].includes(k) || !next[k]) delete next[k];
      settings.engineDefaults = { ...settings.engineDefaults, [engine]: next };
    }
    if (defaultEngine !== undefined) {
      if (defaultEngine && !core.has(defaultEngine)) throw new Error('Unknown default engine');
      settings.defaultEngine = defaultEngine || null;
    }
    if (usageInterval != null) {
      if (!USAGE_INTERVALS.includes(Number(usageInterval))) throw new Error(`The interval must be one of ${USAGE_INTERVALS.join(', ')} minutes`);
      settings.usageInterval = Number(usageInterval);
    }
    if (color !== undefined) {
      if (color == null || color === '') delete settings.color;
      else if (typeof color === 'string' && /^([a-z]{2,16}|#[0-9a-f]{6})$/i.test(color)) settings.color = color.toLowerCase();
      else throw new Error('Bad theme colour');
    }
    writeJson(SETTINGS_FILE, settings);
    const out = shownSettings();
    partial('', { op: 'settings', settings: out });
    if (usageInterval != null) sampleAll(); // a shorter interval may already be due
    return out;
  },
  setSuggest(c, { on }) {
    settings.suggest = !!on;
    writeJson(SETTINGS_FILE, settings);
    return { suggest: settings.suggest };
  },
};

// ---- rolling updates: an update never interrupts a session ----
// The running daemon is told to retire (client/client.mjs, "Update server"): it moves its socket aside
// (old-<boot>.sock, still listening) and starts the new release, which takes the main socket.
// The new daemon relays the old one's live sessions (their events, and the commands for them), so the
// UI still sees one daemon. Each session moves over as soon as it is quiet (idle, nothing to approve,
// no background task of its CLI): the old daemon closes its CLI and the new one resumes the Claude
// session under the same sid. A busy session keeps running the old code until then, the way a terminal
// `claude` keeps its version until it is restarted. When none is left, the old daemon exits.
// Processes the session left running on their own (procScan) don't hold it back: they outlive its CLI,
// and the new daemon finds them again. (They used to: a session with a server or a training run in the
// background stayed on its daemon for days, through every later update.)
const MOVED = 'This session has moved to the new daemon';
const SENT = Symbol('reply already sent');
const clients = new Set(); // every connection (the UI's pipes, and a new daemon adopting our sessions)
const moving = new Map(); // sid -> promise, settled once the new daemon has been told
const movedAway = (sid) => moving.has(sid);
let retiring = null; // { sock, target: the new daemon's connection, ready }

const liveOwn = () => [...sessions.values()].filter((s) => alive(s) && !moving.has(s.id));
const btwBusy = (s) => [...btwThreads.values()].some((t) => t.busy && (!s || (t.claudeSessionId && t.claudeSessionId === nativeOf(s) && (t.engine || 'claude') === s.engine)));
// Its engine is doing something: a turn, a question, a message held or queued, a report to send, a background task.
const working = (s) => !!s.hold || s.state === 'running' || s.state === 'waiting' || s.pending?.size || s.outbox?.length || s.reports?.length || core.tasksOf(s).length;
// The heartbeat of a session at work (a turn, or tasks it left running): the page says when it stops coming.
setInterval(() => {
  for (const s of sessions.values()) {
    if (!alive(s) || !(s.state === 'running' || s.state === 'waiting' || core.tasksOf(s).length)) continue;
    partial(s.id, { op: 'tick', turnStart: s.turnStart, at: Date.now() });
  }
}, 3000);
// Something of the session is going on: that, or a process it left running.
const busy = (s) => working(s) || procsOf(s).length;
const quiet = (s) => !busy(s) && !btwBusy(s);

async function handOver(s) {
  let told;
  moving.set(s.id, new Promise((r) => (told = r)));
  try {
    const data = await core.handover(s); // (its engine's side has stopped: two of them must never write one conversation)
    if (!data) return;
    sessions.delete(s.id);
    if (retiring.target) reply(retiring.target, { type: 'handover', sid: s.id, ...data });
    else log(`[${s.id}] closed while no new daemon was connected: it shows as detached there`);
    log(`[${s.id}] handed over`);
  } catch (e) { log(`[${s.id}] handover:`, e.message); }
  finally { moving.delete(s.id); told(); }
}

let handing = false;
async function tryHandover() {
  if (!retiring?.ready || handing) return;
  handing = true;
  try {
    // (each looked at again when its turn comes: one detached, archived or busy since the list was made stays)
    for (const s of liveOwn()) if (alive(s) && !moving.has(s.id) && core.canMove(s) && !btwBusy(s) && retiring.ready) await handOver(s);
    if (retiring.ready && !liveOwn().length && !btwBusy()) {
      log('retired: every session has moved to the new daemon');
      fs.rmSync(retiring.sock, { force: true });
      reply(retiring.target, { type: 'retired' });
      setTimeout(() => process.exit(0), 300);
    }
  } finally { handing = false; }
}

// Whether the release of daemon.mjs `file` can run its Claude Code: '' if so, else why not (its
// --check-cli). With one that can't, every session it took over would fail at once. An install checks
// that, but a release can break after it. (A release from before --check-cli would start as a daemon
// instead: it is not asked. 25 s: the client gives up on a command after 30.) Of what it printed, the line
// that says why: its own, or the error a release that can't even load dies of (Node ends with its version).
// Its Claude Code is checked as before; with Codex sessions to hand over, its Codex runtime too (--check-engines,
// a release that knows it). A release with no Claude SDK at all (a Codex-only host) has no Claude Code to check.
function releaseCheck(file) {
  const text = fs.readFileSync(file, 'utf8');
  if (!text.includes("'--check-cli'")) return null;
  const claude = fs.existsSync(path.join(path.dirname(file), 'node_modules', '@anthropic-ai', 'claude-agent-sdk'));
  if (text.includes("'--check-engines'") && liveOwn().some((s) => s.engine === 'codex')) return ['--check-engines', [...(claude ? ['claude'] : []), 'codex'].join(',')];
  return claude ? ['--check-cli'] : null;
}
const releaseCli = (file, check = releaseCheck(file)) => !check ? Promise.resolve('')
  : new Promise((resolve) => execFile(process.execPath, [file, ...check], { cwd: path.dirname(file), timeout: 25000 }, (e, _out, err) => {
    const said = String(err).split('\n').map((l) => l.trim()).filter(Boolean);
    resolve(!e ? '' : said.find((l) => /^(\w*Error\b|Claude Code at|no Claude Code)/.test(l)) || said.filter((l) => !/^Node\.js v\d/.test(l)).pop()
      || (e.killed ? 'its Claude Code did not answer in 25 s' : e.message));
  }));

Object.assign(handlers, {
  // From the client's update: start `daemon` (the new release) and hand every session over to it, once
  // its Claude Code is known to run (otherwise nothing changes, and this daemon goes on serving).
  // Asked again before a new daemon has adopted us (the last one died starting, say): start it again.
  // (One that is still starting keeps the lock or the socket, so the second one just exits.)
  async retire(c, { daemon }) {
    const file = fs.realpathSync(String(daemon || '')); // its release's own path, so `ps` shows which release runs
    if (retiring?.target) return { sock: retiring.sock, already: true };
    const why = await releaseCli(file);
    if (why) { log('not retiring:', why); throw new Error(why); }
    if (retiring?.target) return { sock: retiring.sock, already: true }; // (adopted meanwhile)
    if (!retiring) {
      claimHost(); // (under this machine's name as it is now: the new daemon compares it with its own)
      const sock = path.join(DIR, `old-${BOOT.slice(0, 8)}.sock`); // short: socket paths are limited to ~100 bytes
      fs.renameSync(SOCK, sock); // still listening, under the new name
      releaseLock(); // the main socket is the new release's now
      retiring = { sock, target: null, ready: false };
      setInterval(tryHandover, 1000);
    }
    const out = fs.openSync(path.join(DIR, 'daemon.log'), 'a');
    spawn(process.execPath, [file], { detached: true, stdio: ['ignore', out, out], cwd: DIR, env: { ...process.env, IRO_TAKEOVER_ENGINES: [...new Set(liveOwn().map((s) => s.engine))].join(',') } }).unref();
    fs.closeSync(out);
    log('retiring: started', file);
    return { sock: retiring.sock };
  },
  // From the new daemon: our live sessions and their history, then their live events.
  adopt(c, cmd) {
    if (!retiring) throw new Error('This daemon is not retiring');
    if (retiring.target && retiring.target !== c) retiring.target.end(); // replaced by a newer daemon
    retiring.target = c;
    retiring.ready = false;
    c.on('close', () => { if (retiring.target === c) { retiring.target = null; retiring.ready = false; } });
    const own = liveOwn();
    const ids = new Set(own.map((s) => s.id));
    reply(c, { type: 'reply', id: cmd.id, data: {
      sessions: own.map((s) => ({ sid: s.id, engine: s.engine, nativeSessionId: s.nativeSessionId })),
      events: events.filter((e) => ids.has(e.sid)),
    } });
    subscribers.add(c); // right after the snapshot: no event falls in between
    return SENT;
  },
  // The new daemon is serving: send the UI over to it, then start handing sessions over.
  adopted(c) {
    if (!retiring || retiring.target !== c) return;
    retiring.ready = true;
    for (const x of clients) if (x !== c) x.end();
    tryHandover();
  },
});

// The new daemon's side: one link per retiring daemon.
const links = new Set();
// sid -> { link, engine, nativeSessionId, closed } for sessions still on a retiring daemon. `closed`: detached there
// (it never moves over); its commands still go there, but a reattach starts it here.
const remote = new Map();
const transferring = new Map();

// A retiring daemon's messages, by their number there -> here (its socket path -> Map): a rewind there names
// the message it went back to by that daemon's number (`from`), and the pages cut the conversation by ours.
// (Only messages are kept: a rewind names nothing else. Across a re-adoption too: the path stays.)
const relayedSeqs = new Map();
// (an older daemon's sessions say it in their own events: legacy.mjs makes them the core's)
const older = relay();
function relayEvent(e, link, replay = false) {
  if (link) link.seen = Math.max(link.seen, e.seq); // (its own numbering: a re-adoption skips what came already)
  const { type, seq: was, ...rest } = e;
  for (const x of older.from(rest, link?.protocol)) {
    if (x.event) relayOne(x.event, was, link, replay);
    else if (!replay) { const out = line({ type: 'partial', ...x.partial }); for (const c of subscribers) c.write(out); }
  }
}
function relayOne(rest, was, link, replay) {
  const ev = { type: 'event', seq: ++seq, ...rest };
  if (link) {
    let map = relayedSeqs.get(link.path);
    if (!map) relayedSeqs.set(link.path, (map = new Map()));
    if (rest.kind === 'user_text') map.set(was, ev.seq);
    // (one whose message never came here: from the first of ours that came after it there)
    if (rest.kind === 'rewound') ev.from = map.get(rest.from) ?? [...map].find(([o]) => o > rest.from)?.[1] ?? ev.seq;
  }
  events.push(ev);
  const l = line(ev);
  for (const c of subscribers) c.write(l);
  tap(ev, replay);
}

// An old daemon that doesn't answer within ADOPT_MS is left out: a new daemon never waits on one for good
// (the page would get no hello, and the update would never finish). Its sessions come back with the
// next update.
const ADOPT_MS = 15000;
function adoptFrom(sockPath, seen = 0) {
  return new Promise((resolve) => {
    const sock = net.connect(sockPath);
    const link = { sock, path: sockPath, pid: 0, seen, adopted: false, pending: new Map(), nextId: 1, adoptId: 0 };
    const timer = setTimeout(() => { log('no answer from', path.basename(sockPath), '(left out)'); sock.destroy(); resolve(); }, ADOPT_MS);
    link.request = (cmd) => new Promise((done) => {
      if (sock.destroyed) return done({ error: 'The previous daemon stopped' });
      const id = link.nextId++;
      link.pending.set(id, done);
      sock.write(line({ ...cmd, id }));
    });
    sock.setEncoding('utf8');
    sock.on('connect', () => {
      links.add(link);
      link.adoptId = link.nextId++;
      link.pending.set(link.adoptId, (m) => {
        clearTimeout(timer);
        if (m.error) { log('cannot adopt from', path.basename(sockPath), m.error); sock.end(); return resolve(); }
        // Handled in line order (not after an await), so none of the live events that follow is missed.
        for (const x of m.data.sessions) remote.set(x.sid, { link, engine: x.engine || 'claude', nativeSessionId: x.nativeSessionId || x.claudeSessionId || null });
        for (const e of m.data.events) if (e.seq > link.seen) relayEvent(e, link, true); // (its log so far: the past)
        link.adopted = true;
        log(`adopted ${m.data.sessions.length} running session(s) from ${path.basename(sockPath)}`);
        resolve();
      });
      sock.write(line({ type: 'adopt', id: link.adoptId }));
    });
    sock.on('data', lines((l) => fromUpstream(link, l)));
    sock.on('error', (e) => {
      log('cannot reach the retiring daemon at', path.basename(sockPath), e.code || e.message);
      if (e.code === 'ECONNREFUSED') fs.rmSync(sockPath, { force: true }); // left behind by a daemon that died
      clearTimeout(timer);
      resolve();
    });
    sock.on('close', () => { clearTimeout(timer); lostLink(link); resolve(); });
  });
}

function fromUpstream(link, l) {
  let m;
  try { m = JSON.parse(l); } catch { return; }
  const r = m.sid && remote.get(m.sid);
  if (m.type === 'hello') { link.pid = m.pid; link.protocol = m.protocol || 1; }
  else if (m.type === 'reply') {
    const done = link.pending.get(m.id);
    if (done) { link.pending.delete(m.id); done(m); }
  } else if (m.type === 'event' && !r && m.kind === 'created' && links.has(link) && m.sid && !sessions.has(m.sid)) {
    // A session started there after we took over its log (a queued /branch or /clear that ran there, a reattach
    // just before the switch): ours to relay, and to take over when it is handed on.
    remote.set(m.sid, { link, engine: m.engine || 'claude', nativeSessionId: m.nativeSessionId || m.claudeSessionId || null });
    relayEvent(m, link);
  } else if (m.type === 'event' && r?.link === link) {
    if (m.kind === 'init' && (m.nativeSessionId || m.claudeSessionId)) r.nativeSessionId = m.nativeSessionId || m.claudeSessionId;
    if (m.kind === 'closed') r.closed = true;
    relayEvent(m, link);
  } else if (m.type === 'partial' && r?.link === link) {
    const out = line(m);
    for (const c of subscribers) c.write(out);
  } else if (m.type === 'handover' && r?.link === link) {
    remote.delete(m.sid);
    // Detached or archived there before it moved (a daemon of an older release hands those over too): it
    // stays so here, with no CLI for a row the page shows closed.
    if (r.closed) { log(`[${m.sid}] handed over detached: not started`); return; }
    older.forget(m.sid);
    // (one this daemon can't go on with: the agent of away mode, which a daemon from before has, or a branch of an older
    // daemon's nobody had written to yet, which has no conversation of its own yet)
    const h = handoverOf(m);
    if (!h || !core.has(h.engine)) { log(`[${m.sid}] handed over, but cannot be taken over: detached`); return void emit(m.sid, m.own ? { kind: 'archived' } : { kind: 'closed' }); }
    const transfer = core.takeOver(h).then(() => log(`[${m.sid}] taken over from the previous daemon`), (e) => { emit(m.sid, { kind: 'error', text: e.message }); emit(m.sid, { kind: 'closed' }); });
    transferring.set(m.sid, transfer);
    transfer.finally(() => transferring.delete(m.sid));
  } else if (m.type === 'retired') {
    setTimeout(pruneReleases, 2000);
  }
}

function lostLink(link) {
  if (!links.delete(link)) return;
  for (const done of link.pending.values()) done({ error: 'The previous daemon stopped' });
  link.pending.clear();
  const left = [...remote].filter(([, r]) => r.link === link);
  // The link broke but that daemon still runs its sessions (another daemon adopted it, say): they are not
  // detached, and a reattach must not start a second CLI on one of them. We adopt it again, unless we
  // are retiring ourselves (then the daemon after us does).
  if (link.adopted && link.pid && link.pid !== process.pid && pidAlive(link.pid) && left.some(([, r]) => !r.closed)) {
    log(`lost the link to ${path.basename(link.path)}, which still runs`);
    if (!retiring && !exiting) setTimeout(() => readopt(link, left), 1000);
    return;
  }
  // It went away with sessions still on it (killed, crashed): they show as detached, ready to reattach.
  for (const [sid, r] of left) { remote.delete(sid); if (!r.closed) emit(sid, { kind: 'closed' }); }
}
async function readopt(link, left) {
  if (retiring || exiting) return;
  await adoptFrom(link.path, link.seen);
  const now = [...links].find((l) => l.path === link.path && l.adopted);
  now?.sock.write(line({ type: 'adopted' }));
  // What it no longer runs (closed or ended meanwhile, or it's gone): detached.
  for (const [sid, r] of left) if (remote.get(sid) === r) { remote.delete(sid); if (!r.closed) emit(sid, { kind: 'closed' }); }
}

// A command for a session on a retiring daemon goes there; its reply comes back as ours.
async function forward(c, cmd, link) {
  const { id, ...asked } = cmd, rest = older.toOld(asked, link.protocol);
  const r = await link.request(rest);
  if (r.error === MOVED) return dispatch(c, cmd); // it moved here meanwhile (the handover came first)
  if (id != null) reply(c, { type: 'reply', id, ...(r.error != null ? { error: r.error } : { data: r.data ?? null }) });
  else if (r.error != null) reply(c, { type: 'error', text: r.error });
}

// Releases (client/client.mjs installs each into releases/r<time>): keep this one, the one `current`
// points to, any a running process uses, and the newest two. What a failed install could not remove
// (failed-r<time>, install.sh) goes too.
function pruneReleases() {
  const root = path.join(DIR, 'releases');
  let names;
  try { names = fs.readdirSync(root); } catch { return; }
  for (const n of names.filter((n) => /^failed-r\d+$/.test(n))) remove(root, n);
  names = names.filter((n) => /^r\d+$/.test(n)).sort();
  const keep = new Set(names.slice(-2));
  keep.add(RELEASE);
  try { keep.add(path.basename(fs.realpathSync(path.join(DIR, 'current')))); } catch {}
  let ps;
  try { ps = execFileSync('ps', ['-eo', 'args'], { stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 << 20 }).toString(); } catch { return; }
  for (const n of names) if (ps.includes(`/releases/${n}/`)) keep.add(n);
  for (const n of names) if (!keep.has(n)) remove(root, n);
}
// (On an NFS home a folder can stay "not empty" for a moment after its files are removed: rm tries again;
// one that still fails is left for the next prune and doesn't stop the others.)
function remove(root, n) {
  try { fs.rmSync(path.join(root, n), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); log('removed old release', n); }
  catch (e) { log(`could not remove old release ${n} (${e.code || e.message}); trying again next time`); }
}

function session(sid) {
  const s = sessions.get(sid);
  if (!s) throw new Error('No such session');
  return s;
}

function reply(c, obj) { c.write(line(obj)); }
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
  if (cmd.sid && transferring.has(cmd.sid)) { transferring.get(cmd.sid).then(() => dispatch(c, cmd)); return; }
  const r = cmd.sid && remote.get(cmd.sid);
  // (A branch is made here even from a session that still lives on the previous daemon: a session born
  // there would never reach us, its events being relayed only for sessions we adopted. It needs only the
  // transcript, which the page names.)
  if (r && cmd.type !== 'branch') return forward(c, cmd, r.link);
  let out;
  try {
    // A session being handed over answers "moved" once the new daemon knows it (which then runs the command).
    out = cmd.sid && moving.has(cmd.sid) ? moving.get(cmd.sid).then(() => {
      if (sessions.has(cmd.sid)) return handlers[cmd.type](c, cmd);
      throw new Error(MOVED);
    }) : handlers[cmd.type](c, cmd);
  } catch (e) {
    out = Promise.reject(e);
  }
  if (out === SENT) return;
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

// ---- where the user is: on this machine, or on another computer that reaches it over ssh ----
// client.mjs says which on every connection (`reach`), and the last word is kept across restarts: a
// session can start with no client connected (one taken over in an update). A session that starts while
// the user is remote is told so: skills/remote/prompt.md is added to its system prompt, with {{ssh}} (the
// name the user's ssh knows this host by) and {{host}} (the host's own name) filled in. A session on the
// user's own machine gets none of it.
const REACH_FILE = path.join(DIR, 'reach.json');
let REACH = readJson(REACH_FILE, {}); // { remote, ssh } as last said
const reach = new Map(); // connection -> { remote, ssh, ports: it forwards a port when asked }
const REMOTE_PROMPT_FILE = SKILLS_DIR && path.join(SKILLS_DIR, 'remote', 'prompt.md');
function remotePrompt() {
  if (!REACH.remote) return '';
  const vars = { ssh: REACH.ssh, host: os.hostname() };
  return readPrompt(REMOTE_PROMPT_FILE).replace(/\{\{(ssh|host)\}\}/g, (_, k) => vars[k]);
}
const OLD_CLIENT = 'This IroWell client is older than the server: update IroWell on that computer and restart its client';
const portWaits = new Map(); // rid -> a port asked of the clients: { left, errors, resolve, reject, timer }
const isPort = (n) => Number.isInteger(n) && n >= 1 && n <= 65535;
Object.assign(handlers, {
  // (`peers`: it carries a session's questions to the other servers it is connected to: see peersCli. `asks`: it asks
  // the user before it has a session here read for another server, and never passes on Slack settings a server
  // reports; one from before that is given neither to do: sessionFetch, slackConfigSet)
  reach(c, { remote: far, ssh, ports, peers, asks }) {
    const r = { remote: !!far, ssh: far && /^[\w.@%:[\]+-]{1,200}$/.test(ssh || '') ? ssh : '', ports: !!far && !!ports, peers: !!peers, asks: !!asks };
    reach.set(c, r);
    if (REACH.remote !== r.remote || REACH.ssh !== r.ssh) writeJson(REACH_FILE, REACH = { remote: r.remote, ssh: r.ssh });
  },
  // From a session here that serves something on `port` (skills/remote/port.mjs): the clients that reach
  // this host over ssh forward it, and the first that can says where it is on the user's computer
  // ({ local, why: why that is another number }). `local`: the local port to put it on, when it matters
  // which. `here`: the user is on this machine, and the port is at localhost as it is.
  portRequest(c, { port, local = null }) {
    port = Number(port);
    if (!isPort(port)) throw new Error('A port is a number from 1 to 65535');
    if (local != null && !isPort(local)) throw new Error('A local port is a number from 1 to 65535');
    const able = [...clients].filter((x) => reach.get(x)?.ports);
    if (!able.length) {
      // (with nobody connected: where the user was last)
      if (reach.size ? [...reach.values()].some((r) => !r.remote) : REACH.remote === false) return { here: true };
      throw new Error('No IroWell client that can forward a port is connected to this host right now');
    }
    const rid = randomUUID().slice(0, 8);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { portWaits.delete(rid); reject(new Error('The IroWell client did not answer')); }, 40000);
      portWaits.set(rid, { left: able.length, errors: [], resolve, reject, timer });
      for (const x of able) x.write(line({ type: 'portRequest', rid, port, local }));
    });
  },
  portReply(c, { rid, local, why, error }) {
    const w = portWaits.get(rid);
    if (!w) return;
    if (error == null && Number.isInteger(local)) w.resolve({ local, why: typeof why === 'string' ? why : '' });
    else {
      w.errors.push(String(error || 'The IroWell client could not forward the port'));
      if (--w.left > 0) return;
      w.reject(new Error(w.errors[0]));
    }
    clearTimeout(w.timer);
    portWaits.delete(rid);
  },
  // Whether something on this host has each of `ports` (at localhost, where a forward connects): the Ports
  // dialog shows it beside the port. Asked by trying to listen there, which a port in use refuses: no
  // connection is made to the program that has it, every few seconds while the dialog is open (and one to a
  // port that a forward on this same machine listens on would go round through that forward). Only where
  // listening says nothing (a listener on every address doesn't stop one on 127.0.0.1 on macOS; a port
  // below 1024) is the port connected to.
  async portsBusy(c, { ports }) {
    const list = [...new Set((Array.isArray(ports) ? ports : []).map(Number).filter(isPort))].slice(0, 100);
    const taken = (port, host) => new Promise((resolve) => {
      const s = net.createServer();
      s.once('error', (e) => resolve(e.code === 'EADDRINUSE'));
      s.listen({ port, host, exclusive: true }, () => s.close(() => resolve(false)));
    });
    const answers = (port, host) => new Promise((resolve) => {
      const s = net.connect({ port, host });
      s.setTimeout(1000, () => { s.destroy(); resolve(false); });
      s.once('connect', () => { s.destroy(); resolve(true); });
      s.once('error', () => resolve(false));
    });
    const either = async (fn, port) => (await Promise.all(['127.0.0.1', '::1'].map((host) => fn(port, host)))).some(Boolean);
    return Object.fromEntries(await Promise.all(list.map(async (p) => [p, await either(taken, p) || await either(answers, p)])));
  },
  // What the next session is told on top of Claude Code's own prompt (the tests read it).
  uiPrompt: () => uiPrompt(),
});

// ---- sessions on the user's other servers (skills/session-context/peers.mjs) ----
// A session here wants context from a session on another server the user's client is connected to. It asks
// this daemon (`peersCli`), which asks a client (`peersAsk`); the client asks the daemon of that server
// (`sessionFetch`), which starts a reader there: a Claude that reads the transcript with sessions.mjs and
// writes a report, which goes back the same way. `list`: the servers the client is connected to.
// The reader changes nothing: it may run only the transcript reader, and read files.
const peerWaits = new Map(); // rid -> { resolve, reject, timer, drop }
const FETCH_MS = 8 * 60e3; // how long a reader may take
const FETCH_MAX = 3; // readers at once on this host
const FETCH_PROMPT_FILE = SKILLS_DIR && path.join(SKILLS_DIR, 'session-context', 'fetch.md');
const READER_FILE = SKILLS_DIR && path.join(SKILLS_DIR, 'session-context', 'sessions.mjs');
let fetching = 0;
// One question to client `x` (it answers with `peersReply`): its data, or it throws its error.
function peerAsk(x, cmd, ms) {
  const rid = randomUUID().slice(0, 8);
  return new Promise((resolve, reject) => {
    const end = () => { clearTimeout(w.timer); x.off('close', w.drop); peerWaits.delete(rid); };
    const w = {
      resolve: (v) => { end(); resolve(v); },
      reject: (e) => { end(); reject(e); },
      timer: setTimeout(() => w.reject(new Error('The IroWell client did not answer in time')), ms),
      drop: () => w.reject(Object.assign(new Error('The IroWell client went away before it answered'), { elsewhere: true })),
    };
    peerWaits.set(rid, w);
    x.once('close', w.drop);
    x.write(line({ type: 'peersAsk', rid, ...cmd }));
  });
}
// Where a reader for another server may Read, Grep and Glob: the Claude transcripts (what the reader script reads),
// by their real path (a link out of them counts as out; a path not there yet, by the real path of its nearest
// folder that is). A Read names its file, a Grep or Glob its folder (none, or a relative one: from the reader's own
// folder, which is this one); a Glob's pattern and a Grep's file filter may not climb out of it.
const TRANSCRIPTS = path.join(CLAUDE_DIR, 'projects');
function inTranscripts(tool, input) {
  const root = realOrNearest(TRANSCRIPTS);
  const filter = String((tool === 'Glob' ? input?.pattern : input?.glob) || '');
  if (/^[~/]/.test(filter) || filter.includes('..')) return false;
  const ps = toolPaths(input);
  return (ps.length ? ps : ['.']).every((p) => {
    if (p.startsWith('~')) return false; // (a tool may read it as home)
    return inside(realOrNearest(path.resolve(TRANSCRIPTS, p)), root);
  });
}
// Whether `command` is the transcript reader and nothing else: node (or this node) running READER_FILE,
// with no pipe, redirection, second command or substitution (quoted text may hold any of these as text,
// a regex for grep, say, but no $ or ` inside double quotes).
function readerOnly(command) {
  const words = [];
  let w = null, q = '';
  for (const ch of String(command)) {
    if (q === "'") { if (ch === "'") q = ''; else w += ch; continue; }
    if (q === '"') { if (ch === '"') q = ''; else if (ch === '$' || ch === '`' || ch === '\\') return false; else w += ch; continue; }
    if (ch === "'" || ch === '"') { q = ch; w ??= ''; continue; }
    if (/\s/.test(ch)) { if (ch === '\n') return false; if (w != null) words.push(w); w = null; continue; }
    if (/[;&|<>()`$\\*?[\]{}~!#]/.test(ch)) return false;
    w = (w ?? '') + ch;
  }
  if (q) return false;
  if (w != null) words.push(w);
  return (words[0] === 'node' || words[0] === process.execPath) && words[1] === READER_FILE;
}
Object.assign(handlers, {
  async peersCli(c, { op, server = '', brief = '' }) {
    if (op !== 'list' && op !== 'ask') throw new Error('op is list or ask');
    if (op === 'ask' && (typeof server !== 'string' || !server.trim())) throw new Error('Say which server');
    if (op === 'ask' && (typeof brief !== 'string' || !brief.trim())) throw new Error('No brief: say which session, and what to bring back from it');
    // (a read only through a client that asks the user first: one from before is refused it there)
    const able = [...clients].filter((x) => reach.get(x)?.peers && (op === 'list' || reach.get(x).asks));
    if (!able.length && op === 'ask' && [...clients].some((x) => reach.get(x)?.peers)) throw new Error(`The IroWell client connected to ${os.hostname()} is older than this server, and does not ask the user before a read: the user updates IroWell on that computer and restarts its client`);
    if (!able.length) throw new Error('No IroWell client is connected to this host right now, and the user\'s other servers are reached only through one');
    let err;
    for (const x of able) { // (the next client only when this one has no connection to that server)
      try {
        return await peerAsk(x, { op, server: server.trim(), brief: String(brief).trim() }, op === 'ask' ? PEER_ALLOW_MS + FETCH_MS + 90e3 : 20e3); // (the user allows it first: client/main.mjs)
      } catch (e) {
        err = e;
        if (!e.elsewhere) break;
      }
    }
    throw err;
  },
  peersReply(c, { rid, data, error, elsewhere }) {
    const w = peerWaits.get(rid);
    if (!w) return;
    if (error == null) w.resolve(data ?? null);
    else w.reject(Object.assign(new Error(String(error)), { elsewhere: !!elsewhere }));
  },
  // From a client: a session on server `from` wants what `brief` asks of a session here.
  async sessionFetch(c, { brief, from = '' }) {
    if (!reach.get(c)?.asks) throw new Error(OLD_CLIENT);
    if (typeof brief !== 'string' || !brief.trim()) throw new Error('No brief: say which session, and what to bring back from it');
    if (!READER_FILE || !fs.existsSync(READER_FILE)) throw new Error(`${os.hostname()} has no transcript reader (skills/session-context/sessions.mjs): update the server`);
    if (fetching >= FETCH_MAX) throw new Error(`${FETCH_MAX} sessions are being read on ${os.hostname()} already: try again once one is done`);
    fs.mkdirSync(TRANSCRIPTS, { recursive: true, mode: 0o700 }); // (a server with Codex sessions only: the reader works in it, and reads those through the script)
    const vars = { brief: noMentions(brief.trim().slice(0, 20000)), from: String(from).slice(0, 200) || 'another server', node: process.execPath, reader: READER_FILE, host: os.hostname() };
    const prompt = readPrompt(FETCH_PROMPT_FILE).replace(/\{\{(brief|from|node|reader|host)\}\}/g, (_, k) => vars[k]);
    if (!prompt) throw new Error(`${os.hostname()} has no reader prompt (skills/session-context/fetch.md): update the server`);
    const DENY = `Only the transcript reader runs here, as it is: "${process.execPath}" "${READER_FILE}" <command> <args>, with no pipe, redirection or second command. Read, Grep and Glob read the transcripts.`;
    // Read, Grep and Glob only in the transcripts: the brief comes from another server, and what is read goes back there.
    const DENY_FILE = `Only the transcripts in ${TRANSCRIPTS} are read here: give a path in it.`;
    const denied = (tool, input) => (['Read', 'Grep', 'Glob'].includes(tool) ? (inTranscripts(tool, input) ? null : DENY_FILE) : tool === 'Bash' && readerOnly(input?.command) ? null : DENY);
    const box = inbox();
    box.push({ type: 'user', message: { role: 'user', content: prompt }, parent_tool_use_id: null });
    fetching++;
    log(`reading a session for ${vars.from}`);
    try {
      const report = await oneShot({
        prompt: box,
        options: {
          cwd: TRANSCRIPTS, persistSession: false, settingSources: [], maxTurns: 40,
          env: { ...process.env, CLAUDE_CODE_DISABLE_ATTACHMENTS: '1' }, // (and no @path in the prompt is read: see noMentions)
          tools: ['Bash', 'Read', 'Grep', 'Glob'],
          canUseTool: async (tool, input) => { const why = denied(tool, input); return why ? { behavior: 'deny', message: why } : { behavior: 'allow', updatedInput: input }; },
          // (and before every call, also one Claude Code allows by itself: a read in its folder, a link out of it among
          // them, or a command it takes for read-only. A check that fails denies: not onFailure 'block', which an older
          // Claude Code refuses at the start)
          hooks: { PreToolUse: [{ hooks: [async (h) => {
            let why;
            try { why = denied(h.tool_name, h.tool_input); } catch (e) { why = `Not checked: ${e.message}`; }
            return why ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: why } } : {};
          }] }] },
          stderr: (d) => log('[session fetch] stderr', d.trimEnd()),
        },
      }, async (q) => {
        for await (const m of q) {
          if (m.type !== 'result') continue;
          if (m.subtype === 'success' && String(m.result || '').trim()) return String(m.result);
          throw new Error(`The reader on ${os.hostname()} stopped without a report (${m.subtype === 'success' ? 'it wrote nothing' : m.subtype})`);
        }
        throw new Error(`The reader on ${os.hostname()} ended without a report`);
      }, FETCH_MS);
      return { host: os.hostname(), report };
    } finally {
      fetching--;
    }
  },
});

// ---- progress lists: what a long task has to do and has done, kept by Claude and the user together ----
// One per Claude session (progress/<Claude session id>.json). The session starts it through the
// irowell:progress skill (skills/progress/progress.mjs → `progressCli`); from then on the page shows it at
// the foot of the rail, and the user edits it there (`progressEdit`). Every change is logged with who made
// it. `seen` is the last log entry Claude has been shown: what the user changed after it goes out with the
// next thing Claude reads, which is the script's output or the user's next message (a hook, see run()).
// Ending a list (the user's End, or the session's `end` once the user said yes) empties and hides it; the
// log keeps what it held, and the session's next `add` starts a new one.
// The file is the only state, so a session still on the previous daemon shares it (see "rolling updates").
const PROGRESS_DIR = path.join(DIR, 'progress');
const PROGRESS_STATES = ['todo', 'doing', 'done'];
const PROGRESS_MAX = 200, PROGRESS_LOG = 300; // items in a list; log entries kept
function progressFile(id) {
  if (typeof id !== 'string' || !/^[\w-]{1,80}$/.test(id)) throw new Error('No such session');
  return path.join(PROGRESS_DIR, `${id}.json`);
}
const progressView = (list) => (list && !list.ended ? { items: list.items } : null);
// One change to a list by 'user' or 'agent', then saved and shown on every page. Throws on a change that
// can't be made (nothing is saved then).
//   { op: 'add', texts, after }   after: the id it goes below (0: the top; left out: the end)
//   { op: 'state', ids, state }   todo | doing | done
//   { op: 'edit', item, text }   (`item`: an item's id; `id` is the command's own)
//   { op: 'remove', ids }
//   { op: 'move', item, after }
//   { op: 'end' }   the task is over: the list empties and is no longer shown
function changeProgress(id, by, cmd, { create = false } = {}) {
  const file = progressFile(id);
  const list = readJson(file, null) || (create ? { items: [], next: 1, n: 0, seen: 0, log: [] } : null);
  if (list?.ended && create) delete list.ended; // (a new list: its log goes on from the last one's)
  if (!list || list.ended) throw new Error('This session has no progress list');
  const at = Date.now();
  const note = (e) => list.log.push({ n: ++list.n, at, by, ...e });
  if (cmd.op === 'end') {
    note({ op: 'end', items: list.items.map(({ id, text, state }) => ({ id, text, state })) });
    list.items = [];
    list.ended = true;
  } else changeItems(list, cmd, note, 'A progress list');
  list.log = list.log.slice(-PROGRESS_LOG);
  fs.mkdirSync(PROGRESS_DIR, { recursive: true });
  writeJson(file, list);
  partial('', { op: 'progress', nativeSessionId: id, list: progressView(list) });
  return list;
}
// One change to a list's items (a progress list's or a to-do list's): add, state, edit, remove or move, as
// above. `note(entry)`: what changed, for a list that keeps a log. `name`: the list, for an error.
function changeItems(list, cmd, note, name) {
  const item = (x) => {
    const it = list.items.find((i) => i.id === Number(x));
    if (!it) throw new Error(`The list has no item ${x}`);
    return it;
  };
  const textOf = (t) => {
    t = String(t ?? '').replace(/\s+/g, ' ').trim();
    if (!t) throw new Error('An item needs some text');
    return t.slice(0, 500);
  };
  // Where an item goes: below item `after`, at the top (0), or at the end (null).
  const spot = (after) => (after == null ? list.items.length : Number(after) === 0 ? 0 : list.items.indexOf(item(after)) + 1);
  // (each item once, however often its id is named)
  const ids = () => { if (!Array.isArray(cmd.ids) || !cmd.ids.length) throw new Error('Which item?'); return [...new Set(cmd.ids.map(item))]; };
  if (cmd.op === 'add') {
    const texts = (Array.isArray(cmd.texts) ? cmd.texts : []).map(textOf);
    if (!texts.length) throw new Error('An item needs some text');
    if (list.items.length + texts.length > PROGRESS_MAX) throw new Error(`${name} holds at most ${PROGRESS_MAX} items`);
    let i = spot(cmd.after);
    for (const text of texts) {
      const it = { id: list.next++, text, state: 'todo' };
      note({ op: 'add', id: it.id, text, after: list.items[i - 1]?.id ?? 0 });
      list.items.splice(i++, 0, it);
    }
  } else if (cmd.op === 'state') {
    if (!PROGRESS_STATES.includes(cmd.state)) throw new Error(`A state is one of ${PROGRESS_STATES.join(', ')}`);
    for (const it of ids()) {
      if (it.state === cmd.state) continue;
      note({ op: 'state', id: it.id, text: it.text, from: it.state, to: cmd.state });
      it.state = cmd.state;
    }
  } else if (cmd.op === 'edit') {
    const it = item(cmd.item), text = textOf(cmd.text);
    if (it.text !== text) { note({ op: 'edit', id: it.id, from: it.text, to: text }); it.text = text; }
  } else if (cmd.op === 'remove') {
    for (const it of ids()) {
      note({ op: 'remove', id: it.id, text: it.text, state: it.state });
      list.items.splice(list.items.indexOf(it), 1);
    }
  } else if (cmd.op === 'move') {
    const it = item(cmd.item);
    if (Number(cmd.after) === it.id) throw new Error('An item can\'t go below itself');
    const from = list.items.indexOf(it);
    list.items.splice(from, 1);
    const to = spot(cmd.after ?? 0);
    list.items.splice(to, 0, it);
    if (to !== from) note({ op: 'move', id: it.id, text: it.text, after: list.items[to - 1]?.id ?? 0 });
  } else throw new Error(`Unknown change: ${cmd.op}`);
}
// ---- as Claude reads it
const PROGRESS_MARK = { todo: '[ ]', doing: '[~]', done: '[x]' };
const pad2 = (x) => String(x).padStart(2, '0');
const progressTime = (t) => { const d = new Date(t); return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };
const progressWhere = (after) => (after ? `below ${after}` : 'at the top');
const PROGRESS_SAYS = {
  add: (e) => `added ${e.id} ${JSON.stringify(e.text)} ${progressWhere(e.after)}`,
  state: (e) => `marked ${e.id} ${e.to} (was ${e.from}): ${JSON.stringify(e.text)}`,
  edit: (e) => `reworded ${e.id}: ${JSON.stringify(e.from)} -> ${JSON.stringify(e.to)}`,
  remove: (e) => `removed ${e.id} (was ${e.state}): ${JSON.stringify(e.text)}`,
  move: (e) => `moved ${e.id} ${progressWhere(e.after)}: ${JSON.stringify(e.text)}`,
  end: (e) => `ended the list (${e.items.filter((i) => i.state === 'done').length} of ${e.items.length} done)`,
};
function progressLines(list) {
  if (list.ended) return ['Progress list: ended. `add` starts a new one.'];
  if (!list.items.length) return ['Progress list: empty'];
  const done = list.items.filter((i) => i.state === 'done').length, w = String(Math.max(...list.items.map((i) => i.id))).length;
  return [`Progress list (${done} of ${list.items.length} done)`, ...list.items.map((i) => `  ${String(i.id).padStart(w)} ${PROGRESS_MARK[i.state]} ${i.text}`),
    // (the list stays until someone ends it; the session asks first, see the skill)
    ...(done === list.items.length ? ['', 'Every item is done. Once the user has nothing more to add or change, ask them whether to end the list; run `end` only after they say yes.'] : [])];
}
// The user's changes that Claude has not been shown yet, as lines; they count as shown from here on.
function takeProgressNews(id, list = readJson(progressFile(id), null)) {
  const news = list ? list.log.filter((e) => e.by === 'user' && e.n > list.seen) : [];
  if (!list || list.seen === list.n) return [];
  list.seen = list.n;
  writeJson(progressFile(id), list);
  return news.map((e) => `  ${progressTime(e.at)}  ${PROGRESS_SAYS[e.op](e)}`);
}
// The list with the user's changes since Claude last read it: what the script prints after every command.
function progressText(id, list) {
  const news = takeProgressNews(id, list);
  return [...progressLines(list), ...(news.length ? ['', 'The user changed the list since you last read it:', ...news] : [])].join('\n');
}
// The same for the user's next message, when they changed the list meanwhile (a UserPromptSubmit hook's answer).
function progressNews(id) {
  try {
    const list = readJson(progressFile(id), null), news = takeProgressNews(id, list);
    if (!news.length) return {};
    const text = ['The user changed this session\'s progress list (the irowell:progress skill) since you last read it:', ...news, '', ...progressLines(list)].join('\n');
    return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text } };
  } catch (e) {
    log('progress list', id, e.message);
    return {};
  }
}
Object.assign(handlers, {
  // The page: a session's list (null until the session has started one), and the user's change to it.
  // (`claudeSessionId`: the conversation's id, as a page from before 2026-12 names it)
  progress(c, { nativeSessionId, claudeSessionId }) { return progressView(readJson(progressFile(nativeSessionId || claudeSessionId), null)); },
  progressEdit(c, { nativeSessionId, claudeSessionId, ...cmd }) { return progressView(changeProgress(nativeSessionId || claudeSessionId, 'user', cmd)); },
  // The session's own script. `show` and `log` change nothing; an `add` starts the list.
  progressCli(c, { session, ...cmd }) {
    const file = progressFile(session);
    if (cmd.op === 'show' || cmd.op === 'log') {
      const list = readJson(file, null);
      if (!list) return { text: 'This session has no progress list yet: `add` starts one.' };
      if (cmd.op === 'show') return { text: progressText(session, list) };
      return { text: list.log.map((e) => `${progressTime(e.at)}  ${e.by === 'user' ? 'user ' : 'you  '} ${PROGRESS_SAYS[e.op](e)}`).join('\n') || 'Nothing has changed yet.' };
    }
    return { text: progressText(session, changeProgress(session, 'agent', cmd, { create: cmd.op === 'add' })) };
  },
});

// ---- to-do lists: the user's own notes for a session, which Claude never sees ----
// One per Claude session (todo/<Claude session id>.json), shown in the rail's Todo tab (ui/todo.js) and
// written only from the page: no skill, no hook, nothing in what Claude reads. Items as in a progress list
// (changeItems), without a log.
const TODO_DIR = path.join(DIR, 'todo');
function todoFile(id) {
  if (typeof id !== 'string' || !/^[\w-]{1,80}$/.test(id)) throw new Error('No such session');
  return path.join(TODO_DIR, `${id}.json`);
}
Object.assign(handlers, {
  todo(c, { nativeSessionId, claudeSessionId }) { return { items: readJson(todoFile(nativeSessionId || claudeSessionId), null)?.items ?? [] }; },
  todoEdit(c, { nativeSessionId, claudeSessionId, ...cmd }) {
    const id = nativeSessionId || claudeSessionId;
    const file = todoFile(id), list = readJson(file, null) || { items: [], next: 1 };
    changeItems(list, cmd, () => {}, 'A to-do list');
    fs.mkdirSync(TODO_DIR, { recursive: true });
    writeJson(file, list);
    partial('', { op: 'todo', nativeSessionId: id, list: { items: list.items } });
    return { items: list.items };
  },
});

// ---- where a session works: the git worktree and branch shown beside its title ----
// The folder the session started in, until the session says otherwise through the irowell:workplace skill
// (skills/workplace/workplace.mjs → `workplaceCli`), kept per Claude session (workplace/<id>.json) like a
// progress list. The branch is always read from git, so a checkout shows without the session saying so.
// What keeps it current is a PostToolUse hook (see run()): a file written, or a shell left, in another
// worktree than the one shown makes the session be asked whether it works there now, once per worktree
// and turn.
const WORKPLACE_DIR = path.join(DIR, 'workplace');
const WORKPLACE_SCRIPT = SKILLS_DIR && path.join(SKILLS_DIR, 'workplace', 'workplace.mjs');
function workplaceFile(id) {
  if (typeof id !== 'string' || !/^[\w-]{1,80}$/.test(id)) throw new Error('No such session');
  return path.join(WORKPLACE_DIR, `${id}.json`);
}
const gitCache = new Map(); // dir -> { at, place }
// The git working tree `dir` is in: { root, branch } (branch: the short commit when detached), or null.
// Asked again after 15 s off the event loop (the status line asks after every turn and on every poll, and a
// git on a slow disk or a network mount held up every session meanwhile): the last answer stands until then.
// Only a folder's first ask waits for git.
function gitPlace(dir) {
  const hit = gitCache.get(dir);
  if (hit && (Date.now() - hit.at < 15000 || hit.asking)) return hit.place;
  if (hit) {
    hit.asking = true;
    const git = (...args) => new Promise((ok, no) => execFile('git', args, { cwd: dir, timeout: 3000 }, (e, out) => (e ? no(e) : ok(String(out).trim()))));
    (async () => {
      let place = null;
      try {
        const root = await git('rev-parse', '--show-toplevel');
        let branch = await git('branch', '--show-current');
        if (!branch) try { branch = await git('rev-parse', '--short', 'HEAD'); } catch {}
        place = { root: await fs.promises.realpath(root), branch: branch || null };
      } catch {}
      gitCache.set(dir, { at: Date.now(), place });
    })();
    return hit.place;
  }
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).toString().trim();
  let place = null;
  try {
    const root = git('rev-parse', '--show-toplevel');
    let branch = git('branch', '--show-current');
    if (!branch) try { branch = git('rev-parse', '--short', 'HEAD'); } catch {}
    place = { root: fs.realpathSync(root), branch: branch || null };
  } catch {}
  gitCache.set(dir, { at: Date.now(), place });
  return place;
}
// What the title shows: { root, branch, other (not the session folder's own checkout), set (by the session) }.
function workplace(s) {
  let set = null;
  const id = nativeOf(s);
  try { set = id && readJson(workplaceFile(id), null); } catch {}
  const at = (set && fs.existsSync(set.dir) && gitPlace(set.dir)) || gitPlace(s.cwd);
  if (!at) return null;
  return { ...at, other: at.root !== gitPlace(s.cwd)?.root, set: !!set && at.root === set.dir };
}
// The PostToolUse hook: where the tool ran, when that is another worktree than the one shown.
const WRITES = { Edit: 'file_path', Write: 'file_path', MultiEdit: 'file_path', NotebookEdit: 'notebook_path' };
function workplaceCheck(s, input) {
  try {
    if (!WORKPLACE_SCRIPT || input.agent_id) return {}; // (a subagent's own work, e.g. in a worktree of its own)
    const ti = input.tool_input || {};
    let dir;
    if (WRITES[input.tool_name]) dir = ti[WRITES[input.tool_name]] && path.dirname(path.resolve(input.cwd || s.cwd, ti[WRITES[input.tool_name]]));
    else if (input.tool_name === 'Bash') {
      dir = input.cwd; // where the shell is now
      // a checkout, a new worktree: the branch beside the title follows at once
      if (/\bgit\b.*\b(checkout|switch|worktree)\b/.test(ti.command || '')) gitCache.clear(); // (the page asks again for the branch)
    } else if (input.tool_name === 'EnterWorktree' || input.tool_name === 'ExitWorktree') { gitCache.clear(); dir = input.tool_response?.worktreePath || input.cwd; }
    const at = dir && fs.existsSync(dir) && gitPlace(dir);
    const shown = at && workplace(s);
    if (!at || !shown || at.root === shown.root) return {};
    s.workplaceAsked ||= new Set();
    if (s.workplaceAsked.has(at.root)) return {};
    s.workplaceAsked.add(at.root);
    const text = `This ran in the git worktree ${at.root}${at.branch ? ` (branch ${at.branch})` : ''}, but the user's screen shows this session working in ${shown.root}${shown.branch ? ` (branch ${shown.branch})` : ''} (the irowell:workplace skill). `
      + `If this session now mainly works there, run: node ${WORKPLACE_SCRIPT} set ${at.root}\nIf it was a one-off, carry on.`;
    return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: text } };
  } catch (e) {
    log(`[${s.id}] workplace`, e.message);
    return {};
  }
}
const workplaceText = (w) => (w ? `The title shows: ${w.root}${w.branch ? ` · branch ${w.branch}` : ''}${w.set ? '' : ' (the folder this session started in)'}` : 'Not in a git working tree: the title shows no worktree or branch.');
Object.assign(handlers, {
  // The session's own script: `show`, `set` (a directory in the worktree it works in now), `reset`.
  workplaceCli(c, { session, op, dir }) {
    const file = workplaceFile(session);
    // (the live copy first: a detached one stays listed, before the copy its reattach made)
    const same = (x) => nativeOf(x) === session;
    const s = [...sessions.values()].find((x) => same(x) && alive(x)) ?? [...sessions.values()].find(same);
    if (op === 'set') {
      if (typeof dir !== 'string' || !fs.existsSync(dir)) throw new Error(`No such directory: ${dir}`);
      gitCache.clear();
      const at = gitPlace(dir);
      if (!at) throw new Error(`Not in a git working tree: ${dir}`);
      fs.mkdirSync(WORKPLACE_DIR, { recursive: true });
      writeJson(file, { dir: at.root, at: Date.now() });
    } else if (op === 'reset') fs.rmSync(file, { force: true });
    else if (op !== 'show') throw new Error(`Unknown command: ${op}`);
    if (!s) return { text: op === 'show' ? 'This session is not one of this IroWell daemon\'s.' : 'Saved.' };
    s.workplaceAsked?.clear();
    return { text: workplaceText(workplace(s)) };
  },
});

// ---- forward mode (./forward.mjs): a session's conversation goes on in a Slack thread, on this daemon's connection ----
const slackHooks = {};
const slackLink = createSlackLink({ DIR, log, retiring: () => !!retiring || exiting, hooks: slackHooks });
Object.assign(handlers, slackLink.handlers);
{ // (only from a client that passes on no settings a server reports: see reach)
  const set = handlers.slackConfigSet;
  handlers.slackConfigSet = (c, args) => { if (!reach.get(c)?.asks) throw new Error(OLD_CLIENT); return set(c, args); };
}
const fwd = createForward({ DIR, log, events, call, partial, retiring: () => !!retiring || exiting, link: slackLink });
taps.push(fwd.tap);
Object.assign(handlers, fwd.handlers);
Object.assign(slackHooks, { wants: fwd.wants, heard: fwd.heard, clicked: fwd.clicked, changed: fwd.changed });

function onClient(c) {
  clients.add(c);
  const drop = () => { subscribers.delete(c); clients.delete(c); reach.delete(c); };
  c.on('close', drop);
  c.on('error', drop);
  c.setEncoding('utf8');
  whenReady.then(() => serve(c)); // (unread data waits in the socket meanwhile)
}
// A client that has taken nothing of what waits for it for STALL_MS is gone (a laptop asleep behind an ssh
// that hasn't noticed yet): it is dropped, so its backlog doesn't grow in memory and hold up the shells.
// A live one reconnects and syncs. Only no progress at all counts, so a slow link is never cut.
const STALL_MS = Number(process.env.IRO_STALL_MS) || 60_000;
setInterval(() => {
  const now = Date.now();
  for (const c of clients) {
    const sent = c.bytesWritten - c.writableLength; // grows as writes complete
    if (!c.writableLength || sent !== c.sentMark) { c.sentMark = sent; c.sentAt = now; continue; }
    if (now - c.sentAt > STALL_MS) { log(`a client took nothing for ${STALL_MS / 1000} s (${c.writableLength} bytes waiting): dropped`); c.destroy(); }
  }
}, 5000).unref();
// Commands between client.mjs and daemons only: the page can't send these (client.mjs forwards the
// page only what `hello` lists).
const INTERNAL = new Set(['sync', 'ping', 'retire', 'adopt', 'adopted', 'usageDump', 'usageMerge', 'costDump', 'reach', 'portRequest', 'portReply', 'portsBusy', 'peersCli', 'peersReply', 'sessionFetch', 'uiPrompt', 'progressCli', 'workplaceCli', 'testAsk', 'testEmit', 'slackConfig', 'slackConfigSet']);
function serve(c) {
  if (c.destroyed) return;
  reply(c, { type: 'hello', boot: BOOT, seq, pid: process.pid, host: os.hostname(), code: code(), home: os.homedir(), dir: DIR, sdk: SDK, auth: AUTH, user: USER_NAME, release: RELEASE,
    engines: core.ids(), protocol: PROTOCOL,
    usageSync: true, // (a client from before 2026-10-18 carries usage only to a daemon that says this)
    usageEngines: [...usages.keys()], // (whose usage it can be asked for: an older daemon answers with Claude's, whoever is asked about)
    peerReader: 'transcripts', // (its reader for another server reads the transcripts only: a client asks no older daemon to read)
    commands: Object.keys(handlers).filter((n) => !INTERNAL.has(n)) });
  c.on('data', lines((l) => {
    let cmd;
    try { cmd = JSON.parse(l); } catch (e) { log('bad command', l.slice(0, 200), e); return; }
    if (Object.hasOwn(handlers, cmd.type)) dispatch(c, cmd);
    else if (cmd.id != null) reply(c, { type: 'reply', id: cmd.id, error: `The server doesn't know "${cmd.type}": click Update server in the UI` });
  }));
}

// Newest SDK, checked at start and every 6 hours (quietly skipped when offline). Asked of npm, from this
// release's folder: the registry Update server installs from (a mirror in ~/.npmrc can lag behind
// registry.npmjs.org, and a version it doesn't have yet would keep the button up after every update).
async function checkSdk() {
  try {
    let pkg;
    if (process.env.IRO_TEST_SDK_LATEST) pkg = { version: process.env.IRO_TEST_SDK_LATEST }; // tests: no network
    else {
      const out = await new Promise((resolve, reject) => execFile('npm', ['view', '@anthropic-ai/claude-agent-sdk@latest', 'version', 'claudeCodeVersion', '--json'],
        { cwd: path.dirname(fileURLToPath(import.meta.url)), timeout: 60000 }, (e, stdout) => (e ? reject(e) : resolve(stdout))));
      const v = JSON.parse(out);
      pkg = typeof v === 'string' ? { version: v } : v; // (just the version when the other field is missing)
      if (!pkg?.version) return;
    }
    if (pkg.version === SDK.latest) return;
    Object.assign(SDK, { latest: pkg.version, latestCc: pkg.claudeCodeVersion || null });
    partial('', { op: 'sdk', sdk: SDK });
  } catch {}
}
setTimeout(checkSdk, 3000);
checkAuth();
setInterval(checkSdk, 6 * 3600 * 1000).unref?.();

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
  try { migrate.records(DIR); } catch (e) { log('cannot read the sessions of before', e); }
  core.dormant();
  ready();
  for (const l of links) l.sock.write(line({ type: 'adopted' }));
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
  fs.rmSync(retiring?.sock || SOCK, { force: true });
  releaseLock(); // the next daemon may start while this one closes its sessions
  releaseHost(); // (on another machine too)
  for (const c of clients) c.write(line({ type: 'shutdown' }));
  for (const l of links) l.request({ type: 'shutdown' }); // a daemon still finishing sessions of an older release
  await Promise.race([core.stop(), new Promise((r) => setTimeout(r, 10000))]);
  await Promise.all([...stopping]); // what they left running is stopped (GRACE_MS at most)
  setTimeout(() => process.exit(0), 200); // (lets the last writes go out)
}
handlers.shutdown = () => {
  const n = liveOwn().length + [...remote.values()].filter((r) => !r.closed).length;
  setImmediate(() => stopDaemon('asked to stop')); // after the reply
  return { sessions: n };
};

// An unused daemon exits after IRO_IDLE_HOURS (72 by default; 0 = never). Unused means no client
// attached and nothing going on: no turn, question waiting for approval, queued message, background
// task or process, btw answer, or job in a shell.
const IDLE_MS = Number(process.env.IRO_IDLE_HOURS ?? 72) * 3600e3;
let lastActive = Date.now();
// Whether a shell runs something (a training run started there): its shell process has a child, which one
// at its prompt has not. What a prompt keeps running beside the shell doesn't count: powerlevel10k's
// gitstatusd, and the shell's own workers (zsh-async, say, a zsh under the zsh). Asked of /proc on Linux,
// else of pgrep (a Mac); only when nothing else is going on.
const PROMPT_HELPER = /^-?(gitstatusd.*|zsh|bash|fish|sh|dash)$/;
function shellJobs() {
  const pids = [...shells.values()].filter((t) => t.exited == null && t.pid != null).map((t) => t.pid);
  if (!pids.length) return false;
  const job = (name) => !PROMPT_HELPER.test(path.basename(name.trim()));
  // Something in the terminal's foreground that isn't the shell (its process group is not the shell's): a job,
  // whatever runs it (`bash train.sh` is a bash under the shell, as a prompt's worker is).
  const ahead = ({ pgrp, tpgid }) => tpgid > 0 && tpgid !== pgrp;
  if (HAS_PROC) {
    if (pids.some((p) => { const st = procStat(p); return st && ahead(st); })) return true;
    const shellPids = new Set(pids);
    const comm = (d) => { try { return fs.readFileSync(`/proc/${d}/comm`, 'utf8'); } catch { return ''; } };
    try { return fs.readdirSync('/proc').some((d) => /^\d+$/.test(d) && shellPids.has(procStat(d)?.ppid) && job(comm(d))); } catch { return false; }
  }
  try {
    const fg = execFileSync('ps', ['-o', 'pgid=,tpgid=', '-p', pids.join(',')], { encoding: 'utf8', timeout: 3000 });
    if (fg.split('\n').some((l) => { const [pgrp, tpgid] = l.trim().split(/\s+/).map(Number); return ahead({ pgrp, tpgid }); })) return true;
  } catch {}
  // (`pgrep -l`: "pid name" a line; it exits 1 for none)
  try { return execFileSync('pgrep', ['-l', '-P', pids.join(',')], { encoding: 'utf8', timeout: 3000 }).split('\n').some((l) => l.trim() && job(l.trim().replace(/^\d+\s+/, ''))); } catch { return false; }
}
function idleCheck() {
  if (exiting) return;
  if (clients.size || links.size || retiring || moving.size || btwBusy() || liveOwn().some(busy) || shellJobs()) { lastActive = Date.now(); return; }
  if (Date.now() - lastActive >= IDLE_MS) stopDaemon(`idle for ${+(IDLE_MS / 3600e3).toFixed(3)} h`);
}
if (IDLE_MS > 0) setInterval(idleCheck, Math.max(1000, Math.min(10 * 60e3, IDLE_MS / 4)));

// ---- the event log stays as big as the live sessions ----
// A session whose CLI is gone keeps only what draws its sidebar row: its 'created' (turned into a
// detached row that reads its conversation from the transcript when opened, as after a restart),
// title changes, its last state and 'closed'. A row superseded by a reattach (same conversation,
// newer sid) or archived goes entirely. Only deletes, never reorders: a client's `since` stays valid.
// Clients that synced earlier keep what they have; client.mjs trims its cache from 'compact'.
const COMPACT_MS = Number(process.env.IRO_COMPACT_MS) || 60_000;
// (a conversation, by its engine and the engine's id for it)
const keyOf = (x) => (x?.engine && x.nativeSessionId ? `${x.engine}:${x.nativeSessionId}` : null);
function compactEvents() {
  const info = new Map(); // sid -> { created, cid, archived, state }
  for (const e of events) {
    const x = info.get(e.sid) || info.set(e.sid, {}).get(e.sid);
    if (e.kind === 'created') x.created = e;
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
    if (!sid || alive(sessions.get(sid)) || remote.has(sid) || moving.has(sid)) continue;
    const row = sessions.get(sid);
    const cid = keyOf(row) || x.cid;
    // (no 'created' left: an earlier pass dropped the row, and this came in after, e.g. its CLI's end)
    if (!x.created || x.archived || (cid && newest.get(cid) !== x.created.seq)) drop.add(sid);
    else stub.set(sid, x.state); // again for one trimmed before: what came in since goes too
  }
  // A row that goes takes its session with it, once its CLI has ended (until then a resume waits on its
  // `done`; the end is an event of that row, so a later pass gets here again). Its shells were moved to the
  // row of the reattach, or closed by the archive. A command for its sid then finds no such session.
  for (const sid of drop) if (sessions.get(sid)?.state === 'ended') sessions.delete(sid);
  if (!drop.size && !stub.size) return;
  const removed = [], replaced = [];
  const keep = events.filter((e) => {
    const ok = drop.has(e.sid) ? false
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
  const l = line({ type: 'compact', removed, replaced });
  for (const c of subscribers) c.write(l);
}
setInterval(compactEvents, COMPACT_MS);

// ---- local machines (config.json; client.mjs --local writes these defaults, a host has none) ----
// A laptop sleeps, shuts down daily and has little memory to spare:
//   detachIdleMinutes: 60   a session quiet for that long is detached (its CLI, ~400 MB, exits;
//                           sending a message reattaches it); 0 = never
//   keepAwake: true         macOS: no idle sleep while a session is busy (caffeinate -i; closing
//                           the lid still sleeps)
// Read on every use, so an edit applies without a restart.
const CONFIG_FILE = path.join(DIR, 'config.json');
// A file that is there but doesn't parse (a stray comma, a save half done) keeps the last good settings.
let goodConfig = null, badConfig = '';
function config() {
  let own = {};
  try {
    own = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    if (!own || typeof own !== 'object' || Array.isArray(own)) throw new Error('not an object');
    goodConfig = own; badConfig = '';
  } catch (e) {
    if (e.code !== 'ENOENT') {
      if (badConfig !== e.message) log(`cannot read ${CONFIG_FILE} (${e.message}): using ${goodConfig ? 'the last good settings' : 'the defaults'}`);
      badConfig = e.message;
      own = goodConfig || {};
    }
  }
  return { detachIdleMinutes: 0, keepAwake: false, ...own };
}
setInterval(() => {
  const min = Number(config().detachIdleMinutes) || 0;
  if (min <= 0 || retiring) return;
  for (const s of liveOwn()) {
    if (!quiet(s) || Date.now() - Math.max(s.lastMsgAt || 0, s.created) < min * 60e3) continue;
    // Not one forwarded to Slack (an answer there may be hours off).
    if (fwd.has(nativeOf(s))) continue;
    log(`[${s.id}] quiet for ${min} min: detached`);
    Promise.resolve(handlers.close(null, { sid: s.id })).catch((e) => log(`[${s.id}] idle detach failed`, e));
  }
}, Number(process.env.IRO_IDLE_CHECK_MS) || 10e3); // (tests look more often)
let awake = null; // the caffeinate process while one is wanted
setInterval(() => {
  const want = process.platform === 'darwin' && !!config().keepAwake && (liveOwn().some(busy) || btwBusy());
  if (want && !awake) {
    const p = spawn('caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' }); // -w: it ends with this daemon
    p.on('error', () => {});
    p.on('exit', () => { if (awake === p) awake = null; });
    awake = p;
  } else if (!want && awake) {
    awake.kill();
    awake = null;
  }
}, Number(process.env.IRO_AWAKE_CHECK_MS) || 5000); // (tests look more often)

// Who owns the main socket: daemon.lock holds that daemon's pid. Two daemons started at once (two
// attaches after a reboot left a dead socket behind) both find nothing listening; without the lock the
// second would remove the first one's fresh socket, and the first would run on unreachable. A lock is
// stale when its daemon is gone, or when it never got listening (30 s: a pid can be reused).
const LOCK = path.join(DIR, 'daemon.lock');
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
function takeLock() {
  for (let i = 0; i < 3; i++) {
    try { fs.writeFileSync(LOCK, String(process.pid), { flag: 'wx' }); return true; } catch (e) { if (e.code !== 'EEXIST') throw e; }
    let pid, age;
    try { pid = Number(fs.readFileSync(LOCK, 'utf8')); age = Date.now() - fs.statSync(LOCK).mtimeMs; } catch { continue; }
    if (pid && pidAlive(pid) && age < 30e3) return false;
    // Stale: moved aside, then checked. If what moved was not that stale lock, another daemon took
    // the lock in between: it goes back, and that daemon starts.
    const aside = `${LOCK}.${process.pid}`;
    try { fs.renameSync(LOCK, aside); } catch { continue; }
    if (Number(fs.readFileSync(aside, 'utf8')) !== pid) { try { fs.renameSync(aside, LOCK); } catch {} return false; }
    fs.rmSync(aside, { force: true });
  }
  return false;
}
function releaseLock() {
  try { if (Number(fs.readFileSync(LOCK, 'utf8')) === process.pid) fs.rmSync(LOCK); } catch {}
}
process.on('exit', releaseLock);

// ---- one folder, one machine ----
// Several machines can share this folder (a home on NFS, as on a lab's machines), but a daemon serves it
// from one of them: its socket can't be reached from another, its lock's pid means nothing there, and a
// second daemon on another machine would take the first one's socket and delete the releases it runs. So
// the daemon serving the folder says where it runs (daemon.host, rewritten every 20 s while it serves),
// and one started on another machine while that is fresh leaves (attach.mjs tells the client where it runs).
const HOST_FILE = path.join(DIR, 'daemon.host');
const HOST_FRESH_MS = 120e3; // (NFS may show another machine's write up to a minute late)
function hostElsewhere() {
  try {
    const { host, pid } = JSON.parse(fs.readFileSync(HOST_FILE, 'utf8'));
    if (!host || host === os.hostname() || Date.now() - fs.statSync(HOST_FILE).mtimeMs >= HOST_FRESH_MS) return '';
    // (or this machine under its earlier name: a laptop's changes with the network it is on)
    const here = pidAlive(pid) && /daemon\.mjs/.test(execFileSync('ps', ['-o', 'args=', '-p', String(pid)], { stdio: ['ignore', 'pipe', 'ignore'] }).toString());
    return here ? '' : host;
  } catch { return ''; }
}
function claimHost() {
  if (retiring || exiting) return; // (a retiring daemon's successor claims it)
  try { fs.writeFileSync(HOST_FILE, JSON.stringify({ host: os.hostname(), pid: process.pid }) + '\n'); } catch {}
}
function releaseHost() {
  try { const h = JSON.parse(fs.readFileSync(HOST_FILE, 'utf8')); if (h.host === os.hostname() && h.pid === process.pid) fs.rmSync(HOST_FILE); } catch {}
}
process.on('exit', releaseHost);

// Whether a daemon listens on socket `p`.
const listening = (p) => new Promise((resolve) => {
  const c = net.connect(p);
  c.once('connect', () => { c.destroy(); resolve(true); });
  c.once('error', () => resolve(false));
});

// The page's commands for conversations are the core's. One that names neither a session nor an engine (a script's, say)
// is for the default engine (Settings → General).
const defaultEngine = () => (core.has(settings.defaultEngine) ? settings.defaultEngine : core.ids()[0]);
for (const [type, handle] of Object.entries(core.handlers)) {
  handlers[type] = (c, args) => {
    const s = sessions.get(args.sid);
    if (s && args.engine && args.engine !== s.engine) throw new Error('The conversation engine cannot be changed');
    return handle(c, s || args.engine ? args : { ...args, engine: defaultEngine() });
  };
}

let server;
const probe = net.connect(SOCK);
probe.on('connect', () => { log('daemon already running'); process.exit(0); });
probe.on('error', async () => {
  fs.mkdirSync(DIR, { recursive: true });
  const elsewhere = hostElsewhere();
  if (elsewhere) { log(`IroWell runs on ${elsewhere}, which shares ${DIR} with this machine: not starting here`); process.exit(1); }
  // Started to take over from a retiring daemon (an update), this one first checks that its Claude Code
  // runs: with one that doesn't, every session it took would fail at once, so it leaves them where they
  // are. (The retiring daemon asked the same before it retired, unless it is older than that question.)
  // A socket left by a daemon that died is no one to take over from.
  const retiringSocks = fs.readdirSync(DIR).filter((f) => /^old-[0-9a-f]{8}\.sock$/.test(f)).map((f) => path.join(DIR, f));
  if ((await Promise.all(retiringSocks.map(listening))).some(Boolean)) {
    const needsClaude = process.env.IRO_TAKEOVER_ENGINES == null ? !!CLAUDE_BIN : process.env.IRO_TAKEOVER_ENGINES.split(',').includes('claude');
    const why = needsClaude ? (await checkCli()).why : '';
    if (why) { log('not taking over the sessions:', why); process.exit(1); }
  }
  if (!takeLock()) { log('another daemon is starting'); process.exit(0); }
  fs.rmSync(SOCK, { force: true }); // left by a daemon that died (we hold the lock: nobody else listens there)
  server = net.createServer(onClient);
  server.on('error', (e) => { log('cannot listen on', SOCK, e.message); process.exit(1); });
  server.listen(SOCK, () => {
    fs.chmodSync(SOCK, 0o600);
    log('daemon listening on', SOCK, 'pid', process.pid);
    claimHost();
    setInterval(claimHost, 20e3);
    startedUp = true; // (from here an uncaught error is only logged)
    start().catch((e) => { log('start failed', e); ready(); });
  });
});
