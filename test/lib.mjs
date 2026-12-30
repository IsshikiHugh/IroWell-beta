// Shared bits for the test suites.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import claudeDeclared from '../server/engines/claude/support.mjs';
import codexDeclared from '../server/engines/codex/support.mjs';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CLIENT = path.join(REPO, 'client', 'client.mjs');

// Every suite gets its own daemon state dir (sessions, folders, remembered sessions, usage), so
// suites don't see each other's sessions and never touch the real ~/.iro-coding. Child processes
// (client → attach → daemon) inherit it. test/run.mjs makes and removes one per suite; one made here
// (a suite run by itself) goes when the suite does, with its daemon.
if (!process.env.IRO_DIR) {
  const dir = process.env.IRO_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'iro-dir-'));
  process.on('exit', () => { killDaemon(dir); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); });
}
// The daemon's "is there a newer Agent SDK on npm" check is answered locally: "no" (no network, and
// a new release can't make a suite fail).
process.env.IRO_TEST_SDK_LATEST ||= JSON.parse(fs.readFileSync(path.join(REPO, 'server/node_modules/@anthropic-ai/claude-agent-sdk/package.json'), 'utf8')).version;
// A server on another host (the fake ones) gets this checkout as it is, not its last commit: the suites
// try the code being changed (client/main.mjs, shipHead; test/suites/update3.mjs tries the commit rule).
process.env.IRO_SHIP_WORKTREE ||= '1';
// A message goes to Claude at once, not after the daemon's held moment (IRO_HOLD_MS): only test/suites/turns.mjs
// tests that moment, with the daemon's own value.
process.env.IRO_HOLD_MS ??= '0';
// A product delay a suite would wait out is run at once instead: server/shared.mjs later/every, fired with fire()/fireClient().
process.env.IRO_TEST_TIMERS = '1';
// The tests never run the Codex installed on this machine (server/engines/codex/rpc.mjs codexInstallation).
process.env.IRO_NO_LOCAL_CODEX ??= '1';
// Nor read the makers' price pages (server/prices-learn.mjs): a suite that wants one puts it in a folder of its own
// (<engine>.md) and names it here; with none, nothing is learned.
process.env.IRO_PRICE_PAGES ??= path.join(os.tmpdir(), 'iro-no-price-pages');
// Claude: the suites in test/real/ (and test/remote.mjs) talk to the real one (on Sonnet, to spare plan quota: IRO_TEST_MODEL picks
// another, "default" leaves the CLI's own). Every other suite gets the stand-in (test/fakeclaude): no model, no
// login, and its transcripts in the suite's own Claude config folder, never in ~/.claude. A suite's own replies
// for it go in <suite>.fake.mjs beside it (see test/fakeclaude/claude.mjs).
// (test/run.mjs itself is neither: it hands each suite a clean environment.)
const SUITE = process.argv[1] || '';
const REAL = /[/\\]test[/\\](real[/\\]|remote\.mjs$)/.test(SUITE) || process.env.IRO_REAL_CLAUDE === '1';
if (/[/\\]test[/\\]run\.mjs$/.test(SUITE)) {
  // nothing: the runner starts no client
} else if (REAL) {
  delete process.env.IRO_FAKE_CLAUDE;
  delete process.env.IRO_FAKE_SCRIPT;
  const testModel = process.env.IRO_TEST_MODEL || 'sonnet';
  if (testModel !== 'default') process.env.ANTHROPIC_MODEL = testModel;
} else {
  process.env.IRO_FAKE_CLAUDE = path.join(REPO, 'test', 'fakeclaude', 'claude.mjs');
  process.env.CLAUDE_CONFIG_DIR = path.join(process.env.IRO_DIR, 'claude');
  fs.mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
  const own = SUITE.replace(/\.mjs$/, '.fake.mjs');
  if (!process.env.IRO_FAKE_SCRIPT && own !== SUITE && fs.existsSync(own)) process.env.IRO_FAKE_SCRIPT = own;
}

// A suite of the page's own: its daemon runs the fake engines alone (server/engines/fake, test/fixtures/fake-engines.mjs;
// `engines`: which, by id), so the page draws everything from what they declare, and no Claude or Codex is in it. The
// suite's own rules for them go in <suite>.engine.mjs beside it. Called before the suite starts its client.
export function onFakes(engines = 'fake-a') {
  process.env.IRO_TEST_ENGINES = path.join(REPO, 'test', 'fixtures', 'fake-engines.mjs');
  process.env.IRO_TEST_ENGINES_ONLY = '1';
  process.env.IRO_FAKE_ENGINES = engines;
  const own = SUITE.replace(/\.mjs$/, '.engine.mjs');
  if (own !== SUITE && fs.existsSync(own)) process.env.IRO_FAKE_ENGINE_SCRIPT = own;
}

// The port this suite's client listens on: the runner's pick (IRO_TEST_PORT), else a free one. (Never a fixed
// one: two runs at once, or a run beside the user's own client, would take each other's.)
export function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer().once('error', reject).listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
  });
}
export const PORT = Number(process.env.IRO_TEST_PORT) || await freePort();

