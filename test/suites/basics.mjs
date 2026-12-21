// No browser: every source file parses, the client's HTTP guards, what a session on this machine is told about
// remote ports, and a blank session (the model list, Claude Code's own system prompt).
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { REPO, PORT, check, finish, startClient, daemonAsk, fireClient } from '../lib.mjs';
import { work } from './_qa.mjs';

// ---- syntax of every source file (checked a few at a time) ----
{
  const ls = (dir, test) => fs.readdirSync(path.join(REPO, dir), { withFileTypes: true }).filter(test).map((e) => `${dir}/${e.name}`);
  const sources = [
    ...['server', 'client', 'skills'].flatMap((d) => ls(d, (e) => e.isFile() && e.name.endsWith('.mjs'))),
    ...ls('skills', (e) => e.isDirectory()).flatMap((d) => ls(d, (e) => e.isFile() && e.name.endsWith('.mjs'))),
    ...ls('client/ui', (e) => e.name.endsWith('.js')),
    ...ls('plugins', (e) => e.isDirectory() && fs.existsSync(path.join(REPO, 'plugins', e.name, 'ui.js'))).map((d) => `${d}/ui.js`),
    'test/fakeslack.mjs',
  ];
  const run = promisify(execFile), todo = [...sources], bad = [];
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let f; (f = todo.shift());) await run(process.execPath, ['--check', path.join(REPO, f)]).catch((e) => bad.push(`${f}: ${e.stderr}`));
  }));
  check(sources.length > 30 && !bad.length, `syntax of ${sources.length} source files${bad.length ? ':\n' + bad.join('\n') : ''}`);
}

