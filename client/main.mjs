// Local side (started by client.mjs): keeps an ssh stdio pipe to each remote daemon a tab shows and
// serves the UI on 127.0.0.1. Nothing listens on the server; closing this process loses nothing.
// It makes the parts, each a module of its own (./connections.mjs: the connections to the daemons, which the others
// share), wires them together, and serves the page: its HTTP routes, and the commands this client answers itself.
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { listSkills, savePrompt, saveSkill, newSkill, skillFile } from './skills.mjs';
import { onHost, ownRoot, shq } from './root.mjs';
import { askDaemon, privateDir, fireTimers } from '../server/shared.mjs';
import { SSH_OPTS, NOT_INSTALLED, ensurePackages } from './run.mjs';
import { createRelease } from './release.mjs';
import { createTargets } from './targets.mjs';
import { createPlugins, showsOn } from './plugins.mjs';
import { createConnections, parseTarget, send } from './connections.mjs';
import { createPorts } from './ports.mjs';
import { createUpdates } from './updates.mjs';
import { createPeers } from './peers.mjs';
import { createSettings } from './settings.mjs';
import { createUsage } from './usage.mjs';
import { createConverter } from './convert.mjs';
import { serveStatic, webSocket, textFrame } from './web.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = path.join(HERE, '..', 'server');
const STATE_DIR = '.iro-coding'; // relative to $HOME (a machine that shares its home: see root.mjs)
// What a session is told about the web UI (the system prompt and the irowell skills): a release gets a copy
// next to daemon.mjs.
const SKILLS_DIR = process.env.IRO_SKILLS_DIR || path.join(HERE, '..', 'skills'); // (another folder: the tests)

// What an update installs (./release.mjs): the last commit of this checkout (when that is what hosts get) is read first.
const release = createRelease({ serverDir: SERVER_DIR, skillsDir: SKILLS_DIR });
await release.loaded;

const argv = process.argv.slice(2);
const flag = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : dflt;
};
// The server picked by the flags (an ssh host, or local: this machine); otherwise each tab picks one.
const host = flag('host') || null;
const local = !host && argv.includes('--local');
const port = Number(flag('port', 4777));
// --remote-node as a word of a command on the server: a path with spaces or quotes stays one, and a
// leading ~/ is still the server's home.
const remoteNode = ((n) => (n.startsWith('~/') ? `~/${shq(n.slice(2))}` : shq(n)))(flag('remote-node', 'node'));
// The ssh command that runs attach.mjs on the host (exit NOT_INSTALLED when there is none). The part
// for the login shell is quoted once more: the sh around it reads it first.
// (`echo`: an empty line as soon as ssh is through, so that a login that hangs is told from an ssh that does: ./connections.mjs)
const attachCmd = (args = '') => onHost(`echo; test -f "$IRO_ROOT/attach.mjs" || exit ${NOT_INSTALLED}; exec "$SHELL" -lc ${shq(`cd "$IRO_ROOT" && exec ${remoteNode} attach.mjs${args}`)}`);
if (!Number.isInteger(port) || (argv.includes('--stop') && !host && !local)) {
  console.error('usage: node client.mjs [--host <ssh-host> | --local] [--port 4777] [--remote-node node] [--stop]');
  process.exit(1);
}

// Local: the daemon runs from this checkout and keeps its state in this machine's ~/.iro-coding (see root.mjs).
// The client talks to its socket directly (no attach.mjs in between) and starts it when none runs.
const LOCAL_DIR = process.env.IRO_DIR || ownRoot(path.join(os.homedir(), STATE_DIR));
process.env.IRO_ROOT = LOCAL_DIR; // (for the daemon it starts)
const LOCAL_SOCK = path.join(LOCAL_DIR, 'daemon.sock');
try { privateDir(LOCAL_DIR); } catch (e) { console.error(`could not make ${LOCAL_DIR} private: ${e.message}`); } // (see server/shared.mjs)

