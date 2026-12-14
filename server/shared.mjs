// What server/daemon.mjs and client/main.mjs both need and must do alike: the fingerprint that tells
// an outdated server, reading a stream line by line, and the plan-usage math. A release carries it.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

// The code of server/ a release carries (package*.json: npm rewrites them)
export const CODE_FILES = ['daemon.mjs', 'attach.mjs', 'install.sh', 'shared.mjs', 'slack.mjs', 'forward.mjs', 'machine.mjs', 'claude.mjs', 'codex.mjs', 'codex-rpc.mjs', 'codex-usage.mjs', 'codex-runtime.json', 'usage.mjs',
  'core/index.mjs', 'engines/contract.mjs', 'engines/order.mjs', 'engines/registry.mjs'];

// IroWell's state folder (~/.iro-coding), made and kept private: only this user enters it. It holds what no
// one else may read (pasted images, logs of tool inputs, side questions) or change (the releases and the socket
// a client runs and talks to as this user). A folder made with a loose umask (a shared server's 022 or 002)
// is closed on the next start. (attach.mjs does the same on its own: it runs without the rest of server/.)
export function privateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if ((fs.statSync(dir).mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
}

// How long the user has to allow a session's read of another server (client/main.mjs allowPeer), and how long a
// brief that is shown to them may be. (The asking session's Bash call waits 10 minutes in all: this, then the
// reader's 8 minutes.)
export const PEER_ALLOW_MS = 90e3;
// A conversation gone cold: idle this long and with this much context, the next message has all of it written to the
// API's cache again, and the page asks first.
export const COLD_MS = 3600e3, COLD_TOKENS = 100_000;
// The paths a Read, Grep or Glob call names: each is checked (some Claude Codes read a Grep's `file_path` as its `path`).
export const toolPaths = (input) => ['file_path', 'path'].filter((k) => input?.[k] != null && input[k] !== '').map((k) => String(input[k]));
// A path by its real path: links followed (one not there yet: by the real path of its nearest folder that is).
export function realOrNearest(p) {
  for (let at = p, rest = ''; ;) {
    try { return path.join(fs.realpathSync(at), rest); } catch {}
    const up = path.dirname(at);
    if (up === at) return p;
    rest = path.join(path.basename(at), rest);
    at = up;
  }
}
// Text from elsewhere, put in a user message to Claude: an @ that starts a word gets a zero-width space after it,
// so Claude Code reads no `@path` in it as a file to attach (it does so before any permission check).
export const noMentions = (text) => String(text).replace(/(^|\s)@/g, '$1@\u200b');
// Whether path `a` is `b` or inside it.
export const within = (a, b) => a === b || a.startsWith(b.endsWith(path.sep) ? b : b + path.sep);

// What an editor or the OS leaves in a folder (Finder's .DS_Store, vim's swap files, emacs' backups and
// locks, a half-written file): not part of skills/, so a fingerprint doesn't change with it.
const LITTER = /^(\.DS_Store|.*\.sw[po]|.*~|#.*#|\.#.*|.*\.tmp)$/;
export const isLitter = (name) => LITTER.test(name);
// Every regular file under `dir`, as paths relative to it (with /, on Windows too), sorted.
export function filesUnder(dir, rel = '') {
  return fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((e) => {
    const f = rel ? `${rel}/${e.name}` : e.name;
    return e.isDirectory() ? filesUnder(dir, f) : e.isFile() && !LITTER.test(e.name) ? [f] : [];
  }).sort();
}

// The fingerprint of a server: `code`, [[name, contents], …] of CODE_FILES in that order, and skills/:
// the files of the folder `skills` as they are now, or [[path, contents], …] sorted by path (null: none).
// 12 hex characters.
export function fingerprint(code, skills) {
  const h = createHash('sha1');
  for (const [name, data] of code) h.update(name + '\0').update(data);
  const list = typeof skills === 'string' ? filesUnder(skills).map((f) => [f, fs.readFileSync(path.join(skills, f))]) : skills || [];
  for (const [f, data] of list) h.update(`skills/${f}\0`).update(data);
  return h.digest('hex').slice(0, 12);
}

// A 'data' listener that calls `fn` with each complete, non-empty line.
// Only the new chunk is searched: a 48 MB message (pasted images) arrives in ~750 chunks, and
// rescanning the whole buffer each time would stall the event loop for seconds.
// `part`: called after each chunk with how much of a line still unfinished has arrived.
export function lines(fn, part) {
  let buf = '';
  return (chunk) => {
    let from = 0, i;
    while ((i = chunk.indexOf('\n', from)) >= 0) {
      const l = (buf + chunk.slice(from, i)).trim();
      buf = '';
      from = i + 1;
      if (l) fn(l);
    }
    buf += chunk.slice(from);
    part?.(buf.length);
  };
}

// ---- plan usage: a reading is { pct, resets, minutes? } of one limit (the short one, 5 hours, or the long one, a week) ----
// A limit's reading as it may be kept, or null: a level of 0 or more, a reset that is a date or none, and how long its
// window is when that is not the usual 5 hours or week.
export const reading = (w) => (w && typeof w.pct === 'number' && w.pct >= 0 && (w.resets == null || !Number.isNaN(Date.parse(w.resets))) ? { pct: w.pct, resets: w.resets ?? null, ...(w.minutes > 0 ? { minutes: w.minutes } : {}) } : null);
// An older reading: from an earlier window, or lower within the same one (the level only rises).
export function olderReading(cur, prev) {
  if (cur?.pct == null || prev?.pct == null || !cur.resets || !prev.resets) return false;
  const d = new Date(cur.resets) - new Date(prev.resets);
  return d < -2 * 60 * 1000 || (Math.abs(d) < 2 * 60 * 1000 && cur.pct < prev.pct);
}
// Estimate for the rest of the weekly cycle, from `samples` ({ t, five, week }, oldest first): the line
// through the level now and the level 24 hours before (read between the two samples around that moment;
// the window's first sample when the window is younger than that), carried on to its reset. The UI draws
// it dashed, and backwards as well.
export function weekForecast(samples) {
  const xs = samples.filter((x) => x.week?.pct != null && x.week.resets);
  const last = xs[xs.length - 1];
  if (!last) return { week: null };
  const resets = new Date(last.week.resets).getTime();
  const win = xs.filter((x) => Math.abs(new Date(x.week.resets) - resets) < 2 * 60e3);
  const ago = last.t - 24 * 3600e3;
  const after = win.findIndex((x) => x.t > ago);
  const before = after > 0 ? win[after - 1] : null;
  const from = before ? { t: ago, pct: before.week.pct + ((win[after].week.pct - before.week.pct) * (ago - before.t)) / (win[after].t - before.t) } : { t: win[0].t, pct: win[0].week.pct };
  const slope = last.t - from.t >= 3600e3 ? Math.max(0, (last.week.pct - from.pct) / (last.t - from.t)) : 0; // percent per millisecond
  const pct = last.week.pct;
  const hitAt = pct >= 100 ? last.t : slope > 0 ? Math.round(last.t + (100 - pct) / slope) : null;
  const atReset = Math.min(100, pct + slope * Math.max(0, resets - last.t));
  return { week: { t: last.t, pct, resets: last.week.resets, slopePerHour: slope * 3600e3, hitAt: hitAt && hitAt <= resets ? hitAt : null, atReset } };
}

// (`reports`: what started the turn when that was no message of yours, but something that ended: server/codex.mjs, withNotes)
export function codexTurnItems(items = [], { outputs = true } = {}) {
  const prompt = [], replies = [], tools = [], reports = [];
  for (const item of items) {
    if (item.notes) reports.push(...item.notes.map(note => note.title || ''));
    else if (item.type === 'userMessage') {
      prompt.push(...item.content.map(part => part.type === 'text' ? part.text : ['image', 'localImage'].includes(part.type) ? '[image]' : ''));
    } else if (item.type === 'agentMessage' && item.text?.trim()) {
      replies.push({ text: item.text, phase: item.phase });
    } else if (item.type === 'commandExecution') {
      tools.push({ name: 'Bash', input: { command: item.command }, ...(outputs && { result: { text: item.aggregatedOutput || '' } }) });
    } else if (item.type === 'fileChange') {
      for (const change of item.changes || []) tools.push({ name: 'Edit', input: { file_path: change.path }, ...(outputs && { result: { text: change.diff || '' } }) });
    } else if (item.type === 'mcpToolCall' || item.type === 'dynamicToolCall') {
      tools.push({ name: item.tool, input: item.arguments || {} });
    } else if (item.type === 'contextCompaction') prompt.push('/compact');
  }
  const last = replies.findLast(reply => reply.phase === 'final_answer') || replies.at(-1);
  return { prompt: prompt.join('\n'), text: last?.text || '', replies, tools, reports };
}

export const sessionIdOf = e => e.engine === 'codex' ? e.nativeSessionId : e.claudeSessionId;
export const isTurnEnd = e => e.kind === 'codex_turn' || (e.kind === 'msg' && e.msg.type === 'result');
export const turnStatus = e => e.kind === 'codex_turn' ? (e.turn.status === 'completed' ? 'success' : e.turn.status) : e.msg.subtype;

export function conversationEvent(e) {
  if (e.kind === 'codex_approval_done') return { ...e, kind: 'approval_done', cancelled: e.cancelled ?? true };
  if (e.kind !== 'codex_approval') return e;
  const { method, params } = e;
  if (method === 'mcpServer/elicitation/request' || params.questions?.some(q => q.isSecret)) return null;
  const tool = method === 'item/tool/requestUserInput' ? 'AskUserQuestion'
    : method === 'item/commandExecution/requestApproval' ? 'Bash'
    : method === 'item/fileChange/requestApproval' ? 'Edit' : 'Permissions';
  return { ...e, kind: 'approval', tool, input: params, reason: params.reason, title: params.title,
    description: params.reason || (tool === 'Permissions' ? JSON.stringify(params.permissions) : undefined) };
}
// The slash commands that change a session wait in the same queue as its messages.
export function queuedSessionCommand(text) {
  const match = /^\/(clear|detach|branch)(?:\s+([\s\S]*))?$/.exec(String(text || '').trim());
  return match ? { name: match[1], args: match[2] || '' } : null;
}
