// What Claude Code is told and what it says, as the page shows it: the page's own behaviour is tested on the fake
// engine (turns, session, queue, quote, states, statusline); this suite keeps what is Claude's. An answered
// AskUserQuestion reaches the model; Always allow on a Write holds for the next Write; a picture named in the text
// stands there in the message's content; its models, permission modes (⇧Tab's cycle) and plan limits; a Bash as a
// running command, a background Bash as a task and stopping it; a session found again in its transcript after a
// daemon restart, with the time each message was sent. On the stand-in CLI (test/fakeclaude, claude-feed.fake.mjs).
import fs from 'node:fs';
import path from 'node:path';
import { PORT, startSuite, startSession, killDaemon, check, until, wait, hold, turn, workDir, expectSoon, seen, reloadPage, eventStream, endSuite, MODE, send } from '../lib.mjs';

const WORK = workDir('claude-feed');
const suite = await startSuite(PORT, { dialog: 'dismiss' });
const { page, token, cmd } = suite;
const T = eventStream(PORT, token);
const txt = async (id) => ((await page.locator('#' + id).textContent()) || '').trim();
const dotClass = () => page.locator('.sess.active .dot').getAttribute('class');
const rows = page.locator(`.folder[data-dir="${WORK}"] .sess`);
// The daemon confirming a mode change (the conversation has no line for it), after `act`.
const modeSets = (mode) => T.events.filter((e) => e.kind === 'meta' && e.choice?.access?.mode === mode).length;
// (and the page showing it: it draws it from the same event the stream has, and either may come first)
const modeSet = async (mode, act) => { const n = modeSets(mode); await act(); return until(async () => modeSets(mode) > n && await page.inputValue(MODE) === mode, 10000, `the daemon setting mode ${mode}, and the page showing it`); };
// When the first request was sent, as its card says.
const sentAt = () => page.locator('.turn .turn-time').first().evaluate((t) => Date.parse(t.dateTime));

// ---- an answered AskUserQuestion reaches the model; Always allow on a Write holds for the next one ----
const t0 = Date.now();
await startSession(page, WORK, 'Ask me which color I prefer, then write it to color.txt', { mode: 'default' });
await page.locator('.approval .q').first().waitFor({ timeout: 15000 });
await page.click('.approval label:has-text("Blue") input');
await page.click('.approval button:has-text("Submit")');
const always = page.locator('.approval button', { hasText: 'Always allow' });
check(await seen(always, 15000), 'the Write asks, with Always allow offered');
await always.click();
await page.locator('.meta.result').first().waitFor({ timeout: 15000 });
const turnDone = Date.now();
check(fs.readFileSync(path.join(WORK, 'color.txt'), 'utf8') === 'Blue', 'the answer reached Claude as its tool result: color.txt = Blue');
await send(page, 'Write b.txt');
await page.locator('.meta.result').nth(1).waitFor({ timeout: 15000 });
check(await page.locator('.approval:not(:has(.q))').count() === 1 && fs.existsSync(path.join(WORK, 'b.txt')), 'the second Write is not asked again');
const sid = await page.locator('.sess.active').getAttribute('data-sid');

// ---- its models, permission modes and plan limits ----
await expectSoon(async () => /\d%/.test(await txt('usageBtn [data-engine=claude] [data-window=five]')) && /\d%/.test(await txt('usageBtn [data-engine=claude] [data-window=week]')), 'the plan limits come in');
check(/5h12%/.test(await txt('usageBtn [data-engine=claude] [data-window=five]')) && /Weekly34%/.test(await txt('usageBtn [data-engine=claude] [data-window=week]')), `the plan limits Claude reports (${await txt('usageBtn [data-engine=claude] [data-window=five]')} / ${await txt('usageBtn [data-engine=claude] [data-window=week]')})`);
check(/Sonnet|Opus/.test(await page.locator('#modelBtn').textContent()), `the model button names Claude's model (${await page.locator('#modelBtn').textContent()})`);
await page.click('#input');
await page.keyboard.press('Alt+KeyM');
await page.locator('.model-pop').waitFor({ timeout: 3000 });
const labels = await page.locator('.model-pop .dd-label').allTextContents();
check(labels.some((l) => /Opus/.test(l)) && labels.some((l) => /Haiku/.test(l)) && !labels.some((l) => /^keep\b|default/i.test(l)) && new Set(labels).size === labels.length,
  `its models, without its "Default" entry (the same model as another), no duplicates (${labels})`);
