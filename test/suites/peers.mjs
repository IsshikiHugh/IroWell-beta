// A session on one server reads a session on another, through the client (skills/session-context/peers.mjs →
// this daemon → the client → the other server's daemon, whose reader reads the transcript there and reports).
// No model calls: the fake Claude plays the reader (peers.fake.mjs); the other server is a fake ssh host.
import { REPO, PORT, check, until, finish, startClient, eventStream, fakeHost, killDaemon, outDir, cleanEnv, daemonAsk } from '../lib.mjs';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';

// peerbox keeps its transcripts apart from this machine's: one session there, about ZEBRA.
const PEER_CC = path.join(outDir(), 'peerbox-claude');
fs.rmSync(PEER_CC, { recursive: true, force: true });
fs.mkdirSync(path.join(PEER_CC, 'projects', '-x-proj'), { recursive: true });
const SID = '4f1e9a2b-7c3d-4e8f-9a1b-2c3d4e5f6a7b';
fs.writeFileSync(path.join(PEER_CC, 'projects', '-x-proj', `${SID}.jsonl`), [
  { type: 'user', message: { role: 'user', content: 'Train the ZEBRA model' }, cwd: '/x/proj', timestamp: new Date(Date.now() - 600e3).toISOString(), sessionId: SID, entrypoint: 'cli', uuid: 'u1' },
  { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Final loss 0.0421' }] }, timestamp: new Date().toISOString(), uuid: 'a1', parentUuid: 'u1' },
].map((e) => JSON.stringify(e)).join('\n') + '\n');
const { dir: RDIR, env } = fakeHost('peerbox', { shellEnv: { CLAUDE_CONFIG_DIR: PEER_CC }, extra: { IRO_NO_USAGE_RECORD: '1' } });
const TOUCH = path.join(outDir(), 'peers-touched');
fs.rmSync(TOUCH, { force: true });
// A file on peerbox outside its transcripts: the reader may not read it (the brief comes from another server).
const OUTSIDE = path.join(outDir(), 'peers-outside.txt');
fs.writeFileSync(OUTSIDE, 'OUTSIDE-SECRET\n');

// The skill's script, run on this machine as a session's Bash would (the brief on stdin).
const script = (args, input = '') => new Promise((resolve) => {
  const p = spawn(process.execPath, [path.join(REPO, 'skills', 'session-context', 'peers.mjs'), ...args], { env: cleanEnv() });
  let out = '';
  p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (out += d));
  p.on('close', (code) => resolve({ code, out }));
  p.stdin.end(input);
});