// ---- PASS / FAIL bookkeeping (test/run.mjs collects the lines that start with FAIL or say TIMEOUT) ----
const t0 = Date.now();
const secs = () => ((Date.now() - t0) / 1000).toFixed(1);
let failures = 0;
export const wait = (ms) => new Promise((r) => setTimeout(r, ms));
export const log = (...a) => console.log(`[${secs()}s]`, ...a);
// `fn(n, what)` runs on each failure (the n-th), e.g. to save what the page shows. It runs beside the
// suite, which goes on meanwhile; one that throws is logged, one that hangs is given up on after 3 s.
const failHooks = [], pending = [];
export const onFail = (fn) => failHooks.push(fn);
function failed(what) {
  const n = ++failures;
  for (const fn of failHooks) {
    const timeout = new Promise((r) => setTimeout(r, 3000));
    pending.push(Promise.race([Promise.resolve().then(() => fn(n, what)), timeout]).catch((e) => log('fail hook:', String(e?.message || e).split('\n')[0])));
  }
}
export function check(ok, what) {
  console.log(ok ? 'PASS' : 'FAIL', `[${secs()}s]`, what);
  if (!ok) failed(what);
  return ok;
}
// Polls `pred` (may be async) until it holds or `ms` pass. With `what`, running out of time is a failure.
// (asked again soon at first, then less and less often, up to every 200 ms: what comes at once is seen at once, and a
// long wait asks no more often than before)
export async function until(pred, ms, what) {
  const end = Date.now() + ms;
  for (let gap = 10; Date.now() < end; gap = Math.min(200, gap * 1.5)) { if (await pred()) return true; await wait(gap); }
  if (what) { console.log('TIMEOUT', `[${secs()}s]`, 'waiting for', what); failed(`waiting for ${what}`); }
  return false;
}
// (once the failure hooks are done)
export function finish() {
  return Promise.allSettled(pending).then(() => {
    console.log(failures ? `${failures} FAILURE(S)` : 'ALL PASSED');
    process.exit(failures ? 1 : 0);
  });
}
// A crash (an error nothing caught) says what and where on a FAIL line, which run.mjs shows: else the
// log ends in a stack, and its last line is only "Node.js v22…".
let crashed = false;
const crash = (e) => {
  if (crashed) return;
  crashed = true;
  process.exitCode = 1;
  const at = /\btest\/(?:[^/\s]+\/)?[^/\s]+\.mjs:\d+(:\d+)?/.exec(String(e?.stack || ''))?.[0]; // (test/suites/x.mjs:12 too)
  console.log(`FAIL crash: ${String(e?.message ?? e).split('\n')[0]}${at ? ` (at ${at})` : ''}`);
  console.log(e?.stack || e);
  Promise.allSettled(pending).then(() => process.stdout.write('', () => process.exit(1)));
};
process.on('uncaughtException', crash);
process.on('unhandledRejection', crash);

// The page's address as the client prints it: with the key it keeps in its state dir (`dir`). A browser opened on it
// keeps the key in a cookie; the bare address gives no page without one.
export const pageUrl = (port, dir = process.env.IRO_DIR) => `http://127.0.0.1:${port}/?t=${fs.readFileSync(path.join(dir, 'client-token'), 'utf8').trim()}`;

// The HTTP side of a client.mjs on `port`: its page's token, raw requests ({ status, body, headers }), and
// commands (`cmd` resolves to the parsed { data } / { error } reply, or { status } for a refusal (403, 400) that has none;
// `must`: to the data of one that must succeed).
export async function clientApi(port, dir = process.env.IRO_DIR) {
  const req = (method, p, { headers = {}, body, host } = {}) => new Promise((res, rej) => {
    const r = http.request({ host: '127.0.0.1', port, path: p, method, headers: host ? { ...headers, host } : headers }, (x) => {
      let b = ''; x.on('data', (c) => (b += c)); x.on('end', () => res({ status: x.statusCode, body: b, headers: x.headers }));
    });
    r.on('error', rej);
    r.end(body);
  });
  // (the page comes only with the key the client keeps in its state dir: the link it prints carries it)
  // (asked often: a client starting answers within a tenth of a second, and every suite waits for it)
  let token;
  for (const end = Date.now() + 20000; !token && Date.now() < end;) {
    try {
      const t = fs.readFileSync(path.join(dir, 'client-token'), 'utf8').trim();
      token = (await req('GET', `/?t=${t}`)).body.match(/name="token" content="([0-9a-f]+)"/)[1];
    } catch { await wait(10); }
  }
  const cmd = (body) => req('POST', '/cmd', { headers: { 'content-type': 'application/json', 'x-token': token }, body: JSON.stringify(body) })
    .then((r) => (r.status === 200 ? JSON.parse(r.body) : { status: r.status }));
  return { token, req, cmd, must: musts(cmd) };
}
// A command (sent by `ask`) that must succeed: its data; its error, or a refusal, thrown.
const musts = (ask) => async (body) => { const r = await ask(body); if (r.error || r.status) throw new Error(`${body.type}: ${r.error || r.status}`); return r.data; };

// Where screenshots and scratch project folders go (the runner sets one per run).
// (a suite run by itself: one folder for the whole run)
export function outDir() {
  process.env.IRO_TEST_OUT ||= fs.mkdtempSync(path.join(os.tmpdir(), 'iro-test-'));
  fs.mkdirSync(process.env.IRO_TEST_OUT, { recursive: true });
  return process.env.IRO_TEST_OUT;
}

// A Chromium for Playwright: $IRO_CHROMIUM, else the newest headless shell Playwright has downloaded.
export function browserPath() {
  if (process.env.IRO_CHROMIUM) return process.env.IRO_CHROMIUM;
  const cache = process.platform === 'darwin' ? path.join(os.homedir(), 'Library/Caches/ms-playwright') : path.join(os.homedir(), '.cache/ms-playwright');
  const dirs = fs.existsSync(cache) ? fs.readdirSync(cache).filter((d) => d.startsWith('chromium_headless_shell-')).sort().reverse() : [];
  for (const d of dirs) {
    for (const sub of fs.readdirSync(path.join(cache, d))) {
      const exe = path.join(cache, d, sub, 'chrome-headless-shell');
      if (fs.existsSync(exe)) return exe;
    }
  }
  return undefined; // let Playwright look for its own
}

