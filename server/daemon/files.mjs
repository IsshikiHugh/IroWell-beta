// File completion and file viewing on this host.
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { readRange } from "../shared.mjs";

export function createFiles(context) {
  // ---- files: @-mention completion and the file viewer ----
  const fileCache = new Map(); // cwd -> { at, files, lower, listing }
  const SKIP_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'venv', '.cache', 'dist', 'build', '.next', '.mypy_cache']);

  // The files of `cwd` for @ completion: { files, lower } (lower-cased copies, made once, not per keystroke).
  // Listed off the event loop (git ls-files on a big repo, or a walk of a big home folder, took seconds
  // during which no session moved). A stale list is answered at once while a fresh one is made.
  function listFiles(cwd) {
    const hit = fileCache.get(cwd);
    if (hit?.files && Date.now() - hit.at < 30000) return hit;
    if (!hit?.listing) {
      const listing = readFiles(cwd).catch(() => []).then((all) => {
        const entry = { at: Date.now(), files: all, lower: all.map((p) => p.toLowerCase()) };
        fileCache.set(cwd, entry);
        return entry;
      });
      fileCache.set(cwd, { ...hit, listing });
    }
    const now = fileCache.get(cwd);
    return now.files ? now : now.listing;
  }
  async function readFiles(cwd) {
    let files;
    try {
      // Bounded: a hung network mount must not leave completion waiting for good.
      const out = await new Promise((resolve, reject) => execFile('git', ['ls-files', '-co', '--exclude-standard'], { cwd, maxBuffer: 64 << 20, timeout: 5000 },
        (e, stdout) => (e ? reject(e) : resolve(stdout))));
      files = out.split('\n').filter(Boolean).slice(0, 50000);
    } catch (e) {
      files = [];
      if (e.killed && e.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') { context.log(`git ls-files in ${cwd} took over 5 s: no @ completion there for now`); return files; }
      const end = Date.now() + 5000;
      const walk = async (dir, rel, depth) => {
        if (depth > 8 || files.length >= 20000 || Date.now() > end) return;
        let ents;
        try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
        for (const e of ents) {
          if (files.length >= 20000) return;
          const r = rel ? `${rel}/${e.name}` : e.name;
          if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) await walk(path.join(dir, e.name), r, depth + 1); }
          else if (e.isFile()) files.push(r);
        }
      };
      // (a readdir that never returns, on a dead mount: completion goes on with what was found)
      await Promise.race([walk(cwd, '', 0), new Promise((r) => setTimeout(r, 6000))]);
      files = files.slice();
    }
    const dirs = new Set();
    for (const f of files) for (let i = f.indexOf('/'); i >= 0; i = f.indexOf('/', i + 1)) dirs.add(f.slice(0, i + 1));
    return [...dirs, ...files];
  }

  // Subsequence match; prefer hits in the file name, then shorter paths.
  function fuzzy({ files: paths, lower }, q, limit = 30) {
    q = q.toLowerCase();
    if (!q) return paths.filter((p) => !p.slice(0, -1).includes('/')).slice(0, limit);
    const scored = [];
    for (let k = 0; k < paths.length; k++) {
      const p = paths[k], lp = lower[k];
      let i = 0, j = 0;
      while (i < lp.length && j < q.length) { if (lp[i] === q[j]) j++; i++; }
      if (j < q.length) continue;
      const base = lp.slice(lp.lastIndexOf('/', lp.length - 2) + 1);
      const score = (base.includes(q) ? 0 : lp.includes(q) ? 1000 : 2000) + p.length;
      scored.push([score, p]);
    }
    return scored.sort((a, b) => a[0] - b[0]).slice(0, limit).map((x) => x[1]);
  }

  // `/abs`, `~/x`, `./x`, `../x`: the entries of that folder, kept in the user's spelling.
  function browse(cwd, q, limit = 50) {
    if (q === '~' || q === '..') q += '/';
    const cut = q.lastIndexOf('/') + 1;
    const head = q.slice(0, cut), name = q.slice(cut).toLowerCase();
    const dir = context.userPath(head, cwd);
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
    const isDir = (e) => e.isDirectory() || (e.isSymbolicLink() && (() => { try { return fs.statSync(path.join(dir, e.name)).isDirectory(); } catch { return false; } })());
    const hits = ents
      .filter((e) => e.name.toLowerCase().startsWith(name) && (name.startsWith('.') || !e.name.startsWith('.')))
      .map((e) => head + e.name + (isDir(e) ? '/' : ''))
      .sort((a, b) => b.endsWith('/') - a.endsWith('/') || a.localeCompare(b));
    return hits.slice(0, limit);
  }

  const MAX_VIEW = 1 << 20;

  // A path from the conversation: `~` is the home directory, a relative one is in the session's directory.
  const sessionPath = (sid, p) => context.userPath(p, context.sessions.get(sid)?.cwd);

  function readForView(file) {
    const st = fs.statSync(file);
    if (!st.isFile()) throw new Error('Not a file');
    const buf = readRange(file, 0, Math.min(st.size, MAX_VIEW));
    if (buf.subarray(0, 8000).includes(0)) return { path: file, size: st.size, binary: true };
    return { path: file, size: st.size, text: buf.toString('utf8'), truncated: st.size > MAX_VIEW };
  }

  return {
    browse,
    fuzzy,
    listFiles,
    readForView,
    get sessionPath() { return sessionPath; }
  };
}
