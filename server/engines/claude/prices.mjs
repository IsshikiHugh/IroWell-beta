// Claude's API prices, $ per million tokens, in the table format of ../../pricing.mjs (which says what each field is).
// From https://platform.claude.com/docs/en/about-claude/pricing (checked 2026-12-20; the update-prices skill in
// .claude/skills keeps it current). A cache write kept 5 minutes is 1.25× the input price, one kept an hour 2×; fast
// mode is twice the lot. Patterns match the model id (claude-opus-5-5, …): a specific one goes above a broader one.
// (IRO_TEST_PRICES: the tests' own rows, as JSON.)
import { priceTable } from '../../pricing.mjs';
import { dollars, tablesUnder } from '../../prices-learn.mjs';

export const PRICE_ROWS = process.env.IRO_TEST_PRICES ? JSON.parse(process.env.IRO_TEST_PRICES) : [
  { model: 'fable-5-2|mythos-5-2', input: 8, cached: 0.2, written: { '5m': 10, '1h': 16 }, output: 40 },
  { model: 'fable-5-1|mythos-5-1', input: 10, cached: 0.25, written: { '5m': 12.5, '1h': 20 }, output: 50 },
  { model: 'fable|mythos', input: 10, cached: 1, written: { '5m': 12.5, '1h': 20 }, output: 50 },
  { model: 'opus-5-5', input: 4, cached: 0.2, written: { '5m': 5, '1h': 8 }, output: 20 },
  { model: 'opus-(5|4-[5-8])', input: 5, cached: 0.5, written: { '5m': 6.25, '1h': 10 }, output: 25 },
  { model: 'opus', input: 15, cached: 1.5, written: { '5m': 18.75, '1h': 30 }, output: 75 },
  { model: 'sonnet-5-5', input: 2, cached: 0.1, written: { '5m': 2.5, '1h': 4 }, output: 10 },
  { model: 'sonnet-5', input: 2, cached: 0.2, written: { '5m': 2.5, '1h': 4 }, output: 10 },
  { model: 'sonnet', input: 3, cached: 0.3, written: { '5m': 3.75, '1h': 6 }, output: 15 },
  { model: 'haiku-5-5', input: 0.1, cached: 0.01, written: { '5m': 0.125, '1h': 0.2 }, output: 0.5,
    long: { over: 100000, input: 0.5, cached: 0.05, written: { '5m': 0.625, '1h': 1 }, output: 2.5 } },
  { model: 'haiku-4-5', input: 1, cached: 0.1, written: { '5m': 1.25, '1h': 2 }, output: 5 },
  { model: 'haiku', input: 0.8, cached: 0.08, written: { '5m': 1, '1h': 1.6 }, output: 4 },
];
export const PRICES = priceTable(PRICE_ROWS, { modes: { fast: 2 } });

// For a model this table lacks (../../prices-learn.mjs): the same page as markdown, the rows of its model pricing
// table by the model's name there ("Claude Fable 5.2" -> "fable 5.2", as of claude-fable-5-2). A model priced higher
// for long prompts has a second row, "(for prompts over 100,000 tokens)": its `long`.
export const PAGE = 'https://platform.claude.com/docs/en/about-claude/pricing.md';
export const pageName = (id) => { const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(id); return m ? `${m[1]} ${m[2]}${m[3] ? `.${m[3]}` : ''}` : ''; };
export function parsePage(text) {
  const out = new Map(), longs = [];
  for (const { name, cells } of tablesUnder(text, /^## Model pricing/)) {
    const m = /^Claude ([A-Za-z]+) (\d+(?:\.\d+)?)/.exec(name), get = (re) => dollars(cells[Object.keys(cells).find((h) => re.test(h))]);
    const row = { input: get(/^base input/), cached: get(/^cache hits/), written: { '5m': get(/^5m cache write/), '1h': get(/^1h cache write/) }, output: get(/^output/) };
    if (!m || [row.input, row.cached, row.written['5m'], row.written['1h'], row.output].some((v) => v == null)) continue;
    const key = `${m[1].toLowerCase()} ${m[2]}`, over = /for prompts over ([\d,]+) tokens/i.exec(name);
    if (over) longs.push([key, { over: Number(over[1].replace(/,/g, '')), ...row }]);
    else if (!out.has(key)) out.set(key, row);
  }
  for (const [key, long] of longs) if (out.has(key)) out.get(key).long = long;
  return out;
}
