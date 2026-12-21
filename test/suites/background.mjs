// Work that reports back on its own, on the fake engine (background.engine.mjs; how Claude's own units, background
// tasks, subagents, messages and schedules are read: claude-session.mjs).
// Units: what a session starts outside its engine, systemd units (`systemd-run --user`, with test/fakeunits for the
// systemd a Mac lacks) and a process left running. Each is bound to the session (its Tasks tab), and when it ends
// the engine hears of it as of a background task: a turn of its own, headed by the task's bubble (jobs that end together
// share one), after the messages you queued. One stopped from here says nothing; detaching the session stops its
// units, and one of a session that is no longer running shows in Left running and stops there.
// Triggers: turns you didn't send have a bubble at the head saying what started each (a background task, another
// session's message, a schedule firing); a subagent's report read mid-turn sits inside that turn; the same heads come
// back when the conversation is read again from the engine.
import { PORT, onFakes, startSuite, startSession, check, until, expectSoon, waitResults, turn, eventStream, hold, fire, reconnectNow, workDir, reloadPage, killDaemon, daemonPids, endSuite, send } from '../lib.mjs';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

onFakes();

// (the daemon scans for processes and units every 500 ms, not 10 s, and as the suite fires its scans; a unit counts as a
// Bash call's for 1.5 s after the call, not 5 s: past the second it may show as started, a Mac's uptime being whole seconds)
const BIND_MS = 1500;
Object.assign(process.env, { IRO_SCAN_MS: '500', IRO_UNIT_BIND_MS: String(BIND_MS) });
// (the daemon asks systemctl and journalctl on its PATH; the session's commands name the fake systemd-run by its path)
const FAKE = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'fakeunits');
const SR = path.join(FAKE, 'systemd-run');
const UNITS = process.env.FAKE_UNITS_DIR = workDir('fake-units');
process.env.PATH = `${FAKE}:${process.env.PATH}`;
// a job the session leaves running: it ends once the file go-job is there
const W = workDir('work-units', { 'job.js': "const fs = require('fs'); setInterval(() => { if (fs.existsSync('go-job')) process.exit(0); }, 100);\n" });
const A = workDir('work-trig-a');
const L = workDir('work-units-left');
const touch = (name) => fs.writeFileSync(path.join(W, name), '');
const killUnits = () => {
  for (const x of fs.readdirSync(UNITS).filter((n) => n.endsWith('.json'))) {
    try { process.kill(-JSON.parse(fs.readFileSync(path.join(UNITS, x), 'utf8')).pid, 'SIGKILL'); } catch {}
  }
};
process.on('exit', () => { try { killUnits(); touch('go-job'); touch('go-turn'); } catch {} });

const suite = await startSuite(PORT);
const { page, token, cmd } = suite;
const T = eventStream(PORT, token);
await until(() => T.up, 15000, 'event stream up');
const results = () => page.locator('.turn-foot .meta.result').count();
const turns = page.locator('.turn.trigger');
const bubble = (src) => page.locator(`.turn.trigger .trig.src-${src}`);

// ---- units ----
const tag = randomBytes(3).toString('hex');
const U1 = `iro-e2e-${tag}`, U2 = `iro-e2e2-${tag}`, BF1 = `iro-bf-a-${tag}`, BF2 = `iro-bf-b-${tag}`, LEFT = `iro-left-${tag}`;

