// What Claude Code's work cost at API rates, read off its transcripts on this machine (~/.claude/projects).
// Every answer in a transcript carries its token counts, priced by the table below as it stood at the time of the
// answer. $ per million tokens, from https://platform.claude.com/docs/en/about-claude/pricing (checked 2026-10-17; the
// update-prices skill in .claude/skills keeps it current). A row: the model ids it covers (a pattern), input, output,
// cache read; `long`: the prices of a request whose prompt (input, cache read and cache write together) is over `over`
// tokens; `since`: when the prices took effect (UTC).
// An answer takes the first row that covers its model and had taken effect by then; a row with no `since` has always
// held. So a new price goes in as a row above the old one, its `since` the day it took effect or, when that isn't known,
// the day it was put in here (the work before keeps the old price); a wrong price is mended where it stands, which
// reprices the work before too.
// A cache write costs 1.25× the input price (kept 5 minutes) or 2× (kept an hour), fast mode twice the lot.
// A model no row covers costs nothing here: its tokens are counted as unpriced. (IRO_TEST_PRICES: the tests' own table, as JSON.)
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { createHash } from 'node:crypto';

export const PRICE_ROWS = process.env.IRO_TEST_PRICES ? JSON.parse(process.env.IRO_TEST_PRICES) : [
  { model: 'fable-5-1|mythos-5-1', input: 10, output: 50, read: 0.25 },
  { model: 'fable|mythos', input: 10, output: 50, read: 1 },
  { model: 'opus-5-5', input: 4, output: 20, read: 0.2 },
  { model: 'opus-(5|4-[5-8])', input: 5, output: 25, read: 0.5 },
  { model: 'opus', input: 15, output: 75, read: 1.5 },
  { model: 'sonnet-5-5', input: 2, output: 10, read: 0.1 },
  { model: 'sonnet-5', input: 2, output: 10, read: 0.2 },
  { model: 'sonnet', input: 3, output: 15, read: 0.3 },
  { model: 'haiku-5-5', input: 0.1, output: 0.5, read: 0.01, long: { over: 100000, input: 0.5, output: 2.5, read: 0.05 } },
  { model: 'haiku-4-5', input: 1, output: 5, read: 0.1 },
  { model: 'haiku', input: 0.8, output: 4, read: 0.08 },
];
const PRICES = PRICE_ROWS.map((r) => ({ ...r, re: new RegExp(r.model), from: r.since ? Date.parse(r.since) : -Infinity }));
// Which table priced the totals: the client takes a machine's totals as they are, lower ones too, when this changes.
export const PRICES_VERSION = createHash('sha1').update(JSON.stringify(PRICE_ROWS)).digest('hex').slice(0, 12);
export function answerCost(model, u, t) {
  const p = u && PRICES.find((r) => r.re.test(model || '') && r.from <= t);
  if (!p) return null;
  const w = u.cache_creation, written = u.cache_creation_input_tokens || 0;
  const hour = w ? w.ephemeral_1h_input_tokens || 0 : 0, five = w ? w.ephemeral_5m_input_tokens || 0 : written;
  const input = u.input_tokens || 0, read = u.cache_read_input_tokens || 0;
  const r = p.long && input + read + Math.max(written, five + hour) > p.long.over ? p.long : p;
  const usd = (input * r.input + (u.output_tokens || 0) * r.output + read * r.read + five * r.input * 1.25 + hour * r.input * 2) / 1e6;
  return u.speed === 'fast' ? usd * 2 : usd;
}
// An answer's tokens as [input, cache, output]: the input not cached, the cache read and written, the output.
export function answerTokens(u) {
  const w = u?.cache_creation, written = Math.max(u?.cache_creation_input_tokens || 0, w ? (w.ephemeral_5m_input_tokens || 0) + (w.ephemeral_1h_input_tokens || 0) : 0);
  return [u?.input_tokens || 0, (u?.cache_read_input_tokens || 0) + written, u?.output_tokens || 0];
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

// What the answers of one transcript used (see tally, ../../usage.mjs): by answer, [t, usd, input, cache, output,
// unpriced]. An answer is written once per block of its content, with the counts so far: the last line of an id counts.
// `model`: each answer's model, kept beside the rows when asked for.
export async function readCost(file, rows, models) {
  for await (const l of readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity })) {
    if (!l.includes('"usage"') || !l.includes('"assistant"')) continue;
    let d;
    try { d = JSON.parse(l); } catch { continue; }
    const m = d.message, t = Date.parse(d.timestamp);
    if (d.type !== 'assistant' || !m?.usage || !t || m.model === '<synthetic>') continue;
    const usd = answerCost(m.model, m.usage, t), tok = answerTokens(m.usage);
    rows.set(m.id || d.uuid, [t, usd || 0, ...tok, usd === null ? tok[0] + tok[1] + tok[2] : 0]);
    models?.set(m.id || d.uuid, { model: m.model, usage: m.usage, usd });
  }
}

// The contract's spend: an answer each, from `from` to `to` (`id`: of that conversation alone, its subagents with it).
export async function spendRows(root, { from, to = Date.now(), id }) {
  const files = transcriptFiles(root, { subagents: true }).filter((f) => {
    if (id && !f.includes(`${path.sep}${id}.jsonl`) && !f.includes(`${path.sep}${id}${path.sep}subagents${path.sep}`)) return false;
    try { return fs.statSync(f).mtimeMs >= from; } catch { return false; }
  });
  const rows = new Map(), models = new Map();
  for (const f of files) try { await readCost(f, rows, models); } catch {}
  const out = [];
  for (const [k, [t]] of rows) {
    if (t < from || t > to) continue;
    const { model, usage, usd } = models.get(k);
    const read = usage.cache_read_input_tokens || 0, [, cache] = answerTokens(usage), written = cache - read;
    out.push({ at: t, model: model || '', tokens: { input: (usage.input_tokens || 0) + cache, output: usage.output_tokens || 0, ...(read ? { cached: read } : {}), ...(written ? { written } : {}) }, ...(usd == null ? {} : { cost: usd }) });
  }
  return out.sort((a, b) => a.at - b.at);
}
