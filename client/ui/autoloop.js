// Auto Loop (server/autoloop.mjs), as the page shows it: which session hosts which. In the session that hosts (the loop)
// the input gives way to one line, `Hosting session <id> · running for …`, and a round × held for a second (a ring fills
// round it, as round send), which ends hosting; in the one hosted (the target) to `Hosted by session <id>`, the id a link
// to the loop. In the list the target sits under its loop (sidebar.js), and the loop shows a robot in place of its dot
// while it hosts.
import { h } from './render.js';
import { $, nativeId } from './shared.js';
import { holdToRun } from './hold.js';

const ROBOT = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="8" width="16" height="12" rx="3"/><path d="M12 4v4M9 13v1M15 13v1"/></svg>';
export const robotIcon = (cls) => { const el = h('span', cls); el.innerHTML = ROBOT; return el; };

export function createAutoLoop({ sessions, current, connected, call, select, renderControls, renderList }) {
  let state = null; // the server's: { loops: [{ loop: { engine, cid, sid }, target: { … }, since, phase }] }
  const same = (s, c) => !!s && !s.draft && s.engine === c.engine && !!c.cid && nativeId(s) === c.cid;
  // What session `s` is in Auto Loop: { e, as: 'loop' | 'target' }, or null.
  function partOf(s) {
    for (const e of state?.loops || []) {
      if (same(s, e.loop)) return { e, as: 'loop' };
      if (same(s, e.target)) return { e, as: 'target' };
    }
    return null;
  }
  async function load() { const r = await call('autoLoopState', {}, { quiet: true }); if (r) got(r); }
  function got(v) { state = v; renderControls(); renderList(); }
  // The row of a conversation here: the server's live one, else the newest that has it.
  function sidOf(c) {
    if (c.sid && sessions()[c.sid]) return c.sid;
    let at = null;
    for (const [sid, s] of Object.entries(sessions())) if (same(s, c) && (!at || (s.lastActive || 0) >= (sessions()[at].lastActive || 0))) at = sid;
    return at;
  }
  const short = (cid) => String(cid || '').slice(0, 8);
  const span = (ms) => { const m = Math.max(0, Math.floor(ms / 60000)); return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`; };

  // ---- the line in place of the input ----
  const bar = h('div');
  bar.id = 'loopbar';
  bar.hidden = true;
  const text = h('span', 'loopbar-text');
  const stopBtn = h('button', 'primary loopbar-stop');
  stopBtn.type = 'button';
  stopBtn.title = 'Hold to stop hosting';
  stopBtn.setAttribute('aria-label', 'Stop hosting (hold)');
  stopBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M3 3l8 8M11 3l-8 8"/></svg>';
  bar.append(text, stopBtn);
  $('composer').querySelector('.row').after(bar);
  let held = null; // (the session the hold began in: it ends that one's hosting, whatever is open when it fills)
  holdToRun(stopBtn, async () => {
    const r = await call('autoLoopStop', { sid: held });
    if (r) got(r);
  }, { ms: 1000, ring: true, onStart: () => { held = current(); } });
  function render(s) {
    const p = partOf(s);
    $('composer').classList.toggle('hosted', !!p);
    bar.hidden = !p;
    if (!p) return;
    bar.classList.toggle('target', p.as === 'target');
    $('send').disabled = true;
    const e = p.e;
    if (p.as === 'loop') {
      text.replaceChildren(e.phase === 'stopping' ? `Stopping when ${short(e.target.cid)}’s turn ends` : `Hosting session ${short(e.target.cid)} · running for ${span(Date.now() - e.since)}`);
      stopBtn.hidden = false;
      stopBtn.disabled = e.phase === 'stopping' || !connected();
    } else {
      const link = h('a', 'loopbar-link', short(e.loop.cid));
      link.href = '#';
      link.title = 'Open the session that hosts this one';
      link.onclick = (ev) => { ev.preventDefault(); const sid = sidOf(e.loop); if (sid) select(sid); };
      text.replaceChildren('Hosted by session ', link);
      stopBtn.hidden = true;
    }
  }
  // (the time it has run, kept up to the minute)
  setInterval(() => { if (!bar.hidden && partOf(sessions()[current()])?.as === 'loop') render(sessions()[current()]); }, 20000);

  return { partOf, sidOf, load, got, render, forget: () => { state = null; } };
}
