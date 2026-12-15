// A Codex session read from elsewhere: by IroWell's tools, through the daemon, and forwarded to Slack, where its
// question is answered. And the daemon's level of Codex's limits. No model calls.
import fs from 'node:fs';
import path from 'node:path';
import { check, finish, REPO, tempDaemon, until, workDir } from '../lib.mjs';
import { fakeSlack } from '../fakeslack.mjs';

const work = workDir('codex-context');
const state = path.join(work, 'native');
fs.mkdirSync(state);
const slack = await fakeSlack();
const daemon = await tempDaemon({
  CODEX_HOME: path.join(work, 'codex-home'), IRO_TEST_CODEX_STATE: state,
  IRO_TEST_CODEX_BIN: path.join(REPO, 'test/fixtures/codex-app-server.mjs'), IRO_TEST_SLACK_API: slack.api,
});
const ask = async (type, data) => {
  const reply = await daemon.ask({ type, ...data });
  if (reply.error) throw new Error(reply.error);
  return reply.data;
};
try {
  const { sid } = await ask('new', { engine: 'codex', cwd: work, text: 'context fixture' });
  const events = kind => daemon.evs.filter(e => e.sid === sid && e.kind === kind);
  const evs = type => events('ev').filter(e => e.ev.type === type && !e.past).map(e => e.ev);
  await until(() => evs('turn.end').length === 1, 5000, 'first Codex turn');
  const cid = daemon.evs.find(e => e.sid === sid && e.nativeSessionId)?.nativeSessionId;
  // (another session in the same folder reads it with IroWell's tools: as the tools' process asks the daemon)
  const { sid: other } = await ask('new', { engine: 'codex', cwd: work, text: 'another' });
  await until(() => daemon.evs.some(e => e.sid === other && e.kind === 'ev' && e.ev.type === 'turn.end'), 5000, 'the second Codex turn');
  const { text } = await ask('sessionTool', { sid: other, tool: 'read_session', args: { session: cid, view: 'turns', last: 1 } });
  check(text.includes('USER: context fixture') && text.includes('ASSISTANT: Answer: context fixture'), `IroWell's tools read a Codex conversation (${text.slice(0, 160)})`);
  const user = 'U0USER0001';
  await ask('slackSet', { appToken: 'xapp-1-A0TEST-1234567890-abcdef', botToken: 'xoxb-1234567890-abcdefghij', userId: user });
  const forward = await ask('forwardStart', { sid });
  check(forward.sessions[0]?.cid === cid, 'Slack forwarding selects a Codex session by native ID');
  const root = slack.posts().find(p => !p.thread_ts && p.text.includes('Forwarding since'));
  const messages = () => [...slack.posts(), ...slack.updates()];
  slack.message(user, 'question', root.ts);
  await until(() => messages().some(p => /Choose a color/.test(p.text)), 5000, 'Codex question in Slack');
  slack.message(user, 'a', root.ts);
  await until(() => evs('turn.end').length === 2, 5000, 'native answer settles the turn');
  await until(() => messages().some(p => p.text.includes('Answer: {')), 5000, 'Codex final answer in Slack');
  const wire = fs.readFileSync(path.join(state, 'wire.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  check(wire.some(row => row.result?.answers?.color?.answers[0] === 'Blue')
    && evs('ask.done').length === 1 && evs('ask.done')[0].how === 'answered', 'Slack answer is translated to the Codex question ID');
  const limits = () => ask('limits', { engine: 'codex' });
  await limits(); // (asks Codex; the answer is the level from then on)
  let level;
  await until(async () => (level = await limits())?.five, 5000, 'the daemon has read Codex’s limits');
  check(level.five.pct === 25 && !level.week, 'the daemon exposes Codex subscription windows');
} finally {
  await daemon.close();
  await slack.close();
}
await finish();
