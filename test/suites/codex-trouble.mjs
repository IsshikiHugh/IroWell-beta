// What a Codex session shows and takes when something goes wrong under it: a disk that takes no write (a full
// quota), a turn Codex refuses, one it never answers for, its runtime stopping. No model calls.
import { addFolder, check, eventStream, finish, outDir, PORT, REPO, startSuite, until } from '../lib.mjs';
import fs from 'node:fs';
import path from 'node:path';

const work = fs.mkdtempSync(path.join(fs.realpathSync(outDir()), 'codex-trouble-'));
const state = path.join(work, 'native');
fs.mkdirSync(state);
process.env.IRO_TEST_CODEX_BIN = path.join(REPO, 'test/fixtures/codex-app-server.mjs');
process.env.IRO_TEST_CODEX_STATE = state;
process.env.CODEX_HOME = path.join(work, 'codex-home');
process.env.IRO_CODEX_ANSWER_MS = '3000';
const { client, cmd, token, browser, page, pageErrors } = await startSuite(PORT);
const stream = eventStream(PORT, token);
const ask = async (type, args = {}) => {
  const r = await cmd({ type, engine: 'codex', ...args });
  if (r.error) throw Error(`${type}: ${r.error}`);
  return r.data;
};
const turns = sid => stream.of(sid).filter(e => e.kind === 'codex_turn').length;
const errors = sid => stream.of(sid).filter(e => e.kind === 'error').map(e => e.text);
const queue = sid => stream.of(sid).filter(e => e.kind === 'queue').at(-1)?.items || [];
const dispatched = text => fs.readFileSync(path.join(state, 'wire.jsonl'), 'utf8').split('\n').filter(Boolean)
  .map(line => JSON.parse(line)).filter(row => row.method === 'turn/start' && row.params.input[0].text === text).length;
const row = sid => page.locator(`.sess[data-sid="${sid}"]`);
let records = null; // where the sessions' records are saved
try {
  await addFolder(page, work);
  const { sid } = await ask('new', { cwd: work, text: 'first' });
  const native = stream.of(sid).find(e => e.kind === 'created').nativeSessionId;
  await until(() => turns(sid) === 1 && stream.state(sid) === 'idle', 5000, 'the first turn');
  await row(sid).click();

  // The disk takes nothing: the conversation goes on, and says so once.
  const codexDir = path.join(process.env.IRO_DIR, 'codex');
  records = path.join(codexDir, fs.readdirSync(codexDir)[0], 'threads');
  fs.chmodSync(records, 0o500);
  await ask('send', { sid, text: 'hold' });
  await until(() => stream.state(sid) === 'running', 5000, 'a turn while the disk is full');
  await ask('send', { sid, text: 'queued while the disk is full' });
  await ask('interrupt', { sid });
  await until(() => turns(sid) === 3 && stream.state(sid) === 'idle', 5000, 'the queued message runs').catch(() => {});
  check(turns(sid) === 3 && dispatched('queued while the disk is full') === 1 && !queue(sid).length, 'a disk that takes no write leaves the queue running');
  check(errors(sid).length === 1 && /cannot save this session's queue and settings/.test(errors(sid)[0]), `and is told once (${JSON.stringify(errors(sid))})`);
  check(!fs.readdirSync(records).some(f => f.endsWith('.tmp')), 'no half-written record stays');
  fs.chmodSync(records, 0o700);
  await ask('send', { sid, text: 'space again' });
  await until(() => turns(sid) === 4 && stream.state(sid) === 'idle', 5000, 'a turn with space again');
  check(errors(sid).length === 1 && fs.readdirSync(records).length === 1, 'with space again the record is saved');

  // Codex refuses the turn: the message waits in the queue, and the next one sends both.
  fs.writeFileSync(path.join(state, 'refuse-turns'), '');
  await ask('send', { sid, text: 'refused' });
  await until(() => errors(sid).length === 2, 5000, 'the refusal');
  check(/Not sent: .*overloaded.*kept in the queue/.test(errors(sid)[1]) && queue(sid)[0]?.text === 'refused' && stream.state(sid) === 'idle',
    'a refused message is kept in the queue, with the reason');
  await page.locator('#queue').getByText('refused').waitFor();
  fs.rmSync(path.join(state, 'refuse-turns'));
  await ask('send', { sid, text: 'after the refusal' });
  await until(() => turns(sid) === 6, 5000, 'both messages run').catch(() => {});
  check(turns(sid) === 6 && dispatched('refused') === 2 && dispatched('after the refusal') === 1, 'the next message sends the kept one, then itself');

  // No answer: whether the turn runs is not known, so the row shows as detached; a reattach finds the turn.
  await ask('send', { sid, text: 'no answer' }).catch(() => {});
  await until(() => stream.state(sid) === 'ended', 8000, 'the session ends');
  await page.getByRole('button', { name: 'Reattach' }).first().waitFor();
  check(await page.locator('#closeSess').textContent() === 'Reattach', 'with no answer from Codex the session shows as detached');
  const back = (await ask('resume', { nativeSessionId: native, cwd: work })).sid;
  check(back !== sid && stream.state(back) === 'running', 'reattached, the turn that did start shows as running');
  await ask('interrupt', { sid: back });
  await until(() => stream.state(back) === 'idle', 5000, 'and can be stopped');

  // The runtime stops before it answers: ended stays ended (no late 'idle' makes the row look alive).
  await ask('send', { sid: back, text: 'crash before answering' }).catch(() => {});
  await until(() => stream.of(back).some(e => e.kind === 'state' && e.state === 'ended'), 5000, 'the runtime stops');
  await new Promise(r => setTimeout(r, 300));
  check(stream.state(back) === 'ended', `a runtime that stops leaves the row detached (${stream.state(back)})`);

  // Messages left in the queue when it stopped: reattached, the session takes the next message.
  const third = (await ask('resume', { nativeSessionId: native, cwd: work })).sid;
  await ask('send', { sid: third, text: 'hold' });
  await until(() => stream.state(third) === 'running', 5000, 'a turn to queue behind');
  await ask('send', { sid: third, text: 'left in the queue' });
  process.kill(JSON.parse(fs.readFileSync(path.join(state, 'wire.jsonl'), 'utf8').trim().split('\n').at(-1)).pid);
  await until(() => stream.state(third) === 'ended', 5000, 'the runtime is killed');
  const last = (await ask('resume', { nativeSessionId: native, cwd: work })).sid;
  check(queue(last)[0]?.text === 'left in the queue' && dispatched('left in the queue') === 0, 'a reattach keeps the queue and sends none of it by itself');
  await ask('send', { sid: last, text: 'go on' });
  await until(() => turns(last) === 2, 5000, 'the kept message and the new one').catch(() => {});
  check(dispatched('left in the queue') === 1 && dispatched('go on') === 1, 'the next message sends the kept queue, then itself');
  check(!pageErrors.length, `no script errors (${pageErrors.join('; ')})`);
} finally {
  if (records) fs.chmodSync(records, 0o700); // (or the runner can't clear the folder)
  stream.req.destroy();
  await browser.close();
  client.kill();
}
await finish();
