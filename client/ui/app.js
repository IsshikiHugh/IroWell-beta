import { h, imeKey } from './render.js';
import { usagePanel, contextPanel } from './panels.js';
import { portsButton } from './ports.js';
import { leftRunningButton, gotLeftRunning } from './leftrunning.js';
import { createSkillsPage } from './skills.js';
import { createProgress } from './progress.js';
import { createTodo } from './todo.js';
import { createWidgets } from './widgets.js';
import { createPluginsPage } from './plugins.js';
import { openPicker, closePicker, pickerOpen } from './picker.js';
import { dragEdge } from './layer.js';
import { ask, tell } from './dialog.js';
import { holdToRun } from './hold.js';
import { richInput, REF } from './richinput.js';
import { initDiagrams } from './diagram.js';
import { LogoMotion } from './logo-motion.js';
import { createEngines } from './engines.js';
import { keyOf, matches } from './keys.js';
import { $, alive, inTurn, nonce, nativeId, identity, isEv, meta, covered, typingIn } from './shared.js';
import { OBJ, IMAGE_ONLY } from './message.js';
import { contextMenu, copyText, toast, createModal } from './modal.js';
import { createTheme } from './theme.js';
import { createLink } from './link.js';
import { sessionStatus, countWaits, recountWaits, createSidebar } from './sidebar.js';
import { createForward } from './forward.js';
import { createAside } from './aside.js';
import { createApprovals } from './approvals.js';
import { createLive } from './live.js';
import { createModel } from './model.js';
import { createTurns } from './turns.js';
import { createComposer } from './composer.js';
import { createActivity } from './activity.js';
import { createStatus } from './status.js';
import { createPages } from './pages.js';
import { createCommands } from './commands.js';
import { createConversationMenu } from './conversation-menu.js';

// The dialog (one at a time), with what closing it also does.
const { openModal, closeModal, leaveModal, onClose: onModalClose, onLeave: onModalLeave } = createModal();
// The logo before the name in the sidebar, in currentColor (the sidebar's accent). It turns while something loads
// (the server being reached, the usage page with nothing to draw yet, its sync bar under way) and while a session's
// dot sends out rings (something new for you), and once when it or the name is clicked.
const brandLogo = new LogoMotion(document.querySelector('.brand-logo') || document.createElement('span'), 'brand-logo');
brandLogo.hold('connect', true); // (the page starts "connecting…")
document.querySelector('.brand-name')?.addEventListener('click', () => brandLogo.once());
// Commands to the client and the server, and the event stream from them (onStream, below).
const { post, call, openStream, showServer, mediaSrc, allowPeer, serverId, token, connected, setConnected, setServer, peerDone } = createLink({
  sessionOf: (sid) => sessions[sid], onStream: (d) => onStream(d), brandLogo, setConn: (...a) => setConn(...a) });

let sessions = {};            // sid -> { engine, nativeSessionId, cwd, title, state, choice, settings, events: [] }
// The Tasks list's names for the kinds of background task.
const TASK_KIND = { local_bash: 'shell', local_agent: 'subagent' };
let syncedAt = 0; // when the event log last started replaying (connect, reconnect)
let replaying = false; // from a 'reset' until the client's copy of the log has been replayed (its status follows it)
let lastSeq = 0, current = null, wantNonce = null, wantFrom = null, restoreSid = null, restoreId = null;
const INPUT_PLACEHOLDER = document.getElementById('input').getAttribute('aria-placeholder');
let wantDraft = null;         // the draft being turned into a real session by its first message
let remoteHome = null;        // $HOME on the server, for ~/ paths
const tilde = (p) => (remoteHome && (p === remoteHome || p.startsWith(remoteHome + '/')) ? '~' + p.slice(remoteHome.length) : p);
// What is typed into each session's input (text and images) while another session is open; every
// session has its own. Keyed by the session's own id (its engine's) once there is one, so it survives a reattach
// or a daemon restart (both give the session a new sid).
const buffers = {};           // key -> { text, attachments, skills }
const bufKey = (sid) => nativeId(sessions[sid]) ? identity(sessions[sid]) : sid;


// Dropdown looks: a coloured dot per permission mode, signal bars for effort.
function modeView(opt) {
  const d = h('span', 'dd-mode');
  d.append(h('span', 'mode-dot m-' + (opt.dataset.tone || opt.value)), h('span', 'dd-label', opt.textContent));
  return d;
}
function modeItem(opt) {
  const d = h('span', 'dd-rich');
  d.append(modeView(opt), h('span', 'dd-desc', opt.title || ''));
  return d;
}


// The open session's progress list, at the foot of the rail once the session has started one.
// (the anchors make room for it, unless you scrolled them to look further up: then they stay there)
// (a session's own id: its engine's id for it)
const progress = createProgress({ call, sessionId: () => nativeId(sessions[current]),
  onResize: () => { if (turns.placeNewestAnchor.at == null || Math.abs($('rail').scrollTop - turns.placeNewestAnchor.at) <= 2) placeNewestAnchorSoon(); } });
// Your own to-do list for the open session, in the rail's Todo tab.
const todo = createTodo({ call, sessionId: () => nativeId(sessions[current]) });
// The engines that follow the contract (server/engines): what they can do, and the controls drawn from it.
const engines = createEngines({ call, open: () => ({ s: sessions[current], sid: current }), defaults: (id) => appSettings?.engineDefaults?.[id] || {}, mount: (el) => $('sb-ctx').before(el),
  changed: (list) => { renderControls(); if (list && sessions[current]?.draft && !sessions[current].pending) renderFeed(); usageEngines(); }, ask, toast, modeView, modeItem });
// Every engine a session can start on, and what the page calls it.
const engineList = () => engines.list;
// The buttons of a segmented control of the engines (a draft's, the usage page's, the model panel's providers), each
// with its `label(engine)`: `on`'s marked; a click picks one (`pick(id)`). Pressed or not, or (`tabs`) tabs, which
// the control marks selected itself.
function engineSeg(on, label, pick, tabs = false) {
  return engineList().map((e) => {
    const b = h('button', e.id === on ? 'active' : null, label(e));
    b.type = 'button'; b.dataset.engine = e.id;
    if (tabs) b.setAttribute('role', 'tab'); else b.setAttribute('aria-pressed', String(e.id === on));
    b.onclick = () => pick(e.id);
    return b;
  });
}
// The folder remembers the draft's engine, and the draft takes that engine's defaults.
function switchEngine(s, engine) {
  if (!s?.draft || s.pending || s.engine === engine) return;
  Object.assign(s, { engine, choice: undefined });
  composer.selectedSkills = []; hidePopup();
  localStorage.setItem(`iro-engine:${serverId()}:${s.cwd}`, engine);
  renderFeed();
}

// ---------------------------------------------------------------- event stream

// The UI Skills page (Settings → UI skills): the system prompt (IroWell's part and the user's style) and the skills.
const skillsPage = createSkillsPage({ call, post, openModal, ask, serverId });
// The Plugins page (Settings → Plugins): which servers each plugin's widget shows on.
const pluginsPage = createPluginsPage({ call, post, openModal, onChange: () => widgets.reload() });
let serverName = '';     // "local", or the remote host's name, for the tab's title
// The picker connected this tab to `id`: nothing of the previous server carries over.
function switchServer(id) {
  if (id === serverId()) return;
  setServer(id);
  forgetServer();
  openStream();
  widgets.reload(); // (the plugins it shows are the new server's)
}
const pickServer = (required = false) => openPicker({ post, required, onPick: switchServer });

