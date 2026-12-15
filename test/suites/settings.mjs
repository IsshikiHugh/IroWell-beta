// Settings: the defaults of a new session, how General is grouped; the UI skills page; the folder's past sessions
// dialog, the folder picker, removing a folder, Detach. On the fake engine. (A folder's Claude settings:
// test/suites/claude-sidebar.mjs.)
import fs from 'node:fs';
import path from 'node:path';
import { PORT, check, until, startClient, openPage, endSuite, addFolder, hold, outDir, routeCmd, workDir, onFakes, eventStream, MODE } from '../lib.mjs';
import { skillsCopy, openSettings, answered, soon, drop400s, dropNotice } from './_qb.mjs';

onFakes();
// (drafts in WORK start in Auto mode, in REM in Everything: the folders' own defaults)
const WORK = workDir('settings-work', { '.fake-engine.json': JSON.stringify({ access: { mode: 'auto' } }) });
const REM = workDir('settings-edits', { '.fake-engine.json': JSON.stringify({ access: { mode: 'open' } }) });
const SKILLS = skillsCopy();
// (the folders registered before the page opens: one added in the moment the page connects can be lost to the
// page's own first look at the list, answered after it)
const { client, cmd: rpc, token } = await startClient(PORT);
for (const dir of [REM, WORK]) await rpc({ type: 'addFolder', path: dir });
const { browser, page, errors } = await openPage(PORT);
const FOLDER = `.folder[data-dir="${WORK}"]`, REMF = `.folder[data-dir="${REM}"]`;
const save = () => page.keyboard.press(process.platform === 'darwin' ? 'Meta+s' : 'Control+s');
const newDraft = async (folder) => { await page.locator(`${folder} .folder-head`).hover(); await page.click(`${folder} .folder-new`); };
// (a model without efforts shows none: not waited for)
const draftNow = async () => ({ mode: await page.inputValue(MODE), effort: ((await page.locator('#modelBtn .dd-effort .dd-label').textContent({ timeout: 300 }).catch(() => '')) || '').toLowerCase(), model: await page.locator('#modelBtn .mb-name').textContent() });

// a blank session in WORK, open (and the page has the model list: a draft names the model it will run)
await rpc({ type: 'new', cwd: WORK, blank: true });
await page.locator(`${FOLDER} .sess`).first().click({ timeout: 10000 });
await page.waitForFunction(() => !document.getElementById('input').disabled, null, { timeout: 15000 });
const liveTitle = await page.evaluate(() => document.querySelector('.sess.active .sess-title')?.textContent);
await page.waitForFunction(() => !/^(Model|Default)?$/.test(document.querySelector('#modelBtn .mb-name')?.textContent || ''), null, { timeout: 10000 });

// ---- Settings: the defaults of a new session ----
await newDraft(FOLDER);
await page.waitForFunction((m) => document.querySelector(m)?.value === 'auto', MODE, { timeout: 5000 });
{ // the model panel starts on the model the button names (it used to start on the first one while a draft had not chosen)
  const name = await page.locator('#modelBtn .mb-name').textContent();
  await page.click('#input');
  await page.keyboard.press('Alt+KeyM');
  await page.locator('.model-pop').waitFor({ timeout: 8000 });
  const marked = await page.locator('.model-pop .dd-item.hover .dd-label').first().textContent().catch(() => null);
  check(marked === name, `the model panel opens on the model the button shows (${marked} / ${name})`);
  await page.keyboard.press('Escape');
}
await openSettings(page);
const picker = (label) => page.locator(`.modal .set-row:has(.set-label:text-is("${label}")) select`);
await picker('Permissions').waitFor({ timeout: 8000 });
const labels = await page.locator('.modal .set-row:has(select) .set-label').allTextContents();
check(labels.join() === 'Model,Effort,Permissions' && (await page.locator('.modal-title').textContent()) === 'Settings',
  `the Settings button below the usage card opens the panel on the session's engine's tab: model, effort, permissions (${labels})`);