// Environment for a session started from a test (drop the variables of an outer Claude Code session, those by which an
// outer conversation of any engine names its processes (engine.env), and what an outer IroWell's daemon was told as it
// took over or gives its sessions: they inherit it. IRO_ROOT, say, would point a skill's script at the user's own daemon).
const OUTER = [...claudeDeclared.env, ...codexDeclared.env, 'CLAUDECODE', 'CLAUDE_EFFORT'];
export function cleanEnv(extra = {}) {
  const env = { ...process.env, IRO_TAKEOVER_ENGINES: undefined, IRO_ROOT: undefined, IRO_SID: undefined, ...extra };
  for (const k of Object.keys(env)) if (k.startsWith('CLAUDE_CODE_') || OUTER.includes(k)) delete env[k];
  return env;
}

// Add a folder to the sidebar through the folder picker (if it isn't listed yet).
export async function addFolder(page, dir) {
  dir = fs.realpathSync(dir); // the server lists folders by their real path
  // Ask the server, not the page: before the page has loaded the folder list it shows every folder
  // that has sessions, registered or not.
  const registered = await page.evaluate(async () => {
    const r = await fetch('/cmd', { method: 'POST', headers: { 'content-type': 'application/json', 'x-token': document.querySelector('meta[name=token]').content }, body: JSON.stringify({ type: 'folders' }) });
    return (await r.json()).data || [];
  });
  if (registered.includes(dir)) { await page.locator(`.folder[data-dir="${dir}"]`).waitFor({ timeout: 10000 }); return; }
  await page.click('#addFolder');
  await page.fill('.fp-input', dir.replace(/\/?$/, '/'));
  // (the picker opens on ~ and lists it, Add row and all: wait until it lists `dir`, or that row adds ~)
  await page.waitForFunction((dir) => document.querySelector('.fp-where')?.textContent === dir, dir, { timeout: 10000 });
  await page.locator('.fp-row.fp-add:not(.disabled)').waitFor({ timeout: 10000 });
  await page.click('.fp-row.fp-add');
  await page.locator(`.folder[data-dir="${dir}"]`).waitFor({ timeout: 10000 });
}

// Claude's permission mode: the select of the engine's permission control (its button shows it).
export const MODE = '.engine-access select[data-group="mode"]';

// Start a session the way a user does: + on the folder opens a draft, the first message creates it.
export async function startSession(page, dir, text, { mode } = {}) {
  dir = fs.realpathSync(dir);
  await addFolder(page, dir);
  await page.click(`.folder[data-dir="${dir}"] .folder-new`);
  await page.locator('.draft-intro').waitFor({ timeout: 5000 });
  if (mode) await page.selectOption(MODE, mode, { force: true });
  await page.fill('#input', text);
  await page.click('#send');
  // the draft shows as started at once (a stand-in), and turns into the real session once the server has it
  await page.waitForFunction(() => !document.querySelector('.draft-intro') && !document.querySelector('.pending-note'), null, { timeout: 15000 }).catch(() => {});
}

// The past-sessions dialog of a folder.
export async function openFolderHistory(page, dir) {
  dir = fs.realpathSync(dir);
  await page.locator(`.folder[data-dir="${dir}"] .folder-head`).hover();
  await page.click(`.folder[data-dir="${dir}"] .folder-btn[title^="Past"]`);
}

