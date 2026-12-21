// Installing IroWell on a host and updating a server: from the page's button, and on their own (an install on a host
// without IroWell; an update prepared ahead, which one click then switches to). Owns each connection's update: what is
// prepared, the switch under way and its error. Given the local daemon's folder and the name of the state folder,
// server/, the node a host runs (--remote-node), what a release is (./release.mjs), the short commands' way in to a
// host (via: ./ports.mjs), the connections (./connections.mjs) and withRestart (an error worded for a client older
// than its code: main.mjs).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { onHost, shq } from './root.mjs';
import { SSH_OPTS, run, tarTo, waitFor } from './run.mjs';
import { later } from '../server/shared.mjs';

export function createUpdates({ dir: LOCAL_DIR, stateDir: STATE_DIR, serverDir: SERVER_DIR, remoteNode, release, via: viaForwards, conns, withRestart }) {
  const { shipCode } = release;
  const { request } = conns;
  // Each connection's update.
  const updates = new WeakMap();
  const state = (c) => updates.get(c) || updates.set(c, {
    installed: true, // false once the host turned out to have no IroWell
    autoInstalled: false, // the first install happens on its own; a failed one waits for the button
    deploying: false, deployError: '', steps: null, step: '', // (steps: of a switch under way, see deploy)
    ready: null, preparing: null, prepareError: '', tried: { code: '', runtimes: '' }, failures: 0, retryMark: null, // an update installed ahead (see prepare)
  }).get(c);
  const stale = (c) => !!c.lastHello && c.lastHello.code !== shipCode(c); // the server runs other daemon code than an update would install
  const newerOut = (c) => Object.values(c.runtimes || {}).filter((r) => r?.newer);
  const runtimeBehind = (c) => newerOut(c).length > 0;
  const whatsOut = (c) => newerOut(c).map((r) => `${r.name} ${r.newer}`).join(', ');
  const why = (c) => !c.up ? '' : stale(c) ? (c.local ? 'The local daemon runs older code than this checkout.' : 'The server runs an older IroWell than this client.')
    : runtimeBehind(c) ? newerOut(c).map((r) => `${r.name} ${r.newer} is out (the server runs ${r.version || 'an older one'}).`).join(' ') : '';
  // ---- install and update the server: from the UI's button, and on its own on a host without IroWell ----
  // Updates never interrupt a session. `install` copies server/ to a new release folder on the host
  // (~/.iro-coding/releases/r<time>) and installs its packages there; the running daemon, and
  // ~/.iro-coding/current (the release a daemon started after a reboot runs), stay as they are.
  // `switchOver` then asks the running daemon to retire: once the new release's engines are known to
  // run, it starts that release, which makes itself current and takes each session over as soon as that
  // session is quiet (server/daemon.mjs, "rolling updates"). On this machine the daemon restarts from this
  // checkout the same way, after the newest engine packages are installed into it.
  async function install(c) {
    const { host } = c, opts = [...SSH_OPTS, ...viaForwards(c)];
    const rel = `r${Date.now()}`;
    const dir = `releases/${rel}`; // (in the host's IroWell folder)
    // A full disk says so: its error is one line of many, and not always the last.
    const why = (e) => {
      const l = String(e.output || '').split('\n').find((x) => /Disk quota exceeded|No space left on device|EDQUOT|ENOSPC/.test(x));
      return l ? new Error(`the disk is full on ${host} (${/quota|EDQUOT/i.test(l) ? 'Disk quota exceeded' : 'No space left on device'}): an update needs about 350 MB free in ~/${STATE_DIR}`) : e;
    };
    // The release's files are put together in a scratch folder (skills/ under that name, wherever
    // SKILLS_DIR is; no editor litter) and sent as one tar stream: from the last commit, or the files as
    // they are now (see shipHead, ./release.mjs).
    const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'iro-release-'));
    try {
      fs.chmodSync(stage, 0o755); // (the release folder gets its mode, less the umask it is unpacked under there: for this user only)
      release.writeTo(stage);
      await release.checkParses(stage);
      await tarTo(stage, [...opts, host], dir);
    } catch (e) {
      run('ssh', [...opts, host, onHost(`rm -rf "$IRO_ROOT/${dir}"`)]).catch(() => {}); // (install.sh removes it once it runs)
      throw why(e);
    } finally {
      fs.rmSync(stage, { recursive: true, force: true });
    }
    // Login shell so node/npm from the user's profile are on PATH; the script itself is plain sh.
    // IRO_NODE: the node that will run the daemon (--remote-node), which install.sh checks first.
    const out = await run('ssh', [...opts, host, onHost(`exec "$SHELL" -lc ${shq(`IRO_NODE=${remoteNode} sh "$IRO_ROOT/${dir}/install.sh"`)}`)]).catch((e) => { throw why(e); });
    return { rel, sdkError: sdkFetchError(c, out) };
  }
  // The npm packages that are engines' runtimes (Claude Code's: the Agent SDK), as this checkout's daemon lists them: an
  // update fetches their newest. (What runs them: the engines that are out in a newer version, else the packages.)
  async function enginePackages() {
    const out = await run(process.execPath, [path.join(SERVER_DIR, 'daemon.mjs'), '--engine-packages']);
    return out.split('\n').map((l) => l.trim()).filter((l) => /^(@[\w.-]+\/)?[\w.-]+$/.test(l));
  }
  const newestOf = (c, pkgs = []) => newerOut(c).map((r) => r.name).join(', ') || pkgs.join(', ') || 'engines';
  // install.sh goes on with the pinned engine packages when it can't fetch the newest; say why.
  const sdkFetchError = (c, out) => {
    const said = /could not fetch the newest engine packages \(([^)]*)\)/.exec(out);
    if (!said) return '';
    const why = out.split('\n').map((l) => l.trim()).filter((l) => /^npm (error|ERR!)/.test(l)).slice(0, 2).join(' ');
    return `could not fetch the newest ${newestOf(c)} (${said[1].trim()})${why ? ': ' + why : ''}`;
  };
  // This machine: the newest engine packages into server/node_modules (package.json and the lock file stay as
  // they are), when a newer engine is out.
  async function updateLocalPackages(c) {
    if (!runtimeBehind(c)) return '';
    // (--prefer-offline: `fetchLocalPackages` has downloaded them already, so this only unpacks them)
    try { await run('npm', ['install', '--no-save', '--no-audit', '--no-fund', '--prefer-offline', ...(await enginePackages()).map((p) => `${p}@latest`)], { cwd: SERVER_DIR }); return ''; }
    catch (e) { return `could not fetch the newest ${newestOf(c)}: ${e.message}`; }
  }
  // Ahead of the switch, the download only: the newest packages installed into a scratch folder, which leaves them
  // (and this platform's binaries, Claude Code's say) in npm's cache. Not into server/node_modules yet: the running
  // daemon starts its engines from there, with the older packages it has loaded. A failure here is not one: the
  // switch fetches them then, and says so if it can't.
  async function fetchLocalPackages(c) {
    const dir = path.join(LOCAL_DIR, 'sdk-fetch');
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'package.json'), '{ "private": true }\n');
      const pkgs = await enginePackages();
      if (pkgs.length) await run('npm', ['install', '--no-save', '--no-audit', '--no-fund', ...pkgs.map((p) => `${p}@latest`)], { cwd: dir });
    } catch (e) { console.error(`could not fetch the newest ${newestOf(c)} ahead: ${e.message}`); }
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // Done once this client talks to the new daemon: until then the button stays "Updating…" (a click would
  // only reach the retiring daemon), and a new daemon that never comes up is an error, not a quiet no-op.
  async function switchOver(c, rel) {
    // (the install can take minutes: a connection that dropped meanwhile gets a moment to come back)
    // (`early`: nothing was asked of the server yet, so the release prepared is still good for the next click)
    if (!await waitFor(() => c.up && c.lastHello, 15000)) throw Object.assign(new Error('Not connected to the server'), { early: true });
    if (rel && c.lastHello.release === rel) return; // nothing was running: attach just started this release
    const there = c.lastHello.dir;
    const daemon = c.local ? path.join(SERVER_DIR, 'daemon.mjs') : `${there}/releases/${rel}/daemon.mjs`;
    const was = c.lastHello.boot;
    step(c, 'start'); // ('connect' follows when the retiring daemon lets this connection go: down)
    const r = await request(c, { type: 'retire', daemon });
    if (r.error != null) throw new Error(r.error);
    // (given up on after a minute: a timer the tests run at once)
    let late = false;
    const limit = later('takeover', 60000, () => (late = true));
    const took = () => c.stopped || (c.up && c.lastHello?.boot !== was);
    await waitFor(() => late || took(), 61000);
    clearTimeout(limit);
    if (!took()) {
      throw new Error(`the new daemon did not take over (see ${c.local ? path.join(LOCAL_DIR, 'daemon.log') : `${there}/daemon.log on ${c.host}`}); the update is tried again shortly`);
    }
  }

  // ---- updates: prepared on their own, then one click (Reconnect) switches ----
  // When the server runs other code than this checkout, or a newer engine that comes in IroWell's packages is out
  // (Claude Code, in the Agent SDK), the new release is installed on the host by itself (once the files have stopped
  // changing for a moment), and the page offers Reconnect: only a click on it switches daemons (reloading the page
  // doesn't). On this machine the newest packages are only downloaded ahead (fetchLocalPackages): its daemon runs
  // server/ itself, and a package put into server/node_modules early would be the engine that the running daemon's
  // older one starts. Either way the daemon code must parse first. `tried`: what was prepared last. A failure
  // (preparing, or the switch) is tried again later, less and less often; a newest package the host can't fetch is not.
  const AUTO_MS = Number(process.env.IRO_AUTO_UPDATE_MS) || 3000;
  const ready = (c) => !!state(c).ready && state(c).ready.code === shipCode(c) && (stale(c) || runtimeBehind(c));
  // (IRO_UPDATE_RETRY_MS: the tests make it long, and run the retry's timer when they mean it to come)
  const RETRY_MS = Number(process.env.IRO_UPDATE_RETRY_MS) || AUTO_MS * 20;
  // A retry is due at its time (by the clock: a computer that slept past it has it due on waking), or once its timer has
  // run (the tests run it at once); that of a failure before is ignored.
  const failed = (c) => {
    const u = state(c), ms = Math.min(RETRY_MS * 2 ** u.failures++, 30 * 60e3), mark = u.retryMark = { at: Date.now() + ms };
    later('updateRetry', ms, () => { mark.at = 0; }).unref();
  };
  const retryDue = (c) => { const u = state(c); return u.failures > 0 && Date.now() >= u.retryMark.at; };
  async function prepare(c) {
    const u = state(c);
    const code = shipCode(c);
    u.tried = { code, runtimes: whatsOut(c) };
    if (c.local) {
      await release.checkParses(SERVER_DIR); // (a release from another host checks its own: install)
      // (the engines that install their own runtime: this checkout's version. One that can't is no failure of the update, as on
      // a host (install.sh): the others are ready all the same)
      await run(process.execPath, [path.join(SERVER_DIR, 'daemon.mjs'), '--prepare-engines']).catch((e) => console.error(e.message));
      if (runtimeBehind(c)) await fetchLocalPackages(c);
      u.ready = { code, rel: null }; u.failures = 0; u.deployError = '';
      return;
    }
    const old = u.ready?.rel;
    const { rel, sdkError } = await install(c);
    u.ready = { code, rel, sdkError };
    u.failures = 0; u.deployError = ''; // (from the switch that failed before)
    // (a release prepared earlier and never switched to: replaced by this one)
    if (old && old !== c.lastHello?.release) run('ssh', [...SSH_OPTS, ...viaForwards(c), c.host, onHost(`rm -rf "$IRO_ROOT/releases/${old}"`)]).catch(() => {});
  }
  // An error of an update (preparing it, or the switch) is over once the server runs what an update would bring
  // (the edit that would not parse was undone, a switch that seemed to fail took over after all): no more on show.
  function settled(c) {
    const u = state(c);
    if (u.deploying || u.preparing || !c.up || stale(c) || runtimeBehind(c) || !(u.deployError || u.prepareError)) return;
    if (/^(Updated|Installed), but /.test(u.deployError)) return; // (a note on an update that went through: it stays)
    u.deployError = ''; u.prepareError = ''; u.failures = 0;
    conns.tellStatus(c);
  }
  function autoPrepare(c) {
    const u = state(c);
    if (c.gone || u.preparing || u.deploying || c.stopped || !u.installed || !c.up) return;
    const code = shipCode(c);
    const again = retryDue(c);
    if (!(stale(c) && (code !== u.tried.code || again)) && !(runtimeBehind(c) && (whatsOut(c) !== u.tried.runtimes || again))) return;
    console.log(`preparing an update for ${c.host || 'the local daemon'}…`);
    u.prepareError = '';
    u.preparing = prepare(c)
      .then(() => console.log(`update ready for ${c.host || 'the local daemon'}: Reconnect in the UI switches to it`))
      .catch((e) => { failed(c); u.prepareError = withRestart(`Preparing the update failed: ${e.message}`); console.error(u.prepareError); })
      .finally(() => { u.preparing = null; conns.tellStatus(c); });
    conns.tellStatus(c);
  }
  let codeNow = null, headNow = null, codeAsking = false;
  setInterval(async () => {
    if (codeAsking) return;
    if (release.shipHead) {
      codeAsking = true;
      await release.readHead().catch(() => {}); // (one that fails is read again next time)
      codeAsking = false;
    }
    const head = release.head(), code = release.localCode(), committed = head?.code || head?.error;
    const changed = code !== codeNow || committed !== headNow;
    codeNow = code; headNow = committed;
    // The daemons are asked their fingerprint again first: the local one hashes skills/ as it is now, so an
    // edit there from outside the UI Skills page (which asks too) is already its own, not an outdated server.
    if (changed) {
      codeAsking = true;
      await Promise.all(conns.all().filter((c) => c.up && c.lastHello && c.forwarded.has('serverCode')).map(async (c) => {
        const hello = c.lastHello;
        const r = await request(c, { type: 'serverCode' }).catch(() => null);
        if (typeof r?.data === 'string' && c.lastHello === hello) conns.setCode(c, r.data); // (not one that reconnected meanwhile)
      }));
      codeAsking = false;
    }
    // An edit shows at once (the button, or its going); the release is prepared once the files keep still.
    for (const c of conns.all()) { settled(c); changed ? conns.tellStatus(c) : autoPrepare(c); }
  }, AUTO_MS).unref();

  // What Reconnect goes through, for the page's progress bar: the steps this switch has, and the one it is at.
  const STEPS = { install: 'Installing the new version', sdk: (c) => `Installing the newest ${newestOf(c)}`, start: 'Starting the new version', connect: 'Connecting to it' };
  const step = (c, name) => { const u = state(c); if (u.steps?.includes(name)) { u.step = name; conns.tellStatus(c); } };
  async function deploy(c) {
    const u = state(c);
    if (u.deploying) return;
    const fresh = !u.installed;
    u.deploying = true; u.deployError = ''; u.prepareError = '';
    u.steps = fresh ? null : [!ready(c) && !c.local && 'install', c.local && runtimeBehind(c) && 'sdk', 'start', 'connect'].filter(Boolean);
    u.step = u.steps?.[0];
    conns.tellStatus(c);
    console.log(`${fresh ? 'installing IroWell on' : 'updating'} ${c.host || 'the local daemon'}…`);
    let prepared = null;
    try {
      await u.preparing; // (it catches its own failure)
      // A stopped server is started first: preparing (over ssh) and the switch go through its connection.
      if (!fresh && c.stopped) {
        conns.start(c);
        if (!await waitFor(() => c.up && c.lastHello, 30000)) throw new Error('Not connected to the server');
      }
      if (!fresh && !ready(c)) await prepare(c);
      prepared = u.ready;
      u.ready = null; // (after a failed switch it is prepared again: the release may be what failed)
      step(c, 'sdk');
      const { rel = null, sdkError } = fresh ? await install(c) : c.local ? { sdkError: await updateLocalPackages(c) } : prepared;
      if (fresh) { // attach starts the new release
        u.installed = true;
        conns.connectFresh(c);
      } else await switchOver(c, rel);
      console.log(fresh ? `installed IroWell on ${c.host}` : `updated ${c.host || 'the local daemon'}: sessions move over as they go idle`);
      if (sdkError) { u.deployError = `${fresh ? 'Installed' : 'Updated'}, but ${sdkError}`; console.error(u.deployError); }
    } catch (e) {
      u.deployError = withRestart(`${fresh ? 'Install' : 'Update'} failed: ${e.message}`);
      // A switch that never reached the server (the connection was down) keeps what it had prepared: the next
      // click switches to it, instead of installing it all over again.
      if (e.early && prepared && !u.ready) u.ready = prepared;
      else if (!fresh) failed(c);
      console.error(u.deployError);
      throw e;
    } finally {
      u.deploying = false; u.steps = null;
      conns.tellStatus(c);
    }
  }

  // What the page's status of `c` says of its update (./connections.mjs, status).
  function view(c) {
    const u = state(c);
    return {
      error: u.deployError || u.prepareError,
      // ready: an update is prepared, and Reconnect (or reloading the page) switches to it; `stale` says why.
      // (not while the connection is down: a click then could only fail)
      // (not while the connection is down: a switch then failed and threw the release away. A server stopped is started by it)
      ready: !u.deploying && (c.up || c.stopped) && ready(c), stale: c.up && ready(c) ? why(c) : '',
      // An update that failed (preparing it, or the switch): the button stays, and a click tries it again.
      retry: !u.deploying && !u.preparing && !ready(c) && !!(u.deployError || u.prepareError) && u.installed && (stale(c) || runtimeBehind(c)),
      // The button in the UI for a host without IroWell: Install (an update needs none: see `ready`).
      deploy: u.installed ? 'update' : 'install', canDeploy: !u.installed, deploying: u.deploying,
      progress: u.deploying && u.steps ? { at: u.steps.indexOf(u.step) + 1, of: u.steps.length, text: typeof STEPS[u.step] === 'function' ? STEPS[u.step](c) : STEPS[u.step] } : null,
    };
  }
  return {
    stale, view, deploy,
    busy: (c) => !!(state(c).deploying || state(c).preparing), // (a connection no tab shows is kept meanwhile)
    deploying: (c) => state(c).deploying,
    // The connection found the host has no IroWell (false); the first time, IroWell is installed there by itself.
    setInstalled: (c, v) => { state(c).installed = v; },
    installOnce: (c) => { const u = state(c); if (!u.autoInstalled) { u.autoInstalled = true; deploy(c).catch(() => {}); } },
    // The connection went down: a switch that was starting the new daemon now connects to it.
    down: (c) => { const u = state(c); if (u.step === 'start') u.step = 'connect'; },
  };
}
