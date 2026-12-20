// Claude's API prices, $ per million tokens, in the table format of ../../pricing.mjs (which says what each field is).
// From https://platform.claude.com/docs/en/about-claude/pricing (checked 2026-12-20; the update-prices skill in
// .claude/skills keeps it current). A cache write kept 5 minutes is 1.25× the input price, one kept an hour 2×; fast
// mode is twice the lot. Patterns match the model id (claude-opus-5-5, …): a specific one goes above a broader one.
// (IRO_TEST_PRICES: the tests' own rows, as JSON.)
import { priceTable } from '../../pricing.mjs';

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
