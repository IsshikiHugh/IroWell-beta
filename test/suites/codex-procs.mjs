// What a Codex session leaves running on its own (nohup … &), told by the CODEX_THREAD_ID it carries: in its Tasks tab
// (a subagent's too), reported to Codex when it ends, stopped with the session, and under the ghost by the server's
// name when it got away. No model calls.
import { addFolder, check, cleanEnv, codexFixture, eventStream, finish, fire, hold, isGuess, outDir, PORT, reloadPage, startSuite, until, workDir } from '../lib.mjs';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const { work, state, wire } = codexFixture(workDir('codex-procs'), { IRO_SCAN_MS: '500', IRO_KILL_GRACE_MS: '1000' });
const { client, cmd, must, token, browser, page, pageErrors } = await startSuite(PORT);
const stream = eventStream(PORT, token);
const ask = (type, args = {}) => must({ type, engine: 'codex', ...args });
// A job: a script that writes its pid down, and runs until its `.stop` file is there.
const pids = new Set();
const job = (name) => {
  const script = path.join(work, `${name}.cjs`);
  fs.writeFileSync(script, `const fs = require('fs'); fs.writeFileSync(__filename + '.pid', String(process.pid)); setInterval(() => { if (fs.existsSync(__filename + '.stop')) process.exit(); }, 50);`);
  return { script, end: () => fs.writeFileSync(`${script}.stop`, ''),
    pid: () => { try { const pid = Number(fs.readFileSync(`${script}.pid`, 'utf8')); pids.add(pid); return pid; } catch { return 0; } } };
};
process.on('exit', () => { for (const pid of pids) if (pid) try { process.kill(pid, 'SIGKILL'); } catch {} });
const runs = (j) => { const pid = j.pid(); try { return pid > 0 && process.kill(pid, 0); } catch { return false; } }; // (no pid yet: 0 would be the suite's own group)
const turns = (sid) => stream.results(sid).length;
const notes = (sid) => stream.of(sid).filter((e) => e.kind === 'notify');
const idle = (sid, n) => until(() => turns(sid) >= n && stream.state(sid) === 'idle', 8000, `turn ${n} ends`);
const procs = async (sid) => (await ask('activity', { sid })).procs.map((p) => p.pid);
const listed = (sid, ...js) => until(async () => { const l = await procs(sid); return js.every((j) => l.includes(j.pid())) && l.length === js.length; }, 8000, 'the Tasks tab lists the jobs').catch(() => false);
const started = () => wire().filter((x) => x.method === 'turn/start' && !isGuess(x));
const ghost = async (cid) => ((await cmd({ type: 'leftRunning' })).data || []).find((g) => g.cid === cid);
const run = async (sid, text) => { const n = turns(sid); await ask('send', { sid, text }); await idle(sid, n + 1); };