// Answers the page's dialogs (ui/dialog.js draws them in the page: no native confirm/alert) as they
// open: `how` is 'accept', 'dismiss', or ({ text, confirm }) => true / false (a notice is only logged).
// Each one is logged.
export async function answerDialogs(page, how = 'accept') {
  await page.exposeFunction('__iroAnswer', async (text, confirm) => {
    const yes = typeof how === 'function' ? await how({ text, confirm }) : how === 'accept';
    console.log(confirm ? 'DIALOG:' : 'NOTICE:', text.slice(0, 120), confirm ? (yes ? '-> OK' : '-> Cancel') : '');
    return yes;
  });
  // A confirmation: its button (the action) and any text; no is Esc. A notice floats and fades by itself.
  const watch = () => {
    const start = () => new MutationObserver(() => {
      for (const b of document.querySelectorAll('body > .dlg-back:not([data-seen])')) {
        b.dataset.seen = '1';
        const ok = b.querySelector('.dlg-ok'), text = b.querySelector('.dlg-text')?.textContent;
        window.__iroAnswer(text ? `${ok.textContent}: ${text}` : ok.textContent, true)
          .then((yes) => yes ? ok.click() : window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
      }
      for (const t of document.querySelectorAll('body > .toast.note:not([data-seen])')) {
        t.dataset.seen = '1';
        window.__iroAnswer(t.textContent, false);
      }
    }).observe(document.body, { childList: true });
    if (document.body) start(); else document.addEventListener('DOMContentLoaded', start);
  };
  await page.addInitScript(watch);
  await page.evaluate(watch).catch(() => {});
}

// Presses and holds a control past its half second (ui/hold.js): how Stop, Detach, Archive… are taken.
// A press that missed (the control moved or was redrawn between the hover and the press, so it shows
// no `holding`) is let go at once, well before the half second, its click swallowed, and tried again.
// The last try is held through.
export async function hold(page, target) {
  const l = typeof target === 'string' ? page.locator(target) : target;
  for (let i = 1; ; i++) {
    await l.hover();
    const retry = i < 3 && await l.evaluate((el) => el.classList.contains('hold'));
    // (a release where the press missed would click whatever is under it)
    const swallow = (on) => page.evaluate((on) => {
      window.__iroNoClick ||= (ev) => { ev.stopImmediatePropagation(); ev.preventDefault(); };
      if (on) addEventListener('click', window.__iroNoClick, true); else removeEventListener('click', window.__iroNoClick, true);
    }, on).catch(() => {});
    if (retry) await swallow(true);
    await page.mouse.down();
    const t = Date.now();
    if (retry) {
      const landed = await l.evaluate((el) => el.classList.contains('holding'), null, { timeout: 2000 }).catch(() => false);
      // (a check slower than that may have missed a hold that already ran: held through)
      if (!landed && Date.now() - t < 400) {
        await page.mouse.up();
        await swallow(false);
        log('hold: the press missed', String(target), '- again');
        continue;
      }
      await swallow(false);
    }
    // (a press that landed ends by itself at its half second, as holdend says: let go then. One not seen landing, or a
    // control that is not held, is held for 1.2 s as before.)
    const done = await l.evaluate((el) => new Promise((ok) => {
      if (!el.classList.contains('holding')) return ok(false);
      el.addEventListener('holdend', () => ok(true), { once: true });
      setTimeout(() => ok(false), 3000);
    })).catch(() => false);
    if (!done) await wait(1200 - (Date.now() - t));
    await page.mouse.up();
    return;
  }
}

// This checkout's client on `port` (--local), once it answers: { client, token, req, cmd } (clientApi).
// The suite's daemon is stopped first, so the client starts a fresh one; `fresh: false` keeps it (a
// client restarted while its daemon runs on). `env` and `stdio` go to the client's process. `host`: a server
// over ssh instead (--host <host>; see fakeHost); null: neither, the page asks which (the server picker).
export async function startClient(port, { env = cleanEnv(), stdio = 'inherit', fresh = true, host } = {}) {
  // (the old daemon gone first, not merely signalled: a client started meanwhile would reach its socket while it shuts down)
  if (fresh) { const pids = killDaemon(); await until(() => pids.every(ended), 10000, 'the old daemon to exit'); }
  const where = host === undefined ? ['--local'] : host === null ? [] : ['--host', host];
  const client = spawn(process.execPath, [CLIENT, ...where, '--port', String(port)], { env, stdio });
  return { client, ...(await clientApi(port)) };
}

// A browser context for pages of the client. Its fonts are answered here: a page's "load" waits for them, so on
// a slow network every page.goto of a suite could run out of time.
export async function newContext(browser, opts = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 }, ...opts });
  await ctx.route('https://fonts.googleapis.com/**', (route) => route.fulfill({ contentType: 'text/css', body: '' }));
  ctx.on('page', waitsWithoutEval);
  return ctx;
}
// The client's page lets no text be run as script (its Content-Security-Policy), and Playwright's waitForFunction evals
// its predicate in the page. The same wait without that: the predicate goes as part of a function's own text, is looked
// at on every frame in the page as Playwright does, and is asked again when the page was loaded anew under it.
function waitsWithoutEval(page) {
  page.waitForFunction = async (pred, arg, { timeout = 30000 } = {}) => {
    const end = Date.now() + timeout, late = 'the wait ran out of time';
    const look = new Function('[arg, ms, late]', `const pred = ${typeof pred === 'function' ? `(${pred})` : `(() => (${pred}\n))`};
      return new Promise((ok, no) => {
        const end = performance.now() + ms;
        (function look() {
          let v;
          try { v = pred(arg); } catch (e) { return no(e); }
          if (v) ok(v); else if (performance.now() > end) no(new Error(late)); else requestAnimationFrame(look);
        })();
      });`);
    for (;;) {
      // (given up on from here too: a page whose clock a test has stopped has no frames, and its own end never comes)
      let timer;
      const over = new Promise((_, no) => { timer = setTimeout(() => no(new Error(late)), Math.max(0, end - Date.now()) + 1000); });
      try { return await Promise.race([page.evaluateHandle(look, [arg, Math.max(0, end - Date.now()), late]), over]); } catch (e) {
        if (e.message.includes(late) || Date.now() >= end) throw new Error(`page.waitForFunction: Timeout ${timeout}ms exceeded.`);
        if (!/context was destroyed|navigat|Cannot find context/i.test(e.message)) throw e;
        await wait(20);
      } finally { clearTimeout(timer); }
    }
  };
}

