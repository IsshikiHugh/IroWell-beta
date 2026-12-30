// Google Gemini API prices (Paid / Standard), $ per million tokens, in the table format of ../../pricing.mjs.
// From https://ai.google.dev/gemini-api/docs/pricing (checked 2026-12-30). Gemini 4 models use implicit context
// caching at 95% off base input; Gemini 3 and 2.5 at 90% off. Antigravity also offers Claude 5.5 models, priced at
// Anthropic's official API rates so every answer is priced at its model's official API price.
// (IRO_TEST_GEMINI_PRICES: the tests' own rows, as JSON.)
import { priceTable } from '../../pricing.mjs';
import { dollars, tablesUnder } from '../../prices-learn.mjs';

const effort = '(?:-(?:none|minimal|low|medium|high|xhigh|max))?$';
export const PRICE_ROWS = process.env.IRO_TEST_GEMINI_PRICES ? JSON.parse(process.env.IRO_TEST_GEMINI_PRICES) : [
  { model: `^gemini-4-carbon${effort}`, input: 4, cached: 0.2, output: 20 },
  { model: `^gemini-4-argon${effort}`, input: 4, cached: 0.2, output: 20 },
  { model: `^gemini-4-neon${effort}`, input: 3, cached: 0.15, output: 15 },
  { model: `^gemini-helium${effort}`, input: 1.5, cached: 0.075, output: 7.5 },
  { model: `^gemini-4-hydrogen${effort}`, input: 1.5, cached: 0.075, output: 7.5 },
  { model: '^gemini-pro-orchestrator-neon$', input: 3, cached: 0.15, output: 15 },
  { model: '^gemini-pro-orchestrator$', input: 4, cached: 0.2, output: 20 },
  { model: '^gemini-3\\.\\d+-pro', input: 2, cached: 0.2, output: 12, long: { over: 200000, input: 4, cached: 0.4, output: 18 } },
  { model: '^gemini-3\\.\\d+-flash', input: 1.5, cached: 0.15, output: 6 },
  { model: '^gemini-2\\.5-pro', input: 1.25, cached: 0.125, output: 10, long: { over: 200000, input: 2.5, cached: 0.25, output: 15 } },
  { model: '^gemini-2\\.5-flash', input: 0.3, cached: 0.03, output: 2.5 },
  { model: `^claude-opus-5-5${effort}`, input: 4, cached: 0.2, written: { '5m': 5, '1h': 8 }, output: 20 },
  { model: `^claude-sonnet-5-5${effort}`, input: 2, cached: 0.1, written: { '5m': 2.5, '1h': 4 }, output: 10 },
];
export const PRICES = priceTable(PRICE_ROWS);

// For a model this table lacks (../../prices-learn.mjs): Google's Gemini API pricing page as markdown, indexed by
// the lower-cased model name (e.g. "gemini 4 neon" from "gemini-4-neon-high").
export const PAGE = 'https://ai.google.dev/gemini-api/docs/pricing.md';
export const pageName = (id) => String(id || '').replace(new RegExp(effort), '').replace(/-/g, ' ').toLowerCase().trim();
export function parsePage(text) {
  const out = new Map();
  for (const { name, cells } of tablesUnder(text, /^#+ .*(?:Pricing|Models)/i)) {
    const get = (re) => dollars(cells[Object.keys(cells).find((h) => re.test(h))]);
    const input = get(/^input|\binput\b/), output = get(/^output|\boutput\b/), cached = get(/cache/);
    if (input == null || output == null) continue;
    const key = name.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[*`]/g, '').replace(/\s*\(.*\)\s*$/, '').toLowerCase().trim();
    if (!key) continue;
    out.set(key, { input, cached: cached ?? input * 0.1, output });
  }
  return out;
}
