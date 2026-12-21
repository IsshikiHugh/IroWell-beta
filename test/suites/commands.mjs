// The page's slash commands that open a dialog (/usage, /context, /status, /mcp, /help, /model), the
// context meter's panel, and /clear: none of them leaves a turn, not even after a reload. An engine's own command
// (/review, which the engine answers) runs as a turn of its own, as with every engine. On the fake engine (its rules:
// commands.engine.mjs); what Claude itself answers to these is in claude-session.mjs.
import { PORT, onFakes, startSuite, startSession, check, expectSoon, waitResults, command, reloadPage, workDir, endSuite } from '../lib.mjs';

onFakes();
const WORK = workDir('commands');
const suite = await startSuite(PORT);
const { page } = suite;

await startSession(page, WORK, 'Reply with just: ok');
check(await waitResults(page, 1, { timeout: 30000 }), 'first turn');
const turns = () => page.locator('.turn').count();

// typing a full command name preselects exactly that one in the popup (not /usage-credits or the like)
await page.fill('#input', '');
await page.type('#input', '/usage');
await expectSoon(async () => (await page.locator('#popup .pop-item.sel .pop-main').textContent()).trim() === '/usage', 'the exact match is preselected in the popup');
await page.fill('#input', '');

// How many elements in the open dialog match `sel` (with `text` in them).
const count = (sel, text) => page.locator(`.modal ${sel}`, text ? { hasText: text } : {}).count();
// `open()` brings up the dialog; it must have `title` and show what `shows()` looks for. Esc closes it.
async function dialog(name, open, title, shows, what) {
  await open();
  await expectSoon(async () => await page.locator('.modal .modal-title', { hasText: title }).count() === 1 && await shows(), `${name} opens its dialog${what ? ': ' + what : ''}`);
  await page.keyboard.press('Escape');
  await expectSoon(async () => await page.locator('.modal').count() === 0, `Esc closes the ${name} dialog`, 3000);
}
await dialog('/usage', () => command(page, '/usage'), 'Usage',
  async () => await count('.meter-row') >= 2 && await count('.plan-badge', 'Pro plan') === 1, 'both plan limits and the plan');
await dialog('/context', () => command(page, '/context'), 'Context window',
  async () => await count('.ctx-seg') >= 2 && await count('.ctx-grid .sq') >= 50 && await count('.ctx-leg') >= 3, 'a stacked bar, the square grid and a legend');
await dialog('the context meter', () => page.locator('#sb-ctx').click(), 'Context window', async () => await count('.ctx-bar') === 1);
await dialog('/help', () => command(page, '/help'), 'Commands and shortcuts', async () => await count('td.mono', '/review') === 1, 'the engine\'s commands');
await dialog('/status', () => command(page, '/status'), 'Status', async () => await count('td', 'test@example.com') === 1, 'the account');
await dialog('/mcp', () => command(page, '/mcp'), 'MCP servers', async () => await count('td.mono', 'files') === 1 && await count('td.mcp-connected') === 1, 'the server and its state');
await dialog('/model', () => command(page, '/model'), 'Model', async () => await count('.hrow', 'Small') === 1 && await count('.eff-slider') === 1, 'the engine\'s models, and the effort');
// a model and an effort picked there are what the session runs with
await command(page, '/model');
await page.locator('.modal .hrow', { hasText: 'Large' }).click();
await page.locator('.modal .eff-ticks span').getByText('High', { exact: true }).click();
await page.screenshot({ path: `${process.env.IRO_TEST_OUT || WORK}/model-dialog.png` });
await page.locator('.modal button.primary', { hasText: 'Apply' }).click();
await expectSoon(async () => await page.locator('.modal').count() === 0 && /Large/.test(await page.locator('#modelBtn').textContent()) && /High/i.test(await page.locator('#modelBtn').textContent()),
  `Apply sets both (${await page.locator('#modelBtn').textContent()})`);
check(await turns() === 1 && await page.locator('#outline .ol-item').count() === 1, 'none of these commands added a turn');
await command(page, '/review');
check(await waitResults(page, 2, { timeout: 15000 }) && /Nothing to change/.test(await page.locator('.turn').last().textContent()), 'the engine\'s own /review runs as a turn, with what the engine answered');

// the history replayed on a reload brings no more
await reloadPage(page, 'Reply with just');
await page.locator('.turn-foot .meta.result').first().waitFor({ timeout: 10000 });
check(await turns() === 2, 'after a reload, no command turns but /review\'s');

// /clear: a fresh draft in the same folder, with the title it had before.
const nSess = await page.locator('.sess').count();
const title = await page.locator('#title').textContent();
await command(page, '/clear');
await expectSoon(async () => await page.locator('.draft-intro').isVisible() && await page.locator('#title').textContent() === title
  && await page.locator('.sess.active').count() === 0 && await turns() === 0,
  '/clear starts a fresh draft in the same directory with the original title');
await expectSoon(async () => await page.locator('.sess').count() === nSess - 1 && await page.locator('.sess .sess-title', { hasText: 'Reply with just' }).count() === 0,
  '/clear archives the session it cleared');
await command(page, 'A new request after clearing');
check(await waitResults(page, 1, { timeout: 30000 }), 'the first turn after clearing completes');
await reloadPage(page, title);
await page.locator('.turn-foot .meta.result').first().waitFor({ timeout: 10000 });
check(await page.locator('#title').textContent() === title && await turns() === 1,
  'the new session keeps its title after the first message and a reload');
// The draft a /clear leaves (it has no row, and its picked model keeps it when left) lends its title to no later
// new session in that folder: that one is a new session.
await command(page, '/clear');
await expectSoon(async () => await page.locator('.draft-intro').isVisible() && await page.locator('#title').textContent() === title, 'a second /clear gives a draft with the title');
await page.locator(`.folder[data-dir="${WORK}"] .folder-head`).hover();
await page.click(`.folder[data-dir="${WORK}"] .folder-new`);
await expectSoon(async () => await page.locator('.draft-intro').isVisible() && await page.locator('#title').textContent() === 'New session',
  `a new session in the folder after a /clear is not titled as the cleared one (${await page.locator('#title').textContent()})`);

await endSuite(suite);