// This process's own code (the modules it loaded as it started: server/shared.mjs among them, which says what
// a release is made of), and whether it has changed on disk since: then this client is older than its code,
// and what it does (an update, say) may no longer fit the rest. Its failures say so, and how to get out.
const OWN_FILES = [...['client.mjs', 'main.mjs', 'root.mjs', 'skills.mjs', 'run.mjs', 'release.mjs', 'targets.mjs', 'plugins.mjs', 'connections.mjs', 'ports.mjs', 'updates.mjs',
  'peers.mjs', 'settings.mjs', 'usage.mjs', 'convert.mjs', 'web.mjs'].map((f) => path.join(HERE, f)), path.join(SERVER_DIR, 'shared.mjs')];
const ownCode = () => OWN_FILES.map((f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } }).join('\0');
const OWN_AT_START = ownCode();
const withRestart = (msg) => (ownCode() === OWN_AT_START ? msg
  : `${msg}. This IroWell client is older than its code (it changed after the client started): restart the client (Ctrl+C where it runs, then node client/client.mjs), then update again`);

// --stop: connect without starting a daemon, ask it to shut down, wait until it has gone.
async function stopServer() {
  const where = host || 'this machine';
  const io = local ? net.connect(LOCAL_SOCK) : spawn('ssh', ['-T', ...SSH_OPTS, host, attachCmd(' --no-start')], { stdio: ['pipe', 'pipe', 'inherit'] });
  const gone = new Promise((resolve) => io.on('close', resolve)); // (ssh: its exit code, once the daemon's last line has been read)
  const { reply } = await askDaemon(io, { type: 'shutdown' });
  const done = await gone;
  const closed = reply ? reply.data?.sessions ?? 0 : null;
  if (closed != null) console.log(`stopped the IroWell server on ${where}${closed ? ` (${closed} session${closed > 1 ? 's' : ''} closed; sending to one reattaches it)` : ''}`);
  else if (local || done === 3 || done === NOT_INSTALLED) console.log(`no IroWell server is running on ${where}`);
  else { console.error(`cannot reach ${where} (ssh exit ${done})`); process.exit(1); }
  process.exit(0);
}
if (argv.includes('--stop')) await stopServer();

await ensurePackages(HERE);

// The page's key: every request carries it. It is given to a browser only with the link this client prints (?t=…),
// which then keeps it in a cookie: any other user of this computer reaches 127.0.0.1 too, and the page itself used
// to hand it to them. Kept in the state dir (only this user reads it), so a client started again keeps it: a page
// left open, and its cookie, go on working.
const token = (() => {
  const f = path.join(LOCAL_DIR, 'client-token');
  try { const t = fs.readFileSync(f, 'utf8').trim(); if (/^[0-9a-f]{32}$/.test(t)) return t; } catch {}
  const t = randomBytes(16).toString('hex');
  try { fs.mkdirSync(LOCAL_DIR, { recursive: true }); fs.writeFileSync(f, t, { mode: 0o600 }); fs.chmodSync(f, 0o600); } catch (e) { console.error(`could not keep the page's key: ${e.message}`); }
  return t;
})();
// Whether `given` is that key: compared whole, in the same time wherever the two first differ.
const TOKEN = Buffer.from(token);
const isToken = (given) => { const g = Buffer.from(typeof given === 'string' ? given : ''); return g.length === TOKEN.length && timingSafeEqual(g, TOKEN); };

// ---- the parts: the connections first, as the others reach the daemons and the pages through them ----
const picker = createTargets({ dir: LOCAL_DIR });
const plugins = createPlugins({ dir: LOCAL_DIR, targets: picker.targets });
const conns = createConnections({ dir: LOCAL_DIR, sock: LOCAL_SOCK, serverDir: SERVER_DIR, attachCmd, targets: picker, shipCode: release.shipCode });
const ports = createPorts({ request: conns.request, tellStatus: conns.tellStatus });
const updates = createUpdates({ dir: LOCAL_DIR, stateDir: STATE_DIR, serverDir: SERVER_DIR, remoteNode, release, via: ports.via, conns, withRestart });
const peers = createPeers({ conns });
const settings = createSettings({ dir: LOCAL_DIR, conns });
const usage = createUsage({ dir: LOCAL_DIR, sock: LOCAL_SOCK, conns });
conns.setParts({ updates, ports, peers, usage, settings });
const videos = createConverter();

