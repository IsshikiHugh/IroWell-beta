import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { check, cleanEnv, finish, REPO, tempDaemon, until, workDir } from '../lib.mjs';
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
  await until(() => events('codex_turn').length === 1, 5000, 'first Codex turn');
  const cid = events('created')[0].nativeSessionId;
  const { stdout } = await promisify(execFile)(process.execPath,
    [path.join(REPO, 'skills/session-context/sessions.mjs'), 'show', cid, '--last', '1'],
    { env: cleanEnv({ IRO_DIR: daemon.dir }) });
  check(stdout.includes('context fixture') && stdout.includes('Answer: context fixture'), 'session reader fetches native Codex history through the daemon');
  const away = await ask('awayStart', { sessions: [cid] });
  check(away.sessions[0]?.sid === sid && away.sessions[0]?.mode === 'default', 'Away watches Codex in its current collaboration mode');
  await ask('awayStop');

  const user = 'U0USER0001';
  await ask('awaySlackSet', { appToken: 'xapp-1-A0TEST-1234567890-abcdef', botToken: 'xoxb-1234567890-abcdefghij', userId: user });
  const forward = await ask('forwardStart', { sid });
  check(forward.sessions[0]?.cid === cid, 'Slack forwarding selects a Codex session by native ID');
  const root = slack.posts().find(p => !p.thread_ts && p.text.includes('Forwarding since'));
  const messages = () => [...slack.posts(), ...slack.updates()];
  slack.message(user, 'question', root.ts);
  await until(() => messages().some(p => /Choose a color/.test(p.text)), 5000, 'Codex question in Slack');
  slack.message(user, 'a', root.ts);
  await until(() => events('codex_turn').length === 2, 5000, 'native answer settles the turn');
  await until(() => messages().some(p => p.text.includes('Answer: question')), 5000, 'Codex final answer in Slack');
  const wire = fs.readFileSync(path.join(state, 'wire.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  check(wire.some(row => row.result?.answers?.color?.answers[0] === 'Blue')
    && events('codex_approval_done').length === 1 && events('codex_approval_done')[0].allow, 'Slack answer is translated to the Codex question ID');
  const limits = await ask('codexLimits');
  check(limits.rateLimitsByLimitId.codex.primary.usedPercent === 25, 'the daemon exposes Codex subscription windows');
} finally {
  await daemon.close();
  await slack.close();
}
await finish();