function onStream(d) {
  if (d.type === 'reset') {
    // History follows as separate messages; reselect the open session when it reappears.
    // Drafts live only in this page, so they survive a reconnect.
    // (a stand-in the server already has a session for is replayed as that session)
    saveReading(); // (the open session's place, for when the replay draws it again)
    const keep = sessions[current]?.draft && !sessions[current].pending?.sid ? current : null;
    restoreSid = keep ? null : sessions[current]?.pending?.sid || current;
    restoreId = keep ? null : identity(sessions[current]); // a restarted daemon lists it under a new sid
    sessions = Object.fromEntries(Object.entries(sessions).filter(([, s]) => s.draft && !s.pending?.sid));
    lastSeq = 0; current = keep; syncedAt = Date.now(); forgetSeen(); aside.btwTexts.clear(); replaying = true;
    setConnected(false); // until the status after the log: as it comes up, folders, limits and settings load again
    renderList(); renderFeed();
    // Nothing open to come back to (a fresh page, a client restart): the plan usage page, not whichever
    // session the history happens to list first.
    if (!keep && !restoreSid && !restoreId && $('usageView').hidden) showUsagePage({ quiet: true });
  } else if (d.type === 'transport') {
    const was = connected(), up = d.up && !d.older; // (an older server: only its update is offered)
    if (d.target && d.target !== serverId()) setServer(d.target); // (the server picked last)
    if (d.home && d.home !== remoteHome) { remoteHome = d.home; renderList(); }
    // Your initial on your messages (the first letter of the host's user name; "Y" for "you" without one).
    const initial = [...(d.user || '').trim()][0]?.toUpperCase() || 'Y';
    document.documentElement.style.setProperty('--me', JSON.stringify(initial));
    serverName = d.target ? d.host : ''; // "local" for this machine, not its host name
    updateTabTitle();
    const doing = d.deploy === 'install' ? `installing IroWell on ${d.host}…` : `updating ${d.host}…`;
    // Getting to the server (connecting, reconnecting, or an install or update under way): the logo turns. Not when
    // it waits for you (no server picked, the server stopped, IroWell to install).
    brandLogo.hold('connect', !!d.target && (!!d.deploying || (!d.up && !d.stopped && d.deploy !== 'install')));
    setConn(up, !d.target ? 'no server picked' : d.deploying ? doing : d.older ? `${d.host} · older IroWell` : d.up ? d.host : d.stopped ? `server stopped on ${d.host}` : d.deploy === 'install' ? `IroWell is not on ${d.host} yet` : `reconnecting to ${d.host}…`, d.error, d);
    // No server yet: the picker, which can't be dismissed until one is picked.
    if (!d.target && !pickerOpen()?.dataset.required) pickServer(true);
    else if (d.target && pickerOpen()?.dataset.required) closePicker();
    // Only as it comes up: a status comes for every step of a deploy, a port change and more, and the
    // progress list drawn again would drop an item being reworded or dragged. (What every session runs in the
    // background is asked at once: the log is in, and a dot would show idle until the answer.)
    if (up && !was) { engines.load(); recheckBtw(); loadOverview(); loadFolders(); loadLimits(); loadSettings(); progress.sync(true); todo.sync(true); loadLeftRunning(); loadForward(); }
    // (the log replayed meanwhile: the open session is drawn now, once, from its last turns)
    if (replaying) { replaying = false; if (current && sessions[current]) opened(current); else renderFeed(); }
  } else if (d.type === 'peerAllow') allowPeer(d);
  else if (d.type === 'peerAllowDone') peerDone(d.id);
  else if (d.type === 'seen') {
    for (const [sid, end] of Object.entries(d.ends || {})) gotSeen(sid, end);
  } else if (d.type === 'event' && d.seq > lastSeq) {
    lastSeq = d.seq;
    apply(d);
  } else if (d.type === 'partial') {
    if (d.op === 'tick' || d.op === 'tasks') onActivity(d);
    else if (d.op === 'folders') { setFolders(d.folders); renderList(); }
    else if (d.op === 'leftRunning') { leftPushes++; gotLeftRunning(d.list); }
    else if (d.op === 'limits') gotLimits(d.limits, d.engine, d.other);
    else if (d.op === 'usageSync') gotUsageSync(d.sync);
    else if (d.op === 'settings') gotSettings(d.settings);
    else if (d.op === 'btw' || d.op === 'btw-done') btwPartial(d);
    else if (d.op === 'engine') engineSaid(d);
    else if (d.op === 'progress') progress.onPartial(d);
    else if (d.op === 'todo') todo.onPartial(d);
    else if (d.op === 'cleared' || d.op === 'branched') queuedRan(d);
    else if (d.op === 'unsent-input' && sessions[d.sid]) putBackInto(d.sid, d.text, [], [], d.parts, d.skills);
    else if (d.op === 'forward') gotForward(d.forward);
    else if (d.op === 'text') itemText(d);
  } else if (d.type === 'error') {
    tell(d.text);
  }
}
showServer();
openStream();

// The browser tab: "IroWell at <server>", with a bell in front while any session waits on you
// (a question or an approval), so a tab in the background shows it.
function updateTabTitle() {
  const asking = Object.values(sessions).some((s) => s.state === 'waiting' && !s.closed);
  const t = (asking ? '\u{1F514} ' : '') + 'IroWell' + (serverName ? ' at ' + serverName : '');
  if (document.title !== t) document.title = t;
}

