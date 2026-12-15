// What Codex's work costs, read off its own records (the rollouts under the Codex home).
import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream';
import * as zlib from 'node:zlib';
import { answers } from '../../usage.mjs';
import { PRICES } from './prices.mjs';

// What one answer used, as the contract's tokens, from Codex's counts (its `input` includes what was read from the
// cache and written to it; its `output` the reasoning).
export function tokensOfCounts({ input = 0, cached = 0, written = 0, output = 0, thinking = 0 }) {
  return { input, output, ...(cached ? { cached } : {}), ...(written ? { written } : {}), ...(thinking ? { thinking } : {}) };
}
// What one answer cost at `at`, or null when there is no price for it here: as Codex tells it while it works (TokenUsageBreakdown).
export const costOf = (model, u, at = Date.now()) => PRICES.cost(model, at, tokensOfCounts({ input: u.inputTokens, cached: u.cachedInputTokens, written: u.cacheWriteInputTokens, output: u.outputTokens }));

// What the answers of one rollout used, put in `rows` for answers() (../../usage.mjs): the answer's key -> [time,
// { at, model, tokens, cost? }] (the contract's spend row).
async function read(file, rows) {
  const decoder = file.endsWith('.zst') ? zlib.createZstdDecompress() : null;
  const source = createReadStream(file);
  const input = decoder ? pipeline(source, decoder, () => {}) : source;
  let model = '', previous;
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    if (!line.includes('"token_count"') && !line.includes('"turn_context"')) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const p = row?.payload;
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

    // (output includes the reasoning, whatever the rollout's flag about counting it in the context says)
    const { input_tokens: input = 0, cached_input_tokens: cached = 0, cache_write_input_tokens: written = 0,
      output_tokens: output = 0, reasoning_output_tokens: thinking = 0 } = usage;
    if (!input && !output) continue;
    const tokens = tokensOfCounts({ input, cached, written, output, thinking }), cost = PRICES.cost(model, time, tokens);
    rows.set(JSON.stringify([row.timestamp, total, usage]), [time, { at: time, model, tokens, ...(cost == null ? {} : { cost }) }]);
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

// The contract's rows of a time, of every conversation on this machine or only of `ids`.
export function codexRows(home, log) {
  const all = answers({ files: () => files(home), read, log });
  return async ({ from, to, ids }) => (await all({ from, to, ...(ids ? { only: (file) => ids.some((id) => path.basename(file).includes(id)) } : {}) })).map(([, row]) => row);
}
