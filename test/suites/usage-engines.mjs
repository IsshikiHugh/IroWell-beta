// The usage card, the Usage page and /usage are the same for every engine: the same cards in the same places, the same
// order of loading (what is on file at once, then the fresh answer), the same dialog. Claude (test/fakeclaude), Codex
// (its fixture) and the fake engines, each with a history of its own; only the numbers may differ. No model.
import fs from 'node:fs';
import path from 'node:path';
import { accountKey } from '../../server/usage.mjs';
import { PORT, REPO, addFolder, check, codexFixture, geminiFixture, command, daemonAsk, endSuite, eventStream, newDraft, outDir, startSuite, until, wait, routeCmd, reloadPage, fireClient } from '../lib.mjs';
import { usageHistory, costTranscripts, soon, openSettings, FAKE_CLAUDE_ACCOUNT } from './_qb.mjs';

const work = fs.mkdtempSync(path.join(fs.realpathSync(outDir()), 'usage-eng-'));
const DIR = process.env.IRO_DIR, now = Date.now();
const { file } = usageHistory(DIR);
costTranscripts();
const past = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)), last = past.at(-1);
// The same days for the others, a little lower each, so every engine shows numbers of its own.
const lower = (by) => past.map((x) => JSON.stringify({ ...x, five: { ...x.five, pct: Math.max(0, x.five.pct - by) }, week: { ...x.week, pct: Math.max(0, x.week.pct - by) } }) + '\n').join('');
const sec = (iso) => Math.round(Date.parse(iso) / 1000);
fs.writeFileSync(path.join(DIR, `usage-codex-${accountKey('codex fixture@example.invalid')}.jsonl`), lower(5));
fs.writeFileSync(path.join(DIR, `usage-gemini-${accountKey('gemini-fixture@example.invalid')}.jsonl`), lower(7));
fs.writeFileSync(path.join(DIR, `usage-fake-a-${accountKey('fake-a test@example.com')}.jsonl`), lower(10));
// Codex: the level it reports (above what is on file: within a window a level only rises, for every engine), and its
// records: an answer an hour for a day, priced, and one by a model with no price.
const codexFive = last.five.pct + 3; // (above Claude's: below it, early in a 5-hour window it would be under 0)
const geminiFive = last.five.pct + 2;
// (the makers' price pages: none yet, and a model still lacking a price looked for again 2 s after)
const pages = path.join(work, 'price-pages');
codexFixture(work, { IRO_NO_USAGE_SYNC: '1', IRO_PRICE_PAGES: pages, IRO_PRICE_RETRY_MS: '2000',
  IRO_TEST_CODEX_LIMITS: JSON.stringify({ primary: { usedPercent: codexFive, windowDurationMins: 300, resetsAt: sec(last.five.resets) }, secondary: { usedPercent: last.week.pct + 1, windowDurationMins: 10080, resetsAt: sec(last.week.resets) } }),
  IRO_TEST_ENGINES: path.join(REPO, 'test/fixtures/fake-engines.mjs'), IRO_FAKE_ENGINES: 'fake-a,fake-b' });
geminiFixture(work, {
  IRO_TEST_GEMINI_LIMITS: JSON.stringify([{ name: 'Gemini Models', buckets: [
    { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: (100 - geminiFive) / 100, reset_time: last.five.resets },
    { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: (100 - (last.week.pct + 1)) / 100, reset_time: last.week.resets },
  ] }]),
});
const rollouts = path.join(work, 'codex-home', 'sessions');
fs.mkdirSync(rollouts, { recursive: true });
const used = { input_tokens: 100000, cached_input_tokens: 50000, output_tokens: 10000 };
const answer = (t, n) => JSON.stringify({ type: 'event_msg', timestamp: new Date(t).toISOString(), payload: { type: 'token_count', info: { last_token_usage: used, total_token_usage: { total_tokens: 110000 * n } } } });
const model = (m) => JSON.stringify({ type: 'turn_context', payload: { model: m } });
fs.writeFileSync(path.join(rollouts, 'rollout-a.jsonl'), [JSON.stringify({ type: 'session_meta', payload: { model_provider: 'openai' } }), model('gpt-5.6-terra'),
  ...Array.from({ length: 24 }, (_, i) => answer(now - (24 - i) * 3600e3, i + 1)), model('gpt-unknown'), answer(now - 60e3, 25)].join('\n'));

