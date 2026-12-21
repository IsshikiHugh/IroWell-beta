// Track transient systemd units started by sessions.
import path from "node:path";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import fs from "node:fs";
import { readJson, writeFileAtomic, readRange, later, every } from "../shared.mjs";
import os from "node:os";

export function createUnits(context) {
  const { liveCids, jobEnded, sendLeftBehind } = context;

  // ---- systemd units: what a session started with `systemd-run --user` ----
  // A unit runs under the user's systemd, in an environment of its own: it carries no session id, so procScan
  // can't tell whose it is (an agent starts long runs this way so they outlive the session's processes). Each
  // transient unit that runs is bound to a session once, and remembered in units/<invocation id>.json ({ unit,
  // cid, cmd, started, cwd }; a file each, so two daemons handing over never write over each other's): to the
  // session whose command started it (its output says "Running as unit: <it>", or the command names it with
  // systemd-run --unit), or, for one started before (another daemon, a terminal session), by the systemd-run
  // command that names it in a conversation's history, run within minutes before it started. A bound unit is one of
  // its session's background processes (the Tasks tab), and when it ends the session hears of it as of a background task
  // (jobEnded). Detaching or archiving the session stops it (stopUnitsOf); a session that ends otherwise (by itself,
  // the server stopped) leaves it running, in Left running.
  const UNITS_DIR = path.join(context.DIR, 'units');
  const execFileP = promisify(execFile);
  const SYSTEMD_ENV = { ...process.env, LC_ALL: 'C', SYSTEMD_COLORS: '0', SYSTEMD_PAGER: '', PAGER: 'cat' };
  const runSd = async (cmd, args, ms = 10000) => (await execFileP(cmd, args, { encoding: 'utf8', timeout: ms, maxBuffer: 64 << 20, env: SYSTEMD_ENV })).stdout;
  const unitName = (unit) => unit.replace(/\.service$/, '');
  const reEsc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // `unit` by its name as a word of `cmd` (exp1 is not in exp10)
  const wordIn = (cmd, unit) => new RegExp(`(?:^|[^\\w.@:-])${reEsc(unitName(unit))}(?:\\.service)?(?=$|[^\\w.@:-])`).test(cmd);
  // `cmd` starts it: systemd-run with --unit / -u naming it (in the same command of a line of them)
  const namesUnit = (cmd, unit) => new RegExp(`\\bsystemd-run\\b[^;&|\\n]*?(?:--unit(?:=|\\s+)|\\s-u\\s*)['"]?${reEsc(unitName(unit))}(?:\\.service)?['"]?(?=$|[\\s;&|)])`).test(cmd);
  // the units a systemd-run call's output says it started
  const startedUnits = (text) => [...String(text).matchAll(/Running as unit:? ([\w@:.\\-]+\.service)/g)].map((m) => m[1]);
  const unitFile = (inv) => path.join(UNITS_DIR, `${inv}.json`);
  let bound = {}; // inv -> entry: as units/ was at the last scan, with this daemon's own changes since
  function readUnits() {
    const all = {};
    let names = [];
    try { names = fs.readdirSync(UNITS_DIR); } catch {}
    for (const f of names) {
      if (!/^[0-9a-f]{32}\.json$/.test(f)) continue;
      const e = readJson(path.join(UNITS_DIR, f), null);
      if (e?.unit && e.cid) all[f.slice(0, -5)] = e;
    }
    return (bound = all);
  }
  function saveUnit(inv, entry) { // (null: forget it)
    if (!/^[0-9a-f]{32}$/.test(inv)) return;
    try {
      if (entry) { fs.mkdirSync(UNITS_DIR, { recursive: true }); writeFileAtomic(unitFile(inv), JSON.stringify(entry)); bound[inv] = entry; }
      else { fs.rmSync(unitFile(inv), { force: true }); delete bound[inv]; }
    } catch (e) { context.log('units:', e.message); }
  }
  // A systemd monotonic time (µs since boot) as a wall clock time (ms).
  const fromMono = (us) => Math.round(Date.now() - (os.uptime() * 1000 - Number(us) / 1000));
  // When a Bash call's window ends: its result, or (one run in the background, whose result comes at once) ten
  // minutes on; one that never got a result counts as over after ten minutes too.
  const callEnd = (c) => (c.bg || !c.t1 ? Math.min(Date.now(), c.t0 + 600e3) : c.t1);
  // How long after a Bash call's window a unit it started may show as started (IRO_UNIT_BIND_MS: shorter in the tests).
  const BIND_MS = Number(process.env.IRO_UNIT_BIND_MS) || 5000;

  let unitsOn = null, unitsAsked = 0; // whether the user's systemd answers (asked again every 10 minutes when not)
  let unitsFailing = false; // (systemctl failed last time: said once in the log, not every 10 s)
  let unitRuns = new Map(); // inv -> { unit, inv, pid, started, cmd, cwd }: the transient units that run (the last scan)
  const unitsLooked = new Set(); // invs not bound by a Bash call, looked for in the transcripts already
  let unitScanning = false, unitSearch = null;
  // The transient services that run: Map inv -> unit.
  async function listUnits() {
    const names = (await runSd('systemctl', ['--user', 'list-units', '--type=service', '--state=active,activating,deactivating,reloading', '--no-legend', '--plain', '--no-pager']))
      .split('\n').map((l) => l.trim().split(/\s+/)[0]).filter((n) => /^[\w@:.\\-]+\.service$/.test(n || ''));
    const out = new Map();
    if (!names.length) return out;
    const text = await runSd('systemctl', ['--user', 'show', '-p', 'Id,InvocationID,MainPID,ActiveEnterTimestampMonotonic,ExecMainStartTimestampMonotonic,Transient,Description,WorkingDirectory,ActiveState', '--', ...names]);
    for (const block of text.split(/\n\s*\n/)) {
      const p = {};
      for (const l of block.split('\n')) { const i = l.indexOf('='); if (i > 0) p[l.slice(0, i)] = l.slice(i + 1); }
      if (p.Transient !== 'yes' || !p.InvocationID || !/^(active|activating|deactivating|reloading)$/.test(p.ActiveState || '')) continue;
      const mono = Number(p.ActiveEnterTimestampMonotonic) || Number(p.ExecMainStartTimestampMonotonic) || 0;
      const cwd = (p.WorkingDirectory || '').replace(/^!/, ''); // (systemd's "!": the home folder, or none)
      out.set(p.InvocationID, { unit: p.Id, inv: p.InvocationID, pid: Number(p.MainPID) || 0, started: mono ? fromMono(mono) : Date.now(), cmd: (p.Description || '').slice(0, 2000), cwd });
    }
    return out;
  }
  // The live session whose Bash call started unit `u`, or null when none (or more than one) did: its output
  // names the unit; else its command does (systemd-run --unit); else, for a unit systemd named itself
  // (run-u123), the one session running systemd-run then.
  function bashOf(u) {
    const said = new Set(), named = new Set(), any = new Set();
    for (const s of context.sessions.values()) {
      if (!context.alive(s) || !context.processes.cidOf(s) || context.moving.has(s.id)) continue;
      for (const c of s.bash?.values() || []) {
        if (u.started < c.t0 - 2000 || u.started > callEnd(c) + BIND_MS) continue;
        if (c.units?.includes(u.unit)) said.add(s);
        else if (namesUnit(c.cmd, u.unit)) named.add(s);
        else if (/\bsystemd-run\b/.test(c.cmd)) any.add(s);
      }
    }
    const one = (set) => (set.size === 1 ? [...set][0] : null);
    return said.size ? one(said) : named.size ? one(named) : /^run-/.test(u.unit) ? one(any) : null;
  }
  // For units no Bash call here started: the conversation, of any engine, whose systemd-run command names each, run
  // within five minutes before it started, or hours before when its output says it started it (those first). Looked
  // for once per unit, in the conversations written to since the first of them started (their history: the engine's `read`).
  async function searchTranscripts(list) {
    const since = Math.min(...list.map((u) => u.started)) - 60e3, names = list.map((u) => unitName(u.unit));
    const recent = (await context.core.conversations()).filter((x) => x.at >= since);
    const calls = new Map(); // engine and item id -> { cid, t, cmd }
    const said = new Map(); // the same -> the units its output says it started
    for (const x of recent) {
      let events;
      try { events = await context.core.read(x); } catch { continue; }
      let at = 0; // (an item that doesn't say when: the time of what came before it)
      for (const e of events) {
        if (e.at) at = e.at;
        if (e.type !== 'item' || e.tool !== 'command' || !/\bsystemd-run\b/.test(e.command) || !names.some((n) => e.command.includes(n)) || !at) continue;
        calls.set(`${x.engine} ${e.id}`, { cid: x.id, t: at, cmd: e.command });
        said.set(`${x.engine} ${e.id}`, startedUnits(e.output || ''));
      }
    }
    context.log(`units: ${list.map((u) => u.unit).join(' ')} looked for in ${recent.length} conversation(s): ${calls.size} systemd-run call(s) name them`);
    for (const u of list) {
      let best = null;
      for (const [id, c] of calls) {
        if (c.t > u.started + 10000 || !c.cid || !namesUnit(c.cmd, u.unit)) continue;
        const sure = !!said.get(id)?.includes(u.unit);
        if (c.t < u.started - (sure ? 6 * 3600e3 : 300e3)) continue; // (a call whose output says so may have waited first)
        if (!best || sure > best.sure || (sure === best.sure && c.t > best.t)) best = { ...c, sure };
      }
      if (best && unitRuns.has(u.inv) && !bound[u.inv]) {
        saveUnit(u.inv, { unit: u.unit, cid: best.cid, cmd: u.cmd, started: u.started, cwd: u.cwd, how: 'transcript' });
        context.log(`unit ${u.unit} bound to session ${best.cid} (its history)`);
      }
    }
  }
  const unitJob = (u) => ({ pid: u.pid, unit: u.unit, name: unitName(u.unit), cmd: u.cmd, started: u.started, children: 0 });
  async function unitScan() {
    if (unitScanning || (!context.sessions.size && !context.subscribers.size)) return;
    if (unitsOn === false && Date.now() - unitsAsked < 600e3) return;
    unitScanning = true;
    try {
      if (!unitsOn) {
        unitsAsked = Date.now();
        unitsOn = await runSd('systemctl', ['--user', 'show-environment'], 5000).then(() => true, () => false);
        if (!unitsOn) return;
      }
      let runs;
      try { runs = await listUnits(); } catch (e) {
        if (!unitsFailing) context.log('units: systemctl failed:', String(e.message).split('\n')[0]);
        unitsFailing = true;
        return;
      }
      unitsFailing = false;
      unitRuns = runs;
      readUnits();
      // new ones: bound to the session whose Bash call started them, else looked for in the transcripts
      const unknown = [];
      for (const u of runs.values()) {
        if (bound[u.inv] || unitsLooked.has(u.inv)) continue;
        const s = bashOf(u);
        if (s) {
          saveUnit(u.inv, { unit: u.unit, cid: context.processes.cidOf(s), cmd: u.cmd, started: u.started, cwd: u.cwd, how: 'bash' });
          context.log(`[${s.id}] unit ${u.unit} bound (its Bash call)`);
        } else if (Date.now() - u.started > 2 * BIND_MS) { // (a Bash call's result may still be on its way)
          unitsLooked.add(u.inv);
          if (!context.retiring) unknown.push(u); // (the new daemon looks)
        }
      }
      if (unknown.length) {
        const prev = unitSearch || Promise.resolve();
        unitSearch = prev.then(() => searchTranscripts(unknown)).catch((e) => context.log('units: transcript search', e.message));
      }
      // those that have ended: reported to their session (a live one here), and forgotten
      const live = liveCids();
      for (const [inv, e] of Object.entries(bound)) {
        if (runs.has(inv)) continue;
        const s = [...context.sessions.values()].find((x) => context.processes.cidOf(x) === e.cid && context.alive(x) && !context.moving.has(x.id));
        if (s) jobEnded(s, { ...e, inv, key: `unit:${inv}`, name: unitName(e.unit) }, () => unitEndNote(e, inv), () => saveUnit(inv, null));
        else if (!context.retiring && !live.has(e.cid)) saveUnit(inv, null);
      }
      // each live session's units, for its Tasks tab
      for (const s of context.sessions.values()) {
        const list = context.alive(s) && context.processes.cidOf(s) ? [...runs.values()].filter((u) => bound[u.inv]?.cid === context.processes.cidOf(s)).map(unitJob) : [];
        const key = list.map((u) => u.unit + u.pid).join(',');
        if (key !== (s.unitKey || '')) { s.unitKey = key; s.units = list; context.core.showTasks(s); }
      }
      if (context.processes.lastScan) sendLeftBehind(context.processes.lastScan);
    } finally { unitScanning = false; }
  }
  every('unitScan', context.processes.SCAN_MS, unitScan); // (the tests: fire('unitScan'))
  // Units bound to sessions that run nowhere here: cid -> [jobs], for Left running. (Not those of the conversation that
  // started this daemon: none of ours, startedUs.)
  function unitsLeft() {
    const by = new Map(), live = liveCids();
    for (const u of unitRuns.values()) {
      const cid = bound[u.inv]?.cid;
      if (!cid || context.processes.startedUs(cid) || live.has(cid)) continue;
      (by.get(cid) || by.set(cid, []).get(cid)).push(unitJob(u));
    }
    return by;
  }
  const stopUnit = async (unit) => { await runSd('systemctl', ['--user', 'stop', '--no-block', '--', unit]); later('unitScan', 1500, unitScan); };
  // The session was detached or archived: the units it started stop too (systemctl stop: SIGTERM, then SIGKILL past
  // the unit's stop timeout). The engine is not told: its session is gone.
  function stopUnitsOf(cid) {
    if (!cid || context.processes.startedUs(cid)) return;
    const units = [...unitRuns.values()].filter((u) => bound[u.inv]?.cid === cid);
    if (!units.length) return;
    context.log(`stopping the units of session ${cid}, detached: ${units.map((u) => u.unit).join(' ')}`);
    for (const u of units) stopUnit(u.unit).catch((e) => context.log(`units: stopping ${u.unit}:`, String(e.message).split('\n')[0]));
  }

  // A journal message: text, or the bytes journald keeps for a line with control characters (a progress bar's
  // \r, colours), as the line's last state with the colours taken out.
  const journalText = (m) => {
    const t = typeof m === 'string' ? m : Array.isArray(m) ? Buffer.from(m).toString('utf8') : '';
    return t.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split('\r').filter((x) => x.trim()).pop() || '';
  };
  // What a unit's end says: how it ended (its journal; systemd's own record when the unit is still loaded) and
  // the end of what it printed, to the journal or to the file its command sends it to. systemd logs a non-zero
  // exit and a signal it counts as a failure; an exit 0 and a SIGTERM/SIGINT/SIGHUP/SIGPIPE are both "Succeeded."
  async function unitEndNote(e, inv) {
    let code = null, signal = null, result = '', stopped = false, succeeded = false;
    const lines = [];
    try {
      const out = await runSd('journalctl', ['--user', '-o', 'json', '--no-pager', '-n', '400', `USER_INVOCATION_ID=${inv}`, '+', `_SYSTEMD_INVOCATION_ID=${inv}`]);
      for (const l of out.split('\n')) {
        let j;
        try { j = JSON.parse(l); } catch { continue; }
        if (j.USER_INVOCATION_ID === inv) { // systemd about the unit
          const msg = journalText(j.MESSAGE);
          if (j.EXIT_CODE === 'exited' && j.EXIT_STATUS != null) code = Number(j.EXIT_STATUS);
          else if (j.EXIT_CODE && j.EXIT_STATUS != null) signal = Number(j.EXIT_STATUS);
          if (j.UNIT_RESULT) result = j.UNIT_RESULT;
          if (/^Stopping /.test(msg)) stopped = true;
          if (/: Succeeded\.$/.test(msg)) succeeded = true;
        } else if (j._SYSTEMD_INVOCATION_ID === inv) {
          const t = journalText(j.MESSAGE);
          if (t) lines.push(t);
        }
      }
    } catch {}
    if (code == null && signal == null && !stopped && !succeeded) {
      try {
        const p = Object.fromEntries((await runSd('systemctl', ['--user', 'show', '-p', 'InvocationID,Result,ExecMainCode,ExecMainStatus', '--', e.unit])).split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
        if (p.InvocationID === inv && Number(p.ExecMainCode)) { // (CLD_EXITED = 1, else a signal)
          if (Number(p.ExecMainCode) === 1) code = Number(p.ExecMainStatus); else signal = Number(p.ExecMainStatus);
          result = p.Result || result;
        }
      } catch {}
    }
    // the file the command writes to (`> log`, `>> log`, `&> log`): what the journal doesn't have
    let file = null, tail = lines.slice(-40).join('\n');
    const to = [...e.cmd.matchAll(/(?:^|[^\d<>&])&?>>?\s*([^\s;&|<>'"]+)/g)].map((m) => m[1]).filter((f) => f !== '/dev/null').pop();
    if (to) {
      file = path.isAbsolute(to) ? to : path.join(e.cwd || os.homedir(), to);
      try {
        const st = fs.statSync(file);
        if (!st.isFile()) throw new Error('not a file'); // (a FIFO would hold the read up)
        const n = Math.min(st.size, 4000);
        tail = (st.size > n ? '…' : '') + readRange(file, st.size - n, n).toString('utf8');
      } catch { file = null; }
    }
    const name = unitName(e.unit);
    const how = code != null ? (code ? `failed with exit code ${code}` : 'completed (exit code 0)')
      : signal != null ? `was killed by signal ${signal}`
      : stopped ? 'was stopped (systemctl stop)'
      : succeeded ? 'ended without an error (exit 0, or SIGTERM/SIGINT/SIGHUP)'
      : result && result !== 'success' ? `failed (${result})` : 'ended';
    const status = code === 0 || (succeeded && !stopped) ? 'completed' : code != null || signal != null || (result && result !== 'success') ? 'failed' : stopped ? 'killed' : 'ended';
    const body = [`systemd unit ${e.unit} ${how}.`, `Command: ${e.cmd}`,
      tail.trim() ? `Last lines of ${file || `its journal (journalctl --user -u ${e.unit})`}:\n${tail.trim()}` : `Its journal: journalctl --user -u ${e.unit}`].join('\n');
    return { taskId: `unit-${name}-${inv.slice(0, 8)}`, status, summary: `Background command "${name}" ${how}`, body };
  }
  // A process left running has ended: what it printed and how it ended are its own (nothing here waited for it).
  function procEndNote(j) {
    const cmd = j.cmd.replace(/\s+/g, ' ').trim().replace(/^\/\S*\//, ''); // (its program by name, not path)
    return { taskId: `proc-${j.pid}`, status: 'ended', summary: `Background command "${cmd.length > 80 ? cmd.slice(0, 79) + '…' : cmd}" ended`,
      body: `Process ${j.pid}, which this session left running on its own, has exited (how it ended is not known here).\nCommand: ${j.cmd}` };
  }

  return {
    procEndNote,
    stopUnitsOf,
    unitsLeft,
    unitScan,
    get callEnd() { return callEnd; },
    get wordIn() { return wordIn; },
    get startedUnits() { return startedUnits; },
    get stopUnit() { return stopUnit; },
    get unitRuns() { return unitRuns; },
    set unitRuns(value) { unitRuns = value; }
  };
}
