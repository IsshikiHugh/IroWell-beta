// ---- folders in the sidebar ----
// The directories the UI lists. Removing one unregisters it here and detaches its live sessions; its
// sessions and each engine's record of them stay on disk, so adding the folder back brings its history back too.
// This owns folders.json, and answers the folder picker. Given: the core (the conversations here) and its table of
// sessions, partial (the pages), and for removing a folder: liveOwn() (the live sessions of this daemon), the sessions
// still on a retiring daemon (remote), someEvent(test) (the event log) and close (the core's command).
import fs from 'node:fs';
import path from 'node:path';
import { readJson } from '../shared.mjs';
import { resolveDir, updateJson } from './util.mjs';

export function createFolders({ DIR, core, sessions, partial, liveOwn, remote, someEvent, close }) {
  const FOLDERS_FILE = path.join(DIR, 'folders.json');
  const folderList = (v) => (Array.isArray(v) ? v : null); // (a folders.json of another shape: none yet)
  let folders = folderList(readJson(FOLDERS_FILE, null));
  function changeFolders(fn) {
    let changed = false;
    folders = folderList(updateJson(FOLDERS_FILE, folders, (all) => { const r = fn(folderList(all) ?? []); changed = r !== false; return r; })) ?? [];
    if (changed) partial('', { op: 'folders', folders });
  }
  const addFolder = (dir) => changeFolders((all) => !all.includes(dir) && [...all, dir]);
  // Directories of recent sessions on this host, newest first (for the folder picker, and the first start).
  async function recentDirs(limit = 20) {
    const seen = new Set();
    for (const x of await core.conversations({ limit: 300 })) { // (every engine's, the newest first)
      const d = x.cwd;
      if (!d || seen.has(d) || !resolveDir(d)) continue;
      seen.add(d);
      if (seen.size >= limit) break;
    }
    return [...seen];
  }

  const handlers = {
    // The sidebar's folders. The first time, they are the directories of recent sessions from this UI.
    async folders() {
      folders = folderList(readJson(FOLDERS_FILE, folders)); // (the other daemon may have changed them during an update)
      if (!folders) {
        const first = [...new Set([...sessions.values()].map((s) => s.cwd))];
        for (const d of await recentDirs(8).catch(() => [])) if (!first.includes(d)) first.push(d);
        changeFolders((all) => [...new Set([...first, ...all])]); // (one a session begun meanwhile has added stays)
      }
      return folders;
    },
    addFolder(c, { path: p }) {
      const dir = resolveDir(p);
      if (!dir) throw new Error(`Not a directory on this host: ${p}`);
      addFolder(dir);
      return { path: dir, folders };
    },
    // Its live sessions are detached: nothing keeps running where the sidebar can't show it.
    async removeFolder(c, { path: p }) {
      const own = liveOwn().filter((s) => s.cwd === p).map((s) => s.id);
      // (One still on the previous daemon is known here by its events only.)
      const there = [...remote()].filter(([sid]) => someEvent((e) => e.sid === sid && e.kind === 'created' && e.cwd === p));
      const theirs = there.filter(([, r]) => !r.closed).map(([sid]) => sid);
      await Promise.all(own.map(sid => close(c, { sid })));
      await Promise.all(theirs.map(async sid => { const r = await remote().get(sid).link.request({ type: 'close', sid }); if (r.error) throw new Error(r.error); }));
      changeFolders((all) => all.filter((d) => d !== p));
      return { folders };
    },
    // Subdirectories of a directory, for the folder picker.
    ls(c, { path: p }) {
      const dir = resolveDir(p);
      if (!dir) throw new Error(`Not a directory on this host: ${p}`);
      let dirs = [];
      try {
        dirs = fs.readdirSync(dir, { withFileTypes: true })
          .filter((e) => e.isDirectory() || (e.isSymbolicLink() && resolveDir(path.join(dir, e.name))))
          .map((e) => e.name).sort((a, b) => a.localeCompare(b)).slice(0, 2000);
      } catch (e) { throw new Error(`Cannot list ${dir}: ${e.code || e.message}`); }
      return { path: dir, dirs };
    },
    recentDirs() { return recentDirs(20); },
  };

  return { add: addFolder, handlers };
}
