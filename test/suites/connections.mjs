// The client's connections by themselves (client/connections.mjs; no client process, no browser), to a daemon played here:
// a server left and come back to is shown from what was kept of it and asked only for what is new; a log cut off on its
// way goes on from there; the computer back from sleep keeps a connection that lived through it, and tries the others at
// once; an ssh that hangs is given up sooner than a login.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { REPO, check, until, outDir, finish } from '../lib.mjs';
import { createConnections } from '../../client/connections.mjs';
import { PROTOCOL, lines, fireTimers, moveClock } from '../../server/shared.mjs';

const dir = process.env.IRO_DIR, sock = path.join(dir, 'd.sock'), bin = path.join(outDir(), 'conn-bin'), hangs = path.join(bin, 'hangs');

// ---- the daemon: its log is `log`; `mute`: it takes what comes and says nothing; `cut`: it hangs up after so many events ----
const daemon = { boot: 'one', log: [], mute: false, cut: 0, syncs: [], socks: new Set() };
const event = (sid, kind, more = {}) => { const e = { type: 'event', seq: daemon.log.length + 1, sid, kind, ts: 1, ...more }; daemon.log.push(e); return e; };
net.createServer((s) => {
  daemon.socks.add(s);
  s.on('close', () => daemon.socks.delete(s));
  s.on('error', () => {});
  s.setEncoding('utf8');
  const say = (m) => { if (!daemon.mute) s.write(JSON.stringify(m) + '\n'); };
  say({ type: 'hello', boot: daemon.boot, protocol: PROTOCOL, home: '/h', user: 'u', commands: [] });
  s.on('data', lines((l) => {
    const m = JSON.parse(l);
    if (m.type === 'sync') {
      daemon.syncs.push(m.since);
      const rest = daemon.log.filter((e) => e.seq > (m.boot === daemon.boot ? m.since : 0));
      if (daemon.cut) { const n = daemon.cut; daemon.cut = 0; for (const e of rest.slice(0, n)) say(e); daemon.mute = true; return s.end(() => { daemon.mute = false; }); }
      for (const e of rest) say(e);
    } else if (m.id != null) say({ type: 'reply', id: m.id, data: null });
  }));
}).listen(sock);

// ssh: hangs before it is in while the file `hangs` is there; else it says so, as attachCmd does, and is the way to the daemon.
fs.mkdirSync(bin, { recursive: true });
fs.writeFileSync(path.join(bin, 'pipe.mjs'), `import net from 'node:net'; const s = net.connect(${JSON.stringify(sock)}); process.stdin.pipe(s); s.pipe(process.stdout); s.on('close', () => process.exit(0));\n`);
fs.writeFileSync(path.join(bin, 'ssh'), `#!/bin/sh\n[ -e '${hangs}' ] && exec sleep 600\necho\nexec '${process.execPath}' '${path.join(bin, 'pipe.mjs')}'\n`, { mode: 0o755 });
process.env.PATH = bin + path.delimiter + process.env.PATH;

const conns = createConnections({ dir, sock, serverDir: path.join(REPO, 'server'), attachCmd: () => 'attach', shipCode: () => '', targets: { rememberTarget() {}, picked: (id) => id === 'ssh:far' } });
const none = async () => {};
conns.setParts({
  updates: { busy: () => false, down() {}, view: () => ({}), stale: () => false, deploying: () => false, setInstalled() {}, installOnce() {} },
  ports: { open() {}, drop() {}, list: () => null }, peers: {}, usage: { forgetAccounts() {}, syncUsageSoon() {} }, settings: { slackTo: none, styleTo: none },
});
// A page on server `id`, as main.mjs gives it its stream: what it has been told since its last reset.
function page(id) {
  const p = { events: [], resets: 0, up: false, ups: [], close: null }; // (ups: how many events it had each time it was told the server is up)
  const out = { json(text) {
    const m = JSON.parse(text);
    if (m.type === 'reset') { p.events = []; p.resets++; }
    if (m.type === 'event') p.events.push(m.seq);
    if (m.type === 'transport') { p.up = m.up; if (m.up) p.ups.push(p.events.length); }
  } };
  const c = conns.getConn(id);
  conns.sendLog(out, c);
  conns.watch(c, out, (fn) => { p.close = fn; });
  return p;
}
const seqs = (n) => Array.from({ length: n }, (_, i) => i + 1).join();

