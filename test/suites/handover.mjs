// Rolling updates ("Update server") never interrupt a session. A busy one (a question pending) stays on its
// daemon, still usable from the page, until it is answered and idle; an idle one moves over at once, keeping
// its sid and its conversation; what sessions left running goes on. The page sees one daemon and one event
// log with nothing missing or doubled throughout, over several updates in a row. Then Detach from the page: a session that moved, one
// started on the new daemon, and one after the client restarted under the open page. (The update restarts
// the daemon from this checkout.)
import { PORT, log, check, until, startClient, openPage, eventStream, hold, cleanEnv, workDir, seen, endSuite, fire, logNow } from '../lib.mjs';
import { fakeSlack } from '../fakeslack.mjs';
import { lines } from '../../server/shared.mjs';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';

const DIR = process.env.IRO_DIR;
const WORK = workDir('work-handover');
const daemonLog = () => { try { return fs.readFileSync(path.join(DIR, 'daemon.log'), 'utf8'); } catch { return ''; } };
const takenOver = (sid) => daemonLog().split('\n').filter((l) => l.includes(`[${sid}] taken over`)).length;
const oldSocks = () => fs.readdirSync(DIR).filter((f) => /^old-[0-9a-f]{8}\.sock$/.test(f));
// Runs now the timers `name` of the retiring daemon listening on `sock` (one of oldSocks), as lib.mjs fire() does the
// main one's: its look for sessions gone quiet, which it has each second, comes at once. How many ran (0: it is gone).
const fireOld = (sock, name) => new Promise((resolve) => {
  const conn = net.connect(path.join(DIR, sock));
  let buf = '';
  const end = (n) => { conn.destroy(); resolve(n); };
  conn.on('error', () => end(0));
  conn.on('close', () => end(0));
  conn.setEncoding('utf8');
  conn.on('data', (d) => {
    buf += d;
    for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
      let m;
      try { m = JSON.parse(buf.slice(0, i)); } catch { continue; }
      if (m.type === 'hello') conn.write(JSON.stringify({ type: 'testFire', name, id: 1 }) + '\n');
      else if (m.type === 'reply' && m.id === 1) end(m.data ?? 0);
    }
  });
});

// A process as a session's Bash tool leaves it: the session's id in its environment, and the pid of a CLI
// that has exited (one that just did: a made-up pid can be a process that runs).
const gone = String(spawnSync('true').pid);
const left = [];
const leave = (cid) => {
  const p = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { env: { ...cleanEnv(), CLAUDE_CODE_SESSION_ID: cid, CLAUDE_PID: gone }, detached: true, stdio: 'ignore' });
  p.unref();
  left.push(p.pid);
  return p.pid;
};
const runsStill = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
process.on('exit', () => { for (const pid of left) try { process.kill(pid, 'SIGKILL'); } catch {} });

const slack = await fakeSlack(); // (B is forwarded to it, over the updates)
let { client, token, cmd } = await startClient(PORT, { env: cleanEnv({ IRO_TEST_SLACK_API: slack.api }), stdio: ['ignore', 'pipe', 'pipe'] });
client.stderr.on('data', (d) => log('client err:', d.toString().trim()));
const T = eventStream(PORT, token, cmd);
const { of, results, state, closed, claudeId, ask, lastText } = T;
// The request a session waits on ({ ev }), if any.
const question = (sid) => { const done = new Set(T.settled(sid).map((e) => e.ev.id)); return T.asks(sid).filter((e) => !done.has(e.ev.id)).pop(); };
const start = async (text, title) => {
  const sid = (await cmd({ type: 'new', cwd: WORK, text })).data.sid;
  await cmd({ type: 'rename', sid, title });
  return sid;
};
await until(() => T.up, 15000, 'transport up');

// B: idle, with something to remember and a job it left running. A and C: busy, a question each waits.
const B = await start('Remember the codeword PELICAN. Reply with just: ok', 'bravo');
const A = await start('Ask me which color I prefer, Red or Blue, then reply with just the one I picked.', 'alpha');
const C = await start('Ask me which fruit I prefer, Apple or Pear, then reply with just the one I picked.', 'charlie');
await until(() => results(B).length && state(B) === 'idle' && question(A) && question(C), 15000, 'B answered, A and C ask');
const qA = question(A), qC = question(C), cidB = claudeId(B), cidC = claudeId(C);
const jobB = leave(cidB);