// ⏻: the same one each time (a hold on it goes on through a status that draws the line again).
let stopBtn = null;
// An engine that isn't signed in on the server: every turn would end at once. Said up front for the engine of the session
// shown (none: of a new one), with Log in (its account panel) and, where the engine has one, the command that signs in
// from a terminal there. It goes by itself once the server sees the sign-in.
let signinOf = { host: '', signins: {} };
const signinFor = () => { const id = sessions[current]?.engine || appSettings?.defaultEngine || engineList()[0]?.id; return signinOf.signins[id]?.signedIn === false ? id : ''; };
function renderSignin() {
  document.getElementById('loginNotice')?.remove();
  const id = signinFor(), x = signinOf.signins[id];
  if (!id) return;
  const box = h('div', 'conn-login');
  box.id = 'loginNotice';
  box.dataset.engine = id;
  const btn = h('button', 'primary', 'Log in');
  btn.id = 'loginBtn';
  btn.onclick = () => showAccount(id);
  box.append(h('b', null, `${engines.of(id)?.label || x.label || id} is not logged in`), h('span', null, ` on ${signinOf.host}.`), btn);
  if (x.command) {
    const cmd = h('code', null, x.command);
    cmd.title = 'Click to copy';
    cmd.onclick = () => copyText(x.command, cmd);
    box.append(h('span', 'muted', 'Or run this there in a terminal; this notice goes away by itself:'), cmd);
  }
  $('conn').append(box);
}
function setConn(up, text, error, t = {}) {
  const was = connected();
  setConnected(up);
  if (up && !was && current && sessions[current]?.dormant) loadTranscript(current); // asked for before the connection was up
  if (up && !was && !$('usageView').hidden && !status.redrawUsagePage) showUsagePage({ quiet: true }); // (opened before it was)
  const c = $('conn');
  c.innerHTML = '';
  // One line under the name: the dot and the server (cut short when it does not fit), then the buttons.
  // The server is itself the button that picks another one (the look of Model and Effort in the status line).
  const line = h('div', 'conn-line');
  const label = h('span', 'conn-text', text);
  const server = h(t.target ? 'button' : 'span', t.target ? 'dd-btn conn-server' : 'conn-server');
  server.append(h('span', 'dot ' + (up ? 'up' : 'down')), label);
  if (t.target) {
    server.id = 'switchServer';
    server.type = 'button';
    server.title = `${text}\nConnect to another server (this machine, or a host from ~/.ssh/config)`;
    server.onclick = () => pickServer();
  } else label.title = text;
  line.append(server);
  c.append(line);
  // A server reached over ssh: its ports at localhost on this computer (ui/ports.js).
  const ports = portsButton(t, { openModal, closeModal, post, onClose: onModalClose });
  if (ports) line.append(ports);
  // What sessions that have ended left running (ui/leftrunning.js): there while there is any.
  line.append(leftRunningButton({ openModal, closeModal, post, onClose: onModalClose, tilde: (p) => tilde(p), facts: (p) => activity.procFacts(p), title: activity.procTitle }));
  if (up && !t.deploying) {
    if (!stopBtn) {
      stopBtn = h('button', 'conn-icon conn-stop', '⏻');
      stopBtn.id = 'stopServer';
      stopBtn.title = 'Stop the server (closes every session and stops what they run; they reattach when you send to them)';
      stopBtn.setAttribute('aria-label', 'Stop the server');
      holdToRun(stopBtn, () => call('shutdown'));
    }
    line.append(stopBtn);
  }
  if (t.stopped) {
    const b = h('button', 'conn-update', 'Start server');
    b.id = 'startServer';
    b.onclick = () => call('start');
    c.append(b);
  }
  // Install (a host without IroWell; the client tries once by itself), or Reconnect: an update (newer
  // code in this client, or a newer Claude Code) is installed by the client on its own, and this one
  // click (or reloading the page) switches to it.
  // The switch under way: its steps as a bar (done, the one it is at, to come) and what that step is.
  if (t.deploying && t.progress) {
    const p = h('div', 'uc-meter conn-progress');
    p.id = 'updateProgress';
    const top = meterTop(t.progress.text + '…', `${t.progress.at}/${t.progress.of}`, 'div');
    const bar = h('div', 'conn-steps');
    for (let i = 1; i <= t.progress.of; i++) {
      const seg = h('span', 'uc-bar');
      if (i <= t.progress.at) seg.append(h('span', 'uc-fill' + (i === t.progress.at ? ' now' : '')));
      bar.append(seg);
    }
    p.append(top, bar);
    c.append(p);
  } else if (t.canDeploy || t.ready || t.retry || t.deploying) {
    const install = t.deploy === 'install';
    const b = h('button', 'conn-update', t.deploying ? (install ? 'Installing…' : 'Reconnecting…') : install ? 'Install server' : t.retry ? 'Try again' : 'Reconnect to update');
    b.id = 'updateServer';
    b.disabled = !!t.deploying;
    b.title = install ? 'Install IroWell (this client’s server code, with the agents it runs) on the host'
      : t.retry ? 'Try the update again. Running sessions move over as they go idle.'
      : `${t.stale || 'A new version is ready.'} Running sessions move over as they go idle.`;
    b.onclick = () => call('deploy');
    c.append(b);
  } else if (t.target && !up && !t.stopped) {
    // Being connected again (after a drop, or an attempt that hangs): now, instead of waiting for the next try.
    const b = h('button', 'conn-update', 'Reconnect now');
    b.id = 'reconnectNow';
    b.title = 'Drop the attempt under way and connect again at once';
    b.onclick = () => { b.disabled = true; call('reconnect').finally(() => { b.disabled = false; }); };
    c.append(b);
  }
  if (error && !t.deploying) c.append(h('div', 'conn-err', error));
  signinOf = { host: t.host === 'local' ? 'this machine' : t.host, signins: up ? t.signins || {} : {} };
  renderSignin();
  renderControls();
}
// (a server from before Left running answers with an error, and so does one whose process scan failed: what
// shows stays, none on a fresh page. A list the server sent meanwhile is newer than this answer)
let leftPushes = 0;
async function loadLeftRunning() {
  const n = leftPushes;
  const list = await call('leftRunning', {}, { quiet: true });
  if (list && leftPushes === n) gotLeftRunning(list);
}
// Another server was picked: its sessions, folders, models and limits replace this one's.
function forgetServer() {
  engines.reset();
  closeBtw();
  showPage(null);
  closeFloating(false); closeModal();
  conversationMenu.resources.reset();
  for (const k of Object.keys(buffers)) delete buffers[k];
  aside.btwTexts.clear();
  sessions = {};
  current = null; restoreSid = null; restoreId = null; wantNonce = null; wantDraft = null;
  lastSeq = 0; setFolders(null); remoteHome = null; activity.skew = 0;
  appSettings = null;
  status.levels.clear();
  // Forward mode is the old server's: until the new one says otherwise (loadForward), none. Kept, the page stayed
  // dimmed over a server that never came up.
  forgetForward();
  gotLeftRunning([]);
  clearComposer();
  progress.reset();
  todo.reset();
  renderList(); renderFeed();
}

function apply(e) {
  if (e.kind === 'created') {
    sessions[e.sid] = { engine: e.engine, nativeSessionId: nativeId(e),
      cwd: e.cwd, title: e.title, state: 'idle', choice: e.choice || {}, events: [],
      dormant: !!e.dormant, lastActive: e.lastActive || e.ts, color: e.color, keepTitle: e.keepTitle };
    if (wantNonce && e.nonce === wantNonce) {
      wantNonce = null;
      // A session shown before the server had it (a new one, a branch) becomes this one once its first
      // message or copied conversation is in too (openPending): no half-drawn page in between.
      if (sessions[wantDraft]?.pending) sessions[wantDraft].pending.sid = e.sid;
      // It opens only if you are still where you asked for it: a session you moved to meanwhile (a
      // new draft with text in it, say) keeps the page and the input.
      else if (current === wantFrom) current = e.sid;
      wantDraft = null;
    } else if (e.sid === restoreSid) { current = e.sid; restoreSid = restoreId = null; }
    // (a restarted daemon lists it again, detached, under a new sid)
    else if (restoreId && e.dormant && identity(sessions[e.sid]) === restoreId) { current = e.sid; restoreId = null; }
  }
  if (e.kind === 'archived') { // every copy of the row goes, live or detached
    for (const [k, x] of Object.entries(sessions)) {
      if (k !== e.sid && !(nativeId(e) && identity(x) === identity(e))) continue;
      delete buffers[bufKey(k)];
      delete sessions[k];
      if (current === k) current = null;
    }
    if (!current) renderFeed();
    schedule();
    return;
  }
  if (e.kind === 'seen') return gotSeen(e.sid, e.end); // (not part of the conversation)
  const s = sessions[e.sid];
  if (!s) return;
  if (isEv(e, 'turn.end') && !e.past) s.lastActive = e.ts;
  if (s.streams) dropStreams(s, e);
  if (isEv(e, 'settings')) { s.settings = { ...s.settings, ...e.ev.settings }; pendingUi.controls = true; schedule(); return; }
  if (isEv(e, 'context')) return; // (the session's stats say it)
  if (e.kind === 'narrow') { (s.narrowed ??= {})[e.feature] = e.why; pendingUi.controls = true; schedule(); return; }
  if (e.kind === 'state') s.state = e.state;
  if (e.kind === 'suggest') { s.suggestion = e.text; if (e.sid === current) updateGhost(); return; }
  if (e.kind === 'stats') { const { type, seq, sid: _, ts, kind, ...st } = e; s.stats = st; s.statsTold = (s.statsTold || 0) + 1; if (e.sid === current) renderControls(); return; }
  if (e.kind === 'queue') { s.queue = e.items; if (e.sid === current) renderQueue(); return; }
  if (e.kind === 'user_text') { s.suggestion = null; s.lastActive = e.ts; s.unsentAt = 0; }
  countWaits(s, e);
  if (e.kind === 'init') {
    if (nativeId(e)) {
      s.nativeSessionId = nativeId(e);
      if (buffers[e.sid]) { buffers[identity(s)] = buffers[e.sid]; delete buffers[e.sid]; } // now keyed by it
    }
    if (e.sid === current) { progress.sync(); todo.sync(); } }
  if (e.kind === 'meta') {
    if ('title' in e) s.title = e.title;
    if ('color' in e) s.color = e.color;
    if ('choice' in e) s.choice = e.choice;
  }
  if (e.kind === 'closed') s.closed = true;
  // A reattached or branched session first gets its earlier conversation, up to the divider: not new messages
  if (e.kind === 'created') s.pastLoading = !!e.resumed;
  if (e.kind === 'sys' && (e.subtype === 'resumed' || e.subtype === 'branched')) s.pastLoading = false;
  if (e.kind === 'unsent') { // a message taken back before Claude got it (Stop right after sending it): as if never sent
    s.events = s.events.filter((x) => !((x.kind === 'user_text' || x.kind === 'notify') && x.uuid === e.uuid));
    if (s.act) s.act.turnStart = null;
    s.unsentAt = Date.now(); // (the logo under the feed stops at once, not at the end of its turn: syncThinking)
    recountWaits(s);
    if (e.text != null && e.text !== IMAGE_ONLY && !replaying) putBackInto(e.sid, e.text, [], [], e.parts, e.skills); // (its CLI ended: no page asked for it, each one puts it back)
    schedule();
    if (e.sid === current && !replaying) renderFeed();
    return;
  }
  if (e.kind === 'rewound') { // the turns from that message on are gone from the conversation
    s.events = s.events.filter((x) => x.seq < e.from);
    s.events.push(e);
    recountWaits(s);
    schedule();
    if (e.sid === current && !replaying) renderFeed();
    return;
  }
  s.events.push(e);
  schedule();
  // (while the log replays, the open session is drawn once at its end, from its last turns: see 'transport')
  if (e.sid === current && !replaying) {
    if (e.kind === 'created') opened(e.sid); // (asked for here, or the one open before a reconnect)
    else {
      pendingUi.stick ??= turns.following();
      appendEvent(e);
      const sent = e.kind === 'user_text' && turns.view?.turn?.seq === e.seq;
      // a new message is pinned at the top (not the log replayed right after a (re)connect, nor the earlier
      // conversation of a reattached session: that scrolled smoothly past every turn, for seconds)
      // (not one that comes while you read further up, a queued message's or another page's: only one just sent here)
      if (sent && !s.pastLoading && !replaying && Date.now() - syncedAt > 2000
        && (!turns.scrolledUp || Date.now() - turns.sentAt < 15000)) {
        // The scroll to the bottom of a just reattached session's log is still waiting for the next frame, and the
        // feed sits at the top: start from where that scroll ends (its last turn), so it does not cross the whole log
        const prev = turns.view.turns.at(-2)?.sec;
        if (pendingUi.stick && prev) { fitFeedPad(); turns.feed().scrollTop = turns.pinTop(turns.feed(), prev); }
        jumpToTurn(turns.view.turn.sec); pendingUi.stick = false;
      }
    }
    pendingUi.controls = true;
    if (e.kind === 'user_text') { const a = activity.actOf(e.sid); a.turnStart ??= Date.now() - activity.skew; a.tickAt = Date.now(); }
    if (isEv(e, 'turn.start') && !e.past) { const a = activity.actOf(e.sid); a.turnStart ??= e.ts; a.tickAt = Date.now(); }
    if (isEv(e, 'turn.end')) activity.actOf(e.sid).turnStart = null;
  }
  // (a text or thinking that begins: what comes of it is typed into its place)
  if (isEv(e, 'item') && e.ev.phase === 'start' && e.ev.kind !== 'tool') streamed({ op: 'start', sid: e.sid, block: e.ev.kind, parent: e.ev.parent }, replaying);
  if (e.kind === 'user_text' || (e.kind === 'sys' && e.subtype === 'branched')) {
    const stand = Object.keys(sessions).find((k) => sessions[k].pending?.sid === e.sid);
    if (stand) openPending(stand, e.sid);
  }
}