const { client, token, cmd } = await startClient(PORT, { env: { ...env, IRO_PEER_DENIED_MS: '1500' } });
try {
  const st = eventStream(PORT, token);
  // The page is asked to allow each read (client/main.mjs, allowPeer): this answers the next one, as the user would.
  const asked = () => st.msgs.filter((m) => m.type === 'peerAllow');
  const answer = async (allow) => {
    const n = asked().length;
    await until(() => asked().length > n, 20000, 'the page is asked to allow the read');
    const m = asked().at(-1);
    await cmd({ type: 'peerAllow', id: m.id, allow });
    return m;
  };
  await until(() => st.up, 30000, 'this machine is connected');
  // ---- before the client is connected to peerbox ----
  const before = await script(['ask', 'peerbox'], 'Target: the ZEBRA session\n');
  check(before.code === 1 && /not connected to "peerbox"/.test(before.out), `a server the client is not connected to is named as such (${before.out.trim()})`);

  // a tab may only ask for a server the client was given: never one it was not
  const stray = await new Promise((resolve) => http.get({ host: '127.0.0.1', port: PORT, path: `/events?t=${token}&target=ssh:peerbox` }, (r) => { resolve(r.statusCode); r.resume(); }).on('error', () => resolve(0)));
  check(stray === 400, `a tab's ?server= of a host never picked does not make the client connect there (${stray})`);
  // the picker connects the client to it, and a tab on it holds it
  check((await cmd({ type: 'connect', target: 'ssh:peerbox' })).error == null, 'the picker connects to peerbox');
  let up = false;
  const peer = http.get({ host: '127.0.0.1', port: PORT, path: `/events?t=${token}&target=ssh:peerbox` }, (r) => r.on('data', (d) => { if (/"type":"transport","up":true/.test(String(d))) up = true; }));
  peer.on('error', () => {});
  await until(() => up, 30000, 'peerbox is connected');

  const list = await script([]);
  check(list.code === 0 && /^local +this server +\(the user's computer: /m.test(list.out) && /^peerbox +connected$/m.test(list.out), `the script lists the servers the client is connected to (${list.out.trim().replace(/\n/g, ' | ')})`);

  // ---- a session here asks for the ZEBRA session on peerbox ----
  // the user says no: nothing is read
  const no = answer(false);
  const denied = await script(['ask', 'peerbox'], 'Target: the ZEBRA session\nWhat to fetch: its final loss\n');
  const noAsk = await no;
  check(noAsk.from === 'local' && noAsk.to === 'peerbox' && /ZEBRA/.test(noAsk.brief), `the page is shown who asks, which server, and the brief (${JSON.stringify(noAsk).slice(0, 160)})`);
  check(denied.code === 1 && /did not allow reading sessions on peerbox/.test(denied.out), `a read the user does not allow is not made (${denied.out.trim()})`);
  const again = await script(['ask', 'peerbox'], 'Target: x\n');
  check(again.code === 1 && /did not allow the last read/.test(again.out), `and the next read from that server, at once, is not asked (${again.out.trim()})`);
  await new Promise((r) => setTimeout(r, 1600));
  // the user allows it
  const t0 = Date.now();
  const yes = answer(true);
  const r = await script(['ask', 'peerbox'], `Target: the ZEBRA session\nWhat to fetch: its final loss\nTouch: ${TOUCH}\nOutside: ${OUTSIDE}\n`);
  await yes;
  check(st.msgs.some((m) => m.type === 'peerAllowDone'), 'once answered, the other tabs are told (their dialogs close)');
  const out = r.out;
  check(r.code === 0 && out.startsWith(`Report from the reader on peerbox (${os.hostname()}):`), `the reader's report comes back (${Date.now() - t0} ms; ${out.slice(0, 200)})`);
  check(out.includes(`REPORT for a session on ${os.hostname()} (the user's computer)`), 'the reader is told which server asks');
  check(/list: #1 +USER: Train the ZEBRA model\n#1 +ASSISTANT: Final loss 0\.0421/.test(out), `it read peerbox's transcript with the reader, a quoted | and all (${/list: .*/.exec(out)?.[0]})`);
  check(/outside: Only the transcripts in .* are read here/.test(out) && !out.includes('OUTSIDE-SECRET'), `nor a file outside the transcripts (${/outside: .*/.exec(out)?.[0]})`);
  check(/redirect: Only the transcript reader runs here/.test(out) && /touch: Only the transcript reader runs here/.test(out) && !fs.existsSync(TOUCH),
    'it may not redirect the reader\'s output, nor run anything else: nothing was written');

  // ---- what cannot be asked ----
  const long = await script(['ask', 'peerbox'], 'Target: x\n' + 'y'.repeat(2000) + '\n');
  check(long.code === 1 && /keep it under 1500/.test(long.out) && asked().length === 2, `a brief longer than the user is shown is refused, before asking them (${long.out.trim().slice(0, 120)})`);
  // a server with no Claude sessions (Codex ones only): its reader works in an empty transcripts folder, never the home folder
  fs.renameSync(path.join(PEER_CC, 'projects'), path.join(PEER_CC, 'projects-away'));
  const nothing = answer(true);
  const noneThere = await script(['ask', 'peerbox'], 'Target: x\n');
  await nothing;
  const made = fs.existsSync(path.join(PEER_CC, 'projects'));
  fs.rmSync(path.join(PEER_CC, 'projects'), { recursive: true, force: true });
  fs.renameSync(path.join(PEER_CC, 'projects-away'), path.join(PEER_CC, 'projects'));
  check(made && noneThere.code === 0 && /REPORT for a session/.test(noneThere.out), `a server with no Claude sessions is still read, in a transcripts folder made for it (${noneThere.out.trim().slice(0, 120)})`);
  // a client from before the user was asked: the server reads nothing for it
  const old = await daemonAsk(RDIR, { type: 'sessionFetch', brief: 'Target: x', from: 'elsewhere' });
  check(/older than the server/.test(old?.error), `a client that does not ask the user first is refused (${old?.error})`);
  const self = await script(['ask', 'local'], 'Target: x\n');
  check(self.code === 1 && /is the server this session runs on/.test(self.out), `this server itself is read here, not through the client (${self.out.trim()})`);
  const none = await script(['ask', 'nosuch'], 'Target: x\n');
  check(none.code === 1 && /not connected to "nosuch" \(its other servers: peerbox\)/.test(none.out), `an unknown server is refused, with the ones there are (${none.out.trim()})`);
  const empty = await script(['ask', 'peerbox'], '  \n');
  check(empty.code === 1 && /brief is empty/.test(empty.out), `an empty brief is refused (${empty.out.trim()})`);

  // ---- no client: the script says so ----
  peer.destroy();
  st.req.destroy();
  client.kill();
  await until(async () => /No IroWell client/.test((await script(['ask', 'peerbox'], 'Target: x\n')).out), 15000, 'with no client connected the script says the other servers are out of reach');
} finally {
  client.kill();
  killDaemon(RDIR);
}
finish();
