// Running programs for the client: a command (run), the packages of a folder (ensurePackages), and what goes to a host
// over ssh: ssh's options for each kind of connection, and a folder copied there (tarTo). Plain helpers; the only state
// kept is the npm installs under way.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { onHost } from './root.mjs';

// A host that doesn't answer, or a link that dies quietly (e.g. during an install's npm run), ends the
// command instead of leaving it waiting for hours. A RemoteCommand of ~/.ssh/config (e.g. one that attaches
// tmux) would make ssh refuse our command, and its LocalCommand would run on every call: neither is used.
const SSH_BASE = ['-o', 'ConnectTimeout=20', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '-o', 'RemoteCommand=none', '-o', 'PermitLocalCommand=no'];
// The short commands (install, copying a release, stop) set up none of the LocalForward/RemoteForward/DynamicForward
// entries of ~/.ssh/config: they would only clash with the long-lived connection's.
export const SSH_OPTS = ['-o', 'ClearAllForwardings=yes', ...SSH_BASE];
// The long-lived connection to a host (attach.mjs) carries nothing else either, X11 included: ssh doesn't
// exit while a forwarded connection is still open (a TensorBoard tab, a GUI the daemon opened), so when
// attach ended (a daemon update or restart) its ssh stayed up with nothing behind it, and every command
// waited for an answer that never came. Bulk traffic through a forward also queued the commands behind it.
// Nor is it a control master the user's own ssh sessions ride on (ControlMaster auto in ~/.ssh/config): killed
// at an update or a drop, it would take their terminals with it.
export const SSH_ATTACH = ['-o', 'ClearAllForwardings=yes', '-o', 'ForwardX11=no', '-o', 'ControlMaster=no', '-o', 'ControlPath=none', ...SSH_BASE];
// The forwards get an ssh of their own instead (keepForwards), up for as long as the client is connected
// to the host, as with `ssh <host>` in a terminal. A forward that can't be set up (its local port is taken,
// e.g. by a terminal ssh to the same host) is skipped with a warning rather than failing the others.
// It is a control master of its own (-M, with our socket): a port is added to it while it runs (see ./ports.mjs).
// (Not on Windows, whose ssh has no connection sharing: there it only holds the config's forwards.)
export const MUX = process.platform !== 'win32';
export const SSH_FORWARDS = [...(MUX ? ['-M', '-o', 'ControlPersist=no'] : []), '-o', 'ExitOnForwardFailure=no', '-o', 'ForwardX11=no', ...SSH_BASE];
export const NOT_INSTALLED = 86; // exit code of the ssh command when the host has no IroWell yet

