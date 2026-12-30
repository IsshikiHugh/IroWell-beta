// No browser, no daemon: a model the price tables lack is priced from its maker's page (server/prices-learn.mjs). The
// pages' tables read as the makers write them; a learned row prices the model's answers, holds through a restart, and
// gives way to a row of the table's own; a model the page lacks is looked for again an hour later, not at every round.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { check, finish } from '../lib.mjs';
import { priceTable, tokens } from '../../server/pricing.mjs';

process.env.IRO_PRICE_RETRY_MS = '300';
const { priceLearner } = await import('../../server/prices-learn.mjs');
const openai = await import('../../server/engines/codex/prices.mjs');
const claude = await import('../../server/engines/claude/prices.mjs');
const gemini = await import('../../server/engines/gemini/prices.mjs');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iro-prices-'));
const pages = path.join(dir, 'pages');
fs.mkdirSync(pages);
process.env.IRO_PRICE_PAGES = pages;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- the pages, in the makers' own form (the tables of 2026-12-20, cut down) ----
const OPENAI = `# Pricing

For models and service tiers with **Long** rates, use **Short** for requests with up to 272,000 input tokens, including cached input. Above 272,000 input tokens, Long rates apply to all input and output tokens in that request.

### Standard pricing data

| Model | Short context input | Short context output | Short context cached input | Short context 30m write | Short context 12h write | Long context input | Long context output | Long context cached input | Long context 30m write | Long context 12h write |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| gpt-9-astra | $8.00 | $40.00 | $0.40 | $10.00 | $20.00 | $16.00 | $60.00 | $0.80 | $20.00 | $40.00 |
| gpt-9.5 (<272K context length) | $5.00 | $30.00 | $0.50 | - | - | $10.00 | $45.00 | $1.00 | - | - |
| gpt-9-pro (<272K context length) | $30.00 | $180.00 | - | - | - | $60.00 | $270.00 | - | - | - |

| Model | Input | Output | Cached input |
| --- | --- | --- | --- |
| gpt-9-mini | $0.75 | $4.50 | $0.075 |

### Fast pricing data

| Model | Short context input | Short context output | Short context cached input |
| --- | --- | --- | --- |
| gpt-9-astra | $16.00 | $80.00 | $0.80 |
| gpt-9-fast | $1.00 | $2.00 | $0.10 |
`;
const CLAUDE = `# Pricing

## Model pricing

| Model | Base input tokens | 5m cache writes | 1h cache writes | Cache hits and refreshes | Output tokens |
| :---- | :---- | :---- | :---- | :---- | :---- |
| Claude Fable 9.2 | $8 / MTok | $10 / MTok | $16 / MTok | $0.20 / MTok<sup>1</sup> | $40 / MTok |
| Claude Opus 9 ([retired, except on Claude Models on Google Cloud (Google managed)](https://example.invalid)) | $15 / MTok | $18.75 / MTok | $30 / MTok | $1.50 / MTok | $75 / MTok |
| Claude Haiku 9.5 (for prompts up to 100,000 tokens) | $0.10 / MTok | $0.125 / MTok | $0.20 / MTok | $0.01 / MTok | $0.50 / MTok |
| Claude Haiku 9.5 (for prompts over 100,000 tokens) | $0.50 / MTok | $0.625 / MTok | $1 / MTok | $0.05 / MTok | $2.50 / MTok |

## Batch processing

| Model | Batch input | Batch output |
| :---- | :---- | :---- |
| Claude Sonnet 9 | $1 / MTok | $5 / MTok |
`;
{
  const o = openai.parsePage(OPENAI);
  check(same([...o.keys()], ['gpt-9-astra', 'gpt-9.5', 'gpt-9-mini']), `OpenAI: the Standard rows that have a price for cached input, by the model's name, nothing from the other tiers (${[...o.keys()]})`);
  check(same(o.get('gpt-9-astra'), { input: 8, cached: 0.4, output: 40, written: { '30m': 10, '12h': 20 }, long: { over: 272000, input: 16, cached: 0.8, output: 60, written: { '30m': 20, '12h': 40 } } })
    && same(o.get('gpt-9.5'), { input: 5, cached: 0.5, output: 30, long: { over: 272000, input: 10, cached: 1, output: 45 } }) && same(o.get('gpt-9-mini'), { input: 0.75, cached: 0.075, output: 4.5 }),
  `OpenAI: each with its writes and its long-context prices, over the threshold the page states (${JSON.stringify(Object.fromEntries(o))})`);
  check(openai.parsePage(OPENAI.replace(/Above 272,000 input tokens/, 'Above some input tokens')).size === 1, 'OpenAI: without the threshold, a row with long-context prices is not taken');
  check(openai.pageName('gpt-9-astra-2026-12-01') === 'gpt-9-astra' && openai.pageName('gpt-9.5') === 'gpt-9.5', 'OpenAI: a model id is its name on the page, without its date');
  const c = claude.parsePage(CLAUDE);
  check(same([...c.keys()], ['fable 9.2', 'opus 9', 'haiku 9.5']) && same(c.get('fable 9.2'), { input: 8, cached: 0.2, written: { '5m': 10, '1h': 16 }, output: 40 })
    && same(c.get('haiku 9.5'), { input: 0.1, cached: 0.01, written: { '5m': 0.125, '1h': 0.2 }, output: 0.5, long: { over: 100000, input: 0.5, cached: 0.05, written: { '5m': 0.625, '1h': 1 }, output: 2.5 } }),
  `Claude: the model pricing table's rows, notes and footnotes aside, the long prompts' row as the model's long prices (${JSON.stringify(Object.fromEntries(c))})`);
  check(claude.pageName('claude-fable-9-2') === 'fable 9.2' && claude.pageName('claude-opus-9') === 'opus 9' && claude.pageName('claude-haiku-9-5-20261001') === 'haiku 9.5' && claude.pageName('claude-3-5-haiku-20241022') === '', 'Claude: a model id is named as on the page');
  const GEMINI = `# Pricing\n\n## Standard Models\n\n| Model | Input | Output | Cached input |\n| --- | --- | --- | --- |\n| Gemini 4 Neon | $3.00 | $15.00 | $0.15 |\n| Gemini Helium | $1.50 | $7.50 | $0.075 |\n`;
  const g = gemini.parsePage(GEMINI);
  check(same([...g.keys()], ['gemini 4 neon', 'gemini helium']) && same(g.get('gemini 4 neon'), { input: 3, cached: 0.15, output: 15 }), `Gemini: pricing rows parse cleanly (${JSON.stringify(Object.fromEntries(g))})`);
  check(gemini.pageName('gemini-4-neon-high') === 'gemini 4 neon' && gemini.pageName('gemini-helium-xhigh') === 'gemini helium', 'Gemini: model id strips effort suffix for page lookup');
}

