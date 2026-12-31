// The connections to the daemons, the client's shared core: one per server some tab of the page shows, over ssh
// (attach.mjs on the host) or this machine's socket (its daemon started when none runs). Each keeps a copy of its
// daemon's event log for the pages, has a heartbeat, and is made again when it drops. Every other part reaches a
// daemon through `request` and the pages through `broadcast`. Owns the connections; given the local daemon's folder
// and socket, server/, the ssh command that runs attach.mjs, the servers picked (./targets.mjs) and the fingerprint
// of what an update installs (./release.mjs), and (setParts, once they are made) the parts that act on what a daemon
// says: its updates, ports, peers, usage and settings.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { lines, parseLine, PROTOCOL, later, every, clock } from '../server/shared.mjs';
import { writeAtomic } from './skills.mjs';
import { SSH_ATTACH, NOT_INSTALLED, ensurePackages } from './run.mjs';
import { textFrame } from './web.mjs';

export const parseTarget = (id) => id === 'local' ? { local: true, host: null }
  : /^ssh:[\w.@%:[\]+-]+$/.test(id || '') && !id.startsWith('ssh:-') ? { local: false, host: id.slice(4) } : null;
// One message to a page's event stream, as its JSON text. A stream (main.mjs, streamTo) is an SSE response, which takes
// `data: <json>` (write), or a WebSocket's: the text itself (json), or a frame of it made once for every page (framed).
const sendJson = (out, json) => (out.json ? out.json(json) : out.write(`data: ${json}\n\n`));
export const send = (out, obj) => sendJson(out, JSON.stringify(obj));
// An event of the daemon's log as this client keeps it: the line the daemon sent (`line`; without one, made from `m`),
// which is what a page gets, and the little that is read of it here. Kept as text and not as the object it parses to:
// every page load sends the whole log, and making its JSON again each time was most of that.
const keptEvent = (m, line) => ({ seq: m.seq, ...(m.kind === 'seen' ? { kind: 'seen', sid: m.sid, end: m.end } : {}), json: line || JSON.stringify(m) });
const LOG_PART = 1 << 20; // the log goes to a page that asked for it in parts (`batch`) as messages of about this many characters

