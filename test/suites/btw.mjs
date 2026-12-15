// The composer's memory (↑/↓ history, the grey completion, the predicted next prompt) and /btw: a side thread on
// a fork of the session, with follow-ups, listed in the rail's btw tab, asked while the main turn runs, and still
// there (and able to go on) after a daemon restart.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PORT, startSuite, startSession, newDraft, openFolderHistory, killDaemon, daemonPids, hold, until, check, expectSoon, seen, waitResults, turn, command, workDir, endSuite } from '../lib.mjs';

const WORK = workDir('btw');
const suite = await startSuite(PORT);
const { page } = suite;
const ghost = () => page.locator('#ghost .g').textContent();
const answers = () => page.locator('#btw .btw-answer:not(.live)');
const lastAnswer = async () => (await answers().last().textContent()).trim();
const turns = () => page.locator('.turn').count();

await startSession(page, WORK, 'Remember the codeword PELICAN. Reply with just: ok');
check(await waitResults(page, 1, { timeout: 30000 }), 'first turn');
check(await turn(page, 'What is 2+2? Reply with just the number.', { timeout: 30000 }), 'second turn');
check(await turn(page, 'What is 3+3? Reply with just the number.', { timeout: 30000 }), 'third turn');

// ---- history with ↑/↓ ----
await page.click('#input');
await page.keyboard.type('draft text');
await page.keyboard.press('ArrowUp');
check(await page.$eval('#input', (e) => e.value) === 'draft text', '↑ with text in the box does not recall history');
await page.fill('#input', '');
await page.keyboard.press('ArrowUp');
check(await page.$eval('#input', (e) => e.value) === 'What is 3+3? Reply with just the number.', '↑ in an empty box recalls the last message');
await page.keyboard.press('ArrowUp');
check(await page.$eval('#input', (e) => e.value) === 'What is 2+2? Reply with just the number.', '↑ again goes further back');
await page.keyboard.press('ArrowDown');
await page.keyboard.press('ArrowDown');
check(await page.$eval('#input', (e) => e.value) === '', '↓ past the newest empties the box again');
// (each session has its own: a new one recalls nothing, and back in the first ↑ recalls its last message again)
const firstTitle = await page.locator('.sess.active .sess-title').textContent();
await newDraft(page, WORK);
await page.locator('.sess.active .sess-title', { hasText: firstTitle }).waitFor({ state: 'detached' });
await page.click('#input');
await page.keyboard.press('ArrowUp');
check(await page.$eval('#input', (e) => e.value) === '', '↑ in a new session does not recall another session\'s messages');
await page.locator('.sess-title', { hasText: firstTitle }).first().click();
await page.click('#input');
await page.keyboard.press('ArrowUp');
check(await page.$eval('#input', (e) => e.value) === 'What is 3+3? Reply with just the number.', '↑ back in the first session recalls its last message');
await page.fill('#input', '');

// ---- the grey completion from history; → accepts it ----
await page.keyboard.type('What is 2');
check((await ghost()) === '+2? Reply with just the number.', `a grey completion from history (${JSON.stringify(await ghost())})`);
await page.keyboard.press('ArrowRight');
check(await page.$eval('#input', (e) => e.value) === 'What is 2+2? Reply with just the number.', '→ accepts it');
await page.fill('#input', '');

// ---- the predicted next prompt in the empty box; Tab accepts it ----
check(await turn(page, 'Write a Python function is_prime(n) in a code block, nothing else. Do not create files.', { timeout: 30000 }), 'fourth turn');
await page.click('#input');
await expectSoon(async () => (await ghost()) === 'Now add unit tests for is_prime', 'the guessed next prompt shows grey in the empty box');
await page.keyboard.press('Tab');
check(await page.$eval('#input', (e) => e.value) === 'Now add unit tests for is_prime', 'Tab accepts the guessed prompt');
await page.fill('#input', '');

// ---- a side thread: answered from the conversation, follow-ups keep the thread, the conversation stays as it was ----
await command(page, '/btw what codeword did I give you?');
await expectSoon(async () => await answers().count() === 1 && await lastAnswer() === 'PELICAN', '/btw answers from the conversation');
await page.fill('#btw .btw-input', 'Spell it backwards, letters only.');
await page.press('#btw .btw-input', 'Enter');
await expectSoon(async () => await answers().count() === 2 && await lastAnswer() === 'NACILEP', 'a follow-up keeps the thread');
check(await turns() === 4, 'the side thread stays out of the conversation');
await page.locator('#btw .btw-close').click();
check(await page.locator('#btw').count() === 0, 'the btw card closes');

// the rail's btw tab lists the thread; a click reopens all of it; opening the Usage page closes it
await page.click('#railtabs button[data-tab="btw"]');
await expectSoon(async () => await page.locator('#rail #btwlist .btw-item').count() === 1 && /2 exchanges/.test(await page.locator('#btwlist .btw-item .m').textContent()),
  'the btw tab in the right rail lists the thread with its 2 exchanges');