// An update: the page is on the new daemon once its log has come again.
async function update(n) {
  const resets = T.resets;
  // (the client reconnects to the new daemon at once, not after its back-off: that timer is run as soon as it waits)
  let r = null;
  cmd({ type: 'deploy' }).then((x) => { r = x; });
  await until(async () => { await cmd({ type: 'testFire', name: 'reconnect' }); return r; }, 30000, `update ${n}: the switch ends`);
  check(r.error == null, `update ${n} goes through${r.error ? ': ' + r.error : ''}`);
  await until(() => T.resets > resets && T.up && question(C) && of(B).some((e) => e.kind === 'ev' && e.ev.type === 'turn.end'), 20000, `update ${n}: the page is on the new daemon`);
}

// B is forwarded to Slack. An update replays the old daemon's log in the new one: that is the past, and none of B's
// turns goes to its thread again (see the check after the updates).
await cmd({ type: 'slackSet', appToken: 'xapp-1-A0TEST-1234567890-abcdef', botToken: 'xoxb-1234567890-abcdefghij', userId: 'U0USER0001' });
const fwd = await cmd({ type: 'forwardStart', sid: B });
check(fwd.data?.sessions?.[0]?.cid === cidB, `B is forwarded to Slack (${JSON.stringify(fwd.data || fwd.error)})`);
const thread = slack.posts().find((p) => !p.thread_ts && /Forwarding since/.test(p.text))?.ts;
const inThread = () => { const m = new Map(); for (const p of slack.posts()) if (p.thread_ts === thread) m.set(p.ts, p.text); for (const u of slack.updates()) if (m.has(u.ts)) m.set(u.ts, u.text); return [...m.values()]; };

// ---- the first update: B moves, A and C stay ----
await update(1);
check(!closed(A) && !closed(C) && state(A) === 'waiting' && state(C) === 'waiting' && question(A)?.ev.id === qA.ev.id && question(C)?.ev.id === qC.ev.id,
  'A and C stay on the old daemon, their questions still pending');
await until(() => takenOver(B) >= 1, 15000, 'B moves to the new daemon at once');
const first = oldSocks();
check(first.length === 1, `the old daemon keeps running for A and C (${first.join(' ')})`);
check(runsStill(jobB), 'an update keeps what a session left running');
const saidB = await ask(B, 'What was the codeword?');
check(saidB === 'PELICAN' && !closed(B) && claudeId(B) === cidB, `B kept its sid, its Claude session and its conversation (${saidB})`);

// more images than the old daemon takes (it says how many in its hello): refused, not cut short there
const many = await cmd({ type: 'send', sid: C, text: 'x', images: Array(21).fill({ media_type: 'image/png', data: 'AA==' }) });
check(/At most 20 images .* until this session has moved/.test(many.error || ''), `a message with too many images for the old daemon is refused (${JSON.stringify(many)})`);

// A: answered through the new daemon (relayed to the old one), then it moves too
const answered = await cmd({ type: 'answer', sid: A, rid: qA.ev.id, answers: { [qA.ev.questions[0].id]: ['Blue'] } });
check(answered.error == null, `the answer reaches the old daemon${answered.error ? ': ' + answered.error : ''}`);
await until(() => results(A).length >= 1, 10000, 'A finishes its turn on the old daemon');
check(lastText(A) === 'Blue', `A's reply comes through the new daemon (${lastText(A)})`);
await until(async () => { await fireOld(first[0], 'handover'); return takenOver(A) >= 1; }, 15000, 'A moves once idle');
const saidA = await ask(A, 'Which color did I pick?');
check(saidA === 'Blue', `A kept its conversation (${saidA})`);

