// The workplace (irowell:workplace): beside the title, the git worktree and branch the session works in. The
// session sets it with the skill's script (on the fake engine, a command that runs it: workplace.engine.mjs).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { REPO, PORT, onFakes, check, until, startSuite, addFolder, workDir, outDir, endSuite, eventStream, cleanEnv } from '../lib.mjs';
import { rpcOf, blankSession } from './_qc.mjs';

onFakes();

const GIT = workDir('wp-git', { 'a.txt': 'a\n' }), FEAT = path.join(outDir(), 'wp-git-feat');
fs.rmSync(FEAT, { recursive: true, force: true });
const git = (...args) => execFileSync('git', args, { cwd: GIT, stdio: 'pipe' });
git('init', '-q', '-b', 'main');
git('add', '.'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'a');
git('worktree', 'add', '-q', '-b', 'feat', FEAT);
const PLAIN = workDir('wp-plain');

const api = await startSuite(PORT);
const { page } = api;
const rpc = rpcOf(api);
await addFolder(page, GIT);
const work = () => page.evaluate(() => { const el = document.getElementById('sb-work'); return el.hidden ? null : { text: el.textContent, wt: el.querySelector('.wt')?.textContent ?? null, title: el.title }; });
const sid = await blankSession(rpc, GIT, 'in git', page);
await page.waitForFunction(() => !document.getElementById('sb-work').hidden, null, { timeout: 5000 }).catch(() => {});
const home = await work();
check(home?.text === 'main' && home.wt === null && home.title.includes(GIT), `workplace: in a git folder the title shows its branch (${JSON.stringify(home)})`);

// a command in another worktree: the next message tells the session so, once a worktree until the message after it
{
  const T = eventStream(PORT, api.token, rpc);
  const notes = async () => (JSON.parse(await T.ask(sid, 'What were you given?')).notes || []).filter((n) => n.includes('This ran in the git worktree')).length;
  await T.ask(sid, `Look in ${fs.realpathSync(FEAT)} 2 times`);
  const first = await notes();
  await T.ask(sid, `Look in ${fs.realpathSync(FEAT)} 1 time`);
  const again = await notes(), none = await notes();
  check(first === 1 && again === 1 && none === 0, `another worktree is said once with the next message, and again after a later one (${[first, again, none]})`);
  T.req.destroy();
}

// the session says it works in another worktree
await rpc({ type: 'send', sid, text: `workplace set ${JSON.stringify(fs.realpathSync(FEAT))}` });
await page.waitForFunction(() => !!document.querySelector('#sb-work .wt'), null, { timeout: 10000 }).catch(() => {});
const other = await work();
check(other?.wt === 'wp-git-feat' && other.text === 'wp-git-featfeat' && /^Worktree: .*wp-git-feat\nBranch: feat$/.test(other.title), `another worktree: its name, then its branch (${JSON.stringify(other)})`);
const box = await page.evaluate(() => { const t = document.getElementById('title').getBoundingClientRect(), w = document.getElementById('sb-work').getBoundingClientRect(); return { right: w.left >= t.right, mid: Math.abs((t.top + t.bottom) / 2 - (w.top + w.bottom) / 2) }; });
check(box.right && box.mid <= 3, `it sits right of the title, on its line (${JSON.stringify(box)})`);

// the session's script: only the session uses it, and only on a git working tree
check((await rpc({ type: 'workplaceCli', session: 'x', op: 'reset' })).status === 400, 'the page can\'t set it as the session');
// (FAKE_SESSION: as the fake engine names its conversation to the commands it runs; the script sends it to the daemon)
const cli = (...args) => {
  try { return execFileSync(process.execPath, [path.join(REPO, 'skills', 'workplace', 'workplace.mjs'), ...args], { env: cleanEnv({ FAKE_SESSION: '00000000-0000-4000-8000-0000000000bb' }), stdio: 'pipe' }).toString(); }
  catch (e) { return String(e.stdout) + String(e.stderr); }
};
check(/^Not in a git working tree: /.test(cli('set', PLAIN)) && /^No such directory: /.test(cli('set', path.join(PLAIN, 'nowhere'))) && /^Unknown command: go\nusage:/.test(cli('go')),
  'a directory outside git, one that isn\'t there, a command it doesn\'t have: said so');
{
  let out = '';
  try { execFileSync(process.execPath, [path.join(REPO, 'skills', 'workplace', 'workplace.mjs')], { env: cleanEnv(), stdio: 'pipe' }); } catch (e) { out = String(e.stderr); }
  check(/^No session of this IroWell here/.test(out), `run where no engine's session names itself: said so (${out.trim()})`);
}
// not in git: nothing beside the title
const plain = await rpc({ type: 'new', cwd: PLAIN, blank: true });
let st;
await until(async () => (st = await rpc({ type: 'stats', sid: plain.data?.sid })).data, 5000);
check(st.data && st.data.work === null, `a folder outside git shows none (${JSON.stringify(plain)} ${JSON.stringify(st.data?.work)})`);

await endSuite(api);
