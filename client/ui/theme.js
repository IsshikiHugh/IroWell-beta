// The page's colours: the colours a session can take (/color), each made deep enough for white text on it, and the
// theme colour the whole page takes from the open session or the server's settings, the tab's icon with it. Owns the
// colour shown and the server's; given the server's id (whose colour this browser keeps), the open session, `call` and
// the dialog (/color with no colour named).
import { h } from './render.js';
import { tell } from './dialog.js';
import { logoSvg } from './logo.js';

// /color: the session's colour becomes the page accent (question bars, Send, highlights).
export const SESSION_COLORS = {
  red: '#d9534f', orange: '#e0843c', yellow: '#c4892c', green: '#3f9b5f', blue: '#3d78c2',
  purple: '#8b6cd9', pink: '#d96ca8', cyan: '#2fa7b8',
};
// Text on a session colour is always white: a colour too light for it is deepened (same hue) until
// white reads at 4.5:1 (the amber yellow is kept at 3:1, enough for the short bold labels it carries).
const luminance = (hex) => {
  const v = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
  return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2];
};
const onWhite = (hex) => 1.05 / (luminance(hex) + 0.05);
const scale = (hex, f) => '#' + [1, 3, 5].map((i) => Math.round(parseInt(hex.slice(i, i + 2), 16) * f).toString(16).padStart(2, '0')).join('');
// Darker in steps of 2% until white reads on it at `target`:1 (never below 40% of the colour).
const deepen = (hex, target) => { let c = hex, f = 1; while (onWhite(c) < target && f > 0.4) { f -= 0.02; c = scale(hex, f); } return c; };
const fillCache = new Map();
function fillFor(hex) {
  if (!fillCache.has(hex)) fillCache.set(hex, deepen(hex, hex.toLowerCase() === SESSION_COLORS.yellow ? 3 : 4.5));
  return fillCache.get(hex);
}
// Accent-coloured text (question titles, links) needs 4.5:1 on the page even for the amber yellow.
const textFor = (fill) => deepen(fill, 4.5);
export const sessionColor = (color) => { const c = SESSION_COLORS[color] || (/^#[0-9a-f]{6}$/i.test(color || '') ? color : null); return c && fillFor(c.toLowerCase()); };

export function createTheme({ serverId, current, call, openModal, closeModal }) {
  // The theme colour: the open session's own (/color), else the server's, picked in Settings (each machine
  // keeps its own), else the built-in clay of style/base.css; it colours the whole page, sidebar included. The server's
  // is also --base-accent / --base-fill (a session row with no colour of its own).
  // Until the server's settings arrive, the one this browser saw last for that server (no flash of clay).
  let baseColor = null, shownColor = null;
  const THEME_KEPT = 'iro-theme-color';
  try { const k = JSON.parse(localStorage.getItem(THEME_KEPT) || 'null'); if (k && (!serverId() || k.server === serverId())) baseColor = k.color || null; } catch {}
  function applyBase() {
    const root = document.documentElement.style, c = sessionColor(baseColor);
    for (const v of ['--base-accent', '--base-fill']) { if (c) root.setProperty(v, c); else root.removeProperty(v); }
    applyTheme(shownColor);
  }
  function gotThemeColor(color) {
    baseColor = color || null;
    try { localStorage.setItem(THEME_KEPT, JSON.stringify({ server: serverId(), color: baseColor })); } catch {}
    applyBase();
  }
  // From Settings: kept on the server (whose settings, sent to every tab, then colour the page).
  async function setThemeColor(name) {
    return !!await call('setSettings', { color: name || null });
  }
  function applyTheme(color) {
    shownColor = color || null;
    const root = document.documentElement.style;
    const c = sessionColor(color) || sessionColor(baseColor);
    if (!c) for (const v of ['--accent', '--accent-text', '--q-bg', '--q-border']) root.removeProperty(v);
    else {
      root.setProperty('--accent', c);
      root.setProperty('--accent-text', textFor(c));
      root.setProperty('--q-bg', `color-mix(in srgb, ${c} 13%, var(--bg))`);
      root.setProperty('--q-border', `color-mix(in srgb, ${c} 38%, var(--bg))`);
    }
    setTabIcon(c || getComputedStyle(document.documentElement).getPropertyValue('--accent').trim());
  }
  // The tab icon: the logo in the page's accent colour (style/base.css's clay when no colour is picked), on a light
  // sharp-cornered frame 5 clear of it all round. Each side of the frame: a 45° cut through the two line tips at a
  // corner, a straight line across the notch along the tip's own 30° edge, and the 22.5° rise and fall of the line's
  // peak; the hole is a regular octagon. The four sides are the same, turned.
  const TAB_FRAME = 'M18.315 5.144L27.412 10.394L32 8.494L36.588 10.394L45.685 5.144L58.856 18.315L53.606 27.412L55.506 32L53.606 36.588L58.856 45.685L45.685 58.856L36.588 53.606L32 55.506L27.412 53.606L18.315 58.856L5.144 45.685L10.394 36.588L8.494 32L10.394 27.412L5.144 18.315Z'
    + 'M38.188 32L36.376 36.376L32 38.188L27.624 36.376L25.812 32L27.624 27.624L32 25.812L36.376 27.624Z';
  let tabIconColor = null;
  function setTabIcon(color) {
    if (!color || color === tabIconColor) return;
    tabIconColor = color;
    let link = document.querySelector('link[rel="icon"]');
    if (!link) link = document.head.appendChild(Object.assign(document.createElement('link'), { rel: 'icon', type: 'image/svg+xml' }));
    const logo = logoSvg(color, 'tab').replace('<svg ', '<svg x="10.392" y="10.392" width="43.217" height="43.217" ');
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="5.144 5.144 53.712 53.712"><path d="${TAB_FRAME}" fill="#EEECE5" fill-rule="evenodd"/>${logo}</svg>`;
    link.href = 'data:image/svg+xml,' + encodeURIComponent(svg);
  }
  applyBase(); // (the default picked in Settings, from the first paint)
  async function setColor(arg) {
    const name = (arg || '').trim().toLowerCase();
    if (!name) {
      const body = openModal('Session colour');
      const row = h('div', 'swatches');
      for (const [n, c] of [...Object.entries(SESSION_COLORS), ['default', null]]) {
        const b = h('button', 'swatch-btn');
        b.title = n;
        b.append(h('span', 'swatch-dot'), h('span', null, n));
        b.firstChild.style.background = c || 'var(--muted)';
        b.onclick = () => { closeModal(); setColor(n); };
        row.append(b);
      }
      body.append(row);
      return;
    }
    const color = name === 'default' || name === 'reset' ? null : name;
    if (color && !SESSION_COLORS[color] && !/^#[0-9a-f]{6}$/.test(color)) return tell(`Unknown colour "${arg}". Try: ${Object.keys(SESSION_COLORS).join(', ')}, default, or #rrggbb.`);
    await call('setColor', { sid: current(), color }); // (post: and its engine's id for it, by which a detached row is known)
  }
  return { applyTheme, gotThemeColor, setThemeColor, setColor };
}

// The web fonts' stylesheet (index.html: loaded as a print one, so the page draws without waiting for Google) applies
// once it is in. Here and not in an onload attribute: the page runs no inline script (its Content-Security-Policy).
{
  const fonts = document.getElementById('webfonts');
  const on = () => { fonts.media = 'all'; };
  if (fonts?.sheet) on(); else fonts?.addEventListener('load', on);
}