// ---- local HTTP: page, static assets, SSE stream, command POST ----
// Read on every request, so an updated page never pairs with a stale copy of index.html.
const html = () => fs.readFileSync(path.join(HERE, 'index.html'), 'utf8').replace('__TOKEN__', token);
const okHost = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
// A request is from this page, or from no page (a script, a test). The browser sends this page's cookie, the key,
// with a request any page on 127.0.0.1 makes (a server's port forwarded here, say: cookies don't tell ports apart),
// so one from another origin is refused. (A WebSocket is not held to the same-origin rule: its upgrade is checked too.)
const okOrigin = (o) => o == null || [...okHost].some((h) => o === `http://${h}`);
// The same of a request that carries no Origin (a GET for a script, a stylesheet or an image): the browser says where
// it comes from (Sec-Fetch-Site). Another site's page asking for a file of this one, to learn that IroWell runs here
// or to ride on the cookie, is refused; a link followed or an address typed (a navigation) comes in from anywhere,
// and what says nothing (a script, a test, a browser from before these headers) as before.
const okSite = (req) => { const site = req.headers['sec-fetch-site']; return !site || site === 'same-origin' || site === 'none' || req.headers['sec-fetch-mode'] === 'navigate'; };
// What the page may load and run, whatever gets into it (a reply's Markdown goes through DOMPurify first: this is behind
// it): scripts only from here (none inline, no javascript: address), images only from here (render.js turns remote
// Markdown images into links; this backs it up), connections only to this client, the web fonts from Google. And no
// page may show it in a frame: another site could cover it with its own and get clicks on approvals.
const CSP = ["default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com", "img-src 'self' data: blob:", "media-src 'self' data: blob:",
  `connect-src 'self' ws://127.0.0.1:${port} ws://localhost:${port}`, "object-src 'none'", "frame-src 'none'", "base-uri 'none'",
  "form-action 'none'", "frame-ancestors 'none'"].join('; ');
const MAX_BODY = 48 << 20; // pasted images
const MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

const NO_TARGET = { type: 'transport', up: false, target: null, host: null, error: '', stale: '' };
// A page's event stream (server `id`, or none picked yet): the log, then what comes. `out` takes `data: …\n\n` frames:
// an SSE response, or a WebSocket's (below); `onClose(fn)` says what its end does.
function streamTo(out, id, onClose) {
  const c = id ? conns.connFor(id) : null;
  send(out, { type: 'reset' });
  if (!c) return send(out, NO_TARGET); // its picker connects, and the tab reopens the stream
  conns.sendLog(out, c);
  send(out, { type: 'partial', op: 'usageSync', sync: usage.syncNow() }); // (a round under way, or none: the page's sync bar)
  for (const m of peers.asking()) send(out, m); // (still waiting for the user)
  conns.watch(c, out, onClose);
}

