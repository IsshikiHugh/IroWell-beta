// Panels for /usage and /context, drawn from the SDK's structured data instead of terminal text.
import { h, fmtK, timeUntil, windowName, windowNow, limitLevel } from './render.js';
const pct = (x) => `${Math.round(x)}%`;

function resetsIn(iso) {
  if (!iso) return '';
  const t = new Date(iso);
  const soon = Math.round((t - Date.now()) / 60000) < 24 * 60; // (within a day: the time alone)
  const abs = t.toLocaleString([], soon ? { hour: 'numeric', minute: '2-digit' } : { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  return `resets in ${timeUntil(iso)} · ${abs}`;
}

// `level`: limitLevel's ('hot', 'warm', 'ok'), the colour of the sidebar's meters.
function meter(value, { label, sub, level }) {
  const row = h('div', 'meter-row');
  const top = h('div', 'meter-top');
  top.append(h('span', 'meter-label', label), h('span', 'meter-value', value == null ? '—' : pct(value)));
  const bar = h('div', 'meter');
  const fill = h('div', 'meter-fill' + (level ? ` ${level}` : ''));
  fill.style.width = `${Math.min(100, Math.max(0, value || 0))}%`;
  bar.append(fill);
  row.append(top, bar);
  if (sub) row.append(h('div', 'meter-sub', sub));
  return row;
}

// /usage, the same for every engine. `u` (the daemon's `usage`): { plan: what the subscription is called, windows: its
// limits ([{ label?, used, resets?, minutes?, note? }], the times in ms), models: what this conversation used, by model
// ([{ model, input, cache, output, cost }]; cost null: no price is known) }. `forecast`: usageForecast's estimate for the
// weekly limit. A meter is coloured by where its limit will be at its reset (limitLevel).
export function usagePanel(u, { forecast = null } = {}) {
  const root = h('div', 'panel');
  if (!u.windows) return root.append(h('div', 'muted', 'Update this server to see it here.')), root; // (a daemon from before this answers in Claude's own words)
  if (u.plan) root.append(h('div', 'plan-badge', `${u.plan} plan`));
  const sec = h('section', 'panel-sec'), now = Date.now();
  sec.append(h('h4', null, 'Plan limits'));
  let week = forecast; // (the account's own weekly limit is the first that long; a model's has no estimate)
  for (const { label, used, resets, minutes, note } of u.windows) {
    const at = windowNow({ pct: used, resets }, now), long = minutes > 24 * 60, name = minutes && windowName({ minutes }, long ? 'week' : 'five').limit;
    sec.append(meter(at.pct, { label: [name, label].filter(Boolean).join(' · '), sub: note || resetsIn(at.resets), level: limitLevel(at, (minutes || 0) * 60000, { forecast: long ? week : null, now }) }));
    if (long) week = null;
  }
  if (!u.windows.length) sec.append(h('div', 'muted', 'No plan limits reported for this login.'));
  const own = h('section', 'panel-sec');
  own.append(h('h4', null, 'This session'));
  if (!u.models.length) own.append(h('div', 'muted', 'Nothing used yet.'));
  else {
    const sum = (k) => u.models.reduce((a, m) => a + (m[k] || 0), 0), priced = u.models.filter((m) => m.cost != null);
    const stats = h('div', 'stat-row');
    const stat = (v, l) => { const d = h('div', 'stat'); d.append(h('div', 'stat-v', v), h('div', 'stat-l', l)); stats.append(d); };
    stat(priced.length ? `$${sum('cost').toFixed(2)}` : '—', 'at API rates');
    stat(fmtK(sum('input') + sum('cache') + sum('output')), 'tokens');
    const t = h('table', 'help'), row = (tag, cells) => { const tr = h('tr'); for (const [i, c] of cells.entries()) tr.append(h(tag, !i && tag === 'td' ? 'mono' : null, c)); t.append(tr); };
    row('th', ['Model', 'Input', 'Cache', 'Output', 'Cost']);
    for (const m of u.models) row('td', [m.model, fmtK(m.input), fmtK(m.cache), fmtK(m.output), m.cost == null ? '—' : `$${m.cost.toFixed(3)}`]);
    own.append(stats, t);
  }
  root.append(sec, own);
  return root;
}

// The CLI names its theme colours; map them onto the page palette.
const COLORS = {
  claude: 'var(--accent)', warning: '#d9a441', purple: 'var(--src-agent)', green: '#4caf7d', blue: '#4a8fd9', red: '#d9534f',
  cyan: '#3bb3c3', orange: '#e08a3c', pink: '#d96ca8', yellow: '#cdb534', inactive: '#9a958e', promptBorder: 'var(--line)',
};
const colorOf = (name) => COLORS[(name || '').split('_')[0]] || '#9a958e';

// A grid of `n` rows of `cols` squares for the parts, each square a share of the window: each part fills squares of its
// own, in order (its last one as full as what is left), then the free space.
function gridOf(parts, max, cols = 20, n = 10) {
  if (!max) return [];
  const per = max / (cols * n), sqs = [];
  for (const k of parts) {
    if (k.kind === 'free' || !k.tokens) continue;
    for (let left = k.tokens; left > 0 && sqs.length < cols * n; left -= per) sqs.push({ isFilled: true, color: k.color, squareFullness: Math.min(1, left / per), categoryName: k.name, tokens: k.tokens });
  }
  const free = parts.find((k) => k.kind === 'free');
  while (sqs.length < cols * n) sqs.push({ isFilled: false, categoryName: free?.name || 'Free space', tokens: free?.tokens || 0 });
  return Array.from({ length: n }, (_, i) => sqs.slice(i * cols, (i + 1) * cols));
}

export function contextPanel(c) {
  const root = h('div', 'panel');
  root.append(h('div', 'ctx-total', `${fmtK(c.totalTokens)} of ${fmtK(c.maxTokens)} tokens used · ${pct(c.percentage)}`), h('div', 'muted', c.model));

  const shown = c.categories.filter((k) => !k.isDeferred && k.kind !== 'deferred');
  const bar = h('div', 'ctx-bar');
  for (const k of shown) {
    if (!k.tokens) continue;
    const seg = h('div', 'ctx-seg ' + k.kind);
    seg.style.width = `${(k.tokens / c.maxTokens) * 100}%`;
    seg.style.background = k.kind === 'free' ? 'transparent' : colorOf(k.color);
    seg.title = `${k.name}: ${fmtK(k.tokens)}`;
    bar.append(seg);
  }
  root.append(bar);

  const legend = h('div', 'ctx-legend');
  for (const k of shown) {
    const it = h('div', 'ctx-leg');
    const sw = h('span', 'swatch ' + k.kind);
    sw.style.background = k.kind === 'free' ? 'transparent' : colorOf(k.color);
    it.append(sw, h('span', null, k.name), h('span', 'muted', `${fmtK(k.tokens)} · ${((k.tokens / c.maxTokens) * 100).toFixed(1)}%`));
    legend.append(it);
  }
  root.append(legend);

  // The same square grid the terminal draws, as real squares (an engine that draws none: made from the parts).
  const rows = c.gridRows?.length ? c.gridRows : gridOf(shown, c.maxTokens);
  if (rows.length) {
    const grid = h('div', 'ctx-grid');
    grid.style.gridTemplateColumns = `repeat(${rows[0].length}, 1fr)`;
    for (const row of rows) for (const sq of row) {
      const d = h('div', 'sq' + (sq.isFilled ? ' filled' : ''));
      if (sq.isFilled) { d.style.background = colorOf(sq.color); d.style.opacity = String(0.35 + 0.65 * (sq.squareFullness ?? 1)); }
      d.title = `${sq.categoryName}: ${fmtK(sq.tokens)}`;
      grid.append(d);
    }
    root.append(grid);
  }

  const deferred = c.categories.filter((k) => k.isDeferred || k.kind === 'deferred');
  if (deferred.length) root.append(h('div', 'muted small', `Loaded on demand, not in context now: ${deferred.map((k) => `${k.name} ${fmtK(k.tokens)}`).join(' · ')}`));

  const details = (title, rows, cols) => {
    if (!rows?.length) return;
    const d = h('details', 'panel-more');
    d.append(h('summary', null, `${title} (${rows.length})`));
    const t = h('table', 'help');
    for (const r of rows) {
      const tr = h('tr');
      cols.forEach((col, i) => tr.append(h('td', i === 0 ? 'mono' : null, col(r))));
      t.append(tr);
    }
    d.append(t);
    root.append(d);
  };
  const byTokens = (a, b) => b.tokens - a.tokens;
  details('Memory files', c.memoryFiles, [(r) => r.path, (r) => r.type, (r) => fmtK(r.tokens)]);
  details('Skills', c.skills?.skillFrontmatter?.slice().sort(byTokens), [(r) => r.name, (r) => r.source, (r) => fmtK(r.tokens)]);
  const servers = new Map();
  for (const t of c.mcpTools || []) {
    const s = servers.get(t.serverName) || { name: t.serverName, tools: 0, loaded: 0, tokens: 0 };
    s.tools++; s.tokens += t.tokens; if (t.isLoaded) s.loaded++;
    servers.set(t.serverName, s);
  }
  details('MCP servers', [...servers.values()].sort(byTokens), [(r) => r.name, (r) => `${r.tools} tools, ${r.loaded} loaded`, (r) => fmtK(r.tokens)]);
  details('Agents', c.agents?.slice().sort(byTokens), [(r) => r.agentType, (r) => r.source, (r) => fmtK(r.tokens)]);
  details('System prompt', c.systemPromptSections?.slice().sort(byTokens), [(r) => r.name, () => '', (r) => fmtK(r.tokens)]);
  details('System tools', c.systemTools?.slice().sort(byTokens), [(r) => r.name, () => '', (r) => fmtK(r.tokens)]);
  return root;
}
