// Claude Code itself: the Agent SDK that runs it, the binary it starts, and its settings files. Shared by the engine
// (./index.mjs) and by what the daemon still asks of Claude Code by itself (whether a release's runs, its settings).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

// The Agent SDK, optional: a machine using only Codex can start the daemon without it.
let sdk, unavailable = '';
try { sdk = await import('@anthropic-ai/claude-agent-sdk'); } catch (e) { unavailable = e.message; }
const requireSdk = () => { if (!sdk) throw new Error(`Claude SDK is unavailable on this host: ${unavailable}`); return sdk; };
const sdkQuery = (...args) => requireSdk().query(...args);
export const listSessions = (...args) => (sdk ? sdk.listSessions(...args) : Promise.resolve([]));
export const getSessionMessages = (...args) => requireSdk().getSessionMessages(...args);
export const renameSession = (...args) => requireSdk().renameSession(...args);
export const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
// The tests' stand-in for Claude Code (test/fakeclaude/claude.mjs): started in place of the real CLI, by every query.
export const FAKE_CLAUDE = process.env.IRO_FAKE_CLAUDE || '';
export const query = FAKE_CLAUDE ? (args) => sdkQuery({ ...args, options: { ...args.options, pathToClaudeCodeExecutable: FAKE_CLAUDE } }) : sdkQuery;

// The Claude Code the SDK starts: the binary of its platform package, looked up as the SDK looks it up (from the SDK's
// own folder; on Linux the glibc build first, or the musl one when Node runs on musl).
export const CLAUDE_BIN = (() => {
  const { platform: p, arch: a } = process;
  const musl = p === 'linux' && process.report?.getReport?.().header?.glibcVersionRuntime === undefined;
  const names = p === 'android' ? [`linux-${a}-android`] : p === 'linux' ? (musl ? [`linux-${a}-musl`, `linux-${a}`] : [`linux-${a}`, `linux-${a}-musl`]) : [`${p}-${a}`];
  try {
    const sdk = createRequire(fs.realpathSync(new URL('../../node_modules/@anthropic-ai/claude-agent-sdk/package.json', import.meta.url)));
    for (const n of names) {
      try { const f = sdk.resolve(`@anthropic-ai/claude-agent-sdk-${n}/claude${p === 'win32' ? '.exe' : ''}`); if (fs.existsSync(f)) return f; } catch {}
    }
  } catch {}
  return '';
})();
// Who is asked about the login, logs in, and adds, removes and signs in to MCP servers (`claude mcp`): that Claude Code
// (the tests' stand-in answers for itself).
export const AUTH_BIN = FAKE_CLAUDE || CLAUDE_BIN;
// Whether that Claude Code runs: '' when it does, else what is wrong. A copy of it can come out damaged with no error
// from cp or npm (on a host whose home is on NFS, 4 MB of one came out as zeros): it then runs as a bare Bun, which
// answers --version with Bun's own version, and every session fails at once with `error: Script not found "stream-json"`.
export function checkCli() {
  if (!CLAUDE_BIN) return Promise.resolve({ why: 'no Claude Code binary in node_modules (@anthropic-ai/claude-agent-sdk-<platform>)' });
  return new Promise((resolve) => execFile(CLAUDE_BIN, ['--version'], { timeout: 60000 }, (e, out, err) => {
    const v = /^(\S+) \(Claude Code\)/m.exec(out);
    if (v) return resolve({ version: v[1] });
    resolve({ why: `Claude Code at ${CLAUDE_BIN} does not run (--version: ${`${out}\n${err}`.trim().split('\n').pop() || e?.message || 'no answer'})` });
  }));
}

// The Agent SDK ships its own Claude Code, which doesn't update itself like the terminal's `claude`: updating the server
// installs the newest SDK (client/main.mjs, install.sh). Whether a newer one is out: { name, version: its Claude Code's },
// or null. Asked of npm from the server's folder: the registry the update installs from (a mirror in ~/.npmrc can lag
// behind registry.npmjs.org, and a version it doesn't have yet would keep the update offered after every update).
// (IRO_TEST_SDK_LATEST: the tests' newest, with no network.)
const SERVER_DIR = fileURLToPath(new URL('../../', import.meta.url));
const later = (a, b) => {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
};
export async function newerSdk() {
  const had = JSON.parse(fs.readFileSync(path.join(SERVER_DIR, 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'package.json'), 'utf8'));
  let pkg = { version: process.env.IRO_TEST_SDK_LATEST };
  if (!pkg.version) {
    const out = await new Promise((resolve, reject) => execFile('npm', ['view', '@anthropic-ai/claude-agent-sdk@latest', 'version', 'claudeCodeVersion', '--json'],
      { cwd: SERVER_DIR, timeout: 60000 }, (e, stdout) => (e ? reject(e) : resolve(stdout))));
    const v = JSON.parse(out);
    pkg = typeof v === 'string' ? { version: v } : v; // (just the version when the other field is missing)
  }
  return pkg?.version && later(pkg.version, had.version) ? { name: 'Claude Code', version: pkg.claudeCodeVersion || pkg.version } : null;
}

// An async-iterable queue: the messages a query reads (streaming input mode).
export function inbox() {
  const q = [];
  let wake = null;
  return {
    push(m) { q.push(m); wake?.(); wake = null; },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        while (q.length) yield q.shift();
        await new Promise((r) => (wake = r));
      }
    },
  };
}
// A CLI started for one question (`args`: what query() takes) and closed after it: `ask(q)` asks it, and with `ms` it
// fails ("no answer in … s") once that has passed. query() itself can throw (no Claude Code to start, say): that fails
// the same way.
export async function oneShot(args, ask, ms) {
  let q, timer;
  try {
    q = query(args);
    if (!ms) return await ask(q);
    return await Promise.race([ask(q), new Promise((_, no) => { timer = setTimeout(() => no(new Error(`no answer in ${ms / 1000} s`)), ms); })]);
  } finally {
    clearTimeout(timer);
    try { q?.close(); } catch {}
  }
}
// One message to the smallest model, with no tools and none of the user's settings.
export const HAIKU_TURN = { model: 'haiku', tools: [], maxTurns: 1, persistSession: false, settingSources: [] };

// ---- its settings files ----
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
// Strongest first: managed > local > project > user.
export const settingFiles = (cwd) => [
  process.platform === 'darwin' ? '/Library/Application Support/ClaudeCode/managed-settings.json' : '/etc/claude-code/managed-settings.json',
  path.join(cwd, '.claude', 'settings.local.json'), path.join(cwd, '.claude', 'settings.json'), path.join(CLAUDE_DIR, 'settings.json'),
];
// A setting as the CLI resolves it: the first of those files that has it (a value `has` accepts).
export function setting(cwd, pick, has = (v) => typeof v === 'string' && v) {
  for (const f of settingFiles(cwd)) {
    const v = pick(readJson(f) || {});
    if (has(v)) return v;
  }
}
// The permission mode its settings start a session in (plan mode is not offered: the default one instead).
export const defaultMode = (cwd) => { const m = setting(cwd, (j) => j?.permissions?.defaultMode); return !m || m === 'plan' ? 'default' : m; };
// Claude Code asks for no thinking text by default (its showThinkingSummaries is off), and the Thinking steps came out
// empty. So the API's summary of the thinking is asked for, unless a settings file turns it off.
export const thinkingArgs = (cwd) => (setting(cwd, (j) => j?.showThinkingSummaries, (v) => typeof v === 'boolean') === false ? {} : { 'thinking-display': 'summarized' });