const server = http.createServer((req, res) => {
  // Any web page can make the browser request this port: nothing a request carries may throw.
  try { handle(req, res); } catch (e) {
    console.error('request failed:', e.message);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
});

// The page's commands this client answers itself, not a daemon: (cmd, the tab's server) -> the data. Before any server is
// looked up (the picker's, the Plugins page's), and then those of the tab's server, (it, cmd) -> the data.
const OWN = new Map(Object.entries({
  targets: (cmd, tab) => picker.targets(tab), forgetTarget: (cmd, tab) => { picker.forgetTarget(String(cmd.target)); conns.forget(String(cmd.target)); return picker.targets(tab); },
  plugins: (cmd, tab) => plugins.listPlugins().filter((p) => showsOn(p.where, tab)), pluginPage: (cmd, tab) => plugins.pluginPage(tab),
  pluginSet: (cmd, tab) => { plugins.setPluginWhere(cmd); return plugins.pluginPage(tab); }, pluginOrder: (cmd, tab) => { plugins.setPluginOrder(cmd); return plugins.pluginPage(tab); },
  siteIcon: plugins.siteIcon, pluginFile: plugins.pluginFile, pluginData: plugins.pluginData,
  // (a save answers null to a page that sent no `base`, as before; with one, { version })
  pluginSave: (cmd) => (cmd.base != null ? plugins.savePluginData(cmd) : (plugins.savePluginData(cmd), null)),
  peerAllow: (cmd) => { peers.answer(cmd.id, cmd.allow); return null; },
  // (newTab: for a tab the picker opens on it; this tab's server, and the one picked last, stay)
  connect: (cmd) => { if (!cmd.newTab) conns.selectTarget(cmd.target); else if (!parseTarget(cmd.target)) throw new Error(`Not a server: ${cmd.target}`); else conns.idleCheck(conns.getConn(cmd.target)); return null; },
}));
const OWN_OF_SERVER = new Map(Object.entries({
  deploy: (c) => updates.deploy(c).then(() => null), start: (c) => { conns.start(c); return null; }, reconnect: (c) => { conns.reconnectNow(c); return null; },
  // The host's ports at localhost: this client's own doing, like deploy.
  portStatus: ports.portStatus, openPort: async (c, cmd) => (await ports.openPort(c, cmd.port, 'user', cmd.local)) ?? null, closePort: async (c, cmd) => (await ports.closePort(c, cmd.port)) ?? null,
}));
// The ones that answer an error with it.
const OWN_ANSWERS = new Set(['forgetTarget', 'pluginSet', 'pluginOrder', 'pluginFile', 'pluginData', 'pluginSave', 'connect', 'deploy', 'portStatus', 'openPort', 'closePort']);

const COOKIE = `iro_t_${port}`; // (a cookie of 127.0.0.1 is every port's: one each)
function handle(req, res) {
  if (!okHost.has(req.headers.host) || !okOrigin(req.headers.origin) || !okSite(req)) return res.writeHead(403).end(); // DNS-rebinding guard; another page's request
  const url = new URL(req.url, 'http://x');
  if (req.method === 'GET' && url.pathname === '/') {
    // (the key in the link, or in the cookie that link left: else no page, and so no key)
    const cookie = new RegExp(`(?:^|;\\s*)${COOKIE}=([0-9a-f]+)`).exec(req.headers.cookie || '')?.[1];
    const given = isToken(url.searchParams.get('t'));
    if (!given && !isToken(cookie)) {
      return res.writeHead(403, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        .end(`<!doctype html><meta charset="utf-8"><title>IroWell</title><body style="font:15px/1.5 system-ui;margin:15vh auto;max-width:520px;color:#2b2926">`
          + `<p>Open IroWell with the link its client printed in the terminal (<code>http://127.0.0.1:${port}/?t=…</code>): it carries the page's key. This browser remembers it after that.</p>`);
    }
    return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
      'content-security-policy': CSP, 'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
      ...(given ? { 'set-cookie': `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000` } : {}) }).end(html());
  }
  if (req.method === 'GET' && serveStatic(url.pathname, res, req)) return;
  if (req.method === 'GET' && url.pathname === '/events') {
    if (!isToken(url.searchParams.get('t'))) return res.writeHead(403).end();
    // The tab's server; a tab that has none yet starts on the one picked last.
    const id = url.searchParams.get('target') || conns.lastTarget();
    if (id && !conns.connFor(id)) return res.writeHead(400).end();
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    return streamTo(res, id, (fn) => req.on('close', fn));
  }
  // An image of a sent message (the event log names it by ref), as an image the page can load and cache.
  if (req.method === 'GET' && url.pathname === '/media') {
    if (!isToken(url.searchParams.get('t'))) return res.writeHead(403).end();
    const c = conns.get(url.searchParams.get('target') || conns.lastTarget());
    const ref = url.searchParams.get('ref') || '';
    const type = url.searchParams.get('type');
    if (!c?.pipe || !c.up || !/^[0-9a-f]{40}$/.test(ref) || !MEDIA_TYPES.has(type)) return res.writeHead(404).end();
    conns.request(c, { type: 'media', ref }).then((r) => {
      if (r.error != null || typeof r.data?.data !== 'string') return res.writeHead(404).end();
      const bytes = Buffer.from(r.data.data, 'base64');
      // (named by its content: the same ref is always the same image)
      res.writeHead(200, { 'content-type': type, 'content-length': bytes.length, 'cache-control': 'private, max-age=31536000, immutable' }).end(bytes);
    });
    return;
  }
  if (url.pathname === '/convert' || url.pathname === '/converted') {
    if (!isToken(req.headers['x-token'])) return res.writeHead(403).end();
    if (req.method === 'POST' && url.pathname === '/convert') return videos.convertVideo(req, res, url.searchParams.get('target') === 'webm' ? 'webm' : 'mp4');
    return videos.sendConverted(req, res, url.searchParams.get('id'));
  }
  if (req.method === 'POST' && url.pathname === '/cmd') {
    // Custom header => cross-site pages can't send this without a CORS preflight.
    if (!isToken(req.headers['x-token'])) return res.writeHead(403).end();
    let body = '';
    let size = 0, tooBig = false;
    req.setEncoding('utf8');
    req.on('data', (c) => {
      if (tooBig) return;
      size += c.length;
      if (size > MAX_BODY) { tooBig = true; body = ''; return; } // (the rest is read and dropped: see convertVideo, ./convert.mjs)
      body += c;
    });
    req.on('end', async () => {
      if (tooBig) return res.writeHead(413, { connection: 'close' }).end();
      let cmd;
      try { cmd = JSON.parse(body); } catch { return res.writeHead(400).end(); }
      const json = (out) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out));
      // (one of OWN_ANSWERS answers what it throws; the others don't throw)
      const answer = async (fn) => {
        try { return json({ data: await fn() }); } catch (e) { if (!OWN_ANSWERS.has(cmd.type)) throw e; return json({ error: e.message, ...(e.conflict ? { conflict: e.conflict } : {}) }); }
      };
      // The tab's server: the picker marks it, the widgets and the Plugins page are its own.
      const tabServer = req.headers['x-target'] || conns.lastTarget();
      if (cmd?.type === 'testFire') { try { return json({ data: fireTimers(cmd.name) }); } catch (e) { return json({ error: e.message }); } } // (the tests: server/shared.mjs later)
      if (OWN.has(cmd?.type)) return answer(() => OWN.get(cmd.type)(cmd, tabServer));
      // The UI Skills page: this checkout's skills/ (a server gets them from here), and which servers run them.
      if (/^ui(Skill|Style)/.test(cmd?.type || '')) {
        try {
          if (cmd.type === 'uiSkillFile') return json({ data: skillFile(SKILLS_DIR, cmd) });
          if (cmd.type === 'uiStyleSave') await settings.saveStyle(cmd);
          else if (cmd.type === 'uiSkillSave') (cmd.name == null ? savePrompt : saveSkill)(SKILLS_DIR, cmd);
          else if (cmd.type === 'uiSkillNew') newSkill(SKILLS_DIR, cmd);
          else if (cmd.type !== 'uiSkills' && cmd.type !== 'uiStyleSave') return res.writeHead(400).end();
          // (asked again: the local daemon reads this skills/ itself, so an edit here is already its own)
          const live = conns.all().filter((c) => c.lastHello);
          await Promise.all(live.filter((c) => c.up).map(async (c) => {
            const r = await conns.request(c, { type: 'serverCode' }).catch(() => null);
            if (typeof r?.data === 'string') conns.setCode(c, r.data);
          }));
          // (uncommitted: the host runs the last commit, and the files here differ from it)
          const servers = live.map((c) => ({ id: c.id, host: c.local ? 'this machine' : c.host, current: !updates.stale(c), uncommitted: release.shipCode(c) !== release.localCode(), style: c.up ? settings.styleOf(c) || 'ok' : 'away' }));
          const style = settings.style();
          return json({ data: { ...listSkills(SKILLS_DIR), style, servers } });
        } catch (e) { return json({ error: e.message }); }
      }
      // The tab's server (x-target); without one (scripts, tests), the one picked last.
      const id = req.headers['x-target'] || conns.lastTarget();
      const c = id ? conns.connFor(id) : null;
      if (id && !c) return res.writeHead(400).end();
      if (c && OWN_OF_SERVER.has(cmd?.type)) return answer(() => OWN_OF_SERVER.get(cmd.type)(c, cmd));
      // What the work cost is added up here, over every machine, of any account (an older daemon answers for itself).
      // (noPrice: the models whose work has no price, so not in the $)
      if (c?.up && cmd?.type === 'usageCost') { const data = await usage.costFor(c, cmd).catch(() => null); if (data || cmd.cached) return json({ data, ...(data ? { noPrice: usage.noPriceFor(cmd.engine) } : {}) }); }
      // And so is the plan usage: one history, one estimate and one level per account, whichever machine the page is on.
      if (c?.up && ['usageHistory', 'usageForecast', 'limits'].includes(cmd?.type)) { const data = await usage.usageFor(c, cmd).catch(() => undefined); if (data !== undefined) return json({ data }); }
      // A query the page makes by itself (x-quiet) is told at once: held, a handful of them took every connection the browser
      // keeps to this client (six), and Reconnect now waited behind them. The page asks again once it is connected.
      if (c && !c.up && req.headers['x-quiet']) return json({ error: 'Not connected to the server right now.' });
      // Reconnecting (e.g. the daemon was just updated): wait a little rather than fail the command.
      for (let i = 0; i < 50 && c && !c.gone && !c.stopped && (!c.pipe || !c.up); i++) await new Promise((r) => setTimeout(r, 200));
      if (!c?.pipe || !c.up) return res.writeHead(503).end('not connected');
      if (!c.forwarded.has(cmd?.type)) { // (checked against the daemon it goes to)
        // A command this client doesn't know may be one of a page newer than it: its code was edited after it
        // started. The page says how to get out of that, not "400".
        if (ownCode() !== OWN_AT_START) return json({ error: `This IroWell client is older than its page (its code changed after it started): restart the client (Ctrl+C where it runs, then node client/client.mjs), then reload the page` });
        return res.writeHead(400).end();
      }
      const r = await conns.request(c, cmd);
      if (r.error == null && ['slackSet', 'slackClear'].includes(cmd.type)) await settings.slackFrom(c, cmd).catch((e) => console.error('Slack settings:', e.message)); // (before the answer: the page reads them again)
      json(r.error != null ? { error: r.error } : { data: r.data });
    });
    return;
  }
  res.writeHead(404).end();
}