check((await picker('Permissions').locator('option').evaluateAll((os) => os.map((o) => o.value))).includes('open'), 'Everything (never asks) can be the default mode');
// (the engine's own model is Large: Small first, to see the draft follow a model; then Large, which has efforts)
await picker('Model').selectOption('small');
await soon(draftNow, (d) => d.model === 'Small', 'the open, untouched draft follows a new default model');
const wantModel = 'large', wantModelName = 'Large';
await picker('Model').selectOption(wantModel);
await picker('Effort').locator('option[value="max"]').waitFor({ state: 'attached', timeout: 5000 });
await picker('Effort').selectOption('max');
await picker('Permissions').selectOption('ask');
await page.locator('.modal .set-tab[data-tab="general"]').click();
await picker('Sampling interval').selectOption('60');
{ // the theme colour: the page's where a session has none of its own, kept on the server (each machine its own)
  const base = () => page.evaluate(() => ({ base: getComputedStyle(document.documentElement).getPropertyValue('--base-accent').trim(), side: getComputedStyle(document.querySelector('aside')).getPropertyValue('--accent').trim() }));
  await picker('Theme colour').waitFor({ timeout: 5000 });
  const before = await base();
  await picker('Theme colour').selectOption('blue');
  await soon(async () => ({ ...(await base()), kept: (await rpc({ type: 'getSettings' })).data?.color }), (v) => v.base !== before.base && v.side === v.base && v.kept === 'blue',
    `a theme colour picked in Settings colours the page and the sidebar, and is kept on the server (from ${before.base})`);
  await rpc({ type: 'setSettings', color: 'url(x)' });
  check((await rpc({ type: 'getSettings' })).data?.color === 'blue', 'a theme colour that is not one is refused');
  await picker('Theme colour').selectOption('');
  await soon(async () => ({ ...(await base()), kept: (await rpc({ type: 'getSettings' })).data?.color }), (v) => v.base === before.base && v.kept === null, 'the built-in colour comes back');
  const groups = await page.locator('.settings h4').allTextContents();
  check(groups.join() === 'On this host (local),Across hosts', `General groups its settings by where they hold: this machine (named), or every server (${groups})`);
}
await soon(async () => (await rpc({ type: 'getSettings' })).data || {}, (st) => st.engineDefaults?.['fake-a']?.model === wantModel && st.engineDefaults['fake-a'].effort === 'max' && st.engineDefaults['fake-a'].access?.mode === 'ask' && st.usageInterval === 60,
  'the defaults and the interval are kept on the server');
{
  const bad = await rpc({ type: 'setSettings', usageInterval: 7 });
  check(/must be one of/.test(bad.error || '') && (await rpc({ type: 'getSettings' })).data?.usageInterval === 60, `an interval the clock cannot keep is refused (${bad.error})`);
  await soon(draftNow, (d) => d.effort === 'max' && d.mode === 'ask' && d.model === wantModelName, 'the open, untouched draft follows the new defaults');
}
await page.locator('.modal-head button').click();

{ // Settings → UI skills: a page over the session that edits skills/ (here a copy)
  const sk = (sel) => page.locator(`#skillsView ${sel}`);
  const mermaidFile = path.join(SKILLS, 'mermaid', 'SKILL.md');
  await openSettings(page, 'UI skills');
  await sk('.sk-item').first().waitFor({ timeout: 5000 });
  const names = await sk('.sk-item .sk-name').allTextContents();
  check(names[0] === 'IroWell UI' && names.includes('mermaid') && names.includes('session-context') && await page.locator('.modal').count() === 0 && await page.locator('#content').isHidden(),
    `Settings → UI skills opens a page over the session (${names})`);
  check(/about \d+ tokens/.test(await sk('.sk-note').first().textContent()) && (await sk('.sk-area').inputValue()) === fs.readFileSync(path.join(SKILLS, 'system-prompt.md'), 'utf8'), 'it opens on the system prompt, with its size');
  check(await sk('.sk-server.ok').count() === 1, 'this machine runs these files');
  await sk('.sk-item:has-text("mermaid")').click();
  check((await sk('.sk-item:has-text("mermaid") .sk-tag').textContent()) === 'passive' && await sk('.sk-mode.on:has-text("Passive")').count() === 1, 'mermaid shows as passive');
  await sk('.sk-desc').fill('Use when: testing # the page.');
  await sk('.sk-mode:has-text("/ only")').click();
  check(await sk('.sk-item.dirty').count() === 1 && (await sk('.sk-state').textContent()) === 'Not saved', 'an edit is a draft, marked in the list');
  await save();
  await sk('.sk-item.dirty').waitFor({ state: 'detached', timeout: 5000 });
  const file = fs.readFileSync(mermaidFile, 'utf8');
  check(file.includes('description: "Use when: testing # the page."') && file.includes('disable-model-invocation: true') && !file.includes('user-invocable') && file.includes('# Mermaid diagrams in IroWell'),
    'Save (⌘S) writes the description and the mode into the frontmatter, and keeps the text');
  check((await sk('.sk-item:has-text("mermaid") .sk-tag').textContent()) === '/ only' && await sk('.sk-server.ok').count() === 1, 'the list follows, and this machine already runs the new file');
  await sk('.sk-tabs button:has-text("Preview")').click();
  check(await sk('.sk-preview h1').count() === 1, 'Preview renders the text');
  await sk('.sk-tabs button:has-text("Edit")').click();
  await sk('.sk-area').fill('changed in the page');
  fs.appendFileSync(mermaidFile, 'changed on disk\n');
  const reread = answered(page, 'uiSkills'); // (refused, the page reads the files again and draws them)
  await sk('.sk-foot .primary').click(); // refused: the notice says so (answered by answerDialogs, it shows in the log)
  await reread;
  check(await dropNotice(page, sk('.sk-area')), 'a press elsewhere puts the notice away at once (it would cover what comes next)');
  const now = fs.readFileSync(mermaidFile, 'utf8');
  check(now.includes('changed on disk') && !now.includes('changed in the page'), 'a file changed on disk since is not overwritten');
  check(await sk('.sk-item.dirty').count() === 1 && (await sk('.sk-area').inputValue()) === 'changed in the page', 'and the edit stays as a draft');
  await hold(page, sk('.sk-foot button:has-text("Revert")'));
  await soon(async () => ({ dirty: await sk('.sk-item.dirty').count(), text: await sk('.sk-area').inputValue() }), (v) => !v.dirty && v.text.includes('changed on disk'), 'Revert goes back to the file as it is now');
  await sk('.sk-add').click();
  await sk('.sk-new input').fill('show-files');
  await sk('.sk-new input').press('Enter');
  await sk('.sk-item.on:has-text("show-files")').waitFor({ timeout: 5000 });
  check(fs.existsSync(path.join(SKILLS, 'show-files', 'SKILL.md')) && (await sk('.sk-item.on .sk-tag').textContent()) === 'off', 'New skill creates skills/<name>/SKILL.md, off until it is ready');
  await sk('.sk-item:has-text("session-context")').click();
  await sk('.sk-files button:has-text("sessions.mjs")').click();
  await page.locator('.modal .sk-file').waitFor({ timeout: 3000 });
  check((await page.locator('.modal-title').textContent()) === 'skills/session-context/sessions.mjs' && await page.locator('.modal .sk-file .hljs-keyword').count() > 0, 'a file beside the skill opens to look at');
  await page.locator('.modal-head button').click();
  await sk('.usage-bar > button').click();
  check(await page.locator('#skillsView').isHidden() && await page.locator('#content').isVisible(), 'Back returns to the session');
  // a client started before the page existed answers 400: the page says to restart it
  const unroute = await routeCmd(page, 'uiSkills', (route) => route.fulfill({ status: 400, body: '' }));
  await openSettings(page, 'UI skills');
  await sk('.sk-error').waitFor({ timeout: 5000 });
  check(/restart it \(client\.mjs\)/.test(await sk('.sk-error').textContent()) && await page.locator('.dlg, .toast.note', { hasText: /\b400\b|Command failed/ }).count() === 0, 'an older client: the page says to restart it, no bare 400');
  await unroute();
  drop400s(errors);
  await sk('.usage-bar > button').click();
}

