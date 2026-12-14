// Machines that share a home over the network (client/root.mjs): one of them has ~/.iro-coding, every other one a folder
// of its own in it. First which folder it is, for each case, as the host's sh finds it (`uname` and `stat` are stubs);
// then a second machine, installed, updated and stopped in its folder while the first one's daemon serves ~/.iro-coding.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { CLIENT, check, finish, until } from '../lib.mjs';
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
    const kept = () => { try { return fs.readFileSync(path.join(dir, 'host'), 'utf8').trim(); } catch { return ''; } };
    return { ask, kept, first: ask(name) };
  };
  const ROOT = '.iro-coding', by = path.basename(sh);
  const serving = (host) => ({ 'daemon.host': JSON.stringify({ host, pid: 42 }) + '\n' });
  let h = at({}, 'one');
  check(h.first === ROOT && h.kept() === 'one' && h.ask('two') === `${ROOT}/hosts/two` && h.ask('one') === ROOT, `${by}: a new shared home: ~/.iro-coding is the first machine's, the second has its own in it`);
  h = at(serving('one'), 'two');
  check(h.first === `${ROOT}/hosts/two` && h.kept() === 'one' && h.ask('one') === ROOT, `${by}: an install from before this stays with the machine whose daemon ran there`);
  h = at({ host: 'one\n', ...serving('two') }, 'two');
  check(h.first === `${ROOT}/hosts/two` && h.ask('one') === ROOT, `${by}: whose it is, once written, doesn't change with the daemon's whereabouts`);
  h = at({ host: '' }, 'one');
  check(h.first === ROOT, `${by}: a name that could not be written (a full disk): ~/.iro-coding`);
  h = at(serving('one'), 'two', 'apfs');
  check(h.first === ROOT && !h.kept(), `${by}: a home on its own disk: ~/.iro-coding, whatever the machine is called now`);
  h = at({ 'hosts/two/daemon.log': '' }, 'two', 'ext2/ext3');
  check(h.first === `${ROOT}/hosts/two`, `${by}: a folder of its own that is there is used on any disk`);
}

// ---- the second machine, for real: the first one's daemon says it serves ~/.iro-coding ----
const home = path.join(tmp, 'home'), root = path.join(home, '.iro-coding');
const r = await updateRig('shb', { home, sub: 'hosts/two' });
try {
  sharedBy(r.BIN, 'two');
  const ID = '11111111-2222-4333-8444-555555555555';
  const before = { 'daemon.host': JSON.stringify({ host: 'one', pid: 42 }) + '\n', 'sessions.json': '["one-s"]', 'settings.json': '{"suggest":false}', machine: `${ID}\n` };
  for (const [f, text] of Object.entries(before)) fs.writeFileSync(path.join(root, f), text);
  await r.start(); // (installed by itself)
  await r.up.waitFor({ timeout: 30000 });
  check(r.one(r.pid()) && r.args(r.pid()).includes(r.current()) && fs.existsSync(path.join(r.RDIR, 'daemon.sock')), `it is installed and served in a folder of its own (${path.relative(fs.realpathSync(home), r.current())})`);
  const untouched = () => Object.entries(before).every(([f, text]) => fs.readFileSync(path.join(root, f), 'utf8') === text) && fs.readdirSync(root).sort().join() === [...Object.keys(before), 'host', 'hosts'].sort().join();
  check(untouched(), `the first machine's folder is as it was (${fs.readdirSync(root).join(', ')})`);
  check(!fs.existsSync(path.join(r.RDIR, 'machine')), 'its work is counted under the id of the home both read the transcripts of');

  r.newer();
  await r.prepared('an update');
  await r.update('an update');
  check(untouched(), 'and the update left the first machine\'s folder alone too');

  const stop = spawnSync(process.execPath, [CLIENT, '--host', 'shb', '--stop'], { env: r.env, encoding: 'utf8' });
  check(/stopped the IroWell server on shb/.test(stop.stdout) && await until(() => !r.pid(), 5000), '--stop stops its own daemon');
  check(!r.errors.length, `no page errors${r.errors.length ? `: ${r.errors.join(' | ')}` : ''}`);
} finally {
  await r.close();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
}
await finish();