const { client, must, token, browser, page, pageErrors: errors } = await startSuite(PORT);
const T = eventStream(PORT, token);
// The logo that turns while a page has nothing to draw finishes its 4-second turn before the page is drawn (test/suites/usage.mjs
// tests that); here, where only what is drawn counts, it stands still as for a browser that asks for less motion, so the page
// is drawn the moment its data is in. (Loaded again: a turn the page began before, it would finish.)
await page.emulateMedia({ reducedMotion: 'reduce' });
await reloadPage(page);
const ask = (type, args = {}) => must({ type, ...args });
await addFolder(page, work);
// A conversation of each engine with one turn (Fake A's is what its Usage page counts).
const sids = {};
for (const engine of ['claude', 'codex', 'gemini', 'fake-a', 'fake-b']) ({ sid: sids[engine] } = await ask('new', { engine, cwd: work, text: 'Say hello' }));
await until(() => Object.values(sids).every((sid) => T.of(sid).some((e) => e.kind === 'state' && e.state === 'idle')), 30000, 'every engine answered');

const tab = (name) => page.locator('#usageProvider button', { hasText: name });
const LABELS = { claude: 'Anthropic', codex: 'OpenAI', gemini: 'Google', 'fake-a': 'Fake A', 'fake-b': 'Fake B' };
// What the page is made of, the numbers left out: every title, row name and control, in order, with the card it is in.
const frame = () => page.evaluate(() => {
  const seen = (el) => el.getClientRects().length > 0, out = [];
  for (const el of document.querySelectorAll('#usageView .usage-bar > *, #usageView .stat-l, #usageView .chart-sec h3, #usageView .week-sec h3, #usageView .week-foot-l span, #usageView .tok-keys span, #usageView .seg button, #usageView .chart-nav button, #usageView .week-cell')) {
    if (el.closest('#usageProvider') || el.id === 'usageSync' || !seen(el)) continue;
    out.push(`${el.closest('section')?.className}: ${el.textContent || el.getAttribute('aria-label')}`);
  }
  const at = (el) => { const r = el.getBoundingClientRect(); return [r.x, r.y, r.width, r.height].map(Math.round).join(); };
  return { parts: out, boxes: [...document.querySelectorAll('#usageView .stat, #usageView .chart-sec, #usageView .week-sec')].map(at), card: [...document.querySelectorAll('#usageBtn .uc-meter')].filter(seen).map((el) => el.firstChild.textContent) };
});
if (await page.locator('#usageView').isHidden()) await page.click('#usageBtn');
check((await page.locator('#usageProvider button').allInnerTexts()).join() === Object.values(LABELS).join(), `a tab for every engine of the server (${await page.locator('#usageProvider button').allInnerTexts()})`);

// The page has settled: none of its commands is still out, nor sent by what the last answers drew (the cost, asked once the
// fresh samples are in), and the charts drawn as their boxes are measured (a frame later).
const out = new Set();
page.on('request', (r) => { if (r.url().endsWith('/cmd')) out.add(r); });
for (const ev of ['requestfinished', 'requestfailed']) page.on(ev, (r) => out.delete(r));
const frameDone = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
async function settled() {
  const end = Date.now() + 10000;
  do { while (out.size && Date.now() < end) await wait(10); await frameDone(); } while (out.size && Date.now() < end);
  if (out.size) check(false, 'the usage page\'s commands are answered');
}
const frames = {};
for (const [engine, name] of Object.entries(LABELS)) {
  await tab(name).click();
  await page.waitForFunction(() => document.querySelector('.usage-page .week-cell') && !document.getElementById('usageSync').classList.contains('on'), null, { timeout: 15000 });
  await settled();
  frames[engine] = await frame();
  await page.screenshot({ path: path.join(work, `usage-${engine}.png`) });
  check(await page.locator('#usageBtn .uc-head > span').innerText() === 'Usage Glance', `${name}: the card beside stays Usage Glance, whatever the tab`);
}
for (const engine of ['codex', 'gemini', 'fake-a', 'fake-b']) {
  const [a, b] = [JSON.stringify(frames.claude), JSON.stringify(frames[engine])];
  check(a === b, `${LABELS[engine]}'s Usage page has Claude's cards, rows and controls, in the same places${a === b ? '' : `\n${a}\n${b}`}`);
}