// A browser with a page open on the client on `port`, once its connection is up (`connTimeout`; `goto: false`: the
// page not opened yet). Errors on the page go into `pageErrors`; those and the console's errors into `errors`, and so
// does a native confirm or alert: the page draws its own dialogs (ui/dialog.js). `dialog`: how those are answered (answerDialogs).
export async function openPage(port, { viewport = { width: 1400, height: 900 }, dialog = 'accept', clipboard = false, connTimeout = 10000, goto = true } = {}) {
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ executablePath: browserPath() });
  const ctx = await newContext(browser, { locale: 'en-US', viewport, ...(clipboard ? { permissions: ['clipboard-read', 'clipboard-write'] } : {}) });
  const page = await ctx.newPage();
  const errors = [], pageErrors = [];
  page.on('pageerror', (e) => { errors.push(e.message); pageErrors.push(e.message); });
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('dialog', (d) => { errors.push(`native dialog: ${d.message()}`); pageErrors.push(`native dialog: ${d.message()}`); d.dismiss().catch(() => {}); });
  await answerDialogs(page, dialog);
  // What the page showed when a check failed (no screenshots otherwise).
  onFail((n) => page.screenshot({ path: path.join(outDir(), `fail-${path.basename(SUITE, '.mjs')}-${n}.png`) }).catch(() => {}));
  if (!goto) return { browser, page, errors, pageErrors };
  await showPage(page, port, connTimeout);
  return { browser, page, errors, pageErrors };
}
// `page` opened on the client on `port`, once its connection is up.
async function showPage(page, port, connTimeout = 10000) {
  await page.goto(`http://127.0.0.1:${port}/?t=${(await clientApi(port)).token}`); // (the link the client prints; the cookie then has it)
  await page.locator('#conn .dot.up').waitFor({ timeout: connTimeout });
}

// The usual start of a browser suite: a fresh daemon, this checkout's client on `port`, and a page open
// on it (the options of startClient and openPage; what both return). (The browser starts while the client and its
// daemon do, not after: each takes a few tenths of a second.)
export async function startSuite(port, opts = {}) {
  const [api, opened] = await Promise.all([startClient(port, opts), openPage(port, { ...opts, goto: false })]);
  if (opts.goto !== false) await showPage(opened.page, port, opts.connTimeout);
  return { ...api, ...opened };
}

// ---- turns on a page ----
// A finished turn shows its result line in its foot.
const TURN_RESULTS = '.turn-foot .meta.result';

// until(), clicking Allow on each tool call that asks for approval meanwhile.
export function untilAllowing(page, pred, ms, what) {
  return until(async () => {
    const allow = page.locator('.approval .btns button.primary');
    // (then on once it is answered: its buttons go with it)
    const b = await allow.count() && await allow.first().elementHandle({ timeout: 1000 }).catch(() => null);
    if (b) { await b.click().catch(() => {}); await page.waitForFunction((el) => !el.isConnected, b, { timeout: 2000 }).catch(() => {}); }
    return pred();
  }, ms, what);
}

// Waits until the page shows `n` result lines (`results`: which ones count), allowing the tool calls
// that ask meanwhile unless `approve` is false. `each` runs on every poll, to watch the page meanwhile.
// With `what`, running out of time is a failure (as in until).
export function waitResults(page, n, { timeout = 180000, approve = true, results = TURN_RESULTS, each, what } = {}) {
  const done = async () => { if (each) await each(); return (await page.locator(results).count()) >= n; };
  return approve ? untilAllowing(page, done, timeout, what) : until(done, timeout, what);
}

// Sends `text` from the input, as typed: filled in, then Enter.
export async function send(page, text) {
  await page.fill('#input', text);
  await page.press('#input', 'Enter');
}

// Sends `text` from the input and waits for its turn's result: one result line more than before
// (the options of waitResults).
export async function turn(page, text, opts = {}) {
  const before = await page.locator(opts.results || TURN_RESULTS).count();
  await send(page, text);
  return waitResults(page, before + 1, opts);
}

// The page's event stream from the client on `port`, collected as the page does: a reset starts over,
// an event already seen (seq not past the last) is counted in `dupes` and dropped. `msgs` has every
// message; `downs` counts the times the transport went down. Its methods read one session's events
// (`sid`); with `cmd` (clientApi's), ask() sends that session a message and resolves to the answer's text.
export function eventStream(port, token, cmd) {
  const st = { msgs: [], events: [], up: false, resets: 0, downs: 0, dupes: 0, lastSeq: 0 };
  st.of = (sid) => st.events.filter((e) => e.sid === sid);
  st.state = (sid) => st.of(sid).filter((e) => e.kind === 'state').pop()?.state;
  st.closed = (sid) => st.of(sid).some((e) => e.kind === 'closed');
  const evs = (sid, pick) => st.of(sid).filter((e) => e.kind === 'ev' && !e.past && pick(e.ev));
  st.results = (sid) => evs(sid, (ev) => ev.type === 'turn.end');
  st.assistants = (sid) => evs(sid, (ev) => ev.type === 'item' && ev.kind === 'text' && ev.phase === 'end' && !ev.parent); // (not a subagent's)
  st.lastText = (sid) => st.assistants(sid).pop()?.ev.text || '';
  st.claudeId = (sid) => st.of(sid).find((e) => e.nativeSessionId)?.nativeSessionId;
  // Requests to you (of one session, or of all), those settled, and a session's tool steps.
  st.asks = (sid) => (sid ? st.of(sid) : st.events).filter((e) => e.kind === 'ev' && !e.past && e.ev.type === 'ask');
  st.settled = (sid) => (sid ? st.of(sid) : st.events).filter((e) => e.kind === 'ev' && !e.past && e.ev.type === 'ask.done');
  st.tools = (sid, pick = () => true) => evs(sid, (ev) => ev.type === 'item' && ev.kind === 'tool' && pick(ev));
  // A session's errors (their text), and what waits in its queue now.
  st.errors = (sid) => st.of(sid).filter((e) => e.kind === 'error').map((e) => e.text);
  st.queue = (sid) => st.of(sid).filter((e) => e.kind === 'queue').at(-1)?.items || [];
  // The messages: sent here, or read from the conversation it was opened from ({ text, turn }); the turn that answers
  // one (going back is by turn).
  st.userTexts = (sid) => st.of(sid).filter((e) => e.kind === 'user_text' || (e.kind === 'ev' && e.ev.type === 'item' && e.ev.kind === 'user')).map((e) => (e.kind === 'ev' ? { seq: e.seq, text: e.ev.text, turn: e.ev.turn } : e));
  st.turnOf = (sid, u) => u?.turn || st.of(sid).find((e) => e.kind === 'ev' && e.ev.type === 'turn.start' && e.of === u?.uuid)?.ev.turn;
  st.ask = async (sid, text) => {
    const n = st.results(sid).length;
    await cmd({ type: 'send', sid, text });
    await until(() => st.results(sid).length > n, 120000, `answer to "${text.slice(0, 30)}"`);
    return st.lastText(sid);
  };
  st.req = http.get({ host: '127.0.0.1', port, path: '/events?t=' + token }, (r) => {
    let b = '';
    r.on('data', (c) => {
      b += c; let i;
      while ((i = b.indexOf('\n\n')) >= 0) {
        const f = b.slice(0, i); b = b.slice(i + 2);
        if (!f.startsWith('data: ')) continue;
        const m = JSON.parse(f.slice(6));
        st.msgs.push(m);
        if (m.type === 'reset') { st.events = []; st.lastSeq = 0; st.resets++; }
        if (m.type === 'transport') { if (st.up && !m.up) st.downs++; st.up = m.up; }
        if (m.type === 'event') { if (m.seq <= st.lastSeq) st.dupes++; else { st.lastSeq = m.seq; st.events.push(m); } }
      }
    });
  });
  st.req.on('error', () => {});
  return st;
}

