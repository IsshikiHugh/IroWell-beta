// ---- this machine's hold on its folder: the lock on the main socket, and the machine that serves the folder ----
// This owns daemon.lock and daemon.host, and lets go of both as the process exits. Given: retiring() and exiting().
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pidAlive } from './util.mjs';

export function createHost({ DIR, retiring, exiting }) {
  // Who owns the main socket: daemon.lock holds that daemon's pid. Two daemons started at once (two
  // attaches after a reboot left a dead socket behind) both find nothing listening; without the lock the
  // second would remove the first one's fresh socket, and the first would run on unreachable. A lock is
  // stale when its daemon is gone, or when it never got listening (30 s: a pid can be reused).
  const LOCK = path.join(DIR, 'daemon.lock');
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
    if (retiring() || exiting()) return; // (a retiring daemon's successor claims it)
    try { fs.writeFileSync(HOST_FILE, JSON.stringify({ host: os.hostname(), pid: process.pid }) + '\n'); } catch {}
  }
  function releaseHost() {
    try { const h = JSON.parse(fs.readFileSync(HOST_FILE, 'utf8')); if (h.host === os.hostname() && h.pid === process.pid) fs.rmSync(HOST_FILE); } catch {}
  }
  process.on('exit', releaseHost);

  return { takeLock, releaseLock, elsewhere: hostElsewhere, claim: claimHost, release: releaseHost };
}
