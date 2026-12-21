// Plan usage and spend, kept the same way for every engine. An engine only answers two questions: how full the
// limits of its plan are now (its windows), and what its work on this machine used (rows read off its own records).
// The samples on the clock, the level on screen and the totals by half hour are made here, so the Usage page has one
// kind of data to draw, whichever engine it is of.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { olderReading, reading, weekForecast } from './shared.mjs';

// What a machine keeps of its samples: the last KEEP_DAYS. client.mjs collects them on the computer it runs on and
// keeps them there for good.
export const KEEP_DAYS = 14;
const KEEP = KEEP_DAYS * 24 * 3600 * 1000;
const DAY_MIN = 24 * 60;

// A level: { t, five, week }, the two limits a plan is shown by, each a reading ({ pct, resets, minutes? }) or null.
// `five` is its short window (5 hours, unless `minutes` says otherwise), `week` its long one (7 days).
// `windows`: an engine's, as in its contract ([{ used, resets?, minutes? }], the times in ms); of several of a kind the
// shortest is shown, and the first of two as long. One that doesn't say how long it is goes by when it resets.
export function levelOf(windows, t = Date.now()) {
  const long = (w) => (w.minutes != null ? w.minutes > DAY_MIN : w.resets - t > DAY_MIN * 60e3);
  const pick = (list, usual) => {
    const w = list.reduce((a, b) => (a && (a.minutes ?? usual) <= (b.minutes ?? usual) ? a : b), null);
    return w && reading({ pct: w.used, resets: w.resets != null ? new Date(w.resets).toISOString() : null, ...(w.minutes && w.minutes !== usual ? { minutes: w.minutes } : {}) });
  };
  return { t, five: pick(windows.filter((w) => !long(w)), 300), week: pick(windows.filter(long), 7 * DAY_MIN) };
}
// Whose usage it is, as the machines tell each other (the account itself is not passed on); '' when not known.
export const accountKey = (...who) => (who.some(Boolean) ? createHash('sha1').update(who.map((x) => x || '').join('\n')).digest('hex').slice(0, 16) : '');

// An older level: either limit's reading is older.
const isOlder = (l, than) => olderReading(l.five, than?.five) || olderReading(l.week, than?.week);
// (every interval Settings offers is a multiple of 5 minutes, and so is every sample on the clock)
const onSlot = (t) => { const d = new Date(t); return d.getMinutes() % 5 === 0 && !d.getSeconds() && !d.getMilliseconds(); };

// The samples and the level of one account of an engine. `file`: the samples, a line each; `write`: a whole file at
// once; `off()`: this daemon must not write them (an update has begun: the new daemon keeps the history, one writer
// only); `idle`: nothing is recorded (a test that brings its own history); `told(level)`: a newer level is here.
export function usageStore({ file, write, off = () => false, idle = false, told, log }) {
  const read = () => {
    let lines = [];
    try { lines = fs.readFileSync(file, 'utf8').split('\n'); } catch {}
    const out = [];
    for (const l of lines) { if (!l) continue; try { out.push(JSON.parse(l)); } catch {} } // (unreadable lines skipped)
    return out;
  };
  const save = (samples) => write(file, samples.map((x) => JSON.stringify(x) + '\n').join(''));
  let last = read().at(-1) || {}; // the newest sample on file
  let level = last.t ? { t: last.t, five: last.five, week: last.week } : null;
  const store = {
    // The level on screen: the newest reading there is; with neither limit when the engine said it has none (null: not
    // known). Every change is told; nothing on the page polls.
    level: () => level,
    setLevel(l) {
      if (!l || (!l.five && !l.week && level && !level.five && !level.week) || (level && (l.t <= level.t || isOlder(l, level)))) return;
      level = { t: l.t, five: l.five, week: l.week };
      told(level);
    },
    lastAt: () => last.t || 0,
    record(l) {
      // (a reading may be from before its window's reset, of an engine not used since: no reading of the time it is kept for)
      const now = (w) => (w?.resets && Date.parse(w.resets) <= l.t ? null : w);
      if (l) l = { t: l.t, five: now(l.five), week: now(l.week) };
      if (idle || !l || (!l.five && !l.week) || l.t <= (last.t || 0) || isOlder(l, last)) return;
      last = { t: l.t, five: l.five, week: l.week };
      try { fs.appendFileSync(file, JSON.stringify(last) + '\n'); } catch {}
    },
    // The samples of the last `days` (at most KEEP_DAYS), only those on the clock: an older daemon still running its
    // busy sessions (see "rolling updates") wrote one at every turn end, and those would show as stray points in the charts.
    history(days) {
      const cut = Date.now() - Math.min(KEEP_DAYS, days) * 24 * 3600 * 1000;
      return read().filter((x) => x.t >= cut && onSlot(x.t));
    },
    forecast: () => weekForecast(read()),
    // Samples another machine took (same account: its daemon asks on its own clock) for the slots this one has none
    // for: asleep, off, or refused at the time. client.mjs carries them over (usageDump / usageMerge). Returns how many were new.
    merge(samples) {
      if (off() || !Array.isArray(samples)) return 0;
      const now = Date.now(), all = read(), have = new Set(all.map((x) => x.t));
      let added = 0;
      for (const x of samples) {
        if (!x || !Number.isFinite(x.t) || x.t > now || x.t < now - KEEP || !onSlot(x.t) || have.has(x.t)) continue;
        const five = reading(x.five), week = reading(x.week);
        if (!five && !week) continue;
        all.push({ t: x.t, five, week });
        have.add(x.t);
        added++;
      }
      if (!added) return 0;
      all.sort((a, b) => a.t - b.t);
      save(all);
      last = all[all.length - 1];
      store.setLevel(last); // (when it is newer than the level on screen)
      log(`usage: ${added} sample(s) from another machine`);
      return added;
    },
    prune() {
      if (off()) return;
      const all = read(), keep = all.filter((x) => x.t >= Date.now() - KEEP);
      if (keep.length < all.length) try { save(keep); } catch {}
    },
  };
  return store;
}