// ---- sessions shown before the server has them
// A new session (its first message sent) and a branch show at once, as a stand-in: a draft with
// `pending` ({ kind: 'new' | 'branch', text, images, at, sid }), drawn as the session will look. When the
// server's session is ready, it takes the stand-in's place; if the server refuses, the stand-in goes
// (a new session back to a draft with its message in the input again).
function openPending(stand, sid) {
  if (buffers[stand]) { buffers[bufKey(sid)] = buffers[stand]; delete buffers[stand]; }
  delete sessions[stand];
  if (current === stand) opened(sid);
  schedule();
}
// Asks the server (`type`: 'new' or 'branch', with `body`) for the session the stand-in `stand` shows. A
// refusal takes the stand-in away (failPending, back to `back`). (undefined is call()'s refusal: an answer
// of null is still a yes.)
async function startPending(stand, type, body, back) {
  wantNonce = nonce(); wantFrom = stand; wantDraft = stand;
  const r = await call(type, { ...body, nonce: wantNonce });
  if (r === undefined) {
    if (wantFrom === stand) { wantNonce = null; wantDraft = null; }
    failPending(stand, back);
  } else openPendingLate(stand, r?.sid);
  return r;
}
// The server said yes, but what it opens with never came (a reconnect in between, say): open it anyway.
function openPendingLate(stand, sid) {
  setTimeout(() => { if (sessions[stand]?.pending && sid && sessions[sid]) openPending(stand, sid); }, 1500);
}
function failPending(stand, back) {
  const d = sessions[stand];
  if (!d?.pending) return;
  if (d.pending.kind === 'new') {
    const { typed: text, attachments: sent, skills = [] } = d.pending; // what you typed (not the stand-in text an image alone is sent with)
    d.pending = null;
    if (!d.keepTitle) d.title = 'New session';
    // (before what was typed there since, open or left meanwhile)
    putBackAt(stand, { text, attachments: sent, skills });
    if (current === stand) renderFeed();
    return renderList();
  }
  const kept = buffers[stand];
  delete buffers[stand]; delete sessions[stand];
  if (current !== stand) {
    // What the branch kept in its input goes back to the session it branched from, after that one's own.
    if (kept && sessions[back]) {
      if (current === back) putBack(kept.text, kept.attachments, undefined, kept.skills);
      else putBackAt(back, kept, { after: true });
    }
    return renderList();
  }
  current = null;
  if (!sessions[back]) { renderList(); renderFeed(); return; }
  // What was typed while the branch was starting comes along, after what that session kept in its input.
  const text = composer.input.value, images = composer.attachments, skills = composer.selectedSkills;
  select(back);
  putBack(text, images, undefined, skills);
}

// The sidebar, the controls and the scroll position are redrawn once per frame, not once per event:
// a reconnect replays the whole event log, and redrawing the sidebar for each of tens of thousands of
// events (each redraw scanning every session's events) froze the page for seconds to minutes.
const pendingUi = { raf: 0, stick: null, controls: false };
// The open session is a detached copy of one that runs again under another sid (reattached here,
// in another tab, or before this page loaded, when the replay's first session gets picked): open
// the live copy. The sidebar hides such copies, so leaving one open would show a ghost row.
function staleCopyTwin() {
  const s = sessions[current];
  if (!s || s.draft || !nativeId(s) || alive(s)) return null;
  return Object.keys(sessions).find((k) => k !== current && identity(sessions[k]) === identity(s) && alive(sessions[k])) || null;
}
function schedule() {
  if (!pendingUi.raf) pendingUi.raf = requestAnimationFrame(flushUi);
}
function flushUi() {
  const { stick, controls } = pendingUi;
  Object.assign(pendingUi, { raf: 0, stick: null, controls: false });
  const twin = staleCopyTwin();
  if (twin) { opened(twin); return renderList(); }
  renderList();
  if (controls) renderControls(); // first: it can change the feed's height
  if (turns.view) { fitFeedPad(); holdPin(); } // the reply fills the blank space below
  if (stick && !turns.pinned) turns.scrollDown();
}

// ---------------------------------------------------------------- sidebar / header

// The sessions' list, by folder, and the page's minute clock.
const { renderList, gotSeen, setFolders, loadFolders, openHistory, folders, now: clockNow, forgetSeen, unfold } = createSidebar({
  sessions: () => sessions, current: () => current, call, post, engines, forwarded: (s) => forwarded(s), tilde, skew: () => activity.skew, brandLogo, updateTabTitle,
  renderUsageCard, schedule, select, newDraft, addSession, dropFolder, openModal, closeModal });
