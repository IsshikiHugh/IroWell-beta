// What Claude Code's work cost at API rates, read off its transcripts on this machine (~/.claude/projects). Every
// answer in a transcript carries its token counts, priced by Claude's table (./prices.mjs) as it stood at the time of the answer.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import os from 'node:os';
import { PRICES } from './prices.mjs';
import { tokensOf } from './translate.mjs';
import { clock } from '../../shared.mjs';

// What an answer used, as the contract's tokens, and what it cost (null: there is no price for it).
export function answerUse(model, u, at) {
  const tokens = tokensOf(u), c = u.cache_creation;
  const writes = c && { '5m': c.ephemeral_5m_input_tokens || 0, '1h': c.ephemeral_1h_input_tokens || 0 };
  return { tokens, cost: PRICES.cost(model, at, { ...tokens, ...(writes ? { writes } : {}), ...(u.speed === 'fast' ? { mode: 'fast' } : {}) }) };
}

// The transcripts under `root` (~/.claude/projects): <project>/<session id>.jsonl, and with `subagents` also what the
// subagents of each session wrote (<project>/<session id>/subagents/*.jsonl, after the project's own).
export function transcriptFiles(root, { subagents = false } = {}) {
  const out = [];
  let dirs = [];
  try { dirs = fs.readdirSync(root); } catch { return out; }
  for (const d of dirs) {
    let names = [];
    try { names = fs.readdirSync(path.join(root, d)); } catch { continue; }
    const subs = [];
    for (const f of names) {
      if (f.endsWith('.jsonl')) out.push(path.join(root, d, f));
      else if (subagents) {
        const dir = path.join(root, d, f, 'subagents');
        try { for (const x of fs.readdirSync(dir)) if (x.endsWith('.jsonl')) subs.push(path.join(dir, x)); } catch {}
      }
    }
    out.push(...subs);
  }
  return out;
}

// What the answers of one transcript used, as the contract's spend has them ({ at, model, tokens, cost? }), by answer
// in `rows`. An answer is written once per block of its content, with the counts so far: the last line of an id counts.
// Its bytes from `start` to `end` (the whole file without them); resolves to where its last whole line ended. A last
// line with no newline yet (being written) is counted when it reads as an answer, and is before that place: it is read
// again by whoever goes on from there. Lines are looked at as bytes, and only an answer's is made into text: most of
// a transcript is what the tools gave back.
export async function readCost(file, rows, start = 0, end = Infinity) {
  if (end <= start) return start;
  const take = (line) => {
    if (!line.includes('"usage"') || !line.includes('"assistant"')) return;
    let d;
    try { d = JSON.parse(line.toString('utf8')); } catch { return; }
    const m = d.message, t = Date.parse(d.timestamp);
    if (d.type !== 'assistant' || !m?.usage || !t || m.model === '<synthetic>') return;
    const { tokens, cost } = answerUse(m.model, m.usage, t);
    rows.set(m.id || d.uuid, { at: t, model: m.model || '', tokens, ...(cost == null ? {} : { cost }) });
  };
  let rest = [], at = start, whole = start;
  for await (const chunk of fs.createReadStream(file, { start, ...(end === Infinity ? {} : { end: end - 1 }), highWaterMark: 1 << 20 })) {
    let from = 0;
    for (let i; (i = chunk.indexOf(10, from)) >= 0; from = i + 1) {
      take(rest.length ? Buffer.concat([...rest, chunk.subarray(from, i)]) : chunk.subarray(from, i));
      rest = [];
      whole = at + i + 1;
    }
    if (from < chunk.length) rest.push(chunk.subarray(from));
    at += chunk.length;
  }
  if (rest.length) take(Buffer.concat(rest));
  return whole;
}
// The last bytes of `file` before `upTo` (up to 64): what tells that a file that grew is still the one read before.
function tailBefore(file, upTo) {
  const n = Math.min(64, upTo), buf = Buffer.alloc(n);
  let fd;
  try { fd = fs.openSync(file, 'r'); return fs.readSync(fd, buf, 0, n, upTo - n) === n ? buf : null; } catch { return null; } finally { if (fd != null) fs.closeSync(fd); }
}

// The contract's spend: an answer each, from `from` to `to` (`id`: of that conversation alone, its subagents with it). A
// transcript is read again only when it has changed (the client asks for 14 days of them every few minutes), and an
// answer copied into another (a resumed or branched session) counts once.
// One that has grown is read on from where the last reading ended: a transcript only ever gets lines added, and a
// session at work changes its transcript all the time, so each round read every active one whole again, however long
// (87 ms for one of 63 MB with 170 kB more). Read whole again when it is not the file it was: another one in its
// place, not longer, or with other bytes before that place.
const read = new Map(); // path -> { mtimeMs, size, ino, rows, upTo: where its last whole line ended, tail: the bytes before that }
let readPriced = PRICES.version; // (what `read` was priced by: another table, and every transcript is read again)
export async function spendRows(root, { from, to = Date.now(), id }) {
  if (readPriced !== PRICES.version) { read.clear(); readPriced = PRICES.version; }
  const files = transcriptFiles(root, { subagents: true }).flatMap((f) => {
    if (id && !f.includes(`${path.sep}${id}.jsonl`) && !f.includes(`${path.sep}${id}${path.sep}subagents${path.sep}`)) return [];
    try { const st = fs.statSync(f); return st.mtimeMs >= from ? [[f, st]] : []; } catch { return []; }
  });
  const rows = new Map();
  for (const [f, st] of files) {
    let had = read.get(f);
    if (!had || had.mtimeMs !== st.mtimeMs || had.size !== st.size) {
      const on = !!had && had.upTo > 0 && st.ino === had.ino && st.size > had.size && !!had.tail && tailBefore(f, had.upTo)?.equals(had.tail);
      const next = { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino, rows: on ? had.rows : new Map() };
      had = next;
      try {
        next.upTo = await readCost(f, next.rows, on ? read.get(f).upTo : 0, st.size);
        next.tail = tailBefore(f, next.upTo);
        read.set(f, next);
      } catch {} // (what was read, not kept: read again next time, from where the reading before ended)
    }
    for (const [k, row] of had.rows) if (!rows.has(k)) rows.set(k, row);
  }
  if (!id) { const listed = new Set(files.map(([f]) => f)); for (const f of read.keys()) if (!listed.has(f)) read.delete(f); }
  return [...rows.values()].filter((r) => r.at >= from && r.at <= to).sort((a, b) => a.at - b.at);
}

