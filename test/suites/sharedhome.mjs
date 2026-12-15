// Machines that share a home over the network (client/root.mjs): each has a folder of its own in ~/.iro-coding/hosts.
// First which folder it is, for each case, as the host's sh finds it (`uname` and `stat` are stubs), and the state from
// before hosts/ moving into its machine's; then one machine for real, installed, updated and stopped beside another's.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { CLIENT, REPO, check, finish, until } from '../lib.mjs';
import { onHost } from '../../client/root.mjs';
import { updateRig } from './_update.mjs';

const tmp = fs.mkdtempSync('/tmp/irosh-'); // (short: the sockets are three folders deep in a home here)
const stub = (dir, name, says) => fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${says}\n`, { mode: 0o755 });
const sharedBy = (dir, name, fsType = 'nfs') => { stub(dir, 'uname', `echo ${name}`); stub(dir, 'stat', `echo ${fsType}`); };

// ---- which folder ----
const shells = ['/bin/sh', '/bin/dash', '/bin/bash'].filter((f) => fs.existsSync(f));
let n = 0;
for (const sh of shells) {
  const at = (files, name, fsType) => {
    const home = path.join(tmp, `h${++n}`), bin = path.join(tmp, `b${n}`), dir = path.join(home, '.iro-coding');
    fs.mkdirSync(bin, { recursive: true });
    fs.mkdirSync(home);
    for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), text); }
    const ask = (who) => {
      sharedBy(bin, who, fsType);
      const r = spawnSync(sh, ['-c', onHost('printf %s "$IRO_ROOT"')], { env: { HOME: home, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8' });
      return r.status === 0 && !r.stderr ? path.relative(home, r.stdout) : `exit ${r.status}: ${r.stderr}`;
    };
    const read = (f) => { try { return fs.readFileSync(path.join(dir, f), 'utf8'); } catch { return null; } };
    const ls = (d = '') => { try { return fs.readdirSync(path.join(dir, d)).sort(); } catch { return []; } };
    return { dir, ask, read, ls, first: ask(name) };
  };
  const ROOT = '.iro-coding', by = path.basename(sh);
  const own = (name) => `${ROOT}/hosts/${name}`;
  let h = at({}, 'one');
  check(h.first === own('one') && h.ask('two') === own('two') && h.ask('one') === own('one') && !h.ls().length, `${by}: a shared home: each machine has its folder, whichever comes first (${h.first})`);
  h = at({ 'hosts/two/daemon.log': '' }, 'two', 'ext2/ext3');
  check(h.first === own('two') && h.ask('one') === ROOT, `${by}: a home on its own disk: ~/.iro-coding, whatever the machine is called (a folder of its own that is there is used)`);

  // ---- the state from before hosts/, in ~/.iro-coding itself ----
  const old = { 'attach.mjs': '// a', 'sessions.json': '["s"]', 'media/x.png': 'x', '.hidden': 'h', 'daemon.sock': '', machine: 'the-id', 'hosts/three/sessions.json': '["t"]' };
  const serving = (host) => ({ 'daemon.host': JSON.stringify({ host, pid: 42 }) + '\n' });
  const moved = (x, name) => x.ls().join() === 'hosts,machine' && x.ls(`hosts/${name}`).join() === '.hidden,attach.mjs,media,sessions.json' && x.read(`hosts/${name}/media/x.png`) === 'x' && x.read('hosts/three/sessions.json') === '["t"]';
  h = at({ ...old, ...serving('one') }, 'two');
  check(h.first === own('two') && h.read('sessions.json') === '["s"]' && h.read('host') === 'one\n', `${by}: another machine leaves it where it is, and notes whose it is`);
  fs.rmSync(path.join(h.dir, 'daemon.host')); // (its daemon has stopped)
  check(h.ask('two') === own('two') && h.read('sessions.json') === '["s"]' && h.ask('one') === own('one') && moved(h, 'one') && h.ask('two') === own('two'), `${by}: its own machine moves it into its folder, all but the home's id (${h.ls()})`);
  h = at(old, 'one');
  check(h.first === own('one') && moved(h, 'one'), `${by}: nobody's name on it: the first to come has it`);
  h = at({ ...old, ...serving('one'), 'daemon.lock': String(process.pid) }, 'one');
  check(h.first === ROOT && h.read('sessions.json') === '["s"]' && h.ask('two') === own('two'), `${by}: while its daemon runs from there, that machine goes on there`);
  fs.rmSync(path.join(h.dir, 'daemon.lock'));
  fs.mkdirSync(path.join(h.dir, 'releases', 'r1'), { recursive: true });
  fs.writeFileSync(path.join(h.dir, 'releases', 'r1', 'daemon.mjs'), 'console.log(1); setInterval(() => {}, 1000)');
  const d = spawn(process.execPath, [path.join(fs.realpathSync(h.dir), 'releases', 'r1', 'daemon.mjs')], { stdio: ['ignore', 'pipe', 'ignore'] });
  await once(d.stdout, 'data');
  check(h.ask('one') === ROOT, `${by}: …and while a daemon that hands over runs a release there`);
  d.kill();
  await once(d, 'exit');
  fs.rmSync(path.join(h.dir, 'releases'), { recursive: true });
  check(h.ask('one') === own('one') && moved(h, 'one'), `${by}: once it has gone, the state moves`);
  h = at({ ...old, host: 'one\n', 'hosts/.moving-one/media/x.png': 'x' }, 'two');
  fs.rmSync(path.join(h.dir, 'media'), { recursive: true });
  check(h.ask('one') === own('one') && moved(h, 'one'), `${by}: a move cut short is finished`);
}