// Forward mode: the open session's conversation goes on in a Slack thread.
const { forwarded, loadForward, gotForward, canForward, renderForward, toggleForward, forget: forgetForward } = createForward({
  sessions: () => sessions, current: () => current, connected, call, reopen, renderControls, renderList,
  typed: () => composer.input.value.trim() || composer.attachments.length, sendTyped: () => sendNow() });

// send(), for the message typed before forwarding began.
async function sendNow() {
  const s = sessions[current];
  const text = composer.input.value;
  const images = composer.attachments.map(({ media_type, data }) => ({ media_type, data }));
  remember(text);
  const ok = await call('send', { sid: current, text: text.trim() ? text : IMAGE_ONLY, images });
  if (ok !== undefined && sessions[current] === s && composer.input.value.startsWith(text)) clearComposer(composer.input.value.slice(text.length).replace(/^\s*\n/, ''));
}

// A new session starts with the defaults from Settings (model, effort, permissions, kept on the server per
// engine); one of them left unset follows the engine's own configuration. What you pick in a draft (its `choice`)
// stays (engines.js). A session cleared from another one starts with that one's.
let appSettings = null; // from the server: { engineDefaults: { <engine>: { model, effort, access } }, usageInterval, intervals }
async function loadSettings() {
  const st = await call('getSettings', {}, { quiet: true });
  if (st) gotSettings(st);
}
function gotSettings(st) {
  const interval = appSettings?.usageInterval;
  appSettings = st;
  if ('color' in st) gotThemeColor(st.color);
  if (sessions[current]?.draft) renderControls();
  // Its charts follow the sampling interval. On a fresh page the usage page may be drawn before the
  // settings arrive: it then assumed 30 minutes.
  if ((interval || 30) !== st.usageInterval && !$('usageView').hidden) showUsagePage({ quiet: true });
}
// A session put in the list (a past one, opened from Past sessions; a branch's stand-in).
function addSession(sid, s) { sessions[sid] = s; }
// The folder `dir` left the sidebar: its drafts go, and the open session with them if it was one (or is gone).
function dropFolder(dir) {
  for (const [sid, s] of Object.entries(sessions)) if (s.draft && s.cwd === dir) delete sessions[sid];
  if (current && (!sessions[current] || sessions[current].cwd === dir)) { current = null; renderFeed(); }
}
function newDraft(dir, from, title) {
  const engine = from?.engine || appSettings?.defaultEngine || localStorage.getItem(`iro-engine:${serverId()}:${dir}`) || engineList()[0]?.id;
  const picks = { choice: from ? { ...from.choice, ...(from.settings?.access ? { access: from.settings.access } : {}) } : undefined };
  let sid = Object.keys(sessions).find((k) => sessions[k].draft && !sessions[k].pending && sessions[k].cwd === dir && sessions[k].engine === engine);
  // The folder's draft (one at most) is reused, with its text. /clear carries over the session's title and settings.
  if (sid && from && sessions[sid] !== from) Object.assign(sessions[sid], picks);
  if (!sid) {
    sid = 'draft-' + nonce().slice(0, 8);
    sessions[sid] = { engine, draft: true, cwd: dir, title: 'New session', state: 'draft', events: [], ...picks };
  }
  if (title) Object.assign(sessions[sid], { title, keepTitle: true });
  unfold(dir);
  select(sid);
}


function select(sid) {
  showPage(null);
  // Each session keeps its own input: what you typed here waits for you to come back, and the
  // session you open shows its own (empty if nothing). An empty draft goes away when you leave it.
  if (current !== sid) {
    const empty = !composer.input.value.trim() && !composer.attachments.length;
    // (while a reconnect replays the log nothing is open yet: what is typed belongs to the session it brings back)
    const from = current ? bufKey(current) : restoreId || restoreSid;
    if (from) {
      if (empty) delete buffers[from];
      else buffers[from] = { text: composer.input.value, attachments: composer.attachments, skills: composer.selectedSkills };
    }
    // (one with a model, effort or permissions picked is kept: those were lost with it)
    const d = current && sessions[current];
    if (empty && d?.draft && !d.pending && !Object.values(d.choice || {}).some((v) => v != null)) delete sessions[current];
    const b = buffers[bufKey(sid)];
    composer.input.value = b?.text || ''; composer.attachments = b?.attachments || []; composer.selectedSkills = b?.skills || [];
    composer.histIndex = null; composer.inputExpanded = false;
    renderAttachments(); hidePopup();
  }
  restoreSid = restoreId = null; // picked: the replay does not take you back to the one open before
  current = sid;
  fitInput(); updateGhost();
  renderList();
  opened(sid);
  $('input').focus();
}
// `sid` is the open session now (picked, or the session a stand-in or a detached copy became): what
// belongs to the open session follows it.
function opened(sid) {
  current = sid;
  if (aside.btw && aside.btw.sid !== sid) closeBtw(); // the side window belongs to the session it asks about
  renderFeed();
  refreshBtwList();
  if (!sessions[sid]?.draft) { pollStats(); loadActivity(sid); }
}

// A session remembered from before a daemon restart has no events here: show its earlier
// conversation, read from the transcript (sending a message reattaches it).
async function loadTranscript(sid) {
  const s = sessions[sid];
  if (!s || s.transcript) return;
  s.transcript = 'loading';
  const evs = await call('transcript', { engine: s.engine, nativeSessionId: nativeId(s), cwd: s.cwd }, { quiet: true });
  // e.g. the transcript is gone: the row still reattaches. Not connected yet (a reload replays the
  // event log before the connection status arrives): asked again once it is up.
  if (!evs) { s.transcript = connected() ? 'failed' : null; return; }
  s.transcript = 'done';
  s.events.splice(1, 0, ...evs.map((e) => ({ ...e, sid, ts: null }))); // after 'created', before 'closed'
  recountWaits(s);
  if (current === sid) renderFeed();
}

function renderControls() {
  const s = sessions[current];
  const live = connected() && (s?.draft || alive(s));
  // A detached session still takes input: sending reattaches it first.
  const detached = !!s && !s.draft && !alive(s);
  const canReattach = connected() && detached && !!nativeId(s);
  $('send').disabled = !(live || canReattach);
  // (typing goes on through a dropped connection: the keys pressed while it was down went nowhere)
  $('input').disabled = !(s?.draft || alive(s) || (detached && nativeId(s)));
  if (s?.pending) $('send').disabled = true; // typing is fine; it sends once the session has started
  $('input').dataset.placeholder = canReattach ? 'Detached · sending a message reattaches it first' : s && engines.skills(s) ? INPUT_PLACEHOLDER.replace('@ files', '@ files · $ skills') : INPUT_PLACEHOLDER; // updateGhost() shows it
  renderForward(s, live);
  $('stop').disabled = !(live && inTurn(s));
  // One button: Detach while live, Reattach once detached.
  $('closeSess').textContent = detached ? 'Reattach' : 'Detach';
  $('closeSess').title = detached ? 'Reattach: resume this session here' : 'Detach: stop this session here, with the tasks and processes it runs (reattach any time)';
  $('closeSess').disabled = !s || s.draft || (detached ? !canReattach : !live);
  renderActivity();
  const title = $('title'), renamable = !!s && !s.draft;
  if (document.activeElement !== title) title.textContent = s ? s.title : 'No session selected'; // never under the caret
  title.contentEditable = renamable ? 'plaintext-only' : 'false';
  title.parentElement.classList.toggle('renamable', renamable);
  title.title = s ? (s.draft ? s.cwd : `${s.cwd}\n(click to rename)`) : '';
  updateGhost();
  if ((document.getElementById('loginNotice')?.dataset.engine || '') !== signinFor()) renderSignin(); // (the notice is of the engine shown)
  engines.render();
  renderStatus();
  renderQueue();
  applyTheme(s?.color);
}