// ---- the plan's limits, with no session to ask ----
// Its windows, from the usage API's answer or a CLI's rate_limits (they name them alike; none: the login has no limits).
export function windowsOf(r) {
  const WEEK = 7 * 24 * 60, win = (id, label, minutes, x) => (x && x.utilization != null ? [{ id, label, minutes, used: x.utilization, ...(x.resets_at ? { resets: Date.parse(x.resets_at) } : {}) }] : []);
  return [...win('five', '5 hours', 300, r?.five_hour), ...win('week', 'Week', WEEK, r?.seven_day), ...win('opus', 'Opus', WEEK, r?.seven_day_opus), ...win('sonnet', 'Sonnet', WEEK, r?.seven_day_sonnet),
    ...win('apps', 'Connected apps', WEEK, r?.seven_day_oauth_apps), ...win('cowork', 'Cowork', WEEK, r?.seven_day_cowork), ...(r?.model_scoped || []).flatMap((m, i) => win(`model${i}`, m.display_name || 'Model', WEEK, m))];
}
// The usage API: the endpoint the terminal's status line uses, with Claude Code's own OAuth token (Linux:
// ~/.claude/.credentials.json; macOS: the Keychain). { windows }; { windows: [], retry } while it asks to wait (a 429's
// Retry-After); null when it can't be asked with that login (none, run out, or refused): the token lives a few hours and
// only a running CLI renews it, so a CLI is asked then. It throws when it refuses otherwise (429 for hours on end, as it
// does): a CLI asks the same API, so that would be a second request for the same refusal.
// (IRO_TEST_USAGE_API: the tests' own usage API, which needs no login.)
const USAGE_API = process.env.IRO_TEST_USAGE_API || 'https://api.anthropic.com/api/oauth/usage';
let retryUntil = 0;
export async function fromApi(dir) {
  if (clock() < retryUntil) return { windows: [], retry: retryUntil };
  let oauth = process.env.IRO_TEST_USAGE_API ? { accessToken: 'test' } : null;
  if (!oauth) try { oauth = JSON.parse(fs.readFileSync(path.join(dir, '.credentials.json'), 'utf8')).claudeAiOauth; } catch {}
  if (!oauth?.accessToken && process.platform === 'darwin' && !process.env.CLAUDE_CONFIG_DIR) {
    try {
      const raw = await new Promise((resolve, reject) => execFile('security', ['find-generic-password', '-a', os.userInfo().username, '-s', 'Claude Code-credentials', '-w'],
        { timeout: 5000 }, (e, out) => (e ? reject(e) : resolve(out))));
      oauth = JSON.parse(raw).claudeAiOauth;
    } catch {}
  }
  if (!oauth?.accessToken || (oauth.expiresAt && oauth.expiresAt < Date.now() + 60e3)) return null;
  const r = await fetch(USAGE_API, {
    headers: { authorization: `Bearer ${oauth.accessToken}`, 'anthropic-beta': 'oauth-2025-04-20', 'content-type': 'application/json' },
    signal: AbortSignal.timeout(8000),
  });
  if (r.ok) return { windows: windowsOf(await r.json()) };
  if (r.status === 401) return null;
  const after = r.status === 429 ? Number(r.headers.get('retry-after')) || 0 : 0;
  if (after > 0) return { windows: [], retry: (retryUntil = clock() + Math.min(after * 1000, 6 * 3600e3)) };
  throw new Error(`the usage API answered ${r.status}`);
}
// The limits from a message: the answer to any carries them (the CLI passes them on as a rate_limit_event: a fraction,
// and the reset in seconds). One message to the smallest model, and the CLI is closed as soon as the numbers are in: this
// spends a little of the plan. (IRO_TEST_USAGE_TURN: what the message brings back in the tests, with no CLI.)
export async function fromMessage(send) {
  const of = (info) => {
    const w = (id, label, minutes, x) => (x && x.utilization != null ? [{ id, label, minutes, used: Math.round(x.utilization * 100), ...(x.resetsAt ? { resets: x.resetsAt * 1000 } : {}) }] : []);
    const list = [...w('five', '5 hours', 300, info?.unifiedWindows?.five_hour), ...w('week', 'Week', 7 * 24 * 60, info?.unifiedWindows?.seven_day)];
    return list.length ? list : null;
  };
  const got = process.env.IRO_TEST_USAGE_TURN ? of(JSON.parse(process.env.IRO_TEST_USAGE_TURN)) : await send(async (q) => {
    for await (const m of q) {
      const got = m.type === 'rate_limit_event' && of(m.rate_limit_info);
      if (got) return got;
      if (m.type === 'result') break;
    }
    return null;
  });
  if (!got) throw new Error('the message brought no limits');
  return got;
}
