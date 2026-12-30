// Model and effort controls, including their keyboard shortcuts.
import { h } from "./render.js";
import { $, alive, meta, covered, typingIn } from "./shared.js";
import { hideLayer, showLayer, placeNear } from "./layer.js";
import { actionFor, matches } from "./keys.js";

export function createModel(context) {
  const { engineSeg, showAccount, switchEngine, stepAnchor } = context;

  // ---------------------------------------------------------------- status line (under the composer)
  // What the terminal status line shows: mode, model @ effort, directory, branch, tokens, cost,
  // time, lines, context use, 5-hour and weekly plan limits, session name and id.

  const EFFORTS = [
    ['low', 'Low', 'Fastest; least thinking'],
    ['medium', 'Medium', 'Balanced'],
    ['high', 'High', 'Thinks more before answering'],
    ['xhigh', 'Extra high', 'Deep thinking for hard problems'],
    ['max', 'Max', 'Everything it has; slowest'],
  ];
  function effortBars(value, efforts = []) {
    const list = efforts.filter((e) => e.id !== 'none');
    const total = list.length || EFFORTS.length;
    const idx = list.findIndex((e) => e.id === value);
    const level = value === 'none' ? 0
      : idx >= 0 ? idx + 1
      : value === 'ultra' ? total
      : ({ minimal: 1 }[value] ?? EFFORTS.findIndex((e) => e[0] === value) + 1);
    const bars = h('span', 'bars' + (value === 'max' || value === 'ultra' ? ` ${value}` : ''));
    for (let i = 1; i <= total; i++) bars.append(h('span', i <= level ? 'on' : ''));
    return bars;
  }

  // Effort: the button shows the level; clicking opens a slider (left = low, right = max).
  function effortSlider(value, onInput, choices = EFFORTS) {
    const wrap = h('div', 'eff-slider');
    const range = h('input');
    range.type = 'range'; range.min = '0'; range.max = String(choices.length - 1); range.step = '1'; range.disabled = choices.length < 2;
    range.value = String(Math.max(0, choices.findIndex((e) => e[0] === value)));
    const ticks = h('div', 'eff-ticks');
    choices.forEach(([, label], i) => {
      const t = h('span', null, label);
      t.style.left = `${(i / Math.max(1, choices.length - 1)) * 100}%`;
      t.onclick = () => { range.value = String(i); paint(); onInput(choices[i][0]); };
      ticks.append(t);
    });
    const desc = h('div', 'eff-desc');
    function paint() {
      const i = Number(range.value);
      range.style.setProperty('--fill', `${(i / Math.max(1, choices.length - 1)) * 100}%`);
      ticks.querySelectorAll('span').forEach((t, j) => t.classList.toggle('on', j === i));
      desc.textContent = choices[i][2];
    }
    range.oninput = () => { paint(); onInput(choices[range.value][0]); };
    paint();
    wrap.append(range, ticks, desc);
    wrap.step = (d) => { range.value = String(Math.min(choices.length - 1, Math.max(0, Number(range.value) + d))); paint(); return choices[range.value][0]; };
    return wrap;
  }
  // Under a list of models (the model panel's, /model's): in `box`, the effort slider of model `value` of picker `v`
  // (engines.js), showing `effort`; `set` gets each one picked. Returns it (null: the model has no efforts).
  function modelEffort(box, v, value, effort, set, keep = false) {
    const levels = v.efforts(value);
    if (!levels.length) { box.replaceChildren(); return null; }
    // (one the model doesn't take: the model's own default, else its first, which `set` gets too unless `keep`;
    // none known yet: left so, until you pick one)
    if ((effort || v.fallback) && !levels.some((e) => e[0] === effort)) {
      const preferred = v.fallback?.(value);
      effort = levels.some((e) => e[0] === preferred) ? preferred : levels[0][0];
      if (!keep) set(effort);
    }
    const slider = effortSlider(effort, set, levels);
    box.replaceChildren(h('div', 'mp-sep'), slider);
    return slider;
  }

  // The model and effort button opens the same panel as ⌥M.
  const MODEL_BTN_TITLE = $('modelBtn').title;
  function refreshModelBtn() {
    const btn = $('modelBtn');
    const s0 = context.sessions[context.current];
    if (!s0) { btn.disabled = true; return; }
    const c = context.engines.label(s0), live = context.connected() && (s0.draft || alive(s0));
    const { name, effort: v, efforts = [], text: label } = c;
    btn.disabled = !live || !!s0.pending || !!c.why;
    btn.title = c.why || MODEL_BTN_TITLE;
    // (redrawn only when it changes: the bars stay as they are while a turn streams, so Ultra's runs its course)
    const shown = `${name}\n${v}\n${label}\n${efforts.map((e) => e.id).join(',')}`;
    if (btn.dataset.shown === shown) return;
    btn.dataset.shown = shown;
    const eff = h('span', 'dd-effort');
    eff.append(effortBars(v, efforts), h('span', 'dd-label', label));
    btn.replaceChildren(h('span', 'dd-label mb-name', name), ...(label ? [eff] : [])); // (a model without effort levels has none to show)
  }

  // The open popover (the model panel): { el, anchor, key(ev), onClose(apply) }. A click elsewhere
  // closes it and applies; another menu opening closes it without.
  let floating = null;
  function closeFloating(apply) {
    if (floating) hideLayer(!!apply);
  }
  function openFloating(el, anchor, opts = {}) {
    const f = { el, anchor, ...opts };
    showLayer(el, { anchor, onClose: (how) => {
      if (floating === f) floating = null;
      el.remove();
      anchor.classList.remove('open');
      f.onClose?.(how === true || how === 'outside');
    } });
    document.body.append(el);
    placeNear(el, anchor.getBoundingClientRect(), { gap: 8, above: true }); // (its button is at the foot of the page)
    anchor.classList.add('open');
    floating = f;
  }

  // ⌥M: models (↑ ↓) and effort (← →) in one panel; Enter applies, Esc cancels. At its top, the provider
  // (each engine's). A draft can change to the other one (applied with the rest); a session
  // that has started stays with its own.
  async function openModelPanel() {
    const anchor = $('modelBtn');
    const s = context.sessions[context.current];
    if (!s || anchor.disabled) return;
    const own = s.engine, switchable = !!s.draft && !s.pending;
    const pop = h('div', 'popover model-pop');
    const tabs = h('div', 'seg mp-tabs'), body = h('div', 'mp-body'); // (the segmented control the usage page's views use)
    tabs.setAttribute('role', 'tablist');
    pop.append(h('div', 'pop-title', 'Model & effort'), tabs, body, h('div', 'pop-hint', '↑ ↓ model · ← → effort · Enter apply · Esc cancel'));
    const tabEls = engineSeg(null, (e) => e.vendor, show, true, own);
    for (const t of tabEls) {
      t.disabled = t.dataset.engine !== own && !switchable;
      if (t.disabled) t.title = 'A session stays with the provider it started on: start a new session for the other';
      t.onmousedown = (ev) => ev.preventDefault(); // (the input keeps the focus, and with it the panel's keys)
    }
    tabs.append(...tabEls);
    // What the panel shows: one provider's models and efforts (`view`), drawn into `body`. Each provider loads on its
    // own, once per panel: a tab shows at once (Loading… until its list comes), and a slow one never holds up the
    // others; its list shows when it comes, if its tab is still the one picked. `view` is null while the tab picked
    // is loading (Enter then applies nothing).
    let view = null, shown = null, closed = false;
    const loading = new Map(), ready = new Map();
    async function engineView(engine) {
      const p = await context.engines.picker(engine === own ? s : { engine, draft: true, cwd: s.cwd });
      return { ...p, index: Math.max(0, p.choices.findIndex((m) => m.value === p.value)),
        ...(p.choices.length ? {} : { fix: ['Runtime & account', () => { closeFloating(false); showAccount(engine); }] }) };
    }
    function load(engine) {
      if (!loading.has(engine)) {
        loading.set(engine, engineView(engine).then((p) => { const v = { engine, ...p }; build(v); ready.set(engine, v); return v; },
          (err) => { loading.delete(engine); throw err; })); // (a failed load is tried again when its tab is picked again)
      }
      return loading.get(engine);
    }
    const place = () => { if (pop.isConnected) placeNear(pop, anchor.getBoundingClientRect(), { gap: 8, above: true }); }; // (each provider's list: its own height)
    async function show(engine) {
      if (shown === engine) return;
      shown = engine;
      tabEls.forEach((t) => { t.classList.toggle('active', t.dataset.engine === engine); t.setAttribute('aria-selected', String(t.dataset.engine === engine)); });
      let v = ready.get(engine);
      view = v?.rows ? v : null;
      if (!v) {
        body.replaceChildren(h('div', 'mp-note', 'Loading…'));
        place();
        try { v = await load(engine); }
        catch (err) { v = null; if (shown === engine && !closed) { body.replaceChildren(h('div', 'mp-note', `Could not load the models: ${err?.message || err}`)); place(); shown = null; } return; }
        if (shown !== engine || closed) return; // (another tab was picked meanwhile, or the panel closed)
        view = v.rows ? v : null;
      }
      body.replaceChildren(...v.el);
      place();
      v.rows?.[v.index].scrollIntoView({ block: 'nearest' });
    }
    // A provider's list (or why it has none), built once: picking its tab again shows it as it was left.
    function build(v) {
      if (!v.choices.length) {
        v.el = [h('div', 'mp-note', v.empty)];
        if (v.fix) { const b = h('button', 'mp-fix', v.fix[0]); b.type = 'button'; b.onclick = v.fix[1]; v.el.push(b); }
        return;
      }
      v.start = v.choices[v.index].value;
      const list = h('div', 'mp-list'), effortBox = h('div');
      v.rows = v.choices.map((m, i) => {
        const r = h('div', 'dd-item');
        const t = h('span', 'dd-rich');
        t.append(h('span', 'dd-label', m.displayName || m.value), h('span', 'dd-desc', m.description || ''));
        r.append(t, h('span', 'dd-check'));
        r.onmousedown = (ev) => { ev.preventDefault(); v.index = i; v.mark(); v.renderEffort(); };
        r.ondblclick = () => closeFloating(true);
        list.append(r);
        return r;
      });
      v.mark = () => v.rows.forEach((r, i) => { r.classList.toggle('hover', i === v.index); r.querySelector('.dd-check').textContent = i === v.index ? '✓' : ''; });
      v.renderEffort = () => {
        const value = v.choices[v.index].value;
        v.slider = modelEffort(effortBox, v, value, v.effort, (x) => { v.effort = x; }, value === v.start);
        effortBox.hidden = !v.slider;
      };
      v.renderEffort();
      v.mark();
      v.el = [list, effortBox];
    }
    await show(own); // (drawn first: the panel opens at the height it has)
    if (context.sessions[context.current] !== s) return;
    openFloating(pop, anchor, {
      key(ev) {
        const act = actionFor(ev, 'model'), v = view;
        if (v?.rows && (act === 'model.next' || act === 'model.prev')) { v.index = (v.index + (act === 'model.next' ? 1 : v.choices.length - 1)) % v.choices.length; v.mark(); v.renderEffort(); v.rows[v.index].scrollIntoView({ block: 'nearest' }); return true; }
        if (v?.slider && (act === 'effort.down' || act === 'effort.up')) { v.effort = v.slider.step(act === 'effort.down' ? -1 : 1); return true; }
        if (ev.key === 'Enter') { closeFloating(true); return true; }
        if (ev.key === 'Escape') { closeFloating(false); return true; }
        return false;
      },
      async onClose(apply) {
        closed = true;
        const v = view;
        if (!apply || !v?.rows) return;
        if (v.engine !== own) switchEngine(s, v.engine);
        await v.apply(v.choices[v.index].value, v.effort, v.start);
      },
    });
    view?.rows?.[view.index].scrollIntoView({ block: 'nearest' });
  }

  $('modelBtn').onclick = () => (floating?.anchor === $('modelBtn') ? closeFloating(true) : openModelPanel());

  // /model: the session's models in a dialog, the effort under them (the levels of the model picked). A click picks a
  // model (↑ ↓ and Enter too), ← → or the slider the effort; Apply, Enter on the picked model or a double click sets both.
  async function showModelDialog() {
    const s = context.sessions[context.current];
    if (!s) return;
    const v = await context.engines.picker(s);
    if (context.sessions[context.current] !== s) return;
    const body = context.openModal('Model');
    if (!v.choices.length) return void body.append(meta(v.empty));
    let index = Math.max(0, v.choices.findIndex((m) => m.value === v.value)), effort = v.effort, slider = null;
    const start = v.choices[index].value;
    const apply = async () => { context.closeModal(); await v.apply(v.choices[index].value, effort, start); };
    const rows = v.choices.map((m, i) => {
      const row = h('div', 'hrow'), t = h('div', 't', m.displayName || m.value);
      t.append(h('span', 'hrow-check'));
      row.append(t, h('div', 'm', m.description || m.value));
      row.onclick = () => { if (i === index && document.activeElement === row) return void apply(); index = i; mark(); drawEffort(); };
      row.ondblclick = apply;
      return row;
    });
    const effortBox = h('div'), go = h('button', 'primary', 'Apply');
    go.type = 'button';
    go.onclick = apply;
    const mark = () => rows.forEach((r, i) => { r.querySelector('.hrow-check').textContent = i === index ? '✓' : ''; });
    const drawEffort = () => { slider = modelEffort(effortBox, v, v.choices[index].value, effort, (x) => { effort = x; }); };
    const actions = h('div', 'modal-actions');
    actions.append(go);
    body.append(...rows, effortBox, actions);
    mark(); drawEffort();
    body.closest('.modal').addEventListener('keydown', (ev) => {
      const act = actionFor(ev, 'model');
      if (slider && (act === 'effort.down' || act === 'effort.up') && !(ev.target instanceof HTMLInputElement)) { ev.preventDefault(); effort = slider.step(act === 'effort.down' ? -1 : 1); }
    });
  }

  // ⇧Tab cycles the permissions through the options the engine marks for it, like the terminal (engines.js).
  const cycleMode = () => { if (context.sessions[context.current]) context.engines.cycle(); };

  // ⌥M is a dead key on some layouts (US Extended: an accent waiting for the next letter). The
  // system starts composing it into the focused field before the page sees keydown, so
  // preventDefault can't stop it. A composition that starts right after ⌥M is ended at once and
  // the field put back as it was; otherwise the accent lands in the input, and keys pressed while it
  // is pending (← → in the panel) reach the page twice.
  let deadKey = null; // { el, value, start, end, until }
  function guardDeadKey() {
    const el = document.activeElement;
    if (!el || !('selectionStart' in el) || el.readOnly) return;
    if (!(deadKey?.el === el && deadKey.composing)) deadKey = { el, value: el.value, start: el.selectionStart, end: el.selectionEnd };
    deadKey.until = Date.now() + 100; // it arrives with the key press, not later (later is typing)
  }
  document.addEventListener('compositionstart', (ev) => {
    if (deadKey?.el !== ev.target) return;
    deadKey.composing = true;
    if (Date.now() > deadKey.until) { deadKey = null; return; }
    setTimeout(() => { const el = deadKey?.el; if (el && document.activeElement === el) { el.blur(); el.focus(); } }); // commits it
  }, true);
  document.addEventListener('compositionend', (ev) => {
    const g = deadKey;
    if (g?.el !== ev.target) return;
    deadKey = null;
    setTimeout(() => {
      if (g.el.value === g.value) return;
      g.el.value = g.value;
      g.el.setSelectionRange(g.start, g.end);
      g.el.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }, true);

  // Each press of a key acts once in a popover: a keydown that isn't a repeat counts only after a
  // keyup of that key (a pending composition can deliver one press twice).
  const keysDown = new Set();
  document.addEventListener('keyup', (ev) => keysDown.delete(ev.code), true);
  window.addEventListener('blur', () => keysDown.clear());

  document.addEventListener('keydown', (ev) => {
    if (floating?.key && !matches('model.panel', ev)) {
      const again = !ev.repeat && keysDown.has(ev.code);
      keysDown.add(ev.code);
      if (again && /^Arrow/.test(ev.key)) { ev.preventDefault(); ev.stopPropagation(); return; }
      if (floating.key(ev)) { ev.preventDefault(); ev.stopPropagation(); return; }
    }
    if (matches('model.panel', ev)) {
      if ($('modal') || covered()) return; // (it opened behind the dialog, and took its keys)
      ev.preventDefault();
      ev.stopPropagation();
      if (ev.altKey) guardDeadKey();
      if (floating?.anchor === $('modelBtn')) closeFloating(true); // ⌥M again closes (and applies)
      else openModelPanel();
      return;
    }
    // Not while typing somewhere else (btw's follow-up, an answer box, the title): ⇧Tab moves focus there.
    const elsewhere = ev.target !== context.input && typingIn(ev.target);
    if (matches('mode.cycle', ev) && !$('modal') && !covered() && !elsewhere) { ev.preventDefault(); cycleMode(); }
    const step = matches('anchor.prev', ev) ? -1 : matches('anchor.next', ev) ? 1 : 0;
    if (step && !$('modal') && !floating && !covered() && !elsewhere) { ev.preventDefault(); stepAnchor(step); }
  }, true);

  return {
    closeFloating,
    refreshModelBtn,
    showModelDialog,
    get floating() { return floating; },
    set floating(value) { floating = value; }
  };
}