// ---- the numbers are each engine's own, drawn by the same code ----
const tiles = () => page.locator('#usageView .stat-v').evaluateAll((els) => els.map((el) => el.firstChild.textContent).join(' '));
const lines = () => page.locator('#usageView .chart-svg path.line').count();
for (const [engine, want] of [['claude', `${last.five.pct}% ${last.week.pct}%`], ['codex', `${codexFive}% ${last.week.pct + 1}%`]]) {
  await tab(LABELS[engine]).click();
  await soon(tiles, (t) => t === want, `${LABELS[engine]}: its own level on the tiles`);
  await soon(lines, (n) => n >= 2, `${LABELS[engine]}: both level curves are drawn`);
  check(await page.locator('.usage-page .chart-est').count() === 1, `${LABELS[engine]}: with the estimate for the week`);
  // (the charts are drawn once laid out, when their box is measured: a moment after the page)
  await soon(async () => [await page.locator('.tok-svg path.k-in').count(), await page.locator('.week-cell.b5').count()], ([k, b]) => k > 0 && b > 0, `${LABELS[engine]}: its tokens by day, and the half hours that cost`);
}
{
  const rows = await ask('usageCost', { engine: 'codex' }), sum = (i) => rows.reduce((a, r) => a + r[i], 0);
  // (and the turn of the conversation above, by the fixture's model, which has no price: 40000 in, 30000 of it cached, 2000 out)
  check(rows.length >= 24 && Math.abs(sum(1) - 24 * 0.23) < 1e-9 && sum(2) === 25 * 50000 + 10000 && sum(3) === 25 * 50000 + 30000 && sum(4) === 25 * 10000 + 2000 && sum(5) === 110000 + 42000, `Codex's answers add up as Claude's do, the tokens with no price apart (${[1, 2, 3, 4, 5].map(sum)})`);
  // A model with no price is named on the page; once its maker's page has it, it is priced from there, every answer of it.
  await tab('OpenAI').click();
  const rest = () => page.locator('.usage-page .week-read').evaluate((el) => (el.classList.contains('rest') ? el.textContent : ''));
  await soon(rest, (t) => t === 'No price for fixture-model, gpt-unknown: not in the cost', 'Codex: the models whose work has no price are named under Daily peek');
  fs.mkdirSync(pages, { recursive: true });
  fs.writeFileSync(path.join(pages, 'codex.md'), '### Standard pricing data\n\n| Model | Input | Output | Cached input |\n| --- | --- | --- | --- |\n| gpt-unknown | $1.00 | $2.00 | $0.10 |\n');
  const priced = 24 * 0.23 + 0.05 * 1 + 0.05 * 0.1 + 0.01 * 2;
  await soon(async () => { const r = await ask('usageCost', { engine: 'codex' }); return [r.reduce((a, x) => a + x[1], 0), r.reduce((a, x) => a + x[5], 0)]; }, ([usd, none]) => Math.abs(usd - priced) < 1e-9 && none === 42000, 'its answers are priced from its maker\'s page, the fixture\'s model still not', 20000);
  await tab('Fake B').click();
  await tab('OpenAI').click();
  await soon(rest, (t) => t === 'No price for fixture-model: not in the cost', 'and it is no longer named');
  check((await ask('usageCost', { engine: 'fake-a' })).length === 1 && !(await ask('usageCost', { engine: 'fake-b' })).length && (await ask('usageCost', { engine: 'claude' })).every((r) => r.length === 6), 'and so do the engines of the contract');
}
// What an engine can't give is said where it would be.
await tab('Fake B').click();
await soon(() => page.locator('.usage-page .chart-note').allInnerTexts(), (n) => n.length === 4 && n.every(Boolean), 'Fake B, with neither limits nor costs, says why on each of the four cards');

