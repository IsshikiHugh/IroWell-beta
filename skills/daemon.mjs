// What the irowell skills' scripts share (not a skill: it has no SKILL.md): talking to the IroWell daemon of
// this host, the one that runs the session, which answers what they ask.
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const SOCK = path.join(process.env.IRO_DIR || process.env.IRO_ROOT || path.join(os.homedir(), '.iro-coding'), 'daemon.sock');

export const fail = (text) => { console.error(text); process.exit(1); };

// Sends each of `cmds` (with the ids 1, 2, …) once the daemon has said hello, and calls `onReply(reply, cmd)`
// with each answer as it comes. (`session`: the command is about the session this runs in: it goes with the variables
// of this process's environment by which an engine names its conversation to the commands it runs, as the daemon's
// hello lists them (sessionVars), and the daemon finds the session from those.) Resolves once every one has its answer. With no daemon to ask it fails with
// `unreachable(why)`; it fails too when the daemon closes the connection, or hasn't answered within `ms`.
export function ask(cmds, { unreachable, onReply, ms = 20000, session = false }) {
  return new Promise((resolve) => {
    const sock = net.connect(SOCK);
    sock.setEncoding('utf8');
    // (EPERM, EACCES: a sandbox keeps this command from the daemon's socket, e.g. Codex's read-only one. Not a session without IroWell.)
    sock.on('error', (e) => fail(['EPERM', 'EACCES'].includes(e.code)
      ? `The sandbox this command runs in blocks the IroWell daemon's socket (${e.code}: ${SOCK}). Run the same command again outside the sandbox (ask for the permission to).`
      : unreachable(e.code || e.message)));
    const timer = setTimeout(() => fail('The IroWell daemon did not answer.'), ms);
    let left = cmds.length, buf = '';
    sock.on('data', (d) => {
      buf += d;
      for (let i; (i = buf.indexOf('\n')) >= 0;) {
        let m;
        try { m = JSON.parse(buf.slice(0, i)); } catch {}
        buf = buf.slice(i + 1);
        if (m?.type === 'hello') {
          const env = session ? Object.fromEntries((m.sessionVars || []).filter((k) => process.env[k]).map((k) => [k, process.env[k]])) : null;
          cmds.forEach((cmd, n) => sock.write(JSON.stringify({ ...cmd, ...(env ? { env } : {}), id: n + 1 }) + '\n'));
        }
        else if (m?.type === 'reply' && cmds[m.id - 1]) {
          onReply(m, cmds[m.id - 1]);
          if (--left > 0) continue;
          // (what the daemon does from here on is no error any more)
          clearTimeout(timer);
          sock.removeAllListeners('close').destroy();
          resolve();
          return;
        }
      }
    });
    sock.on('close', () => fail('The IroWell daemon closed the connection.'));
  });
}

// Exits with `status` once what was printed is all out: to a pipe, stdout is written asynchronously, and
// exiting at once cuts off what is past the first 64 KB.
export const exit = (status = 0) => process.stdout.write('', () => process.exit(status));