// Messages sent while Claude is busy wait on the server (each becomes its own turn once the current
// one ends), listed above the input. "Send now" interrupts the turn and sends that one next.
const queueEl = h('div');
queueEl.id = 'queue';
queueEl.hidden = true;
$('composer').prepend(queueEl);
function renderQueue() {
  const s = sessions[current];
  const items = (alive(s) && s.queue) || [];
  queueEl.replaceChildren(...items.map((q) => {
    const row = h('div', 'q-item');
    const text = h('span', 'q-text', (q.images ? `[${q.images} image${q.images > 1 ? 's' : ''}] ` : '') + q.text.replaceAll(OBJ, '').replace(/\s+/g, ' ').trim());
    text.title = q.text.replaceAll(OBJ, '');
    const now = h('button', 'q-now', 'Send now');
    now.title = 'Stop the current response and send this message next';
    now.onclick = () => call('queue', { sid: current, op: 'now', qid: q.qid });
    const x = h('button', 'q-x', '✕');
    x.title = 'Take it back into the input';
    x.setAttribute('aria-label', 'Remove from the queue');
    x.onclick = async () => {
      const sid = current;
      const r = await call('queue', { sid, op: 'remove', qid: q.qid });
      // (taken out of the queue on the server: back into that session's input, after what is typed there, open or not)
      if (r && current === sid) { putBack(r.text, r.images, r.parts, r.skills); composer.input.focus(); } else if (r) putBackInto(sid, r.text, r.images, [], r.parts, r.skills);
    };
    row.append(h('span', 'q-tag', 'Queued'), text, now, x);
    return row;
  }));
  queueEl.hidden = !items.length;
}

// The page's colours: a session's own (/color), else the server's.
const { applyTheme, gotThemeColor, setThemeColor, setColor } = createTheme({ serverId, current: () => current, call, openModal, closeModal });

const activity = createActivity({
  get sessions() { return sessions; },
  schedule,
  get current() { return current; },
  get call() { return call; },
  get TASK_KIND() { return TASK_KIND; },
  syncThinking,
  get connected() { return connected; },
  get waitingLabel() { return waitingLabel; },
  get turns() { return turns; },
  unpin,
  placeNewestAnchorSoon,
  get engines() { return engines; },
  get aside() { return aside; }
});
function loadOverview(...args) { return activity.loadOverview(...args); }
function onActivity(...args) { return activity.onActivity(...args); }
function loadActivity(...args) { return activity.loadActivity(...args); }
function renderActivity(...args) { return activity.renderActivity(...args); }
function showRailTab(...args) { return activity.showRailTab(...args); }

const model = createModel({
  get sessions() { return sessions; },
  get current() { return current; },
  get engines() { return engines; },
  get connected() { return connected; },
  engineSeg,
  showAccount,
  switchEngine,
  get openModal() { return openModal; },
  get closeModal() { return closeModal; },
  get input() { return composer.input; },
  stepAnchor
});
function closeFloating(...args) { return model.closeFloating(...args); }
function refreshModelBtn(...args) { return model.refreshModelBtn(...args); }
function showModelDialog(...args) { return model.showModelDialog(...args); }

const status = createStatus({
  get clockNow() { return clockNow; },
  drawUsageTabs,
  get engineList() { return engineList; },
  showUsagePage,
  get sessions() { return sessions; },
  get current() { return current; },
  refreshModelBtn,
  get tilde() { return tilde; },
  get activity() { return activity; },
  get engines() { return engines; },
  get call() { return call; },
  get connected() { return connected; },
  loadOverview,
  renderControls
});
function usageEngines(...args) { return status.usageEngines(...args); }
function loadLimits(...args) { return status.loadLimits(...args); }
function gotLimits(...args) { return status.gotLimits(...args); }
function meterTop(...args) { return status.meterTop(...args); }
function renderUsageCard(...args) { return status.renderUsageCard(...args); }
function pollStats(...args) { return status.pollStats(...args); }
function renderStatus(...args) { return status.renderStatus(...args); }
function fillBar(...args) { return status.fillBar(...args); }

// The title is edited in place: Enter or leaving it saves, Esc puts the old name back.
$('title').onkeydown = (ev) => {
  if (imeKey(ev)) return;
  if (ev.key === 'Enter') { ev.preventDefault(); $('title').blur(); }
  else if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); $('title').textContent = sessions[current]?.title || ''; $('title').blur(); }
};
$('title').onblur = () => {
  const s = sessions[current], el = $('title');
  el.scrollLeft = 0;
  if (!s || s.draft) return;
  const t = el.textContent.replace(/\s+/g, ' ').trim();
  if (t && t !== s.title) renameCurrent(t);
  else el.textContent = s.title;
};
function renameCurrent(title) {
  const s = sessions[current];
  if (!s || s.draft) return;
  if (title === undefined) { // /rename with no name: put the caret in the title, its text selected
    const el = $('title');
    el.focus();
    getSelection().selectAllChildren(el);
    return;
  }
  if (title.trim()) call('rename', { sid: current, title: title.trim() }); // (post: with its engine's id, by which a detached row is known)
}
// Reattach is a click; Detach is held.
$('closeSess').onclick = () => {
  const s = sessions[current];
  if (s && !s.draft && !alive(s) && nativeId(s)) reopen(s);
};
holdToRun($('closeSess'), () => detachSession(), { when: () => { const s = sessions[current]; return !!s && !s.draft && alive(s); } });
// The header's Detach (held), and /detach (`typed`: asks only when that cuts something off).
async function detachSession(typed) {
  const sid = current, s = sessions[sid]; // (the one asked about, whatever is open when you answer)
  if (!alive(s)) return;
  if (typed && sessionStatus(s) === 'busy' && !await ask(null, { ok: 'Detach' })) return;
  const r = await call('close', { sid, reclaim: true });
  if (r?.unsent) gotUnsent(sid, { ...r.unsent, first: false }); // (a message sent a moment ago: never got to Claude)
}

const turns = createTurns({
  get sessions() { return sessions; },
  get current() { return current; },
  get connected() { return connected; },
  get bufKey() { return bufKey; },
  renderQueue,
  get progress() { return progress; },
  get todo() { return todo; },
  renderControls,
  engineSeg,
  switchEngine,
  get input() { return composer.input; },
  get tilde() { return tilde; },
  loadTranscript,
  get resumeLive() { return resumeLive; },
  get mediaSrc() { return mediaSrc; },
  turnMenu,
  get fmtSecs() { return activity.fmtSecs; },
  get dropLive() { return dropLive; },
  get live() { return live; },
  reopen,
  get openModal() { return openModal; },
  get finishLive() { return finishLive; },
  get call() { return call; },
  get placeApproval() { return placeApproval; },
  get finishApproval() { return finishApproval; }
});
showRailTab(activity.railTab);
function placeNewestAnchorSoon(...args) { return turns.placeNewestAnchorSoon(...args); }
function renderFeed(...args) { return turns.renderFeed(...args); }
function saveReading(...args) { return turns.saveReading(...args); }
function appendEvent(...args) { return turns.appendEvent(...args); }
function fitFeedPad(...args) { return turns.fitFeedPad(...args); }
function jumpToTurn(...args) { return turns.jumpToTurn(...args); }
function holdPin(...args) { return turns.holdPin(...args); }
function syncThinking(...args) { return turns.syncThinking(...args); }
function unpin(...args) { return turns.unpin(...args); }
function stepAnchor(...args) { return turns.stepAnchor(...args); }
function settleBare(...args) { return turns.settleBare(...args); }
function target(...args) { return turns.target(...args); }
function thinkingBlock(...args) { return turns.thinkingBlock(...args); }
function putText(...args) { return turns.putText(...args); }
function showOutput(...args) { return turns.showOutput(...args); }