// The transcript Claude Code keeps of a session (`id`: its claudeSessionId), '' while there is none.
export function transcript(id) {
  const dir = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
  for (const d of fs.readdirSync(dir)) { const f = path.join(dir, d, `${id}.jsonl`); if (fs.existsSync(f)) return fs.readFileSync(f, 'utf8'); }
  return '';
}

// A connection to a daemon's socket `sock`, in the daemon's line protocol: each message it sends, parsed, goes to `on`.
function daemonSocket(sock, on) {
  const conn = net.connect(sock);
  let buf = '';
  conn.setEncoding('utf8');
  conn.on('data', (d) => {
    buf += d;
    for (let i; (i = buf.indexOf('\n')) >= 0;) {
      let m;
      try { m = JSON.parse(buf.slice(0, i)); } catch {}
      buf = buf.slice(i + 1);
      if (m) on(m);
    }
  });
  return conn;
}

// One command straight to the daemon of state dir `dir`, on its socket (as client.mjs sends its own):
// its reply with the daemon's `hello`, or null if none comes within `ms`. `reach`: said first, as a client says how
// it reaches the daemon (e.g. { remote: true, ssh }: a client over ssh).
export function daemonAsk(dir, cmd, ms = 8000, reach = null) {
  return new Promise((resolve) => {
    let hello = null;
    const end = (v) => { clearTimeout(timer); sock.destroy(); resolve(v); };
    const timer = setTimeout(() => end(null), ms);
    const sock = daemonSocket(path.join(dir, 'daemon.sock'), (m) => {
      if (m.type === 'hello') { hello = m; sock.write((reach ? JSON.stringify({ type: 'reach', ...reach }) + '\n' : '') + JSON.stringify({ ...cmd, id: 1 }) + '\n'); }
      else if (m.type === 'reply' && m.id === 1) end({ hello, ...m });
    });
    sock.on('error', () => end(null));
    sock.on('close', () => end(null)); // (a daemon that exits as it is asked)
  });
}

// Runs now the daemon's pending timers named `name` (server/shared.mjs later): how many ran.
export const fire = async (name, dir = process.env.IRO_DIR) => (await daemonAsk(dir, { type: 'testFire', name }))?.data;
// The same in the client on `port`.
export const fireClient = async (port, name) => (await (await clientApi(port)).cmd({ type: 'testFire', name })).data;
// Moves the daemon's clock on by `ms` (server/shared.mjs clock): how far it is ahead of Date.now() now.
export const moveClock = async (ms, dir = process.env.IRO_DIR) => (await daemonAsk(dir, { type: 'testClock', ms }))?.data;
// The client on `port`, once it has lost its daemon, connects again now (client/connections.mjs), not after its pause.
export const reconnectNow = (port) => until(async () => (await fireClient(port, 'reconnect')) > 0, 10000, 'the client\'s reconnect');
// Lets the fake Claude's turn past its step { gate: name } (test/fakeclaude/claude.mjs), now or once it gets there.
export const openGate = (name) => { const d = path.join(process.env.CLAUDE_CONFIG_DIR, 'gates'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, name), ''); };