// 1. The session starts two units with systemd-run and a job with nohup: bound to the session by its commands
await startSession(page, W, `Start the units: ${JSON.stringify({ sr: SR, u1: U1, u2: U2 })}`);
await waitResults(page, 1, { timeout: 20000, what: 'the session launched the units and the job' });
const sid = (await cmd({ type: 'overview' })).data[0]?.sid;
const procs = async (of = sid) => { await fire('unitScan'); await cmd({ type: 'overview' }); return (await cmd({ type: 'activity', sid: of })).data?.procs || []; }; // (overview: a scan now; the units' by the next look)
const has = async (unit) => (await procs()).some((p) => p.unit === `${unit}.service`);
const job = async () => (await procs()).find((p) => !p.unit && /job\.js/.test(p.cmd));
check(await until(async () => (await has(U1)) && (await has(U2)) && !!(await job()), 10000), `the units and the job are the session's background processes (${JSON.stringify(await procs())})`);
await page.click('#railtabs button[data-tab="tasks"]');
const row = (name) => page.locator('#runlist .run-item').filter({ hasText: name });
check(await until(async () => (await row(U1).count()) === 1, 5000), 'the Tasks tab lists a unit by its name');

// 2. both units end together: one turn, headed by a bubble for each (exit code, what it printed)
const daemonLog = () => { try { return fs.readFileSync(path.join(process.env.IRO_DIR, 'daemon.log'), 'utf8'); } catch { return ''; } };
touch('go-units');
// (the report goes a moment after the scan that saw them end, with all that ended in it: here once both are in it)
await until(() => { void fire('unitScan'); return [U1, U2].every((u) => new RegExp(`unit:\\w+ ended: Background command "${u}"`).test(daemonLog())); }, 10000, 'the daemon saw both units end');
await fire('report');
await waitResults(page, 2, { timeout: 15000, what: 'the units ended and the engine answered the report' });
const heads = turns.last().locator('.trig-head .trig');
const texts = await heads.locator('.trig-btn').allTextContents();
check(texts.length === 2 && texts.some((t) => t.includes(U1) && /exit 3/.test(t)) && texts.some((t) => t.includes(U2) && /done/.test(t)),
  `one turn, a Background task bubble for each unit: the exit code, done for an exit 0 (${JSON.stringify(texts)})`);
const b1 = heads.filter({ hasText: U1 });
await b1.locator('.trig-btn').click();
check(/UNIT-OUT-7/.test(await b1.locator('.trig-pane').textContent().catch(() => '')), 'it opens to what the unit printed');
check(await until(async () => !(await has(U1)) && !(await has(U2)), 5000), 'the units have left the Tasks tab');

// 3. two more, which run until they are stopped (those started elsewhere, bound by the session's transcript: claude-session.mjs)
await turn(page, `Start more units: ${JSON.stringify({ sr: SR, bf1: BF1, bf2: BF2 })}`, { timeout: 15000, what: 'the session started two more units' });
check(await until(async () => (await has(BF1)) && (await has(BF2)), 15000), `both are bound to the session (${JSON.stringify(await procs())})`);

// 4. the job ends while the engine is busy and you have queued a message: yours goes first, then the report
const n = await results();
const bashCmds = () => T.tools(sid, (ev) => ev.tool === 'command').map((e) => e.ev.command);
await send(page, 'Hold on until go-turn');
await until(() => bashCmds().some((c) => c.includes('go-turn')), 10000, 'the turn is busy');
touch('go-job');
// (once the page's send of the first is done, as its input emptied says: an Enter while one is under way sends nothing)
await until(async () => await page.$eval('#input', (e) => e.value) === '', 10000, 'the page done sending the first');
await send(page, 'Reply with just: second');
await until(async () => !(await job()), 10000, 'the job\'s end is seen while the turn runs');
touch('go-turn');
await waitResults(page, n + 3, { timeout: 20000, what: 'your two turns and the report' });
const order = T.of(sid).filter((e) => e.kind === 'user_text' || e.kind === 'notify').slice(-3).map((e) => (e.kind === 'notify' ? `notify:${e.title}` : e.text));
check(order[0] === 'Hold on until go-turn' && order[1] === 'Reply with just: second' && /^notify:node job\.js/.test(order[2]), `your queued message went before the report (${JSON.stringify(order)})`);
const t2 = await turns.last().locator('.trig-btn').first().textContent().catch(() => '');
check(/^Background tasknode job\.js/.test(t2) && /ended$/.test(t2), `a bubble says the job ended (${t2})`);

