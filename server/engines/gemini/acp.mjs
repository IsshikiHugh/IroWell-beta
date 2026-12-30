// The wire boundary for Antigravity CLI (`agy`): discovering the binary, running one-shot CLI subcommands
// (login, logout, usage, models, conversations clean), and talking Agent Client Protocol (ACP, JSON-RPC 2.0
// over stdio) to `agy acp`. Stderr is never forwarded to the browser.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { later, lines } from '../../shared.mjs';

// Strip Antigravity session env vars from child processes so an `agy` run from inside another Antigravity session
// never binds to that outer session.
const cleanEnv = (extra = {}) => {
  const env = { ...process.env, ...extra };
  for (const k of ['ANTIGRAVITY_CONVERSATION_ID', 'ANTIGRAVITY_ROOT_CONVERSATION_ID', 'ANTIGRAVITY_TRAJECTORY_ID', 'ANTIGRAVITY_SOURCE_METADATA']) delete env[k];
  return env;
};

const run = (cmd, args, options = {}) => new Promise((resolve, reject) => execFile(cmd, args, { timeout: 30000, maxBuffer: 4 << 20, env: cleanEnv(), ...options },
  (e, out, err) => (e ? reject(Object.assign(new Error(String(err || out || e.message).trim()), { code: e.code, stdout: String(out || ''), stderr: String(err || '') })) : resolve(String(out || '')))));

// Discovers `agy` on this host: IRO_TEST_GEMINI_BIN (for tests), else PATH, ~/.local/bin, or ~/.gemini/antigravity-cli/bin.
// IRO_NO_LOCAL_GEMINI=1 disables local discovery (for tests).
export function geminiInstallation() {
  let localVersion = '';
  function local() {
    if (process.env.IRO_NO_LOCAL_GEMINI === '1') return null;
    const name = process.platform === 'win32' ? 'agy.exe' : 'agy';
    const dirs = [...(process.env.PATH || '').split(path.delimiter).filter(Boolean),
      path.join(os.homedir(), '.local', 'bin'), path.join(os.homedir(), '.gemini', 'antigravity-cli', 'bin')];
    for (const d of dirs) {
      const f = path.join(d, name);
      try { fs.accessSync(f, fs.constants.X_OK); if (fs.statSync(f).isFile()) return f; } catch {}
    }
    return null;
  }
  const source = () => (process.env.IRO_TEST_GEMINI_BIN ? 'test' : local() ? 'local' : null);
  const command = () => {
    if (process.env.IRO_TEST_GEMINI_BIN) return { cmd: process.execPath, args: [process.env.IRO_TEST_GEMINI_BIN] };
    const own = local();
    if (own) return { cmd: own, args: [] };
    throw new Error('Antigravity CLI (agy) is not installed on this host');
  };
  const status = () => {
    const from = source(), p = from === 'test' ? process.env.IRO_TEST_GEMINI_BIN : local();
    return { installed: !!from, version: localVersion || '', path: p || null, source: from };
  };
  async function check() {
    const { cmd, args } = command();
    const out = (await run(cmd, [...args, '--version'], { timeout: 15000 })).trim();
    const v = out.split(/\s+/).pop() || out;
    if (!v) throw new Error('Antigravity CLI (agy) returned no version');
    localVersion = v;
    return v;
  }
  async function cli(subArgs, options = {}) {
    const { cmd, args } = command();
    return run(cmd, [...args, ...subArgs], options);
  }
  function spawnCli(subArgs, options = {}) {
    const { cmd, args } = command();
    return spawn(cmd, [...args, ...subArgs], { stdio: ['pipe', 'pipe', 'pipe'], env: cleanEnv(options.env), ...options });
  }
  return { command, status, check, cli, spawnCli };
}

// One long-lived `agy acp` JSON-RPC 2.0 stdio server shared across this daemon's Gemini sessions.
export class GeminiAcp extends EventEmitter {
  constructor(installation) {
    super();
    this.installation = installation;
    this.pending = new Map();
    this.nextId = 1;
    this.info = null;
    this.capabilities = null;
    this.authMethods = [];
  }
  start() {
    if (this.starting) return this.starting;
    this.starting = this.open().catch((e) => { this.starting = null; throw e; });
    return this.starting;
  }
  async open() {
    await this.installation.check();
    const { cmd, args } = this.installation.command();
    const proc = this.proc = spawn(cmd, [...args, 'acp', '--disable-telemetry'], { stdio: ['pipe', 'pipe', 'pipe'], env: cleanEnv() });
    const killOnExit = () => { try { proc.kill(); } catch {} };
    process.once('exit', killOnExit);
    proc.once('close', () => process.off('exit', killOnExit));
    proc.stdout.setEncoding('utf8');
    proc.stderr.resume();
    proc.stdin.on('error', () => {});
    proc.stdout.on('data', lines((line) => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.method) this.emit(msg.id == null ? 'notification' : 'request', msg);
      else if (msg.id != null) {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (p.timer) clearTimeout(p.timer);
        if (msg.error) p.reject(Object.assign(new Error(`Gemini ${p.method}: ${msg.error.message || 'failed'}`), { code: msg.error.code, data: msg.error.data }));
        else p.resolve(msg.result);
      }
    }));
    let ended = false;
    const end = (why) => {
      if (ended) return;
      ended = true;
      for (const p of this.pending.values()) { if (p.timer) clearTimeout(p.timer); p.reject(new Error(why)); }
      this.pending.clear();
      if (this.proc === proc) { this.proc = null; this.starting = null; }
      this.emit('exit', why);
    };
    proc.on('error', (e) => end(e.message));
    proc.on('exit', (code, signal) => end(`Gemini ACP stopped (${signal || code})`));
    this.done = new Promise((resolve) => proc.once('close', resolve));
    try {
      const r = await this.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'irowell', version: '0.0.2' },
      });
      this.info = r?.agentInfo || null;
      this.capabilities = r?.agentCapabilities || null;
      this.authMethods = r?.authMethods || [];
    } catch (e) { await this.stop(); throw e; }
  }
  write(msg) {
    if (!this.proc || this.proc.stdin.destroyed) throw new Error('Gemini ACP is not connected');
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  }
  // `timeout = 0` disables the request timer (used for `session/prompt`, which stays open for the whole turn).
  request(method, params = {}, timeout = 30000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = timeout > 0 ? later(`gemini ${method}`, timeout, () => {
        this.pending.delete(id);
        reject(new Error(`Gemini ${method} did not answer`));
      }) : null;
      this.pending.set(id, { resolve, reject, timer, method });
      try { this.write({ id, method, params }); } catch (e) { if (timer) clearTimeout(timer); this.pending.delete(id); reject(e); }
    });
  }
  async call(method, params, timeout) { await this.start(); return this.request(method, params, timeout); }
  notify(method, params = {}) { this.write({ method, params }); }
  answer(id, result) { this.write({ id, result }); }
  reject(id, message, code = -32601) { this.write({ id, error: { code, message } }); }
  async stop() {
    if (!this.proc) return;
    const proc = this.proc;
    try { proc.stdin.end(); } catch {}
    const timer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} }, 2000);
    await this.done;
    clearTimeout(timer);
  }
}
