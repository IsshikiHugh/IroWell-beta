// What a model's work costs at its maker's API prices, the same way for every engine. An engine reads its own records,
// says what each answer used in the contract's tokens (TOKENS in engines/contract.mjs: `input` all the prompt, `cached`
// the part read from the cache, `written` the part written to it, `output` everything put out, reasoning included), and
// prices it by its own table here. Every answer is priced at the official API prices of its model, whoever served it.
//
// A table: rows of $ per million tokens. An answer takes the first row whose `model` (a pattern on the model id) covers
// its model and whose `since` (when the prices took effect, UTC) had come by the time of the answer; a row with no
// `since` has always held. So a new price goes in as a row above the old one, its `since` the day it took effect or,
// when that isn't known, the day it was put in (the work before keeps the old price); a wrong price is mended where it
// stands, which reprices the work before too. Each kind of token has its price under its own name:
//   input    the prompt neither read from the cache nor written to it
//   cached   read from the cache
//   written  written to it, by how long it is kept there ({ '5m': …, '1h': … }); a write that doesn't say how long
//            takes the first. No price here: an answer that wrote to the cache is not priced.
//   output   the output, reasoning included
//   long     the prices of an answer whose prompt (input, cached and written together) is over `long.over` tokens:
//            the same fields
// `modes`: what a mode multiplies an answer's whole price by (Claude's fast mode: { fast: 2 }); an answer in a mode
// the table doesn't know is not priced.
// An answer that isn't priced costs nothing here: its tokens are counted as unpriced. (A model no row covers is looked
// up on its maker's page: ./prices-learn.mjs.)
import { createHash } from 'node:crypto';

// The contract's tokens from an answer's counts (one not given: 0), with the kinds it has none of left out; addTokens:
// several answers' together, as one.
export const tokens = ({ input = 0, cached = 0, written = 0, output = 0, thinking = 0 }) => ({ input, output, ...(cached ? { cached } : {}), ...(written ? { written } : {}), ...(thinking ? { thinking } : {}) });
export const addTokens = (list) => tokens(list.reduce((a, x) => ({ input: a.input + x.input, output: a.output + x.output, cached: (a.cached || 0) + (x.cached || 0), written: (a.written || 0) + (x.written || 0), thinking: (a.thinking || 0) + (x.thinking || 0) }), { input: 0, output: 0 }));

export function priceTable(rows, { modes = {} } = {}) {
  const at = (r) => ({ ...r, re: new RegExp(r.model), from: r.since ? Date.parse(r.since) : -Infinity });
  const own = rows.map(at);
  let learned = [], list = own, version = '';
  const stamp = () => { version = createHash('sha1').update(JSON.stringify({ rows, modes, ...(learned.length ? { learned } : {}) })).digest('hex').slice(0, 12); };
  stamp();
  const unknown = new Set(); // the models an answer was asked about that no row covers
  return {
    // Which prices made the costs: the client takes a machine's totals as they are, lower ones too, when this changes.
    get version() { return version; },
    // What one answer at `at` (ms) cost, or null when there is no price for it here. `tokens`: as the contract's, with
    // `writes` ({ '5m': n, … }) when the record says how long its cache writes are kept, and `mode` when it ran in one.
    cost(model, at, { input = 0, cached = 0, written = 0, output = 0, writes, mode }) {
      const row = list.find((r) => r.re.test(model || '') && r.from <= at), times = mode ? modes[mode] : 1;
      if (!row && model && !list.some((r) => r.re.test(model))) unknown.add(model);
      if (!row || times == null) return null;
      const p = row.long && input > row.long.over ? row.long : row;
      let write = 0;
      if (written) {
        const rates = p.written || {}, first = Object.keys(rates)[0], said = Object.entries(writes || {}).filter(([, n]) => n);
        if (!first) return null;
        let rest = written;
        for (const [ttl, n] of said) { if (rates[ttl] == null) return null; write += n * rates[ttl]; rest -= n; }
        if (rest > 0) write += rest * rates[first];
      }
      return ((input - cached - written) * p.input + cached * p.cached + write + output * p.output) * times / 1e6;
    },
    // The models seen that no row covers (../prices-learn.mjs looks them up on the maker's page), and whether one of
    // this table's own rows covers `model`.
    unknown: () => [...unknown].filter((m) => !list.some((r) => r.re.test(m))),
    covers: (model) => own.some((r) => r.re.test(model)),
    // Rows learned from the maker's page, for models the table's own rows don't cover: tried after them. A change
    // makes a new version, so every answer is priced again.
    learn(extra) {
      if (JSON.stringify(extra) === JSON.stringify(learned)) return;
      learned = extra;
      list = [...own, ...extra.map(at)];
      stamp();
    },
  };
}
