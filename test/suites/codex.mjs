// A Codex session in the page, end to end, through the stand-in for its app-server (test/fixtures/codex-app-server.mjs):
// a session IroWell ran is taken up again, and a Codex session looks and works as every engine's on the contract does
// (its adapter alone is test/suites/conformance.mjs). No model calls.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { addFolder, check, cleanEnv, codexFixture, eventStream, finish, isGuess, newDraft, openFolderHistory, outDir, PORT, REPO, reloadPage, startSuite, until } from '../lib.mjs';

const work = fs.realpathSync(outDir()), bin = path.join(work, 'bin');
fs.mkdirSync(bin, { recursive: true });
fs.writeFileSync(path.join(bin, 'npm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
const { state, wire } = codexFixture(work, { PATH: `${bin}:${process.env.PATH}` });
const sha = (s) => createHash('sha256').update(s).digest('hex');
const dialogs = [], said = console.log; // (what the page asked: test/lib.mjs answerDialogs logs each)
console.log = (...a) => { if (a[0] === 'DIALOG:') dialogs.push(a[1]); said(...a); };

// Defaults for new Codex sessions as an IroWell from before the contract kept them, and the core's record of a session IroWell ran.
const DIR = process.env.IRO_DIR, records = path.join(DIR, 'sessions', 'codex');
fs.mkdirSync(records, { recursive: true });
fs.writeFileSync(path.join(DIR, 'settings.json'), JSON.stringify({ codexDefaults: { model: 'fixture-mini', effort: 'low', permissions: ':workspace', approvalsReviewer: 'auto_review' } }));
fs.writeFileSync(path.join(records, `${sha('old-thread').slice(0, 32)}.json`), JSON.stringify({ engine: 'codex', id: 'old-thread', cwd: work, title: 'Old Codex session', color: null, t: Date.now() - 60000, settings: { model: 'fixture-mini', access: { profile: ':read-only' } } }));
fs.writeFileSync(path.join(state, 'old-thread.json'), JSON.stringify({ id: 'old-thread', cwd: work, preview: 'Old Codex session', createdAt: 1, updatedAt: Math.floor(Date.now() / 1000) - 60, turns: [
  { id: 'old-turn', status: 'completed', items: [{ id: 'old-q', type: 'userMessage', content: [{ type: 'text', text: 'What was this?' }] }, { id: 'old-a', type: 'agentMessage', text: 'An older session' }] }] }));

const { client, cmd, token, browser, page, pageErrors } = await startSuite(PORT);
const T = eventStream(PORT, token, cmd);
const calls = (method) => wire().filter((x) => x.method === method && !isGuess(x)); // (the session's own)
const last = page.locator('#feed .turn').last();
let turnsBefore = 0; // (how many turns the feed had when the last message was sent: its own comes after them)
const send = async (text) => { turnsBefore = await page.locator('#feed .turn').count(); await page.fill('#input', text); await page.press('#input', 'Enter'); };
const answered = () => until(async () => await page.locator('#feed .turn').count() > turnsBefore && await last.locator('.meta.result').count() === 1, 8000, 'the turn’s end');
const active = () => page.locator('.sess.active').getAttribute('data-sid');

// ---- the defaults of before ----
{
  const settings = (await cmd({ type: 'getSettings' })).data, saved = JSON.parse(fs.readFileSync(path.join(DIR, 'settings.json'), 'utf8'));
  check(JSON.stringify(settings.engineDefaults.codex) === JSON.stringify({ model: 'fixture-mini', effort: 'low', access: { profile: 'auto-review' } }) && !('codexDefaults' in settings),
    `its Codex defaults are the contract's now (${JSON.stringify(settings.engineDefaults)})`);
  check(!('codexDefaults' in saved) && JSON.stringify(saved.engineDefaults) === JSON.stringify(settings.engineDefaults), `and settings.json is saved so (${JSON.stringify(saved)})`);
}
// IroWell's skills are among Codex's before any of its threads has opened here (Auto Host is started with one)
{
  const listed = (await cmd({ type: 'engine', engine: 'codex', op: 'commands', args: { cwd: work } })).data?.commands || [];
  check(listed.some((c) => c.name === 'irowell:auto-host' && c.kind === 'skill' && c.path), `IroWell's skills are listed before a thread opens (${listed.map((c) => c.name).join(', ')})`);
  check(!listed.some((c) => c.name === 'irowell:mermaid'), 'but not one the user doesn’t pick (user-invocable: false), as Claude Code leaves it out');
}
await addFolder(page, work);
const row = page.locator('.sess', { hasText: 'Old Codex session' });
check(await row.count() === 1, 'the session it ran is in the sidebar, detached');
check(await row.locator('.sess-provider svg').count() === 1 && await row.locator('.sess-provider').getAttribute('title') === 'OpenAI · Codex', 'with the vendor’s logo');
await row.click();
await until(async () => (await page.locator('#feed').innerText()).includes('An older session'), 8000, 'its conversation, read from Codex');

// ---- a new session ----
// Claude's list of models held back (till `releaseClaude`): the model panel's provider tabs must not wait on it.
let releaseClaude, claudeHeld = 0;
const held = new Promise((r) => { releaseClaude = r; });
await page.route('**/cmd', async (route) => {
  const b = route.request().postDataJSON();
  if (b?.type === 'engine' && b.engine === 'claude' && b.op === 'models') { claudeHeld++; await held; }
  await route.continue();
});
await newDraft(page, work);
const engines = page.getByRole('group', { name: 'Session engine' });
await engines.getByRole('button', { name: 'OpenAI' }).click();
check(await page.locator('#mode').isHidden() && await page.locator('.engine-access .dd-btn').count() === 1, 'a Codex draft has the engine’s permission control, not Claude’s');
await until(async () => /Fixture mini/.test(await page.locator('#modelBtn .mb-name').innerText()), 8000, 'the model button shows the default from Settings');
check((await page.locator('#modelBtn .dd-effort').innerText()).trim() === 'low', 'and the effort');
check(/Auto-review/.test(await page.locator('.engine-access .dd-btn').innerText()), 'and the permissions');

// The model panel: Codex's models and their efforts.
await page.click('#modelBtn');
const items = page.locator('.model-pop .mp-list .dd-item');
await items.first().waitFor();
check((await items.allInnerTexts()).map((t) => t.split('\n')[0]).join() === 'Fixture model,Fixture mini', 'the model panel lists Codex’s models');
await items.first().click();
await page.keyboard.press('Enter');
await until(async () => /Fixture model/.test(await page.locator('#modelBtn .mb-name').innerText()), 3000, 'the pick shows');

// The other provider still loading: its tab shows at once, and the way back is never blocked.
{
  await page.click('#modelBtn');
  await items.first().waitFor();
  const tab = (name) => page.locator('.model-pop .mp-tabs [role=tab]', { hasText: name });
  await tab('Anthropic').click();
  await until(async () => /Loading/.test(await page.locator('.model-pop .mp-body').innerText()), 3000, 'the Anthropic tab shows Loading… while its list is held');
  check(claudeHeld > 0, `Claude's list of models was being held (${claudeHeld} asked)`);
  await tab('OpenAI').click();
  await until(async () => (await items.allInnerTexts()).map((t) => t.split('\n')[0]).join() === 'Fixture model,Fixture mini', 3000, 'clicking OpenAI meanwhile shows Codex’s models at once');
  check(await tab('OpenAI').getAttribute('aria-selected') === 'true', 'with the OpenAI tab marked');
  // (let go, and once the page has each answer, and a frame to draw it)
  const isClaudeList = (req) => { try { const b = req.postDataJSON(); return b?.type === 'engine' && b.engine === 'claude' && b.op === 'models'; } catch { return false; } };
  const landed = new Promise((resolve) => { let k = 0; const on = (req) => { if (isClaudeList(req) && ++k >= claudeHeld) { page.off('requestfinished', on); resolve(); } }; page.on('requestfinished', on); });
  releaseClaude();
  await landed;
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0))));
  check((await items.allInnerTexts()).map((t) => t.split('\n')[0]).join() === 'Fixture model,Fixture mini' && await tab('OpenAI').getAttribute('aria-selected') === 'true',
    'Claude’s list coming later does not take the panel back');
  await tab('Anthropic').click();
  await until(async () => !/Loading/.test(await page.locator('.model-pop .mp-body').innerText()), 3000, 'the Anthropic tab shows its list once it came');
  await tab('OpenAI').click();
  check(/Fixture model/.test(await page.locator('.model-pop .mp-body').innerText()), 'and back on OpenAI, Codex’s list is there as it was');
  await page.keyboard.press('Escape');
  await page.unroute('**/cmd');
}

