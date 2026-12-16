// Select and report the worktree that a conversation works in.
import path from "node:path";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import { readJson } from "../shared.mjs";

export function createWorkplace(context) {
  const { scriptSession, writeJson } = context;

  // ---- where a session works: the git worktree and branch shown beside its title ----
  // The folder the session started in, until the session says otherwise through the irowell:workplace skill
  // (skills/workplace/workplace.mjs → `workplaceCli`), kept per conversation (workplace/<id>.json) like a
  // progress list. The branch is always read from git, so a checkout shows without the session saying so.
  // What keeps it current is a note with the next message (workplaceNote): a file written, or a command run, in
  // another worktree than the one shown makes the session be asked whether it works there now, once per worktree
  // and message.
  const WORKPLACE_DIR = path.join(context.DIR, 'workplace');
  const WORKPLACE_SCRIPT = context.SKILLS_DIR && path.join(context.SKILLS_DIR, 'workplace', 'workplace.mjs');
  const workplaceFile = context.lists.sessionFile(WORKPLACE_DIR);
  const gitCache = new Map(); // dir -> { at, place }
  // The git working tree `dir` is in: { root, branch } (branch: the short commit when detached), or null.
  // Asked again after 15 s off the event loop (the status line asks after every turn and on every poll, and a
  // git on a slow disk or a network mount held up every session meanwhile): the last answer stands until then.
  // Only a folder's first ask waits for git.
  function gitPlace(dir) {
    const hit = gitCache.get(dir);
    if (hit && (Date.now() - hit.at < 15000 || hit.asking)) return hit.place;
    if (hit) {
      hit.asking = true;
      const git = (...args) => new Promise((ok, no) => execFile('git', args, { cwd: dir, timeout: 3000 }, (e, out) => (e ? no(e) : ok(String(out).trim()))));
      (async () => {
        let place = null;
        try {
          const root = await git('rev-parse', '--show-toplevel');
          let branch = await git('branch', '--show-current');
          if (!branch) try { branch = await git('rev-parse', '--short', 'HEAD'); } catch {}
          place = { root: await fs.promises.realpath(root), branch: branch || null };
        } catch {}
        gitCache.set(dir, { at: Date.now(), place });
      })();
      return hit.place;
    }
    const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).toString().trim();
    let place = null;
    try {
      const root = git('rev-parse', '--show-toplevel');
      let branch = git('branch', '--show-current');
      if (!branch) try { branch = git('rev-parse', '--short', 'HEAD'); } catch {}
      place = { root: fs.realpathSync(root), branch: branch || null };
    } catch {}
    gitCache.set(dir, { at: Date.now(), place });
    return place;
  }
  // What the title shows: { root, branch, other (not the session folder's own checkout), set (by the session) }.
  function workplace(s) {
    let set = null;
    const id = context.nativeOf(s);
    try { set = id && readJson(workplaceFile(id), null); } catch {}
    const at = (set && fs.existsSync(set.dir) && gitPlace(set.dir)) || gitPlace(s.cwd);
    if (!at) return null;
    return { ...at, other: at.root !== gitPlace(s.cwd)?.root, set: !!set && at.root === set.dir };
  }
  // A tool that ended (its contract item, e): where it ran, when that is another worktree than the one shown, as a note that
  // goes with the session's next message (toolRan); '' when it ran where the session is shown working. A command ran where
  // its shell is now, an edit in the folder of each file.
  function workplaceNote(s, e) {
    try {
      if (!WORKPLACE_SCRIPT || e.parent) return ''; // (a subagent's own work, e.g. in a worktree of its own)
      // a checkout, a new worktree: the branch beside the title follows at once (the page asks again for the branch)
      if (e.tool === 'command' && /\bgit\b.*\b(checkout|switch|worktree)\b/.test(e.command || '')) gitCache.clear();
      const dirs = e.tool === 'command' ? [e.cwd || s.cwd] : e.tool === 'edit' ? (e.files || []).map((f) => path.dirname(path.resolve(s.cwd, f.path))) : [];
      const notes = [];
      for (const dir of dirs) {
        const at = dir && fs.existsSync(dir) && gitPlace(dir);
        const shown = at && workplace(s);
        if (!at || !shown || at.root === shown.root) continue;
        s.workplaceAsked ||= new Set();
        if (s.workplaceAsked.has(at.root)) continue;
        s.workplaceAsked.add(at.root);
        notes.push(`This ran in the git worktree ${at.root}${at.branch ? ` (branch ${at.branch})` : ''}, but the user's screen shows this session working in ${shown.root}${shown.branch ? ` (branch ${shown.branch})` : ''} (the irowell:workplace skill). `
          + `If this session now mainly works there, run: node ${WORKPLACE_SCRIPT} set ${at.root}\nIf it was a one-off, carry on.`);
      }
      return notes.join('\n\n');
    } catch (e) {
      context.log(`[${s.id}] workplace`, e.message);
      return '';
    }
  }
  const workplaceText = (w) => (w ? `The title shows: ${w.root}${w.branch ? ` · branch ${w.branch}` : ''}${w.set ? '' : ' (the folder this session started in)'}` : 'Not in a git working tree: the title shows no worktree or branch.');
  Object.assign(context.handlers, {
    // The session's own script: `show`, `set` (a directory in the worktree it works in now), `reset`.
    workplaceCli(c, { env, op, dir }) {
      const session = scriptSession(env);
      const file = workplaceFile(session);
      // (the live copy first: a detached one stays listed, before the copy its reattach made)
      const same = (x) => context.nativeOf(x) === session;
      const s = [...context.sessions.values()].find((x) => same(x) && context.alive(x)) ?? [...context.sessions.values()].find(same);
      if (op === 'set') {
        if (typeof dir !== 'string' || !fs.existsSync(dir)) throw new Error(`No such directory: ${dir}`);
        gitCache.clear();
        const at = gitPlace(dir);
        if (!at) throw new Error(`Not in a git working tree: ${dir}`);
        fs.mkdirSync(WORKPLACE_DIR, { recursive: true });
        writeJson(file, { dir: at.root, at: Date.now() });
      } else if (op === 'reset') fs.rmSync(file, { force: true });
      else if (op !== 'show') throw new Error(`Unknown command: ${op}`);
      if (!s) return { text: op === 'show' ? 'This session is not one of this IroWell daemon\'s.' : 'Saved.' };
      s.workplaceAsked?.clear();
      return { text: workplaceText(workplace(s)) };
    },
  });

  return {
    workplace,
    workplaceNote
  };
}
