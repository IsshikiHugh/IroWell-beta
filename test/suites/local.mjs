// --local on a laptop: the client talks to the daemon's socket itself (no attach.mjs), the first start writes
// config.json with the local defaults, a busy session keeps macOS awake (caffeinate), a quiet one is detached
// after a while and reattaches with its conversation, and a reopened one runs with the defaults from Settings.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PORT, log, check, until, finish, fire, startClient, eventStream, daemonPids, transcript, workDir } from '../lib.mjs';

// (the daemon looks for busy sessions every 5 s: here every half second; for quiet ones every 10 s: here when the
// suite fires it, fire('idleCheck'))
process.env.IRO_AWAKE_CHECK_MS = '500';
const DIR = process.env.IRO_DIR;
const CONFIG = path.join(DIR, 'config.json');
const WORK = workDir('work-local');
fs.rmSync(CONFIG, { force: true });

const sh = (cmd, args) => { try { return execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'] }).toString(); } catch { return ''; } };
const caffeinated = (pid) => sh('pgrep', ['-f', `caffeinate -i -w ${pid}$`]).trim() !== '';
const mac = process.platform === 'darwin';

const { client, token, cmd } = await startClient(PORT, { stdio: ['ignore', 'pipe', 'pipe'] });
client.stdout.on('data', (d) => log('client:', d.toString().trim()));
client.stderr.on('data', (d) => log('client err:', d.toString().trim()));
const T = eventStream(PORT, token, cmd);
const { of, state, closed, results } = T;

try {
  await until(() => T.up, 15000, 'transport up');
  // ---- transport and config ----
  check(!/attach\.mjs/.test(sh('pgrep', ['-lfP', String(client.pid)])), 'the local client talks to the daemon socket directly (no attach.mjs)');
  const cfg = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
  check(cfg.detachIdleMinutes === 60 && cfg.keepAwake === true, `the first local start writes the local defaults (${JSON.stringify(cfg)})`);
  const pid = daemonPids(DIR)[0] ?? null; // this suite's daemon
  check(!!pid, 'found this suite\'s daemon');

  // ---- a busy session keeps the machine awake ----
  const A = (await cmd({ type: 'new', cwd: WORK, text: 'Remember the codeword BLUEJAY and ask me which color I prefer.' })).data.sid;
  await until(() => T.asks(A).length, 10000, 'A asks its question');
  if (mac) check(await until(() => caffeinated(pid), 5000), 'macOS: caffeinate -i runs while a session waits for an answer');
  fs.writeFileSync(CONFIG, JSON.stringify({ ...cfg, detachIdleMinutes: 0.001 })); // 60 ms
  await until(async () => (await fire('idleCheck')) > 0, 5000, 'a look for quiet sessions while A is busy');

  // ---- quiet sessions are detached, and come back ----
  const q = T.asks(A)[0].ev;
  await cmd({ type: 'answer', sid: A, rid: q.id, answers: { [q.questions[0].id]: ['Blue'] } });
  await until(() => results(A).length >= 1 && state(A) === 'idle', 10000, 'A answers');
  check(!closed(A), 'not detached while it was busy');
  if (mac) check(await until(() => !caffeinated(pid), 5000), 'macOS: caffeinate ends once nothing is busy');
  check(await until(() => { void fire('idleCheck'); return closed(A); }, 10000), 'a quiet session is detached (detachIdleMinutes)');
  const claudeSessionId = T.claudeId(A);
  const back = await cmd({ type: 'resume', engine: 'claude', nativeSessionId: claudeSessionId, cwd: WORK, title: 'A' });
  check(back.data?.sid && !back.data.existing, 'it reattaches');
  fs.writeFileSync(CONFIG, JSON.stringify({ ...cfg, detachIdleMinutes: 60 }));
  const B = back.data.sid;
  const said = await T.ask(B, 'What was the codeword?');
  check(said === 'BLUEJAY', `it kept its conversation (${said})`);

  // ---- reopened (from Past sessions, or reattached): it runs with the defaults from Settings ----
  await cmd({ type: 'close', sid: B });
  await until(() => closed(B), 10000, 'B detached');
  await cmd({ type: 'setSettings', engine: 'claude', defaults: { model: 'opus', effort: 'low', access: { mode: 'acceptEdits' } } });
  const C = (await cmd({ type: 'resume', engine: 'claude', nativeSessionId: claudeSessionId, cwd: WORK, title: 'A' })).data?.sid;
  const made = of(C).find((e) => e.kind === 'created')?.choice;
  check(made?.model === 'opus' && made.effort === 'low' && made.access?.mode === 'acceptEdits', `it starts with the defaults (${JSON.stringify(made)})`);
  const again = await T.ask(C, 'What was the codeword?');
  await until(() => of(C).some((e) => e.kind === 'stats' && e.model), 5000, 'the reopened session\'s stats');
  // (what its CLI runs, as the fake reports it: the mode it started in, the model of its answers in the transcript —
  // not the model the conversation ran on before)
  const set = of(C).filter((e) => e.kind === 'ev' && e.ev.type === 'settings').at(-1)?.ev.settings, st = of(C).filter((e) => e.kind === 'stats' && e.model).at(-1);
  const models = transcript(T.claudeId(C)).split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((x) => x.type === 'assistant').map((x) => x.message.model);
  const [before, now] = [models[0], models.at(-1)];
  check(!/opus/i.test(before || 'opus') && set?.access?.mode === 'acceptEdits' && /opus/i.test(now || '') && st?.effort === 'low' && again === 'BLUEJAY',
    `its CLI runs them, with the conversation (${set?.access?.mode}, ${now} (was ${before}), ${st?.effort}, ${again})`);
  await cmd({ type: 'setSettings', engine: 'claude', defaults: { model: null, effort: null, access: null } });
} finally {
  T.req.destroy();
  client.kill('SIGTERM');
}
finish();
