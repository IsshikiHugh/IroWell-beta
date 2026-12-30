// Session status and the server’s plan-usage readings.
import { h, windowNow, windowMs, windowName, lacksLimit, limitLevel, fmtK } from "./render.js";
import { $, nativeId, alive } from "./shared.js";
import { spentNow } from "./usage.js";
import { sessionColor } from "./theme.js";
import { copyText } from "./modal.js";

export function createStatus(context) {
  const { drawUsageTabs, showUsagePage, refreshModelBtn, loadOverview, renderControls } = context;

  function countdown(iso, days) {
    if (!iso) return '';
    const s = Math.max(0, (new Date(iso) - Date.now()) / 1000);
    const pad = (n) => String(Math.floor(n)).padStart(2, '0');
    return days ? `${pad(s / 86400)}d${pad((s % 86400) / 3600)}h` : `${pad(s / 3600)}h${pad((s % 3600) / 60)}m`;
  }
  // How far into its window a limit is, 0..1, from the reset time and the window's length. Local time
  // on the page's minute clock; the reset time is set again by each new reading (every 5 minutes).
  function windowElapsed(iso, windowMs) {
    if (!iso) return null;
    const left = new Date(iso) - context.clockNow();
    return Number.isFinite(left) ? Math.min(1, Math.max(0, 1 - left / windowMs)) : null;
  }
  // A limit's line on the sidebar's usage card (Usage Glance): what it is, a thin bar and the number, with a small triangle
  // under the bar for how far the reset window has run. Its colour (`level`, render.js limitLevel) is
  // where the limit is heading by its reset, not only how much is used.
  function usageMeter(el, label, pct, extra, title, elapsed, level) {
    el.innerHTML = '';
    el.className = 'uc-meter' + (pct == null ? ' none' : level === 'hot' || level === 'warm' ? ' ' + level : '');
    const time = h('span', 'uc-time');
    if (pct != null && elapsed != null) {
      const tick = h('span', 'uc-tick');
      tick.style.left = `${elapsed * 100}%`;
      time.append(tick);
    }
    const track = h('span', 'uc-track');
    track.append(fillBar('uc-bar', 'uc-fill', Math.min(100, pct || 0)), time);
    // (always three digits, the zeros that fill it up pale: every number as wide, every bar as long)
    const n = pct == null ? '' : String(Math.round(pct)), num = h('span', 'uc-pct', n ? null : '—');
    if (n) num.append(h('span', 'uc-zero', '0'.repeat(Math.max(0, 3 - n.length))), `${n}%`);
    el.append(h('span', null, label), track, num);
    el.title = [title, extra && `resets in ${extra}`].filter(Boolean).join('\n');
  }
  // A meter's line: what it measures, and at its right how far it is (`pct`, as text). (the usage page's sync
  // bar, the update's steps)
  function meterTop(label, pct, tag = 'span') {
    const top = h(tag, 'uc-top');
    top.append(h('span', null, label), h('span', 'uc-pct', pct));
    return top;
  }
  // A meter's bar (`cls`), filled `width`% (its fill: `fillCls`). (the usage card's, the sync bar, the context meter)
  function fillBar(cls, fillCls, width) {
    const bar = h('span', cls), fill = h('span', fillCls);
    fill.style.width = `${width}%`;
    bar.append(fill);
    return bar;
  }
  // Plan limits are per engine and account, not per session: the server keeps one level of each and pushes every newer
  // one (a session finishing a turn, its samples). `levels`: engine -> { limits: { five, week } as ./render.js reads
  // them, at: the server's time of it, forecast: usageForecast's { week }, where the weekly level is heading, asked:
  // whether this page has asked for it yet, cost: what its work cost ({ rows, noPrice } as usageCost gives them; null: not
  // known), costAt: when that was asked last }.
  const levels = new Map();
  const levelOf = (engine) => levels.get(engine) || levels.set(engine, { limits: null, at: 0, forecast: null, asked: false, cost: null, costAt: 0 }).get(engine);
  // The engine whose usage the Usage page shows: picked on the page, kept in this browser. (The card shows every engine's.)
  const USAGE_ENGINE_KEY = 'iro-usage-provider';
  let usageEngine = localStorage.getItem(USAGE_ENGINE_KEY) || '';
  // The engines of this server are known (or others than before): one that isn't there gives way to the first of them.
  function usageEngines() {
    const tabs = $('usageProvider').childElementCount;
    if (!$('usageView').hidden) { drawUsageTabs(); if ($('usageProvider').childElementCount !== tabs) redrawUsagePage?.(); }
    for (const e of context.engineList()) if (!levelOf(e.id).asked) void loadLimits(e.id); // (an engine shown for the first time)
    if (context.engineList().some((e) => e.id === usageEngine)) return renderUsageCard();
    const first = context.engineList()[0]?.id;
    if (!first) return renderUsageCard();
    if ($('usageView').hidden) { usageEngine = first; renderUsageCard(); } else showUsagePage({ quiet: true, engine: first });
  }
  const usageLabel = (id) => context.engineList().find((e) => e.id === id)?.vendor || id;
  // The engines one under another, in the order of the engines (those switched on in Settings): the name with what its work
  // cost today and this week, as under Daily peek, then its limits, those it has. One with neither is left out.
  function renderUsageCard() {
    const groups = [];
    for (const e of context.engineList()) {
      const { limits, forecast, cost } = levelOf(e.id), any = limits?.five || limits?.week;
      if (!any && !cost?.rows.length) continue;
      const g = h('span', 'uc-group', null, { dataset: { engine: e.id } }), head = h('span', 'uc-engine');
      head.append(h('span', null, e.vendor));
      if (cost?.rows.length) {
        const { day, week } = spentNow(cost.rows, context.clockNow()), spent = h('span', 'uc-spent', null, { title: `Today ${day} · this week ${week}\nat API rates` });
        spent.append(h('span', null, day), h('span', null, week));
        head.append(spent);
      }
      g.append(head);
      // (a window whose reset time has passed is over: nothing used in it yet, until a new number arrives)
      for (const key of ['five', 'week']) {
        if (!any || lacksLimit(limits, key)) continue; // (a plan with one limit alone: the other's row is left out)
        const w = windowNow(limits[key], context.clockNow()), ms = windowMs(limits[key], key), name = windowName(limits[key], key);
        const el = h('span', 'uc-meter', null, { dataset: { window: key } });
        usageMeter(el, name.brief, w?.pct, countdown(w?.resets, key === 'week'), name.limit, windowElapsed(w?.resets, ms),
          limitLevel(w, ms, { forecast: key === 'week' ? forecast?.week : null, now: context.clockNow() }));
        g.append(el);
      }
      groups.push(g);
    }
    $('ucList').replaceChildren(...groups);
  }
  function miniMeter(el, label, pct, extra, title) {
    el.innerHTML = '';
    if (pct == null) { el.hidden = true; return; }
    el.hidden = false;
    // Quiet by default: grey until half used, dark amber after that, deep red when nearly full.
    const level = pct >= 85 ? 'hot' : pct >= 50 ? 'warm' : 'ok';
    el.className = 'sb-meter ' + level;
    el.append(h('span', 'sb-lab', label), fillBar('mini', 'mini-fill', Math.min(100, pct)));
    if (extra) el.append(h('span', 'sb-dim', extra));
    el.title = title || '';
  }
  function setItem(id, text, title) {
    const el = $(id);
    el.textContent = text || '';
    el.hidden = !text;
    el.title = title || '';
  }
  function renderStatus() {
    const s = context.sessions[context.current];
    renderUsageCard();
    $('statusbar').hidden = !s;
    document.querySelector('.head-sub').hidden = !s || s.draft;
    renderWorkplace(s && !s.draft ? s.stats?.work : null);
    if (!s) return;
    const st = s.stats || {};
    refreshModelBtn();
    setItem('sb-dir', `${context.tilde(st.cwd || s.cwd || '')}${st.branch ? ' · ' + st.branch : ''}`, `${st.cwd || s.cwd}${st.branch ? '\ngit branch: ' + st.branch : ''}`);
    // (cut short at its start, style/header.css: the folder's own name and the branch are what tell it apart)
    const dir = $('sb-dir');
    if (dir.textContent) dir.replaceChildren(h('bdi', null, dir.textContent));
    const se = st.session;
    setItem('sb-tokens', se ? `↑${fmtK(se.inTok)} ↓${fmtK(se.outTok)}` : '', 'tokens in / out this session');
    setItem('sb-cost', se && se.cost != null ? `$${(se.cost || 0).toFixed(2)}` : '', 'this session at API rates');
    setItem('sb-time', se ? `⏱ ${context.activity.fmtSecs((se.durationMs || 0) / 1000)}` : '', 'session duration');

    const ctx = st.ctx;
    miniMeter($('sb-ctx'), 'Context', ctx?.pct, ctx ? `${fmtK(ctx.used)} / ${fmtK(ctx.max)}` : '', ctx ? `context window: ${fmtK(ctx.used)} of ${fmtK(ctx.max)} tokens · click for details` : '');
    // (an engine that can't say: greyed out, with the reason)
    const unsaid = context.engines.missing(s, 'context');
    if (unsaid) miniMeter($('sb-ctx'), 'Context', 0, '', unsaid);
    $('sb-ctx').classList.toggle('off', !!unsaid);
    const sid = $('sb-sid');
    const id = st.nativeSessionId || nativeId(s);
    sid.innerHTML = '';
    sid.hidden = !id;
    sid.title = id ? `Session ID ${id} (click to copy)` : '';
    if (id) {
      const dot = h('span', 'sid-dot');
      dot.style.background = sessionColor(s.color) || 'var(--base-fill)'; // the session's colour, as in the sidebar
      const copy = h('span', 'sid-copy');
      copy.innerHTML = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="5" width="9" height="9" rx="1.5"/><path d="M11 5V3.5A1.5 1.5 0 0 0 9.5 2h-6A1.5 1.5 0 0 0 2 3.5v6A1.5 1.5 0 0 0 3.5 11H5"/></svg>';
      sid.append(dot, h('span', null, id.slice(0, 8)), copy); // the short form; the copy is the full id
    }
  }
  // Beside the title: the git worktree the session works in (named when it isn't the session folder's own
  // checkout) and its branch. `w`: stats.work (daemon: workplace()), null outside git.
  const BRANCH_ICON = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><circle cx="4.5" cy="3.5" r="1.5"/><circle cx="4.5" cy="12.5" r="1.5"/><circle cx="11.5" cy="5" r="1.5"/><path d="M4.5 5v6M11.5 6.5c0 3-7 2.5-7 4.5"/></svg>';
  function renderWorkplace(w) {
    const el = $('sb-work');
    el.hidden = !w;
    if (!w) return;
    const name = w.root.split('/').pop();
    el.innerHTML = w.other && name !== w.branch ? '<span class="wt"></span>' : '';
    el.firstChild?.append(name);
    if (w.branch) { el.insertAdjacentHTML('beforeend', BRANCH_ICON); el.append(h('span', null, w.branch)); }
    else if (!el.firstChild) el.append(h('span', 'wt', name));
    el.title = `${w.other ? 'Worktree' : 'Folder'}: ${w.root}${w.branch ? `\nBranch: ${w.branch}` : ''}`;
  }
  $('sb-sid').onclick = () => {
    const id = nativeId(context.sessions[context.current]);
    if (id) copyText(id, $('sb-sid'), 'Session ID copied');
  };


  // The page also asks for the level every 5 minutes while in view, and on coming back to it; the server asks the
  // engine at most once per 5 minutes. (`levels`: above, at the usage card)
  let redrawUsagePage = null; // set while the plan usage page is open
  // `other`: of another account than the one shown, so it takes its place whenever it was read.
  function gotLimits(l, engine, other = false) {
    const now = levelOf(engine);
    if (!other && (!l || l.t <= now.at)) return;
    now.limits = l; now.at = l?.t || 0;
    loadCost(engine); // (the level moved: work was done)
    renderUsageCard();
    if (engine === usageEngine) redrawUsagePage?.();
  }
  // What the work cost, for the card and the Usage page alike: asked for with every level, at most once a minute (the
  // server's machines are read for it); the first time what is on file is shown while they are.
  async function loadCost(engine) {
    const now = levelOf(engine);
    if (!context.connected() || context.engines.missing(engine, 'usage.spend') || Date.now() - now.costAt < 60 * 1000) return;
    now.costAt = Date.now();
    const ask = async (cached) => {
      const r = await context.post('usageCost', { engine, days: 35, ...(cached ? { cached } : {}) }, { quiet: true }).catch(() => null);
      if (!cached && !r?.data) now.costAt = 0; // (the connection was lost, say: asked again once it is back)
      if (r?.data && levels.get(engine) === now && !(cached && now.cost)) { gotCost(engine, r); if (engine === usageEngine) redrawUsagePage?.(); }
    };
    if (!now.cost) void ask(true);
    await ask(false);
  }
  function gotCost(engine, { data, noPrice = [] }) { levelOf(engine).cost = { rows: data, noPrice }; renderUsageCard(); }
  // One engine's level, or (none named) that of every engine shown.
  async function loadLimits(engine) {
    if (!engine) return void Promise.all(context.engineList().map((e) => loadLimits(e.id))); // (none known yet: usageEngines loads them once they are)
    levelOf(engine).asked = true;
    void loadCost(engine);
    context.call('usageForecast', { engine, cached: true }, { quiet: true }).then((f) => { if (f) { levelOf(engine).forecast = f; renderUsageCard(); } });
    gotLimits(await context.call('limits', { engine }, { quiet: true }), engine);
  }
  const STALE_LIMITS = 5 * 60000;
  // (`at` is a server's time: the reading's)
  const comeBack = () => { if (context.connected() && document.visibilityState === 'visible' && context.engineList().some((e) => Date.now() - context.activity.skew - levelOf(e.id).at > STALE_LIMITS)) loadLimits(); };
  document.addEventListener('visibilitychange', comeBack);
  document.addEventListener('visibilitychange', () => { if (context.connected() && document.visibilityState === 'visible') loadOverview(); }); // (not polled while hidden)
  // While the page is in view, a new reading every 5 minutes: keeps the numbers and the reset times right.
  setInterval(() => { if (context.connected() && document.visibilityState === 'visible') loadLimits(); }, STALE_LIMITS);
  window.addEventListener('focus', comeBack);
  async function pollStats() {
    const sid = context.current;
    const s = context.sessions[sid];
    if (!context.connected() || !alive(s)) return renderStatus();
    const told = s.statsTold;
    const st = await context.call('stats', { sid }, { quiet: true });
    // (not over stats the server sent meanwhile: this answer may be from before them, a turn's end say)
    if (st && context.sessions[sid] && context.sessions[sid].statsTold === told) { context.sessions[sid].stats = st; if (sid === context.current) renderControls(); }
  }
  setInterval(() => { if (context.current) renderStatus(); }, 30000); // countdowns

  return {
    usageEngines,
    loadLimits,
    gotLimits,
    gotCost,
    meterTop,
    renderUsageCard,
    pollStats,
    renderStatus,
    fillBar,
    get redrawUsagePage() { return redrawUsagePage; },
    set redrawUsagePage(value) { redrawUsagePage = value; },
    get levels() { return levels; },
    get usageEngine() { return usageEngine; },
    set usageEngine(value) { usageEngine = value; },
    get USAGE_ENGINE_KEY() { return USAGE_ENGINE_KEY; },
    get levelOf() { return levelOf; },
    get usageLabel() { return usageLabel; }
  };
}