// The page's stream, as the page opens it: over a WebSocket (/ws, the same as /events otherwise). A browser keeps at
// most six HTTP connections to one host, and an event stream holds one for good: with six tabs open, no command got
// through. A WebSocket doesn't count there. A refusal closes it with 4403 (an old token: the client restarted) or
// 4400 (a server this client doesn't know).
server.on('upgrade', (req, socket) => {
  socket.on('error', () => {});
  try {
    const url = new URL(req.url, 'http://x');
    const key = req.headers['sec-websocket-key'];
    if (!okHost.has(req.headers.host) || !okOrigin(req.headers.origin) || !okSite(req) || url.pathname !== '/ws' || !key || String(req.headers.upgrade).toLowerCase() !== 'websocket') return void socket.destroy();
    const { raw, close } = webSocket(socket, key); // (./web.mjs)
    if (!isToken(url.searchParams.get('t'))) return close(4403);
    const id = url.searchParams.get('target') || conns.lastTarget();
    if (id && !conns.connFor(id)) return close(4400);
    // Each message is a text frame of its JSON; one for every page comes as a frame made already (connections.mjs,
    // broadcast). `batch`: the page takes the log many events to a message (it says so: a page from before that,
    // left open while the client was restarted on newer code, goes on getting them one by one).
    streamTo({ json: (text) => raw(textFrame(text)), framed: raw, batch: url.searchParams.get('log') === 'parts' }, id, (fn) => socket.on('close', fn));
  } catch (e) {
    console.error('event stream failed:', e.message);
    socket.destroy();
  }
});

server.on('error', (e) => {
  console.error(e.code === 'EADDRINUSE' ? `port ${port} is in use; pick another with --port` : e.message);
  process.exit(1);
});
server.listen(port, '127.0.0.1', () => {
  console.log(`IroWell → http://127.0.0.1:${port}/?t=${token}  ${host ? `(ssh ${host})` : local ? '(this machine)' : '(pick a server in the page)'}`);
  if (host || local) { try { conns.selectTarget(local ? 'local' : `ssh:${host}`); } catch (e) { console.error(e.message); } }
});