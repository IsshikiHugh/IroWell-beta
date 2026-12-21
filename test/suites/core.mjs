// What IroWell does for every engine's sessions (server/core), through the daemon, with fake engines: the queue and the
// held message, requests to the user, going back, branching, ending and coming back, and refusing what an engine lacks.
import fs from 'node:fs';
import path from 'node:path';
import { check, eventStream, finish, fire, killDaemon, outDir, PORT, REPO, startClient, until } from '../lib.mjs';

const work = fs.mkdtempSync(path.join(fs.realpathSync(outDir()), 'core-'));
process.env.IRO_TEST_ENGINES = path.join(REPO, 'test/fixtures/fake-engines.mjs');
delete process.env.IRO_HOLD_MS; // (a message to an idle session is held the daemon's moment, 5 s: test/lib.mjs sends at once)
let { client, cmd, must, token } = await startClient(PORT);
let st = eventStream(PORT, token);
await until(() => st.up, 10000, 'the daemon');

const evs = (sid, type) => st.of(sid).filter((e) => e.kind === 'ev' && (!type || e.ev.type === type));
const ends = (sid) => evs(sid, 'turn.end').length;
const texts = (sid) => evs(sid, 'item').filter((e) => e.ev.kind === 'text' && e.ev.phase === 'end').map((e) => e.ev.text);
const asks = (sid) => evs(sid, 'ask').filter((e) => !evs(sid, 'ask.done').some((d) => d.ev.id === e.ev.id));
const sent = (sid) => st.of(sid).filter((e) => e.kind === 'user_text').map((e) => e.text);
const native = (sid) => st.of(sid).filter((e) => e.kind === 'init').pop()?.nativeSessionId;
const partials = (sid, op) => st.msgs.filter((m) => m.type === 'partial' && m.sid === sid && m.op === op);
// The held moment over now (server/core hold): a message to an idle session goes at once, as the suite does not test the moment there.
const go = () => fire('hold');
async function open(engine = 'fake-a', more = {}) { return (await must({ type: 'new', engine, cwd: work, blank: true, ...more })).sid; }
async function say(sid, text, more = {}) {
  const n = ends(sid);
  await must({ type: 'send', sid, text, ...more });
  await go();
  await until(() => ends(sid) > n && st.state(sid) === 'idle', 15000, `the turn of "${text}"`);
  return texts(sid).at(-1);
}

// ---- engines and what they say they can do ----
const engines = await must({ type: 'engines' });
check(engines.find((e) => e.id === 'fake-a')?.supports.fork === true && engines.find((e) => e.id === 'no-fork')?.supports.fork.why === 'this fake has no fork', 'the page can ask what each engine supports, and why not');
check((await must({ type: 'engine', engine: 'fake-a', op: 'models' })).models.length === 2, 'an engine’s own operation, by the contract’s name');
check(/has no model\.list/.test((await cmd({ type: 'engine', engine: 'no-model.list', op: 'models' })).error), 'one it lacks is refused with its reason');
check(/no such operation/.test((await cmd({ type: 'engine', engine: 'fake-a', op: 'start' })).error), 'and one that is IroWell’s to ask is no command');

// ---- one turn ----
const a = (await must({ type: 'new', engine: 'fake-a', cwd: work, text: 'Think, then say hello' })).sid;
await go();
await until(() => ends(a) === 1, 15000, 'the first turn');
{
  const l = st.of(a), at = (f) => l.findIndex(f);
  check(at((e) => e.kind === 'created') === 0 && at((e) => e.kind === 'init') > 0 && native(a), 'the row comes first, then the engine’s id');
  check(sent(a).length === 1 && evs(a, 'turn.start')[0].of === l.find((e) => e.kind === 'user_text').uuid && !evs(a, 'item').some((e) => e.ev.kind === 'user'), 'the message is shown once, and the turn says which one it answers');
  check(texts(a).at(-1) === 'hello' && evs(a, 'item').some((e) => e.ev.kind === 'thinking'), 'the reply and the thinking are in the log');
  check(partials(a, 'text').filter((p) => p.of === 'text').map((p) => p.text).join('') === 'hello', 'the text came in pieces, live only');
  check(evs(a, 'turn.end')[0].ms > 0 && evs(a, 'turn.end')[0].ev.how === 'done', 'the turn ends with how long it took');
  await until(() => st.state(a) === 'idle', 3000, 'idle after the turn');
  check(l.filter((e) => e.kind === 'meta' && e.title).pop()?.title === 'Think, then say hello', 'its title is the first message');
}
{
  const st = await must({ type: 'stats', sid: a });
  check(st.session.inTok > 0 && st.session.outTok > 0 && st.ctx.max === 200000, 'the tokens it used are counted, and how full its context is');
}

