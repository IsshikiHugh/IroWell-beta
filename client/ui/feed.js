// Draws a conversation from what its engine reports (server/engines/contract.mjs, EVENTS): turns, the reply, steps,
// requests to you. The same for every engine; what an engine doesn't report is simply not there.
// (Claude's sessions are still drawn by app.js, until its engine reports these events.)
import { h, markdown, highlight, unifiedDiff, clamped, stripAnsi, relPath, fmtK } from './render.js';

const ICON = { command: '›_', read: '📄', edit: '✎', search: '⌕', fetch: '🌐', websearch: '🌐', agent: '⧉' };
const button = (text, cls, run) => { const b = h('button', cls, text); b.type = 'button'; b.onclick = run; return b; };
const link = (url, text = url) => {
  // Only web links: a javascript: URL here would run in this page, which can approve tools.
  if (!/^https?:\/\//i.test(url || '')) return h('span', null, text || '');
  const a = h('a', null, text);
  a.href = url; a.target = '_blank'; a.rel = 'noopener noreferrer';
  return a;
};

// The card of a tool, one line until it is opened: { card, name, label, children, status, expand(), update(item),
// output(text), setApproval(el) }.
export function itemCard(first, { cwd, mediaSrc }) {
  const card = h('div', 'tool running');
  card.dataset.id = first.id;
  const head = h('div', 'tool-head'), name = h('span', 'tool-name', first.tool === 'mcp' ? `${first.server} · ${first.name}` : first.name);
  const sum = h('span', 'tool-sum'), extra = h('span', 'tool-extra');
  head.append(h('span', 'tool-status'), h('span', 'tool-icon', ICON[first.tool] || '⚙'), name, sum, extra);
  const body = h('div', 'tool-body'), approval = h('div', 'tool-approval'), result = h('div', 'tool-result');
  card.append(head, body, approval, result);
  const setOpen = (v) => card.classList.toggle('open', v);
  head.onclick = (e) => { if (!e.target.closest('a,button,.file-link')) setOpen(!card.classList.contains('open')); };
  const fileLink = (el, path) => { el.classList.add('file-link'); el.dataset.path = path; el.title = 'Click: copy the absolute path · ⌘/Ctrl/Shift-click: open'; return el; };
  const oneLine = (t) => String(t ?? '').split('\n')[0].slice(0, 160);

  // What it was asked to do (an item may say more of it as it goes: drawn anew).
  function asked(i) {
    const children = body.querySelector(':scope > .children'); // (a subagent's steps stay)
    body.replaceChildren();
    if (i.tool === 'command') {
      sum.textContent = i.describe || oneLine(i.command); // (an engine that doesn't say what it is for: what it runs)
      const cmd = h('div');
      cmd.innerHTML = `<pre class="cmd"><code class="hljs">${highlight('$ ' + i.command, 'bash')}</code></pre>`;
      body.append(cmd);
      extra.textContent = i.background ? 'background' : i.exit ? `exit ${i.exit}` : '';
    } else if (i.tool === 'read') {
      fileLink(sum, i.path).textContent = relPath(i.path, cwd);
      extra.textContent = i.lines ? `lines ${i.from || 1}–${(i.from || 1) + i.lines - 1}` : i.from ? `from line ${i.from}` : '';
    } else if (i.tool === 'edit') {
      const n = (k) => i.files.reduce((a, f) => a + (f[k] || 0), 0);
      sum.textContent = i.files.length === 1 ? relPath(i.files[0].path, cwd) : i.files.map((f) => f.path.split('/').pop()).join(', ');
      if (i.files.length === 1) fileLink(sum, i.files[0].path);
      if (i.files.some((f) => f.added != null)) extra.replaceChildren(h('span', 'plus', `+${n('added')}`), ' ', h('span', 'minus', `−${n('removed')}`));
      for (const f of i.files) {
        if (i.files.length > 1 || f.how === 'move' || f.how === 'delete') {
          const line = h('div', 'meta');
          line.append(fileLink(h('span', null, relPath(f.path, cwd)), f.path), { move: ` → ${relPath(f.to, cwd)}`, delete: ' deleted', add: ' new' }[f.how] || '');
          body.append(line);
        }
        if (f.diff) body.append(unifiedDiff(f.diff, f.path));
      }
    } else if (i.tool === 'search') { sum.textContent = `"${i.query}"`; extra.textContent = relPath(i.path, cwd) || ''; }
    else if (i.tool === 'fetch') sum.replaceChildren(link(i.url));
    else if (i.tool === 'websearch') sum.textContent = i.query;
    else if (i.tool === 'agent') {
      sum.textContent = i.describe || oneLine(i.prompt);
      extra.textContent = [i.agent, i.model].filter(Boolean).join(' · ');
      const prompt = h('details', 'sub-prompt');
      prompt.append(h('summary', null, 'Prompt'), markdown(i.prompt));
      body.append(prompt, children || h('div', 'children'));
    } else {
      const input = i.tool === 'skill' ? i.input : i.input == null ? '' : typeof i.input === 'string' ? i.input : JSON.stringify(i.input, null, 2);
      if (i.tool === 'skill') sum.textContent = i.skill;
      else if (typeof i.input === 'object' && i.input) sum.textContent = oneLine(Object.values(i.input).find((v) => typeof v === 'string'));
      if (input) body.append(clamped(input, 'json'));
    }
  }
  // What came of it.
  function came(i) {
    result.replaceChildren();
    const text = stripAnsi(i.output || '');
    if (i.tool === 'websearch') for (const l of i.links || []) { const row = h('div'); row.append(link(l.url, l.title || l.url)); result.append(row); }
    else if (!text.trim()) ; // (nothing to show)
    else if (i.failed) result.append(clamped(text, 'err'));
    else if (i.tool === 'agent') { const r = h('div', 'report'); r.append(markdown(text)); result.append(r); }
    else if (i.tool === 'fetch') result.append(markdown(text));
    else result.append(clamped(text));
    if (i.tool === 'read' && !extra.textContent && text) extra.textContent = `${text.replace(/\n$/, '').split('\n').length} lines`;
    if (i.images?.length) { const row = h('div', 'thumbs'); for (const im of i.images) { const el = h('img'); el.src = mediaSrc(im); el.loading = 'lazy'; row.append(el); } result.append(row); }
  }
  let said = '', raf = 0;
  asked(first);
  return {
    card, name: first.name, label: sum.textContent || name.textContent,
    get children() { return body.querySelector(':scope > .children'); },
    get status() { return card.classList.contains('asking') ? 'asking' : card.classList.contains('running') ? 'running' : card.classList.contains('error') ? 'error' : 'done'; },
    expand() { setOpen(true); },
    update(i) {
      asked(i);
      if (i.phase !== 'end') return;
      cancelAnimationFrame(raf);
      came(i);
      card.classList.remove('running');
      card.classList.add(i.failed ? 'error' : 'done');
      if (i.failed && i.output) setOpen(true);
    },
    // Its output while it runs, as it comes (a frame at a time; the last of a long one).
    output(text) {
      said = (said + text).slice(-20000);
      raf ||= requestAnimationFrame(() => { raf = 0; if (card.classList.contains('running')) result.replaceChildren(clamped(stripAnsi(said))); });
    },
    setApproval(el) { approval.replaceChildren(...(el ? [el] : [])); if (el) setOpen(true); card.classList.toggle('asking', !!el); },
  };
}

// The box of a request: what it says, the engine's own choices or its questions. `send({ choice, answers, reason })`.
function askBox(q, send, tell) {
  const box = h('div', 'approval'), btns = h('div', 'btns');
  if (q.kind === 'permission') {
    box.append(h('div', 'ask', q.text));
    if (q.why) box.append(h('div', 'muted', q.why));
    const deny = q.choices.find((c) => c.tone === 'deny'), instead = h('textarea', 'other');
    if (deny) {
      instead.rows = 1;
      instead.placeholder = 'Or say what to do instead';
      instead.onkeydown = (ev) => { if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing && instead.value.trim()) { ev.preventDefault(); send({ choice: deny.id, reason: instead.value }); } };
      box.append(instead);
    }
    let first = true;
    for (const c of q.choices) {
      const b = button(c.label, c.tone === 'allow' && first ? 'primary' : null, () => send({ choice: c.id, ...(c === deny && instead.value.trim() ? { reason: instead.value } : {}) }));
      if (c.tone === 'allow') first = false;
      if (c.scope) b.title = c.scope;
      btns.append(b);
    }
    box.append(btns);
    return box;
  }
  const readers = []; // each: { id, read() → [text], or null with nothing in it, must, what }
  if (q.kind === 'question') {
    box.questions = q.questions.map((x) => ({ question: x.id })); // (showAnswers finds the answer of each by it)
    q.questions.forEach((x, n) => {
      const qbox = h('div', 'q'), opts = h('div', 'opts');
      if (x.title && q.questions.length > 1) qbox.append(h('span', 'chip', x.title));
      qbox.append(h('div', 'qtext', x.text));
      for (const o of x.options) {
        const lab = h('label', 'opt'), inp = h('input'), txt = h('span', 'opt-text');
        Object.assign(inp, { type: x.many ? 'checkbox' : 'radio', name: `${q.id}-${n}`, value: o.label });
        inp.dataset.id = o.id;
        txt.append(h('span', 'opt-label', o.label));
        if (o.description) txt.append(h('span', 'desc', o.description));
        if (o.preview) txt.append(h('pre', 'out', o.preview));
        lab.append(inp, txt);
        opts.append(lab);
      }
      qbox.append(opts);
      const own = x.own ? h(x.secret ? 'input' : 'textarea', 'other') : null;
      if (own) {
        if (x.secret) own.type = 'password'; else { own.rows = 1; own.addEventListener('input', () => fit(own)); }
        own.placeholder = x.options.length ? 'Something else? Type your own answer' : 'Your answer';
        // A single choice is either an option or your own text, never both.
        if (!x.many) {
          own.addEventListener('input', () => { if (own.value.trim()) opts.querySelectorAll('input:checked').forEach((i) => (i.checked = false)); });
          opts.addEventListener('change', () => { own.value = ''; });
        }
        own.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) { ev.preventDefault(); submit(); } });
        qbox.append(own);
      }
      box.append(qbox);
      readers.push({ id: x.id, must: true, what: x.text, read: () => [...[...opts.querySelectorAll('input:checked')].map((i) => i.dataset.id), ...(own?.value.trim() ? [own.value.trim()] : [])] });
    });
  } else {
    box.append(h('div', 'ask', q.text));
    if (q.url) { const row = h('div'); row.append(link(q.url, 'Open the page ↗')); box.append(row); }
    for (const f of q.fields || []) {
      const lab = h('label', 'form-field', f.label), choice = f.kind === 'choice' || f.kind === 'choices';
      const el = h(choice ? 'select' : 'input');
      if (choice) { el.multiple = f.kind === 'choices'; for (const o of f.options || []) { const x = h('option', null, o.label); x.value = o.id; x.selected = [].concat(f.value ?? []).includes(o.id); el.append(x); } }
      else { el.type = { number: 'number', bool: 'checkbox' }[f.kind] || 'text'; if (f.kind === 'number') el.step = 'any'; if (f.kind === 'bool') el.checked = f.value === true; else if (f.value != null) el.value = f.value; }
      if (f.description) el.title = f.description;
      lab.append(el);
      box.append(lab);
      readers.push({ id: f.id, must: f.required && f.kind !== 'bool', what: f.label, read: () => (f.kind === 'bool' ? [String(el.checked)] : choice ? [...el.selectedOptions].map((o) => o.value) : el.value ? [el.value] : []) });
    }
  }
  function submit() {
    const answers = {};
    for (const r of readers) {
      const a = r.read();
      if (!a.length && r.must) return tell(`Please answer: ${r.what}`);
      if (a.length) answers[r.id] = a;
    }
    send({ answers });
  }
  btns.append(button('Skip', null, () => send({})), button('Submit', 'primary', submit));
  box.append(btns);
  return box;
}
const fit = (ta) => { ta.style.height = 'auto'; ta.style.height = `${ta.scrollHeight + ta.offsetHeight - ta.clientHeight}px`; };