// ---- loading: what is on file at once, before any answer, for every engine ----
const unroute = await routeCmd(page, ['usageHistory', 'usageForecast', 'usageCost', 'limits'], () => {}); // (nothing is answered)
for (const name of ['Anthropic', 'OpenAI', 'Fake A']) {
  await tab('Fake B').click();
  await tab(name).click();
  await soon(lines, (n) => n >= 2, `${name}: the page drawn last is there at once, with no answer yet`, 1000);
}
await unroute();
// A browser that has drawn none of it yet draws what the client has on file, before the machines have been asked: for an
// engine whose login reports no limits too (its samples are none, what its work cost is there).
for (const [name, limits] of [['Anthropic', true], ['OpenAI', true], ['OpenAI', false]]) {
  await tab('Fake B').click();
  await page.evaluate(() => localStorage.removeItem('iro-usage-page'));
  const late = await routeCmd(page, ['usageHistory', 'usageForecast', 'usageCost'], (route, c) => {
    if (!c.cached) return; // (the round never ends)
    return !limits && c.type !== 'usageCost' ? route.fulfill({ json: { data: c.type === 'usageHistory' ? [] : null } }) : route.continue();
  });
  await tab(name).click();
  await soon(() => page.locator('.tok-svg path.k-in').count(), (n) => n > 0, `${name}${limits ? '' : ', with no limits to show'}: what is on file is drawn while the machines are still being asked`, 5000);
  await late();
}

// ---- Usage Glance: every engine with limits, one under another, in the engines' order ----
await tab('OpenAI').click();
await page.evaluate(() => { document.getElementById('usageBack').click(); });
const three = (n) => `${String(n).padStart(3, '0')}%`; // (the card's numbers: always three digits)
const glance = () => page.locator('#usageBtn .uc-group').evaluateAll((els) => els.map((g) => `${g.querySelector('.uc-engine').firstChild.textContent} ${[...g.querySelectorAll('.uc-meter')].map((m) => m.lastChild).map((x) => x.textContent).join(' ')}`).join(' | '));
await soon(glance, (t) => t.startsWith(`Anthropic ${three(last.five.pct)} ${three(last.week.pct)} | OpenAI ${three(codexFive)} ${three(last.week.pct + 1)}`) && !t.includes('Fake B'), 'the card stacks every engine\'s limits (Fake B, with none, is left out)');

