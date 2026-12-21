// IroWell's tools (server/tools.mjs): a session lists, reads and sends a message to the user's other sessions, in its
// own folder, in another folder (the user allows it first, in the page, for a while), and on another server through
// the client. On the fake engine, which calls the tools as a model would ("Use read_session {…}"); the other server is a
// fake ssh host.
import { PORT, check, until, finish, startClient, eventStream, fakeHost, killDaemon, onFakes, workDir, daemonAsk, fire, fireClient } from '../lib.mjs';
import { GRANT_MS } from '../../server/shared.mjs';
import path from 'node:path';

onFakes();
const HERE = workDir('peers-here'), THERE = workDir('peers-there'), FAR = workDir('peers-far');
const { dir: RDIR, env } = fakeHost('peerbox', { extra: { IRO_NO_USAGE_RECORD: '1', IRO_SEND_WAIT_MS: '3000' } }); // (the leave, and the pause after a no: their own lengths, run out at once below)

const { client, token, req } = await startClient(PORT, { env });
// (to this machine's daemon, whichever server was picked last)
const cmd = (body) => req('POST', '/cmd', { headers: { 'content-type': 'application/json', 'x-token': token, 'x-target': 'local' }, body: JSON.stringify(body) }).then((r) => JSON.parse(r.body));
try {
  const st = eventStream(PORT, token, cmd);
  await until(() => st.up, 30000, 'this machine is connected');
  // The page is asked to allow a reach (client/main.mjs, allowPeer): this answers the next one, as the user would.
  const asked = () => st.msgs.filter((m) => m.type === 'peerAllow');
  const answer = async (allow) => {
    const n = asked().length;
    await until(() => asked().length > n, 20000, 'the page is asked to allow it');
    const m = asked().at(-1);
    await cmd({ type: 'peerAllow', id: m.id, allow });
    return m;
  };
  // A session of the fake engine, its first turn over: its sid and native id.
  const open = async (cwd, text) => {
    const { data } = await cmd({ type: 'new', engine: 'fake-a', cwd, text });
    await until(() => st.results(data.sid).length && st.claudeId(data.sid), 10000, `the session in ${path.basename(cwd)} answered`);
    return { sid: data.sid, id: st.claudeId(data.sid) };
  };
  // One of IroWell's tools, called by session `sid`: what it said.
  const ends = (sid) => st.tools(sid, (ev) => ev.phase === 'end' && ev.tool === 'mcp');
  const use = async (sid, tool, args = {}) => {
    const n = ends(sid).length, turns = st.results(sid).length;
    await cmd({ type: 'send', sid, text: `Use ${tool} ${JSON.stringify(args)}` });
    await until(() => ends(sid).length > n && st.results(sid).length > turns, 30000, `${tool} answers`);
    const ev = ends(sid).at(-1).ev;
    return { out: ev.output || '', failed: !!ev.failed, name: ev.name };
  };

  const B = await open(THERE, 'Reply with just: ZEBRA loss 0.0421');
  const A = await open(HERE, 'Reply with just: ready');
  const A2 = await open(HERE, 'Reply with just: GIRAFFE in the same folder');

  // ---- on this server ----
  const list = await use(A.sid, 'list_sessions');
  check(list.name === 'irowell: list_sessions' && list.out.includes(B.id) && list.out.includes(THERE) && new RegExp(`${A.id} .*\\n.*← this session`).test(list.out),
    `the session lists the sessions here, itself marked (${list.out.replace(/\n/g, ' | ').slice(0, 300)})`);
  const found = await use(A.sid, 'list_sessions', { query: 'peers-there' });
  check(found.out.includes(B.id) && !found.out.includes(A.id), 'and finds one by its folder');
  // its own folder: not asked
  const same = await use(A.sid, 'read_session', { session: A2.id.slice(0, 8) });
  check(!asked().length && /GIRAFFE in the same folder/.test(same.out) && same.out.startsWith(`${A2.id} · `), `a session in its own folder is read without asking, by the start of its id (${same.out.slice(0, 200)})`);
  const self = await use(A.sid, 'read_session', { session: A.id });
  check(self.failed && /this session itself/.test(self.out), `not itself (${self.out})`);
  const none = await use(A.sid, 'read_session', { session: 'ffffffff' });
  check(none.failed && /No session here has an id that starts with "ffffffff"/.test(none.out), `an id nobody has is said to be (${none.out})`);
  // what it runs now beside its turn, as its Tasks tab lists it
  await cmd({ type: 'send', sid: A2.sid, text: 'Leave nightly sweep running' });
  await until(() => st.results(A2.sid).length > 1, 10000, 'the session leaves a task running');
  const running = await use(A.sid, 'read_session', { session: A2.id, view: 'tasks' });
  const counted = await use(A.sid, 'read_session', { session: A2.id });
  check(/ · 1 background task running · /.test(running.out) && /^shell +nightly sweep\n +running for \d+s$/m.test(running.out) && / · 2 turns · 1 background task running · /.test(counted.out),
    `its background tasks are listed, and the outline's head counts them (${running.out.split('\n').slice(2).join(' | ')})`);

  // another folder: the user is asked; no, then (a while later) yes
  const no = answer(false);
  const denied = await use(A.sid, 'read_session', { session: B.id });
  const q = await no;
  check(q.from.server === 'local' && q.from.folder === HERE && q.to.folder === THERE && q.to.server === 'local' && /^read “/.test(q.what) && q.ms === GRANT_MS,
    `the page is shown which folder reaches into which, and what it wants (${JSON.stringify(q).slice(0, 240)})`);
  check(denied.failed && /did not allow this session to reach into/.test(denied.out), `what the user does not allow is not done (${denied.out})`);
  const again = await use(A.sid, 'read_session', { session: B.id });
  check(again.failed && /did not allow this folder's last reach/.test(again.out) && asked().length === 1, `and the next one, at once, is not asked (${again.out})`);
  check(await fireClient(PORT, 'peerDenied') === 1, 'a while after the no, it may be asked again'); // (the client's timer, run now)
  const yes = answer(true);
  const read = await use(A.sid, 'read_session', { session: B.id });
  await yes;
  check(!read.failed && /#1 .*Reply with just: ZEBRA loss 0\.0421\n +→ ZEBRA loss 0\.0421/.test(read.out), `allowed, the outline comes back (${read.out.slice(0, 300)})`);
  check(st.msgs.some((m) => m.type === 'peerAllowDone'), 'once answered, the other tabs are told (their dialogs close)');
  const turns = await use(A.sid, 'read_session', { session: B.id, view: 'turns', last: 1, tools: 'none' });
  const hits = await use(A.sid, 'read_session', { session: B.id, view: 'grep', pattern: 'zebra' });
  check(asked().length === 2 && /## Turn 1 .*\n\nUSER: Reply with just: ZEBRA[^]*ASSISTANT: ZEBRA loss 0\.0421/.test(turns.out) && /^#1 +ASSISTANT: ZEBRA loss/m.test(hits.out),
    `then it reads on without asking: turns in full, and grep (${hits.out.split('\n').slice(2).join(' | ')})`);

  // a message to it: a turn of its own there, shown as from this session
  const turnsB = st.results(B.sid).length;
  const sent = await use(A.sid, 'send_to_session', { session: B.id, text: 'What was the loss?\nSay it in a line.' });
  await until(() => st.results(B.sid).length > turnsB, 10000, 'the other session answers');
  const note = st.of(B.sid).find((e) => e.kind === 'notify');
  check(!sent.failed && /^Sent to “/.test(sent.out) && note?.source === 'session' && note.title === 'What was the loss?' && /^What was the loss\?\nSay it in a line\.\n\n— from “/.test(note.body) && asked().length === 2,
    `send_to_session runs a turn there, headed by the message from this session (${sent.out}; ${JSON.stringify(note).slice(0, 200)})`);
  const back = await use(A.sid, 'read_session', { session: B.id });
  check(/#2 .*ANOTHER SESSION \(.*\): What was the loss\?\n +→ OK/.test(back.out), `and reading it again shows the message and its answer (${back.out.split('\n').slice(-2).join(' | ')})`);

  // and one that waits for the answer (3 s here)
  const answered = await use(A.sid, 'send_to_session', { session: B.id, text: 'What is 6 times 7?', wait: true });
  check(/^“.*” \(.*\) answered:\n\n42$/.test(answered.out), `with wait, the answer comes back (${answered.out})`);
  const slowly = use(A.sid, 'send_to_session', { session: B.id, text: 'Answer slowly', wait: true });
  await until(async () => await fire('sendWait') === 1, 10000, 'the message is sent, and its answer waited for'); // (its 3 s are up at once)
  const slow = await slowly;
  check(/has not answered in 3 s: read its answer later/.test(slow.out), `one that takes longer is left to be read later (${slow.out})`);

  // the leave lapses GRANT_MS after it was last used (the client's timer, run now)
  check(await fireClient(PORT, 'peerGrant') === 1, 'the leave lapses a while after its last use');
  const later = answer(true);
  await use(A.sid, 'read_session', { session: B.id });
  check((await later).to.folder === THERE, 'once unused for a while, it is asked again');

  // ---- on another server, through the client ----
  check((await cmd({ type: 'connect', target: 'ssh:peerbox' })).error == null, 'the picker connects to peerbox');
  await until(async () => (await daemonAsk(RDIR, { type: 'ping' }))?.hello, 30000, 'peerbox runs');
  const far = await daemonAsk(RDIR, { type: 'new', engine: 'fake-a', cwd: FAR, text: 'Reply with just: OKAPI on peerbox' }, 10000);
  check(far?.data?.sid, `a session runs on peerbox (${far?.error || ''})`);
  let farId;
  await until(async () => { const r = await use(A.sid, 'list_sessions', { server: 'peerbox' }); farId = /^([0-9a-f-]{36}) /m.exec(r.out)?.[1]; return farId; }, 20000, 'peerbox lists its session');
  const servers = await use(A.sid, 'list_servers');
  check(/^local +this server/m.test(servers.out) && /^peerbox +connected$/m.test(servers.out), `the servers are listed (${servers.out.replace(/\n/g, ' | ')})`);
  const before = asked().length;
  const farYes = answer(true);
  const farRead = await use(A.sid, 'read_session', { server: 'peerbox', session: farId.slice(0, 8) });
  const fq = await farYes;
  check(asked().length === before + 1 && fq.to.server === 'peerbox' && fq.to.folder === FAR && /OKAPI on peerbox/.test(farRead.out) && /on [^ ]+ · Fake A/.test(farRead.out),
    `a session on peerbox is read once the user allows it (${farRead.out.slice(0, 200)})`);
  const farSent = await use(A.sid, 'send_to_session', { server: 'peerbox', session: farId, text: 'Hello from here' });
  await until(async () => /ANOTHER SESSION .*Hello from here\n +→ OK/.test((await use(A.sid, 'read_session', { server: 'peerbox', session: farId })).out), 15000, 'the session on peerbox answers the message');
  check(!farSent.failed && asked().length === before + 1, `and sent a message, which it answers, without asking again (${farSent.out})`);
  const farAnswer = await use(A.sid, 'send_to_session', { server: 'peerbox', session: farId, text: 'What is 6 times 7?', wait: true });
  check(/answered:\n\n42$/.test(farAnswer.out), `and its answer waited for, from another server too (${farAnswer.out})`);
  const nosuch = await use(A.sid, 'read_session', { server: 'nosuch', session: farId });
  check(nosuch.failed && /not connected to "nosuch" \(its other servers: peerbox\)/.test(nosuch.out), `an unknown server is refused, with the ones there are (${nosuch.out})`);
  // only the client carries a call to a server, with the folder the user allowed
  const old = await daemonAsk(RDIR, { type: 'sessionToolFor', tool: 'read_session', args: { session: farId }, to: FAR });
  check(/Only the IroWell client/.test(old?.error), `a connection that is no client is refused (${old?.error})`);
  const elsewhere = await daemonAsk(RDIR, { type: 'sessionToolFor', tool: 'read_session', args: { session: farId }, to: HERE }, 8000, {});
  check(/allowed a reach into .*, not /.test(elsewhere?.error), `nor into a folder the user didn't allow (${elsewhere?.error})`);

  // ---- no client: what needs the user says so ----
  st.req.destroy();
  if (client.exitCode === null) await new Promise((r) => { client.once('exit', r); client.kill(); });
  let alone; // (asked again until the daemon has seen the client go)
  await until(async () => /No IroWell client is connected/.test((alone = await daemonAsk(process.env.IRO_DIR, { type: 'sessionTool', sid: A.sid, tool: 'read_session', args: { session: B.id } }, 10000))?.error), 10000);
  const mine = await daemonAsk(process.env.IRO_DIR, { type: 'sessionTool', sid: A.sid, tool: 'read_session', args: { session: A2.id } }, 10000);
  check(/No IroWell client is connected/.test(alone?.error) && /GIRAFFE/.test(mine?.data?.text), `with no client, another folder is out of reach, its own folder not (${alone?.error})`);
} finally {
  client.kill();
  killDaemon(RDIR);
}
finish();