// ---- a server left, and come back to ----
event('a', 'created'); event('a', 'state', { state: 'idle' });
let far = page('ssh:far');
await until(() => far.up, 10000, 'the host is connected');
check(far.events.join() === seqs(2) && daemon.syncs.at(-1) === 0, `at first it takes the whole log (since ${daemon.syncs.at(-1)})`);
far.close();
fireTimers('drop');
check(!conns.get('ssh:far'), 'with no page on it, the connection is let go');
event('a', 'state', { state: 'running' });
far = page('ssh:far');
check(far.events.join() === seqs(2) && !far.up, `back on it, the page has what was kept at once, before the host answers (${far.events.join()})`);
await until(() => far.up && far.events.length === 3, 10000, 'the host is connected again');
check(daemon.syncs.at(-1) === 2 && far.events.join() === seqs(3) && far.resets === 0, `only what is new comes (since ${daemon.syncs.at(-1)}: ${far.events.join()})`);

// a daemon started anew meanwhile has another log: what was kept is dropped
far.close();
fireTimers('drop');
Object.assign(daemon, { boot: 'two', log: [] });
event('b', 'created');
far = page('ssh:far');
await until(() => far.up, 10000, 'the new daemon is connected');
check(far.events.join() === '1' && far.resets === 1 && conns.get('ssh:far').cache.length === 1, `a new daemon's log replaces it (${far.events.join()}, ${far.resets} reset)`);

// ---- a log cut off on its way: the next connection goes on from there, and the page is up only once it has all ----
Object.assign(daemon, { boot: 'three', log: [], cut: 3 });
for (let i = 0; i < 6; i++) event('c', i ? 'state' : 'created');
far.ups = [];
for (const s of daemon.socks) s.destroy();
await until(() => { fireTimers('reconnect'); return far.up && far.events.length >= 6; }, 10000, 'the rest of the log');
check(daemon.syncs.includes(3) && far.events.join() === seqs(6) && far.ups.join() === '6', `it is asked from where it broke off (since ${daemon.syncs.slice(-3).join()}), and complete when the page is up (${far.events.join()}; up with ${far.ups.join()})`);

// ---- back from sleep ----
far.ups = [];
const pipe = conns.get('ssh:far').pipe;
moveClock(10 * 60e3);
fireTimers('beat'); // (by the clock nobody has answered for ten minutes)
const heard = () => Date.now() + 10 * 60e3 - pipe.heard < 5000;
await until(heard, 5000, 'its answer');
fireTimers('beat');
check(heard() && conns.get('ssh:far').pipe === pipe && !far.ups.length, 'a connection that lived through the sleep is asked, and kept');

// … one that did not is dropped a few seconds after, not three heartbeats
daemon.mute = true;
moveClock(10 * 60e3);
fireTimers('look');
moveClock(4000);
fireTimers('beat');
check(conns.get('ssh:far').pipe === pipe, 'one that says nothing gets a moment');
moveClock(2000);
fireTimers('beat');
check(await until(() => conns.get('ssh:far').pipe !== pipe, 5000), '… and is then made again');

// … and one waiting for its next attempt, however long, is tried at once
daemon.mute = false;
const c = conns.get('ssh:far');
await until(() => { fireTimers('reconnect'); return c.up; }, 10000, 'connected again');
c.retry = 1e6;
c.pipe.drop();
await until(() => c.reconnectTimer, 5000, 'it waits for its next attempt');
moveClock(60e3);
fireTimers('look');
check(await until(() => c.up, 10000) && c.loginMs > 0, 'back from sleep, the wait for the next attempt is over');

// ---- an ssh that hangs before it is in ----
fs.writeFileSync(hangs, '');
c.pipe.drop();
await until(() => { fireTimers('reconnect'); return c.pipe && !c.pipe.hello; }, 5000, 'an attempt that hangs');
const stuck = c.pipe;
// (the clock in steps shorter than what counts as a sleep)
const pass = (s) => { for (let i = 0; i < s; i += 10) { moveClock(10e3); fireTimers('look'); fireTimers('beat'); } };
pass(20);
check(c.pipe === stuck && !stuck.why, 'an ssh that takes its time is waited for');
fs.rmSync(hangs);
pass(20);
check(/^No answer from far in the 30s since connecting$/.test(stuck.why || ''), `one that hangs far longer than it ever took is given up (${stuck.why})`);
check(await until(() => { fireTimers('reconnect'); return c.up; }, 10000), '… and the next one gets in');
finish();