// ---- one machine for real, beside another that still runs in ~/.iro-coding itself (one from before hosts/) ----
const home = path.join(tmp, 'home'), root = path.join(home, '.iro-coding');
const r = await updateRig('shb', { home, sub: 'hosts/two' });
try {
  sharedBy(r.BIN, 'two');
  const ID = '11111111-2222-4333-8444-555555555555';
  const before = { 'daemon.host': JSON.stringify({ host: 'one', pid: 42 }) + '\n', 'sessions.json': '["one-s"]', 'settings.json': '{"suggest":false}', 'attach.mjs': '// one\'s', machine: `${ID}\n` };
  for (const [f, text] of Object.entries(before)) fs.writeFileSync(path.join(root, f), text);
  await r.start(); // (installed by itself)
  await r.up.waitFor({ timeout: 30000 });
  check(r.one(r.pid()) && r.args(r.pid()).includes(r.current()) && fs.existsSync(path.join(r.RDIR, 'daemon.sock')), `it is installed and served in a folder of its own (${path.relative(fs.realpathSync(home), r.current())})`);
  const untouched = () => Object.entries(before).every(([f, text]) => fs.readFileSync(path.join(root, f), 'utf8') === text) && fs.readdirSync(root).sort().join() === [...Object.keys(before), 'host', 'hosts'].sort().join();
  check(untouched(), `what the other has there is as it was (${fs.readdirSync(root).join(', ')})`);
  check(!fs.existsSync(path.join(r.RDIR, 'machine')), 'its work is counted under the id of the home both read the transcripts of');

  r.newer();
  await r.prepared('an update');
  await r.update('an update');
  check(untouched(), 'and the update left that alone too');

  const stop = spawnSync(process.execPath, [CLIENT, '--host', 'shb', '--stop'], { env: r.env, encoding: 'utf8' });
  check(/stopped the IroWell server on shb/.test(stop.stdout) && await until(() => !r.pid(), 5000), '--stop stops its own daemon');
  // The other machine's next start, its daemon gone: its state is in its own folder, and so is what it installs.
  fs.rmSync(path.join(root, 'daemon.host'));
  sharedBy(r.BIN, 'one');
  r.client.kill('SIGTERM');
  fs.copyFileSync(path.join(REPO, 'server', 'attach.mjs'), path.join(root, 'attach.mjs')); // (with a release of its own)
  fs.mkdirSync(path.join(root, 'releases'));
  fs.cpSync(r.current(), path.join(root, 'releases', 'r1'), { recursive: true, verbatimSymlinks: true });
  fs.symlinkSync('releases/r1', path.join(root, 'current'));
  await r.start();
  await r.up.waitFor({ timeout: 30000 });
  const one = path.join(root, 'hosts', 'one');
  check(fs.readdirSync(root).sort().join() === 'hosts,machine' && fs.readFileSync(path.join(one, 'settings.json'), 'utf8') === before['settings.json'] && fs.existsSync(path.join(one, 'daemon.sock')) && r.args(execFileSync('pgrep', ['-f', `${fs.realpathSync(one)}/.*daemon[.]mjs`], { encoding: 'utf8' }).trim()).includes('/hosts/one/releases/r1/'),
    `a server from before hosts/, stopped and started: it runs from its own folder, with its state (${fs.readdirSync(one).join(', ')})`);
  execFileSync('pkill', ['-f', `${fs.realpathSync(one)}/.*daemon[.]mjs`]);
  check(!r.errors.length, `no page errors${r.errors.length ? `: ${r.errors.join(' | ')}` : ''}`);
} finally {
  await r.close();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
}
await finish();
