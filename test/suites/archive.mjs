// Archiving live sidebar sessions (right-click → Archive): an archived row stays gone across a page reload
// and a daemon restart, the rows left keep their own conversations, and reopening one from Past sessions
// brings it back. (Archiving a remembered, detached row: test/suites/sidebar.mjs.) The three conversations are
// the fake engine's, written here, reopened: no turns. (Claude's transcripts read back: test/suites/claude-sidebar.mjs.)
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { PORT, check, until, reconnectNow, startSuite, addFolder, killDaemon, openFolderHistory, hold, workDir, reloadPage, endSuite, onFakes } from '../lib.mjs';

onFakes();
const DIR = workDir('work-archive');
const WORDS = ['ALPHA', 'BRAVO', 'CHARLIE'];
// A conversation as the fake engine keeps it in its home (server/engines/fake): one question, its answer.
function conversation(word, i) {
  const id = randomUUID(), turn = randomUUID(), t = Date.now() - (10 - i) * 60e3;
  const events = [
    { type: 'turn.start', turn, by: 'user', at: t },
    { type: 'item', turn, phase: 'end', at: t, id: randomUUID(), kind: 'user', text: `Reply with just the word ${word}.` },
    { type: 'item', turn, phase: 'end', at: t + 1000, id: randomUUID(), kind: 'text', text: word },
    { type: 'turn.end', turn, how: 'done', tokens: { input: 10, output: 10 }, at: t + 1000 },
  ];
  const home = path.join(process.env.IRO_DIR, 'engines', 'fake-a');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, `${id}.json`), JSON.stringify({ id, cwd: DIR, title: '', at: t + 1000, turns: [{ turn, events }] }));
  return id;
}
const ids = WORDS.map(conversation);

const { client, cmd, browser, page, pageErrors: errors } = await startSuite(PORT);
await addFolder(page, DIR);
const opened = [];
for (const id of ids) opened.push(await cmd({ type: 'resume', engine: 'fake-a', nativeSessionId: id, cwd: DIR }));
check(opened.every((r) => r.data?.sid), `the three sessions reopen from their conversations (${opened.map((r) => r.error || 'ok')})`);
const rows = () => page.locator(`.folder[data-dir="${DIR}"] .sess`);
await until(async () => (await page.locator(`.folder[data-dir="${DIR}"] .sess.idle`).count()) === 3, 15000, 'all three live');
await openFolderHistory(page, DIR);
await page.locator('.hlist').getByText('No past sessions in this folder.').waitFor();
await page.keyboard.press('Escape');

// Each row opens its own conversation: the question in its feed carries its word.
async function bindings() {
  const out = [];
  for (let i = 0; i < await rows().count(); i++) {
    await rows().nth(i).click();
    await page.locator('#feed .turn-q-text').first().waitFor({ timeout: 8000 }).catch(() => {}); // (a detached one reads its transcript first)
    const q = (await page.locator('#feed .turn-q-text').first().textContent().catch(() => '')) || (await page.locator('#feed').textContent()).slice(0, 80);
    out.push(WORDS.find((w) => q.includes(w)) || `?${q.slice(0, 30)}`);
  }
  return out;
}
// (the rows from all the page heard before it was up, as the next frames draw them)
const drawn = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
const before = await bindings();
check(before.length === 3 && new Set(before).size === 3, `three rows, each with its own conversation (${before})`);

// (bindings() leaves the last row open)
async function archive(word, { open = false } = {}) {
  const order = await bindings(), i = order.indexOf(word);
  if (open) await rows().nth(i).click();
  check(open === (await rows().nth(i).evaluate((r) => r.classList.contains('active'))), `${word}'s row is ${open ? '' : 'not '}the open one`);
  await rows().nth(i).click({ button: 'right' });
  await hold(page, page.locator('.ctx-item', { hasText: 'Archive' }));
  // (its row gone first: a row taken away while bindings() goes through them would leave it clicking at nothing)
  await until(async () => await rows().count() === order.length - 1, 10000, `${word}'s row goes`);
  check(!(await bindings()).includes(word), `${word} leaves the sidebar`);
}

// Archive one that is not open, then the open one.
const other = WORDS.find((w) => w !== before.at(-1) && w !== 'BRAVO');
await archive(other);
await archive('BRAVO', { open: true });
const left = WORDS.filter((w) => w !== other && w !== 'BRAVO');
let now = await bindings();
check(JSON.stringify(now) === JSON.stringify(left), `after archiving ${other} and BRAVO: ${now}`);

// A reload replays the event log: the archived rows must stay gone, the rest keep their conversations.
await reloadPage(page);
await rows().first().waitFor({ timeout: 10000 });
await drawn();
now = await bindings();
check(JSON.stringify(now) === JSON.stringify(left), `after a reload: ${now}`);

// A daemon restart lists the remembered sessions again: not the archived ones. The open one is a
// detached row whose transcript is read once the connection is up (the replay comes first).
killDaemon();
await page.waitForFunction(() => !document.querySelector('#conn .dot.up'), null, { timeout: 10000 }).catch(() => {});
await reconnectNow(PORT);
await reloadPage(page);
await rows().first().waitFor({ timeout: 10000 });
await drawn();
now = await bindings();
check(JSON.stringify([...now].sort()) === JSON.stringify([...left].sort()), `after a daemon restart: ${now}`);

// Reopening an archived one from Past sessions brings it back, with its own conversation.
await openFolderHistory(page, DIR);
await page.locator('.modal .hrow', { hasText: 'BRAVO' }).first().click();
await page.locator('.detached-note button', { hasText: 'Reattach' }).click(); // (a past session opens to read: Reattach goes on with it)
await until(async () => (await bindings()).includes('BRAVO'), 15000, 'BRAVO reopened');
await reloadPage(page);
await rows().first().waitFor({ timeout: 10000 });
await drawn();
now = await bindings();
check(now.includes('BRAVO') && !now.includes(other) && new Set(now).size === now.length, `reopened from Past sessions, and still there after a reload: ${now}`);

await endSuite({ browser, client, errors });