// The daemons whose working directory is `dir` (attach starts a suite's daemon in its $IRO_DIR): their pids.
export function daemonPids(dir = process.env.IRO_DIR) {
  let real, pids;
  try { real = fs.realpathSync(dir); } catch { return []; }
  try { pids = execFileSync('pgrep', ['-f', 'server/daemon[.]mjs']).toString().split(/\s+/).filter(Boolean); } catch { return []; }
  if (!pids.length) return [];
  // (one lsof for all of them: every daemon of the other suites running beside this one is among them. It says which
  // pid each cwd is of, and exits 1 for a pid that ended meanwhile, having printed the others.)
  let out = '';
  try { out = execFileSync('lsof', ['-a', '-p', pids.join(','), '-d', 'cwd', '-Fpn'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString(); } catch (e) { out = String(e.stdout || ''); }
  const cwds = new Map([...out.matchAll(/^p(\d+)\n(?:[^pn].*\n)*n(.*)$/gm)].map((m) => [m[1], m[2]]));
  return pids.filter((pid) => {
    const cwd = cwds.get(pid);
    try { return !!cwd && fs.realpathSync(cwd) === real; } catch { return false; }
  });
}

// Stop a suite's daemon: the one whose working directory is its $IRO_DIR. Returns the pids it signalled.
// Never `pkill` every daemon.mjs: that would also kill the daemon you are using, and its sessions.
export function killDaemon(iroDir = process.env.IRO_DIR) {
  const pids = daemonPids(iroDir);
  for (const pid of pids) try { process.kill(Number(pid)); } catch {}
  return pids;
}
// Whether process `pid` (a real one: never 0, which asks about our own process group) has ended.
const ended = (pid) => { try { process.kill(Number(pid), 0); return false; } catch (e) { return e.code === 'ESRCH'; } };

// ---- small helpers the suites share ----

// A fresh scratch folder under the run's output (`files`: { 'rel/path': text } written into it): its real path.
export function workDir(name, files = {}) {
  const dir = path.join(outDir(), name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), text); }
  return fs.realpathSync(dir);
}

// Whether `locator` shows up within `ms` (no failure if not: the check that follows says what was wanted).
// The sidebar's logo as it shows now: while it turns, the frame its frames' sheet is at (ui/logo-motion.js), else the
// logo's own lines. (two looks a moment apart differ while it turns: a turn holds a frame for at most 0.5 s)
export const brandLogo = (page) => page.evaluate(() => {
  const box = document.querySelector('.brand-logo .logo-motion');
  if (!box) return '';
  return box.classList.contains('turning') ? getComputedStyle(box.querySelector('.logo-frames canvas')).transform
    : [...box.querySelectorAll('svg > path')].map((p) => p.getAttribute('d')).join();
});
export const seen = (locator, ms = 5000) => locator.waitFor({ timeout: ms }).then(() => true, () => false);

// Polls `fn` until it returns something truthy, or something `ok(value)` holds for (then that), failing with `what` and
// the last value seen (or what it threw) once `ms` pass. In place of a waitFor(…).catch(() => {}) followed by a check of
// the same thing: a stall then says what it was waiting for instead of costing its timeout in silence.
export async function expectSoon(fn, what, ms = 10000, ok = (v) => v) {
  const end = Date.now() + ms;
  let v, err, good, gap = 10;
  for (;;) {
    try { v = await fn(); err = null; } catch (e) { v = undefined; err = e; }
    try { good = !!ok(v); } catch { good = false; }
    if (good) { check(true, what); return v; }
    if (Date.now() > end) { check(false, `${what} (got ${err ? String(err?.message ?? err).split('\n')[0] : JSON.stringify(v)?.slice(0, 400)})`); return v; }
    await wait(gap); gap = Math.min(100, gap * 1.5); // (as in until)
  }
}

// A slash command (or any line) sent from the input the way it is typed: the completion menu closed first.
export async function command(page, text) {
  await page.fill('#input', text);
  await page.press('#input', 'Escape');
  await page.press('#input', 'Enter');
}

// The page reloaded and connected again; with `title`, that session opened.
export async function reloadPage(page, title) {
  await page.reload();
  await page.locator('#conn .dot.up').waitFor({ timeout: 15000 });
  if (title) await page.locator('.sess', { hasText: title }).first().click();
}

// A draft opened from the + on folder `dir`'s head (shown on hover), as a user starts a new session.
export async function newDraft(page, dir) {
  const head = page.locator(`.folder[data-dir="${dir}"] .folder-head`);
  await head.hover();
  await head.locator('.folder-new').click();
}

// Markdown drawn by the page's own renderer (ui/render.js) into the feed, as element #`id`; `turn`: inside a
// reply's turn, laid out as the feed lays out an answer. (Then `#id` is the rendered Markdown.)
export function showMarkdown(page, id, text, { turn = false } = {}) {
  return page.evaluate(async ([id, text, turn]) => {
    const el = (await import('/ui/render.js')).markdown(text);
    el.id = id;
    if (!turn) return void document.getElementById('feed').append(el);
    const t = document.createElement('div'); t.className = 'turn';
    const body = document.createElement('div'); body.className = 'turn-body'; t.append(body);
    el.classList.add('assistant');
    body.append(el);
    document.getElementById('feed').append(t);
  }, [id, text, turn]);
}

// The page's commands of `types` (a name or a list) handed to `fn(route, body)`, the others sent on as usual;
// resolves to what takes the route away again. (In place of a page.route('**/cmd', …) that parses each body.)
export async function routeCmd(page, types, fn) {
  const want = [types].flat();
  const handler = (route) => {
    let body = {};
    try { body = JSON.parse(route.request().postData() || '{}'); } catch {}
    return want.includes(body.type) ? fn(route, body) : route.fallback();
  };
  await page.route('**/cmd', handler);
  return () => page.unroute('**/cmd', handler);
}

// The event log as a page that opens now gets it from the client on `port`: the events it sends before its status.
export async function logNow(port, token) {
  const st = eventStream(port, token);
  await until(() => st.msgs.some((m) => m.type === 'transport'), 10000, 'the event log of a fresh stream');
  st.req.destroy();
  return st.events;
}

