// IroWell's tools between servers (server/tools.mjs): a session on one server asks, through its daemon, for the servers
// this client is connected to, for a session on another of them, or for the user's leave to reach into another folder.
// Owns the user's leaves (granted, waiting, refused); given the connections (./connections.mjs).
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { PEER_ALLOW_MS, GRANT_MS, SEND_WAIT_MS, later } from '../server/shared.mjs';

export function createPeers({ conns }) {
  const { request, toPages, pagesOpen } = conns;
  // ---- IroWell's tools: a session reaches the user's other sessions (server/tools.mjs) ----
  // Server `c` asks for the servers we are connected to (`list`); for the user's leave for one of its sessions to reach
  // into another folder there (`grant`); or for a tool's call on `server` (`tool`), which that server's daemon answers
  // (sessionToolFor). A server is named as the sidebar names it: its ssh host, or "local" for this computer (its hostname
  // works too).
  const peerName = (o) => (o.local ? 'local' : o.host);
  // A session's folder reaching into another folder, or onto another server, is allowed by the user, in a page of this
  // client (any tab): the first time, then for GRANT_MS after each use (IRO_GRANT_MS: shorter in the tests). Without it,
  // anything running as the user on one server could read the others, and this computer. One question at a time from each
  // folder (so none can bury the page in questions).
  const peerAllows = new Map(); // id -> { from, to, what, done(allowed) }
  const grants = new Map(); // `from server\nfolder\nto server\nfolder` -> when it was last used
  const GRANT = Number(process.env.IRO_GRANT_MS) || GRANT_MS;
  // A leave is used: it is dropped once it has lapsed (the tests let it lapse at once: server/shared.mjs later).
  const grantEnds = new Map(); // the same keys -> the timer that drops it
  const useGrant = (key) => {
    grants.set(key, Date.now());
    clearTimeout(grantEnds.get(key));
    grantEnds.set(key, later('peerGrant', GRANT, () => { grants.delete(key); grantEnds.delete(key); }).unref());
  };
  // Text as the user is shown it: no control, invisible or blank-drawing characters (nothing in it they can't see), no runs
  // of blanks, at most `lines` lines and `max` characters (the dialog stays short).
  const plainText = (b, max = 600, lines = 12) => {
    const t = String(b || '').replace(/\r\n?/g, '\n').replace(/[͏᠋-᠏︀-️\u{E0100}-\u{E01EF}]/gu, '')
      .replace(/[^\P{C}\n]|[ᅟᅠ⠀ㅤﾠ]/gu, ' ').replace(/[^\S\n]+/g, ' ')
      .split('\n').map((l) => l.trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
    const cut = t.split('\n').slice(0, lines).join('\n');
    return cut.length > max ? `${cut.slice(0, max - 1)}…` : cut === t ? t : `${cut}\n…`;
  };
  // After the user says no to a folder's reach, its next one waits a while (it can't keep a dialog up on the page).
  const PEER_DENIED_MS = Number(process.env.IRO_PEER_DENIED_MS) || 60e3; // (shorter in the tests)
  const peerDenied = new Map(); // from key -> until when its reaches are not asked
  // `from`, `to`: { server, folder } (and from's title); `what`: what it wants to do first.
  function allowPeer(from, to, what) {
    const key = [from.server, from.folder, to.server, to.folder].join('\n'), fromKey = `${from.server}\n${from.folder}`;
    if (Date.now() - (grants.get(key) || 0) < GRANT) { useGrant(key); return Promise.resolve(); }
    grants.delete(key);
    const where = (x) => `${x.folder} on ${x.server === 'local' ? 'this computer' : x.server}`;
    // (no page here: another client of that server may have one, so it is asked next)
    if (!pagesOpen()) return Promise.reject(Object.assign(new Error(`The user allows a session in ${where(from)} to reach into ${where(to)} in the IroWell page, and none with a server is open now: ask them to open it, then ask again`), { elsewhere: true }));
    if (peerDenied.get(fromKey) > Date.now()) return Promise.reject(new Error(`The user did not allow this folder's last reach into another (or did not answer): ask again only if they want it, in a minute or more`));
    if ([...peerAllows.values()].some((a) => `${a.from.server}\n${a.from.folder}` === fromKey)) return Promise.reject(new Error('A reach from this folder is already waiting for the user\'s answer: ask again once they have answered it'));
    const id = randomUUID().slice(0, 8);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => done(null), PEER_ALLOW_MS);
      const done = (allowed) => {
        clearTimeout(timer);
        peerAllows.delete(id);
        toPages({ type: 'peerAllowDone', id });
        if (allowed) { useGrant(key); return resolve(); }
        const until = Date.now() + PEER_DENIED_MS;
        peerDenied.set(fromKey, until); // (not answered either: no dialog kept up all the time)
        later('peerDenied', PEER_DENIED_MS, () => { if (peerDenied.get(fromKey) === until) peerDenied.delete(fromKey); }).unref(); // (the tests: at once)
        // (not answered: the user may be at another computer, whose client is asked next)
        reject(allowed === false ? new Error(`The user did not allow this session to reach into ${where(to)}`)
          : Object.assign(new Error(`The user did not answer in ${PEER_ALLOW_MS / 1000} s whether this session may reach into ${where(to)} (a page opened before the client was updated does not ask: they reload it)`), { elsewhere: true }));
      };
      const shown = { from: { server: from.server, folder: from.folder, title: plainText(from.title, 120, 1) }, to, what: plainText(what) };
      peerAllows.set(id, { ...shown, done });
      toPages({ type: 'peerAllow', id, ...shown, ms: GRANT });
    });
  }
  const TOOL_WAIT = 5 * 60e3; // (a call on the other server: a session opened there for a message, say)
  async function peersAsk(c, { op, server, tool, args, from = {}, to, what }) {
    const all = conns.all().filter((o) => !o.gone);
    if (op === 'list') return { self: peerName(c), servers: all.map((o) => ({ name: peerName(o), up: !!(o.up && o.pipe), self: o === c, ...(o.local && { host: os.hostname() }) })) };
    const me = { server: peerName(c), folder: String(from.folder || ''), title: String(from.title || '') };
    if (op === 'grant') return void await allowPeer(me, { server: me.server, folder: String(to?.folder || '') }, what);
    if (op !== 'tool') throw new Error(`No such question: ${op}`);
    const name = String(server || '').replace(/^ssh:/, '');
    const o = all.find((x) => peerName(x) === name || (x.local && name === os.hostname()));
    const names = all.filter((x) => x !== c).map(peerName).join(', ') || 'none';
    if (!o) throw Object.assign(new Error(`The user's IroWell client is not connected to "${name}" (its other servers: ${names})`), { elsewhere: true });
    if (!o.up || !o.pipe) throw Object.assign(new Error(`The user's IroWell client has no connection to ${name} right now`), { elsewhere: true });
    const call = async (cmd) => {
      // (the connection may have gone while the user was asked)
      if (o.gone || !o.up || !o.pipe) throw new Error(`The user's IroWell client lost its connection to ${name}: ask again`);
      const r = await request(o, { type: 'sessionToolFor', ...cmd, from: { ...from, server: me.server === 'local' ? `${os.hostname()} (the user's computer)` : me.server } }, null, TOOL_WAIT + (cmd.args?.wait === true ? SEND_WAIT_MS : 0));
      if (r.error == null) return r.data;
      throw new Error(`${name}: ${r.error}`);
    };
    if (tool === 'list_sessions') return call({ tool, args });
    const at = await call({ tool: 'locate', args: { session: args?.session } });
    if (o !== c || at.cwd !== me.folder) await allowPeer(me, { server: peerName(o), folder: at.cwd }, tool === 'read_session' ? `read “${at.title}”` : `send “${at.title}” a message:\n${args?.text ?? ''}`);
    return call({ tool, args: { ...args, session: at.id }, to: at.cwd });
  }
  // A page's answer (Allow or not) to the question `id`.
  const answer = (id, allow) => { peerAllows.get(String(id))?.done(allow === true); };
  // The questions still waiting for the user, for a page that opens now.
  const asking = () => [...peerAllows].map(([rid, { from, to, what }]) => ({ type: 'peerAllow', id: rid, from, to, what, ms: GRANT }));
  return { peersAsk, answer, asking };
}
