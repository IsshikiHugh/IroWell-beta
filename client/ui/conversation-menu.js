// File references and the conversation’s context menu.
import { copyText, toast, contextMenu, pointer } from "./modal.js";
import { createResources } from "./resources.js";
import { relPath, fmtK, highlight, langOf, esc, h, imeKey, toggleLog } from "./render.js";
import { meta, $, typingIn, fitArea } from "./shared.js";
import { OBJ, quoteBlock } from "./message.js";

export function createConversationMenu(context) {
  const { addQuote } = context;

  // Paths Claude references: click copies the absolute path on the server (relative paths are taken
  // from the session directory); ⌘/Ctrl/Shift-click opens it: text in the file viewer (at the lines the
  // reference names, if any), images and videos in a dialog of their own (ui/resources.js).
  function absPath(p) {
    const cwd = context.sessions[context.current]?.cwd || context.remoteHome || '/';
    let full = p;
    if (p === '~' || p.startsWith('~/')) full = (context.remoteHome || '~') + p.slice(1);
    else if (!p.startsWith('/')) full = `${cwd}/${p}`;
    const out = [];
    for (const seg of full.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') out.pop(); else out.push(seg);
    }
    return (full.startsWith('/') ? '/' : '') + out.join('/');
  }

  async function copyPathRef(el) {
    const abs = absPath(el.dataset.path);
    const text = abs + (el.dataset.line ? `:${el.dataset.line}${el.dataset.lineEnd ? `-${el.dataset.lineEnd}` : ''}` : '');
    if (!await copyText(text, el, `Copied ${text}`)) return;
    const st = await context.call('stat', { sid: context.current, path: abs }, { quiet: true });
    if (st && !st.exists) toast(`Copied, but ${abs} does not exist on the server`, el);
  }

  // A folder doesn't open: once known to be one, its reference only copies its path.
  async function openPathRef(el) {
    if (el.classList.contains('path-dir')) return;
    const st = await context.call('stat', { sid: context.current, path: absPath(el.dataset.path) });
    if (!st) return;
    if (!st.exists) return toast(`Not found on the server: ${st.path}`, el);
    if (st.dir) return markDir(el);
    const from = Number(el.dataset.line);
    resources.open(st.path, st, { lines: from ? { from, to: Number(el.dataset.lineEnd) || from } : null, anchor: el });
  }
  function markDir(el) {
    el.classList.add('path-dir');
    el.title = 'A folder · click: copy the absolute path';
  }
  // A reference is looked up the first time the pointer rests on it, so a folder never shows as openable.
  document.addEventListener('mouseover', async (ev) => {
    const ref = ev.target.closest?.('.path-ref');
    if (!ref?.dataset.path || ref.dataset.checked) return;
    ref.dataset.checked = '1';
    if (/\/$/.test(ref.dataset.path)) return markDir(ref);
    const st = await context.call('stat', { sid: context.current, path: absPath(ref.dataset.path) }, { quiet: true });
    if (st?.dir) markDir(ref);
  });

  const resources = createResources({ call: context.call, post: context.post, openModal: (t) => context.openModal(t), closeModal: context.closeModal, label: (p) => relPath(p, context.sessions[context.current]?.cwd), showText, toast, token: context.token });

  // A text file ({ path, size, text, binary, truncated }) in the dialog opened for it.
  // `lines` ({ from, to }, from a reference like a.py:12-40): the viewer opens at them, marked in the gutter.
  function showText(body, r, lines) {
    body.innerHTML = '';
    body.parentElement.querySelector('.modal-title').title = r.path;
    if (r.binary) return body.append(meta(`Binary file, ${fmtK(r.size)} bytes`));
    if (r.truncated) body.append(meta(`Showing the first 1 MB of ${fmtK(r.size)} bytes`, 'warn'));
    const html = r.text.length < 300000 ? highlight(r.text, langOf(r.path)) : esc(r.text);
    const n = r.text.split('\n').length;
    const wrap = h('div', 'fileview');
    const nums = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i).join('\n');
    const gutter = h('pre', 'gutter');
    const to = Math.min(lines?.to, n);
    const mark = lines?.from <= n ? h('span', 'lines', nums(lines.from, to)) : null; // (a block: it breaks the line before and after itself)
    if (mark) gutter.append(nums(1, lines.from - 1), mark, nums(to + 1, n));
    else gutter.textContent = nums(1, n);
    const pre = h('pre', 'src');
    pre.innerHTML = `<code class="hljs">${html}</code>`;
    wrap.append(gutter, pre);
    body.append(wrap);
    // (the first of them two fifths of the way down the viewer)
    if (mark) body.scrollTop = mark.getBoundingClientRect().top - body.getBoundingClientRect().top - 0.4 * body.clientHeight;
  }

  // On macOS, Control-click arrives as a context-menu click.
  document.addEventListener('contextmenu', (ev) => {
    const ref = ev.target.closest('.path-ref, .file-link');
    if (ref?.dataset.path && ev.ctrlKey) { ev.preventDefault(); openPathRef(ref); }
  });

  // ---------------------------------------------------------------- right-click in the conversation
  // The menu is for what is under the pointer: the selection (when the click is on it), then a file path, a link,
  // a code block or a tool's output, your message, a reply. Anything else, Shift+right-click, and the text fields
  // keep the browser's own menu.
  const isMac = /Mac/.test(navigator.platform);
  // The selection in the conversation, if the point (x, y) is on it: { text, code (all of it in one code block) }.
  function feedSelection(x, y) {
    const sel = getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    const feed = $('feed'), r = sel.getRangeAt(0);
    if (!feed.contains(r.commonAncestorContainer)) return null;
    if (x != null && ![...r.getClientRects()].some((b) => x >= b.left - 2 && x <= b.right + 2 && y >= b.top - 2 && y <= b.bottom + 2)) return null;
    const text = String(sel);
    if (!text.trim()) return null;
    const at = r.commonAncestorContainer.nodeType === 1 ? r.commonAncestorContainer : r.commonAncestorContainer.parentElement;
    return { text, code: !!at?.closest('pre') };
  }
  // A reply's text without the UI's block markers (:::reply, :::log, :::ask[1], :::).
  const withoutMarkers = (md) => md.split('\n').filter((l) => !/^\s*:::(\w+(\[\d+\])?)?\s*$/.test(l)).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  const codeOf = (block) => (block.querySelector('code') || block).textContent.replace(/\n$/, '');
  function feedMenu(t, x, y) {
    const copyKey = isMac ? '⌘C' : 'Ctrl+C';
    const picked = feedSelection(x, y);
    if (picked) return [
      { label: 'Quote', key: '>', run: () => addQuote(picked.text, picked.code) },
      { label: 'Ask aside (btw)…', run: () => askAside(picked.text, picked.code) },
      { label: 'Copy', key: copyKey, run: () => copyText(picked.text, t) },
    ];
    const ref = t.closest('.path-ref, .file-link');
    if (ref?.dataset.path) return [
      { label: 'Open', key: isMac ? '⌘-click' : 'Ctrl+click', run: () => openPathRef(ref) },
      { label: 'Copy path', key: 'click', run: () => copyPathRef(ref) },
    ];
    const link = t.closest('a[href]');
    if (link && /^https?:/.test(link.href)) return [
      { label: 'Open link', run: () => window.open(link.href, '_blank', 'noopener') },
      { label: 'Copy link', run: () => copyText(link.href, link, 'Link copied') },
    ];
    const code = t.closest('.codeblock, pre');
    if (code && !t.closest('.turn-q')) return [
      { label: 'Quote code block', run: () => addQuote(codeOf(code), true) },
      { label: 'Copy code', run: () => copyText(codeOf(code), code) },
    ];
    const q = t.closest('.turn-q');
    if (q?.request) {
      const { e, turn } = q.request;
      return [
        { label: 'Copy message', run: () => copyText(e.text.replaceAll(OBJ, ''), q) },
        ...(e.sid ? ['sep', ...context.turnItems(e, turn)] : []),
      ];
    }
    const md = t.closest('.md.assistant');
    if (md) {
      const block = t.closest('p, li, blockquote, h1, h2, h3, h4, h5, h6, td, th, .math-block');
      const para = block && md.contains(block) && block.innerText.trim();
      return [
        ...(para ? [{ label: 'Quote paragraph', run: () => addQuote(para) }] : []),
        { label: 'Copy reply as Markdown', run: () => copyText(context.turns.mdSource.has(md) ? withoutMarkers(context.turns.mdSource.get(md)) : md.innerText, md) },
      ];
    }
    return null;
  }
  $('feed').addEventListener('contextmenu', (ev) => {
    if (ev.shiftKey || ev.defaultPrevented) return;
    const t = ev.target;
    if (t.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return;
    if (ev.ctrlKey && t.closest('.path-ref, .file-link')) return; // (Control-click on a path opens it: above)
    const items = feedMenu(t, ev.clientX, ev.clientY);
    if (!items) return;
    ev.preventDefault();
    contextMenu(items, pointer(ev));
  });
  // > with text selected in the conversation quotes it (outside the text fields, where it types).
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== '>' || ev.ctrlKey || ev.altKey || ev.metaKey || imeKey(ev) || ev.defaultPrevented) return;
    if (typingIn(ev.target) || $('modal')) return;
    const picked = feedSelection();
    if (!picked) return;
    ev.preventDefault();
    addQuote(picked.text, picked.code);
  });
  // Ask aside (btw) on a selection: a side question with the selection quoted in its box, for you to ask about.
  function askAside(text, code) {
    if (!context.canBtw(context.sessions[context.current])) return;
    context.openBtwCard({});
    const f = context.aside.btw.els.follow;
    f.value = quoteBlock({ quote: text.replace(/\s+$/, ''), code }) + '\n\n';
    fitArea(f);
    f.focus();
    f.setSelectionRange(f.value.length, f.value.length);
  }

  // A code block's Copy button says how the copy went for a moment: { label (its own), timer }.
  const copyFlash = new WeakMap();
  document.addEventListener('click', async (ev) => {
    const ref = ev.target.closest('.path-ref, .file-link');
    if (ref?.dataset.path) {
      ev.preventDefault();
      return ev.metaKey || ev.ctrlKey || ev.shiftKey ? openPathRef(ref) : copyPathRef(ref);
    }
    const code = ev.target.closest('code.code-copy');
    if (code) {
      const text = code.textContent.trim();
      return copyText(text, code, `Copied ${text}`);
    }
    const btn = ev.target.closest('.codeblock .copy');
    if (btn) {
      const f = copyFlash.get(btn) || { label: btn.innerHTML }; // clicked again before it went back: still its own label
      copyFlash.set(btn, f);
      btn.textContent = await copyText(btn.closest('.codeblock').querySelector('code').textContent) ? 'Copied' : 'Failed';
      clearTimeout(f.timer);
      f.timer = setTimeout(() => { btn.innerHTML = f.label; copyFlash.delete(btn); }, 1200);
      return;
    }
    // A log in a reply opens and closes from its dot (style/markdown.css: .md-log-dot), if it has more than its first line.
    const log = ev.target.closest('.turn-body > .md > .md-log > .md-log-dot')?.parentElement;
    if (log && (log.classList.contains('more') || log.classList.contains('open'))) toggleLog(log);
  });

  return {
    get resources() { return resources; },
    get isMac() { return isMac; }
  };
}
