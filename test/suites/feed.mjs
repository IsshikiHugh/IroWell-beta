// The page with an engine that follows the contract (ui/feed.js, ui/engines.js): a new session, its turns, steps and
// requests, the controls drawn from what the engine says it has, and the same conversation drawn again. With fakes only.
import fs from 'node:fs';
import path from 'node:path';
import { addFolder, check, finish, fire, hold, outDir, PORT, REPO, startSuite, turn, until, send } from '../lib.mjs';

const work = fs.mkdtempSync(path.join(fs.realpathSync(outDir()), 'feed-'));
process.env.IRO_TEST_ENGINES = path.join(REPO, 'test/fixtures/fake-engines.mjs');
process.env.IRO_FAKE_ENGINES = 'fake-a,fake-b';
process.env.IRO_FAKE_ENGINE_SCRIPT = path.join(REPO, 'test/suites/feed.engine.mjs');
const { client, cmd, browser, page, pageErrors } = await startSuite(PORT);
const last = page.locator('#feed .turn').last();
const text = (l) => l.innerText();
// The last turn ended, its reply typed out to the end.
const over = (what) => until(async () => await last.locator('.meta.result').count() === 1 && !await page.locator('#feed .assistant.live').count(), 8000, what);
const quick = { timeout: 8000, approve: false };

// ---- a draft: its engine, and the controls that engine has ----
await addFolder(page, work);
await page.click(`.folder[data-dir="${work}"] .folder-new`);
await page.locator('.draft-engine button', { hasText: 'Fake A' }).click();
await page.locator('.engine-access .dd-btn', { hasText: 'Ask' }).waitFor();
check(/Large/.test(await text(page.locator('#modelBtn'))) && /Medium/.test(await text(page.locator('#modelBtn'))), 'a draft shows the engine’s own model and effort');
await page.click('#modelBtn');
await page.locator('.model-pop .dd-item', { hasText: 'Small' }).dblclick();
await page.locator('#modelBtn', { hasText: 'Small' }).waitFor();
check(!await page.locator('#modelBtn .bars').count(), 'a model without effort levels shows none');
await page.focus('#input');
await page.keyboard.press('Shift+Tab');
await page.locator('.engine-access .dd-btn', { hasText: 'Auto' }).waitFor();
check(true, '⇧Tab goes on to the next of its permissions');
await page.keyboard.press('Shift+Tab');
await page.locator('.engine-access .dd-btn', { hasText: 'Ask' }).waitFor();

// ---- turns ----
await turn(page, 'Think, then say **hello**', quick);
check(await last.locator('.assistant strong').innerText() === 'hello' && await last.locator('details.thinking').count() === 1, 'the first message starts it: thinking as a step, the reply as Markdown');
check(/✓ done · .*in · .*out/.test(await text(last.locator('.turn-foot'))), 'the turn’s foot says how it ended and the tokens it took');
check(await page.locator('#feed .turn').count() === 1 && await page.locator('#outline .ol-item').count() === 1, 'the message is there once');
await turn(page, 'Run `ls`', quick);
check(/Shell/.test(await text(last.locator('.steps-head'))) && await last.locator('.tool.done').count() === 1, 'a command is a step, done');
await last.locator('.steps-head').click();
await last.locator('.tool-head').click();
check(/one\s*two/.test(await text(last.locator('.tool-result'))), 'with its output');
await turn(page, 'Change src/a.js', quick);
check(/Changed 1 file/.test(await text(last.locator('.changed'))) && /src\/a\.js/.test(await text(last.locator('.changed'))), 'the files a turn changed are in its foot');
check(await last.locator('.diff .add').count() === 1, 'with the change itself in its step');
await turn(page, 'Use an agent', quick);
check(await last.locator('.tool .children .tool').count() === 1 && /Looking/.test(await last.locator('.tool .children').first().textContent()), 'a subagent’s steps are inside its card');
await turn(page, 'Show a notice', quick);
check(/Overloaded/.test(await text(last.locator('.meta.warn'))), 'a notice is a line');
await turn(page, 'Fail', quick);
check(/overloaded/.test(await text(last.locator('.err'))) && /✗ failed/.test(await text(last.locator('.turn-foot'))), 'a failed turn says why');

