// The selected session’s title, controls, and message queue.
import { alive, nativeId, $, inTurn } from "./shared.js";
import { h } from "./render.js";
import { OBJ } from "./message.js";
import { robotIcon } from "./autohost.js";

export function createSessionControls(context) {
  const { renderActivity, updateGhost, renderStatus, putBack, putBackInto } = context;

  function renderControls() {
    const s = context.sessions[context.current];
    const live = context.connected() && (s?.draft || alive(s));
    // A detached session still takes input: sending reattaches it first.
    const detached = !!s && !s.draft && !alive(s);
    const canReattach = context.connected() && detached && !!nativeId(s);
    $('send').disabled = !(live || canReattach);
    // (typing goes on through a dropped connection: the keys pressed while it was down went nowhere)
    $('input').disabled = !(s?.draft || alive(s) || (detached && nativeId(s)));
    if (s?.pending) $('send').disabled = true; // typing is fine; it sends once the session has started
    $('input').dataset.placeholder = canReattach ? 'Detached · sending a message reattaches it first' : s && context.engines.skills(s) ? context.INPUT_PLACEHOLDER.replace('@ files', '@ files · $ skills') : context.INPUT_PLACEHOLDER; // updateGhost() shows it
    context.renderForward(s, live);
    context.renderAutoHost(s); // (hosting, or hosted: a line in place of the input)
    $('stop').disabled = !(live && inTurn(s));
    // One button: Detach while live, Reattach once detached.
    $('closeSess').textContent = detached ? 'Reattach' : 'Detach';
    $('closeSess').title = detached ? 'Reattach: resume this session here' : 'Detach: stop this session here, with the tasks and processes it runs (reattach any time)';
    $('closeSess').disabled = !s || s.draft || (detached ? !canReattach : !live);
    renderActivity();
    const title = $('title'), renamable = !!s && !s.draft;
    if (document.activeElement !== title) title.textContent = s ? s.title : 'No session selected'; // never under the caret
    title.contentEditable = renamable ? 'plaintext-only' : 'false';
    title.parentElement.classList.toggle('renamable', renamable);
    title.title = s ? (s.draft ? s.cwd : `${s.cwd}\n(click to rename)`) : '';
    updateGhost();
    context.serverBar.refreshSignin(); // (the notice is of the engine shown)
    context.engines.render();
    renderStatus();
    renderQueue();
    context.applyTheme(s?.color);
  }

  // Messages sent while Claude is busy wait on the server (each becomes its own turn once the current
  // one ends), listed above the input. "Send now" interrupts the turn and sends that one next.
  const queueEl = h('div');
  queueEl.id = 'queue';
  queueEl.hidden = true;
  $('composer').prepend(queueEl);
  function renderQueue() {
    const s = context.sessions[context.current];
    const items = (alive(s) && s.queue) || [];
    queueEl.replaceChildren(...items.map((q) => {
      const row = h('div', 'q-item');
      const text = h('span', 'q-text', (q.images ? `[${q.images} image${q.images > 1 ? 's' : ''}] ` : '') + q.text.replaceAll(OBJ, '').replace(/\s+/g, ' ').trim());
      text.title = q.text.replaceAll(OBJ, '');
      const now = h('button', 'q-now', 'Send now');
      now.title = 'Stop the current response and send this message next';
      now.onclick = () => context.call('queue', { sid: context.current, op: 'now', qid: q.qid });
      const x = h('button', 'q-x', '✕');
      x.title = 'Take it back into the input';
      x.setAttribute('aria-label', 'Remove from the queue');
      x.onclick = async () => {
        const sid = context.current;
        const r = await context.call('queue', { sid, op: 'remove', qid: q.qid });
        // (taken out of the queue on the server: back into that session's input, after what is typed there, open or not)
        if (r && context.current === sid) { putBack(r.text, r.images, r.parts, r.skills); context.composer.input.focus(); } else if (r) putBackInto(sid, r.text, r.images, [], r.parts, r.skills);
      };
      // (one Auto Host sent: its robot, and nothing to do with it here: the host's to send or take back)
      if (q.via === 'autohost') { const tag = h('span', 'q-tag', 'Queued'); tag.prepend(robotIcon('q-host')); tag.title = 'Sent by Auto Host'; row.append(tag, text); }
      else row.append(h('span', 'q-tag', 'Queued'), text, now, x);
      return row;
    }));
    queueEl.hidden = !items.length;
  }

  return {
    renderControls,
    renderQueue
  };
}