// One line a limit, and beside the engine's name what Daily peek has under today and under the week.
const lines1 = await page.locator('#usageBtn [data-engine=codex] .uc-meter').evaluateAll((els) => els.map((m) => {
  const r = m.getBoundingClientRect(), [a, b, c] = [...m.children].map((x) => x.getBoundingClientRect()), bar = m.querySelector('.uc-bar').getBoundingClientRect();
  return [m.firstChild.textContent, Math.abs(a.top + a.height / 2 - (b.top + b.height / 2)) < 2, m.firstChild.scrollWidth <= m.firstChild.clientWidth + 1, Math.round(c.right) === Math.round(r.right), Math.round(bar.left - a.right) === 8 && Math.round(c.left - bar.right) >= 8 && c.left - bar.right < 14, bar.height, m.querySelector('.uc-fill').getBoundingClientRect().height].join();
}));
await page.locator('#usageBtn').screenshot({ path: path.join(work, 'card.png') });
check(lines1.join(' ') === '5h,true,true,true,true,4,4 7d,true,true,true,true,4,4', `each limit is one line: what it is, its bar close to both, the number at the right (${lines1})`);
const ends = await page.locator('#usageBtn .uc-bar').evaluateAll((els) => [...new Set(els.map((x) => { const r = x.getBoundingClientRect(); return `${r.left.toFixed(1)}-${r.right.toFixed(1)}`; }))]);
check(ends.length === 1, `every bar starts and ends at the same place, whatever its number (${ends})`);
for (const engine of ['claude', 'codex', 'fake-a']) {
  await page.click('#usageBtn');
  await tab(LABELS[engine]).click();
  const both = () => page.evaluate((e) => [[...document.querySelectorAll(`#usageBtn [data-engine="${e}"] .uc-spent span`)].map((x) => x.textContent).join(' '),
    [[...document.querySelectorAll('.week-sum')][[...document.querySelectorAll('.week-day')].findIndex((x) => x.classList.contains('today'))], document.querySelector('.week-tot-sum')].map((x) => x?.children[1].textContent).join(' ')], engine);
  await soon(both, ([card, peek]) => /\$/.test(card) && card === peek, `${LABELS[engine]}: what today and this week cost, as under Daily peek`);
  await page.click('#usageBack');
}

// The costs asked for as the connection went are asked for again once it is back (they are asked at most once a minute). The
// usage page is closed: open, it asks by itself.
{
  const asked = new Set();
  const lost = await routeCmd(page, 'usageCost', (route, c) => { if (!c.cached) asked.add(c.engine); return route.fulfill({ json: c.cached ? { data: null } : { error: 'connection lost' } }); });
  await page.reload();
  await page.locator('#usageBack').click();
  await until(() => asked.has('claude'), 10000, 'the card asks what the work cost');
  const spent = page.locator('#usageBtn [data-engine=claude] .uc-spent');
  await page.locator('#usageBtn [data-engine=claude] .uc-meter').first().waitFor({ timeout: 10000 });
  check(await spent.count() === 0, 'no answer: the card shows no costs');
  await lost();
  client.kill('SIGUSR2'); // (the client drops its connection to the daemon)
  await page.locator('#conn .dot.down').waitFor({ timeout: 10000 });
  await until(async () => { await fireClient(PORT, 'reconnect').catch(() => 0); return await page.locator('#conn .dot.up').count() > 0; }, 15000, 'connected again');
  await soon(() => spent.allInnerTexts().then((x) => x.join()), (x) => /\$/.test(x), 'connected again, the card has them', 10000);
}

// ---- an engine switched off in Settings is seen only there ----
const tabsNow = () => page.locator('#usageProvider button').allInnerTexts().then((t) => t.join());
await openSettings(page);
await page.locator('.modal .set-tab[data-tab="codex"]').click();
const enabledBox = page.locator('.modal input[name="codex-enabled"]');
check(await enabledBox.isChecked(), 'Settings: Codex is enabled to begin with, in its tab\'s first row');
await enabledBox.uncheck();
await soon(glance, (t) => !t.includes('OpenAI') && t.startsWith('Anthropic'), 'switched off: OpenAI leaves the card');
await page.keyboard.press('Escape');
await page.click('#usageBtn');
await soon(tabsNow, (t) => t === 'Anthropic,Google,Fake A,Fake B', 'and the usage page\'s tabs');
await page.click('#usageBack');
await newDraft(page, work);
await soon(() => page.locator('.draft-engine button').allInnerTexts().then((t) => t.join()), (t) => !!t && !t.includes('OpenAI'), 'and a new session\'s engines');
await page.locator(`.sess[data-sid="${sids.codex}"]`).click();
await page.locator('#modelBtn').click();
await soon(() => page.locator('.model-pop .mp-tabs button').count(), (n) => n === 5, 'its own session\'s model panel still has its tab');
await page.keyboard.press('Escape');
await openSettings(page);
await page.locator('.modal .set-tab[data-tab="codex"]').click();
await enabledBox.check();
await page.keyboard.press('Escape');
await soon(glance, (t) => t.includes('OpenAI'), 'switched on again: back on the card');