// ---- what a conversation is given ----
{
  await must({ type: 'choose', sid: a, model: 'small' });
  const r = await must({ type: 'setAccess', sid: a, access: { mode: 'auto' } });
  const given = JSON.parse(await say(a, 'What were you given?'));
  check(r.from === 'now' && given.model === 'small' && given.access?.mode === 'auto', `the model and the permissions chosen hold for the next message (${given.model}, ${JSON.stringify(given.access)})`);
  check(given.instructions.length > 100 && given.skills.some((x) => x.name === 'mermaid' && fs.existsSync(x.path)), 'it has IroWell’s system prompt and skills');
  check(/no option/.test((await cmd({ type: 'setAccess', sid: a, access: { mode: 'never' } })).error), 'a permission that does not exist is refused');
}

// ---- held, queued, stopped ----
{
  const s = await open();
  await must({ type: 'send', sid: s, text: 'too soon' });
  await until(() => sent(s).length === 1, 3000, 'the held message shows');
  const r = await must({ type: 'interrupt', sid: s, reclaim: true });
  await until(() => st.of(s).some((e) => e.kind === 'unsent'), 3000, 'it is taken back');
  check(r.unsent.text === 'too soon' && st.state(s) === 'idle' && !evs(s, 'turn.start').length, 'Stop within the held moment takes the message back, as if never sent');

  await must({ type: 'send', sid: s, text: 'Work for 4000' });
  await go();
  await until(() => evs(s, 'turn.start').length === 1, 5000, 'a long turn');
  for (const t of ['Reply with just: one', 'Reply with just: two', 'Reply with just: three']) await must({ type: 'send', sid: s, text: t });
  await until(() => st.queue(s).length === 3, 3000, 'three wait');
  const items = st.of(s).filter((e) => e.kind === 'queue').pop().items;
  await must({ type: 'queue', sid: s, op: 'remove', qid: items[0].qid });
  const t0 = Date.now();
  await must({ type: 'queue', sid: s, op: 'now', qid: items[2].qid });
  await until(() => ends(s) === 3 && st.state(s) === 'idle', 10000, 'the rest of the queue');
  check(evs(s, 'turn.end')[0].ev.how === 'interrupted' && Date.now() - t0 < 3500, 'Send now cuts the running turn short');
  check(JSON.stringify(texts(s).slice(-2)) === JSON.stringify(['three', 'two']), `it goes first, the others after it in their order (${texts(s)})`);
  check(!sent(s).includes('Reply with just: one') && !st.queue(s).length, 'the one removed was never sent');
}

// ---- the engine asks ----
{
  const s = await open();
  await must({ type: 'send', sid: s, text: 'Ask before rm x' });
  await go();
  await until(() => asks(s).length && st.state(s) === 'waiting', 5000, 'the request, and the session waits for you');
  await must({ type: 'answer', sid: s, rid: asks(s)[0].ev.id, choice: 'no', reason: 'Use mv instead' });
  await until(() => ends(s) === 1, 5000, 'the turn goes on');
  check(texts(s).some((t) => t.includes('Use mv instead')), 'a denial says what to do instead');
  check(/already been answered/.test((await cmd({ type: 'answer', sid: s, rid: 'x', choice: 'yes' })).error), 'a request that is gone says so');
  await must({ type: 'send', sid: s, text: 'Ask me' });
  await go();
  await until(() => asks(s).length, 5000, 'a question');
  await must({ type: 'answer', sid: s, rid: asks(s)[0].ev.id, answers: { colour: ['blue'] } });
  await until(() => ends(s) === 2, 5000, 'answered');
  check(texts(s).at(-1) === 'You chose blue.', 'an answer arrives');
  await must({ type: 'send', sid: s, text: 'Ask me' });
  await go();
  await until(() => asks(s).length, 5000, 'another question');
  await must({ type: 'interrupt', sid: s });
  await until(() => st.state(s) === 'idle', 5000, 'stopped');
  check(!asks(s).length && evs(s, 'ask.done').at(-1).ev.how === 'gone', 'a request goes with the turn that is stopped');
}

