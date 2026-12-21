// The prices a table lacks, learned from its maker's official page. An answer by a model no row of the table covers
// (a model newer than the table) is not priced, and the Usage page would count it as $0. So when an engine's table
// has such a model, its page is read and the model's row taken from it, kept in a file of the engine's own (it holds
// through restarts, with no page to read) and used after the table's own rows. A table that covers the model later
// (the update-prices skill) takes over: its learned row is dropped. While a model is still not on the page (or the
// page can't be read or no longer reads as before) it is asked again every hour, and the Usage page names it.
// Learned rows are read again from the page once a day.
import fs from 'node:fs';
import path from 'node:path';

const RETRY_MS = Number(process.env.IRO_PRICE_RETRY_MS) || 3600e3; // (a model still lacking a price)
const REFRESH_MS = 24 * 3600e3; // (the rows learned)

// `table`: priceTable (./pricing.mjs); `url`: the page, read as markdown; `parse(text)`: its rows, as a Map of the
// model's name on the page (as `name(id)` makes it of a model id) -> a row without `model`; `file`: where the rows
// learned are kept. (IRO_PRICE_PAGES: a folder the tests' pages are read from instead, `<engine>.md`, no network.)
export function priceLearner({ engine, table, url, parse, name, file, log = () => {} }) {
  let rows = [], checked = 0, tried = 0, asking = null;
  const tries = new Set(); // the models looked for and not found (or not read): asked again a RETRY_MS after
  try { ({ rows = [], checked = 0 } = JSON.parse(fs.readFileSync(file, 'utf8'))); } catch {}
  rows = rows.filter((r) => r && typeof r.for === 'string' && r.row);
  const use = () => table.learn(rows.map((r) => ({ ...r.row, model: `^${r.for.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$` })));
  use();

  async function page() {
    if (process.env.IRO_PRICE_PAGES) return fs.readFileSync(path.join(process.env.IRO_PRICE_PAGES, `${engine}.md`), 'utf8');
    const r = await fetch(url, { headers: { accept: 'text/markdown' }, signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error(`${r.status} from ${url}`);
    return r.text();
  }
  async function learn(want) {
    tried = Date.now();
    for (const m of want) tries.add(m);
    let found;
    try { found = parse(await page()); } catch (e) { log(`prices: cannot read ${engine}'s page: ${e.message}`); return; }
    if (!found?.size) { log(`prices: ${engine}'s page has no prices that read`); return; }
    const next = [];
    for (const m of new Set([...rows.map((r) => r.for), ...want])) {
      if (table.covers(m)) continue; // (its own table has it now)
      const row = found.get(name(m));
      if (row) next.push({ for: m, row });
      else if (want.includes(m)) log(`prices: no price for ${m} on ${engine}'s page`);
    }
    const before = JSON.stringify(rows);
    rows = next;
    checked = Date.now();
    for (const r of rows) tries.delete(r.for);
    if (JSON.stringify(rows) !== before) log(`prices: ${engine} learned ${rows.map((r) => r.for).join(', ') || 'none'} from its page`);
    try { fs.writeFileSync(file, JSON.stringify({ checked, rows })); } catch (e) { log(`prices: ${e.message}`); }
    use();
  }
  return {
    // After the answers were priced: look up what lacks a price, if it is time to (never two readings at once).
    poke() {
      if (asking) return asking;
      const want = table.unknown(), now = Date.now();
      const due = (want.length && (want.some((m) => !tries.has(m)) || now - tried >= RETRY_MS)) || (rows.length && now - checked >= REFRESH_MS && now - tried >= RETRY_MS);
      if (!due) return null;
      return (asking = learn(want).finally(() => { asking = null; }));
    },
  };
}

// The prices of a markdown table on a maker's page: [{ name, cells: { header (lower case): text } }] of every table
// under the first heading `from` reads as, up to the next heading of its level.
export function tablesUnder(text, from) {
  const lines = text.split('\n'), start = lines.findIndex((l) => from.test(l));
  if (start < 0) return [];
  const level = lines[start].match(/^#+/)?.[0] || '';
  const out = [];
  let head = null;
  for (const line of lines.slice(start + 1)) {
    if (level && new RegExp(`^#{1,${level.length}} `).test(line)) break;
    if (!line.startsWith('|')) { head = null; continue; }
    const cells = line.replace(/^\||\|\s*$/g, '').split('|').map((c) => c.trim());
    if (!head) { head = cells.map((c) => c.toLowerCase()); continue; }
    if (cells.every((c) => /^:?-+:?$/.test(c))) continue;
    out.push({ name: cells[0], cells: Object.fromEntries(head.map((h, i) => [h, cells[i] ?? ''])) });
  }
  return out;
}
// A price cell: "$8.00", "$0.20 / MTok<sup>1</sup>" -> 8, 0.2; "-" or nothing -> undefined.
export const dollars = (cell) => { const m = /\$\s*([\d,]*\.?\d+)/.exec(cell || ''); return m ? Number(m[1].replace(/,/g, '')) : undefined; };
