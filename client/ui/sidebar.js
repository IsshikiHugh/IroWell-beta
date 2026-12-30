// The sidebar's list of sessions: the folders registered on the server, each with its sessions (a dot for each one's
// state, how long since you and the agent last spoke), their right-click menus, adding a folder, and a folder's past
// sessions. Owns the folders and which of them are folded, the turn ends you have looked at, and the page's minute
// clock. Given the sessions (and which is open), the link, the engines, the dialog, and what opening, starting,
// adding or dropping a session does.
import { h, ago, imeKey } from './render.js';
import { logoSvg } from './logo.js';
import { $, alive, inTurn, isEv, meta, nativeId, identity } from './shared.js';
import { contextMenu, copyText, pointer } from './modal.js';
import { sessionColor } from './theme.js';
import { robotIcon } from './autohost.js';

// Three states: busy (green: working, or anything still running in the background), idle (yellow:
// alive with nothing running, safe to detach), detached (grey: no Claude process here any more).
export function sessionStatus(s) {
  if (s.draft) return s.pending ? 'busy' : 'draft';
  if (!alive(s)) return 'detached';
  const a = s.act;
  if (inTurn(s) || a?.tasks?.length || a?.procs?.length) return 'busy';
  return 'idle';
}

// Two clocks per session, from the event log:
//   user  – since you last sent Claude a message;
//   agent – since Claude's main process last finished a turn (yours or one it started itself,
//           e.g. a background report); '…' while it is in the middle of one.
// Kept as the events come (s.waits), not read from the log at every sidebar redraw: that is once a frame
// during a replay. Read again where the log changes other than at its end (a rewind, a transcript).
export function countWaits(s, e) {
  const w = (s.waits ??= { userSent: null, agentEnd: null, working: false });
  // (the conversation read again has the times it was said at)
  if (isEv(e, 'item') && e.ev.kind === 'user') w.userSent = e.ev.at || e.ts;
  else if (isEv(e, 'turn.start')) w.working = !e.past;
  else if (isEv(e, 'turn.end')) { w.agentEnd = (e.past && e.ev.at) || e.ts; w.working = false; }
  if (e.kind === 'user_text') { w.userSent = e.ts; w.working = true; }
  else if (e.kind === 'notify') w.working = true;
}
export function recountWaits(s) {
  s.waits = null;
  for (const e of s.events) countWaits(s, e);
}
export function waits(s) {
  const w = s.waits;
  return { userSent: w?.userSent ?? null, agentEnd: w?.agentEnd ?? null, working: !!w?.working && inTurn(s) };
}

