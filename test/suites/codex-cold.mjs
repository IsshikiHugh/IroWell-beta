// A message to a Codex conversation gone cold: asked about before it goes, as a Claude session's (cold.mjs). Compacted
// first, it waits until Codex has begun and ended that: one sent as soon as Codex had taken the request was lost.
import fs from 'node:fs';
import path from 'node:path';
import { addFolder, check, finish, isGuess, outDir, PORT, REPO, seen, expectSoon, until, startSuite } from '../lib.mjs';

const work = fs.mkdtempSync(path.join(fs.realpathSync(outDir()), 'codex-cold-')), state = path.join(work, 'native');
fs.mkdirSync(state);
process.env.IRO_TEST_CODEX_BIN = path.join(REPO, 'test/fixtures/codex-app-server.mjs');
process.env.IRO_TEST_CODEX_STATE = state;
process.env.CODEX_HOME = path.join(work, 'codex-home');
const { client, cmd, browser, page } = await startSuite(PORT, { dialog: () => new Promise(() => {}) });
const asked = () => fs.readFileSync(path.join(state, 'wire.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  .filter((r) => ['turn/start', 'thread/compact/start'].includes(r.method) && !isGuess(r)).map((r) => r.params.input?.[0].text || 'COMPACT').join();
const threadFile = () => path.join(state, fs.readdirSync(state).find((f) => /^[0-9a-f-]{36}\.json$/.test(f) && !JSON.parse(fs.readFileSync(path.join(state, f), 'utf8')).ephemeral)); // (the session's: not a helper's)
const turns = () => JSON.parse(fs.readFileSync(threadFile(), 'utf8')).turns;
const done = (n) => until(() => { try { return turns().length === n && turns().every((t) => t.status === 'completed'); } catch { return false; } }, 10000);
const dialog = page.locator('.dlg');
async function send(text) { await page.fill('#input', text); await page.press('#input', 'Enter'); }
// Detached, its last answer moved back, and reattached: how old a conversation is and what it takes are read from Codex.
async function reopened(sid, hoursAgo, tokens) {
  await cmd({ type: 'close', sid });
  const t = JSON.parse(fs.readFileSync(threadFile(), 'utf8'));
  for (const turn of t.turns) turn.completedAt = Math.floor(Date.now() / 1000 - hoursAgo * 3600);
  t.usage = { totalTokens: tokens, inputTokens: tokens, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 };
  fs.writeFileSync(threadFile(), JSON.stringify(t));
  const { data } = await cmd({ type: 'resume', engine: 'codex', nativeSessionId: t.id, cwd: work });
  await page.locator(`.sess[data-sid="${data.sid}"]`).click();
  await page.waitForTimeout(300);
  return data.sid;
}
try {
  await addFolder(page, work);
  let sid = (await cmd({ type: 'new', engine: 'codex', cwd: work, blank: true })).data.sid;
  await page.locator(`.sess[data-sid="${sid}"]`).click();
  await send('one');
  check(await done(1), 'first turn');
  sid = await reopened(sid, 3.2, 50_000);
  await send('two');
  check(await done(2) && await dialog.count() === 0, 'a short conversation, however old: the message just goes');
  sid = await reopened(sid, 0.9, 350_000);
  await send('three');
  check(await done(3) && await dialog.count() === 0, 'a long one answered within the hour: too');

  sid = await reopened(sid, 3.2, 350_000);
  await send('four');
  check(await seen(dialog), 'a long one idle for hours: the page asks first');
  const text = await dialog.textContent();
  check(/Idle for 3h/.test(text) && /probably expired/.test(text) && /350k tokens/.test(text), `… saying for how long, and what it costs (${text})`);
  await page.keyboard.press('Escape');
  await expectSoon(async () => await dialog.count() === 0 && await page.$eval('#input', (e) => e.value) === 'four' && asked() === 'one,two,three', 'Esc: nothing is sent, the message stays in the input');
  await page.press('#input', 'Enter');
  await seen(dialog);
  await page.waitForTimeout(350); // (an Enter right as it opens is not an answer)
  await page.keyboard.press('Enter');
  check(await done(4) && asked() === 'one,two,three,four', 'Enter sends it as it is, once');

  sid = await reopened(sid, 5, 350_000);
  await send('five');
  await seen(dialog);
  await page.waitForTimeout(350);
  await page.getByRole('button', { name: 'Compact, then send' }).click();
  check(await done(6) && asked() === 'one,two,three,four,COMPACT,five', `the second action compacts first, then the message goes (${asked()})`);
  check(turns()[4].items[0].type === 'contextCompaction' && turns()[5].items[0].content[0].text === 'five', '… after the compaction, not into it');

  await reopened(sid, 5, 350_000);
  await send('/compact');
  check(await done(7) && await dialog.count() === 0, 'a typed /compact just runs');
} finally {
  await browser.close();
  client.kill();
}
await finish();
