// A message to a Codex session is held a moment before it goes (IRO_HOLD_MS): shown at once, taken back by Stop. No model calls.
import { addFolder, check, eventStream, finish, outDir, PORT, REPO, startSuite } from '../lib.mjs';
import fs from 'node:fs';
import path from 'node:path';

const work = fs.mkdtempSync(path.join(fs.realpathSync(outDir()), 'codex-send-'));
const state = path.join(work, 'native');
fs.mkdirSync(state);
process.env.IRO_TEST_CODEX_BIN = path.join(REPO, 'test/fixtures/codex-app-server.mjs');
process.env.IRO_TEST_CODEX_STATE = state;
process.env.CODEX_HOME = path.join(work, 'codex-home');
process.env.IRO_HOLD_MS = '5000';
const { client, cmd, token, browser, page } = await startSuite(PORT);
const stream = eventStream(PORT, token);
function dispatched(text) {
  return fs.readFileSync(path.join(state, 'wire.jsonl'), 'utf8').split('\n').filter(Boolean)
    .map(line => JSON.parse(line)).filter(row => row.method === 'turn/start' && row.params.input[0].text === text).length;
}
try {
  await addFolder(page, work);
  const { data } = await cmd({ type: 'new', engine: 'codex', cwd: work, blank: true });
  await page.locator(`.sess[data-sid="${data.sid}"]`).click();
  await page.fill('#input', 'take this back');
  await page.click('#send');
  const question = page.locator('.turn-q-text').getByText('take this back', { exact: true });
  await question.waitFor();
  await page.waitForFunction(() => document.querySelector('#input').value === '');
  check(dispatched('take this back') === 0, 'the question appears and the composer clears before native dispatch');
  await page.click('#stop');
  await question.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.querySelector('#input').value === 'take this back');
  check(dispatched('take this back') === 0, 'Stop reclaims the held input');
  await page.click('#send');
  await page.locator('#feed .turn').last().locator('.meta.result').waitFor();
  check(await question.count() === 1 && dispatched('take this back') === 1, 'dispatch binds one native turn to the existing question');
} finally {
  stream.req.destroy();
  await browser.close();
  client.kill();
}
await finish();