const live = createLive({
  get sessions() { return sessions; },
  get view() { return turns.view; },
  get replaying() { return replaying; },
  settleBare,
  target,
  thinkingBlock,
  get following() { return turns.following; },
  renderActivity,
  get scrollDown() { return turns.scrollDown; }
});
const { itemText, dropStreams, streamed, resumeLive, dropLive, finishLive } = live;

const approvals = createApprovals({
  get view() { return turns.view; },
  get current() { return current; },
  renderActivity,
  putText,
  get regroup() { return turns.regroup; },
  get input() { return composer.input; }
});
const { waitingLabel, placeApproval, finishApproval } = approvals;

// ---------------------------------------------------------------- new session / history

async function reopen(source) {
  const { engine, cwd, title, color } = source;
  // (one another client may have open: two writing to it at once would mix it up)
  if (source.inUse === 'unknown' && !await ask(`Stop the ${engines.of(engine)?.label || engine} client that may have this conversation open before continuing it here.`, { ok: 'It has stopped' })) return;
  wantNonce = nonce(); wantFrom = current;
  const r = await call('resume', { engine, nativeSessionId: nativeId(source), cwd, title, color, nonce: wantNonce }); // a reattached session keeps its /color
  if (r?.existing) { wantNonce = null; select(r.sid); }
  return r;
}


const pages = createPages({
  get closeBtw() { return closeBtw; },
  get status() { return status; },
  get brandLogo() { return brandLogo; },
  get skillsPage() { return skillsPage; },
  get pluginsPage() { return pluginsPage; },
  renderUsageCard,
  get connected() { return connected; },
  loadLimits,
  get engines() { return engines; },
  get appSettings() { return appSettings; },
  get post() { return post; },
  get call() { return call; },
  get serverId() { return serverId; },
  engineSeg,
  meterTop,
  fillBar,
  loadSettings,
  get openModal() { return openModal; },
  get closeModal() { return closeModal; },
  get setThemeColor() { return setThemeColor; },
  get serverName() { return serverName; },
  get sessions() { return sessions; },
  get current() { return current; },
  get folders() { return folders; },
  showAccount
});
function showUsagePage(...args) { return pages.showUsagePage(...args); }
function gotUsageSync(...args) { return pages.gotUsageSync(...args); }
function showPage(...args) { return pages.showPage(...args); }
function drawUsageTabs(...args) { return pages.drawUsageTabs(...args); }

// ---------------------------------------------------------------- modal + file viewer



initDiagrams(openModal); // mermaid diagrams: pan, zoom, source, a larger view
const widgets = createWidgets({ post, openModal, leaveModal, onClose: onModalClose, onLeave: onModalLeave, connected }); // the plugins' tiles above the Usage card

const conversationMenu = createConversationMenu({
  get sessions() { return sessions; },
  get current() { return current; },
  get remoteHome() { return remoteHome; },
  get call() { return call; },
  get post() { return post; },
  get openModal() { return openModal; },
  get closeModal() { return closeModal; },
  get token() { return token; },
  addQuote,
  get turnItems() { return turnItems; },
  get turns() { return turns; },
  get canBtw() { return canBtw; },
  get openBtwCard() { return openBtwCard; },
  get aside() { return aside; }
});

const commands = createCommands({
  get engines() { return engines; },
  get askBtw() { return askBtw; },
  showStatus,
  showModelDialog,
  get openHistory() { return openHistory; },
  get sessions() { return sessions; },
  get current() { return current; },
  clearSession,
  detachSession,
  branchSession,
  renameCurrent,
  get setColor() { return setColor; },
  get call() { return call; },
  showOutput,
  setInput,
  get composer() { return composer; },
  updateCompletion,
  get post() { return post; },
  putBackInto,
  select,
  clearComposer,
  newDraft,
  putBack,
  get openModal() { return openModal; },
  allCommands,
  get serverName() { return serverName; },
  get onModalClose() { return onModalClose; },
  showUsagePage,
  get closeModal() { return closeModal; },
  get status() { return status; }
});
function engineSaid(...args) { return commands.engineSaid(...args); }
function queuedRan(...args) { return commands.queuedRan(...args); }
function showAccount(...args) { return commands.showAccount(...args); }
function panelModal(...args) { return commands.panelModal(...args); }
function localCommand(...args) { return commands.localCommand(...args); }

const aside = createAside({
  get sessions() { return sessions; },
  get current() { return current; },
  get call() { return call; },
  get engines() { return engines; },
  showRailTab
});
const { recheckBtw, btwPartial, closeBtw, refreshBtwList, canBtw, openBtwCard, askBtw } = aside;

function showStatus(only) {
  return panelModal(only === 'mcp' ? 'MCP servers' : 'Status', 'status', (st) => statusPanel(st, only));
}
function statusPanel(st, only) {
  const out = document.createDocumentFragment();
  if (only !== 'mcp') {
    const t = h('table', 'help');
    const acct = st.account || {};
    const rows = [
      ['Host', st.host], ['Directory', st.cwd], ['Model', st.model],
      ['Session', nativeId(st)], ['State', st.state],
      ['Account', [acct.email, acct.organization, acct.subscriptionType].filter(Boolean).join(' · ')],
    ];
    for (const [a, b] of rows) if (b) { const tr = h('tr'); tr.append(h('td', null, a), h('td', 'mono', String(b))); t.append(tr); }
    out.append(t);
  }
  const mcp = st.mcp || [];
  if (only !== 'mcp') out.append(h('h4', null, 'MCP servers'));
  if (!mcp.length) out.append(meta('none'));
  const t2 = h('table', 'help');
  for (const s of mcp) {
    const tr = h('tr');
    tr.append(h('td', 'mono', s.name), h('td', 'mcp-' + s.status, s.status), h('td', 'muted', s.error || s.serverInfo?.name || ''));
    t2.append(tr);
  }
  out.append(t2);
  return out;
}

// The ⋯ menu of a turn. Branch copies the conversation up to the end of this turn (so it needs the
// turn to have an answer); Rewind goes back to just before its message.
function turnMenu(e, turn, at) {
  contextMenu(turnItems(e, turn), at, { align: 'end', gap: 4 });
}
const turnItems = (e, turn) => [
  { label: 'Branch from here', run: turn.lastUuid && !engines.missing(sessions[current], 'fork') && (() => branchSession(undefined, turn.lastUuid)),
    title: engines.missing(sessions[current], 'fork') || (turn.lastUuid ? 'New session with the conversation up to the end of this turn; this one stays as it is' : 'Available once this turn has an answer') },
  { label: 'Rewind to here', run: !engines.missing(sessions[current], 'rewind') && (() => rewindTo({ ...e, turnId: turn.id })), hold: alive(sessions[current]),
    title: engines.missing(sessions[current], 'rewind') || 'Back to just before this message: drop this and later turns; files stay as they are (hold)' },
];

// Rewind (the terminal's Esc Esc): back to just before the message `e` (held: hold.js); the message
// goes back into the input, as in the terminal.
async function rewindTo(e) {
  const sid = current, s = sessions[sid];
  if (!alive(s)) return tell('Reattach this session first (send a message or click Reattach), then rewind.');
  const images = await sentImages(e.images);
  const r = await call('rewind', { sid, turn: e.turnId, qid: e.uuid });
  if (r === undefined) return;
  // (a message held behind it comes back too, after it)
  const later = r?.unsent && r.unsent.qid !== e.uuid ? [{ text: r.unsent.text, images: r.unsent.images }] : [];
  if (current === sid) { putBack('', [], [{ text: e.text, images, shown: e.shown }, ...later]); composer.input.focus(); }
  toast('Rewound', $('input'));
}

// A sent message's images with their data again (the log names the copies the server keeps).
async function sentImages(images = []) {
  return Promise.all(images.map(async (im) => {
    if (im.data) return im;
    const blob = await (await fetch(mediaSrc(im))).blob();
    const url = await new Promise((resolve) => { const r = new FileReader(); r.onload = () => resolve(r.result); r.readAsDataURL(blob); });
    return { ...im, data: url.slice(url.indexOf(',') + 1) };
  }));
}

