// A server's ports reached from this computer as localhost: the forwards ~/.ssh/config gives its host, held by an ssh
// of their own while the client is connected there, and the ports added while it runs (the page's Ports dialog, or a
// session on the server). Owns, for each connection, that ssh (also the way in for the short commands to the host:
// via) and its ports; given the connections' `request` and the page's status of one (tellStatus: ./connections.mjs).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, execFile } from 'node:child_process';
import { isPort, portList, onLoopback, listenError, portAnswers, later } from '../server/shared.mjs';
import { SSH_FORWARDS, MUX, run, waitFor } from './run.mjs';

// The forwards ~/.ssh/config gives `host`: whether it has any (LocalForward, RemoteForward, DynamicForward),
// and the plain ones among them, a port of this computer to a port of the host itself.
const LOOPBACK = /^(localhost|127\.0\.0\.1|::1)$/;
const configForwards = (host) => new Promise((resolve) => execFile('ssh', ['-G', host], { timeout: 10000 }, (err, out) => {
  const ports = [];
  for (const [, listen, to] of String(err ? '' : out).matchAll(/^localforward (\S+) (\S+)$/gim)) {
    const l = /^(?:\[([^\]]*)\]:)?(\d+)$/.exec(listen), r = /^\[([^\]]*)\]:(\d+)$/.exec(to);
    if (l && r && (!l[1] || LOOPBACK.test(l[1])) && LOOPBACK.test(r[1])) ports.push({ remote: Number(r[2]), local: Number(l[2]), by: 'config' });
  }
  resolve({ any: !err && /^(local|remote|dynamic)forward /im.test(out), ports });
}));

// ---- ports: a port of the host, reached from this computer as localhost ----
// Besides the forwards of ~/.ssh/config, a port can be added while the client runs: from the page (the
// Ports dialog next to the server's name), or by a session on the server that started something for you to
// open (skills/remote: its script asks the daemon, the daemon asks this client). The forwards ssh takes it
// as a control master does (`ssh -O forward`), so nothing reconnects and the open forwards carry on.
// A port lasts as long as this client's connection to the host.
// The control socket's folder: a Unix socket path is limited to ~100 bytes, and ssh adds 17 of its own.
const CTL_DIR = os.tmpdir().length <= 60 ? os.tmpdir() : '/tmp';
const MAX_PORTS = 64; // per host
// Whether a listener could take `port` on this computer, on both loopback addresses (ssh listens on the two,
// and calls one of them a success). Nothing connects: a connection to a forward's port would go through it
// to the host.
const bindable = async (port) => (await onLoopback((host) => listenError(port, host))).every((e) => e === null || e === 'EADDRNOTAVAIL' || e === 'EAFNOSUPPORT'); // (no IPv6 here)
// Whether something on this computer answers on `port`.
const listening = async (port) => (await onLoopback((host) => portAnswers(port, host))).some(Boolean);
// Whether nothing on this computer has `port`: it can be listened on, and nothing answers there either
// (where a listener on every address doesn't stop one on 127.0.0.1, as on macOS, the forward would take
// localhost:<port> away from it).
const portFree = async (port) => await bindable(port) && !await listening(port);
// The local port for the host's `remote`, and why it is another number: the same one when it is free here
// (''), else one the system picks ('taken'; 'low': a port below 1024 takes root to listen on).
async function localPortFor(remote) {
  if (remote >= 1024 && await portFree(remote)) return { local: remote, why: '' };
  for (let i = 0; i < 20; i++) {
    const port = await new Promise((resolve) => { const s = net.createServer(); s.once('error', () => resolve(0)); s.listen(0, '127.0.0.1', () => { const n = s.address().port; s.close(() => resolve(n)); }); });
    if (port && await portFree(port)) return { local: port, why: remote < 1024 ? 'low' : 'taken' };
  }
  throw new Error('no free port on this computer');
}

