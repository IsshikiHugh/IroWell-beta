// Transfer live sessions and their events between daemon releases.
import fs from "node:fs";
import { execFile, spawn, execFileSync } from "node:child_process";
import path from "node:path";
import net from "node:net";
import { lines, every, later, MAX_IMAGES_BEFORE } from "../shared.mjs";

export function createHandover(context) {
  let retiring = null; // { sock, target: the new daemon's connection, ready }
  const { partial, reply, claimHost, releaseLock, logged, emit, dispatch } = context;

  // ---- rolling updates: an update never interrupts a session ----
  // The running daemon is told to retire (client/client.mjs, "Update server"): it moves its socket aside
  // (old-<boot>.sock, still listening) and starts the new release, which takes the main socket.
  // The new daemon relays the old one's live sessions (their events, and the commands for them), so the
  // UI still sees one daemon. Each session moves over as soon as it is quiet (idle, nothing to approve,
  // no background task of its engine): the old daemon closes it and the new one resumes the conversation
  // under the same sid. A busy session keeps running the old code until then, the way an agent in a terminal
  // keeps its version until it is restarted. When none is left, the old daemon exits.
  // Processes the session left running on their own (procScan) don't hold it back: they outlive its CLI,
  // and the new daemon finds them again. (They used to: a session with a server or a training run in the
  // background stayed on its daemon for days, through every later update.)
  const MOVED = 'This session has moved to the new daemon';
  const SENT = Symbol('reply already sent');
  const clients = new Set(); // every connection (the UI's pipes, and a new daemon adopting our sessions)
  const moving = new Map(); // sid -> promise, settled once the new daemon has been told
  const movedAway = (sid) => moving.has(sid);

  const liveOwn = () => [...context.sessions.values()].filter((s) => context.alive(s) && !moving.has(s.id));
  const { btwBusy } = context;
  // Its engine is doing something: a turn, a question, a message held or queued, a report to send, a background task.
  const working = (s) => !!s.hold || s.state === 'running' || s.state === 'waiting' || s.pending?.size || s.outbox?.length || s.reports?.length || context.core.tasksOf(s).length;
  // The heartbeat of a session at work (a turn, or tasks it left running): the page says when it stops coming.
  every('heartbeat', 3000, () => { // (the tests: fire('heartbeat'))
    for (const s of context.sessions.values()) {
      if (!context.alive(s) || !(s.state === 'running' || s.state === 'waiting' || context.core.tasksOf(s).length)) continue;
      partial(s.id, { op: 'tick', turnStart: s.turnStart, at: Date.now() });
    }
  });
  // Something of the session is going on: that, or a process it left running.
  const busy = (s) => working(s) || context.procsOf(s).length;
  const quiet = (s) => !busy(s) && !btwBusy(s);

  async function handOver(s) {
    let told;
    moving.set(s.id, new Promise((r) => (told = r)));
    try {
      const data = await context.core.handover(s); // (its engine's side has stopped: two of them must never write one conversation)
      if (!data) return;
      context.sessions.delete(s.id);
      if (retiring.target) reply(retiring.target, { type: 'handover', sid: s.id, ...data });
      else context.log(`[${s.id}] closed while no new daemon was connected: it shows as detached there`);
      context.log(`[${s.id}] handed over`);
    } catch (e) { context.log(`[${s.id}] handover:`, e.message); }
    finally { moving.delete(s.id); told(); }
  }

  let handing = false;
  async function tryHandover() {
    if (!retiring?.ready || handing) return;
    handing = true;
    try {
      // (each looked at again when its turn comes: one detached, archived or busy since the list was made stays)
      for (const s of liveOwn()) if (context.alive(s) && !moving.has(s.id) && context.core.canMove(s) && !btwBusy(s) && retiring.ready) await handOver(s);
      if (retiring.ready && !liveOwn().length && !btwBusy()) {
        context.log('retired: every session has moved to the new daemon');
        fs.rmSync(retiring.sock, { force: true });
        reply(retiring.target, { type: 'retired' });
        setTimeout(() => process.exit(0), 300);
      }
    } finally { handing = false; }
  }

  // Whether the release of daemon.mjs `file` runs the engines installed here and those of the sessions it is to take
  // over: '' if so, else why not (its --check-engines). With one that can't, every session it took over would fail at once. An install checks
  // that, but a release can break after it. 25 s: the client gives up on a command after 30. Of what it printed, the
  // line that says why: its own, or the error a release that can't even load dies of (Node ends with its version).
  function releaseCheck(file) {
    return fs.readFileSync(file, 'utf8').includes("'--check-engines'") ? ['--check-engines', [...new Set(liveOwn().map((s) => s.engine))].join(',')] : null;
  }
  const releaseCli = (file, check = releaseCheck(file)) => !check ? Promise.resolve('')
    : new Promise((resolve) => execFile(process.execPath, [file, ...check], { cwd: path.dirname(file), timeout: 25000 }, (e, _out, err) => {
      const said = String(err).split('\n').map((l) => l.trim()).filter(Boolean);
      resolve(!e ? '' : said.find((l) => /^\w*Error\b/.test(l)) || said.filter((l) => !/^Node\.js v\d/.test(l)).pop()
        || (e.killed ? 'its engines did not answer in 25 s' : e.message));
    }));

  Object.assign(context.handlers, {
    // From the client's update: start `daemon` (the new release) and hand every session over to it, once
    // its engines are known to run (releaseCheck; otherwise nothing changes, and this daemon goes on serving).
    // Asked again before a new daemon has adopted us (the last one died starting, say): start it again.
    // (One that is still starting keeps the lock or the socket, so the second one just exits.)
    async retire(c, { daemon }) {
      const file = fs.realpathSync(String(daemon || '')); // its release's own path, so `ps` shows which release runs
      if (retiring?.target) return { sock: retiring.sock, already: true };
      const why = await releaseCli(file);
      if (why) { context.log('not retiring:', why); throw new Error(why); }
      if (retiring?.target) return { sock: retiring.sock, already: true }; // (adopted meanwhile)
      if (!retiring) {
        claimHost(); // (under this machine's name as it is now: the new daemon compares it with its own)
        const sock = path.join(context.DIR, `old-${context.BOOT.slice(0, 8)}.sock`); // short: socket paths are limited to ~100 bytes
        fs.renameSync(context.SOCK, sock); // still listening, under the new name
        releaseLock(); // the main socket is the new release's now
        retiring = { sock, target: null, ready: false };
        every('handover', 1000, tryHandover); // (a look each second for sessions gone quiet)
      }
      const out = fs.openSync(path.join(context.DIR, 'daemon.log'), 'a');
      spawn(process.execPath, [file], { detached: true, stdio: ['ignore', out, out], cwd: context.DIR, env: { ...process.env, IRO_TAKEOVER_ENGINES: [...new Set(liveOwn().map((s) => s.engine))].join(',') } }).unref();
      fs.closeSync(out);
      context.log('retiring: started', file);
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
        events: context.events.filter((e) => ids.has(e.sid)),
      } });
      context.subscribers.add(c); // right after the snapshot: no event falls in between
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
  function relayEvent(e, link, replay = false) {
    if (link) link.seen = Math.max(link.seen, e.seq); // (its own numbering: a re-adoption skips what came already)
    const { type, seq: was, ...rest } = e;
    const ev = { type: 'event', seq: context.nextSequence(), ...rest };
    if (link) {
      let map = relayedSeqs.get(link.path);
      if (!map) relayedSeqs.set(link.path, (map = new Map()));
      if (rest.kind === 'user_text') map.set(was, ev.seq);
      // (one whose message never came here: from the first of ours that came after it there)
      if (rest.kind === 'rewound') ev.from = map.get(rest.from) ?? [...map].find(([o]) => o > rest.from)?.[1] ?? ev.seq;
    }
    logged(ev, replay);
  }

  // An old daemon that doesn't answer within ADOPT_MS is left out: a new daemon never waits on one for good
  // (the page would get no hello, and the update would never finish). Its sessions come back with the
  // next update.
  const ADOPT_MS = 15000;
  function adoptFrom(sockPath, seen = 0) {
    return new Promise((resolve) => {
      const sock = net.connect(sockPath);
      const link = { sock, path: sockPath, pid: 0, seen, adopted: false, pending: new Map(), nextId: 1, adoptId: 0 };
      const timer = setTimeout(() => { context.log('no answer from', path.basename(sockPath), '(left out)'); sock.destroy(); resolve(); }, ADOPT_MS);
      link.request = (cmd) => new Promise((done) => {
        if (sock.destroyed) return done({ error: 'The previous daemon stopped' });
        const id = link.nextId++;
        link.pending.set(id, done);
        sock.write(context.line({ ...cmd, id }));
      });
      sock.setEncoding('utf8');
      sock.on('connect', () => {
        links.add(link);
        link.adoptId = link.nextId++;
        link.pending.set(link.adoptId, (m) => {
          clearTimeout(timer);
          if (m.error) { context.log('cannot adopt from', path.basename(sockPath), m.error); sock.end(); return resolve(); }
          // Handled in line order (not after an await), so none of the live events that follow is missed.
          for (const x of m.data.sessions) remote.set(x.sid, { link, engine: x.engine, nativeSessionId: x.nativeSessionId || null });
          for (const e of m.data.events) if (e.seq > link.seen) relayEvent(e, link, true); // (its log so far: the past)
          link.adopted = true;
          context.log(`adopted ${m.data.sessions.length} running session(s) from ${path.basename(sockPath)}`);
          resolve();
        });
        sock.write(context.line({ type: 'adopt', id: link.adoptId }));
      });
      sock.on('data', lines((l) => fromUpstream(link, l)));
      sock.on('error', (e) => {
        context.log('cannot reach the retiring daemon at', path.basename(sockPath), e.code || e.message);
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
    if (m.type === 'hello') { link.pid = m.pid; link.maxImages = m.maxImages || MAX_IMAGES_BEFORE; }
    else if (m.type === 'reply') {
      const done = link.pending.get(m.id);
      if (done) { link.pending.delete(m.id); done(m); }
    } else if (m.type === 'event' && !r && m.kind === 'created' && links.has(link) && m.sid && !context.sessions.has(m.sid)) {
      // A session started there after we took over its log (a queued /branch or /clear that ran there, a reattach
      // just before the switch): ours to relay, and to take over when it is handed on.
      remote.set(m.sid, { link, engine: m.engine, nativeSessionId: m.nativeSessionId || null });
      relayEvent(m, link);
    } else if (m.type === 'event' && r?.link === link) {
      if (m.kind === 'init' && m.nativeSessionId) r.nativeSessionId = m.nativeSessionId;
      if (m.kind === 'closed') r.closed = true;
      relayEvent(m, link);
    } else if (m.type === 'partial' && r?.link === link) {
      context.toSubscribers(context.line(m));
    } else if (m.type === 'handover' && r?.link === link) {
      remote.delete(m.sid);
      // Detached there before it moved: it stays so here, with no CLI for a row the page shows closed.
      if (r.closed) { context.log(`[${m.sid}] handed over detached: not started`); return; }
      // (one of an engine this daemon has not)
      if (!context.core.has(m.engine)) { context.log(`[${m.sid}] handed over, but cannot be taken over: detached`); return void emit(m.sid, { kind: 'closed' }); }
      const transfer = context.core.takeOver(m).then(() => context.log(`[${m.sid}] taken over from the previous daemon`), (e) => { emit(m.sid, { kind: 'error', text: e.message }); emit(m.sid, { kind: 'closed' }); });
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
    if (link.adopted && link.pid && link.pid !== process.pid && context.pidAlive(link.pid) && left.some(([, r]) => !r.closed)) {
      context.log(`lost the link to ${path.basename(link.path)}, which still runs`);
      if (!retiring && !context.exiting) later('readopt', 1000, () => readopt(link, left));
      return;
    }
    // It went away with sessions still on it (killed, crashed): they show as detached, ready to reattach.
    for (const [sid, r] of left) { remote.delete(sid); if (!r.closed) emit(sid, { kind: 'closed' }); }
  }
  async function readopt(link, left) {
    if (retiring || context.exiting) return;
    await adoptFrom(link.path, link.seen);
    const now = [...links].find((l) => l.path === link.path && l.adopted);
    now?.sock.write(context.line({ type: 'adopted' }));
    // What it no longer runs (closed or ended meanwhile, or it's gone): detached.
    for (const [sid, r] of left) if (remote.get(sid) === r) { remote.delete(sid); if (!r.closed) emit(sid, { kind: 'closed' }); }
  }

  // A command for a session on a retiring daemon goes there; its reply comes back as ours.
  async function forward(c, cmd, link) {
    const { id, ...asked } = cmd;
    // (the page goes by our limit; that daemon would drop the images beyond its own without a word)
    if (cmd.type === 'send' && cmd.images?.length > link.maxImages) return reply(c, { type: id != null ? 'reply' : 'error', id, [id != null ? 'error' : 'text']: `At most ${link.maxImages} images per message until this session has moved to the updated server (once it is idle)` });
    const r = await link.request(asked);
    if (r.error === MOVED) return dispatch(c, cmd); // it moved here meanwhile (the handover came first)
    if (id != null) reply(c, { type: 'reply', id, ...(r.error != null ? { error: r.error } : { data: r.data ?? null }) });
    else if (r.error != null) reply(c, { type: 'error', text: r.error });
  }

  // Releases (client/client.mjs installs each into releases/r<time>): keep this one, the one `current`
  // points to, any a running process uses, and the newest two. What a failed install could not remove
  // (failed-r<time>, install.sh) goes too.
  function pruneReleases() {
    const root = path.join(context.DIR, 'releases');
    let names;
    try { names = fs.readdirSync(root); } catch { return; }
    for (const n of names.filter((n) => /^failed-r\d+$/.test(n))) remove(root, n);
    names = names.filter((n) => /^r\d+$/.test(n)).sort();
    const keep = new Set(names.slice(-2));
    keep.add(context.RELEASE);
    try { keep.add(path.basename(fs.realpathSync(path.join(context.DIR, 'current')))); } catch {}
    let ps;
    try { ps = execFileSync('ps', ['-eo', 'args'], { stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 << 20 }).toString(); } catch { return; }
    for (const n of names) if (ps.includes(`/releases/${n}/`)) keep.add(n);
    for (const n of names) if (!keep.has(n)) remove(root, n);
  }
  // (On an NFS home a folder can stay "not empty" for a moment after its files are removed: rm tries again;
  // one that still fails is left for the next prune and doesn't stop the others.)
  function remove(root, n) {
    try { fs.rmSync(path.join(root, n), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); context.log('removed old release', n); }
    catch (e) { context.log(`could not remove old release ${n} (${e.code || e.message}); trying again next time`); }
  }

  return {
    get retiring() { return retiring; },
    forward,
    adoptFrom,
    pruneReleases,
    get movedAway() { return movedAway; },
    get remote() { return remote; },
    get moving() { return moving; },
    get links() { return links; },
    get liveOwn() { return liveOwn; },
    get transferring() { return transferring; },
    get MOVED() { return MOVED; },
    get SENT() { return SENT; },
    get clients() { return clients; },
    get btwBusy() { return btwBusy; },
    get busy() { return busy; },
    get quiet() { return quiet; }
  };
}
