// Left running (the ghost next to the server's name, there while there is any): processes that sessions which
// have ended left behind. A session's processes stop with it (server/daemon.mjs, stopLeftovers), so these are
// the ones that got away: the server was killed, say, or the session ran in a terminal. By session, each job
// once (by its top process); Stop (held) ends the job, every process of it.
import { h, button } from './render.js';
import { holdToRun, holding } from './hold.js';
import { connButton, listDialog } from './ports.js';

let list = []; // [{ cid, title, cwd, procs: [{ pid, cmd, started, children, unit?, name? }] }]
let btn = null;
let redraw = null; // set while the dialog is open
let ctx = null; // { openModal, closeModal, post, onClose(fn), tilde(path), facts(proc), title(proc) }

const count = () => list.reduce((n, g) => n + g.procs.length, 0);
function update() {
  if (!btn) return;
  const n = count();
  btn.hidden = !n;
  btn.querySelector('.conn-count').textContent = String(n);
  btn.title = `${n} process${n > 1 ? 'es' : ''} left running by sessions that have ended`;
}

// The button for the connection line (the same one each time; hidden while nothing is left running).
export function leftRunningButton(c) {
  ctx = c;
  if (!btn) {
    btn = connButton('leftRunningBtn', '<path d="M9 10h.01"/><path d="M15 10h.01"/><path d="M12 2a8 8 0 0 0-8 8v12l3-3 2.5 2.5L12 19l2.5 2.5L17 19l3 3V10a8 8 0 0 0-8-8z"/>', 'Processes left running', open);
    btn.append(h('span', 'conn-count'));
  }
  update();
  return btn;
}

// The list from the server: on connecting, and each time it changes.
export function gotLeftRunning(l) {
  list = Array.isArray(l) ? l : [];
  update();
  if (redraw) redraw();
}

function open() {
  // (how long each has run: drawn again every 5 s)
  const { list: box, msg } = listDialog(ctx, 'Left running', 'Processes that sessions which have ended left running.', [], { tick: () => draw(), every: 5000, closed: () => { redraw = null; } });
  const stopped = new Set(); // pids (units) asked to stop: their rows wait for the server to say they have gone
  const draw = () => {
    if (holding(box)) return; // not under a Stop being held: drawn again when it ends
    box.textContent = '';
    if (!list.length) box.append(h('div', 'pt-empty', 'Nothing is left running.'));
    for (const g of list) {
      const head = h('div', 'lr-head', null, { dataset: { cid: g.cid }, title: `Session ${g.cid}${g.cwd ? `\n${g.cwd}` : ''}` });
      head.append(h('span', 'lr-title', g.title || 'Untitled session'), h('span', 'lr-where', [g.cwd && ctx.tilde(g.cwd), g.cid.slice(0, 8)].filter(Boolean).join(' · ')));
      box.append(head);
      for (const p of g.procs) {
        const r = h('div', 'pt-row lr-row', null, { dataset: { pid: p.pid, ...(p.unit ? { unit: p.unit } : {}) } });
        const key = p.unit || p.pid;
        // (the look of Stop in the Tasks tab)
        const b = button(stopped.has(key) ? 'Stopping…' : 'Stop', null, { cls: 'run-stop pt-x', disabled: stopped.has(key), title: p.unit ? `Stop the systemd unit ${p.unit}` : 'Stop this process and the processes under it' });
        holdToRun(b, async () => {
          msg.textContent = '';
          const out = await ctx.post('stopLeftRunning', { pid: p.pid, unit: p.unit });
          if (out.error != null) msg.textContent = out.error;
          else stopped.add(key);
          draw();
        });
        r.append(h('span', 'lr-cmd', ctx.title(p), { title: p.unit ? `${p.unit}\n${p.cmd || ''}` : p.cmd || '' }), h('span', 'pt-by', ctx.facts(p)), b);
        box.append(r);
      }
    }
  };
  box.addEventListener('holdend', () => setTimeout(draw));
  redraw = draw;
  draw();
}
