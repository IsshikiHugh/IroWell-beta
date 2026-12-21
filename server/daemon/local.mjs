// ---- local machines (config.json; client.mjs --local writes these defaults, a host has none) ----
// A laptop sleeps, shuts down daily and has little memory to spare:
//   detachIdleMinutes: 60   a session quiet for that long is detached (its CLI, ~400 MB, exits;
//                           sending a message reattaches it); 0 = never
//   keepAwake: true         macOS: no idle sleep while a session is busy (caffeinate -i; closing
//                           the lid still sleeps)
// Read on every use, so an edit applies without a restart.
// This owns the last good config.json and the caffeinate process. Given: liveOwn() (the live sessions of this daemon),
// quiet(s) and busy(s) (whether anything of a session goes on), btwBusy(), forwarded(cid) (forward mode), close (the
// core's command) and retiring().
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { log, nativeOf } from './util.mjs';
import { every } from '../shared.mjs';

export function createLocal({ DIR, liveOwn, quiet, busy, btwBusy, forwarded, close, retiring }) {
  const CONFIG_FILE = path.join(DIR, 'config.json');
  // A file that is there but doesn't parse (a stray comma, a save half done) keeps the last good settings.
  let goodConfig = null, badConfig = '';
  function config() {
    let own = {};
    try {
      own = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
      if (!own || typeof own !== 'object' || Array.isArray(own)) throw new Error('not an object');
      goodConfig = own; badConfig = '';
    } catch (e) {
      if (e.code !== 'ENOENT') {
        if (badConfig !== e.message) log(`cannot read ${CONFIG_FILE} (${e.message}): using ${goodConfig ? 'the last good settings' : 'the defaults'}`);
        badConfig = e.message;
        own = goodConfig || {};
      }
    }
    return { detachIdleMinutes: 0, keepAwake: false, ...own };
  }
  every('idleCheck', 10e3, () => { // (the tests: fire('idleCheck'))
    const min = Number(config().detachIdleMinutes) || 0;
    if (min <= 0 || retiring()) return;
    for (const s of liveOwn()) {
      if (!quiet(s) || Date.now() - Math.max(s.lastMsgAt || 0, s.created) < min * 60e3) continue;
      // Not one forwarded to Slack (an answer there may be hours off).
      if (forwarded(nativeOf(s))) continue;
      log(`[${s.id}] quiet for ${min} min: detached`);
      Promise.resolve(close(null, { sid: s.id })).catch((e) => log(`[${s.id}] idle detach failed`, e));
    }
  });
  let awake = null; // the caffeinate process while one is wanted
  setInterval(() => {
    const want = process.platform === 'darwin' && !!config().keepAwake && (liveOwn().some(busy) || btwBusy());
    if (want && !awake) {
      const p = spawn('caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' }); // -w: it ends with this daemon
      p.on('error', () => {});
      p.on('exit', () => { if (awake === p) awake = null; });
      awake = p;
    } else if (!want && awake) {
      awake.kill();
      awake = null;
    }
  }, Number(process.env.IRO_AWAKE_CHECK_MS) || 5000); // (tests look more often)
}
