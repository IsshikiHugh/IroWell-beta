// A message to a conversation gone cold (an hour idle, a long context): the page asks before it goes, since the
// engine's cache of the conversation is gone and all of it is written again. Send as it is, compact first, or not at all.
// On the fake engine (its model keeps the cache for an hour), then on Codex (the stand-in for its app-server), each on a
// daemon of its own: the hour and the length are written into the engine's own record of the conversation (the fake
// engine's file, Codex's thread), with the session detached; reattached, how old the conversation is and what it takes
// are read from the engine. Compacted first, a Codex message waits until Codex has begun and ended that: one sent as soon
// as Codex had taken the request was lost. (How Claude Code tells them: claude-session.mjs.)
import fs from 'node:fs';
import path from 'node:path';
import { PORT, onFakes, codexFixture, startSuite, startSession, check, until, seen, expectSoon, waitResults, workDir, isGuess, send, finish } from '../lib.mjs';
import { openBlank } from './_qa.mjs';

for (const engine of ['fake-a', 'codex']) {
  const fake = engine === 'fake-a';
  if (fake) onFakes();
  else for (const k of ['IRO_TEST_ENGINES', 'IRO_TEST_ENGINES_ONLY', 'IRO_FAKE_ENGINES']) delete process.env[k]; // (the fakes' daemon's: see onFakes)
  const WORK = workDir(fake ? 'work-cold' : 'codex-cold'), codex = fake ? null : codexFixture(WORK);
  const suite = await startSuite(PORT, { dialog: () => new Promise(() => {}) }); // (answered below, by its keys)
  const { page, cmd } = suite;
  // (the page's clock flows as usual; the moment a dialog takes before it hears Enter is jumped: ui/dialog.js SETTLE)
  await page.clock.install();
  const settled = () => page.clock.fastForward(350);
  const questions = () => page.locator('.turn-q-text').allTextContents();
  const input = () => page.$eval('#input', (e) => e.value);
  const dialog = page.locator('.dlg');
  // (Codex: the session's turns and compactions it was asked for, and its thread: the session's, not a helper's)
  const asked = () => codex.wire().filter((r) => ['turn/start', 'thread/compact/start'].includes(r.method) && !isGuess(r)).map((r) => r.params.input?.[0].text || 'COMPACT').join();
  const threadFile = () => path.join(codex.state, fs.readdirSync(codex.state).find((f) => /^[0-9a-f-]{36}\.json$/.test(f) && !JSON.parse(fs.readFileSync(path.join(codex.state, f), 'utf8')).ephemeral));
  const turns = () => JSON.parse(fs.readFileSync(threadFile(), 'utf8')).turns;
  // The `n`-th turn has ended: its result line shown; all of Codex's turns completed.
  const done = (n) => (fake ? waitResults(page, n, { timeout: 15000 }) : until(() => { try { return turns().length === n && turns().every((t) => t.status === 'completed'); } catch { return false; } }, 10000));
  const say = fake ? ['Reply with just: first', 'Reply with just: second', 'Reply with just: third', 'Reply with just: fourth', 'Reply with just: fifth'] : ['one', 'two', 'three', 'four', 'five'];
  // Detached, its last answer moved back, its length set, and reattached.
  let sid;
  async function reopen(hoursAgo, tokens) {
    if (fake) sid = await page.evaluate(() => document.querySelector('.sess.active')?.dataset.sid);
    let id = fake && (await cmd({ type: 'stats', sid })).data.nativeSessionId;
    await cmd({ type: 'close', sid });
    if (fake) {
      const file = path.join(process.env.IRO_DIR, 'engines', 'fake-a', `${id}.json`), c = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const e of c.turns.flatMap((t) => t.events)) if (e.type === 'turn.end') e.at = Date.now() - hoursAgo * 3600e3;
      fs.writeFileSync(file, JSON.stringify({ ...c, used: tokens }));
    } else {
      const t = JSON.parse(fs.readFileSync(threadFile(), 'utf8'));
      for (const turn of t.turns) turn.completedAt = Math.floor(Date.now() / 1000 - hoursAgo * 3600);
      t.usage = { totalTokens: tokens, inputTokens: tokens, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 };
      fs.writeFileSync(threadFile(), JSON.stringify(t));
      id = t.id;
    }
    const { data } = await cmd({ type: 'resume', engine, nativeSessionId: id, cwd: WORK });
    await page.locator(`.sess[data-sid="${data.sid}"]`).click();
    // (open: what is typed now goes to it)
    await page.locator(`.sess.active[data-sid="${data.sid}"]`).waitFor({ timeout: 5000 });
    await page.waitForFunction(() => !document.getElementById('input').disabled, null, { timeout: 5000 });
    sid = data.sid;
  }

  if (fake) await startSession(page, WORK, say[0]);
  else { sid = await openBlank(page, cmd, WORK, 'codex'); await send(page, say[0]); }
  check(await done(1), 'first turn');

  // ---- not asked: a short context, or an answer less than an hour old ----
  await reopen(fake ? 3 : 3.2, 50_000);
  await send(page, say[1]);
  check(await done(2) && await dialog.count() === 0, 'a short conversation, however old: the message just goes');
  await reopen(0.9, 350_000);
  await send(page, say[2]);
  check(await done(3) && await dialog.count() === 0, 'a long one answered within the hour: too');

  // ---- asked: Esc leaves the message in the input, Enter sends it ----
  await reopen(3.2, 350_000);
  await send(page, say[3]);
  check(await seen(dialog), 'a long one idle for hours: the page asks first');
  const text = await dialog.textContent();
  check(/Idle for 3h/.test(text) && (fake || /probably expired/.test(text)) && /350k tokens/.test(text), `… saying for how long, and what it costs (${text})`);
  if (fake) await page.screenshot({ path: path.join(process.env.IRO_TEST_OUT || WORK, 'cold.png') });
  await page.keyboard.press('Escape');
  await expectSoon(async () => await dialog.count() === 0 && await input() === say[3] && (fake ? (await questions()).length === 3 : asked() === 'one,two,three'), 'Esc: nothing is sent, the message stays in the input');
  await page.press('#input', 'Enter');
  await seen(dialog);
  await settled(); // (an Enter right as it opens is not an answer)
  await page.keyboard.press('Enter');
  if (fake) check(await done(4) && /fourth/.test((await questions()).at(-1)) && await input() === '', 'Enter sends it as it is');
  else check(await done(4) && asked() === 'one,two,three,four', 'Enter sends it as it is, once');

  // ---- the second action compacts the conversation first, then the message goes ----
  await reopen(fake ? 30 : 5, fake ? 820_000 : 350_000);
  await send(page, say[4]);
  await seen(dialog);
  if (fake) check(/Idle for 1d/.test(await dialog.textContent()), 'asked again once it has gone cold again');
  await settled();
  if (fake) {
    await page.keyboard.press('ArrowDown');
    check(await page.evaluate(() => document.activeElement.textContent) === 'Compact, then send', '↓ goes to the second action');
    const lit = () => page.locator('.dlg .dlg-ok').evaluateAll((b) => b.map((x) => getComputedStyle(x).backgroundColor !== 'rgba(0, 0, 0, 0)').join());
    await expectSoon(async () => await lit() === 'false,true', '… and only that one shows as picked', 2000);
    await page.screenshot({ path: path.join(process.env.IRO_TEST_OUT || WORK, 'cold2.png') });
    await page.keyboard.press('Enter');
    check(await until(async () => /fifth/.test((await questions()).at(-1) || '') && await page.locator('#busy').isHidden(), 15000) && await input() === '', 'the message goes');
    const feed = (await page.locator('#feed').innerText()).toLowerCase();
    check(feed.lastIndexOf('compacted') > feed.indexOf('fourth') && feed.lastIndexOf('compacted') < feed.lastIndexOf('fifth'), 'the conversation is compacted before it');
  } else {
    await page.getByRole('button', { name: 'Compact, then send' }).click();
    check(await done(6) && asked() === 'one,two,three,four,COMPACT,five', `the second action compacts first, then the message goes (${asked()})`);
    check(turns()[4].items[0].type === 'contextCompaction' && turns()[5].items[0].content[0].text === 'five', '… after the compaction, not into it');
  }

  // ---- /compact itself is never asked about ----
  await reopen(5, 350_000);
  const compactions = async () => (await page.locator('#feed').innerText()).toLowerCase().split('compacted').length;
  const before = fake && await compactions();
  await send(page, '/compact');
  check((fake ? await until(async () => await compactions() > before, 5000) : await done(7)) && await dialog.count() === 0, 'a typed /compact just runs');

  // (the fake engine's page showed no errors; its client goes before Codex's starts on the port)
  if (fake) check(suite.errors.length === 0, 'no console/page errors' + (suite.errors.length ? ': ' + suite.errors.join(' | ') : ''));
  await suite.browser.close();
  const exited = new Promise((r) => suite.client.once('exit', r));
  suite.client.kill('SIGTERM');
  await exited;
}
await finish();