// ---- the client's HTTP side ----
const WORK = work('basics-work');
const { client, req, cmd, token } = await startClient(PORT);
const post = (body, headers = { 'x-token': token }) => req('POST', '/cmd', { headers, body: JSON.stringify(body) });
check((await post({}, {})).status === 403, 'POST without token → 403');
check((await req('GET', '/', { host: 'evil.com:' + PORT })).status === 403, 'foreign Host header → 403');
check((await post({ type: 'sync' })).status === 400, 'internal commands are not exposed');
check((await Promise.all(['adopt', 'retire', 'toString'].map((type) => post({ type })))).every((r) => r.status === 400),
  'nor the ones between daemons, nor names that are not commands');
{
  const csp = (await req('GET', `/?t=${token}`)).headers['content-security-policy'] || '';
  check(/img-src 'self' data: blob:/.test(csp), 'the page may load images only from itself');
  check(/script-src 'self'(;|$)/.test(csp) && /default-src 'self'(;|$)/.test(csp) && /object-src 'none'/.test(csp) && /base-uri 'none'/.test(csp) && new RegExp(`connect-src 'self' ws://127\\.0\\.0\\.1:${PORT} `).test(csp),
    `run scripts only from itself (none inline), and connect only to this client (${csp})`);
}
// Another site's page asking for a file of this one (the browser says so: Sec-Fetch-Site) gets nothing; this page's own
// requests, a link followed from anywhere, and what says nothing (a script) do.
{
  const from = (site, mode, p = '/ui/app.js') => req('GET', p, { headers: { 'sec-fetch-site': site, 'sec-fetch-mode': mode } }).then((r) => r.status);
  check(await from('cross-site', 'no-cors') === 403 && await from('same-site', 'no-cors') === 403 && await from('cross-site', 'no-cors', '/vendor/katex/katex.min.css') === 403,
    'a file asked for by another site\'s page (another port of 127.0.0.1 too) → 403');
  check(await from('same-origin', 'cors') === 200 && (await req('GET', '/ui/app.js')).status === 200 && await from('cross-site', 'navigate', `/?t=${token}`) === 200 && await from('none', 'navigate', `/?t=${token}`) === 200,
    'the page\'s own requests, a script\'s, and a link followed from another site are served');
  const file = await req('GET', '/ui/app.js');
  check(file.headers['cross-origin-resource-policy'] === 'same-origin' && file.headers['x-content-type-options'] === 'nosniff', 'its files say they are for this page only');
}
// The event stream's socket takes a ping or a close from the page and nothing long: a frame said to be huge drops the
// connection (its bytes were gathered in memory), with the key or without it.
{
  // (`linger`: the client's grace for a closed one's other end, 3 s, run at once once it is closed: client/web.mjs)
  const big = (key, linger) => new Promise((resolve) => {
    const c = net.connect({ port: PORT, host: '127.0.0.1', allowHalfOpen: true });
    let sent = 0, got = '';
    const end = (dropped) => { clearInterval(more); c.destroy(); resolve({ dropped, sent, got }); };
    c.on('error', () => end(true));
    c.on('close', () => end(true));
    setTimeout(() => end(false), 8000);
    let more; // (this end stays open: only a write tells it the other has gone. From the 101 on: before it, an x would be read as a frame's head)
    c.write(`GET /ws?t=${key} HTTP/1.1\r\nHost: 127.0.0.1:${PORT}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    c.once('data', async (d) => { // (the 101: frames from here)
      got = String(d).split('\r\n')[0];
      more = setInterval(() => c.write('x'), 20);
      if (linger) fireClient(PORT, 'wsLinger');
      const head = Buffer.alloc(10); head[0] = 0x82; head[1] = 127; head.writeBigUInt64BE(1n << 40n, 2);
      c.write(head);
      const chunk = Buffer.alloc(1 << 20, 1);
      for (; sent < 32 && !c.destroyed; sent++) if (!c.write(chunk)) await new Promise((r) => { c.once('drain', r); c.once('close', r); });
    });
  });
  const keyed = await big(token), refused = await big('0'.repeat(32), true);
  check(/ 101 /.test(keyed.got) && keyed.dropped && keyed.sent < 32, `a page's frame of 2^40 bytes: the connection is dropped, not read (${JSON.stringify(keyed)})`);
  check(refused.dropped, `and one refused for its key is let go of though the other end stays open (${JSON.stringify(refused)})`);
}
// The page (and the key in it) only with the key: from the link the client prints, or the cookie that link leaves.
{
  const bare = await req('GET', '/'), keyed = await req('GET', `/?t=${token}`);
  const cookie = String(keyed.headers['set-cookie'] || '').split(';')[0];
  check(bare.status === 403 && !bare.body.includes(token), 'the bare address gives no page, and no key');
  check(keyed.status === 200 && /HttpOnly/.test(String(keyed.headers['set-cookie'])) && (await req('GET', '/', { headers: { cookie } })).status === 200, 'the printed link gives the page and a cookie, which then opens it alone');
  check((await req('GET', '/?t=0123456789abcdef0123456789abcdef')).status === 403, 'a wrong key: no page');
}
check(/empty/.test((await cmd({ type: 'new', cwd: WORK, text: '  ' })).error || ''), 'empty first message is rejected');
check(/Not a directory/.test((await cmd({ type: 'new', cwd: '/no/such/dir', text: 'x' })).error || ''), 'missing directory is rejected');
{
  const r = await post({ type: 'nonsense' });
  check(r.status === 400 || /doesn't know/.test(r.body), 'unknown commands are refused');
}
check(Array.isArray((await cmd({ type: 'history' })).data?.data), 'history lists sessions');

// This machine is no remote server (suites/ports.mjs has one): a session is told nothing about ssh, the remote
// skill's script says there is nothing to forward, and the client forwards nothing.
{
  const prompt = (await daemonAsk(process.env.IRO_DIR, { type: 'uiPrompt' }))?.data; // (the daemon's own: the client doesn't pass it on)
  check(prompt?.includes('# IroWell UI') && !/Remote machine|\{\{/.test(prompt), 'on this machine a session\'s system prompt has the UI part and nothing about a remote machine');
  let out = '';
  try { out = execFileSync(process.execPath, [path.join(REPO, 'skills', 'remote', 'port.mjs'), '5173'], { stdio: 'pipe' }).toString(); } catch (e) { out = String(e.stdout) + String(e.stderr); }
  check(/^5173 -> http:\/\/localhost:5173\/ +\(the user is on this machine/.test(out), `the remote skill's script says there is nothing to forward here (${out.trim()})`);
  check(/this machine/.test((await cmd({ type: 'openPort', port: 5173 })).error || ''), 'and the client forwards no port of this machine');
}

// ---- a blank session ----
// Before any session runs, the model list comes from a CLI started only to ask (a new session's draft names its model).
{
  const got = (await cmd({ type: 'engine', engine: 'claude', op: 'models' })).data || {}, list = got.models || [];
  // ("Default" is the same model as Opus there: listed once, as Opus, the default)
  check(list.some((m) => m.id === 'sonnet') && got.default === 'opus' && !list.some((m) => m.id === 'default'), `the model list is there with no session running (${list.map((m) => m.id)}, default ${got.default})`);
}
const sid = (await cmd({ type: 'new', cwd: WORK, blank: true })).data?.sid;
check(!!sid, 'blank session starts');
// The same harness as the terminal's `claude`: Claude Code's own system prompt (the SDK's default replaces it
// with an empty one; the fake reports what it was given).
{
  const sys = (await cmd({ type: 'context', sid })).data?.parts?.find((c) => c.label === 'System prompt')?.tokens || 0;
  check(sys > 500, `Claude Code's system prompt is in the context (${sys} tokens)`);
}

// ---- Claude's MCP servers: added and removed by `claude mcp`, switched and reconnected by the session of the folder or a
// CLI started for it, signed in to by `claude mcp login` (the stand-in keeps them in .claude.json, as Claude Code does) ----
{
  const engine = (op, args) => cmd({ type: 'engine', engine: 'claude', op, args });
  const said = () => fs.readFileSync(path.join(process.env.CLAUDE_CONFIG_DIR, 'mcp-commands.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l).argv);
  const find = async (cwd, name) => (await engine('mcp', { cwd })).data?.servers.find((x) => x.name === name);
  const OTHER = work('basics-mcp'); // (no session runs there: a CLI is started for each change)
  const docs = { command: 'npx', args: ['-y', 'docs server'], env: { TOKEN: 'x' } };
  await engine('mcpSave', { name: 'docs', cwd: OTHER, config: docs });
  check(JSON.stringify(said().at(-1)) === JSON.stringify(['add-json', '--scope', 'user', 'docs', JSON.stringify({ type: 'stdio', ...docs })]), `a server is added to the user's configuration by claude mcp add-json (${JSON.stringify(said().at(-1))})`);
  let x = await find(OTHER, 'docs');
  check(x?.state === 'connected' && x.from === 'user', `and is in the list at once (${JSON.stringify(x)})`);
  await engine('mcpSave', { name: 'docs', cwd: OTHER, config: { ...docs, args: ['docs'] } });
  check(said().slice(-3).map((a) => a[0]).join() === 'add-json,remove,add-json' && (await find(OTHER, 'docs')) && true, 'one of that name is replaced');
  await engine('mcpSwitch', { name: 'docs', on: false, cwd: OTHER });
  check((await find(OTHER, 'docs'))?.state === 'off' && (await find(WORK, 'docs'))?.state === 'connected', 'switched off in a folder no session runs in, by a CLI started there: off there alone');
  const reconnect = await engine('mcpReconnect', { name: 'docs', cwd: OTHER });
  check(/is disabled/.test(reconnect.error || ''), `what Claude Code says to a reconnect is the error (${reconnect.error})`);
  await engine('mcpSwitch', { name: 'docs', on: true, cwd: OTHER });
  check((await find(OTHER, 'docs'))?.state === 'connected', 'and switched on again');
  await engine('mcpSwitch', { name: 'docs', on: false, cwd: WORK });
  check((await find(WORK, 'docs'))?.state === 'off', 'switched off by the session that runs in the folder');
  await engine('mcpSwitch', { name: 'docs', on: true, cwd: WORK });
  check(!(await engine('mcpReconnect', { name: 'docs', cwd: WORK })).error, 'and reconnected by it');

  await engine('mcpSave', { name: 'tickets', cwd: OTHER, config: { url: 'https://mcp.example.com/mcp', headers: { 'X-Team': 'a' } } });
  check(said().at(-1)[4] === JSON.stringify({ type: 'http', url: 'https://mcp.example.com/mcp', headers: { 'X-Team': 'a' } }) && (await find(OTHER, 'tickets'))?.state === 'signin', 'one at an address is added, and needs signing in');
  const login = await engine('mcpLogin', { name: 'tickets', cwd: OTHER });
  check(/^https:\/\/example\.com\/authorize\?server=tickets/.test(login.data?.open || '') && said().at(-1).join() === 'login,tickets', `signing in gives the page claude mcp login opens (${login.data?.open || login.error})`);
  fs.writeFileSync(path.join(process.env.CLAUDE_CONFIG_DIR, 'mcp-signed-in-tickets'), ''); // (the user done in the browser: test/fakeclaude)
  let signedIn = false;
  for (let i = 0; i < 200 && !signedIn; i++) { await new Promise((r) => setTimeout(r, 20)); signedIn = (await find(OTHER, 'tickets'))?.state === 'connected'; }
  check(signedIn, 'and once it is done the server is connected');
  check(/No MCP server/.test((await engine('mcpLogin', { name: 'nobody', cwd: OTHER })).error || ''), 'signing in to one it doesn’t have says so');

  for (const name of ['docs', 'tickets']) await engine('mcpRemove', { name, cwd: OTHER });
  check(said().slice(-2).map((a) => a.join(' ')).join() === 'remove --scope user docs,remove --scope user tickets' && !(await find(OTHER, 'docs')) && !(await find(OTHER, 'tickets')),
    'removed from the configuration each is in');
}

client.kill('SIGTERM');
await finish();