// ---- requests ----
await send(page, 'Ask before rm x');
const box = page.locator('.approval:not(.settled)');
await box.waitFor();
check(await box.locator('.btns button').allInnerTexts().then((t) => t.join()) === 'Allow,Always allow,Deny', 'a request has the engine’s own choices');
check(await page.locator('.steps-ask').last().innerText() === 'needs your approval' && await page.locator('.tool.asking').count() === 1, 'in the card of the step it is about, opened');
await box.locator('textarea').fill('Use mv');
await box.locator('textarea').press('Enter');
await until(async () => /✗ denied: Use mv/.test(await text(last.locator('.approval.settled'))), 5000, 'the denial, with what to do instead');
await over('the turn’s end');
check(/Then: Use mv/.test(await text(last)), 'which the engine was told');
await send(page, 'Ask me');
await box.waitFor();
await until(async () => /Waiting for your answer/.test(await text(page.locator('#act-label'))), 3000, 'a question waits for an answer');
await box.locator('button.primary').click();
check(await box.count() === 1, 'nothing picked is no answer');
await box.locator('.opt', { hasText: 'Blue' }).click();
await box.locator('button.primary').click();
await over('answered');
check(/You chose blue/.test(await text(last)) && await last.locator('.opt input:checked').count() === 1 && /✓ answered/.test(await text(last)), 'an answered question stays, with what was picked');
await send(page, 'Ask me');
await box.waitFor();
await box.locator('button', { hasText: 'Skip' }).click();
await until(async () => /✗ skipped/.test(await text(last)), 5000, 'a skipped question says so');

// a request about a card of an earlier turn (a background subagent's): answered at the end, in a copy of that card
await turn(page, 'Start a helper', quick);
const go = path.join(work, 'go-late');
await send(page, `Let the helper ask, until ${go}`);
const copy = last.locator('.tool.ask-copy');
await copy.waitFor({ timeout: 8000 });
check(/Helper ·\s*Shell/.test(await text(copy.locator('.tool-head'))) && /rm -r build/.test(await text(copy.locator('.tool-body'))) && await copy.locator('.approval:not(.settled) .btns button').count() === 2,
  'a request about a card of an earlier turn is at the end, named by its subagent, with what it runs');
const earlier = page.locator('#feed .turn').nth(-2);
check(await earlier.locator('.steps-ask').innerText() === 'needs your approval' && !await earlier.locator('.approval').count(), 'the earlier card is only marked');
fs.writeFileSync(go, '');
await until(async () => /✓ allowed/.test(await text(copy.locator('.tool-head'))), 8000, 'the request settled');
check(await copy.evaluate((c) => c.classList.contains('folded')) && !await earlier.locator('.steps-ask').count(), 'settled, the copy folds to its head and the mark goes');
await over('the turn’s end');

