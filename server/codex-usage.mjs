import { createReadStream } from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream';
import * as zlib from 'node:zlib';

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

const day = 24 * 60 * 60 * 1000;
const halfHour = 30 * 60 * 1000;

export async function codexTokenUsage(home, now = Date.now()) {
  const periods = [7, 30].map(days => ({
    days, input: 0, cached: 0, written: 0, output: 0, usd: null, unpriced: 0,
  }));
  const seen = new Set();
  const slots = new Map();
  let incomplete = false;

  async function readRollout(file) {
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
      // Limit updates can repeat the last sample. Forks can also replay the same log records.
      const total = info.total_token_usage?.total_tokens;
      if (total != null && previous === total) continue;
      previous = total;
      const time = Date.parse(row.timestamp);
      if (!Number.isFinite(time) || time > now) continue;
      const key = JSON.stringify([row.timestamp, total, usage]);
      if (seen.has(key)) continue;
      seen.add(key);

      // Provider output already includes reasoning tokens. The rollout flag describes
      // context accounting, not whether reasoning is included in billable output.
      const { input_tokens: input = 0, cached_input_tokens: cached = 0, cache_write_input_tokens: written = 0,
        output_tokens: output = 0 } = usage;
      const tokens = input + output;
      if (!tokens) continue;
      const modelId = model.replace(/-\d{4}-\d{2}-\d{2}$/, '');
      const rate = provider === 'openai' && prices.get(modelId === 'gpt-5.6' ? 'gpt-5.6-sol' : modelId);
      let usd = null;
      if (rate && (!written || rate[3])) {
        const [inputRate, cacheRate, outputRate, writeRate = 0, long = Infinity] = rate;
        const inputCost = (input - cached - written) * inputRate + cached * cacheRate + written * writeRate;
        usd = (input > long ? inputCost * 2 + output * outputRate * 1.5 : inputCost + output * outputRate) / 1e6;
      }
      const start = Math.floor(time / halfHour) * halfHour;
      const slot = slots.get(start) || [start, 0, 0, 0, 0, 0];
      slot[1] += usd ?? 0;
      slot[2] += input - cached - written;
      slot[3] += cached + written;
      slot[4] += output;
      if (usd === null) slot[5] += tokens;
      slots.set(start, slot);
      for (const period of periods) {
        if (time < now - period.days * day) continue;
        period.input += input - cached - written;
        period.cached += cached;
        period.written += written;
        period.output += output;
        if (usd === null) period.unpriced += tokens;
        else period.usd = (period.usd ?? 0) + usd;
      }
    }
  }

  async function scan(dir, root = false) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (e) {
      if (!root || e.code !== 'ENOENT') incomplete = true;
      return;
    }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) await scan(file);
      else if (entry.isFile() && /^rollout-.*\.jsonl(?:\.zst)?$/.test(entry.name)) {
        try { await readRollout(file); } catch { incomplete = true; }
      }
    }
  }

  await scan(path.join(home, 'sessions'), true);
  await scan(path.join(home, 'archived_sessions'), true);
  return { periods, cost: [...slots.values()].sort((a, b) => a[0] - b[0]), incomplete };
}
