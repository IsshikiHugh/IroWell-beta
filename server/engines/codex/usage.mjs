// What Codex's work costs, read off its own records (the rollouts under the Codex home).
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream';
import * as zlib from 'node:zlib';
import { answers } from '../../usage.mjs';

// OpenAI Standard USD per million tokens, checked 2026-12-11.
// https://developers.openai.com/api/docs/pricing?latest-pricing=standard&latest-pricing-expanded=true
// Columns: uncached input, cached input, output, 30-minute cache write, long-context threshold.
const prices = new Map(Object.entries({
  'gpt-6.2-astra': [8, 0.40, 40, 10, 272000],
  'gpt-6.2-sol': [2, 0.10, 10, 2.50, 272000],
  'gpt-6-astra': [10, 1, 50, 12.50, 272000],
  'gpt-6-sol': [2, 0.20, 10, 2.50, 272000],
  'gpt-6.1-sol': [2, 0.10, 10, 2.50, 272000],
  'gpt-6.1-terra': [1, 0.05, 5, 1.25, 272000],
  'gpt-6-luna': [0.10, 0.01, 0.50, 0.125, 272000],
  'gpt-5.6-sol': [5, 0.50, 30, 6.25, 272000],
  'gpt-5.6-terra': [2, 0.20, 12, 2.50, 272000],
  'gpt-5.6-luna': [0.20, 0.02, 1.20, 0.25, 272000],
  'gpt-5.5': [5, 0.50, 30, 0, 272000],
  'gpt-5.4': [2.50, 0.25, 15, 0, 272000],
  'gpt-5.4-mini': [0.75, 0.075, 4.50],
  'gpt-5.3-codex': [1.75, 0.175, 14],
  'gpt-5.2-codex': [1.75, 0.175, 14],
  'gpt-5.2': [1.75, 0.175, 14],
}));

// What one request costs, or null when there is no price for it here.
function priceOf(model, provider, { input, cached, written, output }) {
  const id = String(model || '').replace(/-\d{4}-\d{2}-\d{2}$/, ''), rate = provider === 'openai' && prices.get(id === 'gpt-5.6' ? 'gpt-5.6-sol' : id);
  if (!rate || (written && !rate[3])) return null;
  const [inputRate, cacheRate, outputRate, writeRate = 0, long = Infinity] = rate;
  const inputCost = (input - cached - written) * inputRate + cached * cacheRate + written * writeRate;
  return (input > long ? inputCost * 2 + output * outputRate * 1.5 : inputCost + output * outputRate) / 1e6;
}
// The same of one as Codex tells it while it works (TokenUsageBreakdown).
export const costOf = (model, provider, u) => priceOf(model, String(provider || '').toLowerCase(), { input: u.inputTokens || 0, cached: u.cachedInputTokens || 0, written: u.cacheWriteInputTokens || 0, output: u.outputTokens || 0 });

// What the answers of one rollout used, put in `rows` as a tally wants them (./usage.mjs): the answer's key ->
// [time, $, input, cache, output, unpriced, model].
async function read(file, rows) {
  const decoder = file.endsWith('.zst') ? zlib.createZstdDecompress() : null;
  const source = createReadStream(file);
  const input = decoder ? pipeline(source, decoder, () => {}) : source;
  let model = '', provider = '', previous;
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    if (!line.includes('"token_count"') && !line.includes('"turn_context"') && !line.includes('"session_meta"')) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const p = row?.payload;
    if (row?.type === 'session_meta') provider = p?.model_provider?.toLowerCase() || '';
    if (row?.type === 'turn_context') model = p?.model || '';
    if (row?.type !== 'event_msg' || p?.type !== 'token_count') continue;
    const info = p.info, usage = info?.last_token_usage;
    if (!usage) continue;
    // Limit updates can repeat the last sample. Forks can also replay the same log records (the same key).
    const total = info.total_token_usage?.total_tokens;
    if (total != null && previous === total) continue;
    previous = total;
    const time = Date.parse(row.timestamp);
    if (!Number.isFinite(time)) continue;

    // Provider output already includes reasoning tokens. The rollout flag describes
    // context accounting, not whether reasoning is included in billable output.
    const { input_tokens: input = 0, cached_input_tokens: cached = 0, cache_write_input_tokens: written = 0,
      output_tokens: output = 0 } = usage;
    const tokens = input + output;
    if (!tokens) continue;
    const usd = priceOf(model, provider, { input, cached, written, output });
    rows.set(JSON.stringify([row.timestamp, total, usage]), [time, usd ?? 0, input - cached - written, cached + written, output, usd === null ? tokens : 0, model]);
  }
}

// Every rollout under the Codex home, archived ones too, as [path, its stat].
async function files(home) {
  const out = [];
  async function scan(dir) {
    let entries = [];
    try { entries = await readdir(dir, { withFileTypes: true }); } catch {}
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) await scan(file);
      else if (entry.isFile() && /^rollout-.*\.jsonl(?:\.zst)?$/.test(entry.name)) try { out.push([file, await stat(file)]); } catch {}
    }
  }
  await scan(path.join(home, 'sessions'));
  await scan(path.join(home, 'archived_sessions'));
  return out;
}

// Which prices the costs were made with.
export const PRICES = createHash('sha1').update(JSON.stringify([...prices])).digest('hex').slice(0, 12);
// The contract's rows of a time, of every conversation on this machine or only of `ids`.
export function codexRows(home, log) {
  const all = answers({ files: () => files(home), read, log });
  return async ({ from, to, ids }) => (await all({ from, to, ...(ids ? { only: (file) => ids.some((id) => path.basename(file).includes(id)) } : {}) }))
    .map(([at, usd, input, cache, output, unpriced, model]) => ({ at, model, tokens: { input: input + cache, output, cached: cache }, ...(unpriced ? {} : { cost: usd }) }));
}