// Settings: the Codex tab, from the declaration.
await page.click('#settingsBtn');
await page.locator('#settings-tab-codex').click();
await page.locator('select[name="codex-model"]').waitFor();
check(await page.inputValue('select[name="codex-model"]') === 'fixture-mini' && await page.inputValue('select[name="codex-effort"]') === 'low' && await page.inputValue('select[name="codex-access-profile"]') === 'auto-review',
  'the Codex tab shows the defaults');
await page.screenshot({ path: path.join(work, 'codex-settings.png') });
await page.selectOption('select[name="codex-effort"]', 'medium');
await until(async () => (await cmd({ type: 'getSettings' })).data.engineDefaults.codex.effort === 'medium', 3000, 'the default is saved');
await page.keyboard.press('Escape');

await send('Say hello');
await until(async () => (await page.locator('#feed').innerText()).includes('Answer: Say hello'), 10000, 'the reply');
const sid = await active();
const started = calls('thread/start').at(-1)?.params;
check(started?.model === 'fixture-model' && started.permissions === ':workspace' && started.approvalsReviewer === 'auto_review', `the session starts with what the draft picked (${JSON.stringify(started && { model: started.model, permissions: started.permissions, reviewer: started.approvalsReviewer })})`);
check(/# IroWell UI/.test(started?.developerInstructions || '') && /Keep native instructions\./.test(started.developerInstructions), 'with the UI prompt, after its own instructions');
check(calls('turn/start').at(-1)?.params.collaborationMode.settings.reasoning_effort === 'medium', 'and the effort');
check(await engines.count() === 0, 'a started session stays with its engine');

// A command, its card, and an approval.
await send('run');
await answered();
check(/ls/.test(await last.locator('.tool .tool-sum').first().innerText()), 'a command’s card says what it runs');
await send('approve');
const approval = last.locator('.approval:not(.settled)');
await approval.waitFor({ timeout: 8000 });
await reloadPage(page);
await page.locator(`.sess[data-sid="${sid}"]`).click();
await last.locator('.approval:not(.settled)').waitFor({ timeout: 8000 });
check(calls('turn/start').length === 3, 'a reload keeps the request and sends nothing again');
await last.locator('.approval .btns button').first().click();
await answered();
check(wire().some((x) => x.result?.decision === 'accept'), 'the answer goes to Codex');

// A subagent: its steps are inside the card of the call that started it.
await send('spawn');
await answered();
check(await last.locator('.tool .children .tool').count() === 1 && /All fine/.test(await last.locator('.tool .children').first().textContent()), 'a subagent’s steps are inside its card');

// $: a skill of Codex's, by its path on this host.
await page.fill('#input', '$fix');
const pops = page.locator('#popup .pop-item');
await until(async () => await pops.count() === 2, 5000, 'the skills');
check(!(await page.locator('#popup').innerText()).includes('disabled-skill'), 'the skill picker lists Codex’s skills, not a disabled one');
await page.keyboard.press('ArrowDown');
await page.keyboard.press('Enter');
check(await page.evaluate(() => document.querySelector('#input').value) === '$fixture-skill ', 'Enter puts the skill in, and sends nothing');
await page.locator('#input').pressSequentially('use it');
turnsBefore = await page.locator('#feed .turn').count();
await page.keyboard.press('Enter');
await answered();
const skill = calls('turn/start').at(-1).params.input[1];
check(skill?.type === 'skill' && skill.path === path.join(work, '.agents/skills/fixture/SKILL.md'), `the one picked goes to Codex by its path (${JSON.stringify(skill)})`);

// /: IroWell's skills are among the commands here too, as in every engine, and the one picked goes as a skill.
await page.locator('#input').fill('');
await page.locator('#input').pressSequentially('/irowell:auto');
await until(async () => (await page.locator('#popup').innerText().catch(() => '')).includes('/irowell:auto-host'), 5000, 'IroWell\'s skill under /');
await page.keyboard.press('Enter');
check(await page.evaluate(() => document.querySelector('#input').value) === '/irowell:auto-host ', 'Enter puts it in, and sends nothing');
await page.locator('#input').pressSequentially('host it');
turnsBefore = await page.locator('#feed .turn').count();
await page.keyboard.press('Enter');
await answered();
const own = calls('turn/start').at(-1).params.input;
check(own[0]?.text === '/irowell:auto-host host it' && own[1]?.type === 'skill' && own[1].name === 'irowell:auto-host' && own[1].path === path.join(REPO, 'skills/auto-host/SKILL.md'), `and goes to Codex with the skill (${JSON.stringify(own)})`);

// A name of your own goes to Codex too.
await page.fill('#input', '/rename Named here');
await page.press('#input', 'Escape');
await page.press('#input', 'Enter');
await until(() => calls('thread/name/set').some((x) => x.params.name === 'Named here'), 5000, 'the name goes to Codex');

// ---- past conversations ----
// One that another client may have open: asked first.
fs.writeFileSync(path.join(state, 'foreign-thread.json'), JSON.stringify({ id: 'foreign-thread', cwd: work, preview: 'From the terminal', createdAt: 1, updatedAt: Math.floor(Date.now() / 1000), turns: [] }));
await openFolderHistory(page, work);
await page.selectOption('#historyEngine', 'codex');
const past = page.locator('.hlist .hrow, .hlist > *', { hasText: 'From the terminal' }).first();
await past.waitFor({ timeout: 5000 });
check(await page.locator('.hlist', { hasText: 'Old Codex session' }).count() === 1, 'the past sessions list Codex’s, IroWell’s among them');
await past.click(); // (shown as it is; a message reattaches it)
await send('go on here');
await until(() => calls('thread/resume').some((x) => x.params.threadId === 'foreign-thread'), 5000, 'it is reopened');
check(dialogs.some((d) => /client that may have this conversation open/.test(d)), `one from another client is asked about first (${dialogs.join(' | ')})`);
// One IroWell ran: it just reattaches.
const before = dialogs.length;
await row.click();
await until(async () => (await page.locator('#feed').innerText()).includes('An older session'), 5000, 'its conversation again').catch(() => {});
check((await page.locator('#feed').innerText()).includes('An older session'), 'a detached session shows its conversation after a reload too');
await send('back again');
await until(() => calls('thread/resume').some((x) => x.params.threadId === 'old-thread'), 5000, 'the old session reattaches');
check(dialogs.length === before, 'one IroWell ran is not asked about');
await answered();
check(calls('thread/resume').find((x) => x.params.threadId === 'old-thread').params.model === 'fixture-mini', 'and goes on with the model it had');
// A skill's script that one of its commands runs: the daemon knows the session by the thread its environment names.
{
  let out = '', status = 0;
  try { out = execFileSync(process.execPath, [path.join(REPO, 'skills', 'workplace', 'workplace.mjs')], { env: { ...cleanEnv(), CODEX_THREAD_ID: 'old-thread' }, stdio: 'pipe' }).toString(); }
  catch (e) { status = e.status; out = String(e.stderr); }
  check(status === 0 && !/No session|not one of this IroWell/.test(out), `a script run with its thread's CODEX_THREAD_ID is the session's (${out.trim().split('\n')[0]})`);
}

// ---- runtime and account ----
await page.fill('#input', '/login');
await page.press('#input', 'Escape');
await page.press('#input', 'Enter');
const modal = page.locator('#modal');
await until(async () => /Signed in/.test(await modal.innerText()), 8000, 'the account panel');
await page.screenshot({ path: path.join(work, 'codex-account.png') });
check(/Codex 0\.174/.test(await modal.innerText()) && /fixture@example\.invalid/.test(await modal.innerText()), 'it says the runtime and who is signed in');
await modal.getByRole('button', { name: 'Sign in again' }).click();
await modal.getByRole('button', { name: 'API key' }).waitFor();
await page.screenshot({ path: path.join(work, 'codex-signin.png') });
await modal.getByRole('button', { name: 'API key' }).click();
await modal.locator('input.login-code').fill('sk-test');
await modal.getByRole('button', { name: 'Sign in', exact: true }).click();
await until(async () => wire().some((x) => x.method === 'account/login/start' && x.params.type === 'apiKey'), 5000, 'the key goes to Codex');
await page.keyboard.press('Escape');

// ---- its MCP servers: written into its configuration (mcp_servers.<name>), started again by a reload ----
{
  const engine = (op, args) => cmd({ type: 'engine', engine: 'codex', op, args });
  const find = async (name) => (await engine('mcp', { cwd: work })).data?.servers.find((x) => x.name === name);
  const wrote = () => calls('config/value/write').at(-1)?.params, reloads = () => calls('config/mcpServer/reload').length;
  let n = reloads();
  await engine('mcpSave', { name: 'docs', cwd: work, config: { command: 'npx', args: ['-y', 'docs'], env: { TOKEN: 'x' } } });
  check(JSON.stringify(wrote()) === JSON.stringify({ keyPath: 'mcp_servers.docs', value: { command: 'npx', args: ['-y', 'docs'], env: { TOKEN: 'x' } }, mergeStrategy: 'replace' }) && reloads() === n + 1,
    `a server is written as mcp_servers.docs, and the servers reloaded (${JSON.stringify(wrote())})`);
  await engine('mcpSave', { name: 'tickets', cwd: work, config: { url: 'https://mcp.example.com/mcp', headers: { 'X-Team': 'a' } } });
  check(JSON.stringify(wrote().value) === JSON.stringify({ url: 'https://mcp.example.com/mcp', http_headers: { 'X-Team': 'a' } }) && (await find('tickets'))?.state === 'signin', 'one at an address with its headers, and it needs signing in');
  check(/letters, digits/.test((await engine('mcpSave', { name: 'a.b', config: { command: 'x' } })).error || ''), 'a name that can’t be a key of the table is refused');
  n = reloads();
  await engine('mcpSwitch', { name: 'docs', on: false, cwd: work });
  check(JSON.stringify(wrote()) === JSON.stringify({ keyPath: 'mcp_servers.docs.enabled', value: false, mergeStrategy: 'replace' }) && reloads() === n + 1 && (await find('docs'))?.state === 'off', 'switched off by its enabled key: off');
  await engine('mcpSwitch', { name: 'docs', on: true, cwd: work });
  check(wrote().value === true && (await find('docs'))?.state !== 'off', 'and on again');
  const login = await engine('mcpLogin', { name: 'tickets', cwd: work });
  check(login.data?.open === 'https://example.invalid/mcp-authorize?server=tickets' && calls('mcpServer/oauth/login').at(-1)?.params.name === 'tickets', `signing in gives the page Codex names (${login.data?.open || login.error})`);
  n = reloads();
  await engine('mcpReconnect', { name: 'tickets', cwd: work });
  check(reloads() === n + 1, 'reconnecting reloads the servers');
  await engine('mcpRemove', { name: 'docs', cwd: work });
  check(JSON.stringify(wrote()) === JSON.stringify({ keyPath: 'mcp_servers.docs', value: null, mergeStrategy: 'replace' }) && !(await find('docs')), 'removing takes the key out');
}

check(!pageErrors.length, `no error on the page${pageErrors.length ? `: ${pageErrors[0]}` : ''}`);
T.req.destroy();
await browser.close();
client.kill();
finish();