// ---- back, branch, end, again ----
let b;
{
  b = await open();
  await say(b, 'Reply with just: first');
  await say(b, 'Reply with just: second');
  await say(b, 'Reply with just: third');
  const starts = evs(b, 'turn.start');
  const next = (await must({ type: 'branch', sid: b, at: starts[0].ev.turn })).sid;
  await until(() => evs(next, 'turn.end').length === 1, 5000, 'the branch has its past');
  check(JSON.stringify(texts(next)) === '["first"]' && evs(next, 'item').every((e) => e.past) && native(next) !== native(b), 'a branch has the conversation up to the turn it was made at');
  check(await say(next, 'How many turns') === '1 before this one', 'and goes on from there');
  await must({ type: 'rewind', sid: b, turn: starts[1].ev.turn });
  const cut = st.of(b).find((e) => e.kind === 'rewound');
  check(st.of(b).find((e) => e.seq === cut?.from)?.text === 'Reply with just: second', 'going back cuts the log at the message of that turn');
  check(await say(b, 'How many turns') === '1 before this one', 'and the engine has forgotten it too');

  await must({ type: 'rename', sid: b, title: 'Mine' });
  await must({ type: 'setColor', sid: b, color: 'teal' });
  const id = native(b);
  await must({ type: 'close', sid: b });
  await until(() => st.closed(b), 5000, 'detached');
  check(/not running/.test((await cmd({ type: 'send', sid: b, text: 'x' })).error), 'a detached session takes no message');
  const hist = await must({ type: 'history', engine: 'fake-a', cwd: work });
  check(hist.data.some((x) => x.nativeSessionId === id && x.title === 'Mine'), 'the past sessions have it, under the name you gave it');
  check((await must({ type: 'transcript', engine: 'fake-a', nativeSessionId: id })).some((e) => e.ev.text === 'first'), 'it can be read without reattaching');
  const [x, y] = await Promise.all([must({ type: 'resume', engine: 'fake-a', nativeSessionId: id, cwd: work }), must({ type: 'resume', engine: 'fake-a', nativeSessionId: id, cwd: work })]);
  check(x.sid === y.sid && (await must({ type: 'resume', engine: 'fake-a', nativeSessionId: id, cwd: work })).existing, 'reattached twice at once, it is one session');
  b = x.sid;
  const c = st.of(b).find((e) => e.kind === 'created');
  check(c.title === 'Mine' && c.color === 'teal' && texts(b)[0] === 'first', 'it comes back with its name, its colour and what was said');
  check(await say(b, 'How many turns') === '2 before this one', 'and goes on');
}

// ---- left running, and reported ----
{
  const s = await open();
  await say(s, 'Leave the tests running');
  const t = (await must({ type: 'activity', sid: s })).tasks;
  check(t.length === 1 && t[0].description === 'the tests', 'what runs in the background is listed');
  await must({ type: 'stopTask', sid: s, taskId: t[0].id });
  check(!(await must({ type: 'activity', sid: s })).tasks.length, 'and can be stopped');
}

// ---- the engine fails ----
{
  const s = await open();
  await say(s, 'Fail please');
  check(evs(s, 'turn.end')[0].ev.error === 'the model is overloaded', 'a failed turn says why');
  await must({ type: 'send', sid: s, text: 'Crash' });
  await go();
  await until(() => st.state(s) === 'ended', 5000, 'the engine dies');
  check(/Reattach to go on/.test(st.errors(s).at(-1)), 'a session whose engine died says how to go on');
  const again = (await must({ type: 'resume', engine: 'fake-a', nativeSessionId: native(s), cwd: work })).sid;
  check(await say(again, 'Reply with just: alive') === 'alive', 'and it does');
}

