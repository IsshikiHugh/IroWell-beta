// Forward mode (server/forward.mjs), as the page shows it. Owns the server's forward state and the logo that turns
// over a forwarded conversation. Given the sessions (and which is open), the link, reattaching a detached session, what
// redraws the controls and the list, and what is typed in the input (`typed()`: anything; `sendTyped()` sends it).
import { h } from './render.js';
import { tell } from './dialog.js';
import { LogoMotion } from './logo-motion.js';
import { $, alive, nativeId } from './shared.js';

export function createForward({ sessions, current, connected, call, reopen, renderControls, renderList, typed, sendTyped }) {
  // Send held for a second (a ring fills round it): the open session's conversation goes on in a Slack thread, and here
  // it is read only, dimmed, the logo turning over it; send shows Slack's mark, and held again, forwarding ends. What is
  // typed in the input goes first, as the session's message.
  let forward = null; // the server's: { sessions: [{ cid, sid, uid, since }], slack: { set, connected, error } }
  let fwdBack = null, fwdLogo = null;
  // (Slack's mark, from send's own icon, for the messages sent from Slack: style/feed.css, .turn-q-slack)
  document.documentElement.style.setProperty('--slack-mask', `url("data:image/svg+xml,${encodeURIComponent($('send').querySelector('.ic-slack').outerHTML.replace('<svg ', '<svg xmlns="http://www.w3.org/2000/svg" '))}")`);
  const forwarded = (s) => !!(nativeId(s) && !s.draft && forward?.sessions.some((x) => x.cid === nativeId(s)));
  async function loadForward() {
    const f = await call('forwardState', {}, { quiet: true });
    if (f) gotForward(f);
  }
  function gotForward(f) {
    forward = f;
    renderControls();
    renderList();
  }
  // Whether send held now turns forward mode on or off: a session of yours that has started (detached: it is reattached first).
  function canForward() {
    const s = sessions()[current()];
    return !!(connected() && forward && s && !s.draft && !s.pending && nativeId(s));
  }
  function renderForward(s, live) {
    const on = forwarded(s);
    document.body.classList.toggle('fwd-open', on);
    if (on && !fwdBack) {
      fwdBack = h('div', 'fwd-back');
      $('middle').prepend(fwdBack);
      fwdLogo = new LogoMotion(fwdBack, 'fwd-back');
    }
    fwdLogo?.hold('forward', on);
    const send = $('send'), off = on && !forward.slack.connected;
    send.classList.toggle('fwd', on);
    send.classList.toggle('off', off);
    if (on) {
      $('input').disabled = true;
      $('input').dataset.placeholder = 'Replying on Slack';
      send.disabled = !live;
    }
    send.title = !on ? 'Send (Enter) · hold: forward to Slack' : off ? 'Slack disconnected · reconnecting' : 'Hold to stop forwarding';
    send.setAttribute('aria-label', on ? 'Stop forwarding (hold)' : 'Send');
  }
  async function toggleForward() {
    let sid = current();
    const s = sessions()[sid];
    if (!canForward()) return;
    if (forwarded(s)) { const f = await call('forwardStop', { cid: nativeId(s) }); if (f) gotForward(f); return; }
    if (!forward.slack.set) await loadForward(); // (set up since the page last heard)
    if (!forward.slack.set) {
      tell('Set up Slack first: Settings → Slack');
      $('settingsBtn').click();
      return;
    }
    if (!alive(s)) {
      const r = await reopen(s);
      if (!r) return;
      sid = r.sid;
    }
    const r = await call('forwardStart', { sid });
    if (!r) return;
    gotForward(r);
    // (what was typed goes as the session's message, now that Slack has the thread)
    if (current() === sid && typed()) await sendTyped();
  }

  return { forwarded, loadForward, gotForward, canForward, renderForward, toggleForward, forget: () => { forward = null; } };
}
