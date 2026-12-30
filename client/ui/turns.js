// The conversation feed, turn cards, and scrolling between turns.
import { $, fitArea, meta, isEv, lessMotion, nativeId } from "./shared.js";
import { h, markdown, relPath } from "./render.js";
import { LogoMotion } from "./logo-motion.js";
import { REF } from "./richinput.js";
import { chipOf, OBJ, isCommand, requestTitle } from "./message.js";
import { createFeed } from "./feed.js";
import { tell } from "./dialog.js";
import { robotIcon } from "./autohost.js";

export function createTurns(context) {
  let thinkingEl = null, thinkingLogo = null, thinkingFor = null; // the logo under the latest message while Claude works (syncThinking)
  // Per-render state of the open conversation. The feed is a list of turns; each turn is
  // the question (sticky while you scroll its answer), the answer, and a footer.
  let view = null;
  const { renderQueue, renderControls, engineSeg, switchEngine, loadTranscript, turnMenu, reopen } = context;

  // ---------------------------------------------------------------- feed: turns

  const feed = () => $('feed');
  const nearBottom = () => { const f = feed(); return f.scrollHeight - f.scrollTop - f.clientHeight < 120; };
  const scrollDown = () => { const f = feed(); f.scrollTop = f.scrollHeight; scrolledUp = false; };

  // The logo turning under the latest message while the main process works: a message sent now would wait for it
  // (starting the session counts too, not waiting on you). It also keeps the end of the reply clear of the composer.
  // When the work ends it finishes its turn, then hides, keeping its place (the feed does not jump at the end of every
  // turn; a feed drawn anew drops it); it is always the feed's last child.
  function syncThinking() {
    const s = context.sessions[context.current];
    const on = !!s && view?.sid === context.current && context.connected() && (s.state === 'running' || !!s.pending);
    // (a feed drawn anew drops it: back it goes, as long as it turns for this session, ending its turn or not)
    if (on || (thinkingLogo?.running && thinkingFor === context.current)) {
      if (!thinkingEl) { thinkingEl = h('div', 'feed-thinking'); thinkingLogo = new LogoMotion(thinkingEl, 'feed-thinking'); }
      thinkingFor = context.current;
      placeThinking();
    }
    if (on) thinkingEl.classList.remove('idle');
    if (!thinkingLogo) return;
    // The message it turned for was just taken back (Stop right after sending it): gone at once, as if never sent.
    if (!on && thinkingFor === context.current && Date.now() - (s?.unsentAt || 0) < 3000) {
      thinkingLogo.cancel();
      thinkingEl.classList.add('idle');
      return;
    }
    thinkingLogo.hold('work', on);
    if (!on) thinkingLogo.settled().then(() => { if (!thinkingLogo.running) thinkingEl.classList.add('idle'); });
  }
  function placeThinking() {
    const f = feed();
    if (f.lastElementChild === thinkingEl) return;
    const stick = following();
    f.append(thinkingEl);
    fitFeedPad();
    if (stick) scrollDown();
  }
  // Whatever goes into the feed itself (a turn, a note) goes above it.
  new MutationObserver(() => { if (thinkingEl?.parentElement === feed()) placeThinking(); }).observe(feed(), { childList: true });

  // Where you were in a session you left, and what you had opened or typed in it (by its own id, as its input is kept:
  // bufKey; a reconnect gives it a new sid), drawn so again when you come back; at the bottom, it opens at the bottom as before.
  const readings = new Map();
  function saveReading() {
    if (!view || !context.sessions[view.sid] || !view.turns.length) return;
    const f = feed(), key = context.bufKey(view.sid);
    const r = { folds: new Map(), drafts: new Map() };
    for (const t of view.turns) {
      if (!t.sec.isConnected) continue;
      t.sec.querySelectorAll('.steps').forEach((g, i) => r.folds.set(`${t.seq}:s${i}`, g.classList.contains('open')));
      t.sec.querySelectorAll('details').forEach((d, i) => r.folds.set(`${t.seq}:d${i}`, d.open));
      r.folds.set(`${t.seq}:q`, t.sec.querySelector('.turn-q')?.classList.contains('open'));
    }
    for (const c of f.querySelectorAll('.tool[data-id]')) r.folds.set(`t:${c.dataset.id}`, c.classList.contains('open'));
    // (a question half answered: its ticks and its own answers)
    for (const [rid, box] of view.approvals) {
      if (box.classList.contains('settled') || !box.querySelector('.q')) continue;
      r.drafts.set(rid, { ticked: [...box.querySelectorAll('.opt input')].map((i) => i.checked), own: [...box.querySelectorAll('textarea')].map((t) => t.value) });
    }
    if (!nearBottom()) {
      const top = f.scrollTop + (parseFloat(getComputedStyle(f).getPropertyValue('--fade')) || 0);
      const t = view.turns.findLast((x) => x.sec.isConnected && x.sec.offsetTop <= top) || view.turns.find((x) => x.sec.isConnected);
      if (t) Object.assign(r, { seq: t.seq, off: f.scrollTop - t.sec.offsetTop, pinned: pinned === t.sec });
    }
    readings.set(key, r);
  }
  // (true when it put the feed where it was)
  function restoreReading(sid) {
    const r = readings.get(context.bufKey(sid));
    if (!r || !view) return false;
    readings.delete(context.bufKey(sid));
    // (what waits for you keeps the opening it got when drawn: a request that came while you were away was not
    // there when its group or card was last seen folded)
    const waits = (el) => el.classList.contains('asking') || !!el.querySelector('.tool.asking');
    for (const t of view.turns) {
      t.sec.querySelectorAll('.steps').forEach((g, i) => { const o = r.folds.get(`${t.seq}:s${i}`); if (o != null && o !== g.classList.contains('open') && !waits(g)) g.querySelector(':scope > .steps-head')?.click(); });
      t.sec.querySelectorAll('details').forEach((d, i) => { const o = r.folds.get(`${t.seq}:d${i}`); if (o != null) d.open = o; });
      const q = t.sec.querySelector('.turn-q');
      if (r.folds.get(`${t.seq}:q`) && q && !q.classList.contains('open')) q.querySelector('.turn-expand')?.click();
    }
    for (const c of feed().querySelectorAll('.tool[data-id]')) {
      const o = r.folds.get(`t:${c.dataset.id}`);
      if (o != null && o !== c.classList.contains('open') && !c.querySelector('.q') && !waits(c)) c.querySelector('.tool-head')?.click(); // (a question's head folds it instead)
    }
    for (const [rid, d] of r.drafts) {
      const box = view.approvals.get(rid);
      if (!box || box.classList.contains('settled')) continue;
      box.querySelectorAll('.opt input').forEach((i, n) => { i.checked = !!d.ticked[n]; });
      box.querySelectorAll('textarea').forEach((t, n) => { t.value = d.own[n] || ''; fitArea(t); });
    }
    const t = r.seq != null ? view.turns.find((x) => x.seq === r.seq) : null;
    if (!t?.sec.isConnected) return false;
    fitFeedPad();
    const f = feed();
    f.scrollTop = t.sec.offsetTop + r.off;
    if (r.pinned) pinned = t.sec;
    return true;
  }
  function renderFeed() {
    saveReading();
    const f = feed();
    const last = view?.turns?.at(-1)?.sec;
    if (last) feedSizeObserver.unobserve(last);
    fitObserver.disconnect(); // the old feed's file lists go; the new one observes its own
    f.innerHTML = '';
    unpin();
    $('outline').innerHTML = '';
    const s = context.sessions[context.current];
    renderQueue(); // first: the queue above the composer is this session's, even if drawing the feed fails below
    context.progress.sync(); // and so is the progress list at the rail's foot
    context.todo.sync(); // and the to-do list in the rail's Todo tab
    view = s ? {
      sid: context.current, tools: new Map(), groups: new Map(), approvals: new Map(), unsettled: 0, live: new Map(), bare: new Map(),
      turns: [], turn: null, preamble: h('div', 'preamble'),
    } : null;
    if (s) view.feed = feedOf(s);
    if (!s) { f.append(h('div', 'empty', 'Pick a session on the left, or start one with + on a folder.')); return renderControls(); }
    if (s.draft && !s.pending) {
      const intro = h('div', 'draft-intro');
      const pick = h('div', 'seg draft-engine');
      pick.setAttribute('role', 'group');
      pick.setAttribute('aria-label', 'Session engine');
      pick.append(...engineSeg(s.engine, (e) => e.vendor, (engine) => { switchEngine(s, engine); context.input.focus(); }));
      intro.append(h('div', 'di-t', 'New session'), h('div', 'di-dir', context.tilde(s.cwd)), pick);
      f.append(intro);
      return renderControls();
    }
    // A long session opens on its last turns: drawing thousands (Markdown, highlighting, diffs) froze the page
    // for seconds on every switch. "Show earlier turns" at the top draws more.
    const from = feedStart(s, s.feedTurns || FEED_TURNS);
    if (from.hidden > 0) {
      const btn = h('button', 'feed-earlier', `Show ${Math.min(from.hidden, FEED_MORE)} earlier turn${Math.min(from.hidden, FEED_MORE) > 1 ? 's' : ''} (${from.hidden} not shown)`);
      btn.onclick = () => showEarlier(s);
      f.append(btn);
    }
    f.append(view.preamble);
    if (s.dormant && !s.transcript) loadTranscript(context.current);
    // (the groups of steps get their heads once all of it is in: see refreshGroup)
    stale = new Set();
    try {
      if (from.index > 0 && s.events[0]?.kind === 'created') appendEvent(s.events[0]);
      for (let i = from.index; i < s.events.length; i++) appendEvent(s.events[i]);
    } finally {
      const groups = stale;
      stale = null;
      for (const g of groups) refreshGroup(g);
    }
    context.resumeLive(s);
    if (s.pending?.kind === 'new') startTurn({ text: s.pending.text, images: s.pending.images, shown: s.pending.shown, ts: s.pending.at });
    if (s.pending) putText(meta(s.pending.kind === 'new' ? 'starting the session…' : 'starting the branch…', 'note pending-note'));
    fitFeedPad();
    if (!restoreReading(context.current)) scrollDown();
    markActiveTurn();
    renderControls();
  }

  // Where the feed starts drawing for the last `n` turns.
  // Never after a question or approval still waiting for an answer (its card must be there to answer it).
  const FEED_TURNS = 60, FEED_MORE = 100;
  function feedStart(s, n) {
    const starts = [], open = new Map();
    s.events.forEach((e, i) => {
      if (e.kind === 'notify' || e.kind === 'user_text' || (isEv(e, 'turn.start') && !e.of)) starts.push(i);
      else if (isEv(e, 'ask')) open.set(e.ev.id, i);
      else if (isEv(e, 'ask.done')) open.delete(e.ev.id);
    });
    const hidden = Math.min(starts.length - n, starts.filter((i) => i <= Math.min(...open.values())).length - 1);
    return hidden > 0 ? { index: starts[hidden], hidden } : { index: 0, hidden: 0 };
  }
  // More of the earlier conversation, keeping the turn that was first on screen where it was. It is found
  // counted from the end (a transcript's turns, a detached session's, have no seq to find it by).
  function showEarlier(s) {
    const first = view?.turns[0], f = feed();
    const n = view?.turns.length || 0, offset = first ? first.sec.offsetTop - f.scrollTop : 0;
    s.feedTurns = (s.feedTurns || FEED_TURNS) + FEED_MORE;
    renderFeed();
    const again = n ? view?.turns.at(-n) : null;
    if (again) { fitFeedPad(); f.scrollTop = again.sec.offsetTop - offset; markActiveTurn(); }
  }


  // Like the terminal's fullscreen mode, any question can be scrolled up to the very top: the feed
  // always ends with enough blank space for the last one, which its reply then fills. Anchors scroll a
  // question there, and so does each new message, whose reply then grows below it (no following the
  // bottom) until you scroll yourself.
  //
  // While a turn is pinned, nothing else moves the feed: the reply streaming in, the composer or the
  // activity line changing the feed's height, the blank space shrinking. Any scroll of your own unpins it.
  const FEED_PAD = 24;
  let pinned = null;    // the turn section held at the top
  let smoothing = null; // { timer } while jumpToTurn's smooth scroll runs
  const pinTop = (f, sec) => Math.max(0, sec.offsetTop - (parseFloat(getComputedStyle(f).getPropertyValue('--fade')) || 0)); // its card just below the header's fade
  // (not once you scroll up yourself, however little: near the bottom, each frame of the reply pulled you back down.
  // Back at the very bottom, it follows again)
  let scrolledUp = false, sentAt = 0; // (and when this page last sent a message)
  const following = () => !pinned && !scrolledUp && nearBottom(); // keep the bottom in view as the reply grows
  // The blank space is for your last request, not for a turn a background task or subagent started after it:
  // that turn reads on below it, as its reply did, and never lifts your request off the top.
  function fitFeedPad() {
    const turns = view?.turns || [];
    const f = feed(), last = (turns.findLast((t) => !t.sec.classList.contains('trigger')) || turns.at(-1))?.sec;
    // measured with the current padding in place: removing it first would clamp the scroll position (a jump)
    const content = f.scrollHeight - (parseFloat(getComputedStyle(f).paddingBottom) || 0);
    const pad = `${Math.max(FEED_PAD, last?.isConnected ? pinTop(f, last) + f.clientHeight - content : 0)}px`;
    if (f.style.paddingBottom !== pad) f.style.paddingBottom = pad;
  }
  // Puts the pinned turn back at the top, e.g. after the feed grew taller and the browser clamped the
  // scroll position. Not during the smooth scroll there: setting scrollTop would cut it short.
  function holdPin() {
    if (!pinned || smoothing) return;
    if (!pinned.isConnected) { pinned = null; return; }
    const f = feed(), top = pinTop(f, pinned);
    if (Math.abs(f.scrollTop - top) > 1) f.scrollTop = top;
  }
  function endSmooth() {
    if (!smoothing) return;
    clearTimeout(smoothing.timer);
    smoothing = null;
    fitFeedPad();
    holdPin(); // it may have stopped short: the feed changed size while it ran
  }
  function jumpToTurn(sec) {
    const f = feed();
    fitFeedPad();
    pinned = sec;
    const top = pinTop(f, sec);
    if (smoothing) clearTimeout(smoothing.timer);
    smoothing = null;
    if (Math.abs(f.scrollTop - top) <= 1) return markActiveTurn(); // already there: no scroll, so no scrollend either
    smoothing = { timer: setTimeout(endSmooth, 1500) }; // in case scrollend never comes
    f.scrollTo({ top, behavior: lessMotion.matches ? 'instant' : 'smooth' });
  }
  function unpin() {
    pinned = null;
    if (smoothing) { clearTimeout(smoothing.timer); smoothing = null; }
  }
  $('feed').addEventListener('scrollend', endSmooth);
  // Scrolling yourself (wheel, touch, keys, the scrollbar, find in page) lets go of the pinned turn.
  $('feed').addEventListener('wheel', (ev) => { unpin(); if (ev.deltaY < 0) scrolledUp = true; }, { passive: true });
  $('feed').addEventListener('touchmove', () => { unpin(); scrolledUp = true; }, { passive: true });
  $('feed').addEventListener('keydown', (ev) => { if (/^(ArrowUp|PageUp|Home)$/.test(ev.key)) scrolledUp = true; });
  $('feed').addEventListener('scroll', () => { const f = feed(); if (scrolledUp && f.scrollHeight - f.scrollTop - f.clientHeight < 4) scrolledUp = false; }, { passive: true });
  $('feed').addEventListener('pointerdown', (ev) => { if (ev.target === feed() || ev.button === 1) unpin(); }); // the scrollbar, middle-click autoscroll
  // Our own scrolling keeps the pinned turn at its spot, so a scroll that moved it elsewhere was yours, except
  // when the browser clamped it: the feed grew taller (the activity line went away) with the old blank space,
  // and the layout was read before the ResizeObserver could refit it. That scroll ends at the very bottom, above
  // the pin, where scrolling yourself (up: not at the bottom; down: past the pin) never does.
  $('feed').addEventListener('scroll', () => {
    if (!pinned || smoothing || !pinned.isConnected) return;
    const f = feed(), top = pinTop(f, pinned);
    if (Math.abs(f.scrollTop - top) <= 2) return;
    if (f.scrollTop < top && f.scrollHeight - f.clientHeight - f.scrollTop <= 1) { fitFeedPad(); holdPin(); }
    else unpin();
  });
  // The feed's height (window, composer, activity line) and the last turn's height change outside the
  // event flow too, e.g. while the reply streams in: refit the blank space and hold the pin before the
  // frame is painted, so neither shows as a jump.
  const feedSizeObserver = new ResizeObserver(() => { if (view) { fitFeedPad(); holdPin(); } });
  feedSizeObserver.observe($('feed'), { box: 'border-box' }); // not its padding, which fitFeedPad sets
  // A question box leaves room for the conversation (style/feed.css, .turn-q): it shows up to four lines, fewer
  // when that card (24px a line, 30px around them) would take over a third of the feed's height, and an
  // opened one stops short of the feed's. Not a size container query: that would make #feed the containing
  // block of the fixed popups inside it.
  let questionLines = 4;
  new ResizeObserver(() => {
    const f = feed(), h = f.clientHeight;
    const set = (name, value) => { if (f.style.getPropertyValue(name) !== value) f.style.setProperty(name, value); };
    questionLines = Math.max(1, Math.min(4, Math.floor((h / 3 - 30) / 24)));
    set('--feed-h', `${h}px`);
    set('--q-lines', String(questionLines));
    f.classList.toggle('q-one', questionLines === 1);
  }).observe($('feed'));

  // The time alone today, else with the date (and the year, when not this one).
  function sentLabel(ms) {
    const d = new Date(ms), now = new Date();
    const opts = { hour: 'numeric', minute: '2-digit' };
    if (d.toDateString() !== now.toDateString()) Object.assign(opts, { month: 'short', day: 'numeric' }, d.getFullYear() !== now.getFullYear() && { year: 'numeric' });
    return d.toLocaleString([], opts);
  }

  // A request shows at most four lines (questionLines, above). A longer one is cut there (style/feed.css) and
  // gets the input's corner button, which opens it and closes it again. How many lines it takes changes
  // with the column's width, so each one is measured whenever it is laid out anew.
  const questionObserver = new ResizeObserver((entries) => {
    for (const { target: text } of entries) {
      const q = text.closest('.turn-q');
      if (!q) continue;
      const long = text.scrollHeight > questionLines * parseFloat(getComputedStyle(text).lineHeight) + 2; // the cut lines count too
      q.classList.toggle('long', long);
      if (!long && q.classList.contains('open')) q.querySelector('.turn-expand').click();
    }
  });

  // A request with quotes, drawn from what was typed (`shown`: { text, quotes }): each quote and image the text names
  // as its chip where it was named. Returns the quotes it doesn't name (they go first, with the images).
  function requestTyped(el, shown, images = []) {
    const quotes = new Map(shown.quotes.map((q) => [q.label, q]));
    const pics = new Map((images || []).filter((im) => im.placed && im.label).map((im) => [im.label, im]));
    const named = new Set();
    let last = 0;
    for (const m of shown.text.matchAll(REF)) {
      const q = quotes.get(m[1]), im = pics.get(m[1]);
      if (!q && !im) continue;
      if (m.index > last) el.append(shown.text.slice(last, m.index));
      el.append(q ? chipOf(m[1], { quote: q.quote }) : chipOf(m[1], { src: context.mediaSrc(im) }));
      if (q) named.add(m[1]);
      last = m.index + m[0].length;
    }
    if (last < shown.text.length) el.append(shown.text.slice(last));
    return shown.quotes.filter((q) => !named.has(q.label));
  }
  // A request's text as it was written: its quote lines (> …) as a quote, the images placed in it (OBJ) where
  // they were placed, as chips like the input's.
  function requestText(el, text, images = []) {
    const placed = (images || []).filter((im) => im.placed);
    let k = 0;
    const groups = [];
    for (const line of text.split('\n')) {
      const q = /^>\s?(.*)$/.exec(line);
      const kind = q ? 'quote' : 'text';
      if (groups.at(-1)?.kind !== kind) groups.push({ kind, lines: [] });
      groups.at(-1).lines.push(q ? q[1] : line);
    }
    for (const g of groups) {
      if (g.kind === 'quote') { el.append(h('div', 'turn-q-quote', g.lines.join('\n'))); continue; }
      // (a quote is a block of its own: the empty lines that kept it apart from the text are not needed)
      const lines = [...g.lines];
      if (g !== groups[0]) while (lines.length && !lines[0].trim()) lines.shift();
      if (g !== groups.at(-1)) while (lines.length && !lines.at(-1).trim()) lines.pop();
      const parts = lines.join('\n').split(OBJ);
      parts.forEach((t, i) => {
        if (t) el.append(t);
        if (i === parts.length - 1) return;
        const im = placed[k++];
        if (im) el.append(chipOf(im.label || `p${k}`, { src: context.mediaSrc(im) }));
      });
    }
  }
  function startTurn(e) {
    const sec = h('section', 'turn');
    const q = h('div', 'turn-q');
    const scroll = h('div', 'turn-q-scroll');
    q.append(scroll);
    const expand = h('button', 'turn-expand');
    expand.type = 'button';
    expand.append($('expandInput').firstElementChild.cloneNode(true)); // the same arrows: outwards, and inwards once open
    const setOpen = (open) => {
      q.classList.toggle('open', open);
      expand.title = open ? 'Show less' : 'Show the whole request';
      expand.setAttribute('aria-label', expand.title);
      expand.setAttribute('aria-expanded', String(open));
    };
    setOpen(false);
    expand.onclick = (ev) => {
      ev.stopPropagation();
      setOpen(!q.classList.contains('open'));
      scroll.scrollTop = 0;
      fitFeedPad(); holdPin(); // the card's height is part of the feed's
    };
    q.append(expand);
    const qText = h('div', 'turn-q-text');
    const cmd = isCommand(e.text) && /^\s*(\S+)/.exec(e.text);
    let frontQuotes = [];
    if (cmd) { // the /name stays code; what you wrote after it reads in serif like any request
      requestText(qText, e.text.slice(cmd[0].length), e.images);
      qText.prepend(h('span', 'turn-q-cmd', cmd[1]));
    } else if (e.shown) frontQuotes = requestTyped(qText, e.shown, e.images);
    else requestText(qText, e.text, e.images);
    // Sent from Slack (forward mode): Slack's mark in place of your initial.
    if (e.via === 'slack') {
      q.classList.add('slack');
      const mark = h('span', 'turn-q-slack');
      mark.title = 'Sent from Slack';
      qText.prepend(mark);
    } else if (e.via === 'autohost') { // (sent by the session that hosts this one: a robot)
      q.classList.add('autohost');
      const mark = robotIcon('turn-q-host');
      mark.title = 'Sent by Auto Host';
      qText.prepend(mark);
    }
    // The images the text doesn't place come first, as they went to Claude.
    const front = (e.images || []).filter((im) => !im.placed);
    if (front.length || frontQuotes.length) {
      const row = h('div', 'thumbs');
      for (const im of front) {
        const img = h('img');
        img.src = context.mediaSrc(im);
        img.loading = 'lazy';
        // (with its number from the input, as it was named there: p1…)
        const t = h('span', 'sent-thumb');
        t.append(img);
        if (im.label) t.append(h('span', 'ref-label', im.label));
        row.append(t);
      }
      for (const q of frontQuotes) row.append(chipOf(q.label, { quote: q.quote }));
      scroll.append(row);
    }
    scroll.append(qText);
    questionObserver.observe(qText);
    const body = h('div', 'turn-body');
    const foot = h('div', 'turn-foot');
    // The card sticks only within question + reply: at the end of the reply it is pushed up, so it
    // never covers the footer (the "done …" line that divides one turn from the next).
    const main = h('div', 'turn-main');
    main.append(q);
    const time = sentTime(e, 'turn-time');
    if (time) main.append(time);
    main.append(body);
    const item = h('div', 'ol-item', requestTitle(e.text).slice(0, 80) || '(image)');
    item.title = e.text.replaceAll(OBJ, '[image]').slice(0, 400); // (cut short in the rail)
    const turn = addTurn(e, sec, main, body, foot, item);
    turn.command = isCommand(e.text) ? e.text.trim() : null;
    if (turn.command) sec.classList.add('command');
    q.request = { e, turn }; // (for the right-click menu)
    if (e.sid) { // ⋯ on the question
      const more = h('button', 'turn-more', '⋯');
      more.title = 'More';
      more.onclick = (ev) => { ev.stopPropagation(); turnMenu(e, turn, more.getBoundingClientRect()); };
      q.append(more);
    }
  }

  // When a message was sent, in this computer's time zone. A replayed transcript carries the original time
  // (`sent`, null if unknown); otherwise it is the event's own.
  function sentTime(e, cls) {
    const at = 'sent' in e ? e.sent : e.ts;
    if (!at) return null;
    const time = h('time', cls, sentLabel(at));
    time.dataset.at = at; // (relabelled when the day turns: refreshTimes)
    time.dateTime = new Date(at).toISOString();
    time.title = new Date(at).toLocaleString([], { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' });
    return time;
  }

  // A label says the time alone on the day it was sent, and the date too after that: drawn once, yesterday's still read
  // as today's the morning after. Looked at again as the day turns, and when the tab comes back into view.
  let labelDay = new Date().toDateString();
  function refreshTimes() {
    const today = new Date().toDateString();
    if (today === labelDay) return;
    labelDay = today;
    for (const t of document.querySelectorAll('#feed time[data-at]')) t.textContent = sentLabel(Number(t.dataset.at));
  }
  setInterval(refreshTimes, 60e3);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshTimes(); });

  // A turn's section into the feed (and into the outline, with an `item`), as the current turn.
  function addTurn(e, sec, main, body, foot, item = null) {
    sec.append(main, foot);
    feed().append(sec);
    feedSizeObserver.observe(sec); // its growth eats into the blank space below it
    const prev = view.turns.at(-1)?.sec;
    if (prev) feedSizeObserver.unobserve(prev);
    const turn = { sec, body, foot, group: null, command: null, changes: new Map(), seq: e.seq };
    view.turn = turn;
    view.turns.push(turn);
    turn.outlineItem = item;
    if (item) {
      item.onclick = () => jumpToTurn(sec);
      $('outline').append(item);
      placeNewestAnchorSoon();
    }
    return turn;
  }

  // ---- what started a turn you didn't send (the daemon's trigger()) ----
  // A bubble at the turn's head says what it was: a subagent or a background task reporting back, a message from
  // another session, a schedule firing. It opens to what that said. Several at once share the head; one that comes
  // in while Claude works sits in the turn running, where Claude read it.
  const TRIGGER_ICONS = {
    agent: '<rect x="4" y="8" width="16" height="12" rx="3"/><path d="M12 4v4M9 13.5h.01M15 13.5h.01"/>',
    task: '<polyline points="5 16 10 11 5 6"/><line x1="12" y1="18" x2="19" y2="18"/>',
    session: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
    wakeup: '<circle cx="12" cy="12" r="8.5"/><polyline points="12 7.5 12 12 15 14"/>',
    other: '<polyline points="14 9 19 14 14 19"/><path d="M5 4v6a4 4 0 0 0 4 4h10"/>',
  };
  function triggerIcon(source) {
    const av = h('span', 'trig-av');
    av.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${TRIGGER_ICONS[source] || TRIGGER_ICONS.other}</svg>`;
    return av;
  }
  function triggerBubble(n, small) {
    const wrap = h('div', `trig src-${TRIGGER_ICONS[n.source] ? n.source : 'other'}${small ? ' small' : ''}`);
    const row = h('div', 'trig-row');
    const btn = h('button', 'trig-btn');
    btn.type = 'button';
    const kind = { agent: 'Subagent', task: 'Background task', wakeup: 'Wakeup', session: n.from || 'Another session' }[n.source]
      || n.from || (n.title ? 'Message' : 'Agent');
    btn.append(triggerIcon(n.source), h('span', 'trig-kind', kind));
    btn.append(h('span', 'trig-title', n.title || (n.source === 'other' && !n.from ? 'continued on its own' : '')));
    const facts = [];
    if (n.exit != null) facts.push([`exit ${n.exit}`, n.exit ? 'bad' : '']);
    else if (n.status) facts.push([{ completed: 'done', killed: 'stopped' }[n.status] || n.status, n.status === 'failed' ? 'bad' : '']);
    if (n.toolUses != null) facts.push([`${n.toolUses} tool${n.toolUses === 1 ? '' : 's'}`]);
    if (n.durationMs != null) facts.push([context.fmtSecs(n.durationMs / 1000)]);
    if (facts.length) {
      const f = h('span', 'trig-facts');
      facts.forEach(([t, cls], i) => { if (i) f.append(' · '); f.append(cls ? h('span', cls, t) : t); });
      btn.append(f);
    }
    row.append(btn);
    const time = !small && sentTime(n, 'trig-time');
    if (time) row.append(time);
    wrap.append(row);
    const body = String(n.body || '').trim();
    if (body && body !== String(n.title || '').trim()) {
      btn.append(h('span', 'chev'));
      btn.setAttribute('aria-expanded', 'false');
      let pane = null;
      btn.onclick = () => {
        if (!pane) { // a command's output stays as printed; anything else is text Claude or a person wrote
          pane = h('div', 'trig-pane');
          pane.append(n.source === 'task' ? h('pre', 'trig-out', body) : markdown(body));
          wrap.append(pane);
        }
        const open = !wrap.classList.contains('open');
        wrap.classList.toggle('open', open);
        btn.setAttribute('aria-expanded', String(open));
        fitFeedPad(); holdPin();
      };
    } else btn.disabled = true;
    return wrap;
  }
  function triggerEvent(e) {
    const t = view.turn;
    if (t?.head && !t.body.childElementCount) { t.head.append(triggerBubble(e)); return; } // several at once
    if (e.turn === false && t) { putText(triggerBubble(e, true)); return; } // read in the middle of a turn
    context.dropLive('');
    const sec = h('section', 'turn trigger');
    const head = h('div', 'trig-head'), body = h('div', 'turn-body'), foot = h('div', 'turn-foot'), main = h('div', 'turn-main');
    head.append(triggerBubble(e));
    main.append(head, body);
    addTurn(e, sec, main, body, foot).head = head; // not an anchor: the outline lists your requests
  }

  // Main-thread content goes into the current turn; subagent content into its Agent card.
  function target(parentId) {
    if (parentId) return view.tools.get(parentId)?.children || null;
    return view.turn?.body || view.preamble;
  }

  function putText(el, parentId) {
    const t = target(parentId);
    if (!t) return;
    if (!parentId && view.turn) view.turn.group = null; // text ends a run of steps
    t.append(el);
  }

  // Consecutive tool calls / thinking collapse into one "steps" line; expand to see them.
  const stepGroups = new WeakMap(); // a group's .steps element -> the group
  const groupOf = (card) => stepGroups.get(card.closest('.steps')); // (also for a subagent's card, inside its Agent card)
  const regroup = (card) => { const g = groupOf(card); if (g) refreshGroup(g); }; // (the head of a card's group, again)
  function putStep(el, api, parentId) {
    if (parentId) { target(parentId)?.append(el); return; }
    const turn = view.turn;
    if (!turn) { view.preamble.append(el); return; }
    stepInto(turn, el, api);
  }
  function stepInto(turn, el, api) {
    let g = turn.group;
    if (!g) {
      g = { apis: [], thinking: 0, el: h('div', 'steps'), head: h('div', 'steps-head'), list: h('div', 'steps-list') };
      g.head.onclick = () => { g.el.classList.toggle('open'); g.autoOpened = false; };
      g.el.append(g.head, g.list);
      stepGroups.set(g.el, g);
      turn.body.append(g.el);
      turn.group = g;
    }
    g.list.append(el);
    if (api) { g.apis.push(api); view.groups.set(api.card.dataset.id, g); } else g.thinking++;
    refreshGroup(g);
  }

  // A group's head, from its steps as they are now: what they are, which one runs, whether one waits for you (then
  // the group opens). It reads every step of the group, and is asked for at every step that comes or changes: while
  // a whole feed is drawn (renderFeed: `stale` is set), a group is only noted and done once at the end. A turn of
  // 300 steps read its cards' states a million times on every switch to its session, two thirds of the switch.
  let stale = null;
  function refreshGroup(g) {
    if (stale) return void stale.add(g);
    const counts = new Map();
    for (const a of g.apis) counts.set(a.name, (counts.get(a.name) || 0) + 1);
    const parts = [...counts].map(([n, c]) => (c > 1 ? `${n} ×${c}` : n));
    if (g.thinking) parts.unshift('thinking');
    const running = g.apis.filter((a) => a.status === 'running').pop();
    // what waits on you: a card of the group, or a subagent's inside one of its Agent cards (looked for only
    // while an approval is open: this runs for every step of a feed drawn anew)
    const nested = view.unsettled ? g.apis.flatMap((a) => (a.children ? [...a.children.querySelectorAll('.tool.asking')] : [])) : [];
    const asking = g.apis.some((a) => a.status === 'asking') || nested.length > 0;
    const question = g.apis.some((a) => a.status === 'asking' && (a.name === 'AskUserQuestion' || a.question)) || nested.some((c) => view.tools.get(c.dataset.id)?.name === 'AskUserQuestion');
    const errors = g.apis.filter((a) => a.status === 'error').length;
    const n = g.apis.length;
    g.head.innerHTML = '';
    g.head.append(h('span', 'chev'), h('span', 'steps-count', n ? `${n} step${n > 1 ? 's' : ''}` : 'thinking'), h('span', 'steps-kinds', parts.join(' · ')));
    if (errors) g.head.append(h('span', 'steps-err', `${errors} failed`));
    if (asking) g.head.append(h('span', 'steps-ask', question ? 'needs your answer' : 'needs your approval'));
    else if (running) g.head.append(h('span', 'steps-now', `${running.name} ${running.label}`.trim()));
    g.el.classList.toggle('busy', !!running || asking);
    // An approval opens the group; once answered it folds back unless you opened it yourself.
    if (asking && !g.el.classList.contains('open')) { g.el.classList.add('open'); g.autoOpened = true; }
    else if (!asking && g.autoOpened) { g.el.classList.remove('open'); g.autoOpened = false; }
  }

  function appendEvent(e) {
    const s = context.sessions[view.sid];
    if (e.kind === 'ev') { view.feed.event(e); return; }
    switch (e.kind) {
      // The folder and the model are in the header and the settings line; only a reopen is worth a line here.
      case 'created': if (e.resumed) view.preamble.append(meta('reopened from history')); break;
      case 'notify': triggerEvent(e); break;
      case 'user_text': context.dropLive(''); startTurn(e); break;
      // (a reply cut off by these never gets its message: its live block would blink on for good)
      case 'error': context.live.dropAllLive(); putText(h('div', 'err', '⚠ ' + e.text)); break;
      case 'state': if (e.state === 'ended') { context.live.dropAllLive(); unfinished(true); if (!s.closedNoted) putText(view.endNote = endedNote(s)); } break;
      // (a detach ends it first: one note, the detach's)
      case 'closed': context.live.dropAllLive(); unfinished(true); s.closedNoted = true; view.turn = null; view.endNote?.remove(); view.endNote = null; feed().append(endedNote(s, 'detached')); break;
      case 'sys':
        if (e.subtype === 'resumed' || e.subtype === 'branched') {
          view.turn = null; view.preamble = h('div', 'preamble');
          feed().append(meta(e.subtype === 'branched' ? '— branched: the conversation above is a copy; new messages go to this branch only —' : '— earlier conversation above; new messages continue it —', 'divider'), view.preamble);
        }
        break;
      case 'rewound': {
        view.turn = null;
        feed().append(meta('— rewound: the conversation continues from here —', 'divider'));
        break;
      }
    }
  }
  // Tool calls that will never get their result: the turn is over (`all`: the session is), and they still showed as
  // running, their dot pulsing for good. A turn's own calls end with it; a subagent's, inside its card, may run on
  // in the background until the session ends.
  function unfinished(all) {
    const groups = new Set();
    for (const t of view.tools.values()) {
      if (t.status !== 'running' || (!all && t.card.parentElement?.closest('.tool'))) continue;
      t.card.classList.replace('running', 'stopped');
      t.card.querySelector('.tool-status')?.setAttribute('title', 'No result: the turn was stopped, or the session ended');
      const g = groupOf(t.card);
      if (g) groups.add(g);
    }
    for (const g of groups) refreshGroup(g);
  }

  function endedNote(s, why = 'ended') {
    const d = meta(why === 'detached' ? 'Detached. ' : 'Session ended. ', 'warn detached-note');
    if (nativeId(s)) {
      const btn = h('button', null, 'Reattach');
      btn.onclick = () => reopen(s);
      d.append(btn);
    }
    return d;
  }

  function showOutput(title, text) {
    const body = context.openModal(title);
    body.append(markdown(text));
  }

  // Marks the changed-file paths cut short at their start (see .chg-path.cut), again whenever the width changes.
  const fitObserver = new ResizeObserver((entries) => {
    for (const { target } of entries) {
      for (const p of target.querySelectorAll('.chg-path')) p.classList.toggle('cut', p.firstChild.offsetWidth > p.clientWidth + 0.5);
    }
  });

  // The foot of the turn that is over: the files it changed, and `line`, which ends with when the turn ended (`at`).
  function endTurn(line, ok, at) {
    const turn = view.turn;
    if (!turn) return;
    turn.foot.innerHTML = '';
    if (turn.changes.size) {
      // One file per line; over five, the first four and a line that shows the rest.
      const files = h('div', 'changed');
      const all = [...turn.changes.values()];
      files.append(h('div', 'muted', `Changed ${all.length} file${all.length > 1 ? 's' : ''}`));
      // The +/− counts stay at the end of the line; a long path is cut at its start ("…/name.ext").
      const rows = all.map((c) => {
        const row = h('div', 'chg');
        const f = h('span', 'file-link chg-path');
        f.append(h('bdi', null, relPath(c.file, context.sessions[view.sid]?.cwd)));
        f.dataset.path = c.file;
        row.append(f, h('span', 'chg-n', ''));
        row.lastChild.append(h('span', 'plus', `+${c.add}`), h('span', 'minus', ` −${c.del}`));
        return row;
      });
      const MAX = 5;
      files.append(...rows);
      if (rows.length > MAX) {
        const more = h('button', 'chg-more');
        const show = (all) => {
          rows.forEach((r, i) => { r.hidden = !all && i >= MAX - 1; });
          more.textContent = all ? 'Show less' : `Show ${rows.length - MAX + 1} more`;
          more.onclick = () => show(!all);
        };
        show(false);
        files.append(more);
      }
      turn.foot.append(files);
      fitObserver.observe(files);
    }
    const time = at && sentTime({ sent: at });
    if (time) line.append(' · ', time);
    turn.foot.append(line);
    turn.sec.classList.add(ok ? 'ok' : 'bad');
  }

  // What an engine's own events are drawn with (ui/feed.js), in the open conversation.
  function feedOf(s) {
    const sid = context.current;
    return createFeed({
      cwd: s.cwd, mediaSrc: context.mediaSrc, tools: view.tools, turn: () => view.turn, startTurn, trigger: triggerEvent, put: putText, putStep, settleBare, dropLive: context.dropLive, endTurn, tell,
      stepChanged: (api) => regroup(api.card),
      reply(text, parent) { const el = assistantText(text); settleBare(parent || ''); putText(el, parent); noteBare(parent || '', el, text); context.finishLive(parent || '', el, text); },
      thinking(text, parent) {
        settleBare(parent || '');
        const wasOpen = view.live.get(parent || '')?.el.open; // (opened while it streamed: it stays open where it lands, its group with it)
        context.dropLive(parent || '');
        const d = thinkingBlock(text);
        putStep(d, null, parent);
        if (wasOpen) { d.open = true; d.closest('.steps')?.classList.add('open'); }
      },
      answer: (rid, answer) => context.call('answer', { sid, rid, ...answer }),
      placeAsk(rid, box, { item, question, head }) { const api = item && view.tools.get(item); if (api) api.question = question; context.placeApproval(rid, box, item, head); },
      settleAsk: (rid, how) => context.finishApproval({ rid, ...how }),
    });
  }

  // A reply's text block -> the markdown it was drawn from (Copy reply as Markdown).
  const mdSource = new WeakMap();
  function assistantText(text) {
    const el = markdown(text);
    el.classList.add('assistant');
    mdSource.set(el, text);
    return el;
  }
  // Text Claude left without a marker (skills/system-prompt.md, item 4) reads as the reply while it is the last
  // thing Claude wrote in its thread; once more of the turn's model output follows it, it was a progress note
  // and shows as a log.
  function noteBare(key, el, text) {
    if (el.classList.contains('has-bare')) view.bare.set(key, { el, text, turn: view.turn });
  }
  function settleBare(key) {
    const b = view.bare.get(key);
    if (!b) return;
    view.bare.delete(key);
    if (b.turn !== view.turn) return; // the next turn's: the last answer stays one
    b.el.replaceChildren(...markdown(b.text, 'log').childNodes);
    b.el.classList.remove('has-bare');
  }

  function thinkingBlock(text) {
    const d = h('details', 'thinking');
    d.append(h('summary', null, 'Thinking'), markdown(text));
    return d;
  }

  // Outline on the right: one entry per request of yours; the one you are reading (or the last before the turn
  // you are reading, one Claude started itself) is highlighted.
  const anchors = () => view.turns.filter((t) => t.outlineItem);
  function activeTurn() {
    const t = readTurn(), all = anchors();
    if (!t || !all.length) return null;
    return view.turns.slice(0, view.turns.indexOf(t) + 1).reverse().find((x) => x.outlineItem) || all[0];
  }
  function readTurn() {
    if (!view?.turns.length) return null;
    const top = feed().getBoundingClientRect().top + 8;
    let active = pinned && view.turns.find((t) => t.sec === pinned); // the one you jumped to, even if the turns below are short
    if (!active) {
      if (nearBottom()) active = view.turns[view.turns.length - 1]; // the last turn may be too short to reach the top
      else { // the last turn whose top is above that line: turns are in page order, so a binary search
        let lo = 0, hi = view.turns.length - 1;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          if (view.turns[mid].sec.getBoundingClientRect().top <= top + 40) { active = view.turns[mid]; lo = mid + 1; } else hi = mid - 1;
        }
      }
    }
    return active || view.turns[0];
  }
  function markActiveTurn() {
    if (!view) return;
    const active = activeTurn();
    const was = $('outline').querySelector('.ol-item.active');
    if (was !== active?.outlineItem) { was?.classList.remove('active'); active?.outlineItem.classList.add('active'); }
    if (active && active.outlineItem !== was) revealInRail(active.outlineItem);
  }
  // ⌥↑ / ⌥↓: the anchor before or after the turn you are reading (the first or last stays put). Counted from
  // that turn, not its anchor: from a turn Claude started above the first request, ⌥↓ goes to that request.
  function stepAnchor(dir) {
    const t = readTurn();
    if (!t) return;
    const at = view.turns.indexOf(t);
    const next = dir > 0 ? view.turns.slice(at + 1).find((x) => x.outlineItem) : view.turns.slice(0, at).reverse().find((x) => x.outlineItem);
    if (!next) return;
    jumpToTurn(next.sec);
    markActiveTurn();
  }
  // Scrolls only the rail to show the item. scrollIntoView would also scroll every scrolling ancestor,
  // and in Chrome it cuts short a smooth scroll still running in the feed.
  function revealInRail(el) {
    const rail = $('rail');
    if (!el.offsetParent) return; // its pane is hidden
    if (el === $('outline').lastElementChild) return placeNewestAnchor();
    const r = el.getBoundingClientRect(), box = rail.getBoundingClientRect();
    const tabs = $('railtabs').getBoundingClientRect().bottom; // the sticky tabs cover the rail's top
    const foot = box.bottom - context.progress.height(); // and the progress list, when there is one, its foot
    if (r.top < tabs) rail.scrollTop -= tabs - r.top;
    else if (r.bottom > foot) rail.scrollTop += r.bottom - foot;
  }
  // The newest anchor rests a third of the way down the rail (below the tabs): a new one pushes the list up,
  // never down. A short list stays at the top. The blank space below the last anchor is just what it needs
  // to reach that spot, and you can still scroll down into it.
  function placeNewestAnchor() {
    const rail = $('rail'), list = $('outline'), last = list.lastElementChild;
    if (!last?.offsetParent) return; // no anchors, or the pane is hidden
    const box = rail.getBoundingClientRect();
    const tabs = $('railtabs').getBoundingClientRect().bottom - box.top;
    const foot = context.progress.height(); // the progress list docked at the rail's foot: the anchors have the room above it
    const spot = tabs + (rail.clientHeight - foot - tabs) / 3;
    const top = last.getBoundingClientRect().top - box.top + rail.scrollTop; // in the rail's content
    // (what follows the list in the rail: its bottom padding, or the progress list, which sits on that padding)
    const pad = top > spot ? `${Math.max(0, rail.clientHeight - spot - last.offsetHeight - (foot || parseFloat(getComputedStyle(rail).paddingBottom) || 0))}px` : '';
    if (list.style.paddingBottom !== pad) list.style.paddingBottom = pad;
    rail.scrollTop = Math.max(0, top - spot);
    placeNewestAnchor.at = rail.scrollTop; // (where it put the rail: scrolled from there, it is yours)
  }
  function placeNewestAnchorSoon() { // a declaration: showRailTab calls it at startup, before this line runs
    placeNewestAnchorSoon.raf ||= requestAnimationFrame(() => { placeNewestAnchorSoon.raf = 0; placeNewestAnchor(); });
  }
  let scrollRaf = 0;
  $('feed').addEventListener('scroll', () => {
    if (!scrollRaf) scrollRaf = requestAnimationFrame(() => { scrollRaf = 0; markActiveTurn(); });
  });

  return {
    get view() { return view; },
    placeNewestAnchor,
    placeNewestAnchorSoon,
    renderFeed,
    saveReading,
    appendEvent,
    fitFeedPad,
    jumpToTurn,
    holdPin,
    syncThinking,
    unpin,
    stepAnchor,
    settleBare,
    target,
    thinkingBlock,
    putText,
    showOutput,
    get following() { return following; },
    get scrolledUp() { return scrolledUp; },
    set scrolledUp(value) { scrolledUp = value; },
    get sentAt() { return sentAt; },
    set sentAt(value) { sentAt = value; },
    get feed() { return feed; },
    get pinTop() { return pinTop; },
    get pinned() { return pinned; },
    set pinned(value) { pinned = value; },
    get scrollDown() { return scrollDown; },
    get regroup() { return regroup; },
    get mdSource() { return mdSource; }
  };
}
