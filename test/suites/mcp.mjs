// Managing an engine's MCP servers in Settings (ui/settings.js), drawn from the contract's mcp.manage: each server's
// controls (switch off and on, sign in, reconnect, remove), the row that adds one, and all of it greyed with the
// engine's reason where it lacks the feature. With fakes only (server/engines/fake keeps its servers in memory).
import path from 'node:path';
import { check, finish, onFakes, outDir, PORT, routeCmd, startSuite, until } from '../lib.mjs';

onFakes('fake-a,no-mcp.manage');
const dialogs = [], said = console.log; // (what the page asked: test/lib.mjs answerDialogs logs each)
console.log = (...a) => { if (a[0] === 'DIALOG:') dialogs.push(a[1]); said(...a); };
const { client, browser, page, pageErrors } = await startSuite(PORT);
const shot = (name) => page.locator('#modal .modal').screenshot({ path: path.join(outDir(), `mcp-${name}.png`) });
// What the page asked of the engine (the operations of its commands).
const sent = [];
page.on('request', (r) => { if (r.url().endsWith('/cmd')) { try { const b = JSON.parse(r.postData() || '{}'); if (b.type === 'engine') sent.push(b); } catch {} } });
const asked = (op) => sent.filter((b) => b.op === op).at(-1);
// The sign-in page the fake gives (no network: answered here).
await page.context().route('https://example.com/**', (route) => route.fulfill({ contentType: 'text/html', body: '<title>Sign in</title>' }));

const box = page.locator('#settings-fake-a .set-details, #settings-no-mcp\\.manage .set-details');
const rowOf = (name) => box.locator('.set-row').filter({ has: page.locator('.set-label', { hasText: new RegExp(`^${name}$`) }) });
const add = box.locator('.set-add');
async function openTab(engine) {
  if (!await page.locator('.settings').count()) await page.click('#settingsBtn');
  await page.click(`#settings-tab-${engine.replace('.', '\\.')}`);
  await page.locator(`#settings-${engine.replace('.', '\\.')} .set-details summary`, { hasText: 'MCP servers' }).click();
  await add.waitFor({ timeout: 8000 });
}
const hint = (name) => rowOf(name).locator('.set-hint').first().innerText();
const act = async (name, label) => { await rowOf(name).locator('button', { hasText: new RegExp(`^${label}$`) }).click(); };

await openTab('fake-a');
check(await rowOf('files').count() === 1 && await rowOf('tickets').count() === 1, 'the servers are listed, each on a row');
check(await rowOf('tickets').locator('button', { hasText: 'Sign in' }).count() === 1 && !await rowOf('files').locator('button', { hasText: 'Sign in' }).count(),
  'Sign in only on the one that needs it');
check((await rowOf('files').locator('button').allInnerTexts()).join() === 'Reconnect,Switch off,Remove', `a connected one: reconnect, switch off, remove (${await rowOf('files').locator('button').allInnerTexts()})`);
await rowOf('files').locator('button', { hasText: 'Reconnect' }).hover();
await add.locator('input').first().focus();
await shot('panel');

// ---- add: a command line split as a shell splits it, and an address ----
await add.locator('input').nth(0).fill('docs');
await add.locator('input').nth(1).fill(`npx -y "@acme/docs server" --root '/a b' x\\ y`);
await add.locator('button', { hasText: 'Add' }).click();
await rowOf('docs').waitFor({ timeout: 5000 });
const saved = asked('mcpSave');
check(JSON.stringify(saved?.args.config) === JSON.stringify({ command: 'npx', args: ['-y', '@acme/docs server', '--root', '/a b', 'x y'] }) && saved.args.name === 'docs' && saved.engine === 'fake-a',
  `the command line goes as its command and arguments (${JSON.stringify(saved?.args)})`);
check(await add.locator('input').nth(0).inputValue() === '' && await add.locator('input').nth(1).inputValue() === '', 'and the add row is empty again');
await add.locator('input').nth(0).fill('remote');
await add.locator('input').nth(1).fill('https://mcp.example.com/sse');
await add.locator('input').nth(1).press('Enter');
await rowOf('remote').waitFor({ timeout: 5000 });
check(JSON.stringify(asked('mcpSave').args.config) === JSON.stringify({ url: 'https://mcp.example.com/sse' }), 'an address goes as one (Enter adds too)');
await add.locator('input').nth(0).fill('half');
await add.locator('input').nth(1).fill('node "server.js');
await add.locator('button', { hasText: 'Add' }).click();
check(await add.locator('.set-hint.err').innerText() === 'A quote isn’t closed' && await add.locator('input').nth(0).inputValue() === 'half', 'a quote left open is said on the add row, and what was typed stays');
await add.locator('input').nth(1).fill('');
await add.locator('input').nth(0).fill('');

