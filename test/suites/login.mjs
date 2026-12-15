// A server where Claude Code isn't logged in (a fresh machine): the page says so up front, with the
// command that logs in, and the CLI's "Not logged in" answer never becomes an input suggestion. Logging in
// from the page (Claude's account panel, as every engine's) takes the sign-in page's code; logged in from a
// terminal, the notice goes by itself.
// (login.fake.mjs plays the logged-out Claude Code: no network.)
import fs from 'node:fs';
import { PORT, cleanEnv, addFolder, check, until, startSuite, endSuite, workDir, seen, command, expectSoon } from '../lib.mjs';
import { LOGGED_IN, GOOD_CODE } from './login.fake.mjs';

const WORK = workDir('login-work');
const { client, page, browser, errors } = await startSuite(PORT, { env: cleanEnv({ IRO_AUTH_POLL_MS: '500' }), stdio: ['ignore', 'pipe', 'pipe'] });
let clientOut = '';
client.stdout.on('data', (d) => (clientOut += d));
client.stderr.on('data', (d) => (clientOut += d));
const notice = page.locator('#loginNotice');
const dialog = page.locator('#modal');
const signIn = dialog.locator('.login-open');
const err = dialog.locator('.login-err');
const press = (name) => dialog.getByRole('button', { name, exact: true }).click();

// ---- the notice, with the server's own Claude Code as the command ----
await notice.waitFor({ timeout: 20000 });
check(/claude-agent-sdk-[^/]+\/claude(\.exe)? auth login$/.test(await notice.locator('code').textContent()), 'the notice names the bundled Claude Code: … auth login');
check(/not logged in/i.test(await notice.textContent()), 'the notice says Claude is not logged in');
check(await until(() => /Claude is not logged in on this machine: run .* auth login/.test(clientOut), 5000), 'the client says it in the terminal too');

// ---- logging in from the page: Claude's account panel links to the sign-in page and takes its code back ----
await page.click('#loginBtn');
await expectSoon(async () => /Not signed in/.test(await dialog.innerText()), 'the notice\'s button opens Claude\'s account panel: not signed in', 10000);
await press('Sign in');
await press('Claude subscription');
await signIn.waitFor({ timeout: 10000 });
check(/^https:\/\/[\w.]*claude\.(com|ai)\/.*oauth\/authorize\?/.test(await signIn.getAttribute('href')), 'the panel links to the sign-in page');
await page.fill('.login-code', 'not-a-code');
await page.press('.login-code', 'Enter');
await expectSoon(async () => /invalid/i.test(await err.textContent()) && await page.locator('.login-code').isEnabled(), 'a malformed code: it says so and takes another', 10000);
await page.fill('.login-code', 'wrong-code#wrong-state');
await press('Sign in');
await expectSoon(async () => /Login failed/.test(await err.textContent()), 'a wrong code ends the login and says why', 10000);
await press('Cancel'); // a new login: the Anthropic Console this time
await press('Sign in');
await press('Anthropic Console');
await signIn.waitFor({ timeout: 10000 });
check(/platform\.claude\.com/.test(await signIn.getAttribute('href')), 'the Console choice starts a new login');
await page.click('#modal .modal-head button');
check(await page.locator('#modal').count() === 0, 'the panel closes');

// ---- a message: the CLI answers "Not logged in"; no suggestion is made of that ----
await addFolder(page, WORK);
await page.click(`.folder[data-dir="${WORK}"] .folder-new`);
await command(page, '/login');
await expectSoon(async () => /Not signed in/.test(await dialog.innerText().catch(() => '')), '/login opens the account panel', 10000);
await page.click('#modal .modal-head button');
await page.fill('#input', 'say hi');
await page.click('#send');
check(await seen(page.locator('.turn-foot .meta.result'), 15000) && /not logged in/i.test(await page.locator('#feed').textContent()), 'the CLI\'s "Not logged in" shows in the turn');
const ghost = await page.evaluate(() => document.getElementById('ghost')?.textContent || '');
check(!/not logged in/i.test(ghost), `no "Not logged in" input suggestion (${JSON.stringify(ghost.trim().slice(0, 80))})`);
check(await notice.isVisible(), 'the notice stays while it is not logged in');

// ---- logged in from a terminal: the notice goes by itself (the daemon asks again while logged out) ----
fs.writeFileSync(LOGGED_IN, '');
check(await until(async () => await notice.count() === 0, 10000), 'after a login elsewhere, the notice goes away by itself');

// ---- a code the sign-in page gave: the login ends, and the panel says who is signed in ----
await command(page, '/login');
await expectSoon(async () => /Signed in/.test(await dialog.innerText().catch(() => '')), 'logged in, the panel says so', 10000);
await press('Sign in again');
// (it asks first, "Change login": the login is the machine's. The test's pages say OK to every confirmation)
await press('Claude subscription');
await signIn.waitFor({ timeout: 10000 });
await page.fill('.login-code', GOOD_CODE);
await page.press('.login-code', 'Enter');
await expectSoon(async () => /Signed in · test@example\.com/.test(await dialog.innerText().catch(() => '')) && await signIn.count() === 0, 'a good code logs in: the panel says who is signed in', 10000);

await endSuite({ browser, client, errors });
