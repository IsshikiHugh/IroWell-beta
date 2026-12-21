// Auto Host (server/autohost.mjs), as the page shows it: which session hosts which. In the session that hosts (the host)
// the input gives way to one line, `Hosting session <id> · running for …`, and a round button: pressed, it pauses hosting
// (for the user to step in: the target has its input back) or goes on with it; held for a second (it turns into a ×, a
// ring fills round it, as round send) it ends hosting, and let go before that it does nothing. In the one hosted (the
// target) it gives way to `Hosted by session <id>`, the id a link to the host. In the list the target sits under its host
// (sidebar.js), and the host shows a robot in place of its dot while it hosts.
import { h } from './render.js';
import { $, nativeId } from './shared.js';
import { holdToRun } from './hold.js';

const ROBOT = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="8" width="16" height="12" rx="3"/><path d="M12 4v4M9 13v1M15 13v1"/></svg>';
export const robotIcon = (cls) => { const el = h('span', cls); el.innerHTML = ROBOT; return el; };

export function createAutoHost({ sessions, current, connected, call, select, renderControls, renderList }) {
  let state = null; // the server's: { pause: whether it can, hosts: [{ host: { engine, cid, sid }, target: { … }, since, phase, pausedAt? }] }
  const same = (s, c) => !!s && !s.draft && s.engine === c.engine && !!c.cid && nativeId(s) === c.cid;
  // What session `s` is in Auto Host: { e, as: 'host' | 'target' }, or null.
  function partOf(s) {
    for (const e of state?.hosts || []) {
      if (same(s, e.host)) return { e, as: 'host' };
      if (same(s, e.target)) return { e, as: 'target' };
    }
    return null;
  }
  async function load() { const r = await call('autoHostState', {}, { quiet: true }); if (r) got(r); }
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
  bar.id = 'hostbar';
  bar.hidden = true;
  const text = h('span', 'hostbar-text');
  const stopBtn = h('button', 'primary hostbar-stop');
  stopBtn.type = 'button';
  const sign = (name, path) => `<svg class="hb-sign hb-${name}" width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
  stopBtn.innerHTML = sign('pause', '<path d="M4.5 3v8M9.5 3v8"/>') + sign('play', '<path d="M4.5 3v8L11 7z" fill="currentColor"/>') + sign('stop', '<path d="M3 3l8 8M11 3l-8 8"/>');
  bar.append(text, stopBtn);
  $('composer').querySelector('.row').after(bar);
  let held = null; // (the session the press began in: it is that one's hosting, whatever is open when it ends)
  let ending = false; // (held to the end: a × until the server has answered)
  holdToRun(stopBtn, async () => {
    ending = true;
    render(sessions()[current()]);
    const r = await call('autoHostStop', { sid: held });
    ending = false;
    if (r) got(r); else render(sessions()[current()]);
  }, { ms: 1000, grace: 250, ring: true, onStart: () => { held = current(); } });
  stopBtn.addEventListener('click', async () => {
    const sid = held, p = partOf(sessions()[sid]);
    if (p?.as !== 'host' || !state.pause) return;
    const r = await call(p.e.phase === 'paused' ? 'autoHostResume' : 'autoHostPause', { sid });
    if (r) got(r);
  });
  function render(s) {
    let p = partOf(s);
    if (p?.as === 'target' && p.e.phase === 'paused') p = null; // (its input is the user's while hosting is paused)
    $('composer').classList.toggle('hosted', !!p);
    bar.hidden = !p;
    if (!p) return;
    bar.classList.toggle('target', p.as === 'target');
    $('send').disabled = true;
    const e = p.e;
    if (p.as === 'host') {
      text.replaceChildren(e.phase === 'stopping' ? 'Stopping when this turn ends' : `Hosting session ${short(e.target.cid)} · ${e.phase === 'paused' ? `paused for ${span(Date.now() - e.pausedAt)}` : `running for ${span(Date.now() - e.since)}`}`);
      stopBtn.hidden = false;
      const does = e.phase === 'stopping' || ending || !state.pause ? 'stop' : e.phase === 'paused' ? 'play' : 'pause';
      stopBtn.dataset.sign = does;
      stopBtn.title = does === 'stop' ? 'Hold to stop hosting' : `${does === 'play' ? 'Resume' : 'Pause'} hosting (hold: stop it)`;
      stopBtn.setAttribute('aria-label', stopBtn.title);
      stopBtn.disabled = e.phase === 'stopping' || !connected();
    } else {
      const link = h('a', 'hostbar-link', short(e.host.cid));
      link.href = '#';
      link.title = 'Open the session that hosts this one';
      link.onclick = (ev) => { ev.preventDefault(); const sid = sidOf(e.host); if (sid) select(sid); };
      text.replaceChildren('Hosted by session ', link);
      stopBtn.hidden = true;
    }
  }
  // (the time it has run, kept up to the minute)
  setInterval(() => { if (!bar.hidden && partOf(sessions()[current()])?.as === 'host') render(sessions()[current()]); }, 20000);

  return { partOf, sidOf, load, got, render, forget: () => { state = null; } };
}
