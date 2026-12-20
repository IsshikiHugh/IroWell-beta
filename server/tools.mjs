#!/usr/bin/env node
// IroWell's own tools, given to every session of every engine as an MCP server over stdio (the contract's
// `session.tools`): the user's other sessions, on this server and the others the IroWell client is connected to, to
// list, read and send a message to. Each call goes to the daemon of this host (`sessionTool`), for the session that
// IRO_SID names; the daemon asks the user first where it has to (server/daemon.mjs).
// No dependencies: newline-delimited JSON-RPC, as MCP's stdio transport has it.
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { askDaemon } from './shared.mjs';

const SOCK = path.join(process.env.IRO_DIR || path.join(os.homedir(), '.iro-coding'), 'daemon.sock');
const SID = process.env.IRO_SID || '';
const CALL_MS = 15 * 60e3; // (the user may be asked first, on more than one computer, then the answer waited for)

const SERVER = { type: 'string', description: 'The server the session is on, as list_servers names it. Leave it out for this server.' };
const SESSION = { type: 'string', description: 'The session’s id, or its first 8 or more characters, as list_sessions shows it.' };
const ASKED = 'The user is asked in the IroWell page the first time this session’s folder reaches into another folder (or another server); that is allowed for 4 hours, and stays allowed while it is used.';
export const TOOLS = [
  { name: 'list_servers', description: 'The user’s servers that IroWell is connected to, this one included, by the names the other tools take.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'list_sessions', description: 'The Claude and Codex sessions on a server, most recently active first: id, engine, when, folder, title, and whether it is open in IroWell now. Use it to find a session by its folder, title or id.',
    inputSchema: { type: 'object', properties: { server: SERVER, query: { type: 'string', description: 'Only sessions whose id, folder or title has this text in it.' }, limit: { type: 'number', description: 'How many (20 if left out, at most 100).' } }, additionalProperties: false } },
  { name: 'read_session', description: `Read another session’s conversation. view "outline" (the default): one line per turn, with its number, time, request and the start of its answer; "turns": turns in full (turns "4" or "2-5", else the last 3), tool calls as tools says (none, brief: the default, full: with their output); "grep": the lines that match pattern (a regular expression, case ignored), with their turn numbers; "tasks": what it runs now beside its turn (background shells, subagents, processes it started), when it is open in IroWell. Start with the outline, then read only the turns that matter. ${ASKED}`,
    inputSchema: { type: 'object', properties: { session: SESSION, server: SERVER, view: { type: 'string', enum: ['outline', 'turns', 'grep', 'tasks'] }, turns: { type: 'string' }, last: { type: 'number' },
      tools: { type: 'string', enum: ['none', 'brief', 'full'] }, pattern: { type: 'string' } }, required: ['session'], additionalProperties: false } },
  { name: 'send_to_session', description: `Send a message to another session, as if the user had typed it there: it runs a turn with it (once the turn it is running, if any, is over), and its page shows it as a message from this session. With wait true, the answer it gives in that turn comes back (it waits up to 10 minutes); else it comes back at once, and the answer is read later with read_session. A session that is not open in IroWell is opened. ${ASKED}`,
    inputSchema: { type: 'object', properties: { session: SESSION, server: SERVER, text: { type: 'string', description: 'The message.' }, wait: { type: 'boolean', description: 'Wait for its answer and return it.' } }, required: ['session', 'text'], additionalProperties: false } },
  { name: 'auto_host', description: 'Host another session for the user: only as the skill irowell:auto-host says, and only once the user has named that session.',
    inputSchema: { type: 'object', properties: {
      action: { type: 'string', enum: ['host', 'status', 'send', 'answer', 'stop_sleep', 'notify', 'finish'] },
      session: SESSION, brief: { type: 'string', description: 'host: the goal, how a delivery is accepted, what to watch for.' },
      text: { type: 'string', description: 'send: the message; notify: what the user is told on Slack.' },
      request: { type: 'string', description: 'answer: the request’s id, as the report gives it.' },
      answers: { type: 'object', description: 'answer, a question: { question id: option id or label, or your own words (a list where it takes several) }.' },
      fields: { type: 'object', description: 'answer, a form: { field id: value }.' },
      allow: { type: 'boolean', description: 'answer, a permission: allow it (only when it only reads).' },
      user: { type: 'boolean', description: 'answer, a permission: leave it to the user (told on Slack), when it does more than read or you are unsure.' },
      deny: { type: 'boolean', description: 'answer: deny the permission, or skip the question or form.' },
      reason: { type: 'string', description: 'answer: why (with deny: what it should do instead).' },
      summary: { type: 'string', description: 'finish: why the work is done.' } }, required: ['action'], additionalProperties: false } },
];

// One question to the daemon: its data, or it throws its error.
async function ask(cmd) {
  const sock = net.connect(SOCK);
  let why = '';
  sock.on('error', (e) => { why ||= `Cannot reach the IroWell daemon of this host (${e.code || e.message})`; });
  const { reply } = await askDaemon(sock, cmd, { timeout: CALL_MS });
  const closed = sock.destroyed; // (else no answer in time)
  sock.destroy();
  if (!reply) throw new Error(why || (closed ? 'The IroWell daemon closed the connection' : 'The IroWell daemon did not answer in time'));
  if (reply.error != null) throw new Error(reply.error);
  return reply.data;
}

const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
async function handle(m) {
  const reply = (result) => m.id != null && send({ id: m.id, result });
  switch (m.method) {
    case 'initialize': return reply({ protocolVersion: m.params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'irowell', version: '1' } });
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools: TOOLS });
    case 'tools/call': {
      const { name, arguments: args = {} } = m.params || {};
      if (!TOOLS.some((t) => t.name === name)) return reply({ content: [{ type: 'text', text: `No tool ${name}` }], isError: true });
      try {
        if (!SID) throw new Error('This session was not started by IroWell (no IRO_SID)');
        const r = await ask({ type: 'sessionTool', sid: SID, tool: name, args });
        return reply({ content: [{ type: 'text', text: String(r?.text ?? '') }] });
      } catch (e) {
        return reply({ content: [{ type: 'text', text: e.message }], isError: true });
      }
    }
    default: if (m.id != null) send({ id: m.id, error: { code: -32601, message: `No method ${m.method}` } });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) { // (run, not imported)
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => {
    buf += d;
    for (let i; (i = buf.indexOf('\n')) >= 0;) {
      const l = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!l) continue;
      let m;
      try { m = JSON.parse(l); } catch { send({ id: null, error: { code: -32700, message: 'Parse error' } }); continue; }
      void handle(m);
    }
  });
  process.stdin.on('end', () => process.exit(0));
}
