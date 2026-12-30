// What the engines behind the sessions can do, as each declares it (server/engines/contract.mjs): the page asks
// `missing(session, feature)` and draws its controls from what the engine says it has (models, efforts, permissions).
// Nothing here knows which engine it is.
import { h } from './render.js';
import { enhanceSelect } from './dropdown.js';

// How an option is coloured: by how much it lets through (the dots of the permission modes, style/dialogs.css).
const TONE = { ask: 'default', auto: 'acceptEdits', open: 'bypassPermissions' };

// `open()`: the session shown, { s, sid }. `mount(el)` puts the permissions control in the status line. `changed(list)`
// draws the controls again (list: the engines themselves are new, and so is a draft's choice of them). `enabled(id)`:
// whether Settings has it switched on; `list` is those alone (the page offers no other), `all` every one (Settings).
export function createEngines({ call, open, defaults, enabled, mount, changed, ask, toast, modeView, modeItem }) {
  let list = [];
  const asked = new Map(); // `${engine} ${op} ${cwd}` -> a promise of the answer
  const known = new Map(); // the same -> the answer
  const of = (s) => list.find((e) => e.id === (typeof s === 'string' ? s : s?.engine)) || null;
  // Why the session (or a draft of its engine) lacks a feature; '' when it has it.
  function missing(s, feature) {
    const engine = of(s);
    if (!engine) return '';
    const own = s.narrowed?.[feature];
    if (own) return own;
    const says = engine.supports[feature];
    return says === true ? '' : says?.why || `${engine.label} has no such thing`;
  }
  async function load() {
    const got = await call('engines', {}, { quiet: true, failed() {} }); // (an older server has no such command)
    list = got || [];
    asked.clear(); known.clear();
    changed(true);
  }
  // What an engine says about its models or permissions in a folder; asked once. A failure is asked again next time.
  function told(s, op) {
    const k = `${s.engine} ${op} ${s.cwd}`;
    if (!asked.has(k)) asked.set(k, call('engine', { engine: s.engine, op, args: { cwd: s.cwd } }, { quiet: true, failed() {} }).then((r) => {
      if (r) { known.set(k, r); changed(); } else asked.delete(k);
      return r || null;
    }));
    return asked.get(k);
  }
  const answer = (s, op, feature) => {
    if (missing(s, feature)) return null;
    void told(s, op);
    return known.get(`${s.engine} ${op} ${s.cwd}`) || null;
  };

  // What a session runs, or a draft will: what was picked, else its engine's default here (Settings), else the engine's own.
  function running(s) {
    const models = answer(s, 'models', 'model.list')?.models || [], def = s.draft ? defaults(s.engine) : {};
    const model = s.choice?.model || (s.draft ? def.model : s.settings?.model) || known.get(`${s.engine} models ${s.cwd}`)?.default || '';
    const m = models.find((x) => x.id === model);
    const effort = s.choice?.effort || (s.draft ? def.effort : s.choice?.model && s.choice.model !== s.settings?.model ? '' : s.settings?.effort) || m?.effort || '';
    return { models, model, effort: m?.efforts?.some((e) => e.id === effort) ? effort : '', name: m?.label || model };
  }
  // What a new session is started with.
  const picked = (s) => {
    const def = defaults(s.engine), out = {};
    for (const [k, f] of [['model', 'model.list'], ['effort', 'model.list'], ['access', 'access']]) { const v = s.choice?.[k] || def[k]; if (v && !missing(s, f)) out[k] = v; }
    return out;
  };
  // The Model & effort button: what it shows, and why it can't be opened ('': it can).
  function label(s) {
    const { name, effort, models, model } = running(s);
    const why = missing(s, 'model.list') || (s.draft ? '' : missing(s, 'model.switch'));
    const efforts = models.find((m) => m.id === model)?.efforts || [];
    return { name: name || 'Model', effort, efforts, text: efforts.find((e) => e.id === effort)?.label || '', why };
  }
  // The model panel's side for an engine (app.js openModelPanel).
  async function picker(s) {
    const why = missing(s, 'model.list');
    if (why) return { choices: [], empty: why };
    if (!await told(s, 'models')) return { choices: [], empty: `${of(s).label} gives no list of models here` };
    const { models, model, effort } = running(s), find = (id) => models.find((m) => m.id === id);
    return { choices: models.map((m) => ({ value: m.id, displayName: m.label, description: m.description })), value: model, effort,
      efforts: (id) => (find(id)?.efforts || []).map((e) => [e.id, e.label, '']), fallback: (id) => find(id)?.effort,
      async apply(next, level) {
        if (next === model && level === effort) return;
        const { s: at, sid } = open(), choice = { ...(next !== model ? { model: next } : {}), ...(level ? { effort: level } : {}) };
        if (at.draft) { at.choice = { ...at.choice, ...(next !== model ? { effort: undefined } : {}), ...choice }; return changed(); }
        await call('choose', { sid, ...choice });
      } };
  }

  // ---- permissions: one control, a dropdown for each group of options ----
  const box = h('span', 'engine-access');
  let drawn = '', menus = [];
  const accessOf = (s) => s.choice?.access || (s.draft ? defaults(s.engine).access : s.settings?.access) || answer(s, 'access', 'access')?.default || {};
  function render() {
    const { s } = open();
    if (!s) { box.remove(); drawn = ''; return; }
    if (!box.isConnected) mount(box);
    const why = missing(s, 'access'), groups = answer(s, 'access', 'access')?.groups || [];
    const shape = JSON.stringify([s.engine, why, groups]);
    if (drawn !== shape) {
      drawn = shape;
      box.replaceChildren();
      menus = (why || !groups.length ? [{ id: '', label: 'Permissions', options: [{ id: '', label: 'Permissions' }] }] : groups).map((g) => {
        const select = h('select', null, null, { dataset: { group: g.id }, 'aria-label': g.label });
        for (const o of g.options) select.append(h('option', null, o.label, { value: o.id, title: o.disabled || o.description || '', disabled: !!o.disabled, dataset: { tone: TONE[o.tone] || 'default' } }));
        select.onchange = () => choose(g, select.value);
        box.append(select);
        return { g, select, menu: enhanceSelect(select, { className: 'dd-modepick', button: modeView, item: modeItem }) };
      });
    }
    const now = accessOf(s), off = !!s.pending || (!s.draft && (s.closed || s.state === 'ended'));
    for (const { g, select, menu } of menus) {
      select.value = now[g.id] ?? g.options[0].id;
      select.disabled = !!why || off || !g.id;
      select.title = why || [g.label, missing(s, 'ask.permission') && `It doesn’t ask while it runs (${missing(s, 'ask.permission')}): this decides`].filter(Boolean).join('\n');
      menu.refresh();
    }
  }
  async function choose(group, option) {
    const { s, sid } = open(), o = group.options.find((x) => x.id === option);
    if (o.confirm && !await ask(o.confirm, { ok: o.label })) return render();
    const access = { ...accessOf(s), [group.id]: option };
    if (s.draft) { s.choice = { ...s.choice, access }; return changed(); }
    const was = s.choice;
    s.choice = { ...s.choice, access }; // (taken as set at once: a second ⇧Tab goes one further)
    const r = await call('setAccess', { sid, access });
    if (r === undefined && s.choice.access === access) s.choice = was;
    changed();
    if (r) toast(o.label + (r.from === 'next' ? ' · from your next message' : ''), menus.find((m) => m.g.id === group.id)?.menu.button || box);
  }
  // /permissions: its dropdown opens, the one ⇧Tab goes through when there are several. Returns why it can't ('' when it did).
  async function openAccess() {
    const { s } = open();
    if (!await told(s, 'access')) return `${of(s).label} gives no permissions here`;
    if (open().s !== s) return ''; // (another session was opened meanwhile)
    render();
    const m = menus.find((x) => x.g.options.some((o) => o.cycle)) || menus[0];
    if (!m?.g.id) return `${of(s).label} gives no permissions here`;
    return m.menu.open() ? '' : s.pending ? 'The session is still starting' : 'The session has stopped: reattach it to change its permissions';
  }
  // ⇧Tab: the next of the options that take part.
  function cycle() {
    const { s } = open(), m = menus.find((x) => x.g.options.some((o) => o.cycle));
    if (!m || m.select.disabled) return;
    const ring = m.g.options.filter((o) => o.cycle && !o.disabled);
    void choose(m.g, ring[(ring.findIndex((o) => o.id === accessOf(s)[m.g.id]) + 1) % ring.length].id);
  }

  return {
    of, missing, load, label, picker, picked, render, cycle, openAccess, get all() { return list; }, get list() { return list.filter((e) => enabled(e.id)); },
    reset() { list = []; asked.clear(); known.clear(); render(); },
    // Its commands and skills for the composer: { name, description, argumentHint, path } (path: a skill to name with $).
    // Whether it has skills to name with $ (as the commands it listed say: asked for once, false until then).
    skills(s) {
      if (!s || missing(s, 'input.commands')) return false;
      void told(s, 'commands');
      return !!known.get(`${s.engine} commands ${s.cwd}`)?.commands?.some((c) => c.kind === 'skill' && c.path);
    },
    async commands(s) {
      if (missing(s, 'input.commands')) return [];
      return ((await told(s, 'commands'))?.commands || []).map((c) => ({ name: c.name, description: c.description || '', argumentHint: c.args || '', ...(c.kind === 'skill' && c.path ? { path: c.path } : {}) }));
    },
  };
}
