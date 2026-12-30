// What Gemini's work costs, read off Antigravity's own conversation logs:
//   $ANTIGRAVITY_APP_DATA_DIR/brain/<conversationId>/.system_generated/logs/transcript.jsonl
// Each PLANNER_RESPONSE record carries `input_tokens` (uncached prompt tokens), `cache_read_tokens`, and
// `output_tokens`. IroWell's contract counts `input` as the whole prompt (uncached + cached), so we sum them here.
import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { tokens } from '../../pricing.mjs';
import { answers } from '../../usage.mjs';
import { PRICES } from './prices.mjs';

export const costOf = (model, used, at = Date.now()) => PRICES.cost(model, at, used);

async function read(file, rows) {
  for await (const line of createInterface({ input: createReadStream(file), crlfDelay: Infinity })) {
    if (!line.includes('"PLANNER_RESPONSE"')) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (row?.type !== 'PLANNER_RESPONSE') continue;
    const time = Date.parse(row.created_at);
    if (!Number.isFinite(time)) continue;
    const cached = Math.max(0, Number(row.cache_read_tokens) || 0);
    const uncached = Math.max(0, Number(row.input_tokens) || 0);
    const input = uncached + cached;
    const output = Math.max(0, Number(row.output_tokens) || 0);
    const thinking = Math.min(output, Math.max(0, Number(row.thinking_tokens) || 0));
    if (!input && !output) continue;
    const model = String(row.model || '');
    const used = tokens({ input, cached, output, thinking });
    const cost = PRICES.cost(model, time, used);
    const key = `${file}:${row.step_index ?? time}:${input}:${output}`;
    rows.set(key, [time, { at: time, model, tokens: used, ...(cost == null ? {} : { cost }) }]);
  }
}

// Finds every transcript.jsonl under `<appDataDir>/brain/<conversationId>/.system_generated/logs/`.
async function files(appDataDir) {
  const brain = path.join(appDataDir, 'brain');
  const out = [];
  let dirs = [];
  try { dirs = await readdir(brain, { withFileTypes: true }); } catch { return out; }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const file = path.join(brain, d.name, '.system_generated', 'logs', 'transcript.jsonl');
    try { out.push([file, await stat(file)]); } catch {}
  }
  return out;
}

// Conversation id from `<brain>/<id>/.system_generated/logs/transcript.jsonl`.
const convIdOf = (file) => path.basename(path.dirname(path.dirname(path.dirname(file))));

export function geminiRows(appDataDir, log) {
  const all = answers({ files: () => files(appDataDir), read, log, version: () => PRICES.version });
  return async ({ from, to, id }) => (await all({ from, to, ...(id ? { only: (file) => convIdOf(file) === id } : {}) })).map(([, row]) => row);
}
