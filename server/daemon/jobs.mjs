// Report background job completion to its session.
import path from "node:path";
import fs from "node:fs";
import { later } from "../shared.mjs";

export function createJobs(context) {
  const { unitScan } = context;

  // ---- processes left running that report back ----
  // Only a job a Bash call of the session started (one that ran when the job started and names its script or
  // program) reports its end: not what a tool started for itself (an ssh master, a credential cache). Which jobs
  // those are is kept in jobs/<pid>-<start> (the session's id), so a daemon taking the session over knows them.
  const JOBS_DIR = path.join(context.DIR, 'jobs');
  const jobFile = (j) => path.join(JOBS_DIR, `${j.pid}-${j.started}`);
  // The words of a job's command a Bash call would have: its scripts and files, else its program.
  function jobWords(cmd) {
    const parts = cmd.split(/\s+/).filter(Boolean);
    const files = parts.slice(1).filter((w) => w.length >= 4 && !w.startsWith('-') && /[./_]/.test(w) && !/[(){}=]/.test(w)).map((w) => path.basename(w)).filter((w) => w.length >= 3);
    const prog = path.basename(parts[0] || '');
    return files.length ? files : prog.length >= 3 ? [prog] : [];
  }
  function noteJobs(s, roots) {
    for (const j of roots) {
      if (s.procs?.some((p) => p.pid === j.pid && p.started === j.started)) continue; // (seen before)
      const words = jobWords(j.cmd);
      const by = words.length && [...(s.bash?.values() || [])].some((c) => j.started >= c.t0 - 2000 && j.started <= context.units.callEnd(c) + 5000 && words.some((w) => c.cmd.includes(w)));
      if (!by) continue;
      try { fs.mkdirSync(JOBS_DIR, { recursive: true }); fs.writeFileSync(jobFile(j), context.processes.cidOf(s) || ''); } catch {}
    }
  }
  const reportable = (j) => fs.existsSync(jobFile(j));
  const forgetJob = (j) => { try { fs.rmSync(jobFile(j), { force: true }); } catch {} };
  // (files of jobs that are gone: dropped by the main daemon now and then)
  setInterval(() => {
    if (context.retiring) return;
    let names = [];
    try { names = fs.readdirSync(JOBS_DIR); } catch { return; }
    for (const f of names) { const pid = Number(f.split('-')[0]); if (pid && !context.pidAlive(pid)) try { fs.rmSync(path.join(JOBS_DIR, f), { force: true }); } catch {} }
  }, 3600e3).unref?.();

  // ---- jobs reporting back ----
  // A unit or a process left running that ends tells its session, as a background task's end does: a note at the head
  // of a turn of its own. A busy session hears it once its turn is over, after the messages you queued, and
  // several that ended meanwhile go together. Not when it was stopped from here, or by the session itself.
  // A Bash call that kills or stops something: kill, pkill, killall, fuser -k, systemctl stop/kill/restart.
  // (each a whole word: not `grep -c killed`, `python killer.py` or "OOM killed?")
  const STOPS = /(?:^|[\s;&|(`])(?:(?:kill|pkill|killall)(?=$|[\s;&|)`])|fuser\s|systemctl\s+(?:--user\s+)?(?:stop|kill|restart)\b|tmux\s+kill-)/;
  // Stopped by the session itself: a call that kills or stops something was running, or ended in the last 30 s
  // (the end shows at the next scan, 10 s later), or a call since the job started names it (its pid, its unit,
  // a file of its command) in a kill or stop.
  function stoppedBySession(s, job) {
    for (const c of s.bash?.values() || []) {
      if (c.t0 <= job.started || !STOPS.test(c.cmd)) continue; // (one that started before the job: a relaunch, not its stop)
      if (!c.t1 || Date.now() - c.t1 < 30000) return true;
      if (Date.now() - c.t0 > 3600e3) continue;
      if (job.unit ? context.units.wordIn(c.cmd, job.unit) : job.pid && new RegExp(`(?:^|\\D)${job.pid}(?:\\D|$)`).test(c.cmd)) return true;
      if (!job.unit && jobWords(job.cmd).some((w) => w.length >= 5 && c.cmd.includes(w))) return true;
    }
    return false;
  }
  async function jobEnded(s, job, noteOf, done = () => {}) {
    if (s.reported?.has(job.key)) return;
    (s.reported ||= new Set()).add(job.key);
    if (s.reported.size > 200) s.reported.delete(s.reported.values().next().value);
    if (s.quiet?.delete(job.key) || stoppedBySession(s, job)) { context.log(`[${s.id}] ${job.key} ended (stopped on purpose: not reported)`); return done(); }
    let note;
    try { note = await noteOf(); } catch (e) { context.log(`[${s.id}] ${job.key}: ${e.message}`); return; }
    context.log(`[${s.id}] ${job.key} ended: ${note.summary}`);
    if (!context.alive(s) || context.moving.has(s.id)) return; // (a unit's: the daemon the session moved to reports it)
    const text = ['<task-notification>', `<task-id>${note.taskId}</task-id>`, `<status>${note.status}</status>`, `<summary>${note.summary}</summary>`,
      `<result>${note.body}</result>`, '</task-notification>'].join('\n');
    (s.reports ||= []).push({ text, done });
    // (a moment later: the others that ended in the same scan, whose notes are still being read, go with it)
    clearTimeout(s.reportTimer);
    s.reportTimer = later('report', 1500, () => context.core.report(s)); // (the tests: fire('report'))
  }
  // Each command of a session (what it ran, when, the units its output says it started), as it starts and as it ends:
  // what started a unit or a process, and what stopped one. An engine may give the shell it ran it with around it
  // (Codex: /bin/zsh -lc '…').
  function noteCommand(s, item, ended) {
    const c = s.bash.get(item.id);
    if (ended) {
      if (!c) return;
      c.t1 = Date.now();
      if (/\bsystemd-run\b/.test(c.cmd) && item.output) { c.units = context.units.startedUnits(item.output); later('unitScan', 1000, unitScan); }
      return;
    }
    if (c) return; // (told of it again as it goes on)
    const cmd = String(item.command || '').replace(/^\S*sh\s+-l?c\s+(['"])([\s\S]*)\1$/, '$2');
    s.bash.set(item.id, { cmd: cmd.slice(0, 4000), t0: Date.now(), t1: 0, bg: !!item.background });
    for (const [id, x] of s.bash) if (s.bash.size > 300 || Date.now() - x.t0 > 3600e3) s.bash.delete(id); else break;
  }

  return {
    noteCommand,
    jobEnded,
    noteJobs,
    get reportable() { return reportable; },
    get forgetJob() { return forgetJob; }
  };
}
