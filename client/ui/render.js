// Rendering helpers: Markdown + LaTeX, code highlighting, diffs, tool cards.
import { Marked } from '/vendor/marked/marked.esm.js';
import DOMPurify from '/vendor/purify/purify.es.mjs';
import katex from '/vendor/katex/katex.mjs';
import hljs from '/vendor/hljs/es/highlight.min.js';
import { structuredPatch, parsePatch } from '/vendor/diff/index.js';
import { restoreView } from './diagram.js';

export function h(tag, cls, text) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text != null) el.textContent = text;
  return el;
}

export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------------------------------------------------------------- Markdown + math

// `strictly`: null for what KaTeX can't draw (a ```latex fence of a whole table or figure is shown as code instead).
function tex(src, display, strictly = false) {
  try {
    return katex.renderToString(src, { displayMode: display, throwOnError: strictly, strict: 'ignore', trust: false, output: 'htmlAndMathml' });
  } catch {
    return strictly ? null : `<code>${esc(src)}</code>`;
  }
}

// $$…$$ and \[…\] on their own lines; $…$, \(…\) and inline $$…$$ inside text.
const mathBlock = {
  name: 'mathBlock',
  level: 'block',
  start: (src) => src.match(/^ {0,3}(\$\$|\\\[)/m)?.index,
  tokenizer(src) {
    const m = /^ {0,3}(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\])[ \t]*(?:\n|$)/.exec(src);
    if (m) return { type: 'mathBlock', raw: m[0], text: (m[1] ?? m[2]).trim() };
  },
  renderer: (t) => `<div class="math-block">${tex(t.text, true)}</div>`,
};
const mathInline = {
  name: 'mathInline',
  level: 'inline',
  start: (src) => src.match(/\$|\\\(/)?.index,
  tokenizer(src) {
    let m = /^\$\$([^$]+?)\$\$/.exec(src);
    if (m) return { type: 'mathInline', raw: m[0], text: m[1].trim(), display: true };
    // Pandoc rule: no space just inside the $…$, no digit right after the closing $ ("$5 and $6" is money),
    // and never across a backtick (that would swallow an inline code span).
    // Nor shell variables: "$HOME/$USER", "$PATH:$HOME", "$A=$B" (the closing $ starts another variable: a capital
    // or _ right after it), or "$HOME/$user" (a variable's name of two capitals or more, closed by a name).
    m = /^\$(?![\s$])((?:\\.|[^\\$\n`])+?)(?<!\s)\$(?![\d_A-Z])/.exec(src);
    if (m && !(/^[A-Z_][A-Z0-9_]+\b/.test(m[1]) && /^[a-z]/.test(src.slice(m[0].length)))) return { type: 'mathInline', raw: m[0], text: m[1], display: false };
    m = /^\\\(([\s\S]+?)\\\)/.exec(src);
    if (m) return { type: 'mathInline', raw: m[0], text: m[1].trim(), display: false };
  },
  renderer: (t) => tex(t.text, t.display),
};

export function highlight(code, lang) {
  const l = (lang || '').toLowerCase();
  if (l && hljs.getLanguage(l)) {
    try { return hljs.highlight(code, { language: l, ignoreIllegals: true }).value; } catch {}
  }
  return esc(code);
}

const COPY_ICON = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="5" width="9" height="9" rx="1.5"/><path d="M11 5V3.5A1.5 1.5 0 0 0 9.5 2h-6A1.5 1.5 0 0 0 2 3.5v6A1.5 1.5 0 0 0 3.5 11H5"/></svg>';
// The fence's info string: "python", "python calc.py", "python title=calc.py" or just "calc.py".
function fenceInfo(info) {
  const parts = (info || '').trim().split(/\s+/).filter(Boolean);
  let lang = parts[0] || '', file = parts.slice(1).join(' ').replace(/^title=/, '').replace(/^["']|["']$/g, '');
  if (!file && /\.\w+$/.test(lang) && !hljs.getLanguage(lang)) { file = lang; lang = lang.split('.').pop(); }
  return { lang, file };
}

// `raw`: the fence as written, when it comes from a reply (a ```mermaid block draws once it is closed).
function codeBlockHtml(code, info, raw) {
  const { lang: l, file } = fenceInfo(info);
  if (l === 'math') return `<div class="math-block">${tex(code, true)}</div>`;
  // (a ```latex fence that KaTeX can draw, an equation or align: as math; a table, figure or document: as code)
  const drawn = l === 'latex' && /^\s*\\begin\{/.test(code) && tex(code, true, true);
  if (drawn) return `<div class="math-block">${drawn}</div>`;
  if (l === 'mermaid' && raw && /\n[ \t]*(`{3,}|~{3,})[ \t]*\n*$/.test(raw)) return diagramHtml(code);
  return `<div class="codeblock"><div class="codehead">${file ? `<span class="code-file">${esc(file)}</span>` : ''}<span class="code-lang">${esc(l)}</span>`
    + `<button class="copy" type="button">${COPY_ICON}Copy</button></div>`
    + `<pre><code class="hljs">${highlight(code.replace(/\n$/, ''), l)}</code></pre></div>`;
}

const md = new Marked({
  gfm: true,
  breaks: false,
  extensions: [mathBlock, mathInline],
  renderer: {
    code: ({ text, lang, raw }) => codeBlockHtml(text, lang, raw),
    html: ({ text }) => esc(text), // show raw HTML as text, like the terminal does
  },
  // A link to a file in the session's folder with its lines, [app.js:120](app.js:120): "app.js:" would read as a
  // scheme (DOMPurify drops the link, linkPaths passes it by). As ./app.js:120 it is the file it means.
  walkTokens(t) {
    if (t.type === 'link' && FILE_WITH_LINES.test(t.href)) t.href = `./${t.href}`;
  },
});

DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A') {
    node.setAttribute('target', '_blank');
    node.setAttribute('rel', 'noopener noreferrer');
  }
  // A remote image would load as soon as the text shows: a prompt injection could put data in its
  // URL. It becomes a link instead, fetched only on a click (index.html's CSP backs this up).
  if (node.tagName === 'IMG' && !/^data:image\//i.test(node.getAttribute('src') || '')) {
    const src = node.getAttribute('src') || '';
    const a = document.createElement('a');
    a.textContent = `🖼 ${node.getAttribute('alt') || src}`;
    if (/^https?:/i.test(src)) { a.href = src; a.target = '_blank'; a.rel = 'noopener noreferrer'; }
    node.replaceWith(a);
  }
});

// A reply's parts by what they are for (skills/system-prompt.md, item 4): a line `:::log`, `:::reply` or
// `:::ask[n]` (a question's number; `:::ask` alone also works) opens one, a line `:::` closes it. Split off
// before Markdown, so a list or paragraph just above can't swallow a marker; markers inside a code fence stay
// text. One still typing out runs to the end, and a marker half typed on the last line isn't shown. Text
// outside them is a part with no kind, unless markdown() is given one for it (a progress note of Claude's: a log; see settleBare in app.js).
const ROLE_OPEN = /^ {0,3}:::[ \t]*(log|reply|ask(?:\[[ \t]*(\d{1,3})[ \t]*\])?)[ \t]*$/, ROLE_CLOSE = /^ {0,3}:::[ \t]*$/;
const ROLE_MARKS = [':::log', ':::reply', ':::ask'];
function roleParts(text) {
  if (!text.includes(':')) return [{ kind: '', text }];
  const lines = text.split('\n'), parts = [];
  const last = lines[lines.length - 1].trim();
  if ((/^:{1,3}[a-z]*$/.test(last) && ROLE_MARKS.some((m) => m.startsWith(last))) || /^:::ask\[[ \t\d]*\]?$/.test(last)) lines.pop();
  let kind = '', n = '', from = 0, fence = '';
  const flush = (to) => { const t = lines.slice(from, to).join('\n'); if (t.trim()) parts.push({ kind, n, text: t }); from = to + 1; };
  lines.forEach((line, i) => {
    const f = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) { if (f && f[1][0] === fence[0] && f[1].length >= fence.length && !f[2].trim()) fence = ''; return; }
    if (f) { fence = f[1]; return; }
    const open = ROLE_OPEN.exec(line);
    if (open || ROLE_CLOSE.test(line)) { flush(i); kind = open ? open[1].replace(/\[.*/, '') : ''; n = open?.[2] ? String(+open[2]) : ''; }
  });
  flush(lines.length);
  return parts;
}

// A log in a reply shows its first line until its dot is clicked (style.css): .more marks one that has more than that,
// again whenever its width changes.
const logObserver = new ResizeObserver((entries) => {
  for (const { target } of entries) {
    const body = target.querySelector('.md-role-body');
    if (!target.classList.contains('open')) target.classList.toggle('more', body.scrollHeight > body.clientHeight + 1);
  }
});
// Opens or closes a log (closed, it is measured again: its width may have changed meanwhile).
export function toggleLog(log) {
  if (!log.classList.toggle('open')) { logObserver.unobserve(log); logObserver.observe(log); }
}

export function markdown(text, bare = '') {
  const div = h('div', 'md');
  sawDiagram = false;
  const parts = roleParts(text || '');
  if (!bare && parts.some((p) => !p.kind)) div.classList.add('has-bare');
  const html = parts.map((p) => ({ ...p, kind: p.kind || bare })).map((p) => (p.kind ? `<div class="md-role md-${p.kind}"${p.n ? ` data-n="${p.n}"` : ''}>${p.kind === 'log' ? '<button class="md-log-dot" type="button"></button>' : ''}<div class="md-role-body">${md.parse(p.text)}</div></div>` : md.parse(p.text))).join('');
  div.innerHTML = DOMPurify.sanitize(html, { ADD_ATTR: ['target'] });
  for (const log of div.querySelectorAll('.md-log')) logObserver.observe(log);
  // A table sits in a wrapper so a wide one can spread past the text column (style.css: .table-wrap).
  for (const t of div.querySelectorAll('table')) { const w = h('div', 'table-wrap'); t.replaceWith(w); w.append(t); }
  linkPaths(div);
  if (sawDiagram) for (const el of div.querySelectorAll('.diagram-block')) { fillDiagram(el); restoreView(el); }
  return div;
}

// ---------------------------------------------------------------- Mermaid diagrams
// A closed ```mermaid block in a reply draws as a diagram, with its source a click away; one still
// streaming in stays code. mermaid loads with the first diagram. Each source is drawn once and its SVG
// kept, so drawing a reply again (every frame while it types out) only looks it up. The SVG goes in
// after DOMPurify (it would strip mermaid's styles); mermaid's own strict mode cleans the labels.
const DIAGRAMS = new Map(); // source -> { id, svg } | { id, error } | { id } while it draws
const diagramById = new Map();
let sawDiagram = false;
let mermaidLib = null;
let drawing = Promise.resolve(); // mermaid draws one diagram at a time

// As on GitHub: the diagram in a frame you can drag and ⌘/Ctrl-scroll to zoom, with buttons on hover to
// zoom, pan, reset, see the source, copy it and open a larger view (diagram.js does what they do).
const icon = (d, size = 16) => `<svg width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const DIAGRAM_ICONS = {
  source: icon('<path d="M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5"/>'),
  copy: icon('<rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5V3.5a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2"/>'),
  expand: icon('<path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10"/>'),
  'zoom-in': icon('<circle cx="7" cy="7" r="4.5"/><path d="m10.5 10.5 3 3M5 7h4M7 5v4"/>'),
  'zoom-out': icon('<circle cx="7" cy="7" r="4.5"/><path d="m10.5 10.5 3 3M5 7h4"/>'),
  up: icon('<path d="m4 10 4-4 4 4"/>'), down: icon('<path d="m4 6 4 4 4-4"/>'),
  left: icon('<path d="m10 4-4 4 4 4"/>'), right: icon('<path d="m6 4 4 4-4 4"/>'),
  reset: icon('<path d="M2.5 8a5.5 5.5 0 1 0 1.6-3.9M2.5 2.5v3h3"/>'),
};
const TITLES = { source: 'Show the source', copy: 'Copy the source', expand: 'Open larger', 'zoom-in': 'Zoom in', 'zoom-out': 'Zoom out',
  up: 'Pan up', down: 'Pan down', left: 'Pan left', right: 'Pan right', reset: 'Reset the view' };
const diagramButton = (act) => (act ? `<button type="button" data-act="${act}" title="${TITLES[act]}">${DIAGRAM_ICONS[act]}</button>` : '<span></span>');
// The buttons at the corner of a .diagram frame, three to a row ('' leaves a place empty).
export const viewPad = (acts) => `<div class="diagram-pad">${acts.map(diagramButton).join('')}</div>`;

function diagramHtml(src) {
  sawDiagram = true;
  let d = DIAGRAMS.get(src);
  if (!d) { d = { id: DIAGRAMS.size + 1, src }; DIAGRAMS.set(src, d); diagramById.set(String(d.id), d); }
  return `<div class="diagram-block" data-diagram="${d.id}">`
    + `<div class="diagram"><div class="diagram-view">Drawing…</div>`
    + `<div class="diagram-tools">${['source', 'copy', 'expand'].map(diagramButton).join('')}</div>`
    + `${viewPad(['zoom-in', 'up', 'zoom-out', 'left', 'reset', 'right', '', 'down', ''])}</div>`
    + `<div class="codeblock diagram-source"><div class="codehead"><span class="code-lang">mermaid</span>`
    + `<button class="diagram-toggle" type="button">Diagram</button><button class="copy" type="button">${COPY_ICON}Copy</button></div>`
    + `<pre><code class="hljs">${esc(src)}</code></pre></div></div>`;
}

function fillDiagram(el) {
  const d = diagramById.get(el.dataset.diagram);
  if (!d) return;
  if (d.svg) el.querySelector('.diagram-view').innerHTML = d.svg;
  else if (d.error) {
    el.classList.add('failed');
    el.querySelector('.diagram-source .code-lang').textContent = `mermaid · couldn't draw: ${d.error}`;
  } else if (!d.started) {
    d.started = true;
    drawing = drawing.then(() => drawDiagram(d)).then(() => {
      for (const e of document.querySelectorAll(`.diagram-block[data-diagram="${d.id}"]`)) fillDiagram(e);
    });
  }
}

async function drawDiagram(d) {
  try {
    if (!mermaidLib) {
      mermaidLib = (await import('/vendor/mermaid/mermaid.esm.min.mjs')).default;
      // mermaid's own look, as GitHub shows it
      const font = getComputedStyle(document.documentElement).getPropertyValue('--sans').trim();
      mermaidLib.initialize({
        startOnLoad: false, securityLevel: 'strict', suppressErrorRendering: true,
        theme: 'default', fontFamily: font, themeVariables: { fontFamily: font },
      });
    }
    d.svg = (await mermaidLib.render(`diagram-${d.id}`, d.src)).svg;
  } catch (e) {
    d.error = String(e?.message || e).split('\n')[0].slice(0, 200) || 'unknown error';
    document.getElementById(`ddiagram-${d.id}`)?.remove(); // what mermaid left behind to measure in
  }
}

// ---------------------------------------------------------------- file references
// Paths Claude mentions become clickable (app.js shows the absolute path on the server).
const EXT = '(?:py|ipynb|js|mjs|cjs|ts|tsx|jsx|json|jsonl|md|mdx|txt|rst|ya?ml|toml|ini|cfg|conf|env|sh|bash|zsh|fish|c|h|cc|cpp|hpp|cu|cuh|rs|go|java|kt|scala|rb|php|swift|m|html?|css|scss|less|vue|svelte|sql|r|jl|lua|pl|csv|tsv|log|lock|xml|svg|png|jpe?g|gif|webp|bmp|tiff?|pdf|mp4|mov|webm|avi|mkv|wav|mp3|npy|npz|pt|pth|ckpt|safetensors|onnx|h5|hdf5|pkl|pickle|parquet|arrow|tex|bib|sty|cls|dockerfile|mk|cmake|proto|gradle)';
const EXT_END = new RegExp(`\\.${EXT}$`, 'i');
// (a bare file name and its lines: name.py:12, name.py:12-40, name.py:12:5)
const FILE_WITH_LINES = new RegExp(`^[\\w.-]+\\.${EXT}:\\d+(?:-\\d+|:\\d+)?$`, 'i');
function looksLikePath(p) {
  if (!p || p.length < 3 || /^\d+([./]\d+)*$/.test(p) || p.includes('//')) return false;
  if (EXT_END.test(p)) return true; // name.ext, dir/name.ext
  if (/^(~|\.{1,2})?\//.test(p) && p.length > 2) return true; // /abs, ~/x, ./x, ../x
  return (p.match(/\//g) || []).length >= 2 && !/\s/.test(p); // a/b/c
}

// Only a Markdown link whose target is a file ([name](/abs/a.py:3-9)) is a reference: it shows the
// link text and keeps the target (and the lines it points at). A path in `inline code` only says a name, which may be anywhere,
// so a click copies its text as written. Paths in running prose are left alone.
function linkPaths(root) {
  for (const code of root.querySelectorAll('code')) {
    if (code.closest('pre, a, .katex')) continue;
    const m = /^([^\s:]+?)((?::\d+){0,2})$/.exec(code.textContent.trim());
    if (m && looksLikePath(m[1])) { code.classList.add('code-copy'); code.title = 'Click: copy'; }
  }
  for (const a of root.querySelectorAll('a[href]')) {
    const href = a.getAttribute('href');
    if (/^[a-z][\w+.-]*:/i.test(href) || href.startsWith('#')) continue; // http:, mailto:, in-page
    const [p, frag] = href.split('#');
    let file = p;
    try { file = decodeURIComponent(p); } catch {}
    if (!file) continue;
    // lines: a.py:12, a.py:12-40, a.py:12:5 (line:column), or #L12, #L12-L40
    const tail = /:(\d+)(?:-(\d+)|:\d+)?$/.exec(file);
    const [, line = '', end = ''] = /^L(\d+)(?:-L?(\d+))?/.exec(frag || '') || tail || [];
    a.removeAttribute('target');
    markRef(a, tail ? file.slice(0, tail.index) : file, line, end);
  }
}

function markRef(el, p, line, end) {
  el.classList.add('path-ref');
  el.dataset.path = p;
  if (line) el.dataset.line = line;
  if (Number(end) > Number(line)) el.dataset.lineEnd = end;
  el.title = 'Click: copy the absolute path · ⌘/Ctrl/Shift-click: open';
}

// ---------------------------------------------------------------- misc helpers

// 12345 -> "12k", 1.5e6 -> "1.5M" (the unit and the decimals go by the number as rounded: 9999 is "10k", not "10.0k";
// 999999 is "1M", not "1000k")
export const fmtK = (n) => {
  const m = n / 1e6, k = n / 1000;
  if (n >= 999500) return `${m >= 9.95 ? Math.round(m) : m.toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 999.5) return `${k >= 9.95 ? Math.round(k) : k.toFixed(1)}k`;
  return String(Math.round(n));
};
// How long ago `t` (ms) was: "just now", "5m ago", "3h ago", "2d ago".
export const ago = (t) => {
  const s = (Date.now() - t) / 1000;
  return s < 60 ? 'just now' : s < 3600 ? `${Math.floor(s / 60)}m ago` : s < 86400 ? `${Math.floor(s / 3600)}h ago` : `${Math.floor(s / 86400)}d ago`;
};
// How long until `iso` (a limit's reset): "45m", "3h 20m", "4d"; '' for none.
export const timeUntil = (iso, now = Date.now()) => {
  if (!iso) return '';
  const m = Math.max(0, Math.round((new Date(iso) - now) / 60000));
  return m < 60 ? `${m}m` : m < 48 * 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${Math.round(m / 1440)}d`;
};
// A limit's window as it is at `now` ({ pct, resets }): one whose reset has passed is empty ({ pct: 0 }) until a new reading.
export const windowNow = (w, now = Date.now()) => (w?.resets && new Date(w.resets) <= now ? { pct: 0 } : w);
// A reading ({ five, week }) of a plan with no 5-hour limit: the weekly one is there, the 5-hour one is not.
export const noFiveHour = (l) => !!(l?.week && !l.five);
// How a plan limit's meter is coloured, from where the limit will be at its reset: 'hot' (used up before the reset),
// 'warm' (80% or more by then), 'ok'; null when w?.pct is null. `w`: { pct, resets } (after windowNow); `windowMs`: the
// window's length (5 h, 7 days). With `forecast` (usageForecast's `week`: { pct, resets, hitAt, atReset }) for the same
// window (resets within 2 minutes of w.resets), by it: hot if hitAt, else by atReset. Otherwise by the pace so far
// ("spread evenly"): pct ÷ the share of the window gone. In the first tenth of a window (or with no reset time): by pct itself.
// pct >= 100 is always 'hot'.
export function limitLevel(w, windowMs, { forecast = null, now = Date.now() } = {}) {
  const pct = w?.pct;
  if (pct == null) return null;
  const by = (p) => (p >= 100 ? 'hot' : p >= 80 ? 'warm' : 'ok');
  if (pct >= 100) return 'hot';
  const f = forecast, resets = w.resets ? new Date(w.resets).getTime() : NaN;
  // (the forecast is read off the last sample: the level now may be past it, and a level never falls within its window)
  if (f?.resets && Math.abs(new Date(f.resets) - resets) < 2 * 60 * 1000) return f.hitAt ? 'hot' : by(Math.max(pct, f.atReset ?? 0));
  const gone = 1 - (resets - now) / windowMs; // (NaN without a reset time)
  return by(gone >= 0.1 ? pct / Math.min(1, gone) : pct);
}
// A key that belongs to an input method (pinyin, kana…): Safari sends the Enter that commits a
// candidate after compositionend, with isComposing false but keyCode 229.
export const imeKey = (ev) => ev.isComposing || ev.keyCode === 229;
// A ‹ (`left`) or › button: the usage cards' pagers, a video's frame bar.
export function chevronButton(label, left, onclick) {
  const b = h('button');
  b.type = 'button';
  b.title = label;
  b.setAttribute('aria-label', label);
  b.innerHTML = `<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="${left ? 'M15 18l-6-6 6-6' : 'M9 18l6-6-6-6'}"/></svg>`;
  b.onclick = onclick;
  return b;
}
const clipText = (s, n = 6000) => (s.length > n ? s.slice(0, n) + `\n… (${s.length - n} more chars)` : s);
const stripAnsi = (s) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');

export function relPath(p, cwd) {
  if (!p || typeof p !== 'string') return p ?? '';
  if (cwd && p.startsWith(cwd + '/')) return p.slice(cwd.length + 1);
  return p;
}

const EXT_LANG = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript', ts: 'typescript', tsx: 'typescript',
  py: 'python', rb: 'ruby', rs: 'rust', go: 'go', java: 'java', kt: 'kotlin', c: 'c', h: 'c', cc: 'cpp', cpp: 'cpp',
  hpp: 'cpp', cu: 'cpp', cs: 'csharp', swift: 'swift', sh: 'bash', bash: 'bash', zsh: 'bash', fish: 'bash', json: 'json',
  yml: 'yaml', yaml: 'yaml', toml: 'ini', ini: 'ini', md: 'markdown', html: 'xml', xml: 'xml', vue: 'xml', svelte: 'xml',
  css: 'css', scss: 'scss', sql: 'sql', tex: 'latex', lua: 'lua', php: 'php', r: 'r', m: 'objectivec', dockerfile: 'dockerfile',
};
export const langOf = (file) => EXT_LANG[(file || '').split('.').pop().toLowerCase()] || '';

// `pre` (inside `wrap`) clamped to a few lines, with a button that shows the rest, once it has over `max` lines.
function clampIn(wrap, pre, lines, max) {
  if (lines <= max) return wrap;
  pre.classList.add('clamp');
  // (output cut short on its way here ends in "… (N more chars)": what shows then is not all of it)
  const cut = /\n… \(\d+ more chars\)$/.test(pre.textContent);
  const more = h('button', 'more', cut ? `Show ${lines} lines (cut short)` : `Show all ${lines} lines`);
  more.type = 'button';
  more.onclick = () => { pre.classList.remove('clamp'); more.remove(); };
  wrap.append(more);
  return wrap;
}

// Preformatted text (tool output, JSON).
function clamped(text, cls = '') {
  const pre = h('pre', 'out ' + cls);
  pre.textContent = text;
  const wrap = h('div');
  wrap.append(pre);
  return clampIn(wrap, pre, text.split('\n').length, 14);
}

// Lines in a file's text: a newline at the end closes the last line, it doesn't start another.
const lineCount = (s) => s.replace(/\n$/, '').split('\n').length;

// A highlighted code block (what Write writes).
function codeView(code, lang) {
  const wrap = h('div');
  wrap.innerHTML = codeBlockHtml(code, lang);
  return clampIn(wrap, wrap.querySelector('pre'), lineCount(code), 20);
}

// ---------------------------------------------------------------- diffs

// hunks: [{ oldStart, newStart, lines: [' ctx', '-old', '+new'] }]
function diffView(hunks, lang) {
  const table = h('table', 'diff');
  hunks.forEach((hk, i) => {
    if (i > 0) {
      const sep = h('tr', 'sep');
      const td = h('td', null, '⋯');
      td.colSpan = 3;
      sep.append(td);
      table.append(sep);
    }
    let o = hk.oldStart, n = hk.newStart;
    for (const l of hk.lines) {
      const sign = l[0];
      if (sign === '\\') continue; // "\ No newline at end of file"
      const tr = h('tr', sign === '+' ? 'add' : sign === '-' ? 'del' : 'ctx');
      const ln = h('td', 'ln', sign === '+' ? '' : String(o));
      const ln2 = h('td', 'ln', sign === '-' ? '' : String(n));
      const code = h('td', 'code');
      code.innerHTML = `<span class="sign">${sign === ' ' ? ' ' : esc(sign)}</span>` + highlight(l.slice(1), lang);
      tr.append(ln, ln2, code);
      table.append(tr);
      if (sign !== '+') o++;
      if (sign !== '-') n++;
    }
  });
  const wrap = h('div', 'diffwrap');
  wrap.append(table);
  return wrap;
}

export function unifiedDiff(text) {
  const wrap = h('div');
  try {
    for (const patch of parsePatch(text)) {
      if (!patch.hunks.length) continue;
      const file = (patch.newFileName || patch.oldFileName || '').replace(/^[ab]\//, '');
      wrap.append(h('div', 'meta', file), diffView(patch.hunks, langOf(file)));
    }
  } catch {} // A streaming patch may not yet contain a complete hunk.
  if (!wrap.childNodes.length) wrap.append(codeView(text, 'diff'));
  return wrap;
}

const countChanges = (hunks) => hunks.reduce((a, hk) => {
  for (const l of hk.lines) { if (l[0] === '+') a.add++; else if (l[0] === '-') a.del++; }
  return a;
}, { add: 0, del: 0 });

// ---------------------------------------------------------------- tool cards

const ICON = {
  Bash: '›_', Read: '📄', Write: '✎', Edit: '✎', Grep: '⌕', Glob: '⌕', WebFetch: '🌐', WebSearch: '🌐',
  TodoWrite: '☑', Agent: '⧉', Task: '⧉', ExitPlanMode: '📋', EnterPlanMode: '📋', AskUserQuestion: '❓', NotebookEdit: '✎', Artifact: '◰', ArtifactComments: '◰', ArtifactData: '◰',
};

// Returns { card, name, label, children, changes, status, expand(), setResult(block, patch, agent), setApproval(el) }.
// Cards start collapsed to one line; click the head (or expand()) for details.
export function toolCard(b, cwd) {
  const input = b.input || {};
  const card = h('div', 'tool running');
  card.dataset.id = b.id;
  const head = h('div', 'tool-head');
  const status = h('span', 'tool-status');
  const mcp = b.name.startsWith('mcp__') ? b.name.split('__') : null;
  const name = h('span', 'tool-name', mcp ? `${mcp[1]} · ${mcp.slice(2).join('__')}` : b.name);
  const sum = h('span', 'tool-sum');
  const extra = h('span', 'tool-extra');
  head.append(status, h('span', 'tool-icon', ICON[b.name] || '⚙'), name, sum, extra);
  const body = h('div', 'tool-body');
  const result = h('div', 'tool-result');
  const approval = h('div', 'tool-approval');
  card.append(head, body, approval, result);
  let open = false; // body+result visibility for collapsible tools
  let collapsible = true;
  const setOpen = (v) => { open = v; card.classList.toggle('open', v); };
  head.onclick = (e) => { if (collapsible && !e.target.closest('a,button,.file-link')) setOpen(!open); };

  const file = relPath(input.file_path || input.notebook_path, cwd);
  let changes = null; // { file, add, del } for Edit/Write
  const setChanges = (c) => {
    changes = { file: input.file_path, add: c.add, del: c.del };
    extra.innerHTML = `<span class="plus">+${c.add}</span> <span class="minus">−${c.del}</span>`;
  };
  // Paths open in the file viewer (see app.js).
  const linkFile = () => { sum.classList.add('file-link'); sum.dataset.path = input.file_path || input.notebook_path; sum.title = 'Click: copy the absolute path · ⌘/Ctrl/Shift-click: open'; };
  switch (b.name) {
    case 'Bash': {
      sum.textContent = input.description || '';
      const cmd = h('div');
      cmd.innerHTML = `<pre class="cmd"><code class="hljs">${highlight('$ ' + (input.command || ''), 'bash')}</code></pre>`;
      body.append(cmd);
      if (input.run_in_background) extra.textContent = 'background';
      break;
    }
    case 'Read': {
      sum.textContent = file;
      linkFile();
      if (input.limit) extra.textContent = `lines ${input.offset || 1}–${(input.offset || 1) + input.limit - 1}`;
      else if (input.offset) extra.textContent = `from line ${input.offset}`;
      if (input.pages) extra.textContent = `pages ${input.pages}`;
      break;
    }
    case 'Edit': {
      sum.textContent = file;
      linkFile();
      if (input.replace_all) extra.textContent = 'replace all';
      const p = structuredPatch('a', 'b', input.old_string ?? '', input.new_string ?? '', '', '', { context: 3 });
      body.append(diffView(p.hunks, langOf(file)));
      setChanges(countChanges(p.hunks));
      break;
    }
    case 'Write': {
      sum.textContent = file;
      linkFile();
      body.append(codeView(input.content || '', langOf(file)));
      setChanges({ add: lineCount(input.content || ''), del: 0 });
      break;
    }
    case 'Grep': {
      sum.textContent = `"${input.pattern}"`;
      extra.textContent = [relPath(input.path, cwd), input.glob, input.type && `type:${input.type}`].filter(Boolean).join(' · ');
      break;
    }
    case 'Glob': {
      sum.textContent = input.pattern;
      extra.textContent = relPath(input.path, cwd) || '';
      break;
    }
    case 'WebFetch': {
      // Only web links: a javascript: URL here would run in this page, which can approve tools.
      if (/^https?:\/\//i.test(input.url || '')) {
        const a = h('a', null, input.url);
        a.href = input.url; a.target = '_blank'; a.rel = 'noopener noreferrer';
        sum.append(a);
      } else sum.textContent = input.url || '';
      if (input.prompt) body.append(h('div', 'muted', input.prompt));
      break;
    }
    case 'WebSearch': sum.textContent = input.query; break;
    case 'TodoWrite': {
      const list = h('ul', 'todos');
      for (const t of input.todos || []) {
        const li = h('li', 'todo ' + t.status, t.status === 'in_progress' ? (t.activeForm || t.content) : t.content);
        list.append(li);
      }
      const done = (input.todos || []).filter((t) => t.status === 'completed').length;
      sum.textContent = `${done}/${(input.todos || []).length} done`;
      body.append(list);
      break;
    }
    case 'TaskCreate': {
      sum.textContent = input.subject || '';
      break;
    }
    case 'TaskUpdate': {
      const mark = { completed: '● done', in_progress: '◐ in progress', pending: '○ pending', deleted: '✗ deleted' }[input.status];
      sum.textContent = input.subject || (input.taskId ? `#${input.taskId}` : '');
      if (mark) extra.textContent = mark;
      break;
    }
    case 'Agent':
    case 'Task': {
      sum.textContent = input.description || '';
      extra.textContent = input.subagent_type || '';
      const prompt = h('details', 'sub-prompt');
      prompt.append(h('summary', null, 'Prompt'), markdown(input.prompt || ''));
      body.append(prompt, h('div', 'children'));
      break;
    }
    case 'ExitPlanMode': {
      sum.textContent = 'Plan ready for review';
      body.append(markdown(input.plan || ''));
      setOpen(true);
      break;
    }
    case 'Artifact': case 'ArtifactComments': case 'ArtifactData': {
      sum.textContent = [input.action || 'publish', input.title || input.file_path || input.url || input.collection].filter(Boolean).join(' · ');
      body.append(clamped(JSON.stringify(input, null, 2), 'json'));
      break;
    }
    case 'AskUserQuestion': {
      // The question's subject, not the tool's name.
      sum.textContent = (input.questions || []).map((q) => q.header || q.question).join(' · ');
      name.hidden = true;
      sum.classList.add('ask-title');
      collapsible = false;
      break;
    }
    default: {
      const hint = input.query ?? input.description ?? input.subject ?? input.name;
      if (typeof hint === 'string') sum.textContent = hint.split('\n')[0].slice(0, 120);
      const keys = Object.keys(input);
      if (keys.length) body.append(clamped(JSON.stringify(input, null, 2), 'json'));
    }
  }

  function setResult(r, patch, agent) {
    card.classList.remove('running');
    card.classList.add(r.is_error ? 'error' : 'done');
    const txt = stripAnsi(typeof r.content === 'string' ? r.content
      : (r.content || []).map((c) => c.text ?? `[${c.type}]`).join('\n'));
    result.innerHTML = '';
    if (r.is_error) {
      result.append(clamped(txt, 'err'));
      if (!b.quietErrors) setOpen(true);
      return;
    }
    if ((patch?.hunks?.length || patch?.truncated) && (b.name === 'Edit' || b.name === 'Write')) {
      // Replace the preview with the real patch (true file line numbers). One the daemon cut short (past
      // 3000 lines) says so, and the counts stay the input's: the cut hunks would undercount.
      if (patch.hunks?.length) {
        body.innerHTML = '';
        body.append(diffView(patch.hunks, langOf(file)));
      }
      if (patch.truncated) body.append(h('div', 'meta', 'The diff is cut at 3000 lines.'));
      else setChanges(countChanges(patch.hunks));
      return;
    }
    switch (b.name) {
      case 'Edit': case 'Write': case 'TodoWrite': case 'ExitPlanMode': case 'EnterPlanMode':
      case 'TaskCreate': case 'TaskUpdate': case 'AskUserQuestion':
        return; // the input view already says it all
      case 'Read': {
        const n = txt.split('\n').length;
        if (!extra.textContent) extra.textContent = `${n} lines`;
        result.append(clamped(txt));
        return;
      }
      case 'Agent': case 'Task': {
        if (agent?.status === 'async_launched') { extra.textContent = 'running in background'; return; }
        const stats = [agent?.toolUses != null && `${agent.toolUses} tools`, agent?.durationMs != null && `${(agent.durationMs / 1000).toFixed(0)}s`,
          agent?.tokens != null && `${(agent.tokens / 1000).toFixed(1)}k tokens`].filter(Boolean).join(' · ');
        if (stats) extra.textContent = [input.subagent_type, stats].filter(Boolean).join(' · ');
        const report = h('div', 'report');
        report.append(markdown(agent?.text ?? txt));
        result.append(report);
        return;
      }
      case 'WebFetch':
        result.append(markdown(clipText(txt)));
        return;
      case 'Artifact': case 'ArtifactComments': case 'ArtifactData': {
        // The published page lives on claude.ai: offer its link (only claude.ai https links).
        const urls = [...new Set(txt.match(/https:\/\/claude\.ai\/[\w\/.\-~%?=&#]+/g) || [])];
        if (urls.length) {
          const links = h('div', 'artifact-links');
          for (const u of urls.slice(0, 5)) {
            const a = h('a', null, u.length > 70 ? u.slice(0, 67) + '…' : u);
            a.href = u; a.target = '_blank'; a.rel = 'noopener noreferrer'; a.title = u;
            links.append(a);
          }
          result.append(links);
          if (b.name === 'Artifact' && !extra.textContent) { const a = links.firstChild.cloneNode(true); a.textContent = 'open ↗'; extra.append(a); }
        }
        if (txt.trim()) result.append(clamped(txt));
        return;
      }
      default:
        if (txt.trim()) result.append(clamped(txt));
    }
  }

  return {
    card,
    name: b.name,
    label: sum.textContent || name.textContent,
    children: body.querySelector('.children'),
    get changes() { return changes; },
    get status() { return card.classList.contains('asking') ? 'asking' : card.classList.contains('running') ? 'running' : card.classList.contains('error') ? 'error' : 'done'; },
    expand() { setOpen(true); },
    setResult,
    setApproval(el) { approval.innerHTML = ''; if (el) { approval.append(el); setOpen(true); } card.classList.toggle('asking', !!el); },
  };
}
