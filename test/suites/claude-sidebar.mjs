// What the page's suites check on the fake engine (test/suites/sidebar.mjs, archive.mjs, settings.mjs) that is Claude's
// own, on the fake Claude (test/fakeclaude): its sessions as an older IroWell's sidebar listed them (recent.json), the
// permission mode a folder's Claude settings start a draft in, the models and modes on its Settings tab, its transcripts
// read back (a reopened conversation, Past sessions).
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { PORT, check, until, startClient, openPage, endSuite, hold, routeCmd, workDir, openFolderHistory, MODE } from '../lib.mjs';
import { work } from './_qa.mjs';
import { autoFolder, editsFolder, openSettings, answered, soon, drop400s, dropNotice } from './_qb.mjs';

const IRO_DIR = process.env.IRO_DIR;
const PLAN = work('claude-sidebar-plan'); // (its settings start Claude in plan mode)
const AUTO = autoFolder(), EDITS = editsFolder(); // (theirs: Auto mode, Accept edits)
const OLD = workDir('claude-sidebar-old'), PAST = workDir('claude-sidebar-past');
// The Claude sessions an older IroWell's sidebar listed (recent.json): two in one folder.
const OLD_IDS = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'];
fs.writeFileSync(path.join(IRO_DIR, 'recent.json'), JSON.stringify({ [OLD]: OLD_IDS.map((id, i) => ({ id, title: `listed before ${i + 1}`, t: Date.now() - (2 - i) * 60e3 })) }));
const record = (id) => { try { return JSON.parse(fs.readFileSync(path.join(IRO_DIR, 'sessions', 'claude', `${createHash('sha256').update(id).digest('hex').slice(0, 32)}.json`), 'utf8')); } catch { return null; } };
// A transcript as Claude Code writes it (test/fakeclaude/claude.mjs writes the same): one question, its answer.
function transcript(word) {
  const id = randomUUID(), q = randomUUID(), a = randomUUID(), t = Date.now() - 60e3;
  const base = { isSidechain: false, userType: 'external', entrypoint: 'sdk-ts', cwd: PAST, sessionId: id, version: '2.1.310' };
  const lines = [
    { ...base, parentUuid: null, type: 'user', message: { role: 'user', content: `Reply with just the word ${word}.` }, uuid: q, timestamp: new Date(t).toISOString(), promptId: randomUUID() },
    { ...base, parentUuid: q, type: 'assistant', uuid: a, timestamp: new Date(t + 1000).toISOString(), message: { id: `msg_${a.slice(0, 8)}`, type: 'message', role: 'assistant', model: 'claude-sonnet-5-5',
      content: [{ type: 'text', text: word }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } },
  ];
  const dir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', PAST.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return id;
}
const ALPHA = transcript('ALPHA');

// (the folders registered before the page opens: one added in the moment the page connects can be lost to the
// page's own first look at the list, answered after it)
const { client, cmd: rpc } = await startClient(PORT);
for (const dir of [PLAN, AUTO, EDITS, OLD, PAST]) await rpc({ type: 'addFolder', path: dir });
const { browser, page, errors } = await openPage(PORT);
const save = () => page.keyboard.press(process.platform === 'darwin' ? 'Meta+s' : 'Control+s');
const folder = (dir) => `.folder[data-dir="${dir}"]`;
const newDraft = async (dir) => { await page.locator(`${folder(dir)} .folder-head`).hover(); await page.click(`${folder(dir)} .folder-new`); await page.locator('.draft-intro').waitFor({ timeout: 5000 }); };
const draftNow = async () => ({ mode: await page.inputValue(MODE), effort: ((await page.locator('#modelBtn .dd-effort .dd-label').textContent().catch(() => '')) || '').toLowerCase(), model: await page.locator('#modelBtn .mb-name').textContent() });

// ---- the sessions an older IroWell's sidebar listed: detached rows, newest first, and the core's records of them ----
{
  const rows = await soon(() => page.locator(`${folder(OLD)} .sess`).evaluateAll((rows) => rows.map((r) => [r.querySelector('.sess-title').textContent, r.classList.contains('detached')])),
    (rows) => rows.length === 2 && rows.every(([, d]) => d) && rows.map(([t]) => t).join() === 'listed before 2,listed before 1',
    'an older IroWell\'s list of Claude sessions (recent.json) shows as detached rows, newest first');
  check(record(OLD_IDS[1])?.title === 'listed before 2' && record(OLD_IDS[1]).cwd === OLD, `… kept as the core's records of Claude sessions (${JSON.stringify(rows)})`);
}

// ---- the mode a folder's Claude settings start a draft in; the model a draft names ----
await newDraft(PLAN);
await soon(() => page.locator('#modelBtn .mb-name').textContent(), (name) => /^[A-Z][a-z]+ \d/.test(name), 'a Claude draft names the model it will run');
await soon(() => page.inputValue(MODE), (m) => m === 'default', 'a draft in a folder whose settings start Claude in plan mode asks before edits: plan mode is not offered');
await newDraft(EDITS);
await soon(() => page.inputValue(MODE), (m) => m === 'acceptEdits', 'a draft in a folder whose settings say Accept edits starts in it');
await newDraft(AUTO);
await soon(() => page.inputValue(MODE), (m) => m === 'auto', 'a draft in a folder whose settings say Auto starts in it');

// ---- Claude's tab in Settings: its models, efforts and permission modes, as new sessions' defaults ----
await openSettings(page);
const picker = (label) => page.locator(`.modal .set-row:has(.set-label:text-is("${label}")) select`);
await picker('Permissions').waitFor({ timeout: 8000 });
{
  const labels = await page.locator('.modal .set-row:has(select) .set-label').allTextContents();
  check(labels.join() === 'Model,Effort,Permissions' && await page.locator('.modal .set-tab[data-tab="claude"][aria-selected="true"]').count() === 1,
    `Settings opens on Claude's tab, with a Claude draft open: model, effort, permissions (${labels})`);
  check((await picker('Permissions').locator('option').evaluateAll((os) => os.map((o) => o.value))).includes('bypassPermissions'), 'Bypass permissions can be the default mode');
  const [model, name] = (await picker('Model').locator('option').evaluateAll((os) => os.map((o) => [o.value, o.textContent]))).find(([v]) => v === 'opus') || [];
  await picker('Model').selectOption(model);
  await picker('Effort').locator('option[value="max"]').waitFor({ state: 'attached', timeout: 5000 });
  await picker('Effort').selectOption('max');
  await picker('Permissions').selectOption('default');
  await soon(async () => (await rpc({ type: 'getSettings' })).data?.engineDefaults?.claude || {}, (d) => d.model === 'opus' && d.effort === 'max' && d.access?.mode === 'default', 'Claude\'s model, effort and mode are kept as its defaults');
  await soon(draftNow, (d) => d.effort === 'max' && d.mode === 'default' && d.model === name, `the open Claude draft follows them, over its folder's own mode (${name})`);
}

await page.locator('.modal-head button').click();
await rpc({ type: 'setSettings', engine: 'claude', defaults: { model: null, effort: null, access: null } });

// ---- Claude's transcripts read back: a conversation reopened, and Past sessions ----
{
  const r = await rpc({ type: 'resume', engine: 'claude', nativeSessionId: ALPHA, cwd: PAST });
  check(!!r.data?.sid, `a Claude session reopens from its transcript (${r.error || 'ok'})`);
  await page.locator(`${folder(PAST)} .sess`).first().click({ timeout: 10000 });
  await soon(() => page.locator('#feed .turn-q-text').first().textContent({ timeout: 1000 }), (q) => q.includes('ALPHA'), 'with the conversation its transcript holds');
  await openFolderHistory(page, PAST);
  check(await page.locator('.hlist').getByText('No past sessions in this folder.').waitFor({ timeout: 8000 }).then(() => true, () => false), 'Past sessions leaves out the one that is open');
  await page.keyboard.press('Escape');
  await page.locator(`${folder(PAST)} .sess`).first().click({ button: 'right' });
  await hold(page, page.locator('.ctx-item', { hasText: 'Archive' }));
  await page.locator(`${folder(PAST)} .sess`).first().waitFor({ state: 'detached', timeout: 10000 });
  await openFolderHistory(page, PAST);
  await page.locator('.modal .hrow', { hasText: 'ALPHA' }).first().click({ timeout: 8000 });
  await page.locator('.detached-note button', { hasText: 'Reattach' }).click(); // (a past session opens to read: Reattach goes on with it)
  await soon(async () => ({ rows: await page.locator(`${folder(PAST)} .sess`).count(), q: await page.locator('#feed .turn-q-text').first().textContent({ timeout: 1000 }) }), (v) => v.rows === 1 && v.q.includes('ALPHA'),
    'archived, it is in Past sessions, and reopens from there with its conversation');
}

await endSuite({ browser, client, errors });
