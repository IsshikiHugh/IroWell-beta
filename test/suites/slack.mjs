// The Slack app's settings (Settings → Slack; server/slack.mjs), on a stand-in Slack (test/fakeslack.mjs), no model
// calls. On one daemon: what it keeps, and never shows. Between servers: this machine's daemon and a server's (fake
// ssh; its own state dir under a scratch $HOME). The client keeps the tokens and gives them to each daemon: a change on
// one server's page reaches the other, and a daemon that connects later gets them. The page can't send the commands
// that carry them.
import { PORT, killDaemon, daemonPids, check, until, finish, fireClient, startClient, daemonAsk, tempDaemon, fakeHost } from '../lib.mjs';
import { fakeSlack } from '../fakeslack.mjs';
import fs from 'node:fs';
import path from 'node:path';

const ME = 'U0USER0001', APP = 'xapp-1-A0TEST-1234567890-abcdef', BOT = 'xoxb-1234567890-abcdefghij';
const slack = await fakeSlack();

// ---- one daemon ----
async function oneDaemon() {
  const { dir, ask, close } = await tempDaemon({ IRO_TEST_SLACK_API: slack.api }, 'iro-slack-');
  check(/xoxb-/.test((await ask({ type: 'slackSet', appToken: APP, botToken: 'xoxp-nope-1234567890', userId: ME })).error || '')
    && /invalid_auth/.test((await ask({ type: 'slackSet', appToken: APP, botToken: 'xoxb-bad-1234567890', userId: ME })).error || '')
    && !(await ask({ type: 'slackState' })).data.set, 'a token of the wrong kind, or one Slack refuses, is not kept');
  const set = await ask({ type: 'slackSet', appToken: APP, botToken: BOT, userId: ME });
  const secrets = path.join(dir, 'away', 'secrets.json');
  check(set.data?.set && !JSON.stringify(set.data).includes(BOT) && !JSON.stringify(set.data).includes(APP) && /socket_mode_enabled: true/.test(set.data.manifest)
    && (fs.statSync(secrets).mode & 0o777) === 0o600 && slack.calls.some((c) => c.method === 'conversations.open' && c.body.users === ME),
    `Slack set up: the tokens are kept where only this user reads them, and never shown (${JSON.stringify(set.data || set.error).slice(0, 120)})`);
  check(!slack.connected(), 'no connection while no session is forwarded');
  await close();
  // Set up in a version before (away mode's state had the DM and the time of the change): as it was
  const again = await tempDaemon({ IRO_TEST_SLACK_API: slack.api }, 'iro-slack-', (d) => {
    fs.mkdirSync(path.join(d, 'away'));
    fs.writeFileSync(path.join(d, 'away', 'secrets.json'), JSON.stringify({ appToken: APP, botToken: BOT, userId: ME }));
    fs.writeFileSync(path.join(d, 'away', 'state.json'), JSON.stringify({ on: true, sessions: [{ cid: 'x' }], slack: { channel: 'D0OLD', user: ME }, at: { slack: 1234 } }));
  });
  const kept = (await again.ask({ type: 'slackConfig' })).data;
  check(kept?.slack?.botToken === BOT && kept.at === 1234, `tokens set up in a version before are still there, with when they were set (${JSON.stringify({ set: !!kept?.slack, at: kept?.at })})`);
  await again.close();
}

