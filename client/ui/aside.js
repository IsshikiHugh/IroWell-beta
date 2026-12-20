// Side threads, their floating card, and the right rail's thread list.
import { $, fitArea, meta, nativeId, alive } from "./shared.js";
import { h, imeKey, markdown, ago } from "./render.js";
import { dragEdge } from "./layer.js";
import { tell } from "./dialog.js";

export function createAside(context) {
  const { showRailTab } = context;

  // /btw: side threads on a fork of the session. The answer streams into a floating card with a
  // follow-up box; the conversation is untouched. Past threads are listed under the "btw" tab.
  let btw = null; // open card: { bid, sid, messages, streaming, early, els }
  // What each thread is answering now (bid -> the text so far), its window open or not: the server keeps no
  // deltas, so a window opened in the middle of an answer starts from what came here.
  const btwTexts = new Map();
  // The btw tab marks the thread whose window is open.
  function markBtwRow() {
    for (const r of $('btwlist').querySelectorAll('.btw-item')) r.classList.toggle('active', !!btw?.bid && r.dataset.bid === btw.bid);
  }
  // Closing only hides the window: the thread stays under the btw tab (and keeps answering on the server).
  function closeBtw() {
    document.getElementById('btw')?.remove();
    btw = null;
    markBtwRow();
  }

  // The window can be dragged by its head anywhere over the session (<main>: the conversation and the rail). Where it
  // was put (px from main's corner) holds for the windows opened after it in this page; null: the stylesheet's place.
  let btwAt = null;
  function placeBtw(card) {
    if (!btwAt) { // (by the rail, as wide as it was dragged)
      const rail = $('rail');
      card.style.right = rail.offsetParent ? `${rail.offsetWidth + 20}px` : '';
      return;
    }
    const m = document.querySelector('main').getBoundingClientRect();
    card.style.left = `${m.left + Math.max(0, Math.min(btwAt.x, m.width - card.offsetWidth))}px`;
    card.style.top = `${m.top + Math.max(0, Math.min(btwAt.y, m.height - card.offsetHeight))}px`;
    card.style.right = 'auto';
  }
  window.addEventListener('resize', () => { const card = document.getElementById('btw'); if (card) placeBtw(card); });

  function openBtwCard(thread) {
    document.getElementById('btw')?.remove();
    const card = h('div', 'btw');
    card.id = 'btw';
    const head = h('div', 'btw-head');
    const x = h('button', 'btw-close', '✕');
    x.title = 'Close (the thread stays under the btw tab)';
    x.onclick = closeBtw;
    const title = h('span', 'btw-q');
    head.append(h('span', 'btw-tag', 'BTW'), title, x);
    const body = h('div', 'btw-body');
    const follow = h('textarea', 'btw-input');
    follow.rows = 1;
    follow.placeholder = 'Follow up on the side…';
    follow.setAttribute('aria-label', 'Follow up');
    const send = h('button', 'primary btw-send');
    send.title = 'Send (Enter)';
    send.setAttribute('aria-label', 'Send');
    send.innerHTML = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 13V3M3.5 7.5L8 3l4.5 4.5"/></svg>';
    // (typed while the answer comes, it waits for it: Enter does nothing until then)
    const submit = () => {
      const text = follow.value.trim();
      if (text && btw && btw.streaming == null && canBtw(context.sessions[btw.sid])) { follow.value = ''; fitArea(follow); btwSend(text); }
      follow.focus();
    };
    follow.addEventListener('input', () => fitArea(follow)); // (a longer follow-up grows the box, as the composer does)
    send.onclick = submit;
    follow.addEventListener('keydown', (ev) => {
      ev.stopPropagation(); // keep Esc/Enter away from the main composer shortcuts
      if (ev.key === 'Escape') { closeBtw(); return; }
      if (ev.key === 'Enter' && !ev.shiftKey && !imeKey(ev)) { ev.preventDefault(); submit(); }
    });
    const pill = h('div', 'btw-pill');
    pill.append(follow, send);
    const foot = h('div', 'btw-foot');
    foot.append(pill);
    card.append(head, body, foot);
    document.body.append(card);
    placeBtw(card);
    let grab = null; // where in the window the pointer took it
    dragEdge(head, {
      cls: 'moving',
      skip: (ev) => ev.button !== 0 || !!ev.target.closest('button'),
      onMove(ev, start) {
        if (!grab) { const r = card.getBoundingClientRect(); grab = { x: start.clientX - r.left, y: start.clientY - r.top }; }
        const m = document.querySelector('main').getBoundingClientRect();
        btwAt = { x: ev.clientX - grab.x - m.left, y: ev.clientY - grab.y - m.top };
        placeBtw(card);
      },
      onEnd() {
        grab = null;
        // kept as the window shows it, so a later resize starts from where it is, not from beyond an edge
        if (btwAt) { const r = card.getBoundingClientRect(), m = document.querySelector('main').getBoundingClientRect(); btwAt = { x: r.left - m.left, y: r.top - m.top }; }
      },
    });
    btw = { bid: thread.bid || null, sid: context.current, messages: [...(thread.messages || [])], streaming: thread.busy ? btwTexts.get(thread.bid) || '' : null, early: [], els: { title, body, follow, send } };
    drawBtw();
    markBtwRow();
    follow.focus();
    if (thread.busy) recheckBtw();
  }
  // The window shows an answer coming that may have come (or failed) while nothing told this page: before the window
  // was there to take it, or over a dropped connection (its end is not replayed). Asked again, a finished one shows as
  // it is. One that failed has lost its question (the server drops it, and keeps no error): failed() shows it, as for a
  // live one.
  function recheckBtw() {
    const mine = btw;
    if (!mine?.bid || mine.streaming == null) return;
    context.call('btwList', btwWhom(mine.sid), { quiet: true }).then((list) => {
      const t = list?.find((x) => x.bid === mine.bid);
      if (btw !== mine || mine.streaming == null || !t || t.busy) return;
      mine.streaming = null;
      if (t.messages.length < mine.messages.length || t.messages.at(-1)?.role === 'user') failed(mine, 'The side conversation stopped before answering');
      else { mine.messages = [...t.messages]; drawBtw(); }
    });
  }
  // A question with no answer: the failure in the window, the question back in the box to send again (unless something
  // else is typed there by now).
  function failed(mine, error) {
    mine.error = error;
    const q = mine.messages.at(-1)?.role === 'user' ? mine.messages.pop().text : '';
    if (btw === mine) drawBtw();
    if (q && btw === mine && !mine.els.follow.value.trim()) { mine.els.follow.value = q; fitArea(mine.els.follow); }
  }

  function drawBtw() {
    if (!btw) return;
    const { title, body, follow } = btw.els;
    title.textContent = title.title = `Side question · ${context.sessions[btw.sid]?.title || ''} · doesn't interrupt the session`;
    body.innerHTML = '';
    for (const m of btw.messages) {
      if (m.role === 'user') body.append(h('div', 'btw-user', m.text));
      else { const a = markdown(m.text); a.classList.add('btw-answer'); body.append(a); }
    }
    if (btw.streaming != null) body.append(btwLive());
    if (btw.error) body.append(h('div', 'err', btw.error));
    btw.els.send.disabled = btw.streaming != null;
    body.scrollTop = body.scrollHeight;
  }
  // The answer being written, as far as it has come.
  function btwLive() {
    const a = btw.streaming ? markdown(btw.streaming) : meta('thinking…');
    a.classList.add('btw-answer', 'live');
    return a;
  }

  // Only the answer that is streaming (the thread's earlier messages stay as they are).
  function drawBtwLive() {
    const { body } = btw.els;
    const old = body.querySelector('.btw-answer.live');
    if (!old || btw.streaming == null) return drawBtw();
    const a = btwLive();
    const stick = body.scrollHeight - body.scrollTop - body.clientHeight < 40;
    old.replaceWith(a);
    if (stick) body.scrollTop = body.scrollHeight;
  }

  async function btwSend(text) {
    btw.messages.push({ role: 'user', text });
    btw.streaming = '';
    btw.error = null;
    if (btw.bid) btwTexts.delete(btw.bid); // (a new answer)
    drawBtw();
    const mine = btw;
    const r = await context.call('btw', { ...btwWhom(mine.sid), text, bid: mine.bid || undefined });
    if (!r) {
      // (the error is told) A first question that failed leaves no thread: no empty window either.
      if (!mine.bid && mine.messages.length === 1 && btw === mine) { closeBtw(); return; }
      mine.messages.pop(); mine.streaming = null; drawBtw();
      // (what was asked goes back into the box, unless something else is typed there by now)
      if (btw === mine && !mine.els.follow.value.trim()) { mine.els.follow.value = text; fitArea(mine.els.follow); }
      return;
    }
    mine.bid = r.bid;
    if (btw === mine) for (const d of mine.early.filter((x) => x.bid === r.bid)) btwCard(d);
    mine.early = [];
  }

  // Which session a btw request is about: its sid, and for a detached one the server may not hold (detached before
  // the server started, or opened from Past sessions), its engine, the engine's id for it and its folder.
  function btwWhom(sid) {
    const s = context.sessions[sid];
    return { sid, engine: s?.engine, nativeSessionId: nativeId(s) || undefined, cwd: s?.cwd || undefined };
  }

  // A side question forks the running conversation: one that has not started or is detached has none (its old threads
  // stay readable in the btw tab). Says so, if not.
  function canBtw(s) {
    if (!s || s.draft || !nativeId(s)) tell('/btw needs a conversation to ask about: send a message first');
    else if (context.engines.missing(s, 'side')) tell(context.engines.missing(s, 'side'));
    else if (!alive(s)) tell('Reattach this session first (send a message or click Reattach), then ask.');
    else return true;
    return false;
  }
  function askBtw(question) {
    if (!question) { showRailTab('btw'); return; }
    if (!canBtw(context.sessions[context.current])) return;
    openBtwCard({});
    btwSend(question);
  }

  function btwPartial(d) {
    if (d.op === 'btw') btwTexts.set(d.bid, (btwTexts.get(d.bid) || '') + d.text);
    else { btwTexts.delete(d.bid); refreshBtwList(); } // btw-done
    btwCard(d);
  }
  // The open window, for a part of an answer or its end.
  function btwCard(d) {
    if (!btw) return;
    if (!btw.bid) { btw.early.push(d); return; } // reply to our request not in yet
    if (d.bid !== btw.bid) return;
    if (d.op === 'btw') {
      btw.streaming = btwTexts.get(d.bid) || '';
      // (only the answer being written is drawn again, and less often as it grows: it is rendered whole each time)
      const mine = btw;
      if (!mine.raf) mine.raf = requestAnimationFrame(function draw() {
        if (btw !== mine) return;
        if (performance.now() < (mine.next || 0)) { mine.raf = requestAnimationFrame(draw); return; }
        mine.raf = 0;
        const t0 = performance.now();
        drawBtwLive();
        mine.next = performance.now() + 4 * (performance.now() - t0);
      });
      return;
    }
    btw.streaming = null;
    if (d.error) failed(btw, d.error);
    else { btw.messages.push({ role: 'assistant', text: d.text }); drawBtw(); }
    // Back to the follow-up box, unless you went on typing elsewhere (the main input) meanwhile.
    const f = document.activeElement;
    if (!f || f === document.body || f.closest('#btw')) btw.els.follow.focus();
  }

  // ---------------------------------------------------------------- btw list (right rail)

  async function refreshBtwList() {
    const box = $('btwlist'), sid = context.current;
    if (!sid) { box.replaceChildren(meta('Open a session first.')); return; }
    if (context.sessions[sid]?.draft) { box.replaceChildren(h('div', 'side-empty', 'None yet. Side questions need a started session.')); return; }
    const threads = (await context.call('btwList', btwWhom(sid), { quiet: true })) || [];
    if (context.current !== sid) return; // another session was opened meanwhile: its own list is on its way
    box.innerHTML = '';
    if (!threads.length) box.append(h('div', 'side-empty', 'None yet.'));
    for (const t of threads) {
      // Only an entry: the question, one line of the answer; the window holds the conversation.
      const row = h('div', 'btw-item' + (btw?.bid === t.bid ? ' active' : ''));
      row.dataset.bid = t.bid;
      row.title = t.messages[0]?.text?.slice(0, 400) || ''; // (its question, cut short in the row)
      const n = t.messages.filter((m) => m.role === 'user').length;
      const top = h('div', 'bi-top');
      top.append(h('span', 'btw-tag', 'BTW'), h('span', 't', t.messages[0]?.text || '(empty)'));
      const answer = t.messages.find((m) => m.role === 'assistant')?.text || '';
      // (its first line of text: not a `:::reply`-style marker line)
      row.append(top, h('div', 'bi-sum', answer.replace(/[#*`>_]/g, '').split('\n').find((l) => l.trim() && !/^\s*:::/.test(l)) || (t.busy ? 'answering…' : '')),
        h('div', 'm', `${n} exchange${n > 1 ? 's' : ''} · ${ago(t.created)}${t.busy ? ' · answering…' : ''}`));
      row.onclick = () => openBtwCard(t);
      box.append(row);
    }
    box.append(h('div', 'side-hint', 'Start one with /btw in the message box.'));
  }

  return {
    recheckBtw,
    btwPartial,
    closeBtw,
    refreshBtwList,
    canBtw,
    openBtwCard,
    askBtw,
    get btwTexts() { return btwTexts; },
    get btw() { return btw; },
    set btw(value) { btw = value; }
  };
}
