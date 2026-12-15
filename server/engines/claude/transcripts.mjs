// Claude Code's transcripts on this machine: ~/.claude/projects/<project>/<session id>.jsonl, one line per entry. What
// the SDK's own readers (listSessions, getSessionMessages) leave out is read here.
import fs from 'node:fs';
import path from 'node:path';
import { CLAUDE_DIR } from './cli.mjs';
import { transcriptFiles } from './usage.mjs';

export const PROJECTS = path.join(CLAUDE_DIR, 'projects');
// Where each transcript lives: session id -> its file.
export function transcriptIndex() {
  const index = new Map();
  for (const f of transcriptFiles(PROJECTS)) index.set(path.basename(f, '.jsonl'), f);
  return index;
}
// `len` bytes of `file` from `pos` on (zeros past its end).
export function readRange(file, pos, len) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, pos);
    return buf;
  } finally { fs.closeSync(fd); }
}

// cwd and entrypoint from the head of a transcript (listSessions() sometimes leaves cwd out).
// entrypoint: "cli" = terminal, "sdk-ts" = IroWell (and other TypeScript SDK apps), "sdk-cli" = `claude -p` runs.
const metaCache = new Map(); // file -> { mtime, meta }
export function transcriptMeta(file) {
  if (!file) return {};
  let st;
  try { st = fs.statSync(file); } catch { return {}; }
  const hit = metaCache.get(file);
  // A transcript only grows at its end: once its head had all three, it always will.
  if (hit && (hit.done || hit.mtime === st.mtimeMs)) return hit.meta;
  // The head, 16 KB first and more only when that lacks something (the History list reads up to 400 of these on the
  // event loop: 256 KB each was ~100 MB of reads).
  let meta, done = false;
  for (let n = 16 << 10; ; n *= 4) {
    const len = Math.min(st.size, n, 256 << 10);
    let text;
    try { text = readRange(file, 0, len).toString('utf8'); } catch { return {}; } // (unreadable: nothing known)
    const str = (key) => {
      const m = new RegExp(`"${key}":"((?:[^"\\\\]|\\\\.)*)"`).exec(text);
      return m ? JSON.parse(`"${m[1]}"`) : undefined;
    };
    meta = { cwd: str('cwd'), entrypoint: str('entrypoint'), hasMessages: /"type":"(user|assistant)"/.test(text) };
    done = !!(meta.cwd && meta.entrypoint && meta.hasMessages);
    if (done || len < n || n >= 256 << 10) break;
  }
  metaCache.set(file, { mtime: st.mtimeMs, meta, done });
  return meta;
}
export const transcriptCwd = (id) => transcriptMeta(transcriptIndex().get(id)).cwd || null;

// What getSessionMessages() leaves out of a transcript's entries (uuid -> { t, origin, turnOrigin }): when each was
// written, and who a user entry came from (the user, a background task, another session, a schedule). A schedule's
// prompt it leaves out altogether: those entries also carry their `content` and `next`, the uuid of the entry after
// them in the conversation (readEvents puts them before that one).
export function transcriptEntries(id) {
  const entries = new Map();
  let text = '';
  try { text = fs.readFileSync(transcriptIndex().get(id) || '', 'utf8'); } catch { return entries; }
  const lines = text.split('\n'), scheduled = new Map();
  for (const l of lines) {
    if (!l.includes('"type":"user"') && !l.includes('"type":"assistant"')) continue;
    try {
      const m = JSON.parse(l);
      if ((m.type !== 'user' && m.type !== 'assistant') || !m.uuid) continue;
      const u = { t: Date.parse(m.timestamp) || null, ...(m.type === 'user' ? { origin: m.origin, turnOrigin: m.turnOrigin } : {}) };
      if (m.type === 'user' && m.turnOrigin === 'scheduled' && !m.isSidechain) { u.uuid = m.uuid; u.content = m.message?.content; scheduled.set(m.uuid, u); }
      entries.set(m.uuid, u);
    } catch {}
  }
  if (scheduled.size) {
    for (const l of lines) {
      const parent = /^\{"parentUuid":"([^"]+)"/.exec(l)?.[1];
      const u = parent && scheduled.get(parent);
      if (!u || u.next) continue;
      try { u.next = JSON.parse(l).uuid; } catch {}
    }
  }
  return entries;
}
// `messages` (getSessionMessages()) with the schedules that fired put back: each before the message that came after
// it, as the user message it was (`users`: transcriptEntries(), which tells readEvents it was a schedule's).
export function withSchedules(messages, users) {
  const ids = new Set(messages.map((m) => m.uuid)), before = new Map();
  for (const [uuid, u] of users) {
    if (!('content' in u) || ids.has(uuid)) continue;
    let next = u.next;
    while (next && !ids.has(next) && users.get(next)?.next) next = users.get(next).next; // (several in a row)
    if (next && ids.has(next)) before.set(next, [...(before.get(next) || []), { type: 'user', uuid, parent_tool_use_id: null, message: { role: 'user', content: u.content } }]);
  }
  return before.size ? messages.flatMap((m) => [...(before.get(m.uuid) || []), m]) : messages;
}
// One user entry of a transcript, as written (null if it isn't there yet). Read from the end: it is recent.
export function transcriptEntry(file, uuid) {
  try {
    const size = fs.statSync(file).size, n = Math.min(size, 1 << 20);
    const l = readRange(file, size - n, n).toString('utf8').split('\n').reverse().find((x) => x.includes(`"uuid":"${uuid}"`) && x.includes('"type":"user"'));
    return l ? JSON.parse(l) : null;
  } catch { return null; }
}
// The newest answer in a session's transcript, read from its end: { t: when, tokens: the context it left }, or null
// when there is none since the conversation was last compacted. `at`: the conversation ends at this assistant message
// (a rewind, a branch): the context is that one's.
export function lastAnswer(id, at) {
  try {
    const file = transcriptIndex().get(id), size = fs.statSync(file).size;
    for (let n = 256 << 10; ; n *= 4) {
      const len = Math.min(n, size), lines = readRange(file, size - len, len).toString('utf8').split('\n');
      if (len < size) lines.shift(); // (cut at its start)
      let t = 0;
      for (const l of lines.reverse()) {
        if (!at && l.includes('"subtype":"compact_boundary"')) return null;
        if (!l.includes('"type":"assistant"') || !l.includes('"usage"')) continue;
        let m;
        try { m = JSON.parse(l); } catch { continue; }
        const u = m.message?.usage;
        if (m.type !== 'assistant' || m.isSidechain || !u || m.message.model === '<synthetic>') continue;
        t ||= Date.parse(m.timestamp) || 0;
        if (at && m.uuid !== at) continue;
        return { t, tokens: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.output_tokens || 0) };
      }
      if (len === size) return null;
    }
  } catch { return null; }
}