export function createSidebar({ sessions, current, call, post, engines, forwarded, hostPart = () => null, tilde, skew, brandLogo, updateTabTitle, renderUsageCard, schedule,
  select, newDraft, addSession, dropFolder, openModal, closeModal }) {
  let folders = null; // the sidebar's directories, registered on the server (null until loaded)
  // The turn end you last looked at, per session: a later one is news until you open the session. The
  // server's daemon keeps it ('seen' events, and ahead of the log on every (re)load a { type: 'seen' } of
  // them all), so every page of that server agrees, in any tab, browser or computer.
  let seenEnds = {};
  function gotSeen(sid, end) {
    if (typeof end === 'number' && end > (seenEnds[sid] || 0)) { seenEnds[sid] = end; schedule(); }
  }
  function unseen(sid, end) {
    if (!end || end <= (seenEnds[sid] || 0)) return false;
    if (sid !== current()) return true;
    seenEnds[sid] = end; // the open session: you are looking at it
    call('seen', { sid, end }, { quiet: true });
    return false;
  }

  // All times on the page move together on one clock that ticks on the minute, so the rows never
  // change at different moments. `t` is an event's time, on the server's clock (see `skew`).
  let clockNow = Date.now();
  function since(t) {
    if (!t) return '—';
    const m = Math.max(0, Math.floor((clockNow - skew() - t) / 60000));
    if (m < 1) return 'now';
    if (m < 10) return `${m}m`;             // minute steps for the first 10 minutes
    if (m < 60) return `${m - (m % 5)}m`;   // then 5-minute steps
    const hrs = Math.floor(m / 60);
    return hrs < 24 ? `${hrs}h` : `${Math.floor(hrs / 24)}d`;
  }

  const collapsedDirs = new Set((() => { try { return JSON.parse(localStorage.getItem('iro-collapsed-dirs') || '[]'); } catch { return []; } })());

  setTimeout(function tick() {
    clockNow = Date.now();
    renderList();
    renderUsageCard();
    setTimeout(tick, 60000 - (Date.now() % 60000) + 50); // next wall-clock minute
  });

  // Folders are the directories registered on the server; each lists its sessions, most recently
  // active folder first, then the registered folders with nothing open.
  // (an answer that comes after a newer list, pushed or from an add or a remove, is dropped: it would undo it)
  let foldersGen = 0;
  function setFolders(list) { folders = list; foldersGen++; }
  async function loadFolders() {
    const gen = foldersGen;
    const r = await call('folders', {}, { quiet: true });
    if (r && gen === foldersGen) { setFolders(r); renderList(); }
  }
  const folderShown = (dir) => !folders || folders.includes(dir);
  const ICONS = {
    plus: '<svg viewBox="0 0 16 16" width="14" height="14"><path d="M8 3v10M3 8h10" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" fill="none"/></svg>',
    // the sidebar's waiting times: you (a person) and the agent (a robot)
    user: '<svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><circle cx="8" cy="5.2" r="2.7"/><path d="M2.8 14c.6-2.9 2.7-4.4 5.2-4.4s4.6 1.5 5.2 4.4"/></svg>',
    agent: '<svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="5" width="11" height="8.5" rx="2.2"/><path d="M8 5V2.4"/><circle cx="8" cy="2" r=".6" fill="currentColor"/><circle cx="5.8" cy="9.2" r=".9" fill="currentColor" stroke="none"/><circle cx="10.2" cy="9.2" r=".9" fill="currentColor" stroke="none"/></svg>',
    history: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 8a5.5 5.5 0 1 0 1.6-3.9"/><path d="M2.5 2.5v2.6h2.6"/><path d="M8 5v3.2l2 1.3"/></svg>',
  };
  const iconBtn = (cls, icon, title, onclick) => {
    const b = h('button', cls);
    b.type = 'button';
    b.innerHTML = ICONS[icon];
    b.title = title;
    b.onclick = (ev) => { ev.stopPropagation(); onclick(); };
    return b;
  };

  const SIDEBAR_MAX = 8;
  function renderList() {
    updateTabTitle();
    // A press in the list waits for its click: a list drawn anew between the press and the release lost the click.
    // (a press lasts a moment: one whose release never came here, held past that, holds nothing back)
    if (listHeld()) { if (!listOwed) { listOwed = true; setTimeout(listLetGo, LIST_HOLD + 20 - (performance.now() - listPressed)); } return; }
    // Drawn aside, and put in only if it differs from what shows: most updates change nothing here, and every new
    // row lost the hover, the tooltip and the keyboard focus, and started a folder's flash over.
    const list = h('div');
    const groups = new Map();
    // Each folder lists its sessions by last use, newest first: every live one, and detached ones
    // while the folder has fewer than SIDEBAR_MAX rows (the server remembers that many across restarts).
    // A stand-in (pending) is listed; the server's session it is about to become is not, until it does.
    const standIns = new Set(Object.values(sessions()).map((s) => s.pending?.sid).filter(Boolean));
    const byUse = Object.entries(sessions()).filter(([sid, s]) => (!s.draft || s.pending) && !standIns.has(sid) && folderShown(s.cwd))
      .sort(([ka, a], [kb, b]) => alive(b) - alive(a) || (kb === current()) - (ka === current()) || (b.lastActive || 0) - (a.lastActive || 0));
    const seen = new Set(); // sessions (by their own ids) already listed: a reattached session shows up once, as the live copy
    for (const [sid, s] of byUse) {
      if (nativeId(s) && seen.has(identity(s))) continue;
      if (nativeId(s)) seen.add(identity(s));
      if (!groups.has(s.cwd)) groups.set(s.cwd, []);
      const rows = groups.get(s.cwd);
      if (!alive(s) && rows.length >= SIDEBAR_MAX && sid !== current()) continue;
      rows.push([sid, s]);
    }
    for (const rows of groups.values()) rows.sort(([, a], [, b]) => (b.lastActive || 0) - (a.lastActive || 0));
    // A session hosted by another (Auto Host) sits right under that one, wherever its own folder is.
    const listed = [...groups.values()].flat(), under = new Map(); // host's sid -> [sid, s] of the session it hosts
    for (const [sid, s] of listed) {
      const p = hostPart(s);
      const host = p?.as === 'target' && listed.find(([, x]) => hostPart(x)?.as === 'host' && hostPart(x).e === p.e);
      if (!host) continue;
      under.set(host[0], [sid, s]);
      const rows = groups.get(s.cwd);
      rows.splice(rows.findIndex(([x]) => x === sid), 1);
      if (!rows.length) groups.delete(s.cwd); // (a folder it alone was open in: kept only if one of the sidebar's, below)
    }
    const hosted = new Set([...under.values()].map(([sid]) => sid));
    for (const d of folders || []) if (!groups.has(d)) groups.set(d, []);
    // A draft (a new session, before its first message) has no row: it shows up once that message starts it.
    for (const s of Object.values(sessions())) if (s.draft && !s.pending && !groups.has(s.cwd)) groups.set(s.cwd, []);
    if (!groups.size) list.append(h('div', 'side-empty', folders ? 'No folders yet. Add one with the button above.' : ''));
    let rings = false; // a dot sending out two rings (waiting on you, or a turn not looked at yet): the logo turns
    // Folders stay put: sorted by path, never by what is open or used last.
    for (const [dir, rows] of [...groups].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      const folder = h('div', 'folder' + (collapsedDirs.has(dir) ? ' collapsed' : '') + (flashed?.dir === dir && performance.now() - flashed.at < 1400 ? ' flash' : ''));
      folder.dataset.dir = dir;
      const head = h('div', 'folder-head');
      head.tabIndex = 0;
      const name = tilde(dir);
      const acts = h('span', 'folder-acts');
      acts.append(
        iconBtn('folder-btn', 'history', 'Past sessions in this folder', () => openHistory(dir)),
        iconBtn('folder-btn folder-new', 'plus', 'New session in this folder', () => newDraft(dir)),
      );
      // Folded, its rows don't show: a dot on the bar says one of them wants you (asks, or a turn not looked at yet).
      const all = rows.flatMap(([sid, s]) => [[sid, s], ...(under.has(sid) ? [under.get(sid)] : [])]);
      const calling = all.map(([sid, s]) => rowDot(sid, s)).find((d) => / st-ask| unseen/.test(d)) || '';
      head.append(h('span', 'folder-chev'), h('span', 'folder-name', name.split('/').filter(Boolean).pop() || name), h('span', 'folder-path', name),
        ...(calling ? [h('span', 'folder-call ' + calling)] : []), h('span', 'folder-n', all.length ? String(all.length) : ''), acts);
      head.title = `${dir}\nRight-click for more`;
      head.onkeydown = (ev) => { if (ev.target === head && (ev.key === 'Enter' || ev.key === ' ')) { ev.preventDefault(); head.onclick(); } };
      head.onclick = () => {
        if (collapsedDirs.has(dir)) collapsedDirs.delete(dir); else collapsedDirs.add(dir);
        saveCollapsed();
        // Flip the class on this element rather than rebuild the list: a fresh element has nothing to animate from.
        folder.classList.toggle('collapsed', collapsedDirs.has(dir));
      };
      head.oncontextmenu = (ev) => { ev.preventDefault(); folderMenu(dir, pointer(ev)); };
      folder.append(head);
      if (!rows.length) folder.append(h('div', 'folder-empty', 'Nothing open here'));
      for (const [sid, s] of all) {
        const row = sessionRow(sid, s, hosted.has(sid));
        if (row.rings) rings = true;
        folder.append(row);
      }
      list.append(folder);
    }
    const live = $('list');
    const sig = list.innerHTML;
    if (sig !== listSig) {
      listSig = sig;
      // (the keyboard focus, on the same row or button of the new list)
      const f = document.activeElement, fs = f?.closest('.sess'), ff = f?.closest('.folder');
      const where = !live.contains(f) ? null : fs?.dataset.sid ? `.sess[data-sid="${CSS.escape(fs.dataset.sid)}"]`
        : ff ? `.folder[data-dir="${CSS.escape(ff.dataset.dir)}"] ${f.matches('.folder-new') ? '.folder-new' : f.matches('.folder-btn') ? '.folder-btn:not(.folder-new)' : '.folder-head'}` : null;
      live.replaceChildren(...list.childNodes);
      if (where) live.querySelector(where)?.focus({ preventScroll: true });
      syncDots(live);
    }
    brandLogo.hold('rings', rings);
  }
  let listSig = '', listPressed = 0, listOwed = false; // (listPressed: when the press began)
  let flashed = null; // { dir, at }: the folder just added, flashing for 1.4 s, as long as the list is drawn again meanwhile
  $('list').addEventListener('pointerdown', () => { listPressed = performance.now(); });
  const LIST_HOLD = 400; // ms
  const listHeld = () => !!listPressed && performance.now() - listPressed < LIST_HOLD;
  function listLetGo() {
    if (listHeld()) return void setTimeout(listLetGo, 50); // (a timer can come a hair early)
    listPressed = 0;
    if (listOwed) { listOwed = false; renderList(); }
  }
  for (const ev of ['pointerup', 'pointercancel', 'click']) addEventListener(ev, () => {
    if (!listPressed) return;
    listPressed = 0;
    if (listOwed) { listOwed = false; setTimeout(renderList); } // (after the click this release makes)
  }, true);
  // The dot a session's row shows: its classes.
  function rowDot(sid, s) {
    const st = sessionStatus(s);
    // Waiting on you (a question or an approval): a yellow dot that breathes and sends out rings.
    if (s.state === 'waiting' && !s.closed) return 'dot st-ask';
    // A plain dot while Claude works. Rings are for a turn that is over: two until you have looked at it,
    // then one for as long as something still runs in the background.
    const stopped = alive(s) && !inTurn(s);
    const ring = !stopped ? '' : unseen(sid, waits(s).agentEnd) ? ' unseen' : st === 'busy' ? ' background' : '';
    return `dot st-${st}${ring}`;
  }
  // A session's row in the sidebar (`child`: hosted by the row above it, Auto Host: a corner arrow comes down from that
  // row's robot).
  function sessionRow(sid, s, child = false) {
    const st = sessionStatus(s);
    const row = h('div', `sess ${st}` + (sid === current() ? ' active' : '') + (child ? ' child' : ''));
    if (child) row.insertAdjacentHTML('afterbegin', '<svg class="host-arrow" width="12" height="21" viewBox="0 0 12 21" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 0v13a4 4 0 0 0 4 4h3.5M7.5 14.5l2.5 2.5-2.5 2.5"/></svg>');
    const color = sessionColor(s.color);
    // its leading bar; the default accent otherwise. A detached row not open goes grey whatever its colour (style/sidebar.css).
    if (color && !(st === 'detached' && sid !== current())) row.style.setProperty('--sc', color);
    row.dataset.sid = sid;
    row.tabIndex = 0;
    const t = h('div', 't');
    const w = waits(s);
    const dot = rowDot(sid, s);
    row.rings = / st-ask| unseen/.test(dot);
    const title = h('span', 'sess-title', s.title);
    title.title = s.title; // (cut short in the row)
    // (forwarded to Slack: the logo in place of the dot)
    const provider = h('span', 'sess-provider');
    const engine = engines.of(s);
    if (engine?.icon) { provider.innerHTML = engine.icon; provider.firstElementChild?.setAttribute('width', '10'); provider.firstElementChild?.setAttribute('height', '10'); }
    else if (engine) provider.append(h('span', 'sess-vendor', engine.vendor[0])); // (a vendor without a mark of its own: its initial)
    provider.title = engine ? `${engine.vendor} · ${engine.label}` : '';
    // (hosting another session, Auto Host: a robot in the dot's place, breathing as the dot would while it waits on you)
    const hosting = hostPart(s)?.as === 'host';
    t.append(forwarded(s) ? h('span', 'fwd-logo') : hosting ? robotIcon(`host-robot${/ st-ask/.test(dot) ? ' st-ask' : ''}`) : h('span', dot), title, provider);
    // Second line, symbols only (the dot already says busy / idle / detached / waiting on you):
    // the waiting times (person: you, robot: the agent) on the left, ⚙ and how many things run in the background on the right.
    const bg = (s.act?.tasks?.length || 0) + (s.act?.procs?.length || 0);
    const bgEl = h('span', 'sess-bg', bg ? `\u2699\uFE0E${bg}` : '');
    if (bg) bgEl.title = `${bg} running in the background (subagents, shells)`;
    const times = h('span', 'waits');
    const wait = (cls, icon, text, title) => {
      const el = h('span', cls);
      el.innerHTML = ICONS[icon];
      el.append(h('span', 'wait-t', text));
      el.title = title;
      return el;
    };
    times.append(
      wait('wait-user', 'user', since(w.userSent), 'You: time since you last sent the agent a message'),
      wait('wait-agent', 'agent', w.working ? '…' : since(w.agentEnd), w.working
        ? 'Agent: it is working on something right now'
        : 'Agent: time since its main process last finished a turn'));
    const m = h('div', 'm');
    m.append(times, bgEl);
    row.append(t, m);
    row.onclick = () => select(sid);
    row.onkeydown = (ev) => { if (ev.target === row && (ev.key === 'Enter' || ev.key === ' ')) { ev.preventDefault(); row.onclick(); } };
    row.oncontextmenu = (ev) => { ev.preventDefault(); if (!s.pending) sessionMenu(sid, pointer(ev)); };
    return row;
  }
  // The sidebar is rebuilt on every update, many times a minute while a session works, and each new dot
  // would start its animation over: the breathing and the rings jumped back mid-way. Every dot animation
  // runs on one clock instead (from the page's time origin), so a rebuilt dot carries on where the old one was.
  function syncDots(root) {
    for (const a of root.getAnimations({ subtree: true })) {
      if (a.animationName?.startsWith('dot-')) a.startTime = 0;
      else if (a.animationName === 'folder-flash' && flashed) a.startTime = flashed.at; // (a folder flashing goes on where it was)
    }
  }
  const saveCollapsed = () => { try { localStorage.setItem('iro-collapsed-dirs', JSON.stringify([...collapsedDirs])); } catch {} };

  // The logo as a mask its marks paint in their own colour (style/feed.css: .fwd-logo). (The SVG itself, put in the page,
  // drew nothing there: its masks are found by id.)
  document.documentElement.style.setProperty('--logo-mask', `url("data:image/svg+xml,${encodeURIComponent(logoSvg('#000', 'mask'))}")`);

  // Right-click on a folder.
  function folderMenu(dir, at) {
    const copy = () => copyText(dir, document.querySelector(`.folder[data-dir="${CSS.escape(dir)}"] .folder-name`) || $('list'), 'Path copied');
    contextMenu([
      { label: 'New session', run: () => newDraft(dir) },
      { label: 'Past sessions…', run: () => openHistory(dir) },
      { label: 'Copy path', run: copy },
      'sep',
      { label: 'Remove from sidebar', run: () => removeFolder(dir), hold: true, cls: 'danger' },
    ], at);
  }

  // Right-click on a session.
  function sessionMenu(sid, at) {
    const id = nativeId(sessions()[sid]);
    contextMenu([
      ...(id ? [{ label: 'Copy session ID', run: () => copyText(id, $('list'), 'Session ID copied') }] : []),
      { label: 'Archive', run: () => archiveSession(sid), hold: alive(sessions()[sid]), cls: 'danger', title: 'Hide it from the sidebar; Past sessions can reopen it' },
    ], at);
  }

  // Stops it if it runs and drops the row; the transcript stays, so Past sessions can reopen it.
  async function archiveSession(sid) {
    const s = sessions()[sid];
    if (!s) return;
    await call('archive', { sid });
  }

  // Unregisters the folder and detaches its sessions (the server does): Claude's memory of it stays on disk.
  async function removeFolder(dir) {
    const r = await call('removeFolder', { path: dir });
    if (!r) return;
    setFolders(r.folders);
    dropFolder(dir);
    renderList();
  }

  // Add a folder: type a path, or walk the server's directories by clicking (like VS Code's picker).
  async function openFolderPicker() {
    const body = openModal('Add a folder');
    body.classList.add('fp');
    const inp = h('input', 'fp-input');
    inp.value = '~/';
    inp.spellcheck = false;
    inp.autocomplete = 'off';
    inp.placeholder = 'Path on the server, e.g. ~/projects/app';
    const where = h('div', 'fp-where');
    const list = h('div', 'fp-list');
    const foot = h('div', 'fp-foot');
    const addBtn = h('button', 'primary', 'Add folder');
    foot.append(h('span', 'muted small', '↑ ↓ choose · Tab or click opens · Enter adds the highlighted row'), addBtn);
    body.append(inp, where, list, foot);
    let rows = [], index = 0, listed = { base: null, data: null, error: null }, gen = 0, recent = null;
    const split = () => { const v = inp.value, i = v.lastIndexOf('/'); return { base: v.slice(0, i + 1), prefix: v.slice(i + 1) }; };
    const go = (path) => { inp.value = path; refresh(); inp.focus(); };
    async function add(path) {
      const r = await call('addFolder', { path });
      if (!r) return;
      setFolders(r.folders);
      closeModal();
      if (collapsedDirs.delete(r.path)) saveCollapsed();
      flashed = { dir: r.path, at: performance.now() };
      listSig = ''; // (drawn with its flash)
      renderList();
      document.querySelector(`.folder[data-dir="${CSS.escape(r.path)}"]`)?.scrollIntoView({ block: 'nearest' });
    }
    addBtn.onclick = () => add(inp.value);
    async function refresh() {
      const my = ++gen;
      const { base, prefix } = split();
      if (listed.base !== base) {
        const { data = null, error = null } = await post('ls', { path: base || '~' });
        if (my !== gen) return;
        listed = { base, data, error };
      }
      if (inp.value === '~/' && !recent) {
        recent = ((await call('recentDirs', {}, { quiet: true })) || []);
        if (my !== gen) return;
      }
      draw(prefix);
    }
    function draw(prefix) {
      rows = [];
      const { data, error } = listed;
      where.textContent = error ? error : data ? data.path : '';
      where.classList.toggle('err', !!error);
      if (data && !prefix) {
        const on = (folders || []).includes(data.path);
        rows.push({ label: on ? `${tilde(data.path)} is already in the sidebar` : `Add ${tilde(data.path)}`, cls: 'fp-add', run: () => add(data.path), disabled: on });
        if (data.path !== '/') rows.push({ label: '..', cls: 'fp-up', run: () => go(tilde(data.path.slice(0, data.path.lastIndexOf('/')) || '/').replace(/\/?$/, '/')), tab: true });
      }
      if (data) {
        const p = prefix.toLowerCase();
        for (const d of data.dirs) {
          if (d.startsWith('.') && !prefix.startsWith('.')) continue;
          if (!d.toLowerCase().startsWith(p)) continue;
          const full = (data.path === '/' ? '/' : data.path + '/') + d;
          rows.push({ label: d + '/', cls: 'fp-dir' + ((folders || []).includes(full) ? ' added' : ''), run: () => go(split().base + d + '/'), tab: true });
          if (rows.length > 300) break;
        }
      }
      if (inp.value === '~/' && recent?.length) {
        const fresh = recent.filter((d) => !(folders || []).includes(d));
        if (fresh.length) rows.push({ head: 'Recent project folders on this host' });
        for (const d of fresh) rows.push({ label: tilde(d), cls: 'fp-recent', run: () => add(d) });
      }
      index = rows.findIndex((r) => !r.head && !r.disabled);
      if (prefix) index = rows.findIndex((r) => r.cls?.startsWith('fp-dir'));
      paint();
    }
    function paint() {
      list.innerHTML = '';
      rows.forEach((r, i) => {
        if (r.head) { list.append(h('div', 'fp-head', r.head)); return; }
        const el = h('div', `fp-row ${r.cls || ''}` + (i === index ? ' on' : '') + (r.disabled ? ' disabled' : ''), r.label);
        el.onmousedown = (ev) => ev.preventDefault();
        el.onclick = () => { if (!r.disabled) r.run(); };
        list.append(el);
        if (i === index) requestAnimationFrame(() => el.scrollIntoView({ block: 'nearest' }));
      });
    }
    const move = (d) => {
      const ok = rows.map((r, i) => (!r.head && !r.disabled ? i : -1)).filter((i) => i >= 0);
      if (!ok.length) return;
      const at = ok.indexOf(index);
      index = ok[(at + d + ok.length) % ok.length] ?? ok[0];
      paint();
    };
    inp.oninput = () => refresh();
    inp.onkeydown = (ev) => {
      if (imeKey(ev)) return; // (the input method's Enter and arrows pick its candidates)
      if (ev.key === 'ArrowDown') { ev.preventDefault(); move(1); }
      else if (ev.key === 'ArrowUp') { ev.preventDefault(); move(-1); }
      else if (ev.key === 'Tab') { ev.preventDefault(); const r = rows[index]; if (r?.tab) r.run(); }
      else if (ev.key === 'Enter') {
        ev.preventDefault();
        const r = rows[index];
        if (ev.metaKey || ev.ctrlKey || !r) add(inp.value); else r.run();
      }
    };
    inp.focus();
    inp.setSelectionRange(inp.value.length, inp.value.length);
    refresh();
  }
  $('addFolder').onclick = openFolderPicker;

  // Past sessions of one folder (or, with no folder, of the whole host).
  async function openHistory(dir) {
    if (typeof dir !== 'string') dir = undefined;
    const box = openModal(dir ? `Past sessions · ${tilde(dir)}` : 'Past sessions on this host');
    const bar = h('div', 'hbar');
    const filter = h('input', 'hfilter');
    filter.placeholder = dir ? 'Filter by title' : 'Filter by title or directory';
    const allLab = h('label', 'hall');
    const all = h('input');
    all.type = 'checkbox';
    allLab.append(all, 'include headless / automated runs');
    const engine = h('select'); engine.id = 'historyEngine';
    for (const { id, vendor } of engines.list) {
      const o = h('option', null, vendor), why = engines.missing({ engine: id }, 'history');
      Object.assign(o, { value: id, disabled: !!why, title: why });
      engine.append(o);
    }
    const own = sessions()[current()]?.engine; // (one switched off in Settings has no option here)
    engine.value = (!engines.missing(sessions()[current()] || {}, 'history') && engines.list.some((x) => x.id === own) && own) || engines.list.find((x) => !engines.missing({ engine: x.id }, 'history'))?.id || '';
    bar.append(engine, filter, allLab);
    const rows = h('div', 'hlist');
    box.append(bar, rows);
    let list = [], asked = 0, cursor = null;
    const load = async (more = false) => {
      const my = ++asked;
      rows.replaceChildren(meta('loading…'));
      const got = (await call('history', { engine: engine.value, all: all.checked, cwd: dir, cursor: more ? cursor : undefined })) || [];
      if (my !== asked) return; // the box was ticked again meanwhile: the newer answer draws
      list = [...(more ? list : []), ...(Array.isArray(got) ? got : got.data)];
      cursor = got.nextCursor;
      draw();
    };
    const draw = () => {
      rows.innerHTML = '';
      const q = filter.value.toLowerCase();
      const open = new Set(Object.values(sessions()).filter(s => alive(s) && nativeId(s)).map(identity));
      const past = list.filter(x => !open.has(identity(x)) && !(x.openAs && (!sessions()[x.openAs] || alive(sessions()[x.openAs]))));
      let shown = 0;
      for (const x of past) {
        if (q && !`${x.title} ${x.cwd}`.toLowerCase().includes(q)) continue;
        shown++;
        const row = h('div', 'hrow');
        const t = h('div', 't', x.title);
        row.append(t, h('div', 'm', [dir ? null : x.cwd || '(unknown directory)', x.gitBranch, ago(x.lastModified)].filter(Boolean).join(' · ')));
        row.onclick = () => {
          const sid = `past-${x.engine}-${nativeId(x)}`;
          addSession(sid, { ...x, state: 'ended', closed: true, dormant: true, events: [{ kind: 'created' }, { kind: 'closed' }] });
          closeModal(); select(sid);
        };
        rows.append(row);
      }
      if (cursor) { const more = h('button', null, 'Load more'); more.onclick = () => load(true); rows.append(more); }
      if (!shown) rows.append(meta(past.length ? 'Nothing matches.' : dir ? 'No past sessions in this folder.' : 'No past sessions.'));
    };
    filter.oninput = draw;
    all.onchange = engine.onchange = () => load();
    filter.focus();
    load();
  }

  return {
    renderList, gotSeen, setFolders, loadFolders, openHistory,
    folders: () => folders, now: () => clockNow,
    forgetSeen: () => { seenEnds = {}; }, // (the server's 'seen' come again with the log)
    unfold: (dir) => { if (collapsedDirs.delete(dir)) saveCollapsed(); },
  };
}