// `ui`: what app.js draws with (see there). event(e) takes one of the log's { kind: 'ev', ev, of, past, ms }.
export function createFeed(ui) {
  let opening = null; // a turn that has begun and has no section yet: what comes first says what started it
  const asks = new Map();
  const pics = (images) => images?.map((im) => ({ ...im }));
  function head(i) {
    if (!opening) return;
    const { e, ev } = opening, at = { seq: e.seq, ts: e.ts, sent: ev.at || e.ts || null, sid: e.sid };
    opening = null;
    if (i.kind === 'user') ui.startTurn({ ...at, text: i.text, images: pics(i.images), turn: ev.turn });
    else if (i.kind === 'note') ui.trigger({ ...at, ...i });
    else ui.trigger({ ...at, source: 'other', title: '' });
    ui.turn().id = ev.turn;
  }
  function item(i) {
    const was = opening;
    head(i);
    if (i.kind === 'user') return;
    if (i.kind === 'note') { if (!was) ui.trigger({ ...i, sent: i.at || null, turn: false }); return; }
    if (i.kind === 'tool') {
      let api = ui.tools.get(i.id);
      if (!api) {
        api = itemCard(i, ui);
        api.startedAt = i.at || null;
        ui.tools.set(i.id, api);
        ui.settleBare(i.parent || '');
        ui.dropLive(i.parent || '');
        ui.putStep(api.card, api, i.parent);
      }
      if (i.phase === 'start') return;
      api.update(i);
      if (i.phase === 'end') {
        ui.dropLive(i.id); // (a subagent's last text, cut off)
        const turn = ui.turn();
        if (i.tool === 'edit' && !i.failed && turn) for (const f of i.files) {
          const path = f.to || f.path, c = turn.changes.get(path);
          turn.changes.set(path, { file: path, add: (c?.add || 0) + (f.added || 0), del: (c?.del || 0) + (f.removed || 0) });
        }
      }
      ui.stepChanged(api);
      return;
    }
    if (i.phase !== 'end' || !i.text?.trim()) return;
    if (i.kind === 'text') ui.reply(i.text, i.parent); else ui.thinking(i.text, i.parent);
  }
  const LEVEL = { info: 'note', warn: 'warn', error: 'warn' };
  return {
    event(e) {
      const { ev } = e;
      switch (ev.type) {
        case 'turn.start':
          opening = e.of ? null : { e, ev };
          if (e.of && ui.turn()) ui.turn().id = ev.turn;
          return;
        case 'item': return item(ev);
        case 'notice':
          if (ev.code === 'compacted') return ui.put(h('div', 'meta divider', ev.text));
          return ui.put(h('div', `meta ${LEVEL[ev.level]}`, ev.text));
        case 'ask': {
          head(ev);
          const box = askBox(ev, (answer) => ui.answer(ev.id, answer), ui.tell);
          asks.set(ev.id, ev);
          return ui.placeAsk(ev.id, box, { item: ev.item, question: ev.kind === 'question', head: ev.kind === 'question' ? ev.questions.map((q) => q.title || q.text).join(' · ') : ev.kind === 'form' ? 'Input needed' : 'Permission' });
        }
        case 'ask.done': {
          const q = asks.get(ev.id);
          if (!q) return;
          const cancelled = ev.how === 'gone', c = q.choices?.find((x) => x.id === ev.choice);
          const allow = !cancelled && (q.kind === 'permission' ? c?.tone !== 'deny' : !!ev.answers);
          const labels = (id, list) => list.map((a) => q.questions?.find((x) => x.id === id)?.options.find((o) => o.id === a)?.label ?? a).join(', ');
          return ui.settleAsk(ev.id, { allow, cancelled, always: c?.tone === 'always', ...(q.kind !== 'permission' && !cancelled && !ev.answers ? { verdict: '✗ skipped' } : {}),
            ...(ev.reason ? { verdict: `✗ denied: ${ev.reason}` } : {}), ...(ev.answers ? { answers: q.kind === 'question' ? Object.fromEntries(Object.entries(ev.answers).map(([id, a]) => [id, labels(id, a)])) : {} } : {}) });
        }
        case 'turn.end': {
          if (opening) { opening = null; return; } // (it showed nothing of its own: a compaction, say)
          const turn = ui.turn();
          if (!turn || turn.id !== ev.turn) return;
          turn.lastUuid = ev.turn; // (where Branch from here cuts)
          ui.dropLive('');
          if (ev.error) ui.put(h('div', 'err', ev.error));
          const { input, output } = ev.tokens, parts = [{ done: '✓ done', interrupted: '■ stopped', failed: '✗ failed' }[ev.how]];
          if (e.ms != null) parts.push(`${(e.ms / 1000).toFixed(1)}s`);
          if (input || output) parts.push(`${ev.tokens.guess ? '≈ ' : ''}${fmtK(input)} in · ${fmtK(output)} out`);
          ui.endTurn(h('div', `meta result${ev.how === 'failed' ? ' warn' : ''}`, parts.join(' · ')), ev.how === 'done');
        }
      }
    },
    output(id, text) { ui.tools.get(id)?.output?.(text); },
  };
}