// The totals of an engine's records on this machine by half hour: () => [[start of the half hour, $, input, cache,
// output, unpriced], …] (those with any), oldest first. input: the tokens not cached; cache: those read from it and
// written to it; unpriced: the tokens of models with no price here, which the $ leave out.
// `files()`: the records, [path, its stat]; `read(path, rows)`: puts what each answer in one used in `rows` (a Map: the
// answer's id -> [time, $, input, cache, output, unpriced]), throwing when it can't go on. A file is read again only when
// it has changed, and an answer copied into another (a resumed or branched session) counts once. `days`: only the last so many.
export const COST_SLOT = 30 * 60 * 1000;
export function tally({ days = Infinity, ...of }) {
  const all = answers(of);
  let run = null; // one scan at a time: a second caller waits for the one under way
  return () => (run ||= all({ from: Date.now() - days * 24 * 3600 * 1000 }).then((rows) => {
    const slots = new Map();
    for (const [t, ...v] of rows) add(slots, t, v);
    return total(slots);
  }).finally(() => { run = null; }));
}
// The answers themselves: ({ from, to }) => [[time, …], …], as `read` put them; `only(path)`: of these records alone.
export function answers({ files, read, log, version = () => '' }) {
  const cache = new Map(); // path -> { mtimeMs, size, rows, priced: the version of the prices it was priced by }
  const rowsOf = async (file, st) => {
    const had = cache.get(file);
    if (had && had.mtimeMs === st.mtimeMs && had.size === st.size && had.priced === version()) return had.rows;
    const rows = new Map();
    try { await read(file, rows); } catch (e) {
      log('cost: cannot read', file, e.message);
      return rows; // (what was read, not kept: the file is read again next time)
    }
    cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, rows, priced: version() });
    return rows;
  };
  return async ({ from = 0, to = Date.now(), only = null } = {}) => {
    const list = (await files()).filter(([, st]) => st.mtimeMs >= from), seen = new Set(), out = [];
    for (const [file, st] of list) if (!only || only(file)) for (const [id, row] of await rowsOf(file, st)) {
      if (row[0] < from || row[0] > to || seen.has(id)) continue;
      seen.add(id);
      out.push(row);
    }
    const listed = new Set(list.map(([f]) => f));
    if (!only) for (const f of cache.keys()) if (!listed.has(f)) cache.delete(f);
    return out;
  };
}
function add(slots, t, v) {
  const at = Math.floor(t / COST_SLOT) * COST_SLOT, sum = slots.get(at) || slots.set(at, [0, 0, 0, 0, 0]).get(at);
  for (let i = 0; i < 5; i++) sum[i] += v[i] || 0;
}
const total = (slots) => [...slots].filter(([, v]) => v.some((n) => n > 0)).map(([t, v]) => [t, ...v]).sort((a, b) => a[0] - b[0]);
// The same totals of what an engine's contract gives (its op `spend`).
export function slotsOf(rows) {
  const slots = new Map();
  for (const { at, tokens: { input, output, cached = 0, written = 0 }, cost } of rows) add(slots, at, [cost, input - cached - written, cached + written, output, cost == null ? input + output : 0]);
  return total(slots);
}