try {
  await addFolder(page, work);
  const { sid } = await ask('new', { cwd: work, text: 'first' });
  await idle(sid, 1);
  const thread = stream.of(sid).find((e) => e.nativeSessionId)?.nativeSessionId;
  await page.locator(`.sess[data-sid="${sid}"]`).click();

  // The Tasks tab: what the session left running, and what its subagent did.
  const [train, sub, other] = ['train', 'sub', 'other'].map(job);
  await run(sid, `leave ${train.script}`);
  await run(sid, `subleave ${sub.script}`);
  await run(sid, `leave ${other.script}`);
  check(await listed(sid, train, sub, other), `the Tasks tab lists what the session and its subagent left running (${await procs(sid)})`);
  await page.click('#railtabs button[data-tab="tasks"]');
  await page.locator('#runlist .run-item:has-text("train.cjs")').waitFor({ timeout: 5000 });
  check(!(await ghost(thread)), 'a live session\'s are not under the ghost');

  // Stopped from there: Codex is not told.
  const daemonLog = () => { try { return fs.readFileSync(path.join(process.env.IRO_DIR, 'daemon.log'), 'utf8'); } catch { return ''; } };
  await hold(page, '#runlist .run-item:has-text("other.cjs") .run-stop');
  check(await until(() => !runs(other), 5000, 'the job stops').catch(() => false), 'Stop (held) stops one');
  // (the scan that misses it, now; a report would then wait its moment, 1.5 s: none waits)
  await until(() => { void fire('procScan'); return /proc:\d+@\d+ ended \(stopped on purpose: not reported\)/.test(daemonLog()); }, 5000, 'the daemon saw it end');
  const pending = await fire('report');
  check(!notes(sid).length && pending === 0, `and Codex is not told of one stopped from here (${pending} reports waiting)`);

  // It ends by itself: Codex refuses the turn that tells it, then is told after the next one.
  fs.writeFileSync(path.join(state, 'refuse-turns'), '');
  train.end();
  // (its end seen at the next scan, and told a moment later: both now)
  await until(() => { void fire('procScan'); void fire('report'); return stream.of(sid).some((e) => e.kind === 'error' && /not told that a background job has ended/.test(e.text)); }, 8000, 'the refused report');
  fs.rmSync(path.join(state, 'refuse-turns'));
  check(stream.state(sid) === 'idle' && await page.locator('#feed .trig').count() === 0, 'a report Codex refuses leaves no turn behind');
  const n = turns(sid);
  await ask('send', { sid, text: 'go on' });
  await idle(sid, n + 2);
  const told = started().at(-1).params;
  check(/<task-notification>[\s\S]*train\.cjs[\s\S]*<\/task-notification>/.test(told.input[0].text) && Object.values(told.additionalContext || {}).some((x) => /not written by the user/.test(x.value)),
    'Codex is told that the job has ended, in a turn of its own after the next one');
  await page.locator('#feed .trig-btn').click();
  await until(async () => /Answer: noted/.test(await page.locator('#feed .turn.trigger .turn-body').innerText()), 5000, 'the answer is typed out').catch(() => {});
  check(await page.locator('#feed .turn.trigger .trig').count() === 1 && /train\.cjs/.test(await page.locator('#feed .trig-pane').innerText())
    && /Answer: noted/.test(await page.locator('#feed .turn.trigger .turn-body').innerText()), 'the page heads that turn with the job\'s bubble, with the answer under it');
  await page.screenshot({ path: path.join(outDir(), 'codex-procs.png') });
  await reloadPage(page);
  await page.locator(`.sess[data-sid="${sid}"]`).click();
  await page.locator('#feed .turn.trigger .trig').waitFor({ timeout: 5000 });
  check(await page.locator('#feed .turn.trigger').count() === 1 && !/task-notification/.test(await page.locator('#feed').innerText()), 'a reload draws it the same');

  // Detached: what it left running stops, its subagent's too.
  check(runs(sub), 'its subagent\'s job runs before the detach');
  await ask('close', { sid });
  check(await until(() => !runs(sub), 5000, 'the job stops').catch(() => false), 'detaching the session stops what it left running');

  // What got away all the same: under the ghost, for a thread that was a session here, and not under another Codex.
  const leave = (cid, j, under) => {
    const env = { ...cleanEnv(), CODEX_THREAD_ID: cid };
    const p = under ? spawn('/bin/sh', [under, process.execPath, j.script], { env: cleanEnv(), detached: true, stdio: 'ignore' }) : spawn(process.execPath, [j.script], { env, detached: true, stdio: 'ignore' });
    p.unref(); pids.add(p.pid);
  };
  const codexCli = path.join(work, 'codex'); // (a Codex that has the thread open: it runs a tool call)
  fs.writeFileSync(codexCli, `CODEX_THREAD_ID=${thread} "$1" "$2" &\nwait\n`);
  const [away, foreign, tool] = ['away', 'foreign', 'tool'].map(job);
  const stranger = crypto.randomUUID();
  leave(thread, away); leave(stranger, foreign); leave(thread, tool, codexCli);
  await until(() => runs(away) && runs(foreign) && runs(tool), 5000, 'the jobs run');
  const g = await ghost(thread);
  check(g?.title === 'first' && g.cwd === work && g.procs.map((p) => p.pid).join() === String(away.pid()), `the ghost lists what an ended session left, by its name, without another Codex's tool call (${JSON.stringify(g)})`);
  check(!(await ghost(stranger)), 'a thread that was never a session here is not listed');
  const stop = await cmd({ type: 'stopLeftRunning', pid: away.pid() });
  check(!stop.error && await until(() => !runs(away), 5000, 'it stops').catch(() => false) && runs(foreign) && runs(tool), `and stops there (${stop.error || 'ok'})`);

  // Reattached: the history shows the report as what it was.
  const back = await ask('resume', { nativeSessionId: thread, cwd: work });
  await until(() => stream.state(back.sid) === 'idle' || stream.of(back.sid).some((e) => e.kind === 'sys'), 5000, 'the session is back');
  await page.locator(`.sess[data-sid="${back.sid}"]`).click();
  await page.locator('#feed .turn.trigger .trig').waitFor({ timeout: 5000 }).catch(() => {});
  check(await page.locator('#feed .turn.trigger .trig').count() === 1 && !/task-notification/.test(await page.locator('#feed').innerText()), 'a reattached conversation draws the report as that bubble too');

  // Its runtime ends: what its sessions left running goes too, as with a Claude session's CLI.
  const last = job('last');
  await run(back.sid, `leave ${last.script}`);
  check(await until(async () => (await procs(back.sid)).includes(last.pid()), 8000, 'listed').catch(() => false), 'the reattached session lists a new one');
  await ask('send', { sid: back.sid, text: 'crash' });
  check(await until(() => !runs(last), 8000, 'it stops').catch(() => false), 'the runtime ending stops what its sessions left running');
  check(!pageErrors.length, `no page errors (${pageErrors.join('; ')})`);
} finally {
  stream.req.destroy();
  await browser.close();
  client.kill();
}
await finish();