// ---- switch off and on ----
await act('files', 'Switch off');
await until(async () => await hint('files') === 'Off', 5000, 'it is off');
check(asked('mcpSwitch').args.on === false && await rowOf('files').locator('button', { hasText: 'Switch on' }).count() === 1, 'switched off, it offers to switch on');
await act('files', 'Switch on');
await until(async () => await hint('files') === 'Connected', 5000, 'it is on again');
check(asked('mcpSwitch').args.on === true, 'and is switched on again');

// ---- sign in, with an address that is no web page (a server's answer is not the page's to trust): nothing opens, nothing runs ----
{
  const tabs = [];
  const seen = (p) => tabs.push(p);
  page.context().on('page', seen);
  const unroute = await routeCmd(page, 'engine', (route, body) => (body.op === 'mcpLogin'
    ? route.fulfill({ contentType: 'application/json', body: JSON.stringify({ data: { open: 'javascript:localStorage.setItem("ran-as-the-page","1")' } }) }) : route.fallback()));
  await act('tickets', 'Sign in');
  await until(async () => /no web page to sign in on/.test(await rowOf('tickets').innerText()), 5000, 'the row says there is no page to open');
  await until(() => tabs.length > 0 && tabs.every((p) => p.isClosed()), 5000, 'the blank tab is closed again');
  check(await page.evaluate(() => localStorage.getItem('ran-as-the-page')) === null, 'a javascript: sign-in address is not opened: it ran nothing as this page');
  check(await rowOf('tickets').locator('button', { hasText: 'Sign in' }).count() === 1, 'and the server still offers to sign in');
  await unroute();
  page.context().off('page', seen);
}

// ---- sign in: the page it gives opens, and the row says what to do next ----
const tab = page.context().waitForEvent('page', { timeout: 5000 });
await act('tickets', 'Sign in');
const opened = await tab;
await until(() => opened.url() === 'https://example.com/mcp', 5000, 'the sign-in page opens').catch(() => {});
check(opened.url() === 'https://example.com/mcp', `the sign-in page opens in a new tab (${opened.url()})`);
await opened.close();
await until(async () => /come back and Reconnect/.test(await rowOf('tickets').innerText()), 5000, 'the note to come back');
check(!await rowOf('tickets').locator('.set-hint.err').count(), 'and says to come back and reconnect');

// ---- reconnect ----
await act('remote', 'Reconnect');
await until(async () => asked('mcpReconnect')?.args.name === 'remote', 5000, 'reconnect is asked');
check(!await rowOf('remote').locator('.set-hint.err').count(), 'reconnect goes through');

// ---- remove: asked first; an error is said on its row ----
await act('docs', 'Remove');
await until(async () => !await rowOf('docs').count(), 5000, 'it is gone');
check(dialogs.includes('Remove docs'), `removing asks first (${dialogs})`);
await page.route('**/cmd', (route) => (/"op":"mcpReconnect"/.test(route.request().postData() || '') ? route.fulfill({ contentType: 'application/json', body: JSON.stringify({ error: 'no answer from it' }) }) : route.fallback()));
await act('files', 'Reconnect');
await until(async () => await rowOf('files').locator('.set-hint.err').count(), 5000, 'the error on its row');
check(await rowOf('files').locator('.set-hint.err').innerText() === 'no answer from it', 'an error is said on the row of the server it was about');
await page.unroute('**/cmd');
await shot('after');

// ---- without mcp.manage: the same controls, greyed, with the engine's reason ----
await openTab('no-mcp.manage');
const controls = box.locator('button, input');
check(await rowOf('files').count() === 1 && await controls.count() >= 5, 'the servers and the controls are there');
const states = await controls.evaluateAll((els) => els.map((el) => `${el.disabled}:${el.title}`));
check(states.every((s) => s === 'true:this fake has no mcp.manage'), `every one greyed, with the reason (${[...new Set(states)]})`);
await shot('greyed');

check(!pageErrors.length, `no error on the page${pageErrors.length ? `: ${pageErrors[0]}` : ''}`);
await browser.close();
client.kill();
await finish();