// ---- an engine that can do only what it must ----
{
  const s = await open('fake-b');
  check(await say(s, 'Reply with just: plain') === 'plain' && !partials(s, 'text').length, 'the basics work, the text in one piece');
  const refused = { branch: {}, rewind: { turn: evs(s, 'turn.start')[0].ev.turn }, choose: { model: 'small' }, setAccess: { access: { mode: 'ask' } }, context: {}, send: { text: 'x', images: [{ media_type: 'image/png', data: 'AA==' }] } };
  for (const [type, args] of Object.entries(refused)) check(/switched off/.test((await cmd({ type, sid: s, ...args })).error || ''), `${type}: refused, with the engine’s reason`);
  check(await say(s, '/compact') === 'OK', '/compact is only text to an engine without it');
  const id = native(s);
  await must({ type: 'close', sid: s });
  const again = (await must({ type: 'resume', engine: 'fake-b', nativeSessionId: id, cwd: work })).sid;
  check(await say(again, 'How many turns') === '2 before this one' && !st.errors(again).length, 'it resumes, without the past it cannot show');
}
{
  const s = await open();
  await say(s, 'Reply with just: long');
  await must({ type: 'send', sid: s, text: '/compact the plan' });
  await until(() => evs(s, 'notice').length && st.state(s) === 'idle', 5000, 'compacted');
  check(evs(s, 'notice')[0].ev.text === 'Compacted, keeping the plan' && sent(s).length === 1, 'a compaction is a line, not a message');
}

// ---- the daemon stops and starts ----
{
  const id = native(b);
  const busy = await open();
  await must({ type: 'send', sid: busy, text: 'Work for 60000' });
  await go();
  await until(() => evs(busy, 'turn.start').length, 5000, 'a turn runs');
  await must({ type: 'send', sid: busy, text: 'Reply with just: kept' });
  await until(() => st.queue(busy).length === 1, 3000, 'one waits');
  const busyId = native(busy);
  st.req.destroy();
  client.kill();
  killDaemon();
  ({ client, cmd, must, token } = await startClient(PORT));
  st = eventStream(PORT, token);
  const row = (n) => st.events.find((e) => e.kind === 'created' && e.nativeSessionId === n);
  await until(() => row(id) && row(busyId), 10000, 'the sessions of before are there');
  check(row(id)?.dormant && row(id).title === 'Mine' && st.closed(row(id).sid), 'after a restart a session is there, detached, under its name');
  const s = (await must({ type: 'resume', engine: 'fake-a', nativeSessionId: busyId, cwd: work }, row(busyId).sid)).sid;
  await until(() => st.of(s).some((e) => e.kind === 'created'), 5000, 'it is back');
  check(evs(s, 'turn.end').at(-1)?.ev.how === 'interrupted', 'the turn it died in is shown as interrupted');
  check(await say(b = (await must({ type: 'resume', engine: 'fake-a', nativeSessionId: id, cwd: work })).sid, 'How many turns') === '3 before this one', 'a detached one goes on');
  await must({ type: 'archive', sid: b });
  await until(() => st.of(b).some((e) => e.kind === 'archived'), 5000, 'archived');
}

// ---- the log to a page that takes it many events to a message, and to one that takes them one by one ----
{
  const replay = (query) => new Promise((done, fail) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?t=${token}${query}`), got = [];
    ws.onmessage = (m) => { const d = JSON.parse(m.data); got.push(d); if (d.type === 'transport' && got.some((x) => x.type === 'reset')) { ws.onclose = null; ws.close(); done(got); } };
    ws.onerror = () => fail(new Error('the stream did not open'));
    ws.onclose = (e) => fail(new Error(`the stream closed (${e.code}) after ${got.map((d) => d.type || d.kind).join(' ').slice(0, 300)}`));
    setTimeout(() => fail(new Error('no log within 10 s')), 10000).unref();
  });
  const [one, parts] = await Promise.all([replay(''), replay('&log=parts')]);
  const events = (got) => got.flatMap((d) => (d.type === 'log' ? d.events : d.seq ? [d] : []));
  const whole = events(one), packed = parts.filter((d) => d.type === 'log');
  check(whole.length > 50 && !one.some((d) => d.type === 'log'), `a page that asked for nothing gets the log an event a message (${whole.length} of them)`);
  check(packed.length >= 1 && packed.length < 5 && !parts.some((d) => d.seq), `one that asked for it gets it many events to a message (${packed.length})`);
  check(JSON.stringify(events(parts)) === JSON.stringify(whole), 'and they are the same events, in the same order');
}
st.req.destroy();
client.kill();
await finish();