{ // Settings → System prompt: the same page, on the prompt's second part, the user's style: kept by this client, given to
  // the server at once, and told to every engine after IroWell's part
  const sk = (sel) => page.locator(`#skillsView ${sel}`);
  await openSettings(page, 'System prompt');
  await sk('.sk-item.on').waitFor({ timeout: 5000 });
  const names = await sk('.sk-item .sk-name').allTextContents();
  check(names.slice(0, 2).join() === 'IroWell UI,Your style' && (await sk('.sk-item.on .sk-name').textContent()) === 'Your style' && (await sk('.sk-area').inputValue()) === '',
    `it opens on the system prompt's second part, your style, empty to begin with (${names.slice(0, 3)})`);
  await sk('.sk-area').fill('Reply in the language I write in.');
  await save();
  await sk('.sk-item.dirty').waitFor({ state: 'detached', timeout: 5000 });
  const kept = JSON.parse(fs.readFileSync(path.join(process.env.IRO_DIR, 'my-style.json'), 'utf8'));
  check(kept.text === 'Reply in the language I write in.\n' && kept.at > 0 && await sk('.sk-server.ok').count() === 1, `Save keeps it in this client, and the server has it (${JSON.stringify(kept)})`);
  await sk('.usage-bar > button').click();
  const T = eventStream(PORT, token);
  const { sid } = (await rpc({ type: 'new', cwd: WORK, text: 'What were you given' })).data;
  const told = await soon(() => T.lastText(sid), (t) => /instructions/.test(t), 'the engine answers what it was given', 15000);
  const at = (x) => told.indexOf(x);
  check(at('# IroWell UI') >= 0 && at('Reply in the language I write in.') > at('# IroWell UI'), 'a new session of the engine is told it, after IroWell\'s part');
  await rpc({ type: 'archive', sid });
}

// a draft opened later starts with the defaults from Settings too, over its folder's own mode
await newDraft(REMF);
await soon(draftNow, (d) => d.mode === 'ask' && d.effort === 'max' && d.model === wantModelName, 'a new draft starts with the defaults from Settings, over its folder\'s own mode');
await rpc({ type: 'setSettings', engine: 'fake-a', defaults: { model: null, effort: null, access: null }, usageInterval: 30 });

