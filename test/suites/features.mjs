// What the page does without a feature (server/engines/contract.mjs, FEATURES): each is looked at twice, with an engine
// that has everything (there it must be) and with the one that lacks just that feature (there the page must do what the
// contract says: greyed out with the engine's reason, nothing at all, or another way). Every optional feature of the
// contract has a row here: a new one without fails the suite. With fakes only.
import fs from 'node:fs';
import path from 'node:path';
import { FEATURES } from '../../server/engines/contract.mjs';
import { check, eventStream, finish, outDir, PORT, REPO, startSuite, until, send } from '../lib.mjs';

const optional = Object.keys(FEATURES).filter((f) => !FEATURES[f].required);
const work = fs.mkdtempSync(path.join(fs.realpathSync(outDir()), 'features-'));
process.env.IRO_TEST_ENGINES = path.join(REPO, 'test/fixtures/fake-engines.mjs');
delete process.env.IRO_FAKE_ENGINES;
const { client, cmd, token, browser, page, pageErrors } = await startSuite(PORT);
const stream = eventStream(PORT, token, cmd);
const last = page.locator('#feed .turn').last();
// (a state of the page, waited for as it happens: a failure when it doesn't come within `ms`)
const shows = (fn, arg, what, ms) => page.waitForFunction(fn, arg, { timeout: ms }).then(() => true, () => (check(false, `waiting for ${what}`), false));
const over = () => shows(() => [...document.querySelectorAll('#feed .turn')].at(-1)?.querySelectorAll('.meta.result').length === 1 && !document.querySelector('#feed .assistant.live'), null, 'the turn’s end', 8000);
// (what comes by itself a little after the turn: given a second)
const comes = (l) => l.waitFor({ timeout: 1000 }).then(() => 'on', () => 'absent');
const there = async (l) => (await l.count() ? 'on' : 'absent');

// ---- how each shows: 'on', 'absent', 'grey: <why>', or what it says instead ----
const control = async (l) => (await l.isDisabled() ? `grey: ${await l.getAttribute('title')}` : 'on');
// A command of the page's own, as the composer offers it and as it runs.
const command = (name) => async () => {
  await page.fill('#input', `/${name}`);
  const row = page.locator('#popup .pop-item').filter({ has: page.locator('.pop-main', { hasText: new RegExp(`^/${name}( |$)`) }) });
  await row.waitFor({ timeout: 4000 });
  const off = await row.evaluate((el) => el.classList.contains('off')), why = await row.locator('.pop-desc').innerText();
  await page.keyboard.press('Escape');
  await page.fill('#input', '');
  return off ? `grey: ${why}` : 'on';
};
const inMenu = (label) => async () => {
  await last.hover();
  await last.locator('.turn-more').click();
  const item = page.locator('.ctx-item', { hasText: label });
  await item.waitFor();
  const said = await item.evaluate((el) => (el.disabled || el.getAttribute('aria-disabled') === 'true' || el.classList.contains('off') ? `grey: ${el.title}` : 'on'));
  await page.keyboard.press('Escape');
  return said;
};
const both = (...probes) => async () => { const r = []; for (const p of probes) r.push(await p()); return r.every((x) => x === r[0]) ? r[0] : r.join(' / '); };

