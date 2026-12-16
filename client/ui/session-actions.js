// Status, rewind, branch, and clear actions for the selected conversation.
import { h } from "./render.js";
import { nativeId, meta, alive, $, isEv, nonce } from "./shared.js";
import { contextMenu, toast } from "./modal.js";
import { tell, ask } from "./dialog.js";
import { recountWaits, sessionStatus } from "./sidebar.js";

export function createSessionActions(context) {
  const { panelModal, putBack, select, startPending, newDraft } = context;

  function showStatus(only) {
    return panelModal(only === 'mcp' ? 'MCP servers' : 'Status', 'status', (st) => statusPanel(st, only));
  }
  function statusPanel(st, only) {
    const out = document.createDocumentFragment();
    if (only !== 'mcp') {
      const t = h('table', 'help');
      const acct = st.account || {};
      const rows = [
        ['Host', st.host], ['Directory', st.cwd], ['Model', st.model],
        ['Session', nativeId(st)], ['State', st.state],
        ['Account', [acct.email, acct.organization, acct.subscriptionType].filter(Boolean).join(' · ')],
      ];
      for (const [a, b] of rows) if (b) { const tr = h('tr'); tr.append(h('td', null, a), h('td', 'mono', String(b))); t.append(tr); }
      out.append(t);
    }
    const mcp = st.mcp || [];
    if (only !== 'mcp') out.append(h('h4', null, 'MCP servers'));
    if (!mcp.length) out.append(meta('none'));
    const t2 = h('table', 'help');
    for (const s of mcp) {
      const tr = h('tr');
      tr.append(h('td', 'mono', s.name), h('td', 'mcp-' + s.status, s.status), h('td', 'muted', s.error || s.serverInfo?.name || ''));
      t2.append(tr);
    }
    out.append(t2);
    return out;
  }

  // The ⋯ menu of a turn. Branch copies the conversation up to the end of this turn (so it needs the
  // turn to have an answer); Rewind goes back to just before its message.
  function turnMenu(e, turn, at) {
    contextMenu(turnItems(e, turn), at, { align: 'end', gap: 4 });
  }
  const turnItems = (e, turn) => [
    { label: 'Branch from here', run: turn.lastUuid && !context.engines.missing(context.sessions[context.current], 'fork') && (() => branchSession(undefined, turn.lastUuid)),
      title: context.engines.missing(context.sessions[context.current], 'fork') || (turn.lastUuid ? 'New session with the conversation up to the end of this turn; this one stays as it is' : 'Available once this turn has an answer') },
    { label: 'Rewind to here', run: !context.engines.missing(context.sessions[context.current], 'rewind') && (() => rewindTo({ ...e, turnId: turn.id })), hold: alive(context.sessions[context.current]),
      title: context.engines.missing(context.sessions[context.current], 'rewind') || 'Back to just before this message: drop this and later turns; files stay as they are (hold)' },
  ];

  // Rewind (the terminal's Esc Esc): back to just before the message `e` (held: hold.js); the message
  // goes back into the input, as in the terminal.
  async function rewindTo(e) {
    const sid = context.current, s = context.sessions[sid];
    if (!alive(s)) return tell('Reattach this session first (send a message or click Reattach), then rewind.');
    const images = await sentImages(e.images);
    const r = await context.call('rewind', { sid, turn: e.turnId, qid: e.uuid });
    if (r === undefined) return;
    // (a message held behind it comes back too, after it)
    const later = r?.unsent && r.unsent.qid !== e.uuid ? [{ text: r.unsent.text, images: r.unsent.images }] : [];
    if (context.current === sid) { putBack('', [], [{ text: e.text, images, shown: e.shown }, ...later]); context.composer.input.focus(); }
    toast('Rewound', $('input'));
  }

  // A sent message's images with their data again (the log names the copies the server keeps).
  async function sentImages(images = []) {
    return Promise.all(images.map(async (im) => {
      if (im.data) return im;
      const blob = await (await fetch(context.mediaSrc(im))).blob();
      const url = await new Promise((resolve) => { const r = new FileReader(); r.onload = () => resolve(r.result); r.readAsDataURL(blob); });
      return { ...im, data: url.slice(url.indexOf(',') + 1) };
    }));
  }

  // A new session that starts as a copy of this conversation: all of it, or up to the end of the turn `at` (a turn's
  // "Branch from here"), with the original's settings; the original is untouched. It opens at once with the
  // conversation as this page has it; the server's copy (read from the engine) replaces it when ready.
  async function branchSession(title, at) {
    const src = context.current, s = context.sessions[src];
    if (!s || s.draft) return;
    let evs = s.events;
    const cut = at ? evs.findLastIndex((e) => e.kind === 'ev' && e.ev.turn === at) : -1;
    if (cut >= 0) evs = evs.slice(0, cut + 1);
    // what the server's copy holds: the messages and what the engine did, not the turns' results, requests or notes (and no ⋯ menus: no sid)
    const copied = evs.filter((e) => e.kind === 'user_text' || e.kind === 'notify' || (isEv(e, 'item') && e.ev.phase === 'end'))
      .map(({ sid: _, seq: __, ...e }) => (e.kind === 'user_text' && !('sent' in e) ? { ...e, sent: e.ts } : e));
    const stand = 'draft-' + nonce().slice(0, 8);
    context.sessions[stand] = { engine: s.engine, draft: true, pending: { kind: 'branch', at: Date.now() }, cwd: s.cwd, state: 'draft', lastActive: Date.now(),
      title: String(title || '').trim().slice(0, 120) || `${s.title || 'Session'} (branch)`, keepTitle: true, choice: s.choice,
      events: [{ kind: 'created', resumed: true }, ...copied, { kind: 'sys', subtype: 'branched' }] };
    recountWaits(context.sessions[stand]);
    select(stand);
    await startPending(stand, 'branch', { sid: src, cwd: s.cwd, title, at }, src);
  }

  // A fresh draft in the same folder, with the same title and settings; the session it clears is archived
  // (Past sessions can still reopen it). A busy one is only archived if you say so.
  async function clearSession() {
    const sid = context.current, s = context.sessions[sid];
    if (!s) return;
    if (!s.draft && sessionStatus(s) === 'busy' && !await ask(null, { ok: 'Clear' })) return;
    newDraft(s.cwd, s, s.draft ? undefined : s.title);
    if (!s.draft) await context.call('archive', { sid });
  }

  return {
    turnMenu,
    showStatus,
    clearSession,
    branchSession,
    get turnItems() { return turnItems; }
  };
}