// ---- learning ----
const own = [{ model: '^gpt-9-mini$', input: 1, cached: 0.1, output: 5 }];
const used = tokens({ input: 2e5, cached: 1e5, output: 1e4 }), at = Date.now(); // (under the long-context threshold)
const fresh = () => priceTable(own);
let table = fresh(), logs = [];
const file = path.join(dir, 'prices-learned.json');
const learner = (t) => priceLearner({ engine: 'codex', table: t, url: 'https://example.invalid/pricing.md', parse: openai.parsePage, name: openai.pageName, file, log: (m) => logs.push(m) });
let L = learner(table);
check(table.cost('gpt-9-astra-2026-12-01', at, used) == null && same(table.unknown(), ['gpt-9-astra-2026-12-01']), 'a model no row covers has no price, and is known as such');
const v0 = table.version;
await L.poke(); // (no page yet)
check(table.cost('gpt-9-astra-2026-12-01', at, used) == null && logs.some((m) => /cannot read codex's page/.test(m)), `a page that can't be read changes nothing (${logs})`);
fs.writeFileSync(path.join(pages, 'codex.md'), OPENAI);
check(L.poke() === null, 'and is not read again at the next round');
await wait(350);
await L.poke();
const want = 0.1 * 8 + 0.1 * 0.4 + 0.01 * 40;
check(Math.abs(table.cost('gpt-9-astra-2026-12-01', at, used) - want) < 1e-9 && table.version !== v0 && !table.unknown().length, `an hour later it is read, and the model priced from it, by a new version of the table (${table.cost('gpt-9-astra-2026-12-01', at, used)}, ${want})`);
check(Math.abs(table.cost('gpt-9-astra-2026-12-01', at, tokens({ input: 3e5, output: 1e5 })) - (0.3 * 16 + 0.1 * 60)) < 1e-9, 'with its long-context prices');
check(table.cost('gpt-9-astra-2', at, used) == null && Math.abs(table.cost('gpt-9-mini', at, used) - (0.1 * 1 + 0.1 * 0.1 + 0.01 * 5)) < 1e-9, 'only that model: no other id it is part of, and no model the table has a row of');
check(same(JSON.parse(fs.readFileSync(file, 'utf8')).rows.map((r) => r.for), ['gpt-9-astra-2026-12-01']), 'what was learned is kept');

// A restart: the row learned is used before any page is read.
fs.rmSync(path.join(pages, 'codex.md'));
table = fresh(); L = learner(table);
check(Math.abs(table.cost('gpt-9-astra-2026-12-01', at, used) - want) < 1e-9 && L.poke() === null, 'after a restart the row learned prices the model at once, and no page is read for it');

// A model the page doesn't have: looked for once, then again only after RETRY_MS.
fs.writeFileSync(path.join(pages, 'codex.md'), OPENAI);
logs = [];
table.cost('gpt-10', at, used);
await L.poke();
check(table.cost('gpt-10', at, used) == null && logs.some((m) => /no price for gpt-10/.test(m)) && L.poke() === null, `a model the page lacks stays without a price, and is not looked for at every round (${logs})`);
check(Math.abs(table.cost('gpt-9-astra-2026-12-01', at, used) - want) < 1e-9, 'the rows learned before stay');
await wait(350);
fs.writeFileSync(path.join(pages, 'codex.md'), OPENAI.replace('| gpt-9-mini |', '| gpt-10 | $1.00 | $2.00 | $0.10 |\n| gpt-9-mini |'));
await L.poke();
check(Math.abs(table.cost('gpt-10', at, used) - (0.1 * 1 + 0.1 * 0.1 + 0.01 * 2)) < 1e-9, 'until it is on the page');

// The table's own row takes over: the learned one is dropped at the next reading.
const mended = priceTable([{ model: '^gpt-9-astra(-\\d{4}-\\d{2}-\\d{2})?$', input: 9, cached: 0.9, output: 9 }, ...own]);
L = learner(mended);
mended.cost('gpt-12', at, used);
await L.poke();
check(Math.abs(mended.cost('gpt-9-astra-2026-12-01', at, used) - (0.1 * 9 + 0.1 * 0.9 + 0.01 * 9)) < 1e-9 && same(JSON.parse(fs.readFileSync(file, 'utf8')).rows.map((r) => r.for), ['gpt-10']), 'a model the table itself prices now loses its learned row');

fs.rmSync(dir, { recursive: true, force: true });
finish();
