// The page's link to the local client (client/main.mjs) and, through it, to the server the tab shows: commands
// (post, call), the event stream, and the client's address of a message's image. Owns the client's token, the
// server's id (named in the tab's URL), whether the server is connected, the stream, and the other sessions' asks to
// reach into a folder that wait for you. Given the session a command is about (its engine and its own id go with
// it), what each message of the stream does (`onStream`), the logo (it turns while the client is away) and the
// connection line (`setConn`, which says so).
import { ask, tell } from './dialog.js';
import { nativeId } from './shared.js';

export function createLink({ sessionOf, onStream, brandLogo, setConn }) {
  // The local client's token: a restarted client has a new one, which the page takes from it (newToken).
  let TOKEN = document.querySelector('meta[name="token"]').content;
  let connected = false; // the server is reached (the connection line says so: setConn)
  // The token of the client that serves the page now: true when it differs from ours (a restarted client),
  // false when it is ours, null when no client answers.
  let tokenAsk = null;
  function newToken() {
    // ('denied': the client answers, but not with a page: the cookie's key is not its key any more)
    tokenAsk ||= fetch('/', { cache: 'no-store' }).then((r) => (r.status === 403 ? 'denied' : r.text())).then((html) => {
      if (html === 'denied') return 'denied';
      const t = /name="token" content="([0-9a-f]+)"/.exec(html)?.[1];
      if (!t) return null;
      if (t === TOKEN) return false;
      TOKEN = t;
      return true;
    }, () => null).finally(() => { tokenAsk = null; });
    return tokenAsk;
  }
  // Every command is a request: { data } or { error }.
  // `quiet`: a query the page makes by itself; out of reach of the server it fails at once, where what the user does waits a
  // little for the connection (client/main.mjs).
  async function post(type, body = {}, { quiet = false, retried = false } = {}) {
    const owner = sessionOf(body.sid);
    if (owner) body = { engine: owner.engine, nativeSessionId: nativeId(owner), ...body };
    let r;
    try {
      r = await fetch('/cmd', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-token': TOKEN, ...(serverId && { 'x-target': serverId }), ...(quiet && { 'x-quiet': '1' }) }, body: JSON.stringify({ type, ...body }),
      });
    } catch {
      return { error: 'Lost contact with the local client (client.mjs). Is it still running?' };
    }
    // The client was restarted since this page loaded: take its new token, pick up its stream, send again.
    if (r.status === 403 && !retried && await newToken() === true) { openStream(); return post(type, body, { quiet, retried: true }); }
    if (!r.ok) return { error: r.status === 503 ? 'Not connected to the server right now.' : r.status === 413 ? 'Too large (images?)' : 'Command failed: ' + r.status };
    return r.json();
  }
  // Its data, or undefined after showing the error (`quiet`: no alert, and nothing sent while disconnected).
  async function call(type, body = {}, { quiet = false, failed } = {}) { // (failed: gets the error, instead of telling it)
    if (quiet && !connected) return undefined; // background refreshes wait for the connection
    const on = serverId;
    const out = await post(type, body, { quiet });
    // The tab went to another server meanwhile: this answer is the old one's. (From none to the one the
    // client picked for the tab is no change: a request without a server went to that one.)
    if (on && serverId !== on) return undefined;
    if (out.error != null) {
      if (failed) failed(out.error);
      else if (!quiet) tell(out.error);
      return undefined;
    }
    return out.data ?? null;
  }

  // Each tab shows one server, named in its URL (?server=local or ?server=ssh:<host>), so tabs can show
  // different servers at once. A tab opened without one starts on the server picked last.
  let serverId = new URLSearchParams(location.search).get('server') || '';
  let es = null;
  // Over a WebSocket (client.mjs: /ws): an event stream held one of the six connections a browser keeps to a host, and
  // six tabs left none for commands.
  function openStream() {
    if (es) { es.onclose = null; es.close(); }
    const q = 't=' + TOKEN + '&log=parts' + (serverId ? '&target=' + encodeURIComponent(serverId) : ''); // (log=parts: see onStream's 'log')
    const me = es = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws?${q}`);
    me.onmessage = (m) => { if (me === es) onStream(JSON.parse(m.data)); };
    me.onopen = () => { if (me === es) dropPeerAsks(); }; // (those still waiting come again on the new stream)
    me.onclose = async (ev) => {
      if (me !== es) return;
      brandLogo.hold('connect', true);
      // It refused the tab's ?server= (not a server it knows): the server picked last instead, or the picker.
      if (ev.code === 4400 && serverId) { serverId = ''; showServer(); return openStream(); }
      // The client is gone (stopped, or starting again), or restarted (a new token: 4403). The page carries on with
      // it, typed text and the open session kept; until it answers, it asks again every 2 s.
      setConn(false, ev.code === 4403 ? 'local client restarted: reconnecting…' : 'reconnecting to the local client…');
      for (let wait = 500; me === es; wait = 2000) {
        await new Promise((r) => setTimeout(r, wait));
        if (me !== es) return;
        const fresh = await newToken();
        if (fresh === 'denied') setConn(false, 'open the link the client printed in its terminal: this page\'s key is not the client\'s');
        else if (fresh !== null) return openStream(); // (a new token, or the same client back)
      }
    };
  }
  // A session asks, through IroWell's tools, to reach into another folder or onto another server (read sessions there, send
  // them messages): the user allows it (client/main.mjs, allowPeer), in any tab; the others' dialogs then close.
  const peerAsks = new Map(); // id -> AbortController
  // (the stream came back: one settled meanwhile, its end not heard, would answer nothing)
  function dropPeerAsks() { for (const [id, ctl] of peerAsks) { peerAsks.delete(id); ctl.abort(); } }
  async function allowPeer({ id, from, to, what, ms = 4 * 3600e3 }) {
    if (peerAsks.has(id) || !from || !to) return;
    const ctl = new AbortController();
    peerAsks.set(id, ctl);
    const where = (x) => (x.server === 'local' ? x.folder : `${x.folder} on ${x.server}`);
    const text = `“${from.title}” in ${where(from)} asks to read and send to the sessions in ${where(to)}.\n\nFirst it would ${what}\n\nAllowed for ${ms >= 3600e3 ? `${Math.round(ms / 360e3) / 10} hours` : `${Math.round(ms / 60e3)} minutes`} after it last does so.`;
    const yes = await ask(text, { ok: 'Allow', signal: ctl.signal, clickOnly: true });
    if (peerAsks.get(id) === ctl) peerAsks.delete(id);
    if (!ctl.signal.aborted) post('peerAllow', { id, allow: yes });
  }
  function showServer() {
    const u = new URL(location.href);
    if (serverId) u.searchParams.set('server', serverId); else u.searchParams.delete('server');
    u.searchParams.delete('t'); // (the key stays out of the address bar and the history: the cookie has it)
    window.history.replaceState(window.history.state, '', u); // (window.: `history` here is the input history)
  }
  // An image of a message: the server keeps it and the log names it (an older daemon's log still carries it inline).
  const mediaSrc = (im) => (im.ref ? `/media?t=${TOKEN}&ref=${im.ref}&type=${encodeURIComponent(im.media_type)}${serverId ? '&target=' + encodeURIComponent(serverId) : ''}`
    : `data:${im.media_type};base64,${im.data}`);

  return {
    post, call, openStream, showServer, mediaSrc, allowPeer,
    serverId: () => serverId, token: () => TOKEN, connected: () => connected,
    setConnected: (up) => { connected = up; },
    setServer: (id) => { serverId = id; showServer(); }, // (the tab's server: the picker's, or the one the client picked)
    peerDone: (id) => peerAsks.get(id)?.abort(), // (allowed or not in another tab)
  };
}
