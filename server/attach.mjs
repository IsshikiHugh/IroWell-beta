// Bridge stdin/stdout <-> the daemon's Unix socket. Run over ssh by the client;
// starts the daemon (detached, so it outlives the ssh session) if needed. With --no-start (to stop
// the daemon) it exits with status 3 when none runs.
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DIR = process.env.IRO_DIR || process.env.IRO_ROOT || path.join(os.homedir(), '.iro-coding'); // (IRO_ROOT: client/root.mjs)
const SOCK = path.join(DIR, 'daemon.sock');
// Only this user enters the state folder (as shared.mjs's privateDir: this file runs without the rest of server/).
try { fs.mkdirSync(DIR, { recursive: true, mode: 0o700 }); if ((fs.statSync(DIR).mode & 0o077) !== 0) fs.chmodSync(DIR, 0o700); } catch {}
// A host runs the release `current` points to (installed by client/client.mjs); a checkout runs
// the daemon next to this file. The real path, so `ps` shows which release a daemon runs.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const CURRENT = path.join(HERE, 'current', 'daemon.mjs');
const DAEMON = fs.existsSync(CURRENT) ? fs.realpathSync(CURRENT) : path.join(HERE, 'daemon.mjs');
const NO_START = process.argv.includes('--no-start');
// The daemon needs Node 18 or newer (an older one can't parse it): say so instead of a daemon that never
// comes up. (This file itself parses on old Node.) The client shows this line as the connection error.
if (Number(process.versions.node.split('.')[0]) < 18) {
  process.stderr.write(`IroWell needs Node 18 or newer on this host, but ${process.execPath} is ${process.version}: install a newer one, or pass --remote-node /path/to/node\n`);
  process.exit(1);
}

// The machine whose daemon serves this folder, when it is another one sharing it (a home on NFS): its
// daemon can't be reached from here, and one started here would leave (server/daemon.mjs, "one folder,
// one machine"). '' otherwise.
function elsewhere() {
  const file = path.join(DIR, 'daemon.host');
  try {
    const { host } = JSON.parse(fs.readFileSync(file, 'utf8'));
    return host && host !== os.hostname() && Date.now() - fs.statSync(file).mtimeMs < 120e3 ? host : '';
  } catch { return ''; }
}

function startDaemon() {
  fs.mkdirSync(DIR, { recursive: true });
  const out = fs.openSync(path.join(DIR, 'daemon.log'), 'a');
  // detached => setsid(): the daemon survives the ssh hangup.
  spawn(process.execPath, [DAEMON], { detached: true, stdio: ['ignore', out, out], cwd: DIR }).unref();
}

function connect(triesLeft, started) {
  const sock = net.connect(SOCK);
  // Until it connects: no daemon listens yet, so one is started and asked again.
  const retry = (e) => {
    if (NO_START) process.exit(3);
    const host = elsewhere();
    if (host) {
      process.stderr.write(`IroWell already runs on ${host}, which shares ${DIR} with ${os.hostname()}: connect to ${host}, or stop it there first\n`);
      process.exit(1);
    }
    if (triesLeft <= 0) {
      process.stderr.write(`attach: cannot reach daemon (${e.code}); see ${path.join(DIR, 'daemon.log')}\n`);
      process.exit(1);
    }
    if (!started) startDaemon();
    setTimeout(() => connect(triesLeft - 1, true), 25); // (often: a daemon just started listens within a tenth of a second)
  };
  sock.on('error', retry);
  sock.on('connect', () => {
    // Once connected, an error is the daemon going away (ECONNRESET as it exits): this ends as 'close' does,
    // and never starts a daemon (one the user just stopped would start again).
    sock.off('error', retry);
    sock.on('error', () => process.exit(0));
    process.stdin.pipe(sock);
    sock.pipe(process.stdout);
    sock.on('close', () => process.exit(0));
    process.stdin.on('end', () => sock.end());
  });
}

connect(400, false); // (10 s)