// Installing (the fakes are installed) and the helpers aren't drawn from the contract yet.
const LATER = ['runtime.install', 'helper.agent'];
// The Usage page on this engine's tab: there (a level on the tiles, bars on the card), or what the empty card says.
const onUsage = (card, level) => async () => {
  // (with nothing on file the page waits for its loading logo's turn to end, 4 s, before it draws: test/suites/usage.mjs
  // tests that. Here, where only what is drawn counts, the logo stands still, as for a browser that asks for less motion.)
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.click('#usageBtn');
  await page.locator('#usageProvider button', { hasText: new RegExp(`^${engineLabel.replace('.', '\\.')}$`) }).click();
  const note = page.locator(`#usageView ${card} .chart-note`).first(), there = level ? page.locator('#usageView .stat-v', { hasText: level }).first() : page.locator(`#usageView ${card} path.k-in`).first();
  // (what it is, said by the look that found it: the page is drawn anew as each answer comes, and a look after that
  // one can land where the card is empty again for a frame)
  let said = 'grey: (nothing drawn)';
  await until(async () => {
    if (await there.count()) return (said = 'on');
    const text = await note.count() ? await note.innerText().catch(() => '') : '';
    return /^this fake/.test(text) && (said = `grey: ${text}`);
  }, 20000, 'the Usage page is drawn');
  await page.click('#usageBack');
  await page.emulateMedia({ reducedMotion: null });
  return said;
};
// say: what is sent first (else a plain message); settled: false: not waited for; want: what it shows without the
// feature, where the contract leaves it to the page's other way (`fallback`, `note`).
const ROWS = {
  'model.list': { probe: both(() => control(page.locator('#modelBtn')), command('model')) },
  'model.switch': { probe: both(() => control(page.locator('#modelBtn')), command('model')) },
  access: { probe: () => control(page.locator('.engine-access .dd-btn').first()) },
  fork: { probe: both(inMenu('Branch from here'), command('branch')) },
  rewind: { probe: inMenu('Rewind to here') },
  history: { probe: both(async () => {
    await page.locator(`.folder[data-dir="${work}"] .folder-head`).hover();
    await page.click(`.folder[data-dir="${work}"] .folder-btn[title^="Past"]`);
    const o = page.locator('#historyEngine option').filter({ hasText: engineLabel });
    const said = await o.first().evaluate((el) => (el.disabled ? `grey: ${el.title}` : 'on'));
    await page.keyboard.press('Escape');
    return said;
  }, command('resume')) },
  'history.rename': { want: 'on', probe: async () => {
    await send(page, '/rename Renamed');
    return await until(async () => (await page.locator('#title').innerText()) === 'Renamed', 4000, 'the title changed').then(() => 'on', () => 'nothing');
  } },
  'input.images': { probe: async () => {
    await page.evaluate(() => {
      const dt = new DataTransfer(), png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));
      dt.items.add(new File([png], 'a.png', { type: 'image/png' }));
      document.getElementById('input').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    });
    const note = page.locator('.toast.note').last(), chip = page.locator('#attach .thumb');
    await until(async () => await note.count() || await chip.count(), 3000, 'the paste is answered');
    const said = await chip.count() ? 'on' : `grey: ${(await note.innerText()).replace('No images here: ', '')}`;
    if (said === 'on') await chip.locator('button').click();
    await page.fill('#input', '');
    return said;
  } },
  'input.commands': { probe: async () => {
    await page.fill('#input', '/re');
    await page.locator('#popup .pop-item', { hasText: '/resume' }).waitFor();
    const said = await there(page.locator('#popup .pop-item', { hasText: '/review' }));
    await page.keyboard.press('Escape');
    await page.fill('#input', '');
    return said;
  } },
  compact: { probe: command('compact') },
  account: { probe: command('login') },
  'mcp.status': { probe: command('mcp') },
  // (the row that adds a server, in Settings on the session's engine's tab, stands for every control of the list)
  'mcp.manage': { probe: async () => {
    await page.click('#settingsBtn');
    await page.locator('.set-details summary', { hasText: 'MCP servers' }).click();
    const said = await control(page.locator('.set-add button'));
    await page.click('#modal .modal-head button');
    return said;
  } },
  'stream.text': { say: 'Reply with just: one two three four five six seven eight nine ten', want: 'in one piece', probe: async () => {
    const sid = await page.locator('.sess.active').getAttribute('data-sid');
    if (!/one two .* ten/.test(await last.locator('.assistant').innerText())) return 'nothing';
    return stream.msgs.some((m) => JSON.stringify(m).includes(sid) && JSON.stringify(m).includes('"op":"text"')) ? 'on' : 'in one piece';
  } },
  'item.thinking': { say: 'Think, then say hello', probe: () => there(last.locator('details.thinking')) },
  'item.tool': { say: 'Change src/a.js', probe: both(() => there(last.locator('.tool')), () => there(last.locator('.changed'))) },
  'item.subagent': { say: 'Use an agent', want: 'a flat list', probe: async () => (await last.locator('.tool .children .tool').count() ? 'on' : await last.locator('.tool').count() === 2 ? 'a flat list' : 'nothing') },
  notice: { say: 'Show a notice', probe: () => there(last.locator('.meta.warn')) },
  'ask.permission': { say: 'Ask before ls', settled: false, want: /It doesn’t ask while it runs \(this fake has no ask.permission\): this decides/, probe: async () => {
    await until(async () => await last.locator('.approval, .meta.result').count(), 5000, 'it asks, or is done');
    const said = await page.locator('.approval:not(.settled)').count() ? 'on' : await page.locator('.engine-access .dd-btn').first().getAttribute('title');
    if (said === 'on') await page.locator('.approval .btns button').first().click();
    return said;
  } },
  'ask.question': { say: 'Ask me', settled: false, probe: async () => {
    await until(async () => await last.locator('.approval, .meta.result').count(), 5000, 'it asks, or is done');
    return there(last.locator('.approval'));
  } },
  context: { probe: both(async () => {
    const l = page.locator('#sb-ctx');
    await until(async () => await l.isVisible(), 3000, 'the context meter');
    return await l.evaluate((el) => el.classList.contains('off')) ? `grey: ${await l.getAttribute('title')}` : /\d+k \/ \d+k/.test(await l.innerText()) ? 'on' : 'nothing';
  }, command('context')) },
  // (an engine tells its tasks before its turn ends, and the page draws them as they are told: by the turn's end, what the
  // server has for the session is what the page must show)
  tasks: { say: 'Leave the tests running', probe: async () => {
    const told = (await cmd({ type: 'activity', sid: await page.locator('.sess.active').getAttribute('data-sid') })).data?.tasks?.length;
    const shown = await page.locator('#busy', { hasText: 'background task' }).isVisible();
    return shown && told ? 'on' : !shown && !told ? 'absent' : `the page ${shown ? 'shows' : 'shows no'} task, the server has ${told}`;
  } },
  side: { probe: command('btw') },
  'usage.limits': { probe: onUsage('.chart-sec', /\d%/) },
  'usage.spend': { probe: onUsage('.tok-sec') },
  suggest: { probe: () => comes(page.locator('#ghost .g', { hasText: 'And now the tests' })), want: 'on' }, // (without it: IroWell's guess, by the engine's helper agent)
};
for (const f of optional) check(!!ROWS[f] !== LATER.includes(f), `${f} has a row here`);

