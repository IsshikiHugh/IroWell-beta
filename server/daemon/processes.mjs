// Track and stop background processes left by sessions.
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { later, every } from "../shared.mjs";

export function createProcesses(context) {
  const { jobEnded, procEndNote, noteJobs, stopUnitsOf, unitsLeft } = context;

  // ---- the processes of sessions ----
  // Every process a session's tools start carries something of its conversation in its environment, and keeps it when it
  // is left running on its own (nohup/setsid/`&`): whose it is, each engine says (its ownerOf: Claude's carry their
  // session's CLAUDE_CODE_SESSION_ID, Codex's their thread's CODEX_THREAD_ID, a subagent's its own thread's, which counts
  // as its session's). From that: what a live session runs beside its engine (its Tasks tab), what a session that ends
  // leaves running (stopped with it), and what sessions that have ended left behind all the same (Left running).
  // Linux reads /proc; a Mac asks `ps -E`, which shows the environment of the user's own processes, except
  // for the system's own programs (/bin/sleep, say: those go unseen). An app a session opened on a Mac (`open
  // deck.pptx` starting PowerPoint) is the user's from then on: it is none of the session's processes.
  const APP = /\.app\/Contents\//;
  const HAS_PROC = fs.existsSync('/proc/self/environ');
  let bootTime = 0;
  try { bootTime = Number(/btime (\d+)/.exec(fs.readFileSync('/proc/stat', 'utf8'))[1]); } catch {}
  function procStat(pid) {
    try {
      const st = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const rest = st.slice(st.lastIndexOf(')') + 2).split(' ');
      return { ppid: Number(rest[1]), pgrp: Number(rest[2]), tpgid: Number(rest[5]), start: bootTime + Number(rest[19]) / 100, zombie: rest[0] === 'Z' };
    } catch { return null; }
  }
  const ENV_VAR = /(?:^|[\0 ])([A-Za-z_][A-Za-z0-9_]*)=([^\0 ]*)/g;
  const envMap = (env) => Object.fromEntries([...env.matchAll(ENV_VAR)].map((m) => [m[1], m[2]]));
  // Whose a process is, by its environment: { cid, engine, env }, or null (`env`: what that engine is asked again about
  // it, see attached).
  function ownerIn(env) {
    const vars = envMap(env), o = context.core.ownerOf(vars);
    return o ? { cid: o.id, engine: o.engine, env: vars, ...(o.runtime ? { runtime: o.runtime } : {}) } : null;
  }
  // The variables by which a process says whose conversation it is, every engine's (engine.env): `hello` tells a skill's
  // script, which sends back those it has (skills/daemon.mjs).
  const SESSION_VARS = [...new Set(context.ALL_ENGINES.flatMap((e) => e.env || []))];
  // The conversation a skill's script runs for (skills/progress, skills/workplace): the one its environment names (`env`:
  // its SESSION_VARS), as each engine reads it (ownerOf).
  function scriptSession(env) {
    const vars = Object.fromEntries(Object.entries(env && typeof env === 'object' ? env : {}).filter(([k, v]) => SESSION_VARS.includes(k) && typeof v === 'string'));
    const o = context.core.ownerOf(vars);
    if (!o) throw new Error('No session of this IroWell here: run this from the session it is about (with its own command tool, not from a terminal).');
    return o.id;
  }
  // The id a session's processes are known by: its engine's id for its conversation.
  const cidOf = context.nativeOf;
  // The conversation that started this daemon (from a terminal session, say) is none of ours: its processes are left
  // alone. Asked of every engine as the daemon starts; what it runs is then started from an environment without any
  // engine's variables of a conversation (engine.env).
  const ourOwners = (() => {
    const vars = { ...process.env };
    for (const engine of context.ALL_ENGINES) for (const k of engine.env || []) delete process.env[k];
    return new Set(context.core.ids().map((e) => context.core.ownerOf(vars, null, e)?.id).filter(Boolean));
  })();
  const startedUs = (cid) => !!cid && ourOwners.has(cid);
  // Every process of a session: { list: [{ pid, ppid, start (ms), cid, cli, codex, cmd }], info(pid): { ppid,
  // start } of any process, or null, cmd(pid): its command }. Null when the scan failed (`ps` timed out on a busy Mac, say): what
  // runs is not known, which is not "nothing".
  // What each process's environment says ({ start, owner, sure }), by pid: a scan used to read every
  // process's environ (thousands of reads every 10 s on the event loop, and an exception for each one of
  // another user's). An environment is fixed at exec, so it is read when a process is first seen (maybe
  // between its fork and its exec) and once more on the next scan, then kept while that pid has the same
  // start time (a later process that takes the pid is read afresh: the scan is also what stops processes).
  let procEnvs = new Map();
  const cmdline = (pid) => { try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim(); } catch { return ''; } };
  function scanProcs() {
    const list = [];
    if (HAS_PROC) {
      let dirs;
      try { dirs = fs.readdirSync('/proc'); } catch { return null; }
      const seen = new Map();
      for (const d of dirs) {
        if (!/^\d+$/.test(d)) continue;
        const st = procStat(d);
        if (!st || st.zombie) continue; // (exited, not yet reaped: its environ reads empty, and the kept one must not list it)
        let pe = procEnvs.get(d);
        if (!pe || pe.start !== st.start || !pe.sure) {
          const again = !!pe && pe.start === st.start;
          pe = { start: st.start, owner: null, sure: again };
          try { pe.owner = ownerIn(fs.readFileSync(`/proc/${d}/environ`, 'latin1')); } catch {}
        }
        seen.set(d, pe);
        if (!pe.owner) continue;
        list.push({ pid: Number(d), ppid: st.ppid, start: Math.round(st.start * 1000), ...pe.owner, cmd: cmdline(d).slice(0, 300) });
      }
      procEnvs = seen; // (pids that are gone drop out)
      return { list, cmd: cmdline, info: (pid) => { const st = procStat(pid); return st && { ppid: st.ppid, start: Math.round(st.start * 1000) }; } };
    }
    // (two lists: the commands alone, and the commands with their environment after them)
    const ps = (args) => { try { return execFileSync('ps', args, { encoding: 'utf8', timeout: 5000, maxBuffer: 64 << 20, env: { ...process.env, LC_ALL: 'C' } }); } catch { return null; } };
    const cmds = ps(['-axww', '-o', 'pid=,ppid=,lstart=,command=']), envs = cmds && ps(['-axwwE', '-o', 'pid=,command=']);
    if (!envs) return null;
    const all = new Map();
    for (const l of cmds.split('\n')) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\w+ \w+\s+\d+ [\d:]+ \d+)\s+(.*)$/.exec(l);
      if (m) all.set(Number(m[1]), { ppid: Number(m[2]), start: Date.parse(m[3]), cmd: m[4] });
    }
    for (const l of envs.split('\n')) {
      const owner = ownerIn(l), pid = Number(/^\s*(\d+)/.exec(l)?.[1]), p = owner && all.get(pid);
      if (p && !APP.test(p.cmd)) list.push({ pid, ppid: p.ppid, start: p.start, ...owner, cmd: p.cmd.slice(0, 300) });
    }
    return { list, cmd: (pid) => all.get(pid)?.cmd || '', info: (pid) => all.get(pid) || null };
  }
  function descendsFrom(pid, ancestor, info) {
    for (let p = pid, i = 0; p > 1 && i < 64; i++) {
      if (p === ancestor) return true;
      p = info(p)?.ppid ?? 0;
    }
    return false;
  }
  // Still under what runs its session, as a tool call or an MCP server is: this daemon (the engine's runtime, a skill's
  // script run for it), or what that engine says is its own (its CLI or a client of its own that has the conversation
  // open too, in a terminal say, or a daemon of before an update).
  function attached(p, scan) {
    const ancestors = [];
    for (let at = p.ppid, i = 0; at > 1 && i < 64; i++) {
      if (at === process.pid) return true;
      ancestors.push({ cmd: scan.cmd(at), own: scan.list.some((x) => x.pid === at && x.cid === p.cid) });
      at = scan.info(at)?.ppid ?? 0;
    }
    return !!context.core.ownerOf(p.env, ancestors, p.engine)?.attached;
  }
  // Whether the engine's process that started `p` still runs: its pid, not taken by a later process since (a Mac's start
  // times are to the second).
  const runtimeRuns = (p, info) => { const c = info(p.runtime); return !!c && c.start <= p.start + 1000; };
  // A process's start (ms), asked for by itself (when a whole scan failed), or 0.
  function startOf(pid) {
    if (HAS_PROC) { const st = procStat(pid); return st ? Math.round(st.start * 1000) : 0; }
    try { return Date.parse(execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000, env: { ...process.env, LC_ALL: 'C' } }).trim()) || 0; } catch { return 0; }
  }
  const NO_SCAN = 'The processes could not be listed just now (the machine is busy): try again';
  // Each job once, by its top process: { pid, ppid, cmd, started, children }.
  function jobs(procs) {
    const pids = new Set(procs.map((p) => p.pid));
    return procs.filter((p) => !pids.has(p.ppid))
      .map((p) => ({ pid: p.pid, ppid: p.ppid, cmd: p.cmd, started: p.start, children: procs.filter((c) => c.ppid === p.pid).length }));
  }

  // Processes a live session left running on its own: they carry its id but no longer descend from its CLI.
  // Scanned every 10 s, and the list of what ended sessions left behind with them.
  let lastScan = null; // (the last scan that worked: Left running is told of the units with it)
  function procScan() {
    const byId = new Map();
    for (const s of context.sessions.values()) if (cidOf(s)) byId.set(cidOf(s), s);
    if (!byId.size && !context.subscribers.size) return;
    const scan = scanProcs();
    if (!scan) return; // (this round is skipped: the pages keep what they were told)
    lastScan = scan;
    const found = new Map();
    for (const p of scan.list) {
      const s = byId.get(p.cid);
      if (!s) continue;
      if (attached(p, scan)) continue;
      if (!found.has(s)) found.set(s, []);
      found.get(s).push(p);
    }
    for (const s of context.sessions.values()) {
      const mine = found.get(s) || [];
      const roots = jobs(mine);
      const key = roots.map((p) => p.pid).join(',');
      const byPid = new Map(mine.map((p) => [p.pid, p]));
      if (key !== (s.procKey || '')) {
        // A job that has ended (none of its processes is left: a top process that exits leaves the ones under it
        // as the job's new top) reports back to its session, as a background task does.
        if (context.alive(s) && !context.moving.has(s.id)) {
          for (const j of s.procs || []) {
            const was = s.procPids?.get(j.pid) || [j.pid];
            if (was.some((pid) => byPid.has(pid) || runs(pid))) continue;
            if (context.reportable(j)) jobEnded(s, { ...j, key: `proc:${j.pid}@${j.started}` }, () => procEndNote(j), () => context.forgetJob(j));
          }
          noteJobs(s, roots);
        }
        s.procKey = key;
        s.procs = roots;
        context.core.showTasks(s);
      }
      // (each job's processes, as this scan saw them)
      const pids = new Map();
      for (const p of mine) {
        let top = p;
        for (let i = 0; i < 64 && byPid.has(top.ppid); i++) top = byPid.get(top.ppid);
        (pids.get(top.pid) || pids.set(top.pid, []).get(top.pid)).push(p.pid);
      }
      s.procPids = pids;
    }
    sendLeftBehind(scan);
  }
  const SCAN_MS = Number(process.env.IRO_SCAN_MS) || 10000; // (IRO_SCAN_MS: tests scan more often)
  every('procScan', SCAN_MS, procScan); // (the tests: fire('procScan'))

  // ---- what a session leaves running stops with it ----
  // When a session's CLI is gone for good (detached, archived, the server stopped, or it ended by itself), the
  // processes it started go too: SIGTERM, then SIGKILL for those still there after GRACE_MS. Not on an
  // update: the next daemon goes on with the session, and with them.
  const GRACE_MS = Number(process.env.IRO_KILL_GRACE_MS) || 5000; // (IRO_KILL_GRACE_MS: shorter in the tests)
  const stopping = new Set(); // the stops under way (a daemon that is stopping waits for them)
  // Whether a process still runs: a zombie (it has exited, and no parent has reaped it: a container with no init
  // to collect orphans, say) has not, though signals still reach it.
  function runs(pid) { return context.pidAlive(pid) && !procStat(pid)?.zombie; }
  function stopProcs(procs) {
    for (const p of procs) try { process.kill(p.pid, 'SIGTERM'); } catch {}
    const job = (async () => {
      const left = () => procs.filter((p) => runs(p.pid));
      // (by the clock: on a busy machine each wait takes longer than it asks. The tests: fire('killGrace'))
      let over = false, wake = () => {};
      const grace = later('killGrace', GRACE_MS, () => { over = true; wake(); });
      while (!over && left().length) await new Promise((r) => { wake = r; setTimeout(r, 250); });
      clearTimeout(grace);
      if (!left().length) return;
      // (the same processes, by pid and start: not a later one that took the pid. With no scan, each one's
      // start is asked for by itself)
      const scan = scanProcs();
      const still = scan && new Set(scan.list.map((p) => `${p.pid}@${p.start}`));
      for (const p of left()) if (still ? still.has(`${p.pid}@${p.start}`) : startOf(p.pid) === p.start) try { process.kill(p.pid, 'SIGKILL'); } catch {}
    })();
    stopping.add(job);
    job.finally(() => { stopping.delete(job); later('procScan', 500, procScan); });
    return job;
  }
  function stopLeftovers(s) {
    const cid = cidOf(s);
    if (!cid || startedUs(cid)) return;
    const scan = scanProcs();
    if (!scan) return context.log(`[${s.id}] what it left running could not be looked up (the process scan failed): it shows in Left running`);
    // (another engine's runtime goes on, and looks after what is still under it; the one it names, unless it is this
    // session's own, ending now)
    const procs = scan.list.filter((p) => p.cid === cid && p.pid !== process.pid
      && !(p.runtime ? runtimeRuns(p, scan.info) && !descendsFrom(p.runtime, process.pid, scan.info) : attached(p, scan)));
    if (!procs.length) return;
    context.log(`[${s.id}] stopping what it left running: ${jobs(procs).map((p) => `${p.pid} ${p.cmd.slice(0, 80)}`).join(' | ')}`);
    stopProcs(procs);
  }

  // What a session leaves running when it ends (`how`): its processes, unless it was archived after it had ended (they are
  // in Left running); and its units when it is detached or archived (not when it ended by itself), unless another copy of
  // it runs here (a reattach: they are that one's now).
  function leftovers(s, how) {
    if (how !== 'archived') stopLeftovers(s);
    const cid = cidOf(s);
    if (how === 'lost' || !cid || [...context.sessions.values()].some((x) => x !== s && x.engine === s.engine && cidOf(x) === cid && context.alive(x))) return;
    stopUnitsOf(cid);
  }

  // ---- Left running: what sessions that have ended left behind all the same ----
  // (this daemon killed, say) A process whose session runs nowhere here and that nothing of its engine's runs above. Not
  // this daemon's own processes, nor those of the conversation that started it. Of a conversation that was never a session
  // here (one in a terminal) only where its engine names the process that started it, and that is gone: else whether a
  // terminal still has the conversation open can't be told.
  function liveCids() {
    const ids = new Set();
    for (const s of context.sessions.values()) if (cidOf(s) && (context.alive(s) || context.moving.has(s.id))) ids.add(cidOf(s));
    for (const r of context.remote.values()) if (!r.closed && cidOf(r)) ids.add(cidOf(r));
    return ids;
  }
  function leftBehind(scan) {
    const live = liveCids();
    const left = scan.list.filter((p) => !startedUs(p.cid) && !live.has(p.cid) && !descendsFrom(p.pid, process.pid, scan.info)
      && (p.runtime ? !runtimeRuns(p, scan.info) : context.core.labelOf(p.cid) && !attached(p, scan)));
    const by = new Map();
    for (const p of left) (by.get(p.cid) || by.set(p.cid, []).get(p.cid)).push(p);
    return by; // cid -> its processes
  }
  // The session's name and folder: of a row here, else as its record has them.
  function sessionLabel(cid) {
    const s = [...context.sessions.values()].filter((x) => cidOf(x) === cid).pop();
    return s ? { title: s.title, cwd: s.cwd } : context.core.labelOf(cid);
  }
  // [{ cid, title, cwd, procs: jobs }], the newest session first.
  async function leftBehindList(scan) {
    const groups = [...leftBehind(scan)].map(([cid, procs]) => ({ cid, procs: jobs(procs) }));
    for (const [cid, units] of unitsLeft()) {
      const g = groups.find((x) => x.cid === cid);
      if (g) g.procs.push(...units); else groups.push({ cid, procs: units });
    }
    groups.sort((a, b) => Math.max(...b.procs.map((p) => p.started)) - Math.max(...a.procs.map((p) => p.started)));
    for (const g of groups) Object.assign(g, sessionLabel(g.cid) || {});
    return groups;
  }
  let leftKey = '';
  async function sendLeftBehind(scan) {
    if (context.retiring) return; // (the new daemon tells the pages)
    const by = leftBehind(scan);
    const key = [...by, ...unitsLeft()].map(([cid, procs]) => `${cid}:${procs.map((p) => p.unit || p.pid).join(',')}`).sort().join(' ');
    if (key === leftKey) return;
    leftKey = key;
    const list = await leftBehindList(scan);
    if (leftKey !== key) return; // (a newer list was sent meanwhile: this one is older)
    context.toSubscribers(context.line({ type: 'partial', sid: '', op: 'leftRunning', list }));
  }

  return {
    leftovers,
    liveCids,
    sendLeftBehind,
    procScan,
    scanProcs,
    leftBehindList,
    leftBehind,
    descendsFrom,
    stopProcs,
    scriptSession,
    get cidOf() { return cidOf; },
    get lastScan() { return lastScan; },
    set lastScan(value) { lastScan = value; },
    get SCAN_MS() { return SCAN_MS; },
    get startedUs() { return startedUs; },
    get NO_SCAN() { return NO_SCAN; },
    get SESSION_VARS() { return SESSION_VARS; },
    get stopping() { return stopping; }
  };
}
