// Pages for plan usage, UI skills, and plugins.
import { $, alive, nativeId } from "./shared.js";
import { h } from "./render.js";
import { LogoMotion } from "./logo-motion.js";
import { usagePage } from "./usage.js";
import { tell } from "./dialog.js";
import { openSettings } from "./settings.js";
import { SESSION_COLORS } from "./theme.js";

export function createPages(context) {
  let usageSyncing = false; // the usage page’s sync bar is under way
  const { renderUsageCard, loadLimits, engineSeg, meterTop, fillBar, loadSettings, showAccount } = context;

  // ---------------------------------------------------------------- full pages (not tied to a session)

  // What shows in place of the conversation: 'usage' (plan usage), 'skills' (UI Skills), 'plugins' (Plugins), or none of them (null: the conversation). A page closes the btw window, which is the conversation's.
  function showPage(name) {
    if (name) context.closeBtw();
    const usage = name === 'usage';
    if (!usage) { context.status.redrawUsagePage = null; stopUsageWait(); }
    context.brandLogo.hold('sync', usage && usageSyncing);
    document.querySelector('main').classList.toggle('usage-mode', usage);
    $('usageView').hidden = !usage;
    $('usageBtn').classList.toggle('on', usage);
    if (name !== 'skills') context.skillsPage.hide();
    if (name !== 'plugins') context.pluginsPage.hide();
    if (name === 'skills') context.skillsPage.show();
    if (name === 'plugins') context.pluginsPage.show();
  }

  let usagePos = { five: 0, cycle: 0, week: 0, month: 0, tok: 0, peek: 'week' }; // how far back each card is paged with its ‹ › (0: the latest); Daily peek's view
  // While the usage page has nothing to draw, the logo turns, large, in its middle, and the sidebar's with it.
  let usageWait = null;
  function stopUsageWait() {
    usageWait?.hold('loading', false);
    usageWait = null;
    context.brandLogo.hold('usage', false);
  }
  function startUsageWait() {
    const box = h('div', 'usage-wait');
    stopUsageWait();
    usageWait = new LogoMotion(box, 'usage-wait');
    usageWait.hold('loading', true);
    context.brandLogo.hold('usage', true);
    $('usageBody').replaceChildren(box);
    return usageWait;
  }
  // `quiet` (opened by itself, on a fresh page): no alert, and nothing asked until the server is connected.
  // `engine`: whose usage (else the one shown last). Every engine's is loaded and drawn the same way, below.
  async function showUsagePage({ quiet = false, engine = context.status.usageEngine } = {}) {
    if (engine !== context.status.usageEngine) {
      context.status.usageEngine = engine;
      localStorage.setItem(context.status.USAGE_ENGINE_KEY, engine);
      renderUsageCard();
    }
    if (context.connected()) loadLimits(engine); // (the one on file may be an old sample; the server asks the engine at most once per 5 minutes)
    drawUsageTabs();
    context.status.redrawUsagePage = null;
    stopUsageWait();
    showPage('usage');
    usagePos = { five: 0, cycle: 0, week: 0, month: 0, tok: 0, peek: usagePos.peek }; // (the view stays as it was left)
    // At once, what this browser drew last time for this server; then what the client has on file (as of
    // its last round of the account's machines, so close to now); then the fresh samples, and after them
    // the fresh cost (one round of the machines at a time), each drawn over the one before: nothing older
    // ever replaces something fresher. (All the client keeps, for good: the cards page back through it; a daemon
    // answering itself has its last 14 days.) What the
    // work cost comes again as the level moves; a server from before the command draws the week bare.
    const kept = keptUsage(engine);
    let samples = kept?.samples || null, forecast = kept?.forecast || null, cost = kept?.cost || null, noPrice = kept?.noPrice || [];
    let fresh = false, costFresh = false, costAt = 0;
    // Nothing to draw yet: the logo turns until there is. What comes mid-turn is drawn as the turn ends (the
    // latest by then): the logo never stops half way.
    let wait = samples ? null : startUsageWait(), ending = false;
    const sharedCost = () => { const c = context.status.levelOf(engine).cost; return c ? { cost: c.rows, noPrice: c.noPrice } : {}; };
    const lacks = () => ({ limits: context.engines.missing(engine, 'usage.limits'), spend: context.engines.missing(engine, 'usage.spend') });
    // (the cost: the card's when it has it, so the two never differ)
    const paint = () => $('usageBody').replaceChildren(usagePage(samples, { forecast, live: context.status.levelOf(engine).limits, cost, noPrice, ...sharedCost(), lacks: lacks(), interval: context.appSettings?.usageInterval || 30, pos: usagePos }));
    const draw = () => {
      if (!samples) return;
      if (!wait) return paint();
      if (ending) return;
      ending = true;
      if (usageWait === wait) stopUsageWait();
      wait.settled().then(() => { wait = null; if (open()) paint(); });
    };
    const open = () => context.status.redrawUsagePage === redraw && !$('usageView').hidden; // (not closed, nor opened again, meanwhile)
    const priced = async () => {
      if (!fresh || Date.now() - costAt < 60 * 1000) return;
      costAt = Date.now();
      const out = await context.post('usageCost', { engine, days: 35 }, { quiet: true }).catch(() => null);
      if (!out?.data) costAt = 0; // (the connection was lost, say: asked again at the next level)
      if (out?.data && open()) { cost = out.data; noPrice = out.noPrice || []; costFresh = true; context.status.gotCost(engine, out); keepUsage(engine, { samples, forecast, cost, noPrice }); draw(); }
    };
    const redraw = () => { draw(); priced(); };
    context.status.redrawUsagePage = redraw;
    draw();
    // (A client from before `cached` answers it only after its round: by then the fresh answer is in, and
    // its cost is not asked for twice at once.)
    context.call('usageHistory', { engine, days: 35, all: true, cached: true }, { quiet: true }).then(async (s) => {
      if (fresh || !s) return;
      const f = s.length ? await context.call('usageForecast', { engine, cached: true }, { quiet: true }) : null;
      if (s.length && open() && !fresh) { samples = s; forecast = f; draw(); }
      const c = fresh ? null : await context.post('usageCost', { engine, days: 35, cached: true }, { quiet: true }).catch(() => null);
      if (!open() || !c?.data || costFresh || !(s.length || c.data.length)) return;
      if (!fresh) samples ||= s; // (a login with no limits to sample: what its work cost is on file all the same)
      cost = c.data;
      noPrice = c.noPrice || [];
      draw();
    });
    const [s, f] = await Promise.all([context.call('usageHistory', { engine, days: 35, all: true }, { quiet }), context.call('usageForecast', { engine }, { quiet: true })]);
    if (!open()) return;
    // Not connected yet (a fresh page): the page opens again once it is (see the connection's handler).
    if (!s) { context.status.redrawUsagePage = null; return; }
    samples = s; forecast = f; fresh = true;
    keepUsage(engine, { samples, forecast, cost, noPrice });
    redraw();
  }
  // The usage page as this browser drew it last, for the server it was on, by engine: drawn at once on opening. Its last
  // 35 days only (the history grows for good, browser storage is small): the rest comes with the client's answer.
  const USAGE_KEPT = 'iro-usage-page';
  const keptPages = () => { try { const k = JSON.parse(localStorage.getItem(USAGE_KEPT) || 'null'); return k?.server === context.serverId() && k.engines || {}; } catch { return {}; } };
  const keptUsage = (engine) => keptPages()[engine] || null;
  function keepUsage(engine, { samples, forecast, cost, noPrice }) {
    const cut = Date.now() - 35 * 24 * 3600 * 1000, page = { samples: samples?.filter((x) => x.t >= cut), forecast, cost: cost?.filter((r) => r[0] >= cut), noPrice };
    try { localStorage.setItem(USAGE_KEPT, JSON.stringify({ server: context.serverId(), engines: { ...keptPages(), [engine]: page } })); } catch {}
  }
  $('usageBtn').onclick = () => (!$('usageView').hidden ? showPage(null) : showUsagePage());
  // A tab per engine this server runs.
  function drawUsageTabs() {
    $('usageProvider').replaceChildren(...engineSeg(context.status.usageEngine, (e) => context.status.usageLabel(e.id), (id) => { if (id !== context.status.usageEngine) showUsagePage({ engine: id }); }));
  }
  // The sync bar beside the page's title: the round of questions the client has out to the account's
  // machines (their samples and costs read, the samples one missed copied to it), as far as the data of
  // their answers has arrived, and in its tooltip who hasn't answered yet. `s`: null when no round is under
  // way; the bar then fades.
  function gotUsageSync(s) {
    const el = $('usageSync');
    el.classList.toggle('on', !!s);
    usageSyncing = !!s;
    context.brandLogo.hold('sync', usageSyncing && !$('usageView').hidden); // (the logo turns while the bar is seen moving)
    el.title = s?.waiting.length ? `Waiting for ${s.waiting.join(', ')}` : '';
    if (!s) return;
    el.replaceChildren(meterTop(s.text + '…', `${s.pct}%`), fillBar('uc-bar', 'uc-fill', s.pct));
  }
  $('usageBack').onclick = () => showPage(null);
  $('settingsBtn').onclick = async () => {
    if (!context.appSettings) await loadSettings();
    if (!context.appSettings) return tell('Not connected to the server right now.');
    // (the pages open from the Settings dialog, which goes)
    openSettings({
      openModal: context.openModal, call: context.call, openSkills: (at) => { context.closeModal(); context.skillsPage.at(at); showPage('skills'); }, openPlugins: () => { context.closeModal(); showPage('plugins'); },
      getSettings: () => context.appSettings,
      colors: Object.keys(SESSION_COLORS), setThemeColor: context.setThemeColor, serverName: () => context.serverName,
      engine: context.sessions[context.current]?.engine, cwd: context.sessions[context.current]?.cwd || context.folders()?.[0],
      nativeSessionId: alive(context.sessions[context.current]) ? nativeId(context.sessions[context.current]) : undefined,
      engines: context.engines.all, openAccount: (id) => { context.closeModal(); showAccount(id); },
    });
  };

  return {
    showUsagePage,
    gotUsageSync,
    showPage,
    drawUsageTabs
  };
}
