// What the page's modules share (app.js and the modules it creates): an element by its id, what a session's record
// says of it, an engine's event by its type, a note line in the conversation, and a few small things more. No state.
import { h } from './render.js';

export const $ = (id) => document.getElementById(id);
export const alive = (s) => !!s && !s.draft && !s.closed && s.state !== 'ended'; // started, and not detached
export const inTurn = (s) => s.state === 'running' || s.state === 'waiting'; // a turn is going on (or waits for you)
export const nonce = () => Math.random().toString(36).slice(2);
// A session's own id: what its engine calls it.
export const nativeId = s => s?.nativeSessionId;
export const identity = s => (s ? `${s.engine}:${nativeId(s)}` : null);
export const isEv = (e, type) => e.kind === 'ev' && e.ev.type === type;
export const meta = (text, cls = '') => h('div', 'meta ' + cls, text);
export const lessMotion = matchMedia('(prefers-reduced-motion: reduce)'); // (asked for by the system: no typing out, no smooth scrolls)
// A textarea as tall as its text.
export function fitArea(ta) {
  ta.style.height = 'auto';
  ta.style.height = ta.scrollHeight + ta.offsetHeight - ta.clientHeight + 'px';
}
// A page over the conversation (Usage, UI skills, Plugins): the session's keys (⇧Tab,
// ⌥M, Ctrl+C…) would act on a session that doesn't show.
export const covered = () => /\b(usage|skills|plugins)-mode\b/.test(document.querySelector('main').className);
// A key pressed in a field it types in.
export const typingIn = (t) => t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName);
