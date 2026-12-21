// Plan usage and what the work cost, over every machine this client reaches: the daemons are asked in rounds (the
// Usage page's sync bar), what they have is kept on this computer (usage-accounts.json, cost-machines.json), samples
// one machine missed are copied to it from another of its account, and the pages' usageHistory, usageForecast, limits
// and usageCost are answered from what is kept. Owns the rounds, those files, and which account and machine each
// connection's daemon is; given the local daemon's folder and socket (its daemon is asked with no tab on it too) and
// the connections (./connections.mjs).
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { askDaemon, reading, olderReading, weekForecast, readJson, later, every } from '../server/shared.mjs';
import { writeAtomic } from './skills.mjs';

export function createUsage({ dir: LOCAL_DIR, sock: LOCAL_SOCK, conns }) {
  const { request, broadcast } = conns;
  // ---- plan usage, evened out between machines ----
  // Every daemon samples its account's plan usage on its own clock, and each misses slots: asleep, off, or
  // refused by the usage API for a while. So whenever a daemon connects, and every USAGE_SYNC_MS after, the
  // daemons this client reaches (the servers it is connected to, and this machine's when one runs, also with
  // no tab on it) show each other what they have, and a slot one lacks and another has is copied over. Only
  // between daemons logged in to the same account of an engine (usage belongs to the account); a daemon from before
  // this (not updated yet) is left out.
  const USAGE_SYNC_MS = Number(process.env.IRO_USAGE_SYNC_MS) || 15 * 60 * 1000;
  let usageSyncing = false, usageSoon = null;
  // A sync in a moment (several asked for in a row make one).
  function syncUsageSoon() {
    if (process.env.IRO_NO_USAGE_SYNC) return; // (tests whose usage page must not see a background round; a page's own round still runs)
    clearTimeout(usageSoon);
    usageSoon = later('usageSync', 3000, syncUsage);
  }
  // One command for this machine's daemon, over a connection of its own: { hello, reply }, or null when none runs.
  // (`part`: as for `request`.)
  async function localOnce(cmd, part) {
    const sock = net.connect(LOCAL_SOCK);
    const r = await askDaemon(sock, cmd, { timeout: 15000, part });
    sock.destroy();
    return r.reply ? r : null;
  }
  // The daemons to ask: those connected, and this machine's own even when no tab shows it. A connected one's
  // answer also says whether its daemon has said hello again or logged in or out since it was asked (`moved`).
  function usageStores() {
    const stores = conns.all().filter((c) => c.up && c.lastHello)
      .map((c) => ({ id: c.id, name: c.host || 'this machine', ask: async (cmd, part) => {
        const { lastHello: hello, signins } = c;
        return { hello, reply: await request(c, cmd, part), moved: () => c.lastHello !== hello || c.signins !== signins };
      } }));
    if (!stores.some((s) => s.id === 'local')) stores.push({ id: 'local', name: 'this machine', ask: localOnce });
    return stores;
  }
  // A round: one question to each of `stores` (`ask(store, part)`, which doesn't reject), all put at once;
  // the answers, in their order. The Usage page shows it as its sync bar while it runs: what the round is
  // for (`text`), how far it is, and who hasn't answered yet. Rounds can overlap (a page asks while the
  // machines are compared): the pages show the one that began first.
  // How far: by the amount of data, not by the number of machines. A machine counts for the length of
  // its answer, which its daemon says just before sending it (`part`, see `request`), and until then for
  // the length of its last answer in such a round (`answered`), or as much as the others when it has never
  // said (a daemon from before this never does: its share comes all at once). A round that sends instead
  // (`toSend(store)`: the length of what goes to it) counts a machine once it has confirmed. The level
  // never goes back: a machine that turns out to have more than last time only slows it.
  const rounds = [];
  const answered = new Map(); // `${the round's text}:${store id}` -> the length of its last answer
  function level(r) {
    const guess = r.parts.map((p) => p.size || p.last).filter(Boolean);
    const even = guess.length ? guess.reduce((a, b) => a + b, 0) / guess.length : 1;
    let all = 0, got = 0;
    for (const p of r.parts) {
      const w = p.size || p.last || even;
      all += w;
      got += p.done ? w : p.size ? Math.min(p.got, p.size) : 0;
    }
    return (r.pct = Math.max(r.pct, Math.floor((got / all) * 100)));
  }
  const syncNow = () => (rounds[0] ? { text: rounds[0].text, pct: level(rounds[0]), waiting: rounds[0].parts.filter((p) => !p.done).map((p) => p.name) } : null);
  let syncTold = '';
  function tellSync() {
    const sync = syncNow(), now = JSON.stringify(sync);
    if (now === syncTold) return; // (a chunk that moved it by less than a percent)
    syncTold = now;
    for (const c of conns.all()) broadcast(c, { type: 'partial', op: 'usageSync', sync });
  }
  async function round(text, stores, ask, toSend) {
    if (!stores.length) return [];
    const r = { text, pct: 0, parts: stores.map((s) => ({ name: s.name, got: 0, size: toSend ? toSend(s) : 0, last: answered.get(`${text}:${s.id}`) || 0, done: false })) };
    rounds.push(r);
    tellSync();
    try {
      return await Promise.all(stores.map(async (s, i) => {
        const p = r.parts[i];
        const a = await ask(s, toSend ? undefined : (got, size) => { p.got = got; p.size = size; tellSync(); });
        p.done = true;
        if (!toSend && p.size) answered.set(`${text}:${s.id}`, p.size);
        tellSync();
        return a;
      }));
    } finally {
      rounds.splice(rounds.indexOf(r), 1);
      tellSync();
    }
  }

  // ---- what the work cost: every machine's totals, kept on this computer ----
  // A daemon prices the answers in its own machine's transcripts, by half hour, and knows of no other
  // machine. This client asks every daemon it reaches (when one connects, every USAGE_SYNC_MS after, and
  // when a Usage page asks) and keeps the totals of them all here, by machine and engine, with the price table
  // that priced them: { machine: { engines: { engine: { prices, slots: { start of the half hour: $ }, tokens: { start of
  // the half hour: [input, cache, output] }, unpriced: { start of the half hour: tokens of models with no price },
  // noPrice: [those models, as of the daemon's last spend] } } } }.
  // (Before 2026-12-15 Claude's were at the top of a machine's, beside `engines`: moved in as they are read.) So a machine's
  // work stays on file while it is out of reach. A half hour's total only grows as its work goes on: the
  // larger of two readings is the later one. (A daemon of a release before the token counts sends $ only.)
  // A daemon counts Claude's last SPAN_DAYS only (that is all a round brings); what is on file here is kept for good.
  const COST_FILE = path.join(LOCAL_DIR, 'cost-machines.json');
  const SPAN_DAYS = 14; // (server/daemon.mjs: KEEP_DAYS)
  const COST_SLOT = 30 * 60 * 1000;
  const costMachine = new Map(); // connection id -> the machine its daemon is on (once it has said)
  let costPull = null; // one round at a time: a second caller waits for the one under way
  function pullCost() { return (costPull ||= pullCostNow().finally(() => { costPull = null; })); }
  const costOnFile = () => readJson(COST_FILE, null) || {};
  async function pullCostNow() {
    const stores = usageStores();
    const answers = await round('Reading what the work cost', stores, (s, part) => s.ask({ type: 'costDump', days: SPAN_DAYS }, part).then((a) => ({ s, d: a?.reply?.data }), () => null));
    const all = costOnFile();
    let changed = false;
    for (const r of answers) {
      const d = r?.d;
      if (!d || !/^[\w-]{8,64}$/.test(d.machine || '')) continue;
      costMachine.set(r.s.id, d.machine);
      const m = (all[d.machine] ||= {});
      for (const [engine, x] of Object.entries(d.engines || {})) {
        if (Array.isArray(x?.slots) && x.slots.length && takeCost(((m.engines ||= {})[engine] ||= { slots: {} }), x)) changed = true;
        const e = m.engines?.[engine], none = Array.isArray(x?.noPrice) ? x.noPrice.filter((s) => typeof s === 'string') : null; // (a daemon from before it: as it was)
        if (e && none && JSON.stringify(none) !== JSON.stringify(e.noPrice || [])) { if (none.length) e.noPrice = none; else delete e.noPrice; changed = true; }
      }
    }
    const none = (m) => !Object.keys(m.engines || {}).length;
    for (const [id, m] of Object.entries(all)) if (none(m)) { delete all[id]; changed = true; }
    if (changed) {
      try { fs.mkdirSync(LOCAL_DIR, { recursive: true }); writeAtomic(COST_FILE, JSON.stringify(all)); } catch {}
    }
    return all;
  }
  // One engine's totals on one machine, as its daemon just gave them (`d`), into those on file (`m`). Whether any changed.
  function takeCost(m, d) {
    const now = Date.now();
    let changed = false;
    // Priced by another table than the totals on file (its prices were mended or added since): the
    // machine's answers have all been priced again, so its totals are taken as they are, lower ones too.
    // (A half hour whose transcripts are gone keeps what it had.)
    const repriced = !!d.prices && m.prices !== d.prices;
    if (repriced) { m.prices = d.prices; changed = true; }
    const count = (a) => (a ? a[0] + a[1] + a[2] : -1);
    for (const row of d.slots) {
      const [t, usd, ...rest] = Array.isArray(row) ? row : [], tok = rest.slice(0, 3), unpriced = rest[3] || 0;
      if (!Number.isFinite(t) || t % COST_SLOT || t > now) continue;
      if (unpriced !== (m.unpriced?.[t] || 0) && (repriced || unpriced > (m.unpriced?.[t] || 0))) { (m.unpriced ||= {})[t] = unpriced; changed = true; }
      if (Number.isFinite(usd) && usd !== m.slots[t] && (repriced || usd >= (m.slots[t] || 0))) { m.slots[t] = usd; changed = true; }
      if (tok.length === 3 && tok.every((n) => Number.isFinite(n) && n >= 0) && count(tok) > count(m.tokens?.[t])) { (m.tokens ||= {})[t] = tok; changed = true; }
    }
    return changed;
  }
  // For the Usage page of connection `c`: $ and tokens of an engine by half hour on every machine on file, whatever
  // account each is logged in to (what you spent in all, not per account), as [[start of the half hour, $,
  // input, cache, output, unpriced], …]; null when its daemon doesn't say which machine it is (an older one). `cached`: what is on file now, without asking the machines first (the page draws
  // that at once, then the fresh totals).
  async function costFor(c, { engine, cached = false } = {}) {
    const all = cached ? costOnFile() : await pullCost();
    // (an older daemon never says which machine it is; one that has, with no work on file yet, still gets the others')
    if (!costMachine.has(c.id)) return null;
    const slots = new Map();
    const at = (t) => slots.get(t) || slots.set(t, [0, 0, 0, 0, 0]).get(t);
    for (const machine of Object.values(all)) {
      const m = machine.engines?.[engine] || {};
      for (const [t, usd] of Object.entries(m.slots || {})) at(Number(t))[0] += usd;
      for (const [t, tok] of Object.entries(m.tokens || {})) tok.forEach((n, i) => { at(Number(t))[i + 1] += n; });
      for (const [t, n] of Object.entries(m.unpriced || {})) at(Number(t))[4] += n;
    }
    return [...slots].map(([t, v]) => [t, ...v]).sort((a, b) => a[0] - b[0]);
  }
  // The models of an engine whose work has no price, on any machine on file (as costFor's totals: run costFor first).
  function noPriceFor(engine) {
    return [...new Set(Object.values(costOnFile()).flatMap((m) => m.engines?.[engine]?.noPrice || []))].sort();
  }

  // ---- plan usage as the pages see it: one history and one level per account of each engine, kept on this computer ----
  // Every daemon samples its account's usage on its own clock and has its own latest reading, so two
  // machines of one account differ: a slot one missed, a slot both took at different moments, a level one
  // learned from a turn the other knows nothing of, and with them the estimate drawn through the samples.
  // So a page doesn't read its daemon's own. This client collects the samples and the level of every
  // daemon it reaches (when one connects, every USAGE_SYNC_MS after, and when a page asks), keeps the best
  // reading of each slot and the newest level here, by account, and answers usageHistory, usageForecast
  // and limits from that, whichever machine the page is on: every page of an account shows the same, and
  // a machine's samples stay on file while it is out of reach. A daemon keeps (and a round brings) the last
  // USAGE_SPAN only; the samples on file here are kept for good.
  const USAGE_STORE = path.join(LOCAL_DIR, 'usage-accounts.json'); // { engine:account: { samples: { t: { five, week } }, live: { t, five, week } | null } }
  const USAGE_SPAN = SPAN_DAYS * 24 * 3600 * 1000;
  let usageAll = readJson(USAGE_STORE, null) || {};
  const saveUsage = () => { try { fs.mkdirSync(LOCAL_DIR, { recursive: true }); writeAtomic(USAGE_STORE, JSON.stringify(usageAll)); } catch {} };
  const accounts = new Map(); // connection id -> { engine: the account its daemon is logged in to (once it has said) }
  const accountIn = (id, engine) => accounts.get(id)?.[engine] || '';
  const saysNone = (l) => !!l && !l.five && !l.week; // (the daemon's engine said it has no limits)
  const without = new Set(); // `${connection id} ${engine}`: there it has none, whatever other machines of the account read
  const knowAccount = (id, engine, account) => accounts.set(id, { ...accounts.get(id), [engine]: account });
  const forgetAccounts = (id) => accounts.delete(id);
  const usageOf = (engine, account) => (usageAll[`${engine}:${account}`] ||= { samples: {}, live: null });
  // (reading, olderReading and weekForecast: server/shared.mjs, which the daemons use too)
  // The level of an account, as a daemon just gave it: kept when it is newer than the one on file, and
  // then shown on the pages of all the account's machines.
  function gotLevel(engine, account, l) {
    const five = reading(l?.five), week = reading(l?.week);
    if (!account || !Number.isFinite(l?.t) || (!five && !week)) return;
    const a = usageOf(engine, account);
    if (a.live && (l.t <= a.live.t || olderReading(five, a.live.five) || olderReading(week, a.live.week))) return;
    a.live = { t: l.t, five, week };
    saveUsage();
    for (const o of conns.all()) if (accountIn(o.id, engine) === account && !without.has(`${o.id} ${engine}`)) broadcast(o, { type: 'partial', op: 'limits', engine, limits: a.live });
  }
  // A daemon's level goes to the pages by way of the account's (see gotLevel): its own may be the older one. Each
  // engine's says whose it is each time; the pages are told of every engine's alike.
  function limitsOf(c, m) {
    const key = `${c.id} ${m.engine}`, none = saysNone(m.limits), same = m.account && accountIn(c.id, m.engine) === m.account && !without.has(key);
    knowAccount(c.id, m.engine, m.account);
    if (none) { without.add(key); broadcast(c, { type: 'partial', op: 'limits', engine: m.engine, limits: m.limits, other: true }); return; }
    without.delete(key);
    gotLevel(m.engine, m.account, m.limits);
    // (`other`: of another account than the one shown, so it takes its place, older or not)
    if (!same) broadcast(c, { type: 'partial', op: 'limits', engine: m.engine, limits: m.account ? usageOf(m.engine, m.account).live : m.limits, other: true });
  }
  let usagePull = null; // one round at a time: a second caller waits for the one under way
  function pullUsage() { return (usagePull ||= pullUsageNow().finally(() => { usagePull = null; })); }
  // Resolves to what each daemon that says whose usage it has answered: [{ ...its store, hello, engine, account, samples }].
  async function pullUsageNow() {
    const stores = usageStores();
    const answers = await round('Reading the usage samples', stores, (s, part) => s.ask({ type: 'usageDump', days: SPAN_DAYS }, part).then((a) => ({ s, a, d: a?.reply?.data }), () => null));
    const now = Date.now();
    let changed = false;
    const got = [];
    const said = answers.flatMap((r) => Object.entries(r?.d?.engines || {}).map(([engine, d]) => ({ r, engine, d })));
    for (const { r, engine, d } of said) {
      if (!d?.account || typeof d.account !== 'string' || !Array.isArray(d.samples)) continue;
      got.push({ ...r.s, hello: r.a.hello, engine, account: d.account, samples: d.samples });
      if (!r.a.moved?.()) knowAccount(r.s.id, engine, d.account); // (else it may be another account's by now: the next sync asks)
      const a = usageOf(engine, d.account);
      let last = null;
      for (const x of d.samples) {
        if (!x || !Number.isFinite(x.t) || x.t > now || x.t < now - USAGE_SPAN) continue;
        // a slot two machines took: the reading that is not the older one, limit by limit
        const had = a.samples[x.t], five = reading(x.five), week = reading(x.week);
        const next = { five: !had?.five || olderReading(had.five, five) ? five || had?.five || null : had.five, week: !had?.week || olderReading(had.week, week) ? week || had?.week || null : had.week };
        if (!next.five && !next.week) continue;
        if (!had || next.five !== had.five || next.week !== had.week) { a.samples[x.t] = next; changed = true; }
        if (!last || x.t > last.t) last = x;
      }
      if (last) gotLevel(engine, d.account, last); // (a daemon's level is never behind its last sample)
    }
    if (changed) saveUsage();
    return got;
  }
  // A page's usageHistory, usageForecast or limits on connection `c`, answered from what is kept here;
  // undefined when its daemon doesn't say whose usage it has (an older one, or not logged in: it answers itself).
  // `cached`: what is on file now, without asking the machines first (whose it is not known: the daemon
  // answers, from its own samples, as it does without `cached`).
  async function usageFor(c, cmd) {
    const engine = cmd.engine, mine = () => accountIn(c.id, engine);
    if (!engine) return undefined;
    if (cmd.cached && cmd.type !== 'limits') return mine() ? historyOf(usageOf(engine, mine()), cmd) : undefined;
    if (cmd.type === 'limits' && mine()) { // the daemon is still asked: that is what makes it look the level up
      const r = await request(c, cmd), account = mine();
      if (!account || saysNone(r.data)) return r.data ?? null;
      if (r.error == null) gotLevel(engine, account, r.data);
      return usageOf(engine, account).live ?? r.data ?? null;
    }
    await pullUsage();
    const account = mine();
    if (!account) return undefined;
    const a = usageOf(engine, account);
    if (cmd.type === 'limits') return usageFor(c, cmd);
    return historyOf(a, cmd);
  }
  // usageHistory (the samples of the last `days`, or all on file with `all`) or usageForecast (from the
  // last SPAN_DAYS), from an account's samples on file.
  function historyOf(a, cmd) {
    const cut = cmd.type !== 'usageHistory' ? Date.now() - USAGE_SPAN : cmd.all ? -Infinity : Date.now() - (Number(cmd.days) || 7) * 24 * 3600 * 1000;
    const samples = Object.entries(a.samples).map(([t, x]) => ({ t: Number(t), five: x.five, week: x.week })).filter((x) => x.t >= cut).sort((x, y) => x.t - y.t);
    return cmd.type === 'usageHistory' ? samples : weekForecast(samples);
  }

  async function syncUsage() {
    if (usageSyncing) return;
    usageSyncing = true;
    try {
      await pullCost().catch(() => null);
      // What each machine lacks, from the samples just read (no machine is asked twice).
      const seen = new Set(); // (a "server" may be this machine's own daemon: ssh to localhost)
      const got = (await pullUsage().catch(() => [])).filter((g) => {
        const key = `${g.hello?.boot}:${g.hello?.pid}:${g.engine}`;
        return !seen.has(key) && seen.add(key);
      });
      const lacking = []; // the machines that miss samples another of their account has
      for (const whose of new Set(got.map((g) => `${g.engine}:${g.account}`))) {
        const group = got.filter((g) => `${g.engine}:${g.account}` === whose);
        if (group.length < 2) continue;
        const all = new Map();
        for (const g of group) for (const x of g.samples) if (!all.has(x.t)) all.set(x.t, x);
        for (const g of group) {
          const have = new Set(g.samples.map((x) => x.t));
          const missing = [...all.values()].filter((x) => !have.has(x.t));
          if (missing.length) lacking.push({ ...g, missing, from: group.filter((o) => o !== g).map((o) => o.name).join(', ') });
        }
      }
      await round('Copying the samples a machine missed', lacking, async (g) => {
        const r = await g.ask({ type: 'usageMerge', engine: g.engine, account: g.account, samples: g.missing }).catch(() => null);
        const added = r?.reply?.data?.added;
        if (added) console.log(`usage history: ${added} sample${added > 1 ? 's' : ''} ${g.name} had missed, copied from ${g.from}`);
      }, (g) => JSON.stringify(g.missing).length);
    } catch (e) {
      console.error(`usage history not compared: ${e.message}`);
    } finally {
      usageSyncing = false;
    }
  }
  every('usageSync', USAGE_SYNC_MS, syncUsage).unref(); // (the tests run it at once: fireClient(port, 'usageSync'))
  return { syncUsageSoon, forgetAccounts, limitsOf, usageFor, costFor, noPriceFor, syncNow };
}
