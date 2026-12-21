// OpenAI's API prices (Standard), $ per million tokens, in the table format of ../../pricing.mjs (which says what each
// field is). From https://developers.openai.com/api/docs/pricing?latest-pricing=standard&latest-pricing-expanded=true
// (checked 2026-12-20; the update-prices skill in .claude/skills keeps it current). A prompt over 272k tokens is billed
// at twice the input prices and 1.5× the output price. A cache write is kept 30 minutes; a model with no write price
// doesn't price an answer that wrote to the cache. Each pattern is one model id, with or without its date (-2026-01-01).
import { priceTable } from '../../pricing.mjs';
import { dollars, tablesUnder } from '../../prices-learn.mjs';

const id = (name) => `^${name.replace(/\./g, '\\.')}(-\\d{4}-\\d{2}-\\d{2})?$`;
const long = (r) => ({ ...r, long: { over: 272000, input: r.input * 2, cached: r.cached * 2, ...(r.written ? { written: { '30m': r.written['30m'] * 2 } } : {}), output: r.output * 1.5 } });
export const PRICE_ROWS = [
  long({ model: id('gpt-6.3-astra'), input: 8, cached: 0.4, written: { '30m': 10 }, output: 40 }),
  long({ model: id('gpt-6.2-astra'), input: 8, cached: 0.4, written: { '30m': 10 }, output: 40 }),
  long({ model: id('gpt-6.2-sol'), input: 2, cached: 0.1, written: { '30m': 2.5 }, output: 10 }),
  long({ model: id('gpt-6-astra'), input: 10, cached: 1, written: { '30m': 12.5 }, output: 50 }),
  long({ model: id('gpt-6-sol'), input: 2, cached: 0.2, written: { '30m': 2.5 }, output: 10 }),
  long({ model: id('gpt-6.1-sol'), input: 2, cached: 0.1, written: { '30m': 2.5 }, output: 10 }),
  long({ model: id('gpt-6.1-terra'), input: 1, cached: 0.05, written: { '30m': 1.25 }, output: 5 }),
  long({ model: id('gpt-6-luna'), input: 0.1, cached: 0.01, written: { '30m': 0.125 }, output: 0.5 }),
  long({ model: `${id('gpt-5.6-sol')}|${id('gpt-5.6')}`, input: 5, cached: 0.5, written: { '30m': 6.25 }, output: 30 }),
  long({ model: id('gpt-5.6-terra'), input: 2, cached: 0.2, written: { '30m': 2.5 }, output: 12 }),
  long({ model: id('gpt-5.6-luna'), input: 0.2, cached: 0.02, written: { '30m': 0.25 }, output: 1.2 }),
  long({ model: id('gpt-5.5'), input: 5, cached: 0.5, output: 30 }),
  long({ model: id('gpt-5.4'), input: 2.5, cached: 0.25, output: 15 }),
  { model: id('gpt-5.4-mini'), input: 0.75, cached: 0.075, output: 4.5 },
  { model: id('gpt-5.3-codex'), input: 1.75, cached: 0.175, output: 14 },
  { model: id('gpt-5.2-codex'), input: 1.75, cached: 0.175, output: 14 },
  { model: id('gpt-5.2'), input: 1.75, cached: 0.175, output: 14 },
];
export const PRICES = priceTable(PRICE_ROWS);

// For a model this table lacks (../../prices-learn.mjs): the same page as markdown, its Standard tier's rows by the
// model's name there (its id without a date). A row with long-context prices is taken only with the threshold the
// page states for them.
export const PAGE = 'https://developers.openai.com/api/docs/pricing.md';
export const pageName = (id) => id.replace(/-\d{4}-\d{2}-\d{2}$/, '');
export function parsePage(text) {
  const over = Number(/Above ([\d,]+) input tokens/.exec(text)?.[1]?.replace(/,/g, '')) || 0, out = new Map();
  for (const { name, cells } of tablesUnder(text, /^#+ Standard pricing data/)) {
    const get = (head) => dollars(cells[head]);
    const at = (len) => {
      const pre = len === 'short' ? ['short context ', ''] : ['long context '];
      const one = (what) => pre.map((x) => get(x + what)).find((v) => v != null);
      const r = { input: one('input'), cached: one('cached input'), output: one('output') }, w30 = one('30m write'), w12 = one('12h write');
      if (w30 != null) r.written = { '30m': w30, ...(w12 != null ? { '12h': w12 } : {}) };
      return r.input != null && r.cached != null && r.output != null ? r : null;
    };
    const row = at('short'), long = at('long');
    if (!row || (long && !over)) continue;
    out.set(name.replace(/\s*\(.*\)\s*$/, '').trim(), long ? { ...row, long: { over, ...long } } : row);
  }
  return out;
}
