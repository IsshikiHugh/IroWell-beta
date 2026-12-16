// The daemon's small helpers, which hold no state (daemon.mjs and its parts, in this folder): its log, its state files,
// paths as the user writes them, a line to a connection, and what a session's row says of it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readJson, writeFileAtomic } from '../shared.mjs';

export const log = (...a) => console.log(new Date().toISOString(), ...a);

// State files are shared with a daemon of the previous version while it hands its sessions over (see
// "rolling updates"), so every write re-reads the file and changes only its own entry.
// (readJson, writeFileAtomic: ../shared.mjs)
export function writeJson(file, value) {
  try { writeFileAtomic(file, JSON.stringify(value)); } catch (e) { log('cannot save', file, e.message); }
}
// Read the file afresh, change it with `fn` (in place, or return the new value), and save it.
// `fn` returning false leaves the file as it was. Returns the value as saved (or as read).
export function updateJson(file, dflt, fn) {
  const v = readJson(file, dflt);
  const r = fn(v);
  if (r === false) return v;
  writeJson(file, r ?? v);
  return r ?? v;
}
// A conversation's file in `dir`, by the engine's id for it (one of another form is no session's).
export const sessionFile = (dir) => (id) => {
  if (typeof id !== 'string' || !/^[\w-]{1,80}$/.test(id)) throw new Error('No such session');
  return path.join(dir, `${id}.json`);
};
export const readPrompt = (file) => { try { return fs.readFileSync(file, 'utf8').trim(); } catch { return ''; } };

// A path as the user writes it: `~` is the home directory, a relative one is in `base` (default home).
export const expandHome = (p) => String(p ?? '').replace(/^~(?=$|\/)/, os.homedir());
export const userPath = (p, base = os.homedir()) => path.resolve(base, expandHome(p));
// "~/x", "x" (relative to home) and "/abs/x" all work.
export function resolveDir(input) {
  const dir = userPath((input || '').trim() || '~');
  try {
    // The real path, as the CLI records it in transcripts: symlinked spellings are the same folder.
    if (fs.statSync(dir).isDirectory()) return fs.realpathSync(dir);
  } catch {}
  return null;
}

export const line = (obj) => JSON.stringify(obj) + '\n';
export function reply(c, obj) { c.write(line(obj)); }

export const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

// The id a session's engine knows its conversation by.
export const nativeOf = (s) => s.nativeSessionId || null;
export const alive = (s) => !!s && !s.closed && s.state !== 'ended'; // its CLI runs here (not detached)

export const procsOf = (s) => [...(s.procs || []), ...(s.units || [])];
// The id a session's processes are known by: its engine's id for its conversation.
export const cidOf = nativeOf;

// A message with quotes, as the page draws it: the text as typed, each quote named in it (<q1>) and the quotes
// themselves ({ label, quote, code }), so the request shows q1 where the engine got the quote's text. Null if it isn't
// one (then the page draws the text the engine got).
export function shownOf(v) {
  if (!v || typeof v.text !== 'string' || v.text.length > 100_000 || !Array.isArray(v.quotes) || !v.quotes.length || v.quotes.length > 50) return null;
  const quotes = v.quotes.filter((q) => q && /^q\d{1,3}$/.test(q.label) && typeof q.quote === 'string' && q.quote.length <= 200_000)
    .map((q) => ({ label: q.label, quote: q.quote, ...(q.code ? { code: true } : {}) }));
  return quotes.length ? { text: v.text, quotes } : null;
}