// A new session that starts as a copy of this conversation: all of it, or up to the end of the turn `at` (a turn's
// "Branch from here"), with the original's settings; the original is untouched. It opens at once with the
// conversation as this page has it; the server's copy (read from the engine) replaces it when ready.
async function branchSession(title, at) {
  const src = current, s = sessions[src];
  if (!s || s.draft) return;
  let evs = s.events;
  const cut = at ? evs.findLastIndex((e) => e.kind === 'ev' && e.ev.turn === at) : -1;
  if (cut >= 0) evs = evs.slice(0, cut + 1);
  // what the server's copy holds: the messages and what the engine did, not the turns' results, requests or notes (and no ⋯ menus: no sid)
  const copied = evs.filter((e) => e.kind === 'user_text' || e.kind === 'notify' || (isEv(e, 'item') && e.ev.phase === 'end'))
    .map(({ sid: _, seq: __, ...e }) => (e.kind === 'user_text' && !('sent' in e) ? { ...e, sent: e.ts } : e));
  const stand = 'draft-' + nonce().slice(0, 8);
  sessions[stand] = { engine: s.engine, draft: true, pending: { kind: 'branch', at: Date.now() }, cwd: s.cwd, state: 'draft', lastActive: Date.now(),
    title: String(title || '').trim().slice(0, 120) || `${s.title || 'Session'} (branch)`, keepTitle: true, choice: s.choice,
    events: [{ kind: 'created', resumed: true }, ...copied, { kind: 'sys', subtype: 'branched' }] };
  recountWaits(sessions[stand]);
  select(stand);
  await startPending(stand, 'branch', { sid: src, cwd: s.cwd, title, at }, src);
}

// A fresh draft in the same folder, with the same title and settings; the session it clears is archived
// (Past sessions can still reopen it). A busy one is only archived if you say so.
async function clearSession() {
  const sid = current, s = sessions[sid];
  if (!s) return;
  if (!s.draft && sessionStatus(s) === 'busy' && !await ask(null, { ok: 'Clear' })) return;
  newDraft(s.cwd, s, s.draft ? undefined : s.title);
  if (!s.draft) await call('archive', { sid });
}

const composer = createComposer({
  get sessions() { return sessions; },
  get current() { return current; },
  get skew() { return activity.skew; },
  get forwarded() { return forwarded; },
  localCommand,
  get turns() { return turns; },
  get bufKey() { return bufKey; },
  get renderList() { return renderList; },
  renderFeed,
  startPending,
  get engines() { return engines; },
  reopen,
  get call() { return call; },
  get buffers() { return buffers; },
  get toggleForward() { return toggleForward; },
  get canForward() { return canForward; },
  newDraft,
  get LOCAL_COMMANDS() { return commands.LOCAL_COMMANDS; },
  get lacking() { return commands.lacking; },
  get serverId() { return serverId; }
});
function hidePopup(...args) { return composer.hidePopup(...args); }
function putBackInto(...args) { return composer.putBackInto(...args); }
function clearComposer(...args) { return composer.clearComposer(...args); }
function updateGhost(...args) { return composer.updateGhost(...args); }
function putBackAt(...args) { return composer.putBackAt(...args); }
function putBack(...args) { return composer.putBack(...args); }
function remember(...args) { return composer.remember(...args); }
function renderAttachments(...args) { return composer.renderAttachments(...args); }
function fitInput(...args) { return composer.fitInput(...args); }
function gotUnsent(...args) { return composer.gotUnsent(...args); }
function addQuote(...args) { return composer.addQuote(...args); }
function setInput(...args) { return composer.setInput(...args); }
function updateCompletion(...args) { return composer.updateCompletion(...args); }
function allCommands(...args) { return composer.allCommands(...args); }

// A narrow window (style/rail.css): the rail opens over the page from the header's button, and goes again on a press
// outside it, Esc, an anchor picked, or the window made wide again.
(() => {
  const btn = $('railBtn'), narrow = matchMedia('(max-width: 1100px)');
  const show = (on) => {
    document.body.classList.toggle('rail-open', on);
    btn.setAttribute('aria-expanded', String(on));
    if (on) placeNewestAnchorSoon();
  };
  btn.onclick = () => show(!document.body.classList.contains('rail-open'));
  addEventListener('pointerdown', (ev) => {
    if (document.body.classList.contains('rail-open') && !ev.target.closest('#rail, #railBtn, .ctx-menu, .dlg-back, .modal-back, .dd-menu, .popover')) show(false);
  }, true);
  document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && document.body.classList.contains('rail-open') && !$('modal') && !imeKey(ev)) show(false); });
  $('outline').addEventListener('click', (ev) => { if (narrow.matches && ev.target.closest('.ol-item')) show(false); });
  narrow.addEventListener('change', () => { if (!narrow.matches) show(false); });
})();
// The right rail can be dragged wider or narrower by its left edge; the width is remembered.
(() => {
  const rail = $('rail'), grip = $('railResize');
  // (220 at least: narrower, its four tabs ran into each other)
  let want = 0; // the width asked for (dragged, or remembered): the window, made narrower, can only cut it for now
  const set = (w) => { want = w; fit(); };
  const fit = () => { if (want) rail.style.width = `${Math.min(Math.max(want, 220), Math.min(640, window.innerWidth * 0.5))}px`; };
  addEventListener('resize', fit);
  try { const w = Number(localStorage.getItem('iro-rail-width')); if (w) set(w); } catch {}
  let startW = 0; // the width the drag started at
  grip.addEventListener('pointerdown', () => { startW = rail.offsetWidth; });
  dragEdge(grip, {
    cls: 'resizing',
    onMove: (ev, start) => set(startW + (start.clientX - ev.clientX)),
    onEnd() { try { localStorage.setItem('iro-rail-width', String(rail.offsetWidth)); } catch {} },
  });
  grip.addEventListener('dblclick', () => { want = 0; rail.style.width = ''; try { localStorage.removeItem('iro-rail-width'); } catch {} });
})();
composer.bindKeys();

// Esc outside the popup closes a dialog. It does not interrupt the turn: Ctrl+C does that.
// Not the Esc that cancels an input method's candidates.
document.addEventListener('keydown', (ev) => {
  if (ev.key !== 'Escape' || imeKey(ev) || ev.defaultPrevented) return;
  if ($('modal')) leaveModal();
});
// Ctrl+C (by default; ui/keys.js) stops the running turn (the terminal's interrupt key). Only
// the Ctrl key: ⌘C still copies on a Mac, and elsewhere a Ctrl+C with text selected is left to copy it.
document.addEventListener('keydown', (ev) => {
  if (!matches('turn.interrupt', ev) || ev.defaultPrevented || covered()) return;
  const f = document.activeElement;
  const picked = String(window.getSelection() || '') || (f && 'selectionStart' in f && f.selectionStart !== f.selectionEnd);
  if (picked && keyOf('turn.interrupt') === 'Ctrl+KeyC' && !conversationMenu.isMac) return;
  if ($('stop').disabled) return;
  ev.preventDefault();
  $('stop').click();
});
// '/' outside any text field jumps to the input, as on Google: the cursor goes to the end and the
// '/' itself is not typed. Inside a field or a dialog it types as usual.
document.addEventListener('keydown', (ev) => {
  if (ev.key !== '/' || ev.ctrlKey || ev.altKey || ev.metaKey || imeKey(ev) || ev.defaultPrevented) return;
  if (typingIn(ev.target)) return;
  if ($('modal') || model.floating || composer.input.disabled || !composer.input.offsetParent) return;
  ev.preventDefault();
  composer.input.focus();
  composer.input.setSelectionRange(composer.input.value.length, composer.input.value.length);
});