// The usage of an engine: `id`; `ask({ costly })`: { account: the key of whose it is ('': not known), windows, retry? }
// (its contract's limits); `up()`: whether it runs here and is signed in, so that asking starts nothing; `spend()`: the
// totals by half hour; `prices`: which price table made them (a function: as of the last spend); `noPrice()`: the models
// of that spend whose answers have no price; `gap`: it is asked at
// most once per gap, whoever asks (the sampler, a page). Each account's samples are in a file of their own, so a login
// changed here leaves the other's alone; until the engine has said whose it is, it is the last one's.
// An ask that brings nothing (it threw, or said to wait) is made again a gap later, then two, then three, then no more
// until the next sample's slot (or its `retry`, if later). Once no ask is left that would come before the slot ends, it
// is asked once the costly way (a message, for Claude: see its limits).
export function engineUsage({ id, dir, ask, up, spend, prices = '', noPrice = () => [], gap, idle, told, log, ...files }) {
  const name = new RegExp(`^usage-${id.replace(/[^\w-]/g, '\\$&')}-([0-9a-f]{16}|none)\\.jsonl$`);
  const age = (f) => { try { return fs.statSync(`${dir}/${f}`).mtimeMs; } catch { return 0; } };
  const known = () => { try { return fs.readdirSync(dir).filter((f) => name.test(f)).sort((a, b) => age(b) - age(a)); } catch { return []; } };
  const open = (account) => {
    const file = `${dir}/usage-${id}-${account || 'none'}.jsonl`;
    return usageStore({ file, idle, log, ...files, told: (level) => told(me.account, level) });
  };
  const was = name.exec(known()[0] || '')?.[1];
  const RETRY = [1, 2, 3].map((n) => n * gap);
  const span = (t) => (t < 60000 ? `${Math.round(t / 1000)} s` : `${Math.round(t / 60000)} min`);
  let asking = null, askedAt = 0;
  let fails = 0, nextAt = 0, retryAt = 0; // the asks in a row that brought nothing, when the next may go, and when the engine said it may
  let slotNow = 0, slotCostly = 0; // the slot those asks are for, and the one it was asked the costly way for
  const me = {
    id, spend, account: was && was !== 'none' ? was : '', store: null,
    get prices() { return typeof prices === 'function' ? prices() : prices; }, // (of the last spend: an engine may tell it with its rows)
    get noPrice() { return noPrice(); }, // (the models of the last spend with answers that have no price)
    // Whose it is, as the engine says (asked, or when its login changes).
    know(account) {
      if (account === undefined || account === me.account) return;
      me.account = account;
      me.store = open(account);
      told(account, me.store.level());
    },
    // A reading as the engine reports it (asked, or by itself). `account`: undefined when it doesn't say.
    got({ account, windows }) {
      me.know(account);
      me.store.setLevel(levelOf(windows));
    },
    // Asked at most once per `gap` (`least`), whoever asks; the answer is told when it is news.
    ask(least = gap) {
      const now = Date.now();
      if (asking || now - askedAt < least || now < Math.max(nextAt, retryAt)) return asking || Promise.resolve();
      askedAt = now;
      return (asking = Promise.resolve().then(() => ask()).then((r) => {
        me.know(r.account);
        if (r.retry) { retryAt = r.retry; throw new Error(`not before ${new Date(r.retry).toISOString()}`); }
        fails = 0;
        nextAt = 0;
        me.got(r);
      }).catch((e) => {
        nextAt = fails < RETRY.length ? Date.now() + RETRY[fails] : Infinity;
        fails++;
        const next = Math.max(nextAt, retryAt);
        log(`usage of ${id}: nothing (${e.message}), ${next === Infinity ? `after ${fails} asks: not asked again` : `asked again in ${span(next - Date.now())}`}`);
      }).finally(() => { asking = null; }));
    },
    // One sample per interval (`every`, in minutes: Settings), stamped with its slot on the local clock (:00 and :30), even
    // when it was filled late (refused at :30, answered at :35), so the charts only ever show samples on the clock. The
    // sampler looks every minute, so a slot a sleeping laptop, a restart or a failed ask missed is filled as soon as it can
    // be. The level on screen will do if it was read within the slot (a session's turn ended in it).
    async sample(slot, every) {
      if (idle || !up()) return;
      if (slotNow !== slot) { slotNow = slot; fails = 0; nextAt = 0; }
      if (me.store.lastAt() >= slot) return;
      await me.ask(Math.min(gap, Date.now() - slot));
      let l = me.store.level();
      if (!(l && l.t >= slot) && slotCostly !== slot && Math.max(nextAt, retryAt) >= slot + every * 60e3) {
        slotCostly = slot;
        log(`usage of ${id}: asked the costly way`);
        try { const r = await ask({ costly: true }); me.got(r); } catch (e) { log(`usage of ${id}: nothing the costly way either (${e.message})`); }
        l = me.store.level();
      }
      if (l && l.t >= slot) me.store.record({ ...l, t: slot });
    },
  };
  me.store = open(me.account);
  return me;
}