let engineLabel;
async function look(feature, engine, label) {
  const row = ROWS[feature];
  engineLabel = label;
  const { data, error } = await cmd({ type: 'new', engine, cwd: work, text: 'Reply with just: hi' });
  if (error) throw new Error(`${engine}: ${error}`);
  await page.locator(`.sess[data-sid="${data.sid}"]`).click();
  await shows((sid) => document.querySelector('.sess.active')?.dataset.sid === sid, data.sid, 'the session is shown', 3000);
  await over();
  if (row.say) {
    await send(page, row.say);
    await shows((say) => [...document.querySelectorAll('#feed .turn')].at(-1)?.querySelector('.turn-q-text')?.innerText === say, row.say, 'the message is in the conversation', 4000);
    if (row.settled !== false) await over();
  }
  return row.probe();
}
for (const f of optional.filter((x) => ROWS[x])) {
  const on = await look(f, 'fake-a', 'Fake A');
  const off = await look(f, `no-${f}`, `No ${f}`);
  const how = FEATURES[f].without.how, want = ROWS[f].want ?? (how === 'grey' ? `grey: this fake has no ${f}` : how);
  check(on === 'on', `${f}: there with an engine that has it${on === 'on' ? '' : ` (${on})`}`);
  const ok = want instanceof RegExp ? want.test(off) : off === want;
  check(ok, `${f}: without it, ${how}${ok ? '' : ` (wanted “${want}”, was “${off}”)`}`);
}
check(!pageErrors.length, `no error on the page${pageErrors.length ? `: ${pageErrors[0]}` : ''}`);
stream.req.destroy();
await browser.close();
client.kill();
await finish();