await page.keyboard.press('Escape');
check(await page.inputValue(MODE) === 'default', `the mode it started in (${await page.inputValue(MODE)})`);
await page.click('#input');
await modeSet('acceptEdits', () => page.keyboard.press('Shift+Tab'));
check(await page.inputValue(MODE) === 'acceptEdits', '⇧Tab: Ask before edits → Accept edits');
await modeSet('auto', () => page.keyboard.press('Shift+Tab'));
check(await page.inputValue(MODE) === 'auto', '⇧Tab again: → Auto mode');
await modeSet('acceptEdits', async () => {
  await page.locator('#statusbar .dd-modepick').click();
  await page.locator('.dd-menu .dd-item', { hasText: 'Accept edits' }).click();
});
check(await page.inputValue(MODE) === 'acceptEdits', 'the mode menu picks Accept edits');

// ---- a picture named in the text stands where it was named in the message's content ----
{
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const n = T.results(sid).length;
  await cmd({ type: 'send', sid, text: '> Every replayed event carries the server time\nWhat does this mean, next to ￼?', images: [{ media_type: 'image/png', data: png, placed: true }] });
  await until(() => T.results(sid).length > n, 15000, 'the answer to the message with the picture');
  // (the transcript the fake Claude keeps: what it got, as it got it)
  const dir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects');
  const lines = fs.readdirSync(dir).flatMap((d) => fs.readdirSync(path.join(dir, d)).filter((f) => f.endsWith('.jsonl')).map((f) => fs.readFileSync(path.join(dir, d, f), 'utf8'))).join('\n');
  const content = lines.split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((m) => m.type === 'user' && Array.isArray(m.message?.content) && m.message.content.some((b) => b.type === 'image')).at(-1)?.message.content || [];
  check(content.map((b) => b.type).join() === 'text,image,text' && content[0].text === '> Every replayed event carries the server time\nWhat does this mean, next to ' && content[2].text === '?',
    `Claude gets the quote as a quote block, and the picture where it was named (${JSON.stringify(content.map((b) => b.type === 'text' ? b.text : b.type))})`);
}

// ---- a Bash is a running command; Ctrl+C interrupts it ----
await send(page, 'Run sleep 30, then reply with just: slept');
await expectSoon(() => T.msgs.some((m) => m.type === 'event' && m.kind === 'ev' && m.ev.type === 'item' && m.ev.tool === 'command' && m.ev.command === 'sleep 30' && m.ev.name === 'Bash'), 'Claude\'s Bash is a command step, named Bash');
await expectSoon(async () => /^Running Bash/.test(await page.locator('#act-label').textContent()), 'the activity line names the Bash running');
await page.keyboard.press('Control+c');
check(await page.waitForFunction(() => document.getElementById('stop').disabled, null, { timeout: 10000 }).then(() => true, () => false), 'Ctrl+C stops it');
check(await until(async () => (await dotClass()) === 'dot st-idle', 5000), `and the session lives on, idle (${await dotClass()})`);

// ---- a background Bash is a task, stopped from the Tasks tab ----
check(await turn(page, 'Start a background wait, then reply with just: started', { timeout: 20000 }), 'a turn starts a background Bash');
check(await until(async () => (await dotClass()) === 'dot st-busy background', 5000), `still busy after the turn: green, one ring (${await dotClass()})`);
await page.click('#railtabs button[data-tab="tasks"]');
check(await seen(page.locator('#runlist .run-item .run-kind', { hasText: 'shell' })), 'the Tasks tab lists it as a shell');
await hold(page, page.locator('#runlist .run-item .run-stop').first());
check(await until(async () => (await dotClass()) === 'dot st-idle', 10000), `stopping it there stops Claude's task: idle (${await dotClass()})`);

// ---- a daemon restart: the session found again in its transcript, with when each message was sent ----
killDaemon();
await page.waitForFunction(() => /reconnecting/.test(document.getElementById('conn').textContent), null, { timeout: 10000 }).catch(() => {});
await page.locator('#conn .dot.up').waitFor({ timeout: 20000 });
await rows.first().waitFor({ timeout: 5000 }).catch(() => {});
check(await rows.count() === 1 && await page.locator(`.folder[data-dir="${WORK}"] .sess.detached`).count() === 1, 'after a daemon restart the session is found again in its transcript, detached');
await rows.first().click();
await page.locator('.turn-q', { hasText: 'Ask me which color' }).first().waitFor({ timeout: 10000 }).catch(() => {});
check(await page.locator('.turn-q', { hasText: 'Ask me which color' }).count() === 1, 'its earlier conversation is shown');
// (the transcript has the time the CLI took the message in: after the send, before the turn ended)
const at = await sentAt();
check(at >= t0 - 2000 && at <= turnDone, `the conversation keeps the time it was sent, not when it was read again (${new Date(t0).toISOString()} → ${new Date(at).toISOString()})`);
check(await turn(page, 'Reply with just: again', { timeout: 20000 }), 'sending to it resumes it and runs the turn');
await reloadPage(page);
await rows.first().waitFor({ timeout: 10000 });
await wait(300);
check(await rows.count() === 1 && await page.locator('.sess.detached').count() === 0, 'it is live again, listed once');

T.req.destroy();
await endSuite(suite);