// ---- /compact, /context, skills ----
const turns = await page.locator('#feed .turn').count();
await send(page, '/compact the plan');
await until(async () => /Compacted, keeping the plan/.test(await text(page.locator('#feed'))), 5000, 'a compaction is a line');
check(await page.locator('#feed .turn').count() === turns, 'and no turn of yours');
await page.click('#sb-ctx');
await until(async () => /System prompt/.test(await text(page.locator('#modal'))) && /Free space/.test(await text(page.locator('#modal'))), 5000, 'what fills the context');
await page.keyboard.press('Escape');
await page.fill('#input', '/rev');
await page.locator('#popup .pop-item', { hasText: '/review' }).waitFor();
check(true, 'its commands are offered');
await page.fill('#input', '');
await page.locator('#input').pressSequentially('What were you given? $sk');
await page.locator('#popup .pop-item', { hasText: '$sketch' }).waitFor();
await page.keyboard.press('Tab');
await page.press('#input', 'Enter');
await until(async () => /"named":\[\{"name":"sketch"/.test(await text(last)), 5000, 'a skill named with $ goes with the message');
await over('the turn’s end');

// ---- drawn again ----
// (what the conversation looks like, without what only the live one has: times, dots, what is open)
const drawn = () => page.evaluate(() => [...document.querySelectorAll('#feed .turn')].map((t) => {
  const c = t.cloneNode(true);
  c.querySelectorAll('time, .chev, .turn-more').forEach((x) => x.remove());
  return c.textContent.replace(/\s+/g, ' ').trim();
}));
const before = await drawn();
const sid = await page.locator('.sess.active').getAttribute('data-sid');
await page.reload();
await page.locator('#conn .dot.up').waitFor({ timeout: 10000 });
await page.locator(`.sess[data-sid="${sid}"]`).click();
await until(async () => (await drawn()).length === before.length, 8000, 'the conversation after a reload');
{
  const now = await drawn(), at = before.findIndex((x, i) => x !== now[i]);
  check(at < 0, `a reload draws it as it was${at < 0 ? '' : `: turn ${at} was “${before[at]}”, is “${now[at]}”`}`);
}

// ---- back, branch, queue ----
await last.locator('.turn-q').hover();
await last.locator('.turn-more').click();
await page.locator('.ctx-item', { hasText: 'Branch from here' }).click();
await until(async () => await page.locator('.sess.active').getAttribute('data-sid') !== sid, 5000, 'the branch opens');
check(/branched/.test(await text(page.locator('#feed .divider').last())) && await page.locator('#feed .turn').count() === before.length, 'a branch shows the conversation it was made from');
await page.locator(`.sess[data-sid="${sid}"]`).click();
await until(async () => (await drawn()).length === before.length, 5000, 'back in the first one');
const { data } = await cmd({ type: 'activity', sid });
check(data.state === 'idle', 'which stayed as it was');
await send(page, 'Work until let go');
await until(async () => /Work until let go[^]*Working/.test(await text(last)), 5000, 'the long turn');
await send(page, 'Reply with just: later');
await page.locator('.q-item', { hasText: 'later' }).waitFor();
check(true, 'a message sent meanwhile waits above the input');
await until(async () => (await fire('feed-long')) > 0, 5000, 'the long turn let go');
await until(async () => /later/.test(await text(last)) && await last.locator('.meta.result').count() === 1, 8000, 'and goes when the turn is over');
await page.evaluate(() => document.querySelector('#feed .turn:last-of-type .turn-more').click());
const item = page.locator('.ctx-item', { hasText: 'Rewind to here' });
await hold(page, item);
await until(async () => await page.locator('#input').innerText() === 'Reply with just: later', 5000, 'rewound: the message is in the input again');
check(!/✓ done[^]*later/.test((await drawn()).join('\n')), 'and its turn is gone');
await page.fill('#input', '');

// ---- a request that came while you were in another session: its folded group opens when you come back ----
const goAsk = path.join(work, 'go-ask');
await send(page, `Think, then ask once ${goAsk} is there`);
await until(async () => /thinking/.test(await text(last.locator('.steps-head').last())), 5000, 'the thinking step');
check(!await last.locator('.steps.open').count(), 'folded while it only thinks');
await page.locator(`.sess:not([data-sid="${sid}"])`).first().click();
await until(async () => await page.locator('.sess.active').getAttribute('data-sid') !== sid, 5000, 'in the other session');
fs.writeFileSync(goAsk, '');
await until(async () => (await cmd({ type: 'activity', sid })).data.state === 'waiting', 8000, 'the request, meanwhile');
await page.locator(`.sess[data-sid="${sid}"]`).click();
await page.locator('.approval:not(.settled)').waitFor({ timeout: 5000 }).catch(() => {});
check(await last.locator('.steps.open .tool.open .approval:not(.settled)').isVisible(), 'back in it, the request is open in its group');
await last.locator('.approval:not(.settled) button.primary').click();
await over('allowed');

// ---- left running ----
await turn(page, 'Leave the tests running', quick);
await until(async () => /1 background task/.test(await text(page.locator('#busy'))), 5000, 'what it left running is listed');
check(!pageErrors.length, `no error on the page${pageErrors.length ? `: ${pageErrors[0]}` : ''}`);
await browser.close();
client.kill();
await finish();
