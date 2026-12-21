// What an update installs: server/'s code and package*.json, and skills/, as the files are now or as last committed
// (HEAD of this git checkout, for a server on another host); its fingerprint, which a daemon's hello is compared with;
// and the check that its modules parse. Owns the fingerprint last taken and the last commit read; given server/ and
// skills/.
import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { CODE_FILES, filesUnder, isLitter, fingerprint } from '../server/shared.mjs';

export function createRelease({ serverDir: SERVER_DIR, skillsDir: SKILLS_DIR }) {
  // Fingerprint of server/'s code (CODE_FILES) and skills/ as they are now (what an update installs),
  // compared with the one the daemon's hello reports (both: fingerprint, server/shared.mjs). Not taken once
  // at start: after an edit or a pull while this client runs, a server updated to the new files would
  // otherwise look outdated for good.
  let codeSeen = { key: '', code: '' };
  // What a release carries of server/: CODE_FILES, and package*.json (not in the fingerprint: npm rewrites them).
  const RELEASE_OWN = ['package.json', 'package-lock.json', ...CODE_FILES];
  // The files of a release as they are here now, skills/'s after server/'s: [path in the release, path here].
  const releaseFiles = () => [...RELEASE_OWN.map((f) => [f, path.join(SERVER_DIR, f)]), ...(fs.existsSync(SKILLS_DIR) ? filesUnder(SKILLS_DIR).map((f) => [`skills/${f}`, path.join(SKILLS_DIR, f)]) : [])];
  function localCode() {
    try {
      const skills = fs.existsSync(SKILLS_DIR) ? SKILLS_DIR : null;
      const files = [...CODE_FILES.map((f) => path.join(SERVER_DIR, f)), ...(skills ? filesUnder(skills).map((f) => path.join(skills, f)) : [])];
      const key = files.map((f) => { const st = fs.statSync(f); return `${f}:${st.mtimeMs}:${st.size}`; }).join(' ');
      if (key !== codeSeen.key) codeSeen = { key, code: fingerprint(CODE_FILES.map((f) => [f, fs.readFileSync(path.join(SERVER_DIR, f))]), skills) };
    } catch {}
    return codeSeen.code;
  }
  // A server on another host gets the code as last committed (HEAD of this git checkout), not the files as
  // they are now: a change still being made never reaches it by itself. This machine's daemon runs server/
  // itself, so it follows the files. Outside a git checkout, with a skills/ outside it, or with
  // IRO_SHIP_WORKTREE=1 (the tests: they try the code as it is), hosts get the files as they are now too.
  // `head`: { commit, code, files: [[path in the release, contents, mode]] }, or { commit, error } when
  // a file a release needs is not in that commit; read again when HEAD moves.
  const real = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
  const GIT_ROOT = (() => { try { return execFileSync('git', ['-C', SERVER_DIR, 'rev-parse', '--show-toplevel'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { return null; } })();
  const inRepo = (p) => !!GIT_ROOT && !path.relative(GIT_ROOT, real(p)).startsWith('..');
  const shipHead = !!GIT_ROOT && !process.env.IRO_SHIP_WORKTREE && inRepo(SKILLS_DIR);
  let head = null;
  const git = (...args) => new Promise((resolve, reject) => execFile('git', ['-C', GIT_ROOT, ...args], { encoding: 'buffer', maxBuffer: 256 << 20 }, (e, out) => (e ? reject(e) : resolve(out))));
  async function readHead() {
    const commit = String(await git('rev-parse', 'HEAD')).trim();
    if (commit === head?.commit) return;
    const rel = (p) => path.relative(GIT_ROOT, real(p)).split(path.sep).join('/');
    const server = rel(SERVER_DIR), skills = rel(SKILLS_DIR);
    const entries = new Map(String(await git('ls-tree', '-r', '-z', commit, '--', server, skills)).split('\0').filter(Boolean).map((l) => {
      const [meta, p] = l.split('\t');
      const [mode, type, sha] = meta.split(' ');
      return [p, { mode, type, sha }];
    }));
    const read = (e) => git('cat-file', 'blob', e.sha);
    const mode = (e) => (e.mode === '100755' ? 0o755 : 0o644);
    const own = RELEASE_OWN;
    const missing = own.filter((f) => !entries.has(`${server}/${f}`));
    if (missing.length) { head = { commit, error: `server/${missing.join(', server/')} ${missing.length > 1 ? 'are' : 'is'} not committed yet` }; return; }
    const skillFiles = [...entries].filter(([p, e]) => p.startsWith(`${skills}/`) && e.type === 'blob' && e.mode !== '120000' && !isLitter(path.posix.basename(p)))
      .map(([p, e]) => [p.slice(skills.length + 1), e]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const ownData = await Promise.all(own.map((f) => read(entries.get(`${server}/${f}`))));
    const skillData = await Promise.all(skillFiles.map(([, e]) => read(e)));
    const code = fingerprint(CODE_FILES.map((f) => [f, ownData[own.indexOf(f)]]), skillFiles.map(([f], i) => [f, skillData[i]]));
    head = { commit, code, files: [...own.map((f, i) => [f, ownData[i], mode(entries.get(`${server}/${f}`))]), ...skillFiles.map(([f, e], i) => [`skills/${f}`, skillData[i], mode(e)])] };
  }
  // Read once as the client starts, which waits for it (a failure is said; the next look at the code reads it again).
  const loaded = shipHead ? readHead().catch((e) => console.error(`cannot read the last commit of ${GIT_ROOT}: ${e.message}`)) : Promise.resolve();
  // The fingerprint of what an update installs on `c`'s host.
  const shipCode = (c) => (c.local || !shipHead ? localCode() : head?.code || '');
  // The files of the release, put in the folder `dir` (to be sent as they are): from the last commit, or as they are
  // now (see shipHead).
  function writeTo(dir) {
    if (shipHead && (!head || head.error)) throw new Error(head?.error || 'the last commit could not be read');
    for (const [f, from, mode] of shipHead ? head.files : releaseFiles()) {
      fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      if (shipHead) fs.writeFileSync(path.join(dir, f), from, { mode }); // (`from`: its contents)
      else fs.copyFileSync(from, path.join(dir, f)); // (with its mode, as scp did)
    }
  }
  // The modules of server/ in `dir`: one that doesn't parse would make a daemon that dies at start. Checked eight at a
  // time (one by one, the ~50 of them took a second); the first in CODE_FILES's order that doesn't parse is said.
  async function checkParses(dir) {
    const files = CODE_FILES.filter((x) => x.endsWith('.mjs'));
    const why = (f) => new Promise((resolve) => execFile(process.execPath, ['--check', path.join(dir, f)], (e, _out, err) => {
      resolve(!e ? '' : (String(err).split('\n').find((l) => /Error/.test(l)) || e.message).trim());
    }));
    for (let i = 0; i < files.length; i += 8) {
      const said = await Promise.all(files.slice(i, i + 8).map(why));
      const bad = said.findIndex(Boolean);
      if (bad >= 0) throw new Error(`server/${files[i + bad]} does not parse (${said[bad]})`);
    }
  }
  return { loaded, localCode, shipCode, shipHead, readHead, head: () => head, writeTo, checkParses };
}