// "0.3.284" > "0.3.283" (numeric parts; no pre-releases on this package's latest tag)
const newer = (a, b) => {
  if (!a || !b) return false;
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
};
// The line of a failed command's output that says why: its last one, except after a Node crash, which ends
// with a stack and the version ("Node.js v24.14.0"): there, its Error line ("Error [ERR_MODULE_NOT_FOUND]: …").
function whyLine(out) {
  const ls = String(out).trim().split('\n').map((l) => l.trim()).filter(Boolean);
  const crash = /^Node\.js v\d/.test(ls.at(-1) || '') && ls.findLast((l) => /^\w*Error\b/.test(l));
  return crash || ls.at(-1) || '';
}
// Runs a command; resolves to its output, rejects with the last line of it when it fails.
export function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...opts });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('error', reject);
    // ('close', not 'exit': by then the output has all been read, its last line too)
    p.on('close', (code) => (code === 0 ? resolve(out) : reject(Object.assign(new Error(`${cmd} failed (exit ${code})${out.trim() ? ': ' + whyLine(out) : ''}`), { output: out }))));
  });
}
// Copies the folder `from` into `dir` on a host (in its IroWell folder; `ssh`: the ssh arguments up to the
// host) as a tar stream through ssh. Not scp: its sftp breaks on a host whose login shell prints something
// as it starts ("Received message too long"), and such a host would never get an install or an update.
// Rejects as `run` does, with what both sides said on stderr as its output.
// (COPYFILE_DISABLE, --no-xattrs: a Mac's tar would add ._ files and its extended attributes)
export function tarTo(from, ssh, dir) {
  return new Promise((resolve, reject) => {
    const tar = spawn('tar', ['-c', '-f', '-', ...(process.platform === 'darwin' ? ['--no-xattrs'] : []), '-C', from, '.'], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, COPYFILE_DISABLE: '1' } });
    const remote = spawn('ssh', [...ssh, onHost(`umask 077 && mkdir -p "$IRO_ROOT/${dir}" && tar -x -f - -C "$IRO_ROOT/${dir}"`)], { stdio: ['pipe', 'ignore', 'pipe'] });
    const err = { tar: '', ssh: '' }, codes = {};
    let left = 2;
    const done = (name, code) => {
      codes[name] = code;
      if (name === 'ssh' && tar.exitCode == null) tar.kill(); // (ssh gone: tar would wait on a full pipe)
      if (--left) return;
      // A tar that failed by itself (a file it could not read) leaves the remote one a broken stream:
      // the cause is the local one. A tar stopped by a signal went with ssh.
      const bad = codes.tar != null && codes.tar !== 0 ? 'tar' : codes.ssh !== 0 ? 'ssh' : codes.tar !== 0 ? 'tar' : null;
      if (!bad) return resolve();
      const said = err[bad].trim();
      reject(Object.assign(new Error(`${bad} failed (exit ${codes[bad]})${said ? ': ' + whyLine(said) : ''}`), { output: err.tar + err.ssh }));
    };
    for (const [name, p] of [['tar', tar], ['ssh', remote]]) {
      p.stderr.on('data', (d) => (err[name] += d));
      p.on('error', (e) => { err[name] += `${e.message}\n`; });
      p.on('close', (code) => done(name, code));
    }
    remote.stdin.on('error', () => {}); // (ssh gone: its exit says why)
    tar.stdout.pipe(remote.stdin);
  });
}

// The packages of client/ (the page's Markdown, KaTeX, highlighting and diff libraries) and, for this
// machine, of server/ are installed whenever one that package-lock.json pins is missing or older (a
// newer one is kept: an update installs the newest Agent SDK on top of the pinned one).
const npmRuns = new Map(); // dir -> the npm install running there
export async function ensurePackages(dir, { exit = true } = {}) {
  const lock = JSON.parse(fs.readFileSync(path.join(dir, 'package-lock.json'), 'utf8'));
  const required = Object.keys(lock.packages?.[''].dependencies || {});
  const deps = [...required, ...Object.keys(lock.packages?.[''].optionalDependencies || {})];
  const installed = (name) => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'node_modules', name, 'package.json'), 'utf8')).version; } catch { return null; } };
  const pinned = (d) => lock.packages[`node_modules/${d}`]?.version;
  if (deps.every((d) => installed(d) && !newer(pinned(d), installed(d)))) return;
  // Two at once in one folder (a second click while the first runs) would both write node_modules.
  if (!npmRuns.has(dir)) {
    console.log(`installing the packages of ${path.relative(process.cwd(), dir) || dir} (npm install)…`);
    npmRuns.set(dir, run('npm', ['install', '--no-audit', '--no-fund'], { cwd: dir }).finally(() => npmRuns.delete(dir)));
  }
  try {
    await npmRuns.get(dir);
  } catch (e) {
    const msg = `cannot install the packages of ${dir}: ${e.message}`;
    if (!required.length) { console.error(msg); return; } // optional engines don't prevent the daemon starting
    if (!exit) throw new Error(msg);
    console.error(msg);
    process.exit(1);
  }
}
// Polls `pred` every 200 ms until it holds (true) or `ms` pass (false).
export async function waitFor(pred, ms) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 200))) if (pred()) return true;
  return pred();
}