await page.locator('#btwlist .btw-item').first().click();
check(await page.locator('#btw .btw-user').count() === 2 && await answers().count() === 2, 'clicking it reopens the whole thread');
await page.locator('#usageBtn').click();
check(await page.locator('#btw').count() === 0, 'the btw card closes when the Usage page opens');
await page.locator('#usageBack').click();

// ---- /btw while the main turn runs (it waits for the side question: see btw.fake.mjs) ----
await page.fill('#input', 'Write 40 numbered one-sentence facts about rivers.');
await page.press('#input', 'Enter');
check(await seen(page.locator('.turn').nth(4).locator('.md.assistant').first(), 10000), 'the main turn is under way');
await command(page, '/btw what codeword did I ask you to remember?');
await expectSoon(async () => /PELICAN/.test(await page.locator('#btw .btw-body').textContent()), '/btw answers while the main turn runs');
check(!(await page.locator('#busy').isHidden()), '… and the main turn is still running then');
check(await waitResults(page, 5, { timeout: 30000, approve: false }), 'the main turn finished normally');
check(await turns() === 5 && !/codeword/i.test(await page.locator('.turn').last().textContent()), 'the side question did not get into the conversation');
await page.locator('#btw .btw-close').click();

// ---- the side question's CLI: started as the session's is (its tools too: the API's cache of the conversation serves
// only a request that begins alike), and gone with its answer ----
const startedWith = (f) => JSON.parse(fs.readFileSync(path.join(process.env.CLAUDE_CONFIG_DIR, f), 'utf8'));
const own = /^--(resume|fork-session|no-session-persistence|max-turns|replay-user-messages|include-hook-events)\b/; // (what only one of them has; none of it is in a request's beginning)
const shared = (argv) => argv.filter((a, i) => !own.test(a) && !(own.test(argv[i - 1] || '') && !a.startsWith('--'))).map((a) => a.replace(/claude-opus-5-5|claude-sonnet-5-5/, 'M')).sort().join(' ');
const side = startedWith('btw-asked'), main = startedWith('btw-main');
const toolArgs = (argv) => argv.flatMap((a, i) => (/^--(tools|disallowedTools)\b/.test(a) ? [a, a.includes('=') ? '' : argv[i + 1]] : [])).join(' ');
check(side.some((a) => a.startsWith('--fork-session')) && toolArgs(side) === toolArgs(main), 'a side question goes to a fork that has the session\'s tools');
check(shared(main).split(' ').every((a) => shared(side).includes(a)), `… started with what the session was\n  ${shared(main)}\n  ${shared(side)}`);
const forks = () => daemonPids().flatMap((pid) => { try { return execFileSync('pgrep', ['-f', '-P', pid, 'fork-session']).toString().trim().split('\n').filter(Boolean); } catch { return []; } });
check(await until(() => !forks().length, 10000), 'its CLI has ended with its answer (the threads stay: one goes on below)');
await hold(page, '#closeSess');
await expectSoon(async () => await page.locator('#closeSess').textContent() === 'Reattach', 'the session is detached');

// ---- detached: its threads can be read, a question waits for a reattach ----
await command(page, '/btw and now?');
check(await seen(page.locator('.toast.note', { hasText: 'Reattach this session first' }), 5000) && await page.locator('#btw').count() === 0, '/btw on a detached session asks to reattach it first');
await page.locator('#btwlist .btw-item', { hasText: '2 exchanges' }).click();
await page.fill('#btw .btw-input', 'Still there?');
await page.press('#btw .btw-input', 'Enter');
check(await answers().count() === 2 && await page.locator('#btw .btw-user').count() === 2 && await page.$eval('#btw .btw-input', (e) => e.value) === 'Still there?', 'its old threads can be read; a follow-up stays in its box');
await page.locator('#btw .btw-close').click();

// ---- after a daemon restart the thread is still there and goes on ----
killDaemon();
await page.getByText('reconnecting to local').waitFor({ timeout: 20000 });
await page.locator('#conn .dot.up').waitFor({ timeout: 20000 });
await openFolderHistory(page, WORK);
await page.locator('.hrow', { hasText: 'codeword' }).first().click();
await page.locator('.detached-note button', { hasText: 'Reattach' }).click(); // (a past session opens to read: Reattach goes on with it)
await page.getByText('earlier conversation above').waitFor({ timeout: 20000 });
const thread = page.locator('#btwlist .btw-item', { hasText: '2 exchanges' });
check(await seen(thread, 10000), 'the thread survives a daemon restart');
await thread.click();
await page.fill('#btw .btw-input', 'What did you answer to my previous side question? Quote it.');
await page.click('#btw .btw-send'); // (the pill's send button)
await expectSoon(async () => await answers().count() === 3 && await lastAnswer() === 'NACILEP', 'going on after the restart, it still knows the thread', 20000);

await endSuite(suite);
