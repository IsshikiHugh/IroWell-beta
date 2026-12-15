// A message to a conversation gone cold (an hour idle, a long context): the page asks before it goes, since Claude's
// cache of the conversation is gone and all of it is written again. Send as it is, compact first, or not at all.
// The hour and the length are written into the transcript, as a last answer of long ago, with the session detached:
// reattached, how old the conversation is and what it takes are read from Claude Code (as codex-cold.mjs does for Codex).
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { PORT, startSuite, startSession, check, until, seen, expectSoon, waitResults, workDir, endSuite } from '../lib.mjs';

const WORK = workDir('work-cold');
const suite = await startSuite(PORT, { dialog: () => new Promise(() => {}) }); // (answered below, by its keys)
const { page, cmd } = suite;
const questions = () => page.locator('.turn-q-text').allTextContents();
const input = () => page.$eval('#input', (e) => e.value);
const dialog = page.locator('.dlg');
const PROJECTS = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects');
async function answered(hoursAgo, tokens) {
  const sid = await page.evaluate(() => document.querySelector('.sess.active')?.dataset.sid);
  await cmd({ type: 'close', sid });
  const file = fs.readdirSync(PROJECTS).flatMap((d) => fs.readdirSync(path.join(PROJECTS, d)).map((f) => path.join(PROJECTS, d, f))).find((f) => f.includes('work-cold') && f.endsWith('.jsonl'));
  const last = JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n').pop());
  fs.appendFileSync(file, JSON.stringify({ ...last, type: 'assistant', parentUuid: last.uuid, uuid: randomUUID(), timestamp: new Date(Date.now() - hoursAgo * 3600e3).toISOString(),
    message: { id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'long ago' }], usage: { input_tokens: 2, cache_read_input_tokens: tokens, cache_creation_input_tokens: 0, output_tokens: 0 } } }) + '\n');
  const { data } = await cmd({ type: 'resume', engine: 'claude', nativeSessionId: last.sessionId, cwd: WORK });
  await page.locator(`.sess[data-sid="${data.sid}"]`).click();
  await page.waitForTimeout(300);
}
async function send(text) { await page.fill('#input', text); await page.press('#input', 'Enter'); }

await startSession(page, WORK, 'Reply with just: first');
check(await waitResults(page, 1, { timeout: 15000 }), 'first turn');

// ---- not asked: a short context, or an answer less than an hour old ----
await answered(3, 50_000);
await send('Reply with just: second');
check(await waitResults(page, 2, { timeout: 15000 }) && await dialog.count() === 0, 'a short conversation, however old: the message just goes');
await answered(0.9, 350_000);
await send('Reply with just: third');
check(await waitResults(page, 3, { timeout: 15000 }) && await dialog.count() === 0, 'a long one answered within the hour: too');

// ---- asked: Esc leaves the message in the input, Enter sends it ----
await answered(3.2, 350_000);
await send('Reply with just: fourth');
check(await seen(dialog), 'a long one idle for hours: the page asks first');
const text = await dialog.textContent();
check(/Idle for 3h/.test(text) && /350k tokens/.test(text), `… saying for how long, and what it costs (${text})`);
await page.screenshot({ path: path.join(process.env.IRO_TEST_OUT || WORK, 'cold.png') });
await page.keyboard.press('Escape');
await expectSoon(async () => await dialog.count() === 0 && await input() === 'Reply with just: fourth' && (await questions()).length === 3, 'Esc: nothing is sent, the message stays in the input');
await page.press('#input', 'Enter');
await seen(dialog);
await page.waitForTimeout(350); // (an Enter right as it opens is not an answer)
await page.keyboard.press('Enter');
check(await waitResults(page, 4, { timeout: 15000 }) && /fourth/.test((await questions()).at(-1)) && await input() === '', 'Enter sends it as it is');

// ---- the second action compacts the conversation first, then the message goes ----
await answered(30, 820_000);
await send('Reply with just: fifth');
await seen(dialog);
check(/Idle for 1d/.test(await dialog.textContent()), 'asked again once it has gone cold again');
await page.waitForTimeout(350);
await page.keyboard.press('ArrowDown');
check(await page.evaluate(() => document.activeElement.textContent) === 'Compact, then send', '↓ goes to the second action');
const lit = () => page.locator('.dlg .dlg-ok').evaluateAll((b) => b.map((x) => getComputedStyle(x).backgroundColor !== 'rgba(0, 0, 0, 0)').join());
await expectSoon(async () => await lit() === 'false,true', '… and only that one shows as picked', 2000);
await page.screenshot({ path: path.join(process.env.IRO_TEST_OUT || WORK, 'cold2.png') });
await page.keyboard.press('Enter');
check(await until(async () => /fifth/.test((await questions()).at(-1) || '') && await page.locator('#busy').isHidden(), 15000) && await input() === '', 'the message goes');
const feed = (await page.locator('#feed').innerText()).toLowerCase();
check(feed.lastIndexOf('context compacted') > feed.indexOf('fourth') && feed.lastIndexOf('context compacted') < feed.lastIndexOf('fifth'), 'the conversation is compacted before it');

// ---- /compact itself is never asked about ----
await answered(5, 350_000);
await send('/compact');
await page.waitForTimeout(500);
check(await dialog.count() === 0, 'a typed /compact just runs');

await endSuite(suite);
