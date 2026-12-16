// Session activity and the right rail’s task list.
import { $, inTurn, alive } from "./shared.js";
import { h, ago } from "./render.js";
import { holding, holdToRun } from "./hold.js";
import { sessionStatus } from "./sidebar.js";

export function createActivity(context) {
  const { schedule, syncThinking, unpin, placeNewestAnchorSoon } = context;

  // ---------------------------------------------------------------- activity indicator (above the composer)
  // Like the terminal's spinner: what is running now, for how long, whether the server is still
  // talking to us, and which background tasks (background shells, subagents) are alive.

  const actOf = (sid) => (context.sessions[sid].act ??= { tasks: [] });

  // The server's clock can be off from this computer's, and the times it sends (a turn's start, a task's, a
  // process's) are on its clock: `skew` is this computer's time less the server's, as of its last heartbeat.
  let skew = 0;
  const secsSince = (t) => Math.max(0, (Date.now() - skew - t) / 1000); // since `t`, a time on the server's clock

  function onActivity(d) {
    const s = context.sessions[d.sid];
    if (!s) return;
    const a = actOf(d.sid);
    if (d.op === 'tick') { if (d.at) skew = Date.now() - d.at; a.turnStart = d.turnStart; a.tickAt = Date.now(); }
    else if (d.op === 'tasks') { a.told = (a.told || 0) + 1; setTasks(d.sid, d.tasks); a.procs = d.procs || []; schedule(); }
    if (d.sid === context.current) renderActivity();
  }

  async function loadActivity(sid) {
    const told = context.sessions[sid]?.act?.told, r = await context.call('activity', { sid }, { quiet: true });
    if (!r || !context.sessions[sid]) return;
    const a = actOf(sid);
    // (the server keeps the start of its last turn when idle too: taken, the next turn's clock began at that one's age)
    Object.assign(a, { turnStart: r.state === 'running' || r.state === 'waiting' ? r.turnStart : null, tickAt: Date.now() });
    if (a.told === told) { setTasks(sid, r.tasks); a.procs = r.procs || []; } // (else the server has told its tasks since: this answer is older)
    if (sid === context.current) renderActivity();
    schedule(); // (loadOverview asks this for every busy session at once: one redraw)
  }

  // A session's background tasks, open or not: one that was listed and is gone has finished. The last few
  // that finished stay listed (the Tasks tab), with when that was seen.
  function setTasks(sid, tasks = []) {
    const s = context.sessions[sid], a = actOf(sid);
    const live = new Set(tasks.map((t) => t.id));
    for (const t of a.tasks || []) {
      if (!live.has(t.id)) (s.finishedTasks ||= []).unshift({ kind: kindOf(t), title: t.description || t.id, ended: Date.now() });
    }
    if (s.finishedTasks) s.finishedTasks.length = Math.min(s.finishedTasks.length, 3);
    a.tasks = tasks;
  }

  const fmtSecs = (s) => (s < 60 ? `${Math.floor(s)}s` : s < 3600 ? `${Math.floor(s / 60)}m ${Math.floor(s % 60)}s` : `${Math.floor(s / 3600)}h ${Math.floor(s / 60) % 60}m`);

  // How the busy line's list and the Tasks tab describe a background task and a process.
  const kindOf = (t) => context.TASK_KIND[t.type] || (t.type && t.type !== 'task' ? 'subagent' : 'task');
  const runningFor = (t) => t.started && `running for ${fmtSecs(secsSince(t.started))}`;
  const taskFacts = (t) => [t.summary, runningFor(t), t.toolUses != null && `${t.toolUses} tool calls`, t.lastTool && `last: ${t.lastTool}`].filter(Boolean).join(' · ');
  const procFacts = (p) => [runningFor(p), p.pid && `pid ${p.pid}`, p.children && `${p.children} child process${p.children > 1 ? 'es' : ''}`].filter(Boolean).join(' · ');
  // A process by its command; a systemd unit by its name.
  const procTitle = (p) => p.name || p.cmd || `pid ${p.pid}`;

  function renderActivity() {
    const s = context.sessions[context.current];
    syncThinking();
    const bar = $('busy');
    const turn = !!s && inTurn(s), busy = turn && context.connected();
    const a = s ? actOf(context.current) : null;
    const tasks = [...(a?.tasks || []).map((t) => [kindOf(t), t.description || t.id, taskFacts(t)]),
      ...(a?.procs || []).map((p) => ['process', procTitle(p), procFacts(p)])]; // [kind, title, facts]
    renderRunList();
    bar.hidden = !turn && !tasks.length;
    if (bar.hidden) return;
    const asking = busy && s.state === 'waiting';
    bar.classList.toggle('waiting', asking);
    bar.classList.toggle('idle', !busy);
    // Waiting on you: the line takes you to what waits (it can be below what shows, the turn pinned at its top).
    const main = bar.querySelector('.act-main');
    main.tabIndex = asking ? 0 : -1;
    main.title = asking ? 'Show it' : '';

    let label = 'Working…';
    if (!turn) label = 'Turn finished · background work still running';
    else if (!context.connected()) label = 'Not connected · the turn goes on on the server';
    else if (asking) label = context.waitingLabel();
    else if (context.turns.view?.sid === context.current) {
      const turnSec = context.turns.view.turn?.sec;
      const running = [...context.turns.view.tools.values()].filter((t) => t.status === 'running' && turnSec?.contains(t.card)).pop();
      const live = context.turns.view.live.get('');
      if (running) {
        const secs = running.startedAt ? secsSince(running.startedAt) : null;
        label = `Running ${running.name}${running.label ? ' · ' + running.label : ''}${secs != null ? ' · ' + fmtSecs(secs) : ''}`;
      } else if (live?.block === 'text') label = 'Writing…';
      else if (live?.block === 'thinking') label = 'Thinking…';
    }
    $('act-label').textContent = label;

    const parts = [];
    if (busy && a.turnStart) parts.push(`turn ${fmtSecs(secsSince(a.turnStart))}`); // (the label may have a time of its own: the tool's)
    const meta = $('act-meta');
    meta.textContent = parts.join(' · ');
    meta.className = '';
    // Alive? The daemon ticks every 3s while busy. (A quiet CLI is normal during a long tool; not shown.)
    if (busy && a.tickAt && Date.now() - a.tickAt > 12000) {
      meta.textContent += ' · no heartbeat from the server for ' + fmtSecs((Date.now() - a.tickAt) / 1000);
      meta.className = 'bad';
    }

    const btn = $('act-tasks');
    btn.hidden = !tasks.length;
    btn.textContent = `⧉ ${tasks.length} background task${tasks.length > 1 ? 's' : ''}`;
    const list = $('act-tasklist');
    if (!tasks.length) list.hidden = true;
    list.innerHTML = '';
    for (const [kind, title, facts] of tasks) {
      const row = h('div', 'act-task');
      row.append(h('span', 'act-spin small'), h('span', 'act-task-d', title), h('span', 'muted', [kind, facts].filter(Boolean).join(' · ')));
      list.append(row);
    }
  }
  $('act-tasks').onclick = () => { $('act-tasklist').hidden = !$('act-tasklist').hidden; };
  // (the approval or question first in the open conversation that still waits)
  function showWaiting() {
    if (!$('busy').classList.contains('waiting')) return;
    const box = [...document.querySelectorAll('#feed .approval:not(.settled)')][0];
    const card = box?.closest('.tool') || box;
    if (!card) return;
    for (let g = card.parentElement?.closest('.steps:not(.open)'); g; g = g.parentElement?.closest('.steps:not(.open)')) g.querySelector(':scope > .steps-head')?.click();
    unpin();
    card.scrollIntoView({ block: 'center', behavior: 'smooth' });
    card.querySelector('button.primary, input, textarea')?.focus({ preventScroll: true });
  }
  $('busy').querySelector('.act-main').onclick = showWaiting;
  $('busy').querySelector('.act-main').onkeydown = (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); showWaiting(); } };

  // Right rail tabs: Anchors (turns) / Tasks / btw / Todo. The chosen tab is remembered in this browser.
  let railTab = 'anchors';
  try { railTab = localStorage.getItem('iro-rail-tab') || 'anchors'; } catch {}
  function showRailTab(tab) {
    if (!document.querySelector(`#railtabs button[data-tab="${tab}"]`)) tab = 'anchors'; // (a remembered tab that is no more)
    railTab = tab;
    for (const b of document.querySelectorAll('#railtabs button')) b.classList.toggle('active', b.dataset.tab === tab);
    for (const p of document.querySelectorAll('.rail-pane')) p.hidden = p.dataset.pane !== tab;
    try { localStorage.setItem('iro-rail-tab', tab); } catch {}
    if (tab === 'anchors') placeNewestAnchorSoon();
  }
  for (const b of document.querySelectorAll('#railtabs button')) b.onclick = () => showRailTab(b.dataset.tab);

  // Right rail, "Tasks" (was "Running"): the main turn, Claude's background tasks (shells, subagents, monitors),
  // processes the session left running on its own (nohup'd experiments…), and busy btw threads.
  function renderRunList() {
    const box = $('runlist');
    if (holding(box)) return; // not under a Stop being held: drawn again when it ends
    const s = context.sessions[context.current];
    box.innerHTML = '';
    const badge = (n) => { $('taskCount').hidden = !n; $('taskCount').textContent = n || ''; }; // the tab's badge: what is running besides main
    badge(0);
    if (!s) return;
    const a = actOf(context.current);
    const rows = [];
    const row = (kind, title, sub, stop) => {
      const r = h('div', 'run-item');
      const top = h('div', 'run-top');
      const mono = kind === 'shell' || kind === 'process'; // commands in mono, descriptions in sans
      const t = h('span', 'run-title' + (mono ? ' mono' : ''), title);
      t.title = title; // (cut short past two lines)
      top.append(h('span', 'run-kind k-' + kind.replace(/\W/g, ''), kind), t);
      if (stop) {
        const b = h('button', 'run-stop', 'Stop');
        b.title = stop.title;
        b.onclick = (ev) => ev.stopPropagation();
        holdToRun(b, stop.run);
        top.append(b);
      }
      r.append(top);
      if (sub) r.append(h('div', 'run-sub', sub));
      r.title = title;
      rows.push(r);
    };
    // The main thread is always listed, whatever it is doing.
    const st = sessionStatus(s);
    if (inTurn(s)) {
      row('main', s.state === 'waiting' ? context.waitingLabel() : ($('act-label').textContent || 'Working…'), a.turnStart ? `running for ${fmtSecs(secsSince(a.turnStart))}` : 'running');
    } else {
      row('main', st === 'detached' ? 'Detached' : st === 'draft' ? 'Not started' : 'Idle',
        st === 'detached' ? `${context.engines.of(s)?.label || s.engine} conversation is detached` : st === 'draft' ? 'starts when you send the first message' : 'waiting for your next message');
    }
    rows[0].classList.add('main-' + (inTurn(s) ? 'busy' : st));
    for (const t of a.tasks || []) {
      row(kindOf(t), t.description || t.id, taskFacts(t),
        alive(s) ? { title: 'Stop this task', run: () => context.call('stopTask', { sid: context.current, taskId: t.id }) } : null);
    }
    for (const p of a.procs || []) {
      row('process', procTitle(p), procFacts(p),
        { title: p.unit ? `Stop the systemd unit ${p.unit}` : 'Send SIGTERM to this process', run: () => context.call('killProc', { sid: context.current, pid: p.pid, unit: p.unit }) });
      if (p.unit) rows[rows.length - 1].title = `${p.unit}\n${p.cmd || ''}`;
    }
    if (context.aside.btw?.streaming != null && context.aside.btw.sid === context.current) row('btw', context.aside.btw.messages[0]?.text || 'side question', 'answering…');
    badge(rows.length - 1);
    for (const f of s.finishedTasks || []) {
      row(f.kind, f.title, `finished · ${ago(f.ended)}`);
      rows[rows.length - 1].classList.add('run-done');
    }
    box.append(...rows);
  }
  setInterval(() => { if (context.current && $('busy').hidden && document.visibilityState === 'visible') renderRunList(); }, 5000);
  $('runlist').addEventListener('holdend', () => setTimeout(renderRunList));

  // Background work of every session, for the sidebar colours (tasks/processes of other sessions).
  async function loadOverview() {
    const list = await context.call('overview', {}, { quiet: true });
    if (!list) return;
    for (const o of list) {
      const s = context.sessions[o.sid];
      if (!s) continue;
      const a = actOf(o.sid);
      if (!o.tasks) setTasks(o.sid, []);
      if (!o.procs) a.procs = [];
      if ((o.tasks && !a.tasks?.length) || (o.procs && !a.procs?.length)) loadActivity(o.sid);
    }
    schedule();
  }
  // (a hidden tab asks nothing: showing it again (comeBack) brings it up to date)
  setInterval(() => { if (document.visibilityState === 'visible') loadOverview(); }, 30000);
  setInterval(() => { if (!$('busy').hidden) renderActivity(); }, 1000);

  return {
    loadOverview,
    onActivity,
    loadActivity,
    renderActivity,
    showRailTab,
    get procFacts() { return procFacts; },
    get procTitle() { return procTitle; },
    get skew() { return skew; },
    set skew(value) { skew = value; },
    get actOf() { return actOf; },
    get fmtSecs() { return fmtSecs; },
    get railTab() { return railTab; },
    set railTab(value) { railTab = value; }
  };
}