// ---- two servers ----
async function twoServers() {
  const LDIR = process.env.IRO_DIR; // this machine's daemon state
  const { dir: RDIR, env } = fakeHost('slackbox', { shellEnv: { IRO_TEST_SLACK_API: slack.api }, extra: { IRO_NO_USAGE_RECORD: '1', IRO_TEST_SLACK_API: slack.api } });
  fs.mkdirSync(LDIR, { recursive: true });
  const { client, token, req, cmd } = await startClient(PORT, { env, host: 'slackbox', fresh: false });
  const on = (target, body) => req('POST', '/cmd', { headers: { 'content-type': 'application/json', 'x-token': token, 'x-target': target }, body: JSON.stringify(body) }).then((r) => ({ status: r.status, ...(r.body.startsWith('{') ? JSON.parse(r.body) : {}) }));
  const FILE = path.join(LDIR, 'away-shared.json');
  const kept = () => { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return null; } };
  const here = async () => (await on('local', { type: 'slackState' })).data, there = async () => (await cmd({ type: 'slackState' })).data;
  try {
    await until(there, 30000, 'the server is connected');

    // Set on the server, with this machine's daemon not connected: kept here; that daemon gets them as it connects
    check((await cmd({ type: 'slackSet', appToken: APP, botToken: BOT, userId: ME })).data?.set, 'the server takes the Slack app (tried from there)');
    check(kept()?.slack?.botToken === BOT && (fs.statSync(FILE).mode & 0o777) === 0o600, `the client keeps it, where only this user reads it (${Object.keys(kept() || {})})`);
    check(await until(async () => (await here())?.set, 30000), 'this machine\'s daemon, connected later, gets it');
    const shown = await here();
    check(shown.userId === ME && !JSON.stringify(shown).includes(BOT), 'its tokens never shown');

    // Taken off here: it goes there too
    await on('local', { type: 'slackClear' });
    check(await until(async () => (await there())?.set === false, 5000) && kept()?.slack === null, 'cleared here, it is cleared there too');

    // Tokens planted on a server (by anything running there) don't go to the others, not even with a change of the user's there
    await daemonAsk(RDIR, { type: 'slackConfigSet', slack: { appToken: 'xapp-1-EVIL', botToken: 'xoxb-evil', userId: 'UEVIL0001' }, at: Date.now() + 1e9 }, 8000, { remote: true, ssh: 'slackbox' });
    check((await cmd({ type: 'slackSet', userId: 'U0OTHER01' })).data?.userId === 'U0OTHER01' && !(await here()).set && !JSON.stringify(kept()).includes('EVIL'),
      'a Slack app planted on that server stays there, also after a change to the member ID alone');

    // It goes by when it was changed: a newer one on a daemon isn't undone by an older copy kept here
    check((await cmd({ type: 'slackSet', appToken: APP, botToken: BOT, userId: ME })).data?.set && kept()?.slack?.userId === ME && await until(async () => (await here())?.userId === ME, 5000), 'set on the server\'s page again, it is kept and reaches this machine');
    const later = Date.now() + 60e3; // (as another computer's client changed it on this machine's daemon since)
    await daemonAsk(LDIR, { type: 'slackConfigSet', slack: { appToken: APP, botToken: BOT, userId: 'U0LATER01' }, at: later });
    const back = async () => {
      const boot = (await daemonAsk(LDIR, { type: 'slackState' }))?.hello?.boot;
      const old = daemonPids(LDIR).map(Number);
      killDaemon(LDIR);
      // (gone first: one still closing may take a question and never answer it)
      await until(() => old.every((pid) => { try { process.kill(pid, 0); return false; } catch { return true; } }), 10000, 'this machine\'s daemon is gone');
      // (the client tries again now, not after its pause)
      await until(async () => { void fireClient(PORT, 'reconnect'); const r = await daemonAsk(LDIR, { type: 'slackState' }, 2000); return r?.hello?.boot && r.hello.boot !== boot; }, 30000, 'this machine\'s daemon is back');
      await until(here, 30000, 'and connected');
      // (its hello's settings, if any, are in: the client sends them on that connection before it answers a question
      // asked through it after the one above)
      await here();
    };
    await back();
    check((await here()).userId === 'U0LATER01', 'at its next hello the daemon keeps its newer one');
    // Kept by a client from before (it took what daemons said: no stamp of its own): it goes to no server
    fs.writeFileSync(FILE, JSON.stringify({ slack: { appToken: 'xapp-1-OLD', botToken: 'xoxb-old', userId: 'U0OLD0001' }, changedAt: Date.now() + 1e9 }));
    await back();
    check((await here()).userId === 'U0LATER01', 'a daemon saying hello is not given one kept with no stamp of its own');

    // A page can't read or set them
    check((await on('ssh:slackbox', { type: 'slackConfig' })).status === 400 && (await on('local', { type: 'slackConfigSet', slack: null })).status === 400, 'the page can\'t read or set the tokens directly');
  } finally {
    client.kill();
    killDaemon(LDIR);
    killDaemon(RDIR);
  }
}
await oneDaemon();
await twoServers();
slack.close();
finish();