// ---- two more updates while C stays busy on the first daemon: it stays usable from the page ----
for (const n of [2, 3]) {
  await update(n);
  check(oldSocks().includes(first[0]) && !closed(C) && state(C) === 'waiting', `update ${n}: C still runs on the first daemon, its question pending`);
  const act = await cmd({ type: 'activity', sid: C });
  check(act.data?.state === 'waiting', `update ${n}: C answers commands (${JSON.stringify(act.data ?? act.error)})`);
  await until(() => takenOver(A) >= n && takenOver(B) >= n, 15000, `update ${n}: A and B moved over`);
  check(!!(await cmd({ type: 'activity', sid: B })).data, `update ${n}: B answers commands`);
  await until(() => oldSocks().length === 1, 10000, `update ${n}: only C's daemon is left (${oldSocks().join(' ')})`);
}

check(!!thread && await until(() => inThread().some((x) => /PELICAN/.test(x)), 15000) && inThread().filter((x) => /PELICAN/.test(x)).length === 1 && !inThread().some((x) => x.trim() === 'ok')
  && (await cmd({ type: 'forwardState' })).data.sessions.length === 1 && slack.posts().filter((p) => !p.thread_ts).length === 1,
  `over three updates B stays forwarded, and its thread has its one new turn once: the replayed logs are not news (${JSON.stringify(inThread())})`);
await cmd({ type: 'forwardStop', cid: cidB });

// ---- each update reads the conversations it hands over again: the log keeps only the last of the copies, and so does
// the client's (a connection used to take the whole history once for every update there had been) ----
await fire('compact');
let whole = [];
const rowOf = (sid) => whole.filter((e) => e.sid === sid);
const oneCopy = (sid) => rowOf(sid)[0]?.kind === 'created' && rowOf(sid).filter((e) => e.kind === 'created').length === 1;
await until(async () => { whole = await logNow(PORT, token); return oneCopy(A) && oneCopy(B); }, 5000);
check(oneCopy(A) && oneCopy(B), `after three updates the log has one copy of A and of B (${rowOf(A).filter((e) => e.kind === 'created').length}, ${rowOf(B).filter((e) => e.kind === 'created').length})`);
const saidIn = (sid) => rowOf(sid).filter((e) => e.kind === 'ev' && e.ev.type === 'item' && e.ev.kind === 'text' && e.ev.phase === 'end').map((e) => e.ev.text);
check(saidIn(B).join('|') === 'ok|PELICAN' && saidIn(A).join('|') === 'Blue|Blue', `… and it is the whole conversation (${saidIn(B).join('|')}; ${saidIn(A).join('|')})`);
check(rowOf(C).filter((e) => e.kind === 'created').length === 1 && !!question(C), 'C, never handed over, keeps its row and its question');

// The link to C's daemon breaks while that daemon runs on (something else adopts it): the main daemon takes
// it back, and C neither shows as detached nor gets its conversation twice.
const created = () => of(C).filter((e) => e.kind === 'created').length;
const nC = of(C).length;
const lost = () => daemonLog().split('\n').filter((l) => /lost the link to old-/.test(l)).length, lostBefore = lost(); // (the updates above lose it too, for a moment)
const thief = net.connect(path.join(DIR, first[0]));
let dropped = false;
thief.on('error', () => {});
thief.on('end', () => (dropped = true));
thief.resume();
thief.on('connect', () => thief.write(JSON.stringify({ type: 'adopt', id: 1 }) + '\n'));
await until(() => lost() > lostBefore, 5000, 'the main daemon notices the lost link');
await fire('readopt'); // (it adopts it again a moment later: now)
await until(() => dropped, 5000, 'it adopts that daemon again');
thief.destroy();
await until(async () => (await cmd({ type: 'activity', sid: C })).data?.state === 'waiting', 5000, 'C answers commands again');
check(!closed(C) && created() === 1 && of(C).length === nC, `C is not detached, nor drawn twice (closed=${closed(C)} created=${created()} events ${nC} -> ${of(C).length})`);