export function createPorts({ request, tellStatus }) {
  const hosts = new WeakMap(); // connection -> its forwards (open)
  let nextCtl = 1;
  // A connection just made: its forwards, and (a host's) those ~/.ssh/config gives it, held by their ssh from then on.
  function open(c) {
    const h = {
      fwd: null, fwdTimer: null, fwdRetry: 1000, // the ssh that holds the host's forwards (keepForwards)
      ctl: path.join(CTL_DIR, `iro-${process.pid}-${nextCtl++}.ctl`), // its control socket
      ports: new Map(), configPorts: [], config: null, // the host's ports this computer reaches as localhost (see "ports", above)
    };
    hosts.set(c, h);
    if (!c.local) h.config = configForwards(c.host).then((f) => {
      if (c.gone) return;
      h.configPorts = f.ports;
      if (f.any) keepForwards(c);
      if (f.ports.length) tellStatus(c);
    });
  }
  // The connection is let go: its forwards ssh goes too.
  function drop(c) {
    const h = hosts.get(c);
    clearTimeout(h.fwdTimer);
    h.fwd?.kill();
  }
  // Its ports as the page's status lists them (null: this machine).
  const list = (c) => (c.local ? null : [...hosts.get(c).configPorts, ...[...hosts.get(c).ports.values()].map((p) => ({ remote: p.remote, local: p.local, why: p.why, by: p.by, error: p.error, opening: !!p.opening }))]);
  // The short commands to a host go through the forwards ssh while it runs, as `ssh -O forward` does:
  // no connection of their own, which a host's firewall can be slow to take or refuse (a burst of them, as
  // an update makes, timed out on a university host). With none running, ssh connects by itself as before.
  const viaForwards = (c) => { const h = hosts.get(c); return MUX && h.fwd && fs.existsSync(h.ctl) ? ['-o', 'ControlMaster=no', '-o', `ControlPath=${h.ctl}`, '-o', 'ForwardX11=no'] : []; };
  // The ssh holding the host's forwards, restarted (with backoff) when it ends. Its remote command waits
  // for our stdin to close, so it also goes when this client is killed, once its last forwarded connection
  // has closed (ssh waits for those).
  function keepForwards(c) {
    const h = hosts.get(c);
    if (c.gone || h.fwd) return;
    clearTimeout(h.fwdTimer);
    const t0 = Date.now();
    fs.rmSync(h.ctl, { force: true }); // (left by one that was killed)
    const p = h.fwd = spawn('ssh', ['-T', ...SSH_FORWARDS, ...(MUX ? ['-S', h.ctl] : []), c.host, 'cat >/dev/null'], { stdio: ['pipe', 'ignore', 'pipe'] });
    p.stderr.setEncoding('utf8');
    p.stderr.on('data', (d) => process.stderr.write(d)); // e.g. a port that is taken
    p.stdin.on('error', () => {});
    const over = () => {
      if (h.fwd !== p) return;
      h.fwd = null;
      fs.rmSync(h.ctl, { force: true });
      if (c.gone) return;
      h.fwdRetry = Date.now() - t0 > 60000 ? 1000 : Math.min(h.fwdRetry * 2, 60000);
      h.fwdTimer = later('forwards', h.fwdRetry, () => keepForwards(c));
    };
    p.on('exit', over);
    p.on('error', (e) => { console.error('forwards:', e.message); if (p.pid == null) over(); }); // (not started: no 'exit' follows)
    // The ports added while the last one ran went with it: each is asked of this one, on the local port it had.
    for (const x of h.ports.values()) if (x.local && !x.opening) track(c, x);
  }
  // What the Ports dialog shows beside each port: whether something has the local ports (`local`: e.g. their
  // forward) or a forward could take them (`free`), and whether anything listens on the host's (`remote`; null
  // when the server can't say: not connected, or from before it could).
  async function portStatus(c, { local, remote, free }) {
    const table = async (xs, fn) => Object.fromEntries(await Promise.all(portList(xs).map(async (p) => [p, await fn(p)])));
    const far = !c.local && c.pipe && c.up && portList(remote).length ? await request(c, { type: 'portsBusy', ports: portList(remote) }) : null;
    return { local: await table(local, async (p) => !await bindable(p)), free: await table(free, portFree), remote: far?.data && typeof far.data === 'object' ? far.data : null };
  }
  // One request to the forwards ssh (no config file: ours would add the host's own forwards to the request).
  const mux = (c, op, p) => run('ssh', ['-F', 'none', '-S', hosts.get(c).ctl, '-O', op, '-L', `localhost:${p.local}:localhost:${p.remote}`, 'x']);
  async function forward(c, p) {
    const h = hosts.get(c);
    keepForwards(c);
    if (!await waitFor(() => c.gone || (h.fwd && fs.existsSync(h.ctl)), 25000) || c.gone) throw new Error(`no ssh connection to ${c.host} to forward through`);
    // (p.local set: the forwards ssh restarted, and the URL already given names this local port)
    if (p.local) { if (!await portFree(p.local)) throw new Error(`localhost:${p.local} is taken on this computer now`); }
    else if (p.want) { // the local port was asked for: that one or none
      if (!await portFree(p.want)) throw new Error(`localhost:${p.want} is not free on this computer: pick another local port, or leave it out for a free one`);
      Object.assign(p, { local: p.want, why: p.want === p.remote ? '' : 'chosen' });
    } else Object.assign(p, await localPortFor(p.remote));
    try { await mux(c, 'forward', p); } catch (e) { throw new Error(`ssh could not forward localhost:${p.local} to port ${p.remote} of ${c.host} (${e.message})`); }
  }
  // Runs the forward of `p`, keeping its outcome on it (p.opening while it runs, p.error) for the page.
  function track(c, p) {
    p.error = '';
    p.opening = forward(c, p).catch((e) => { p.error = e.message; console.error(`port ${p.remote} of ${c.host}: ${e.message}`); })
      .finally(() => { p.opening = null; if (!c.gone) tellStatus(c); });
    tellStatus(c);
    return p.opening;
  }
  // `by`: 'user' (the page) or 'session' (a session on the server). Resolves to { remote, local, why }: the
  // host's port `remote` is at localhost:<local>, which need not be the same number (`why`: 'taken' or 'low',
  // see localPortFor; 'chosen': `want`, the local port asked for; 'config'). One that is already forwarded
  // (also by ~/.ssh/config) is answered as it is, and stays where it is.
  async function openPort(c, remote, by, want) {
    remote = Number(remote);
    const any = want == null || want === '';
    want = any ? 0 : Number(want);
    if (c.local) throw new Error('This server is this machine: its ports are at localhost already');
    if (!isPort(remote)) throw new Error('A port is a number from 1 to 65535');
    if (!any && !isPort(want)) throw new Error('A local port is a number from 1 to 65535');
    const moved = (at) => new Error(`Port ${remote} of ${c.host} is at localhost:${at} already: remove that forward first to move it`);
    const h = hosts.get(c);
    await h.config;
    if (!MUX && !h.configPorts.some((x) => x.remote === remote)) throw new Error('ssh on Windows cannot add a port to a running connection: give the host a LocalForward in ~/.ssh/config instead');
    const known = h.configPorts.find((x) => x.remote === remote);
    if (known) {
      if (want && want !== known.local) throw new Error(`Port ${remote} of ${c.host} is at localhost:${known.local} by ~/.ssh/config: change it there`);
      return { remote, local: known.local, why: known.local === remote ? '' : 'config' };
    }
    await h.ports.get(remote)?.opening;
    let p = h.ports.get(remote);
    if (!p) {
      if (h.ports.size >= MAX_PORTS) throw new Error(`${MAX_PORTS} ports of ${c.host} are forwarded already: close one first`);
      p = { remote, local: 0, want, why: '', by, error: '', opening: null };
      h.ports.set(remote, p);
      track(c, p);
    } else if (p.error) { // asked again: tried again (on another local port, when one is named)
      if (want && want !== p.local) Object.assign(p, { local: 0, want });
      track(c, p);
    } else if (want && want !== p.local) throw moved(p.local);
    await p.opening;
    if (p.error) {
      const msg = p.error;
      if (h.ports.get(remote) === p) { h.ports.delete(remote); tellStatus(c); }
      throw new Error(msg);
    }
    console.log(`port ${remote} of ${c.host} is at localhost:${p.local}${p.by === 'session' ? ' (asked for by a session)' : ''}`);
    return { remote, local: p.local, why: p.why };
  }
  async function closePort(c, remote) {
    const h = hosts.get(c);
    const p = h.ports.get(Number(remote));
    if (!p) throw new Error(h.configPorts.some((x) => x.remote === Number(remote)) ? 'This forward comes from ~/.ssh/config: remove it there' : 'No such port');
    await p.opening;
    h.ports.delete(p.remote);
    if (p.local && !p.error && h.fwd) await mux(c, 'cancel', p).catch(() => {});
    tellStatus(c);
  }
  return { open, drop, list, via: viaForwards, portStatus, openPort, closePort };
}
