// IroWell tools that read or send to other sessions.
import { SEND_WAIT_MS, PEER_ALLOW_MS, sessionMessage, later } from "../shared.mjs";
import os from "node:os";
import { ago, oneLine, turnsOf, stamp, outline, show, grep } from "../history.mjs";

export function createPeers(context) {
  const { askClients } = context;

  // ---- the user's other sessions: IroWell's tools (tools.mjs) ----
  // Every session has IroWell's tools (the contract's session.tools): list the servers, list the sessions, read one, send
  // one a message. A call comes here from the tools' process of the session it is for (`sessionTool`). What is on this
  // server is done here; a session on another server through a client (`peersAsk`, op 'tool'), which asks that server's
  // daemon (`sessionToolFor`). The user allows a session's folder to reach into another folder, or onto another server, in
  // the page, by way of the client, which keeps it allowed for 4 hours after its last use (client/main.mjs, allowPeer).
  // (Later, what acts for the user from Slack can use the same: toolHere.)
  const TOOL_NAMES = ['list_servers', 'list_sessions', 'read_session', 'send_to_session'];
  const READ_MAX = 60000; // (characters of one read: the session reading it has to hold them)
  const WAIT_MS = Number(process.env.IRO_SEND_WAIT_MS) || SEND_WAIT_MS; // (shorter in the tests)
  const SENT_NOTE = 'This message was not written by the user: another session sent it with IroWell’s send_to_session tool (its <from> says which). Answer it as the work needs, in your reply: the sender reads that with read_session.';
  // One question to client `x` (it answers with `peersReply`): its data, or it throws its error.
  const peerAsk = (x, cmd, ms) => askClients([x], 'peersAsk', cmd, { ms, late: 'The IroWell client did not answer in time', drop: true });
  // The clients that can carry it, one after another until one can (`elsewhere`: that one couldn't).
  async function viaClients(cmd, ms) {
    const able = [...context.clients].filter((x) => context.reach.reach.has(x));
    if (!able.length) throw new Error('No IroWell client is connected to this host right now: the user allows it in the IroWell page, and the other servers are reached only through it');
    let err;
    for (const x of able) {
      try { return await peerAsk(x, cmd, ms); } catch (e) { err = e; if (!e.elsewhere) break; }
    }
    throw err;
  }
  const ASK_MS = 2 * PEER_ALLOW_MS + 60e3; // (the user is asked on one computer, then maybe another)
  const engineLabel = (id) => context.core.handlers.engines().find((e) => e.id === id)?.label || id;
  const TASK_KIND = { local_bash: 'shell', local_agent: 'subagent' }; // (as the page names them: client/ui/app.js)
  const since = (ms) => { const s = Math.max(0, (Date.now() - ms) / 1000); return s < 60 ? `${Math.floor(s)}s` : s < 3600 ? `${Math.floor(s / 60)}m ${Math.floor(s % 60)}s` : `${Math.floor(s / 3600)}h ${Math.floor(s / 60) % 60}m`; };
  // A tool's call on this server. `self`: the session that calls, when it is on this server; `from`: who it is, as the one
  // a message is sent to is told ({ title, folder, server, id }); `allow(x)`: throws if that session may not be reached.
  async function toolHere(tool, a, { self = null, from, allow }) {
    if (tool === 'list_sessions') {
      const rows = await context.core.conversations({ query: a.query || '', limit: Math.min(Math.max(Math.round(Number(a.limit) || 20), 1), 100) });
      if (!rows.length) return { text: a.query ? `No session on ${os.hostname()} matches "${a.query}".` : `No sessions on ${os.hostname()}.` };
      return { text: rows.map((x) => `${x.id}  ${ago(x.at).padEnd(8)} ${engineLabel(x.engine).padEnd(7)} ${x.cwd}\n    ${oneLine(x.title, 110)}${x.open ? `   [open in IroWell: ${x.open.state}]` : ''}${self && x.engine === self.engine && x.id === self.id ? '   ← this session' : ''}`).join('\n') };
    }
    if (tool === 'locate') { const x = await context.core.find(a.session); return { cwd: x.cwd, title: x.title, id: x.id }; }
    if (tool !== 'read_session' && tool !== 'send_to_session') throw new Error(`No tool ${tool}`);
    const x = await context.core.find(a.session);
    if (self && x.engine === self.engine && x.id === self.id) throw new Error('That is this session itself');
    const text = tool === 'send_to_session' ? String(a.text ?? '').trim() : '';
    if (tool === 'send_to_session' && !text) throw new Error('The message is empty');
    const hosted = tool === 'send_to_session' && context.hosted(x.engine, x.id);
    if (hosted) throw new Error(hosted);
    await allow(x, text);
    if (tool === 'send_to_session') {
      const report = { text: sessionMessage(from, text), note: SENT_NOTE };
      const answer = a.wait === true && new Promise((resolve) => { report.answered = resolve; });
      const s = await context.core.deliver(x, report), to = `“${s.title}” (${x.id}, ${x.cwd}${from.server ? ` on ${os.hostname()}` : ''})`;
      if (!answer) return { text: `Sent to ${to}: it answers in a turn of its own${s.state === 'idle' ? '' : ', once the one it is busy with is over'}. Read its answer with read_session.` };
      let timer;
      const r = await Promise.race([answer, new Promise((resolve) => { timer = later('sendWait', WAIT_MS, () => resolve(null)); })]).finally(() => clearTimeout(timer));
      if (!r) return { text: `Sent to ${to}, which has not answered in ${WAIT_MS >= 60e3 ? `${Math.round(WAIT_MS / 60e3)} minutes` : `${Math.round(WAIT_MS / 1000)} s`}: read its answer later with read_session.` };
      if (r.how === 'gone') return { text: `Sent to ${to}, which ended before it answered.` };
      return { text: `${to} answered:\n\n${r.text.trim() || '(nothing in words)'}${r.how === 'done' ? '' : `\n\n[its turn ${r.how === 'failed' ? `failed${r.error ? `: ${r.error}` : ''}` : 'was interrupted'}]`}` };
    }
    const turns = turnsOf(await context.core.read(x), context.notesIn), last = turns.at(-1)?.end?.at || turns.at(-1)?.at || x.at;
    const head = (what) => `${x.id} · “${x.title}” · ${x.cwd} on ${os.hostname()} · ${engineLabel(x.engine)} · ${what} · last active ${stamp(last)} (${ago(last)})${x.open ? ` · open in IroWell: ${x.open.state}` : ''}`;
    // What it runs now beside its turn, as its Tasks tab lists it: its engine's background tasks and its processes.
    const tasks = x.open ? [...context.core.tasksOf(x.open).map((t) => [TASK_KIND[t.type] || 'task', t.description || t.id, [t.started && `running for ${since(t.started)}`]]),
      ...context.procsOf(x.open).map((p) => ['process', p.name || p.cmd || `pid ${p.pid}`, [p.started && `running for ${since(p.started)}`, p.unit && `systemd unit ${p.unit}`, p.pid && `pid ${p.pid}`, p.children && `${p.children} child process${p.children > 1 ? 'es' : ''}`]])] : [];
    let out;
    const view = a.view || 'outline';
    if (view === 'outline') out = `${head(`${turns.length} turns${tasks.length ? ` · ${tasks.length} background task${tasks.length > 1 ? 's' : ''} running` : ''}`)}\n\n${outline(turns) || '(nothing said yet)'}`;
    else if (view === 'tasks') {
      const w = Math.max(0, ...tasks.map(([k]) => k.length));
      out = `${head(`${tasks.length} background task${tasks.length === 1 ? '' : 's'} running`)}\n\n${!x.open ? 'It is not open in IroWell, so nothing runs for it here.'
        : tasks.length ? tasks.map(([k, title, facts]) => `${k.padEnd(w)}  ${oneLine(title, 200)}${facts.some(Boolean) ? `\n${' '.repeat(w + 2)}${facts.filter(Boolean).join(' · ')}` : ''}`).join('\n')
        : 'Nothing runs beside its turn.'}`;
    }
    else if (view === 'turns') { const r = show(turns, { turns: a.turns, last: a.last, tools: a.tools || 'brief' }); out = `${head(r.from ? `turns ${r.from}–${r.to} of ${turns.length}` : `no such turns: it has ${turns.length}`)}\n\n${r.text}`; }
    else if (view === 'grep') {
      if (!String(a.pattern || '').trim()) throw new Error('Give a pattern to search for');
      const hits = grep(turns, a.pattern);
      out = `${head(`${turns.length} turns`)}\n\n${hits.length ? hits.join('\n') : 'No matches.'}`;
    } else throw new Error('view is outline, turns, grep or tasks');
    return { text: out.length > READ_MAX ? `${out.slice(0, READ_MAX)}\n\n[cut at ${READ_MAX} characters: ask for fewer turns, or tools "none"]` : out };
  }
  Object.assign(context.handlers, {
    // From the tools' process of session `sid` (tools.mjs).
    async sessionTool(c, { sid, tool, args }) {
      const s = context.sessions.get(sid) || context.core.helper(sid); // (or an agent of IroWell's: a temporary session in a folder)
      if (!s || s.closed || !context.core.has(s.engine)) throw new Error('This session is not open in IroWell');
      if (!TOOL_NAMES.includes(tool)) throw new Error(`No tool ${tool}`);
      const { server: named = '', ...a } = args && typeof args === 'object' ? args : {};
      const server = String(named).trim(), from = { title: s.title, folder: s.cwd, id: s.nativeSessionId || '' };
      if (tool === 'list_servers') {
        let r;
        try { r = await viaClients({ op: 'list' }, 20e3); } catch (e) { return { text: `${os.hostname()}  this server\n(the user's other servers are out of reach: ${e.message})` }; }
        const w = Math.max(...r.servers.map((x) => x.name.length));
        return { text: r.servers.map((x) => `${x.name.padEnd(w)}  ${x.self ? 'this server' : x.up ? 'connected' : 'not connected right now'}${x.host ? `  (the user's computer: ${x.host})` : ''}`).join('\n') };
      }
      if (server) return viaClients({ op: 'tool', server, tool, args: a, from }, ASK_MS + (a.wait === true ? SEND_WAIT_MS : 0));
      // (the session a host hosts is read without asking: the user named it to that host, Auto Host)
      return toolHere(tool, a, { self: { engine: s.engine, id: s.nativeSessionId }, from, allow: (x, text) => (x.cwd === s.cwd || (tool === 'read_session' && context.hosts(s.engine, s.nativeSessionId, x.engine, x.id)) ? null
        : viaClients({ op: 'grant', from, to: { folder: x.cwd }, what: tool === 'read_session' ? `read “${x.title}”` : `send “${x.title}” a message:\n${text}` }, ASK_MS)) });
    },
    peersReply(c, { rid, data, error, elsewhere }) {
      const w = context.reach.clientWaits.get(rid);
      if (!w) return;
      if (error == null) w.done(data ?? null);
      else w.fail(Object.assign(new Error(String(error)), { elsewhere: !!elsewhere }));
    },
    // From a client: a session on another server (`from`) calls a tool here; `to`: the folder the user allowed it.
    async sessionToolFor(c, { tool, args, from = {}, to }) {
      if (!context.reach.reach.has(c)) throw new Error('Only the IroWell client carries a call from another server');
      const who = { title: String(from.title || 'a session').slice(0, 120), folder: String(from.folder || '?').slice(0, 500), server: String(from.server || 'another server').slice(0, 200), id: String(from.id || '').slice(0, 100) };
      return toolHere(tool, args && typeof args === 'object' ? args : {}, { from: who, allow: (x) => { if (x.cwd !== to) throw new Error(`The user allowed a reach into ${to}, not ${x.cwd}`); } });
    },
  });

  return {

  };
}