// 5. stopped from the Tasks tab: it stops, and the engine is told nothing
const m = await results(), k = await turns.count();
await fire('report'); // (the job's moment above may still be running: its report went once the turn was over)
await hold(page, `#runlist .run-item:has-text("${BF1}") .run-stop`);
check(await until(async () => !(await has(BF1)), 5000), 'Stop (held) stops the unit');
await until(() => { void fire('unitScan'); return /unit:\w+ ended \(stopped on purpose: not reported\)/.test(daemonLog()); }, 5000, 'the daemon saw the unit end');
// (a report would wait its moment, 1.5 s: none waits)
const pending = await fire('report');
check(pending === 0 && await results() === m && await turns.count() === k, `no turn for a unit stopped from here (${pending} reports waiting)`);

// 6. the session detached: its unit stops with it; one of a session that ended by itself shows in Left running and
// stops there (one started after a detach, by hand, is bound by the transcript: claude-session.mjs)
const fakeEnd = (unit) => { // (how the fake systemd's latest run of it ended, or null while it runs)
  const u = fs.readdirSync(UNITS).filter((x) => x.endsWith('.json')).map((x) => JSON.parse(fs.readFileSync(path.join(UNITS, x), 'utf8'))).filter((x) => x.unit === `${unit}.service`).sort((a, b) => a.mono - b.mono).pop();
  try { return fs.readFileSync(path.join(UNITS, `${u.inv}.exit`), 'utf8').trim(); } catch { return null; }
};
check(fakeEnd(BF2) === null, 'its unit runs before the detach');
await cmd({ type: 'close', sid });
check(await until(() => fakeEnd(BF2) === 'stopped 15', 5000), `detaching the session stops its unit (${fakeEnd(BF2)})`);
await startSession(page, L, `Start a unit, then crash: ${JSON.stringify({ sr: SR, unit: LEFT })}`);
// (it ends by itself once its unit is bound to it)
const crashing = () => T.events.filter((e) => e.kind === 'created' && e.cwd === L).pop()?.sid;
await until(async () => crashing() && (await procs(crashing())).some((p) => p.unit === `${LEFT}.service`), 10000, 'its unit bound to it');
await until(async () => (await fire('crash')) > 0, 10000, 'its crash let go'); // (bound while its command still ran, it may not wait there yet)
await until(() => T.events.some((e) => e.kind === 'state' && e.state === 'ended' && T.claudeId(e.sid) && e.sid !== sid), 15000, 'the session ended by itself');
const cid = T.events.filter((e) => e.kind === 'state' && e.state === 'ended').map((e) => T.claudeId(e.sid)).filter(Boolean).pop();
const lr = async () => ((await cmd({ type: 'leftRunning' })).data || []).find((g) => g.cid === cid)?.procs || [];
check(await until(async () => (await lr()).some((x) => x.unit === `${LEFT}.service`), 10000), `a unit of a session that ended by itself: Left running lists it (${JSON.stringify(await lr())})`);
const r = await cmd({ type: 'stopLeftRunning', unit: `${LEFT}.service` });
check(r.error == null, `Left running stops it (${r.error || 'ok'})`);
check(await until(async () => !(await lr()).length, 5000), 'and it is gone from there');
killUnits();

