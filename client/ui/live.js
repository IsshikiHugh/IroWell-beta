// Live replies and thinking before their final events arrive.
import { isEv, lessMotion } from "./shared.js";
import { h, markdown } from "./render.js";

export function createLive(context) {
  const { settleBare, target, thinkingBlock, renderActivity } = context;

  // ---------------------------------------------------------------- streaming (live, not logged)

  // What each session is streaming right now, kept whichever session is open (s.streams: thread key ->
  // { block, text, gap, lastAt }), so a session opened mid-reply shows it so far and types on from there, at
  // the pace its bursts come in.
  function keepStream(d) {
    const s = context.sessions[d.sid];
    if (!s) return;
    const key = d.parent || '';
    if (d.op === 'start') (s.streams ??= {})[key] = { block: d.block, text: '', gap: 0, lastAt: 0 };
    else if (s.streams?.[key]?.block === d.block) {
      const st = s.streams[key];
      st.text += d.text;
      // Deltas that come in together (one network packet) are one burst; the gap is the one between bursts.
      const now = performance.now(), dt = now - st.lastAt;
      if (st.lastAt && dt > TYPE_SAME_BURST_MS) st.gap = st.gap ? st.gap * 0.7 + dt * 0.3 : dt;
      st.lastAt = now;
    }
  }
  // A piece of a live block: kept, and typed out where its session is open (`quietly`: the feed is drawn later).
  function streamed(d, quietly) { keepStream(d); if (!quietly && context.view && d.sid === context.view.sid) livePartial(d); }
  // A piece of an item of an engine's: of a text or thinking begun before it (its 'start' is in the log), or of what a
  // tool prints. (whole: all of it so far, for a page that has just connected)
  function itemText(d) {
    const s = context.sessions[d.sid];
    if (!s) return;
    if (d.of === 'output') { if (context.view?.sid === d.sid) context.view.feed?.output(d.item, d.text); return; }
    const i = s.events.findLast((e) => isEv(e, 'item') && e.ev.id === d.item)?.ev;
    if (i) streamed({ op: 'delta', sid: d.sid, block: d.of, parent: i.parent, text: d.text }, context.replaying);
  }
  // The event that ends a live block (as appendEvent ends it) ends its kept stream too.
  function dropStreams(s, e) {
    if (e.kind === 'ev') {
      const i = e.ev;
      if (i.type === 'turn.end') delete s.streams[''];
      else if (i.type === 'item' && (i.phase === 'end' || i.kind === 'tool')) { delete s.streams[i.parent || '']; if (i.phase === 'end') delete s.streams[i.id]; }
      return;
    }
    if (e.kind === 'closed' || e.kind === 'rewound' || e.kind === 'error' || (e.kind === 'state' && e.state === 'ended')) s.streams = null;
    else if (e.kind === 'user_text' || (e.kind === 'notify' && e.turn !== false)) delete s.streams[''];
  }
  // The open session's kept streams, drawn as they are so far (renderFeed: the feed was just rebuilt).
  function resumeLive(s) {
    for (const [key, st] of Object.entries(s.streams || {})) {
      const live = makeLive(key, st.block);
      if (!live) continue;
      live.text = st.text;
      live.shown = st.text.length; // typing goes on from here: what came while away is not typed out again
      if (st.text) drawLive(live, performance.now());
    }
  }

  // One live block per thread: '' is the main conversation, otherwise the Agent tool_use id.
  // From a remote server the text arrives in bursts (a sentence at a time): it is typed out at an even
  // pace instead, each burst spread over about the time until the next one, so it never falls behind.
  function makeLive(key, block) {
    dropLive(key);
    settleBare(key);
    const t = target(key || undefined);
    if (!t) return null;
    const el = block === 'thinking' ? thinkingBlock('') : h('div', 'md assistant live');
    if (block === 'thinking') el.classList.add('live');
    // Thinking goes in once it has text: without its summary it never gets any (the status line says Thinking…).
    else t.append(el);
    const live = { el, at: t, block, text: '', shown: 0, speed: 0, raf: 0, frameAt: 0, drawnAt: 0, cost: 0, final: null };
    context.view.live.set(key, live);
    return live;
  }
  function livePartial(d) {
    const key = d.parent || '';
    if (d.op === 'start') {
      const stick = context.following();
      if (!makeLive(key, d.block)) return;
      renderActivity();
      if (stick) context.scrollDown();
    } else if (d.op === 'delta') {
      const live = context.view.live.get(key);
      if (!live || live.block !== d.block) return;
      live.text += d.text;
      if (!live.el.isConnected) {
        if (!live.text.trim() || !live.at.isConnected) return; // (a redrawn feed: it ends here, as in typeFrame)
        const stick = context.following();
        live.at.append(live.el);
        if (stick) context.scrollDown();
      }
      const gap = context.sessions[d.sid]?.streams?.[key]?.gap; // (keepStream times the bursts)
      const over = gap ? Math.min(TYPE_MAX_MS, Math.max(TYPE_MIN_MS, gap)) : TYPE_FIRST_MS;
      live.speed = (live.text.length - live.shown) / over; // chars per ms
      typeOn(live);
    }
  }
  // a burst is spread over the gap until the next one (the first over TYPE_FIRST_MS), within these bounds
  const TYPE_SAME_BURST_MS = 15, TYPE_FIRST_MS = 200, TYPE_MIN_MS = 40, TYPE_MAX_MS = 600;

  function typeOn(live) {
    if (document.hidden || lessMotion.matches) live.shown = live.text.length; // no frames to animate in (or less motion asked for): all of it at once
    if (live.raf) return;
    live.frameAt = performance.now();
    live.raf = requestAnimationFrame((t) => typeFrame(live, t));
  }
  function typeFrame(live, t) {
    live.raf = 0;
    if (!live.el.isConnected) return; // the feed was redrawn
    const dt = Math.min(50, Math.max(0, t - live.frameAt));
    live.frameAt = t;
    live.shown = Math.min(live.text.length, live.shown + Math.max(1, live.speed * dt));
    const done = live.shown >= live.text.length;
    if (done && live.final) { // the finished message takes its place
      const stick = context.following();
      live.el.remove();
      live.final.style.display = '';
      if (stick) context.scrollDown();
      return;
    }
    // a long reply takes longer to draw: drawn less often, so typing never costs more than a third of the time
    if (done || t - live.drawnAt >= live.cost * 3) drawLive(live, t);
    if (!done) live.raf = requestAnimationFrame((t2) => typeFrame(live, t2));
  }
  function drawLive(live, t) {
    const t0 = performance.now();
    const stick = context.following();
    let n = Math.floor(live.shown);
    if (n < live.text.length && /[\uD800-\uDBFF]/.test(live.text[n - 1] || '')) n++; // never half a surrogate pair
    const rendered = markdown(live.text.slice(0, n));
    if (live.block === 'thinking') live.el.querySelector('.md').replaceWith(rendered);
    else live.el.replaceChildren(...rendered.childNodes); // (its nodes, not a copy of their markup: what watches them, the :::log dot's size, comes along)
    if (stick) context.scrollDown();
    live.drawnAt = t;
    live.cost = performance.now() - t0;
  }
  // The text block's final message `el` (already in place, after the live one) arrived. Text still being
  // typed out finishes first, quickly (within TYPE_MAX_MS), and then `el` replaces it.
  function finishLive(key, el, text) {
    const live = context.view.live.get(key);
    if (!live || live.block !== 'text' || live.shown >= text.length || document.hidden || !live.el.isConnected || !el.isConnected) return dropLive(key);
    context.view.live.delete(key); // the next block gets its own; this one ends by itself
    live.text = text;
    live.final = el;
    live.speed = Math.max(live.speed, (text.length - live.shown) / TYPE_MAX_MS);
    el.style.display = 'none';
    el.before(live.el);
    typeOn(live);
  }

  function dropLive(key) {
    const live = context.view?.live.get(key);
    if (live) {
      cancelAnimationFrame(live.raf);
      live.el.remove();
      context.view.live.delete(key);
    }
  }
  const dropAllLive = () => { for (const key of [...(context.view?.live.keys() || [])]) dropLive(key); };

  return {
    itemText,
    dropStreams,
    streamed,
    resumeLive,
    dropLive,
    finishLive,
    get dropAllLive() { return dropAllLive; }
  };
}