// ---- /usage: one dialog ----
const dialogs = {};
for (const [engine, name] of Object.entries(LABELS)) {
  await page.locator(`.sess[data-sid="${sids[engine]}"]`).click();
  await command(page, '/usage');
  await page.locator('.panel-sec').nth(1).waitFor({ timeout: 10000 });
  dialogs[engine] = await page.evaluate(() => ({ heads: [...document.querySelectorAll('.panel h4')].map((x) => x.textContent), stats: [...document.querySelectorAll('.panel .stat-l')].map((x) => x.textContent), cols: [...document.querySelectorAll('.panel th')].map((x) => x.textContent),
    limits: [...document.querySelectorAll('.panel .meter-label')].map((x) => x.textContent), plan: document.querySelector('.plan-badge')?.textContent }));
  await page.screenshot({ path: path.join(work, `dialog-${engine}.png`) });
  await page.keyboard.press('Escape');
}
const shape = ({ heads, stats, cols }) => JSON.stringify({ heads, stats, cols });
check(new Set(Object.values(dialogs).map(shape)).size === 1, `/usage opens the same dialog in every engine's conversation (${Object.values(dialogs).map((d) => JSON.stringify(d)).join(' | ')})`);
check(['claude', 'codex', 'gemini', 'fake-a'].every((e) => dialogs[e].limits[0] === '5-hour window' && dialogs[e].limits[1] === 'Weekly limit'), 'with the limits named alike');

// ---- Codex's limits are what its answers bring, not what its login on the host has ----
{
  await ask('send', { sid: sids.codex, text: 'Through a gateway' });
  const codexCard = () => page.locator('#usageBtn [data-engine=codex]').evaluate((g) => [g.querySelectorAll('.uc-meter').length, g.querySelectorAll('.uc-spent span').length].join());
  await soon(codexCard, (t) => t === '0,2', 'an answer that brings no limits: Codex keeps its name and costs on the card, with no bars', 10000);
  await page.locator('#usageBtn').screenshot({ path: path.join(work, 'card-no-limits.png') });
  await page.click('#usageBtn');
  await tab('OpenAI').click();
  await soon(() => page.locator('.usage-page .chart-note').allInnerTexts(), (n) => n.filter((x) => /No plan limits reported/.test(x)).length === 2, 'and its limit charts say there are none');
  await page.screenshot({ path: path.join(work, 'usage-no-limits.png') });
}

// ---- samples are taken, kept and merged the same way, each engine's and account's apart ----
{
  const dump = (await daemonAsk(DIR, { type: 'usageDump' })).data;
  check(dump.engines.codex.account === accountKey('codex fixture@example.invalid') && dump.engines.codex.samples.length === past.length && dump.engines['fake-a'].samples.length === past.length && dump.engines.claude?.account === accountKey(FAKE_CLAUDE_ACCOUNT) && dump.engines.claude.samples.length === past.length, 'a daemon hands over each engine\'s samples with whose they are');
  const at = Math.ceil((now - 5 * 86400e3) / 1800e3) * 1800e3, sample = { t: at, five: null, week: { pct: 3, resets: last.week.resets } };
  const r = await daemonAsk(DIR, { type: 'usageMerge', engine: 'codex', account: dump.engines.codex.account, samples: [sample] }), other = await daemonAsk(DIR, { type: 'usageMerge', engine: 'codex', account: 'someone-else', samples: [sample] });
  check(r.data?.added === 1 && other.error && (await ask('usageHistory', { engine: 'codex', days: 35 })).some((x) => x.t === at) && !(await ask('usageHistory', { engine: 'claude', days: 35 })).some((x) => x.t === at), 'and takes in what another machine of that account has, for that engine only');
}
await T.close?.();
await endSuite({ browser, client, errors });