// ---- triggers ----
// 1. A background command finishing while the engine is idle: a turn of its own, headed by the task's bubble.
await startSession(page, A, 'Start a background command');
await waitResults(page, 1, { timeout: 15000, what: 'the engine started the background command' });
await page.hover('#feed');
await page.mouse.wheel(0, 200); // a scroll of your own lets go of the request; the feed now follows its bottom
fs.writeFileSync(path.join(A, 'go-trig'), ''); // (the command ends)
await waitResults(page, 2, { timeout: 15000, what: 'the background command reported back and the engine answered' });
await page.waitForTimeout(300); // (the report's turn drawn and laid out)
const reqTop = await page.evaluate(() => { // the card's top below the feed's (the first card sits in its own place, a bit lower)
  const f = document.getElementById('feed');
  return document.querySelector('.turn-q').getBoundingClientRect().top - f.getBoundingClientRect().top;
});
check(reqTop >= 0 && reqTop <= 60, `the report reads on below your request, which stays at the top (card ${reqTop}px below the feed's top)`);
const task = bubble('task').first();
check(await task.isVisible(), 'a turn headed by a Background task bubble');
check(!(await turns.first().locator('.turn-q').count()), 'that turn has no request card');
const taskText = await task.locator('.trig-btn').textContent();
check(/Background task/.test(taskText) && /exit 0/.test(taskText), `the bubble names it and its exit code: ${taskText}`);
check(await task.evaluate((el) => getComputedStyle(el.closest('.trig-head')).position) !== 'sticky', 'the bubble does not stick (unlike a request card)');
await task.locator('.trig-btn').click();
check(/TRIG-DONE/.test(await task.locator('.trig-pane').textContent().catch(() => '')), 'it opens to what the command printed');
await task.locator('.trig-btn').click();
check(await task.locator('.trig-pane').isHidden(), 'a second click folds it again');
check(await page.locator('#outline .ol-item').count() === 1, 'it is no anchor: the outline lists only your request');

// 2. A subagent reporting back while the engine is still working: a small bubble inside the turn running.
await turn(page, 'Launch a subagent and keep working', { timeout: 15000, what: 'the turn with the subagent ended' });
const inline = page.locator('.turn:not(.trigger) .turn-body .trig.small.src-agent');
check(await inline.count() === 1 && await bubble('agent').count() === 0, `the report sits inside the turn, not at the head of one (${await inline.count()} inside, ${await bubble('agent').count()} heading a turn)`);
check(/Subagent/.test(await inline.locator('.trig-kind').textContent()), 'labelled Subagent');
await inline.locator('.trig-btn').click();
check(/MID-REPORT-3/.test(await inline.locator('.trig-pane').textContent().catch(() => '')), 'it opens to the report');

// 3. Another session sends a message.
let n3 = await results();
await turn(page, 'Wait for a message from another session', { timeout: 15000 });
await waitResults(page, n3 + 2, { timeout: 15000, what: 'the engine answered the other session' });
const sessText = await bubble('session').first().locator('.trig-btn').textContent().catch(() => '');
check(/^work-trig-b/.test(sessText) && /PING-FROM-B/.test(sessText), `a turn headed by the sender's name and its message: ${sessText}`);

// 4. A schedule firing.
n3 = await results();
await turn(page, 'Schedule a prompt', { timeout: 15000 });
await waitResults(page, n3 + 2, { timeout: 15000, what: 'the engine answered the schedule' });
const wakeText = await bubble('wakeup').first().locator('.trig-btn').textContent().catch(() => '');
check(/^Wakeup/.test(wakeText) && /TICK-9/.test(wakeText), `a turn headed by the scheduled prompt: ${wakeText}`);

// 5. Read back (a daemon restart: the conversation is read again from what the engine kept).
killDaemon();
await until(() => !daemonPids().length, 5000, 'the daemon stopped');
await reconnectNow(PORT);
await reloadPage(page);
await page.click(`.folder[data-dir="${A}"] .sess`);
const heads2 = async () => Object.fromEntries(await Promise.all(['task', 'session', 'wakeup'].map(async (src) => [src, await bubble(src).count()])));
await expectSoon(async () => { const h = await heads2(); return h.task >= 1 && h.session >= 1 && h.wakeup >= 1 && h; }, 'read again: the same heads', 15000);
check(!(await page.locator('.turn-q-text', { hasText: /^(PING-FROM-B|<task-notification>|Reply with just: TICK-9)/ }).count()), 'none of them shows as a request of yours');

await endSuite(suite);