export function createConnections({ dir: LOCAL_DIR, sock: LOCAL_SOCK, serverDir: SERVER_DIR, attachCmd, targets, shipCode }) {
  let updates, ports, peers, usage, settings; // (setParts)
  // ---- connections: one per server that some tab of the page shows ----
  // Each tab picks its own server (its URL says which: ?server=local or ?server=ssh:<host>), so two
  // tabs can show two servers at once. Tabs on the same server share one connection. A connection keeps
  // a local copy of its server's event log so tabs can (re)load instantly and never have to reconcile
  // replayed vs live events themselves. One that no tab has shown for DROP_MS is let go, except the
  // server picked last: a tab opened without ?server= starts on it, and it stays connected with no tab open.
  // The log of one let go is kept (`left`): a tab back on it shows that at once, and its daemon sends only what is new.
  const conns = new Map(); // target id ('local' | 'ssh:<host>') -> connection
  const left = new Map();  // target id -> what is kept of a connection let go (KEPT)
  const KEPT = ['boot', 'cache', 'lastSeq', 'whole', 'home', 'user', 'loginMs'];
  let lastTarget = null;   // the server picked last (or by the flags)
  const DROP_MS = Number(process.env.IRO_DROP_MS) || 120000;

  // The connection a tab asks for by its server (its ?server=, the x-target of its commands): one open already,
  // or a server the user picked before (the picker, --host / --local). Never a new host: a link to
  // http://127.0.0.1:4777/?server=ssh:<any host> in a reply would otherwise have the client ssh there, maybe
  // install IroWell, and give it the Slack settings and the other servers' sessions. (The picker's `connect` is
  // how one is added. This computer is never a new host.)
  function connFor(id) {
    if (id === 'local' || conns.has(id) || id === lastTarget || targets.picked(id)) return getConn(id);
    return null;
  }
  // The connection to `id`, opened when there is none yet (null: not a server).
  function getConn(id) {
    let c = conns.get(id);
    if (c) return c;
    const t = parseTarget(id);
    if (!t) return null;
    c = {
      id, ...t,
      sse: new Set(), cache: [], boot: null, lastSeq: 0, whole: false, // (whole: the log has come to its end once, not cut off on the way)
      loginMs: 0, // how long ssh took to get in, the last time it did (see heartbeat)
      pipe: null, up: false, lastError: '', retry: 1000, now: false, reconnectTimer: null, dropTimer: null, gone: false,
      stopped: false, // the daemon was told to stop: don't reconnect (that would start a new one) until Start server
      runtimes: {}, // { engine: { name, version, newer } }: an engine that comes with the server's packages, when its update brings a newer one (server/daemon.mjs, checkRuntimes)
      home: null, user: '', // the name behind the avatar on your messages
      lastHello: null, forwarded: new Set(), // what the page may ask its daemon: the commands its hello lists
      pending: new Map(), // request id -> { done, timer, part }
      packaged: false, // (this machine) its config.json and the packages of server/ are in place: see connect
      ...left.get(id),
    };
    left.delete(id);
    conns.set(id, c);
    targets.rememberTarget(id);
    console.log(`connecting to ${c.host || 'this machine'}`);
    ports.open(c); // (a host's forwards: ./ports.mjs)
    connect(c);
    return c;
  }
  function dropConn(c) {
    c.gone = true;
    conns.delete(c.id);
    if (c.local || targets.picked(c.id)) left.set(c.id, Object.fromEntries(KEPT.map((k) => [k, c[k]]))); // (not one taken off the list)
    clearTimeout(c.reconnectTimer); clearTimeout(c.dropTimer);
    const p = c.pipe;
    c.pipe = null;
    p?.drop();
    ports.drop(c);
    for (const [, r] of c.pending) { clearTimeout(r.timer); r.done({ error: 'disconnected' }); }
    c.pending.clear();
    console.log(`disconnected from ${c.host || 'this machine'} (no tab shows it)`);
  }
  // Arms (or disarms) the timer that lets an unshown connection go.
  function idleCheck(c) {
    clearTimeout(c.dropTimer);
    if (c.gone || c.sse.size || c.id === lastTarget) return;
    c.dropTimer = later('drop', DROP_MS, () => (updates.busy(c) ? idleCheck(c) : dropConn(c)));
  }
  // The picker in a tab picked `id` (or the flags did at start): the tab then reopens its stream on it.
  function selectTarget(id) {
    if (!parseTarget(id)) throw new Error(`Not a server: ${id}`);
    const prev = conns.get(lastTarget);
    lastTarget = id;
    targets.rememberTarget(id);
    const c = getConn(id);
    clearTimeout(c.dropTimer);
    if (prev && prev !== c) idleCheck(prev);
  }

  // The daemon speaks an older protocol than this page understands (its sessions' events, its commands): the page shows
  // none of it and offers only the update (server/shared.mjs PROTOCOL).
  const older = (c) => !!c.lastHello && (c.lastHello.protocol || 1) < PROTOCOL;
  // To every page of `c`: the JSON made once, and so is the frame the WebSockets get.
  function broadcastJson(c, json) {
    let frame = null;
    for (const out of c.sse) { if (out.framed) out.framed(frame ||= textFrame(json)); else sendJson(out, json); }
  }
  const broadcast = (c, obj) => { if (c.sse.size) broadcastJson(c, JSON.stringify(obj)); };
  // The page's status of the connection: the transport's, its update's (`u`: ./updates.mjs, view) and its ports'.
  const status = (c) => {
    const u = updates.view(c);
    return {
      type: 'transport', up: c.up, older: c.up && older(c), target: c.id, host: c.local ? 'local' : c.host, error: u.error || (c.up ? (older(c) ? 'It runs an older IroWell than this page can show: update it to see its sessions.' : '') : c.lastError), home: c.home, user: c.user,
      maxImages: c.lastHello?.maxImages, // (per message; a daemon from before doesn't say)
      ready: u.ready, stale: u.stale, retry: u.retry,
      // Whether each engine with an account is signed in there ({ id: { label, signedIn, command? } }): the page's notice.
      signins: c.up ? c.signins || {} : {},
      deploy: u.deploy, canDeploy: u.canDeploy, deploying: u.deploying, stopped: !c.up && c.stopped,
      // A server reached over ssh: its ports this computer reaches as localhost (the Ports dialog).
      ports: ports.list(c),
      progress: u.progress,
    };
  };
  const tellStatus = (c) => broadcast(c, status(c));
  // Start server (after a stop): the next connection starts a daemon.
  function start(c) {
    if (!c.stopped) return;
    c.stopped = false;
    c.retry = 1000;
    broadcast(c, status(c));
    if (!c.pipe) connect(c);
  }

  // Reconnect now (the page's button while the connection is being made again): the backoff isn't waited out,
  // nor the HELLO_MS of an attempt that hangs (a login or node start held up by a slow NFS home).
  function reconnectNow(c) {
    if (c.up || c.stopped || updates.deploying(c)) return;
    console.log(`reconnecting to ${c.host || 'this machine'} now (asked in the page)`);
    tryNow(c);
  }
  function tryNow(c) {
    c.retry = 1000;
    if (c.reconnectTimer) { clearTimeout(c.reconnectTimer); c.reconnectTimer = null; connect(c); }
    else if (c.pipe) { c.now = true; c.pipe.drop(); } // (ended connects again, at once)
  }

  function setUp(c, v) {
    c.up = v;
    if (!v) updates.down(c); // (a switch: the new daemon serves, and we connect to it)
    broadcast(c, status(c));
  }

  // (in the terminal too: each engine once as it goes signed out)
  const warnLogin = (c, only) => {
    for (const [id, x] of Object.entries(c.signins || {})) if ((!only || id === only) && x.signedIn === false)
      console.error(`${x.label || id} is not logged in on ${c.host || 'this machine'}${x.command ? `: run \`${x.command}\` there` : ''}`);
  };
  // The answer to the daemon's question `m` (`ask()`: a promise of its fields), as message `type`, by the connection it came by.
  const answerDaemon = (c, m, type, ask) => { const me = c.pipe; ask().then((r) => { if (c.pipe === me) me.write(JSON.stringify({ type, rid: m.rid, ...r }) + '\n'); }); };
  function onLine(c, l) {
    const m = parseLine(l);
    if (!m) return; // e.g. noise printed by a login profile
    if (m.type === 'hello') {
      c.pipe.hello = true; // (from now on the heartbeat drops it when it goes quiet)
      c.retry = 1000;
      c.lastError = ''; // (an error from before this connection, e.g. "not installed", is over)
      c.home = m.home || null;
      c.user = m.user || '';
      c.lastHello = m;
      c.forwarded = new Set(Array.isArray(m.commands) ? m.commands : []);
      c.runtimes = m.runtimes || {};
      c.signins = m.signins || {};
      warnLogin(c);
      if (updates.stale(c) && !c.local) console.error(`warning: ${c.host} runs different daemon code (${m.code || 'old'} vs ${shipCode(c)}); the page offers Reconnect once the update is ready`);
      const fresh = m.boot !== c.boot;
      if (fresh) { // new daemon: its history replaces ours
        c.boot = m.boot;
        c.cache = [];
        c.lastSeq = 0;
        c.whole = false;
      }
      // (one cut off while its log came goes on from there; its pages, which took that for all of it, begin again)
      if (!c.whole) for (const res of c.sse) { send(res, { type: 'reset' }); sendEvents(res, c); }
      if (older(c)) { setUp(c, true); return; } // (no history, no sessions: the update is prepared, see `stale`)
      c.pipe.write(JSON.stringify({ type: 'sync', since: c.lastSeq, boot: c.boot }) + '\n');
      // How the user reaches this daemon: its sessions are told (skills/remote/prompt.md), and one of them
      // can then ask for a port (portRequest below).
      c.pipe.write(JSON.stringify({ type: 'reach', remote: !c.local, ssh: c.host || '', ports: !c.local }) + '\n');
      // A new daemon's whole history comes after the reset: the pages hear it is up once it is in (the daemon
      // answers in order, so a ping's answer follows the last of it), not before, or they take the history
      // for news as it arrives. (Back on the same daemon only what came meanwhile follows: up at once.)
      if (c.whole) setUp(c, true);
      else { const me = c.pipe; request(c, { type: 'ping' }).then(() => { if (c.pipe === me && !c.gone) { c.whole = true; setUp(c, true); } }); }
      // Whose usage it has is asked again (it may be logged in to another account now), soon.
      usage.forgetAccounts(c.id);
      usage.syncUsageSoon();
      settings.slackTo(c).catch((e) => console.error('Slack settings:', e.message));
      settings.styleTo(c).catch((e) => console.error('Your style:', e.message));
    } else if (m.type === 'shutdown') { // the daemon is stopping (asked to, by us or by another client)
      c.stopped = true;
      console.log(`the server on ${c.host || 'this machine'} was stopped; Start server in the UI starts it again`);
    } else if (m.type === 'partial' && m.op === 'runtimes') {
      c.runtimes = m.runtimes || {};
      broadcast(c, status(c));
    } else if (m.type === 'partial' && m.op === 'signin') { // an engine signed in or out: maybe to another account
      const { type, op, sid, engine, ...now } = m;
      c.signins = { ...c.signins, [engine]: now };
      warnLogin(c, engine);
      broadcast(c, status(c));
      usage.forgetAccounts(c.id); // (until the sync has asked: its levels go to its pages as the daemon has them)
      usage.syncUsageSoon();
    } else if (m.type === 'portRequest') { // a session on the server wants one of its ports reachable here
      // (an error is worded for the page, where "this computer" is the user's: the session reads it on the server)
      answerDaemon(c, m, 'portReply', () => ports.openPort(c, m.port, 'session', m.local).then((p) => ({ local: p.local, why: p.why }), (e) => ({ error: e.message.replace(/\bthis computer\b/g, 'the user\'s computer') })));
    } else if (m.type === 'peersAsk') { // a session on the server wants a session on another of our servers
      answerDaemon(c, m, 'peersReply', () => peers.peersAsk(c, m).then((data) => ({ data }), (e) => ({ error: e.message, elsewhere: !!e.elsewhere })));
    } else if (m.type === 'replySize') { // the reply that follows, as long as this (asked for: see `request`)
      c.arriving = { id: m.id, size: m.size };
    } else if (m.type === 'reply') {
      const p = c.pending.get(m.id);
      // (all of it is in: said too, so a short reply, one chunk with no part said before, has its size known)
      if (c.arriving?.id === m.id) { p?.part?.(c.arriving.size, c.arriving.size); c.arriving = null; }
      if (p) { c.pending.delete(m.id); clearTimeout(p.timer); p.done(m); }
    } else if (m.type === 'compact') { // the daemon trimmed its log: the next page load gets the same
      const gone = new Set(m.removed);
      const swap = new Map((m.replaced || []).filter((e) => e?.type === 'event').map((e) => [e.seq, keptEvent(e)])); // (events only: a page takes no other line from the log)
      // Back on the same daemon (`kept`: what is left of our copy up to `upTo`, as runs of seqs): trims made while
      // we were away. The pages still show what went (an archived row), so they get the log again.
      const runs = Array.isArray(m.kept) ? m.kept : null;
      const inRuns = (seq) => {
        let lo = 0, hi = runs.length - 1;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1, [a, b] = runs[mid];
          if (seq < a) hi = mid - 1; else if (seq > b) lo = mid + 1; else return true;
        }
        return false;
      };
      const left = (e) => !gone.has(e.seq) && (!runs || e.seq > m.upTo || inRuns(e.seq));
      const kept = c.cache.filter(left).map((e) => swap.get(e.seq) || e);
      const dropped = c.cache.length - kept.length;
      c.cache = kept; // (not push(...kept): a long log is past what a call takes as arguments)
      if (runs && dropped) for (const res of c.sse) { send(res, { type: 'reset' }); sendLog(res, c); }
    } else if (m.type === 'event') {
      if (m.seq <= c.lastSeq) return;
      c.lastSeq = m.seq;
      // (a line that begins as an object parsed as it is: one with a login profile's noise in front, read from its
      // first `{"`, is made again)
      const e = keptEvent(m, l.startsWith('{"') ? l : '');
      c.cache.push(e);
      broadcastJson(c, e.json);
    } else {
      if (m.type === 'partial' && m.op === 'limitsOf') return usage.limitsOf(c, m); // (not as it is: ./usage.mjs)
      if (m.type === 'peerAllow' || m.type === 'peerAllowDone') return; // (the client's own question: a daemon can't put one)
      broadcast(c, m);
    }
  }

  // Heartbeat: a connection that has said nothing for PING_MS is asked something (any answer will do: a
  // daemon from before `ping` says it doesn't know it), and one still silent after three times that is
  // dropped and made again. Whatever keeps a pipe open with nobody answering at the other end (an ssh
  // waiting on a forwarded connection after attach ended, a daemon that hangs) then costs a reconnect,
  // not a page where nothing answers until the client is restarted.
  // Only once the daemon has said hello: before that ssh may be waiting for a password, a passphrase or a
  // host key, or the login profile may take its time (conda on NFS), and a dead link is ended by ssh itself
  // (ConnectTimeout, ServerAlive*: SSH_BASE, ./run.mjs). A hello that never comes (a login profile waiting for input)
  // has a limit of its own, HELLO_MS since connecting: then it is dropped with an error, and made again. An ssh that
  // isn't even in (nothing has come of attachCmd's first line) far beyond the time it took before is stuck on a network
  // that went away under it, and doesn't get that long: ten times as long, SSH_MS at least (a password typed takes a while).
  const PING_MS = Number(process.env.IRO_PING_MS) || 15000;
  const HELLO_MS = Number(process.env.IRO_HELLO_MS) || 180000, SSH_MS = 30000;
  function heartbeat(c, me) {
    const t0 = me.since = me.heard = clock();
    const beat = every('beat', Math.min(PING_MS, 5000), () => { // (the tests: fireTimers('beat'))
      if (c.gone || c.pipe !== me) return clearInterval(beat);
      if (look()) return; // (back from sleep, the silence is the computer's: see there)
      if (!me.hello) {
        const stuck = !c.local && !me.in && c.loginMs, limit = stuck ? Math.min(HELLO_MS, Math.max(SSH_MS, c.loginMs * 10)) : HELLO_MS;
        if (clock() - t0 < limit) return;
        const where = c.host || 'the local daemon';
        me.why = `No answer from ${where} in the ${Math.round(limit / 1000)}s since connecting${c.local || stuck ? '' : ' (a login profile waiting for input?)'}`;
        console.error(`${me.why}: reconnecting`);
        clearInterval(beat);
        return me.drop();
      }
      // (what we sent still going out, and moving, counts as heard: a big message on a slow uplink takes its time,
      // and the ping waits behind it. Stuck there, it is silence as any other.)
      const out = me.out;
      if (out?.writableLength > 0 && out.bytesWritten !== me.sent) { me.sent = out.bytesWritten; me.heard = clock(); }
      const silent = clock() - me.heard;
      if (silent >= PING_MS * 3) {
        console.error(`no answer from ${c.host || 'the local daemon'} for ${Math.round(silent / 1000)}s: reconnecting`);
        clearInterval(beat);
        me.drop();
      } else if (silent >= PING_MS) ping(me);
    });
  }
  const ping = (me) => me.write(JSON.stringify({ type: 'ping', id: 0 }) + '\n');

  // The computer slept, or is on another network now: every connection is looked at again at once. One that was up may
  // well have lived through it: it is asked, and dropped only when no answer comes in WAKE_MS. One being made, or waiting
  // for its next attempt, is tried anew now, not after what is left of its wait.
  const LOOK_MS = 2000, SLEPT_MS = 15000, WAKE_MS = 5000;
  // (IPv4 only: a computer changes its temporary IPv6 addresses by itself)
  const addresses = () => Object.values(os.networkInterfaces()).flat().filter((a) => !a.internal && a.family === 'IPv4').map((a) => a.address).sort().join();
  let looked = clock(), network = addresses();
  function look() { // (whether it was so)
    const now = clock(), slept = now - looked > SLEPT_MS, at = addresses(), moved = at !== network;
    looked = now; network = at;
    if (!slept && !(moved && at)) return false;
    for (const c of [...conns.values()]) {
      const me = c.pipe;
      if (me?.hello) { me.heard = now - PING_MS * 3 + WAKE_MS; ping(me); } // (the heartbeat drops it at PING_MS * 3)
      else if (slept || !c.local) tryNow(c);
    }
    return true;
  }
  every('look', LOOK_MS, look).unref(); // (the tests: fireTimers('look'), after moveClock)

  // One connection to a daemon: an ssh process running attach.mjs on the host, or (local) the daemon's
  // socket itself. Lines go to onLine; when it ends we reconnect with backoff.
  function connect(c) {
    let me = null;
    // Output still buffered from a connection that was dropped is not ours any more.
    const onLines = lines((l) => { if (!c.gone && c.pipe === me) onLine(c, l); },
      (n) => { if (n && c.arriving && !c.gone && c.pipe === me) c.pending.get(c.arriving.id)?.part?.(n, c.arriving.size); });
    const onData = (d) => {
      if (me) { me.heard = clock(); if (!me.in) { me.in = true; c.loginMs = Math.max(1, me.heard - me.since); } } // (in: ssh is through, or the socket; ≥ 1 so a sub-ms connect still counts as seen)
      onLines(d);
    };
    const ended = (code) => {
      if (c.gone || c.pipe !== me) return;
      if (me?.why) c.lastError = me.why; // (not what ssh printed as it was killed)
      c.pipe = null;
      c.arriving = null;
      for (const [id, r] of c.pending) { clearTimeout(r.timer); r.done({ error: 'connection lost' }); c.pending.delete(id); }
      setUp(c, false);
      if (c.stopped) { c.lastError = ''; return broadcast(c, status(c)); }
      if (code === NOT_INSTALLED) {
        updates.setInstalled(c, false);
        c.lastError = `IroWell is not installed on ${c.host}`;
        broadcast(c, status(c));
        updates.installOnce(c); // it connects once installed
        return; // otherwise the Install button tries again
      }
      const wait = c.now ? 0 : c.retry; // (Reconnect now: at once)
      c.now = false;
      console.error(`transport to ${c.host || 'this machine'} exited (${code}); reconnecting in ${wait / 1000}s`);
      c.reconnectTimer = later('reconnect', wait, () => { c.reconnectTimer = null; if (!c.gone) connect(c); }); // (the tests: fireClient(port, 'reconnect'))
      c.retry = Math.min(c.retry * 2, 15000);
    };
    if (c.local) {
      // The local defaults and the packages of server/, until they are in place: one that can't be installed
      // (offline on the first start, no npm) is an error on the page, and the next attempt tries it again.
      (c.packaged ? Promise.resolve() : (async () => { localDefaults(); await ensurePackages(SERVER_DIR, { exit: false }); c.packaged = true; })()).then(() => {
        if (c.gone) return;
        connectLocal((sock, err) => {
          if (c.gone) return sock?.destroy();
          if (!sock) { c.lastError = err; return ended(err); }
          me = c.pipe = { write: (s, cb) => sock.write(s, cb), drop: () => sock.destroy(), out: sock };
          heartbeat(c, me);
          sock.setEncoding('utf8');
          sock.on('data', onData);
          sock.on('error', (e) => { c.lastError = e.message; });
          sock.on('close', () => ended('socket closed'));
        });
      }, (e) => { c.lastError = e.message; ended(e.message); });
      return;
    }
    const p = spawn('ssh', ['-T', ...SSH_ATTACH, c.host, attachCmd()], { stdio: ['pipe', 'pipe', 'pipe'] });
    me = c.pipe = { write: (s, cb) => p.stdin.write(s, cb), drop: () => p.kill(), out: p.stdin };
    heartbeat(c, me);
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', onData);
    p.stderr.setEncoding('utf8');
    p.stderr.on('data', (d) => {
      process.stderr.write(d);
      const last = d.trim().split('\n').pop();
      if (last && !me.why) c.lastError = last;
    });
    // ssh that can't be started (not installed, not on PATH) has no 'exit' to follow: it ends here, as one that exited
    p.on('error', (e) => {
      c.lastError = e.code === 'ENOENT' ? 'ssh could not be started: is it installed and on PATH?' : e.message;
      if (p.pid == null) ended(c.lastError);
    });
    // attach has ended once ssh closes its output, even if ssh itself stays (some channel still open):
    // a moment for its exit status (NOT_INSTALLED), then it goes, and we reconnect.
    let linger = null;
    p.stdout.on('close', () => { linger = later('linger', 2000, () => p.kill()); });
    p.on('exit', (code) => { clearTimeout(linger); ended(code); });
    p.stdin.on('error', () => {});
  }

  // SIGUSR2 drops the connections as a network failure would (the tests use it); they reconnect.
  process.on('SIGUSR2', () => { for (const c of conns.values()) c.pipe?.drop(); });

  // The machine whose daemon serves LOCAL_DIR, when it is another one sharing it (a home on NFS): its
  // daemon can't be reached from here, and one started here would leave. '' otherwise. (As in server/attach.mjs.)
  function elsewhere() {
    const file = path.join(LOCAL_DIR, 'daemon.host');
    try {
      const { host: there } = JSON.parse(fs.readFileSync(file, 'utf8'));
      return there && there !== os.hostname() && Date.now() - fs.statSync(file).mtimeMs < 120e3 ? there : '';
    } catch { return ''; }
  }
  // The local daemon's socket, starting the daemon (detached: it outlives this client) when nothing
  // listens there. Same steps as server/attach.mjs on a host. (Asked again every 25 ms, for 10 s: a daemon
  // just started listens within a tenth of a second or so, and the page waits for it.)
  function connectLocal(done, triesLeft = 400, started = false) {
    const sock = net.connect(LOCAL_SOCK);
    sock.once('connect', () => { sock.removeAllListeners('error'); done(sock); });
    sock.once('error', (e) => {
      sock.destroy();
      const there = elsewhere();
      if (there) return done(null, `IroWell already runs on ${there}, which shares ${LOCAL_DIR} with ${os.hostname()}: connect to ${there}, or stop it there first`);
      if (triesLeft <= 0) return done(null, `cannot reach the local daemon (${e.code}); see ${path.join(LOCAL_DIR, 'daemon.log')}`);
      if (!started) {
        const out = fs.openSync(path.join(LOCAL_DIR, 'daemon.log'), 'a');
        spawn(process.execPath, [path.join(SERVER_DIR, 'daemon.mjs')], { detached: true, stdio: ['ignore', out, out], cwd: LOCAL_DIR }).unref();
        fs.closeSync(out);
      }
      setTimeout(() => connectLocal(done, triesLeft - 1, true), 25);
    });
  }

  // A laptop is not a server: on the first local start, config.json gets the local defaults (the daemon
  // reads it on the fly; see "local machines" in server/daemon.mjs). Edit it to change them.
  function localDefaults() {
    fs.mkdirSync(LOCAL_DIR, { recursive: true });
    const cfg = path.join(LOCAL_DIR, 'config.json');
    if (!fs.existsSync(cfg)) writeAtomic(cfg, JSON.stringify({ detachIdleMinutes: 60, keepAwake: true }, null, 2) + '\n');
  }

  // `part(got, size)`: called as the reply arrives, with how much of its `size` has; for that the daemon is
  // asked to say the size first (`sized`: one from before this doesn't, and `part` is never called).
  function request(c, cmd, part, ms = 30000) {
    return new Promise((done) => {
      const id = nextId++;
      const r = { done, timer: null, part };
      c.pending.set(id, r);
      // The wait starts once the command has gone out: a big one (a message with images, on a slow uplink) takes
      // its time to send, and timing out meanwhile would have it sent again while the first is still on its way.
      // (Stuck there, the heartbeat drops the connection, and with it this.)
      c.pipe.write(JSON.stringify({ ...cmd, id, ...(part && { sized: true }) }) + '\n', () => {
        if (c.pending.get(id) !== r) return;
        r.timer = setTimeout(() => {
          c.pending.delete(id);
          done({ error: updates.stale(c) ? 'No answer: the server runs an older IroWell. Reconnect once the page offers it.' : 'Timed out waiting for the server.' });
        }, ms);
      });
    });
  }
  let nextId = 1;

  // Our copy of the server's log, to a page after its 'reset': how far each session has been looked at (ahead
  // of the log, as the daemon sends it on sync), the events, then the status that ends the replay.
  function sendLog(res, c) {
    sendEvents(res, c);
    send(res, status(c));
  }
  function sendEvents(res, c) {
    const ends = {};
    for (const e of c.cache) if (e.kind === 'seen') ends[e.sid] = e.end;
    if (Object.keys(ends).length) send(res, { type: 'seen', ends });
    if (!res.batch) for (const e of c.cache) sendJson(res, e.json);
    else {
      // A page that asked for it gets the events many to a message ({ type: 'log', events }): one message each was a
      // task each in the page, forty thousand of them for a long log.
      let part = [], size = 0;
      const flush = () => { if (part.length) sendJson(res, `{"type":"log","events":[${part.join(',')}]}`); part = []; size = 0; };
      for (const e of c.cache) { part.push(e.json); if ((size += e.json.length) >= LOG_PART) flush(); }
      flush();
    }
  }
  // A page's stream `out` on `c` (its log sent already): it gets what comes, until `onClose` says it has ended.
  function watch(c, out, onClose) {
    c.sse.add(out);
    clearTimeout(c.dropTimer);
    onClose(() => { c.sse.delete(out); idleCheck(c); });
  }
  const pagesOpen = () => [...conns.values()].some((o) => o.sse.size);
  const toPages = (obj) => { for (const o of conns.values()) broadcast(o, obj); };

  // What the other parts do to a connection besides asking its daemon:
  // The user took the server off the list: what is kept of it goes too.
  const forget = (id) => { left.delete(id); };
  // IroWell was just installed on its host (./updates.mjs, deploy): it is connected to at once.
  const connectFresh = (c) => { c.retry = 1000; if (!c.pipe && !c.gone) connect(c); };
  // The fingerprint its daemon says it runs now (asked again: serverCode), in place of its hello's.
  const setCode = (c, code) => { c.lastHello.code = code; };
  return {
    // (the parts made after the connections, which act on what a daemon says: the root, once it has made them)
    setParts: (p) => ({ updates, ports, peers, usage, settings } = p),
    all: () => [...conns.values()], get: (id) => conns.get(id), lastTarget: () => lastTarget,
    connFor, getConn, selectTarget, idleCheck, request, broadcast, tellStatus, toPages, pagesOpen, sendLog, watch,
    start, reconnectNow, connectFresh, setCode, forget,
  };
}
