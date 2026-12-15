// What Claude Code's work cost at API rates, read off its transcripts on this machine (~/.claude/projects). Every
// answer in a transcript carries its token counts, priced by Claude's table (./prices.mjs) as it stood at the time of the answer.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { execFile } from 'node:child_process';
import os from 'node:os';
import { PRICES } from './prices.mjs';
import { tokensOf } from './translate.mjs';

export const PRICES_VERSION = PRICES.version;
// What an answer used, as the contract's tokens (no thinking: a transcript doesn't count it apart from the output), and
// what it cost (null: there is no price for it).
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
export async function readCost(file, rows) {
  for await (const l of readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity })) {
    if (!l.includes('"usage"') || !l.includes('"assistant"')) continue;
    let d;
    try { d = JSON.parse(l); } catch { continue; }
    const m = d.message, t = Date.parse(d.timestamp);
    if (d.type !== 'assistant' || !m?.usage || !t || m.model === '<synthetic>') continue;
    const { tokens, cost } = answerUse(m.model, m.usage, t);
    rows.set(m.id || d.uuid, { at: t, model: m.model || '', tokens, ...(cost == null ? {} : { cost }) });
  }
}

// The contract's spend: an answer each, from `from` to `to` (`id`: of that conversation alone, its subagents with it). A
// transcript is read again only when it has changed (the client asks for 14 days of them every few minutes), and an
// answer copied into another (a resumed or branched session) counts once.
const read = new Map(); // path -> { mtimeMs, size, rows }
export async function spendRows(root, { from, to = Date.now(), id }) {
  const files = transcriptFiles(root, { subagents: true }).flatMap((f) => {
    if (id && !f.includes(`${path.sep}${id}.jsonl`) && !f.includes(`${path.sep}${id}${path.sep}subagents${path.sep}`)) return [];
    try { const st = fs.statSync(f); return st.mtimeMs >= from ? [[f, st]] : []; } catch { return []; }
  });
  const rows = new Map();
  for (const [f, st] of files) {
    let had = read.get(f);
    if (!had || had.mtimeMs !== st.mtimeMs || had.size !== st.size) {
      had = { mtimeMs: st.mtimeMs, size: st.size, rows: new Map() };
      try { await readCost(f, had.rows); read.set(f, had); } catch {} // (what was read, not kept: read again next time)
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
  if (Date.now() < retryUntil) return { windows: [], retry: retryUntil };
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
  if (after > 0) return { windows: [], retry: (retryUntil = Date.now() + Math.min(after * 1000, 6 * 3600e3)) };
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