// A daemon of its own in a fresh temp state dir (`env` added to the test's; no idle exit unless set), talked to on
// its socket once that is up: { dir, proc, evs (its events), ask(cmd) → its reply, must(cmd) → the data of one that must
// succeed, close() (stops it, removes dir) }.
export async function tempDaemon(env = {}, prefix = 'iro-d-', seed = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  seed?.(dir);
  const sock = path.join(dir, 'daemon.sock');
  const proc = spawn(process.execPath, [path.join(REPO, 'server', 'daemon.mjs')], { cwd: dir, stdio: 'ignore', env: cleanEnv({ IRO_DIR: dir, IRO_IDLE_HOURS: '0', ...env }) });
  const exited = new Promise((r) => proc.once('exit', r));
  await until(() => fs.existsSync(sock), 10000, `the socket of the daemon in ${dir}`);
  const evs = [], waits = new Map();
  let next = 1;
  const conn = daemonSocket(sock, (m) => {
    if (m.type === 'event') evs.push(m);
    else if (m.type === 'reply') { waits.get(m.id)?.(m); waits.delete(m.id); }
  });
  conn.on('error', () => {});
  const ask = (cmd) => new Promise((resolve) => { const id = next++; waits.set(id, resolve); conn.write(JSON.stringify({ ...cmd, id }) + '\n'); });
  await ask({ type: 'sync', since: 0 });
  const close = async () => {
    conn.end();
    proc.kill();
    await exited;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  };
  return { dir, proc, evs, ask, must: musts(ask), close };
}

// A stand-in ssh host for `--host <name>` (test/fakebin/ssh runs its commands on this machine, as sshd would):
// { home, dir, env }. Its home is a fresh folder of the run (keep `name` short: the sockets in <home>/.iro-coding,
// its daemon's state `dir`, allow ~100 bytes of path); `installed`: IroWell is there (the checkout's attach.mjs).
// (`home`: another folder than one of the run's.) Its login shell ignores -l (a login profile would rebuild PATH without the stubs) and sets `shellEnv` there only
// ('' unsets; IRO_DIR is always unset). `env`: the client's environment for it (`bin` first on PATH, then `extra`).
export function fakeHost(name, { home = path.join(outDir(), name), installed = true, bin = [], shellEnv = {}, extra = {} } = {}) {
  const dir = path.join(home, '.iro-coding'), sh = path.join(outDir(), `${name}-sh`);
  fs.rmSync(home, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  if (installed) fs.symlinkSync(path.join(REPO, 'server', 'attach.mjs'), path.join(dir, 'attach.mjs'));
  const sets = Object.entries({ IRO_DIR: '', ...shellEnv }).map(([k, v]) => (v ? `export ${k}='${String(v).replace(/'/g, `'\\''`)}'` : `unset ${k}`));
  fs.writeFileSync(sh, `#!/bin/sh\n${sets.join('\n')}\nif [ "$1" = "-lc" ]; then shift; exec /bin/sh -c "$@"; fi\nexec /bin/sh "$@"\n`, { mode: 0o755 });
  const env = cleanEnv({ HOME: home, SHELL: sh, PATH: [...bin, path.join(REPO, 'test', 'fakebin'), process.env.PATH].join(path.delimiter), ...extra });
  return { home, dir, env };
}

// The end of a browser suite: no errors on the page, everything closed, the verdict.
export async function endSuite({ browser, client, errors }) {
  if (errors) check(errors.length === 0, 'no console/page errors' + (errors.length ? ': ' + errors.join(' | ') : ''));
  await browser?.close();
  client?.kill('SIGTERM');
  return finish();
}
// Codex for this suite's daemons: the stand-in for its app-server (test/fixtures/codex-app-server.mjs), with its threads
// and its log of what it was asked (wire.jsonl) in <work>/native, its home in <work>/codex-home (`env`: more for the
// environment). { work, state, wire() (the log's rows), dispatched(text) (how many turns began with `text`) }
export function codexFixture(work, env = {}) {
  const state = path.join(work, 'native');
  fs.mkdirSync(state, { recursive: true });
  Object.assign(process.env, { IRO_TEST_CODEX_BIN: path.join(REPO, 'test/fixtures/codex-app-server.mjs'), IRO_TEST_CODEX_STATE: state, CODEX_HOME: path.join(work, 'codex-home'), ...env });
  const wire = () => fs.readFileSync(path.join(state, 'wire.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { work, state, wire, dispatched: (text) => wire().filter((x) => x.method === 'turn/start' && x.params.input[0].text === text).length };
}
// Gemini for this suite's daemons: the stand-in for `agy` and `agy acp` (test/fixtures/gemini-acp-server.mjs).
export function geminiFixture(work, env = {}) {
  const state = path.join(work, 'gemini-native'), home = path.join(work, 'gemini-home'), appData = path.join(home, 'antigravity-cli');
  fs.mkdirSync(state, { recursive: true });
  fs.mkdirSync(appData, { recursive: true });
  Object.assign(process.env, { IRO_TEST_GEMINI_BIN: path.join(REPO, 'test/fixtures/gemini-acp-server.mjs'), IRO_TEST_GEMINI_STATE: state, IRO_TEST_GEMINI_HOME: home, IRO_TEST_GEMINI_APP_DATA: appData, IRO_NO_LOCAL_GEMINI: '1', ...env });
  const wire = () => fs.readFileSync(path.join(state, 'wire.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { work, state, home, appData, wire };
}

// A request of IroWell's guess at the next message (the core's, by an engine's helper agent): a fixture's log of what
// it was asked holds them besides the session's own.
export const isGuess = (x) => !!x.params?.ephemeral || /^This is the end of a session/.test(x.params?.input?.[0]?.text || x.params?.prompt || '');