// ---- the folder's past sessions; its filter and checkbox wear the theme, not the browser's blue focus ring and stock checkbox ----
await page.locator(`${FOLDER} .sess`).first().click();
await page.locator(`${FOLDER} .folder-head`).hover();
await page.click(`${FOLDER} .folder-btn[title^="Past"]`);
check((await page.locator('.modal-title').textContent()).startsWith('Past sessions · '), 'the folder\'s history button opens its past sessions');
const hLook = await page.evaluate(() => {
  const f = document.querySelector('.hfilter'), c = document.querySelector('.hall input'), cs = getComputedStyle(f);
  const accent = getComputedStyle(document.body).getPropertyValue('--accent').trim();
  const probe = document.body.appendChild(Object.assign(document.createElement('i'), { style: `color:${accent}` }));
  const accentRgb = getComputedStyle(probe).color; probe.remove();
  return { focused: document.activeElement === f, outline: cs.outlineStyle, border: cs.borderTopColor, accentRgb, box: getComputedStyle(c).appearance };
});
check(hLook.focused && hLook.outline === 'none' && hLook.border === hLook.accentRgb && hLook.box === 'none', `no browser blue: the history filter's focus and its checkbox follow the theme (${JSON.stringify(hLook)})`);
await page.keyboard.press('Escape');

// ---- the folder picker: walk the server's directories by clicking ----
const OTHER = workDir('settings-other', { 'inner/.keep': '' });
const OTHERF = `.folder[data-dir="${OTHER}"]`;
const removeFolder = async () => {
  await page.locator(`${OTHERF} .folder-head`).click({ button: 'right' });
  await hold(page, page.locator('.ctx-item', { hasText: 'Remove from sidebar' }));
  await page.locator(OTHERF).waitFor({ state: 'detached', timeout: 5000 });
};
await page.click('#addFolder');
await page.fill('.fp-input', fs.realpathSync(outDir()) + '/');
await page.locator('.fp-row', { hasText: 'settings-other/' }).click();
await page.locator('.fp-row', { hasText: 'inner/' }).waitFor({ timeout: 5000 });
check(await page.inputValue('.fp-input') === OTHER + '/' && await page.locator('.fp-row.fp-add').count() === 1, 'clicking a folder opens it in the picker');
await page.press('.fp-input', 'Enter');
await page.locator(OTHERF).waitFor({ timeout: 5000 });
check(await page.locator(`${OTHERF} .folder-empty`).count() === 1, 'Enter adds it; an empty folder is listed');
await removeFolder();
check(await page.locator(OTHERF).count() === 0, 'right-click removes a folder');
// removing a folder detaches its live sessions (nothing runs where the sidebar can't show it); adding it back lists them, detached
{
  const hid = (await rpc({ type: 'new', cwd: OTHER, blank: true })).data?.sid;
  await page.locator(`${OTHERF} .sess`).waitFor({ timeout: 10000 });
  check(await page.locator(`${OTHERF} .sess`).count() === 1, 'a session started in a removed folder lists the folder again');
  await page.locator(`${OTHERF} .sess`).click();
  await page.waitForFunction(() => !document.getElementById('input').disabled, null, { timeout: 15000 });
  check(/st-idle/.test(await page.locator('.sess.active .dot').getAttribute('class')), 'it runs there');
  await removeFolder();
  check(await page.locator('.sess.active').count() === 0, 'its sessions are hidden with it');
  check(await until(async () => /not running/.test((await rpc({ type: 'context', sid: hid })).error || ''), 10000), 'and detached: its engine\'s session is not left running out of sight');
  await addFolder(page, OTHER);
  await soon(() => page.locator(`${OTHERF} .sess .dot`).getAttribute('class', { timeout: 1000 }), (c) => /st-detached/.test(c), 'adding the folder back shows them again, detached');
}

// folders are sorted by path and stay put when a session in another one is opened
await page.locator(`${FOLDER} .sess`, { hasText: liveTitle || '' }).first().click();
const folderOrder = () => page.locator('.folder').evaluateAll((fs) => fs.map((f) => f.dataset.dir).join());
const order1 = await folderOrder();
await page.locator('.folder').last().locator('.sess').first().click();
const order2 = await folderOrder();
check(order1.split(',').length >= 2 && order1 === order1.split(',').sort().join() && order1 === order2,
  `folders are sorted by path and stay put when a session in another one is opened (${order1.split(',').map((d) => d.split('/').pop()).join(', ')})`);

// Detach
await page.locator(`${FOLDER} .sess`, { hasText: liveTitle || '' }).first().click();
await hold(page, '#closeSess');
await soon(() => page.locator('.sess.active .dot').getAttribute('class', { timeout: 1000 }), (c) => /st-detached/.test(c), 'Detach turns the session grey');

await endSuite({ browser, client, errors });