// C detached three daemons later: the first daemon exits, and a reattach starts it here (not the closed sid back)
const c = await cmd({ type: 'close', sid: C });
check(c.error == null, `C detaches${c.error ? ': ' + c.error : ''}`);
await until(() => closed(C), 10000, 'C shows as detached');
await until(async () => { await fireOld(first[0], 'handover'); return !oldSocks().length && /retired: every session/.test(daemonLog()); }, 15000, 'the first daemon exits once C is gone');
const rc = await cmd({ type: 'resume', engine: 'claude', nativeSessionId: cidC, cwd: WORK, title: 'charlie' });
const C2 = rc.data?.sid;
check(rc.error == null && C2 && C2 !== C && !rc.data.existing, `C reattaches under a new sid (${JSON.stringify(rc.data ?? rc.error)})`);
await until(() => of(C2).some((e) => e.kind === 'created'), 10000, 'the reattached C is listed');
// (seqs alone don't say it: an update leaves gaps where the copies went. So: all the daemon has in its log, the page has.)
const daemonLogNow = () => new Promise((resolve) => {
  const conn = net.connect(path.join(DIR, 'daemon.sock')), evs = [];
  conn.setEncoding('utf8');
  conn.on('data', lines((l) => {
    const m = JSON.parse(l);
    if (m.type === 'hello') conn.write(JSON.stringify({ type: 'sync', since: 0 }) + '\n' + JSON.stringify({ type: 'ping', id: 1 }) + '\n');
    else if (m.type === 'event') evs.push(m);
    else if (m.type === 'reply' && m.id === 1) { conn.destroy(); resolve(evs); }
  }));
});
const inLog = await daemonLogNow(), has = () => { const got = new Set(T.events.map((e) => e.seq)); return inLog.filter((e) => !got.has(e.seq)); };
await until(() => !has().length, 5000);
check(inLog.length > 20 && !has().length && T.dupes === 0 && T.events.every((e, i) => !i || e.seq > T.events[i - 1].seq), `one event log throughout, nothing missing or doubled (${inLog.length} in it, ${has().length} missing, ${T.dupes} doubled)`);
check(!closed(A) && !closed(B), 'A and B were never detached');

// ---- Detach from the page, in a browser that has stopped the page's own dialogs (every native confirm()
// answers "cancel" unseen): one that moved three times (B), one started on the newest daemon (D) ----
const D = await start('Reply with just: delta', 'delta');
await until(() => results(D).length, 10000, 'D answered');
const { browser, page, pageErrors } = await openPage(PORT); // (not the console's: the restart below cuts the old stream)
const detach = async (sid, title, stream = T) => {
  await page.locator('.sess', { hasText: title }).first().click();
  await page.waitForFunction((t) => document.getElementById('title').textContent === t && document.getElementById('closeSess').textContent === 'Detach' && !document.getElementById('closeSess').disabled, title, { timeout: 10000 });
  await hold(page, '#closeSess');
  check(await until(() => stream.closed(sid), 10000), `${title}: Detach from the page detaches it`);
};
await detach(B, 'bravo');
check(await until(() => !runsStill(jobB), 5000), 'bravo: what it left running stops with it');
await detach(D, 'delta');
// One that got away all the same is listed under its session's name and folder.
const stray = leave(cidB);
const listed = async () => ((await cmd({ type: 'leftRunning' })).data || []).find((g) => g.cid === cidB);
const g = await until(listed, 5000) && await listed();
check(g?.title === 'bravo' && g.cwd === WORK && g.procs.some((p) => p.pid === stray), `Left running names its session (${JSON.stringify(g)})`);

// The client is restarted (a new token) while the page stays open: the page reconnects by itself, and Detach
// works again. (It used to stay "not connected", every button disabled, until reloaded by hand.)
const exited = new Promise((r) => client.once('exit', r));
client.kill('SIGTERM');
await exited;
await seen(page.locator('#conn .dot:not(.up)'), 5000);
const api = await startClient(PORT, { stdio: ['ignore', 'pipe', 'pipe'], fresh: false }); // (the daemon runs on)
client = api.client;
check(await seen(page.locator('#conn .dot.up'), 15000), 'after a client restart the open page reconnects by itself');
const T2 = eventStream(PORT, api.token);
await until(() => T2.up, 10000, 'the new client\'s stream');
await api.cmd({ type: 'rename', sid: A, title: 'alpha2' });
check(await seen(page.locator('.sess', { hasText: 'alpha2' }), 10000), 'its stream picks up again by itself (a rename shows)');
await detach(A, 'alpha2', T2);

slack.close();
await endSuite({ browser, client, errors: pageErrors });
