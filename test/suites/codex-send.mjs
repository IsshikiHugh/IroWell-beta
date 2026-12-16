// A message to a Codex session is held a moment before it goes (IRO_HOLD_MS): shown at once, taken back by Stop. No model calls.
import { check, codexFixture, eventStream, finish, PORT, startSuite, workDir } from '../lib.mjs';
import { openBlank } from './_qa.mjs';

const { work, dispatched } = codexFixture(workDir('codex-send'), { IRO_HOLD_MS: '5000' });
const { client, cmd, token, browser, page } = await startSuite(PORT);
const stream = eventStream(PORT, token);
try {
  await openBlank(page, cmd, work, 'codex');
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
