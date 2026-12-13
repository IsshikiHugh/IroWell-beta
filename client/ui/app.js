import { h, esc, fmtK, markdown, toggleLog, toolCard, highlight, langOf, relPath, ago, imeKey, windowNow, noFiveHour, limitLevel } from './render.js';
import { usagePanel, contextPanel } from './panels.js';
import { enhanceSelect } from './dropdown.js';
import { createResources } from './resources.js';
import { usagePage } from './usage.js';
import { openSettings } from './settings.js';
import { portsButton } from './ports.js';
import { leftRunningButton, gotLeftRunning } from './leftrunning.js';
import { createSkillsPage } from './skills.js';
import { createStylesPage } from './styles.js';
import { createProgress } from './progress.js';
import { createTodo } from './todo.js';
import { createWidgets } from './widgets.js';
import { createPluginsPage } from './plugins.js';
import { openPicker, closePicker, pickerOpen } from './picker.js';
import { createShell, isShellToggle } from './shell.js';
import { showLayer, hideLayer, isLayer, placeNear, dragEdge } from './layer.js';
import { ask, tell } from './dialog.js';
import { holdToRun, holding } from './hold.js';
import { richInput, REF } from './richinput.js';
import { initDiagrams } from './diagram.js';
import { logoSvg } from './logo.js';
import { LogoMotion } from './logo-motion.js';
import { codexReplay, createCodexFeed, createCodexControls } from './codex.js';
import { ACTIONS, SCOPES, keyOf, isDefault, setKey, resetKey, resetAll, onKeysChange, comboOf, matches, actionFor, problem, keyLabel, label } from './keys.js';

// The local client's token: a restarted client has a new one, which the page takes from it (newToken).
let TOKEN = document.querySelector('meta[name="token"]').content;
const $ = (id) => document.getElementById(id);
// The logo before the name in the sidebar, in currentColor (the sidebar's accent). It turns while something loads
// (the server being reached, the usage page with nothing to draw yet, its sync bar under way) and while a session's
// dot sends out rings (something new for you), and once when it or the name is clicked.
const brandLogo = new LogoMotion(document.querySelector('.brand-logo') || document.createElement('span'), 'brand-logo');
brandLogo.hold('connect', true); // (the page starts "connecting…")
let usageSyncing = false; // the usage page's sync bar is under way (gotUsageSync)
let thinkingEl = null, thinkingLogo = null, thinkingFor = null; // the logo under the latest message while Claude works (syncThinking)
document.querySelector('.brand-name')?.addEventListener('click', () => brandLogo.once());

let sessions = {};            // sid -> { cwd, title, state, model, mode, claudeSessionId, events: [] }
const alive = (s) => !!s && !s.draft && !s.closed && s.state !== 'ended'; // started, and not detached
const inTurn = (s) => s.state === 'running' || s.state === 'waiting'; // a turn is going on (or waits for you)
// The Tasks list's names for the kinds of background task.
const TASK_KIND = { local_bash: 'shell', local_agent: 'subagent', monitor: 'monitor', workflow: 'workflow' };
const nonce = () => Math.random().toString(36).slice(2);
let syncedAt = 0; // when the event log last started replaying (connect, reconnect)
let replaying = false; // from a 'reset' until the client's copy of the log has been replayed (its status follows it)
let lastSeq = 0, current = null, connected = false, wantNonce = null, wantFrom = null, restoreSid = null, restoreClaude = null;
const INPUT_PLACEHOLDER = document.getElementById('input').getAttribute('aria-placeholder');
// In a message's text, the place of an image the user put there (U+FFFC, the object replacement character):
// the server sends the image there (server/daemon.mjs, sendText), and the request card draws it there.
const OBJ = '\uFFFC';
// What a request is about, in a line: its first line that isn't a quote (else its first), without image marks.
function requestTitle(text = '') {
  const lines = text.replaceAll(OBJ, '[image]').split('\n').map((l) => l.trim()).filter(Boolean);
  return lines.find((l) => !l.startsWith('>')) || lines[0]?.replace(/^>\s?/, '') || '';
}
const lessMotion = matchMedia('(prefers-reduced-motion: reduce)'); // (asked for by the system: no typing out, no smooth scrolls)
let wantDraft = null;         // the draft being turned into a real session by its first message
let folders = null;           // the sidebar's directories, registered on the server (null until loaded)
let remoteHome = null;        // $HOME on the server, for ~/ paths
let pendingCommand = null;    // { sid, text } of a slash command sent from this tab: its output pops up
// What is typed into each session's input (text and images) while another session is open; every
// session has its own. Keyed by the Claude session id once there is one, so it survives a reattach
// or a daemon restart (both give the session a new sid).
const buffers = {};           // key -> { text, attachments, skills }
// A session's own id: a Codex session's thread id, a Claude session's Claude session id.
const nativeId = s => (s?.engine === 'codex' ? s.nativeSessionId : s?.claudeSessionId);
const identity = s => s?.engine === 'codex' ? `codex:${nativeId(s)}` : nativeId(s);
const bufKey = (sid) => nativeId(sessions[sid]) ? identity(sessions[sid]) : sid;

// Per-render state of the open conversation. The feed is a list of turns; each turn is
// the question (sticky while you scroll its answer), the answer, and a footer.
let view = null;

const MODES = [
  ['default', 'Ask before edits'],
  ['acceptEdits', 'Accept edits'],
  ['plan', 'Plan mode'],
  ['auto', 'Auto mode'],
  ['bypassPermissions', 'Bypass permissions'],
];
const MODE_INFO = {
  default: 'Asks before editing files or running commands',
  acceptEdits: 'Edits files without asking; still asks for commands',
  plan: 'Researches and proposes a plan; changes nothing until you approve',
  auto: 'A classifier approves safe actions and asks about the rest',
  bypassPermissions: 'Runs every tool without asking',
};

// Dropdown looks: a coloured dot per permission mode, signal bars for effort.
function modeView(opt) {
  const d = h('span', 'dd-mode');
  d.append(h('span', 'mode-dot m-' + (opt.dataset.tone || opt.value)), h('span', 'dd-label', opt.textContent));
  return d;
}
function modeItem(opt) {
  const d = h('span', 'dd-rich');
  d.append(modeView(opt), h('span', 'dd-desc', opt.title || MODE_INFO[opt.value] || ''));
  return d;
}

// The token of the client that serves the page now: true when it differs from ours (a restarted client),
// false when it is ours, null when no client answers.
let tokenAsk = null;
function newToken() {
  // ('denied': the client answers, but not with a page: the cookie's key is not its key any more)
  tokenAsk ||= fetch('/', { cache: 'no-store' }).then((r) => (r.status === 403 ? 'denied' : r.text())).then((html) => {
    if (html === 'denied') return 'denied';
    const t = /name="token" content="([0-9a-f]+)"/.exec(html)?.[1];
    if (!t) return null;
    if (t === TOKEN) return false;
    TOKEN = t;
    return true;
  }, () => null).finally(() => { tokenAsk = null; });
  return tokenAsk;
}
// Every command is a request: { data } or { error }.
async function post(type, body = {}, retried = false) {
  const owner = sessions[body.sid];
  if (owner?.engine === 'codex') body = { engine: 'codex', nativeSessionId: nativeId(owner), ...body };
  let r;
  try {
    r = await fetch('/cmd', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-token': TOKEN, ...(serverId && { 'x-target': serverId }) }, body: JSON.stringify({ type, ...body }),
    });
  } catch {
    return { error: 'Lost contact with the local client (client.mjs). Is it still running?' };
  }
  // The client was restarted since this page loaded: take its new token, pick up its stream, send again.
  if (r.status === 403 && !retried && await newToken() === true) { openStream(); return post(type, body, true); }
  if (!r.ok) return { error: r.status === 503 ? 'Not connected to the server right now.' : r.status === 413 ? 'Too large (images?)' : 'Command failed: ' + r.status };
  return r.json();
}
// Its data, or undefined after showing the error (`quiet`: no alert, and nothing sent while disconnected).
async function call(type, body = {}, { quiet = false, failed } = {}) { // (failed: gets the error, instead of telling it)
  if (quiet && !connected) return undefined; // background refreshes wait for the connection
  const on = serverId;
  const out = await post(type, body);
  // The tab went to another server meanwhile: this answer is the old one's. (From none to the one the
  // client picked for the tab is no change: a request without a server went to that one.)
  if (on && serverId !== on) return undefined;
  if (out.error != null) {
    if (failed) failed(out.error);
    else if (!quiet) tell(out.error);
    return undefined;
  }
  return out.data ?? null;
}

// The open session's shells (the panel under the header); a draft has none until it starts.
const shell = createShell({
  post,
  session: () => { const s = sessions[current]; return s && !s.draft ? { sid: current, cwd: s.cwd } : null; },
  onHide: () => $('input').focus(),
});
const inShell = (ev) => !!ev.target?.closest?.('#shell'); // the terminal has the keys
// The open session's progress list, at the foot of the rail once the session has started one.
// (the anchors make room for it, unless you scrolled them to look further up: then they stay there)
// (a session's own id: Claude's session id, a Codex session's thread id)
const progress = createProgress({ call, sessionId: () => nativeId(sessions[current]),
  onResize: () => { if (placeNewestAnchor.at == null || Math.abs($('rail').scrollTop - placeNewestAnchor.at) <= 2) placeNewestAnchorSoon(); } });
// Your own to-do list for the open session, in the rail's Todo tab.
const todo = createTodo({ call, sessionId: () => nativeId(sessions[current]) });
const codexControls = createCodexControls({ call, session: () => ({ s: sessions[current], sid: current }), host: () => serverName || serverId,
  defaults: () => appSettings?.codexDefaults || {}, mount: (el) => $('sb-ctx').before(el), redraw: () => renderControls(), openModal, onClose: fn => { onModalClose = fn; }, ask, modeView, modeItem });
// The folder remembers the draft's engine, and the draft takes that engine's defaults.
function switchEngine(s, engine) {
  if (!s?.draft || s.pending || (s.engine || 'claude') === engine) return;
  Object.assign(s, { engine, model: undefined, modelChoice: undefined, effort: undefined, effortChoice: undefined, mode: undefined, permissions: undefined, approvalsReviewer: undefined, modelSet: false, effortSet: false, modeSet: false, permissionsSet: false });
  fillDraft(s);
  if (engine === 'claude') askClaudeDefaults(s);
  selectedSkills = []; hidePopup();
  localStorage.setItem(`iro-engine:${serverId}:${s.cwd}`, engine);
  renderFeed();
}
const codexPlan = h('section', 'codex-plan'); codexPlan.hidden = true; $('rail').append(codexPlan);
function renderCodexPlan(s) {
  codexPlan.hidden = s?.engine !== 'codex' || !s.codexPlan?.length;
  codexPlan.replaceChildren();
  if (codexPlan.hidden) return;
  codexPlan.append(h('b', null, 'Plan'));
  const list = h('ul', 'todos');
  for (const step of s.codexPlan) list.append(h('li', 'todo ' + ({ inProgress: 'in_progress', pending: 'pending', completed: 'completed' }[step.status] || 'pending'), step.step));
  codexPlan.append(list);
}

// ---------------------------------------------------------------- event stream

// Each tab shows one server, named in its URL (?server=local or ?server=ssh:<host>), so tabs can show
// different servers at once. A tab opened without one starts on the server picked last.
let serverId = new URLSearchParams(location.search).get('server') || '';
// The UI Skills page (Settings → UI skills): the system prompt and skills that tell Claude about this UI.
const skillsPage = createSkillsPage({ call, post, openModal, ask, serverId: () => serverId });
// The Output style page (Settings → Output style): Claude Code's output styles on this server, to pick and edit.
const stylesPage = createStylesPage({ call, post });
// The Plugins page (Settings → Plugins): which servers each plugin's widget shows on.
const pluginsPage = createPluginsPage({ call, post, openModal, onChange: () => widgets.reload() });
let serverName = '';     // "local", or the remote host's name, for the tab's title
let es = null;
// Over a WebSocket (client.mjs: /ws): an event stream held one of the six connections a browser keeps to a host, and
// six tabs left none for commands.
function openStream() {
  if (es) { es.onclose = null; es.close(); }
  const q = 't=' + TOKEN + (serverId ? '&target=' + encodeURIComponent(serverId) : '');
  const me = es = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws?${q}`);
  me.onmessage = (m) => { if (me === es) onStream(JSON.parse(m.data)); };
  me.onopen = () => { if (me === es) dropPeerAsks(); }; // (those still waiting come again on the new stream)
  me.onclose = async (ev) => {
    if (me !== es) return;
    brandLogo.hold('connect', true);
    // It refused the tab's ?server= (not a server it knows): the server picked last instead, or the picker.
    if (ev.code === 4400 && serverId) { serverId = ''; showServer(); return openStream(); }
    // The client is gone (stopped, or starting again), or restarted (a new token: 4403). The page carries on with
    // it, typed text and the open session kept; until it answers, it asks again every 2 s.
    setConn(false, ev.code === 4403 ? 'local client restarted: reconnecting…' : 'reconnecting to the local client…');
    for (let wait = 500; me === es; wait = 2000) {
      await new Promise((r) => setTimeout(r, wait));
      if (me !== es) return;
      const fresh = await newToken();
      if (fresh === 'denied') setConn(false, 'open the link the client printed in its terminal: this page\'s key is not the client\'s');
      else if (fresh !== null) return openStream(); // (a new token, or the same client back)
    }
  };
}
// A session on one of the user's servers asks to read sessions on another (skills/session-context: peers): the
// user allows each one (client/main.mjs, allowPeer), in any tab; the others' dialogs then close.
const peerAsks = new Map(); // id -> AbortController
// (the stream came back: one settled meanwhile, its end not heard, would answer nothing)
function dropPeerAsks() { for (const [id, ctl] of peerAsks) { peerAsks.delete(id); ctl.abort(); } }
async function allowPeer({ id, from, to, brief }) {
  if (peerAsks.has(id)) return;
  const ctl = new AbortController();
  peerAsks.set(id, ctl);
  const name = (x) => (x === 'local' ? 'this computer' : x);
  const text = `A session on ${name(from)} asks to read sessions on ${name(to)}: a reader there reads them and sends its report back.\n\n${String(brief || '').trim()}`;
  const yes = await ask(text, { ok: `Allow reading on ${name(to)}`, signal: ctl.signal, clickOnly: true });
  if (peerAsks.get(id) === ctl) peerAsks.delete(id);
  if (!ctl.signal.aborted) post('peerAllow', { id, allow: yes });
}
function showServer() {
  const u = new URL(location.href);
  if (serverId) u.searchParams.set('server', serverId); else u.searchParams.delete('server');
  u.searchParams.delete('t'); // (the key stays out of the address bar and the history: the cookie has it)
  window.history.replaceState(window.history.state, '', u); // (window.: `history` here is the input history)
}
// The picker connected this tab to `id`: nothing of the previous server carries over.
function switchServer(id) {
  if (id === serverId) return;
  serverId = id;
  showServer();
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
    restoreClaude = keep ? null : identity(sessions[current]); // a restarted daemon lists it under a new sid
    sessions = Object.fromEntries(Object.entries(sessions).filter(([, s]) => s.draft && !s.pending?.sid));
    lastSeq = 0; current = keep; syncedAt = Date.now(); seenEnds = {}; btwTexts.clear(); replaying = true;
    connected = false; // until the status after the log: as it comes up, folders, limits and settings load again
    renderList(); renderFeed(); shell.reset();
    // Nothing open to come back to (a fresh page, a client restart): the plan usage page, not whichever
    // session the history happens to list first.
    if (!keep && !restoreSid && !restoreClaude && $('usageView').hidden) showUsagePage({ quiet: true });
  } else if (d.type === 'transport') {
    const was = connected;
    if (d.target && d.target !== serverId) { serverId = d.target; showServer(); } // (the server picked last)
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
    if (d.up && !was) codexLimitsRead = null;
    setConn(d.up, !d.target ? 'no server picked' : d.deploying ? doing : d.up ? d.host : d.stopped ? `server stopped on ${d.host}` : d.deploy === 'install' ? `IroWell is not on ${d.host} yet` : `reconnecting to ${d.host}…`, d.error, d);
    // No server yet: the picker, which can't be dismissed until one is picked.
    if (!d.target && !pickerOpen()?.dataset.required) pickServer(true);
    else if (d.target && pickerOpen()?.dataset.required) closePicker();
    // Only as it comes up: a status comes for every step of a deploy, a port change and more, and the
    // progress list drawn again would drop an item being reworded or dragged.
    if (d.up && !was) { recheckBtw(); setTimeout(loadOverview, 500); loadFolders(); loadLimits(); loadSettings(); progress.sync(true); todo.sync(true); loadLeftRunning(); loadAway(); loadForward(); }
    // (the log replayed meanwhile: the open session is drawn now, once, from its last turns)
    if (replaying) { replaying = false; if (current && sessions[current]) opened(current); else renderFeed(); }
  } else if (d.type === 'peerAllow') allowPeer(d);
  else if (d.type === 'peerAllowDone') peerAsks.get(d.id)?.abort();
  else if (d.type === 'seen') {
    for (const [sid, end] of Object.entries(d.ends || {})) gotSeen(sid, end);
  } else if (d.type === 'event' && d.seq > lastSeq) {
    lastSeq = d.seq;
    apply(d);
  } else if (d.type === 'partial') {
    if (d.op === 'act' || d.op === 'tick' || d.op === 'tasks') onActivity(d);
    else if (d.op === 'folders') { setFolders(d.folders); renderList(); }
    else if (d.op === 'leftRunning') { leftPushes++; gotLeftRunning(d.list); }
    else if (d.op === 'limits') gotLimits(d.limits);
    else if (d.op === 'usageSync') gotUsageSync(d.sync);
    else if (d.op === 'settings') gotSettings(d.settings);
    else if (d.op === 'btw' || d.op === 'btw-done') btwPartial(d);
    else if (d.op === 'login') loginEnded(d);
    else if (d.op?.startsWith('codex-')) {
      if (d.op === 'codex-limits' || d.op === 'codex-account' || d.op === 'codex-login') {
        codexLimitsRead = null;
        codexLimits = d.limits || null;
        renderUsageCard();
        redrawCodexUsage?.();
      }
      codexControls.onPartial(d);
    }
    else if (d.op === 'shell' || d.op === 'shells') shell.onPartial(d);
    else if (d.op === 'progress') progress.onPartial(d);
    else if (d.op === 'todo') todo.onPartial(d);
    else if (d.op === 'cleared' || d.op === 'branched') queuedRan(d);
    else if (d.op === 'unsent-input' && sessions[d.sid]) putBackInto(d.sid, d.text, [], [], d.parts, d.skills);
    else if (d.op === 'away') gotAway(d.away);
    else if (d.op === 'forward') gotForward(d.forward);
    else if (d.op === 'awayReport') gotAwayReport(d.report);
    else if (d.op === 'start' || d.op === 'delta') { keepStream(d); if (view && d.sid === view.sid) livePartial(d); }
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
function setConn(up, text, error, t = {}) {
  const was = connected;
  connected = up;
  if (up && !was && current && sessions[current]?.dormant) loadTranscript(current); // asked for before the connection was up
  if (up && !was && !$('usageView').hidden && !redrawUsagePage) showUsagePage({ quiet: true, provider: usagePageProvider }); // (opened before it was)
  if (up && !was && usageProvider === 'codex') loadCodexLimits();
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
  const ports = portsButton(t, { openModal, closeModal, post, onClose: (fn) => { onModalClose = fn; } });
  if (ports) line.append(ports);
  // What sessions that have ended left running (ui/leftrunning.js): there while there is any.
  line.append(leftRunningButton({ openModal, closeModal, post, onClose: (fn) => { onModalClose = fn; }, tilde: (p) => tilde(p), facts: (p) => procFacts(p), title: procTitle }));
  // Away: right of Settings, while the server is up.
  if (up && !t.deploying) $('sideFoot').append(awayButton()); else awayBtn?.remove();
  if (up && !t.deploying) {
    if (!stopBtn) {
      stopBtn = h('button', 'conn-icon conn-stop', '⏻');
      stopBtn.id = 'stopServer';
      stopBtn.title = 'Stop the server (closes every session and stops what they run; they reattach when you send to them)';
      stopBtn.setAttribute('aria-label', 'Stop the server');
      holdToRun(stopBtn, stopServer);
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
    const top = h('div', 'uc-top');
    top.append(h('span', null, t.progress.text + '…'), h('span', 'uc-pct', `${t.progress.at}/${t.progress.of}`));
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
    b.title = install ? 'Install IroWell (this client’s server code and the newest Claude Code) on the host'
      : t.retry ? 'Try the update again. Running sessions move over as they go idle.'
      : `${t.stale || 'A new version is ready.'} Running sessions move over as they go idle.`;
    b.onclick = async () => {
      // (the switch ends the shells of the built-in terminal, with what runs in them: said first)
      if (!install && !t.retry) {
        const r = await call('shellBusy', {}, { quiet: true });
        if (r?.busy && !await ask(null, { ok: 'Update, ending what runs in the shell' })) return; // (a confirmation is its button alone)
      }
      call('deploy');
    };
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
  // Claude Code isn't logged in on the server: every turn would end at once with "Not logged in".
  // Log in logs it in from here; the command (the server's own Claude Code) does it in a terminal there.
  // This notice goes once the daemon sees the login.
  loginNeeded = !!t.login;
  if (t.login) {
    const box = h('div', 'conn-login');
    box.id = 'loginNotice';
    const cmd = h('code', null, t.login);
    cmd.title = 'Click to copy';
    cmd.onclick = () => copyText(t.login, cmd);
    const btn = h('button', 'primary', 'Log in');
    btn.id = 'loginBtn';
    btn.onclick = () => showLogin();
    box.append(h('b', null, 'Claude is not logged in'), h('span', null, ` on ${t.host === 'local' ? 'this machine' : t.host}.`), btn,
      h('span', 'muted', 'Or run this there in a terminal; this notice goes away by itself:'), cmd);
    c.append(box);
  }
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
async function stopServer() { // (held: hold.js)
  await call('shutdown');
}
// Another server was picked: its sessions, folders, models and limits replace this one's.
function forgetServer() {
  codexControls.reset();
  closeBtw();
  showPage(null);
  stylesPage.reset();
  closeFloating(false); closeModal();
  resources.reset();
  pendingCommand = null;
  for (const k of Object.keys(buffers)) delete buffers[k];
  btwTexts.clear();
  sessions = {};
  current = null; restoreSid = null; restoreClaude = null; wantNonce = null; wantDraft = null;
  lastSeq = 0; folders = null; foldersGen++; remoteHome = null; skew = 0;
  modelList = []; defaultModel = ''; modelsAsked = null; $('model').length = 1; appSettings = null;
  lastLimits = null; lastLimitsAt = 0; lastForecast = null; codexLimits = null; codexLimitsRead = null;
  // Away and forward mode are the old server's: until the new one says otherwise (loadAway, loadForward), none. Kept,
  // the page stayed dimmed over a server that never came up, its picker and Start server under the dim.
  away = null; forward = null; beforeAway = null; awaitingReport = null;
  showAwayView(false);
  if (awayPicking) pickAway(false);
  gotLeftRunning([]);
  clearComposer();
  progress.reset();
  todo.reset();
  renderList(); renderFeed(); shell.reset();
}

function apply(e) {
  if (e.kind === 'created') {
    sessions[e.sid] = { engine: e.engine || 'claude', nativeSessionId: e.nativeSessionId || e.claudeSessionId, modelChoice: e.modelChoice, effortChoice: e.effortChoice, fromUi: e.fromUi, historyMode: e.historyMode, permissions: e.permissions, approvalsReviewer: e.approvalsReviewer,
      cwd: e.cwd, title: e.title, state: 'idle', model: e.model, mode: e.mode, effort: e.effort, effortChoice: e.effortChoice, claudeSessionId: e.claudeSessionId, events: [],
      dormant: !!e.dormant, lastActive: e.lastActive || e.ts, color: e.color, own: e.own, keepTitle: e.keepTitle };
    if (wantNonce && e.nonce === wantNonce) {
      wantNonce = null;
      // A session shown before the server had it (a new one, a branch) becomes this one once its first
      // message or copied conversation is in too (openPending): no half-drawn page in between.
      if (sessions[wantDraft]?.pending) sessions[wantDraft].pending.sid = e.sid;
      // It opens only if you are still where you asked for it: a session you moved to meanwhile (a
      // new draft with text in it, say) keeps the page and the input.
      else if (current === wantFrom) current = e.sid;
      wantDraft = null;
    } else if (e.sid === restoreSid) { current = e.sid; restoreSid = restoreClaude = null; }
    // (a restarted daemon lists it again, detached, under a new sid)
    else if (restoreClaude && e.dormant && identity(sessions[e.sid]) === restoreClaude) { current = e.sid; restoreClaude = null; }
    else if (e.sid === wantOpen) { wantOpen = null; current = e.sid; } // (the away agent, started by a click on its row)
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
  if (e.kind === 'codex_reset') {
    s.events = s.events.filter(x => x.kind === 'created' || x.kind === 'init');
    s.events.push(e); s.codexCursor = e.cursor; s.codexPlan = [];
    if (e.sid === current && !replaying) renderFeed();
    return;
  }
  if (e.kind === 'codex_history') { s.codexCursor = e.cursor; s.historyMode = e.historyMode || s.historyMode; }
  if (e.kind === 'codex_plan') s.codexPlan = e.plan;
  if (e.kind === 'codex_turn') s.lastActive = e.ts;
  if (s.streams) dropStreams(s, e);
  if (e.kind === 'state') s.state = e.state;
  if (e.kind === 'suggest') { s.suggestion = e.text; if (e.sid === current) updateGhost(); return; }
  if (e.kind === 'stats') { const { type, seq, sid: _, ts, kind, ...st } = e; s.stats = st; s.statsTold = (s.statsTold || 0) + 1; if (e.sid === current) renderControls(); return; }
  if (e.kind === 'queue') { s.queue = e.items; if (e.sid === current) renderQueue(); return; }
  if (e.kind === 'user_text') { s.suggestion = null; s.lastActive = e.ts; s.unsentAt = 0; }
  if (e.kind === 'codex_item' && e.item.type === 'userMessage') s.suggestion = null;
  if (e.kind === 'msg' && e.msg.type === 'result') s.lastActive = e.ts;
  countWaits(s, e);
  if (e.kind === 'init') {
    if (e.engine === 'codex') {
      if (buffers[e.sid] && e.nativeSessionId) { buffers[`codex:${e.nativeSessionId}`] = buffers[e.sid]; delete buffers[e.sid]; }
      s.nativeSessionId = e.nativeSessionId; s.permissionLabel = e.permissionLabel; s.nativePermissions = e.nativePermissions; s.effectiveReviewer = e.effectiveReviewer; s.historyMode = e.historyMode;
    }
    if (buffers[e.sid] && e.claudeSessionId) { buffers[e.claudeSessionId] = buffers[e.sid]; delete buffers[e.sid]; } // now keyed by it
    s.claudeSessionId = e.claudeSessionId; s.model = e.model; if (e.mode) s.mode = e.mode;
    if (e.sid === current) { progress.sync(); todo.sync(); } }
  if (e.kind === 'meta') {
    if ('permissions' in e) s.permissions = e.permissions;
    if ('approvalsReviewer' in e) s.approvalsReviewer = e.approvalsReviewer;
    if ('effectiveReviewer' in e) s.effectiveReviewer = e.effectiveReviewer;
    if ('effort' in e) s.effortChoice = e.effort;
    if ('title' in e) s.title = e.title;
    if ('mode' in e) s.mode = e.mode;
    if ('model' in e) s.modelChoice = e.model;
    if ('color' in e) s.color = e.color;
  }
  if (e.kind === 'closed') s.closed = true;
  // A reattached or branched session first gets its earlier conversation, up to the divider: not new messages
  if (e.kind === 'created') s.pastLoading = !!e.resumed;
  if (e.kind === 'sys' && (e.subtype === 'resumed' || e.subtype === 'branched')) s.pastLoading = false;
  if (e.kind === 'unsent') { // a message taken back before Claude got it (Stop right after sending it): as if never sent
    s.events = s.events.filter((x) => !((x.kind === 'user_text' || x.kind === 'notify') && x.uuid === e.uuid));
    if (pendingCommand && (pendingCommand.sid ?? e.sid) === e.sid) pendingCommand = null;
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
      pendingUi.stick ??= following();
      const before = view?.turn;
      appendEvent(e);
    // Older Codex events may first show the question when the native item arrives.
      const sent = e.kind === 'user_text' ? view?.turn?.seq === e.seq
        : e.kind === 'codex_item' && e.item.type === 'userMessage' && !!view?.turn && view.turn !== before;
      // a new message is pinned at the top (not the log replayed right after a (re)connect, nor the earlier
      // conversation of a reattached session: that scrolled smoothly past every turn, for seconds)
      // (not one that comes while you read further up, a queued message's or another page's: only one just sent here)
      if (sent && !s.pastLoading && !replaying && Date.now() - syncedAt > 2000
        && (!scrolledUp || Date.now() - sentAt < 15000)) {
        // The scroll to the bottom of a just reattached session's log is still waiting for the next frame, and the
        // feed sits at the top: start from where that scroll ends (its last turn), so it does not cross the whole log
        const prev = view.turns.at(-2)?.sec;
        if (pendingUi.stick && prev) { fitFeedPad(); feed().scrollTop = pinTop(feed(), prev); }
        jumpToTurn(view.turn.sec); pendingUi.stick = false;
      }
    }
    pendingUi.controls = true;
    if (e.kind === 'user_text') { const a = actOf(e.sid); a.turnStart ??= Date.now() - skew; a.tickAt = Date.now(); a.tokens = 0; a.thinkingAt = 0; }
    if (e.kind === 'codex_turn' || (e.kind === 'msg' && e.msg.type === 'result')) actOf(e.sid).turnStart = null;
  }
  if (e.kind === 'user_text' || e.kind === 'codex_item' || (e.kind === 'sys' && e.subtype === 'branched')) {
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
// Two texts of an input, one after the other (a blank line between).
const joinText = (a = '', b = '') => (a.trim() && b.trim() ? `${a.replace(/\s+$/, '')}\n\n${b}` : a.trim() ? a : b);
function failPending(stand, back) {
  const d = sessions[stand];
  if (!d?.pending) return;
  if (d.pending.kind === 'new') {
    const { typed: text, attachments: sent, skills = [] } = d.pending; // what you typed (not the stand-in text an image alone is sent with)
    d.pending = null;
    if (!d.keepTitle) d.title = d.own ? 'Away agent' : 'New session';
    if (current === stand) {
      const m = mergeRefs(sent, attachments, input.value);
      input.value = joinText(text, m.text);
      attachments = m.list;
      selectedSkills = mergeSkills(skills, selectedSkills);
      renderAttachments(); fitInput(); updateGhost();
      renderFeed();
    } else { // left meanwhile: it goes before what you typed there since, as above
      const b = buffers[stand], m = mergeRefs(sent, b?.attachments || [], b?.text || '');
      buffers[stand] = { text: joinText(text, m.text), attachments: m.list, skills: mergeSkills(skills, b?.skills) };
    }
    return renderList();
  }
  const kept = buffers[stand];
  delete buffers[stand]; delete sessions[stand];
  if (current !== stand) {
    // What the branch kept in its input goes back to the session it branched from, after that one's own.
    if (kept && sessions[back]) {
      if (current === back) putBack(kept.text, kept.attachments, undefined, kept.skills);
      else {
        const b = buffers[bufKey(back)], m = mergeRefs(b?.attachments || [], kept.attachments, kept.text);
        buffers[bufKey(back)] = { text: joinText(b?.text, m.text), attachments: m.list, skills: mergeSkills(b?.skills, kept.skills) };
      }
    }
    return renderList();
  }
  current = null;
  if (!sessions[back]) { renderList(); renderFeed(); return; }
  // What was typed while the branch was starting comes along, after what that session kept in its input.
  const text = input.value, images = attachments, skills = selectedSkills;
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
  if (view) { fitFeedPad(); holdPin(); } // the reply fills the blank space below
  if (stick && !pinned) scrollDown();
}

// ---------------------------------------------------------------- sidebar / header

// Three states: busy (green: working, or anything still running in the background), idle (yellow:
// alive with nothing running, safe to detach), detached (grey: no Claude process here any more).
function sessionStatus(s) {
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
function countWaits(s, e) {
  const w = (s.waits ??= { userSent: null, agentEnd: null, working: false });
  if (e.kind === 'user_text' || (e.kind === 'codex_item' && e.item.type === 'userMessage')) { w.userSent = e.ts; w.working = true; }
  else if (e.kind === 'notify') w.working = true;
  else if (e.kind === 'codex_turn' || (e.kind === 'msg' && e.msg.type === 'result')) { w.agentEnd = e.ts; w.working = false; }
}
function recountWaits(s) {
  s.waits = null;
  for (const e of s.events) countWaits(s, e);
}
function waits(s) {
  const w = s.waits;
  return { userSent: w?.userSent ?? null, agentEnd: w?.agentEnd ?? null, working: !!w?.working && inTurn(s) };
}

// The turn end you last looked at, per session: a later one is news until you open the session. The
// server's daemon keeps it ('seen' events, and ahead of the log on every (re)load a { type: 'seen' } of
// them all), so every page of that server agrees, in any tab, browser or computer.
let seenEnds = {};
function gotSeen(sid, end) {
  if (typeof end === 'number' && end > (seenEnds[sid] || 0)) { seenEnds[sid] = end; schedule(); }
}
function unseen(sid, end) {
  if (!end || end <= (seenEnds[sid] || 0)) return false;
  if (sid !== current) return true;
  seenEnds[sid] = end; // the open session: you are looking at it
  call('seen', { sid, end }, { quiet: true });
  return false;
}

// All times on the page move together on one clock that ticks on the minute, so the rows never
// change at different moments. `t` is an event's time, on the server's clock (see `skew`).
let clockNow = Date.now();
function since(t) {
  if (!t) return '—';
  const m = Math.max(0, Math.floor((clockNow - skew - t) / 60000));
  if (m < 1) return 'now';
  if (m < 10) return `${m}m`;             // minute steps for the first 10 minutes
  if (m < 60) return `${m - (m % 5)}m`;   // then 5-minute steps
  const hrs = Math.floor(m / 60);
  return hrs < 24 ? `${hrs}h` : `${Math.floor(hrs / 24)}d`;
}

const collapsedDirs = new Set((() => { try { return JSON.parse(localStorage.getItem('iro-collapsed-dirs') || '[]'); } catch { return []; } })());
const tilde = (p) => (remoteHome && (p === remoteHome || p.startsWith(remoteHome + '/')) ? '~' + p.slice(remoteHome.length) : p);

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
  // the provider a session runs on, in its row's top-right corner (the marks from Simple Icons, CC0)
  anthropic: '<svg viewBox="0 0 24 24" width="10" height="10" fill="currentColor"><path d="M17.304 3.541h-3.672l6.696 16.918H24Zm-10.608 0L0 20.459h3.744l1.37-3.553h7.005l1.369 3.553h3.744L10.536 3.541Zm-.371 10.223L8.616 7.82l2.291 5.945Z"/></svg>',
  openai: '<svg viewBox="0 0 24 24" width="10" height="10" fill="currentColor"><path d="M22.282 9.821a5.985 5.985 0 0 0-.516-4.91 6.046 6.046 0 0 0-6.51-2.9A6.065 6.065 0 0 0 4.981 4.18a5.985 5.985 0 0 0-3.998 2.9 6.046 6.046 0 0 0 .743 7.097 5.98 5.98 0 0 0 .51 4.911 6.051 6.051 0 0 0 6.515 2.9A5.985 5.985 0 0 0 13.26 24a6.056 6.056 0 0 0 5.772-4.206 5.99 5.99 0 0 0 3.997-2.9 6.056 6.056 0 0 0-.747-7.073zM13.26 22.43a4.476 4.476 0 0 1-2.876-1.04l.141-.081 4.779-2.758a.795.795 0 0 0 .392-.681v-6.737l2.02 1.168a.071.071 0 0 1 .038.052v5.583a4.504 4.504 0 0 1-4.494 4.494zM3.6 18.304a4.47 4.47 0 0 1-.535-3.014l.142.085 4.783 2.759a.771.771 0 0 0 .78 0l5.843-3.369v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.5 4.5 0 0 1-6.14-1.646zM2.34 7.896a4.485 4.485 0 0 1 2.366-1.973V11.6a.766.766 0 0 0 .388.676l5.815 3.355-2.02 1.168a.076.076 0 0 1-.071 0l-4.83-2.786A4.504 4.504 0 0 1 2.34 7.872zm16.597 3.855-5.833-3.387L15.119 7.2a.076.076 0 0 1 .071 0l4.83 2.791a4.494 4.494 0 0 1-.676 8.105v-5.678a.79.79 0 0 0-.407-.667zm2.01-3.023-.141-.085-4.774-2.782a.776.776 0 0 0-.785 0L9.409 9.23V6.897a.066.066 0 0 1 .028-.061l4.83-2.787a4.5 4.5 0 0 1 6.68 4.66zm-12.64 4.135-2.02-1.164a.08.08 0 0 1-.038-.057V6.075a4.5 4.5 0 0 1 7.375-3.453l-.142.08-4.778 2.758a.795.795 0 0 0-.393.681zm1.097-2.365 2.602-1.5 2.607 1.5v2.999l-2.597 1.5-2.607-1.5Z"/></svg>',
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
  // (while away mode is on: each live session has its box; the page is dimmed but for the ticked ones, and the agent's input)
  const picking = !!away?.on;
  if (awayPicking !== picking) return pickAway(picking);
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
  const standIns = new Set(Object.values(sessions).map((s) => s.pending?.sid).filter(Boolean));
  const byUse = Object.entries(sessions).filter(([sid, s]) => (!s.draft || s.pending) && !s.own && !standIns.has(sid) && folderShown(s.cwd))
    .sort(([ka, a], [kb, b]) => alive(b) - alive(a) || (kb === current) - (ka === current) || (b.lastActive || 0) - (a.lastActive || 0));
  const seen = new Set(); // Claude session ids already listed: a reattached session shows up once, as the live copy
  for (const [sid, s] of byUse) {
    if (nativeId(s) && seen.has(identity(s))) continue;
    if (nativeId(s)) seen.add(identity(s));
    if (!groups.has(s.cwd)) groups.set(s.cwd, []);
    const rows = groups.get(s.cwd);
    if (!alive(s) && rows.length >= SIDEBAR_MAX && sid !== current) continue;
    rows.push([sid, s]);
  }
  for (const rows of groups.values()) rows.sort(([, a], [, b]) => (b.lastActive || 0) - (a.lastActive || 0));
  for (const d of folders || []) if (!groups.has(d)) groups.set(d, []);
  // A draft (a new session, before its first message) has no row: it shows up once that message starts it.
  for (const s of Object.values(sessions)) if (s.draft && !s.pending && !s.own && !groups.has(s.cwd)) groups.set(s.cwd, []);
  if (!groups.size) list.append(h('div', 'side-empty', folders ? 'No folders yet. Add one with the button above.' : ''));
  let rings = false; // a dot sending out two rings (waiting on you, or a turn not looked at yet): the logo turns
  // Folders stay put: sorted by path, never by what is open or used last.
  for (const [dir, rows] of [...groups].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const folder = h('div', 'folder' + (collapsedDirs.has(dir) ? ' collapsed' : '') + (flashed?.dir === dir && performance.now() - flashed.at < 1400 ? ' flash' : ''));
    folder.dataset.dir = dir;
    const head = h('div', 'folder-head');
    head.tabIndex = 0;
    const name = tilde(dir);
    const n = rows.length;
    const acts = h('span', 'folder-acts');
    acts.append(
      iconBtn('folder-btn', 'history', 'Past sessions in this folder', () => openHistory(dir)),
      iconBtn('folder-btn folder-new', 'plus', 'New session in this folder', () => newDraft(dir)),
    );
    // Folded, its rows don't show: a dot on the bar says one of them wants you (asks, or a turn not looked at yet).
    const calling = rows.map(([sid, s]) => rowDot(sid, s)).find((d) => / st-ask| unseen/.test(d)) || '';
    head.append(h('span', 'folder-chev'), h('span', 'folder-name', name.split('/').filter(Boolean).pop() || name), h('span', 'folder-path', name),
      ...(calling ? [h('span', 'folder-call ' + calling)] : []), h('span', 'folder-n', n ? String(n) : ''), acts);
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
    for (const [sid, s] of rows) {
      const row = sessionRow(sid, s);
      if (row.rings) rings = true;
      folder.append(row);
    }
    list.append(folder);
  }
  // Away mode's own agent: above the folders (its folder is away mode's, never one of yours). While away mode is on
  // and it isn't started yet (it starts when it is needed: a message from Slack, or a click here), its row shows the
  // logo turning.
  const agent = Object.entries(sessions).filter(([, s]) => s.own === 'away' && !s.draft).sort(([, a], [, b]) => alive(b) - alive(a) || (b.lastActive || 0) - (a.lastActive || 0))[0];
  if (agent && alive(agent[1])) adoptAgent(agent[0]);
  if (agent) {
    const row = sessionRow(...agent);
    if (row.rings) rings = true;
    row.classList.add('away-agent');
    list.prepend(row);
  } else if (away?.on) list.prepend(h('div', 'agent-slot' + (current === AGENT_DRAFT ? ' active' : ''))); // (its kept row: put in below)
  const live = $('list');
  const sig = list.innerHTML + [...list.querySelectorAll('input')].map((b) => +b.checked).join('');
  if (sig !== listSig) {
    listSig = sig;
    // (the keyboard focus, on the same row or button of the new list)
    const f = document.activeElement, fs = f?.closest('.sess'), ff = f?.closest('.folder');
    const where = !live.contains(f) ? null : fs?.dataset.sid ? `.sess[data-sid="${CSS.escape(fs.dataset.sid)}"]${f.matches('.box') ? ' .box' : ''}`
      : ff ? `.folder[data-dir="${CSS.escape(ff.dataset.dir)}"] ${f.matches('.folder-new') ? '.folder-new' : f.matches('.folder-btn') ? '.folder-btn:not(.folder-new)' : '.folder-head'}` : null;
    live.replaceChildren(...list.childNodes);
    live.querySelector('.agent-slot')?.replaceWith(agentLoadingRow());
    if (where) live.querySelector(where)?.focus({ preventScroll: true });
    syncDots(live);
  } else if (away?.on && !agent) agentLoadingRow();
  // (the agent's conversation shows while away; any other session's doesn't: see showAwayView)
  agentOpen(!!sessions[current]?.own);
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
// A session's row in the sidebar. While away mode's sessions are being picked, a live one with a Claude session id
// has a box in front: ticked, away mode watches it (at once: see awayPick), and the row is not dimmed.
function sessionRow(sid, s) {
  const st = sessionStatus(s);
  const row = h('div', `sess ${st}` + (sid === current ? ' active' : ''));
  const color = sessionColor(s.color);
  // its leading bar; the default accent otherwise. A detached row not open goes grey whatever its colour (style.css).
  if (color && !(st === 'detached' && sid !== current)) row.style.setProperty('--sc', color);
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
  provider.innerHTML = ICONS[s.engine === 'codex' ? 'openai' : 'anthropic'];
  provider.title = s.engine === 'codex' ? 'OpenAI · Codex' : 'Anthropic · Claude';
  t.append(forwarded(s) ? h('span', 'fwd-logo') : h('span', dot), title, provider);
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
    wait('wait-user', 'user', since(w.userSent), 'You: time since you last sent Claude a message'),
    wait('wait-agent', 'agent', w.working ? '…' : since(w.agentEnd), w.working
      ? 'Agent: Claude is working on something right now'
      : 'Agent: time since Claude\'s main process last finished a turn'));
  const m = h('div', 'm');
  m.append(times, bgEl);
  row.append(t, m);
  row.onclick = () => select(sid);
  row.onkeydown = (ev) => { if (ev.target === row && (ev.key === 'Enter' || ev.key === ' ')) { ev.preventDefault(); row.onclick(); } };
  row.oncontextmenu = (ev) => { ev.preventDefault(); if (!s.pending) sessionMenu(sid, pointer(ev)); };
  if (awayPicking && !s.own && nativeId(s) && alive(s)) {
    const box = h('input', 'box');
    box.type = 'checkbox';
    box.checked = !!away?.on && away.sessions.some((x) => x.cid === nativeId(s));
    box.setAttribute('aria-label', `Watch "${s.title}" while away`);
    box.onclick = (ev) => ev.stopPropagation();
    box.onchange = () => { row.classList.toggle('picked', box.checked); awayPick(nativeId(s), box.checked); };
    row.classList.toggle('picked', box.checked);
    t.prepend(box);
    row.onclick = () => { box.checked = !box.checked; box.onchange(); };
  }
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

// ---------------------------------------------------------------- away mode (server/away.mjs)
// Away turns away mode on and opens the away agent's conversation (a draft: the agent starts ten minutes on, with what you
// wrote it in that minute, what the work is about, and what away mode had for it).
// While away mode is on each live session has a box in front: one ticked is watched while you are away, at once. The
// page is dimmed but for the ticked sessions (and the agent's input, its conversation open). Back turns away mode off: the report of the time away, a Markdown file on
// the server, opens once it is written (none if nothing was watched).
let away = null; // the server's: { on, since, sessions: [{ cid, sid, title }], alignRemindMin, giveUpMin, waiting, slack }
let awayPicking = false;
let awayBtn = null, awayDim = null;
// The logo as a mask the marks of away mode paint in their colour (style.css: .turn-q-logo, .ol-logo). (The SVG
// itself, put in the page, drew nothing on a request's card: its masks are found by id.)
document.documentElement.style.setProperty('--logo-mask', `url("data:image/svg+xml,${encodeURIComponent(logoSvg('#000', 'mask'))}")`);
let awaitingReport = null; // the report this page asked for (Back), while it is written: { since }
let lastReport = null; // the newest report the server announced (it may come before Back's own answer)
async function loadAway() {
  const a = await call('awayState', {}, { quiet: true });
  if (a) gotAway(a);
}
function gotAway(a) {
  away = a;
  renderAway();
  showAwayView(!!a?.on);
  schedule();
}
// The away agent's row before it is started: the logo turning in place of its dot. A click opens its conversation
// (a draft: the agent starts with the first message to it there, or when away mode first needs it).
// (one element, kept: the list is drawn again many times a minute, and a new logo would start its turn over)
let agentLoading = null, agentLoadingLogo = null;
function agentLoadingRow() {
  if (!agentLoading) {
    agentLoading = h('div', 'sess away-agent agent-loading');
    const t = h('div', 't');
    const logo = h('span', 'agent-logo');
    agentLoadingLogo = new LogoMotion(logo, 'agent-loading');
    t.append(logo, h('span', 'sess-title', 'Away agent'));
    agentLoading.append(t);
    agentLoading.title = 'Away agent: starts ten minutes after Away, with what you wrote it meanwhile';
    agentLoading.onclick = openAgent;
  }
  agentLoading.classList.toggle('active', current === AGENT_DRAFT);
  // (each time it is put in: a turn stops for good once its row is out of the page, as after a Back, and the next
  // Away put the same row back with its logo stopped half way)
  queueMicrotask(() => { if (agentLoading.isConnected) agentLoadingLogo.hold('loading', true); });
  return agentLoading;
}
let wantOpen = null; // the agent's sid asked for, opened as soon as the page has it
// The away agent's conversation: the agent's own once it runs, else a draft of it (what is sent there in the first
// minute waits for its end, when the agent starts with it; later, it starts the agent at once).
const AGENT_DRAFT = 'draft-away';
function openAgent() {
  const live = Object.entries(sessions).find(([, s]) => s.own === 'away' && alive(s));
  if (live) return select(live[0]);
  sessions[AGENT_DRAFT] ||= { draft: true, own: 'away', cwd: '', title: 'Away agent', state: 'draft', events: [], modeSet: true, mode: 'default' };
  select(AGENT_DRAFT);
}
// The agent started without the draft's message (a session needed it, or the user wrote on Slack): the draft gives
// way to it, with what was typed in it.
function adoptAgent(sid) {
  const d = sessions[AGENT_DRAFT];
  // (sent in the first ten minutes, it waited: the agent started with it)
  if (d?.pending?.waits) return queueMicrotask(() => { if (sessions[AGENT_DRAFT]?.pending) { openPending(AGENT_DRAFT, sid); renderList(); } });
  if (!d || d.pending) return;
  if (buffers[AGENT_DRAFT] && !buffers[bufKey(sid)]) buffers[bufKey(sid)] = buffers[AGENT_DRAFT];
  delete buffers[AGENT_DRAFT];
  delete sessions[AGENT_DRAFT];
  if (current === AGENT_DRAFT) queueMicrotask(() => { if (current === AGENT_DRAFT || !sessions[current]) { opened(sid); renderList(); } });
}
// While away mode is on, the page shows no session but the away agent: in place of the conversation and the rail,
// the logo turning; on the agent's conversation, the logo turns behind it.
let awayView = null, awayLogo = null, agentBack = null, agentBackLogo = null;
function showAwayView(on) {
  // (the usage page, a fresh page's or one open as Away began, gives way: while away it has no place, and kept, the
  // page was blank, the usage page hidden by away mode and away mode's logo by the usage page)
  if (on && !document.body.classList.contains('away-on')) showPage(null);
  document.body.classList.toggle('away-on', on);
  if (on && !awayView) {
    awayView = h('div', 'usage-wait away-view');
    awayView.setAttribute('aria-label', 'Away');
    document.querySelector('main').append(awayView);
    awayLogo = new LogoMotion(awayView, 'away-view');
    agentBack = h('div', 'agent-back');
    $('middle').prepend(agentBack);
    agentBackLogo = new LogoMotion(agentBack, 'agent-back');
  }
  syncAwayLogos();
}
// (each turns only while it shows)
function syncAwayLogos() {
  const on = !!away?.on, open = document.body.classList.contains('away-agent-open');
  awayLogo?.hold('away', on && !open);
  agentBackLogo?.hold('away', on && open);
}
function agentOpen(open) {
  if (document.body.classList.contains('away-agent-open') === open) return;
  document.body.classList.toggle('away-agent-open', open);
  syncAwayLogos();
}
function awayButton() {
  if (!awayBtn) {
    awayBtn = h('button', 'side-icon away-btn');
    awayBtn.type = 'button';
    awayBtn.id = 'awayBtn';
    awayBtn.onclick = () => (away?.on || awayPicking ? awayBack() : goAway());
  }
  renderAway();
  return awayBtn;
}
function renderAway() {
  if (!awayBtn) return;
  const on = !!away?.on || awayPicking;
  awayBtn.textContent = on ? 'Back' : 'Away';
  awayBtn.classList.toggle('on', on);
  awayBtn.title = away?.on ? `Away since ${new Date(away.since).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}: come back and read what happened`
    : 'Away: pick the sessions to watch while you are away';
}
// Away: away mode goes on at once, the away agent's conversation opens (to tell it what the work is about), and the
// sessions are picked beside it.
let beforeAway = null; // the session open before Away: open again after Back
async function goAway() {
  const was = current;
  const r = await call('awayStart', { sessions: [] });
  if (!r) return;
  beforeAway = was;
  gotAway(r);
  openAgent();
}
function pickAway(on) {
  awayPicking = on;
  document.body.classList.toggle('away-picking', on);
  if (on && !awayDim) {
    awayDim = h('div', 'away-dim');
    awayDim.onclick = () => { if (!away?.sessions.length) awayBack(); }; // (nothing picked yet: a click beside leaves)
    document.body.append(awayDim);
  } else if (!on && awayDim) { awayDim.remove(); awayDim = null; }
  renderAway();
  renderList();
}
async function awayPick(cid, on) {
  const r = on ? await call(away?.on ? 'awayWatch' : 'awayStart', away?.on ? { add: [cid] } : { sessions: [cid] }) : await call('awayWatch', { remove: [cid] });
  if (r) gotAway(r); else renderList(); // (refused: the box goes back to what holds)
}
// Back: away mode off, and the report of the time away opens (none if no session was watched).
async function awayBack() {
  if (!away?.on) return pickAway(false);
  const r = await call('awayStop');
  if (!r) return;
  const onAgent = !sessions[current] || !!sessions[current].own; // (the agent's session goes with away mode)
  gotAway(r);
  pickAway(false);
  if (sessions[AGENT_DRAFT]) { delete sessions[AGENT_DRAFT]; delete buffers[AGENT_DRAFT]; }
  if (onAgent) { if (beforeAway && sessions[beforeAway]) select(beforeAway); else { current = null; renderFeed(); } }
  beforeAway = null;
  if (r.reportSince == null) return;
  waitReport(r.reportSince);
}
// The report being written, in its dialog. Closed before it comes, it is offered once it does.
let reportClosedEarly = null; // the since of a report whose dialog was closed while it was written
function waitReport(since) {
  const body = openModal('While you were away');
  body.append(meta('Writing the report…'));
  onModalClose = () => { if (awaitingReport) reportClosedEarly = awaitingReport.since; awaitingReport = null; };
  awaitingReport = { since };
  if (lastReport?.since === since) showReport(lastReport);
}
function gotAwayReport(r) {
  if (r.error) {
    if (!awaitingReport || r.since !== awaitingReport.since || !$('modal')) return void tell(`The report of the time away could not be written: ${r.error}`);
    // (it failed: say so, with a way to try again)
    const body = $('modal').querySelector('.modal-body');
    const again = h('button', null, 'Try again');
    again.type = 'button';
    again.onclick = async () => {
      body.replaceChildren(meta('Writing the report…'));
      const out = await call('awayReport', { since: r.since, fresh: true });
      if (out && awaitingReport?.since === r.since) showReport(out);
      else if (!out && awaitingReport?.since === r.since) gotAwayReport({ since: r.since, error: 'no report' });
    };
    body.replaceChildren(meta(`The report could not be written: ${r.error}`, 'warn'), again);
    return;
  }
  lastReport = r;
  if (awaitingReport && r.since === awaitingReport.since && $('modal')) return showReport(r);
  if (reportClosedEarly === r.since) {
    reportClosedEarly = null;
    tell('The report of the time away is ready: click to read it');
    const t = document.querySelector('.toast.note');
    if (t) { t.style.cursor = 'pointer'; t.onclick = () => { t.remove(); showReport(r); }; }
  }
}
// ---------------------------------------------------------------- forward mode (server/forward.mjs)
// Send held for a second (a ring fills round it): the open session's conversation goes on in a Slack thread, and here
// it is read only, dimmed, the logo turning over it; send shows Slack's mark, and held again, forwarding ends. What is
// typed in the input goes first, as the session's message.
let forward = null; // the server's: { sessions: [{ cid, sid, uid, since }], slack: { set, connected, error } }
let fwdBack = null, fwdLogo = null;
// (Slack's mark, from send's own icon, for the messages sent from Slack: style.css, .turn-q-slack)
document.documentElement.style.setProperty('--slack-mask', `url("data:image/svg+xml,${encodeURIComponent($('send').querySelector('.ic-slack').outerHTML.replace('<svg ', '<svg xmlns="http://www.w3.org/2000/svg" '))}")`);
const forwarded = (s) => !!(nativeId(s) && !s.draft && forward?.sessions.some((x) => x.cid === nativeId(s)));
async function loadForward() {
  const f = await call('forwardState', {}, { quiet: true });
  if (f) gotForward(f);
}
function gotForward(f) {
  forward = f;
  renderControls();
  renderList();
}
// Whether send held now turns forward mode on or off: a session of yours that has started (detached: it is reattached first).
function canForward() {
  const s = sessions[current];
  return !!(connected && forward && s && !s.draft && !s.own && !s.pending && nativeId(s));
}
function renderForward(s, live) {
  const on = forwarded(s);
  document.body.classList.toggle('fwd-open', on);
  if (on && !fwdBack) {
    fwdBack = h('div', 'fwd-back');
    $('middle').prepend(fwdBack);
    fwdLogo = new LogoMotion(fwdBack, 'fwd-back');
  }
  fwdLogo?.hold('forward', on);
  const send = $('send'), off = on && !forward.slack.connected;
  send.classList.toggle('fwd', on);
  send.classList.toggle('off', off);
  if (on) {
    $('input').disabled = true;
    $('input').dataset.placeholder = 'Replying on Slack';
    send.disabled = !live;
  }
  send.title = !on ? 'Send (Enter) · hold: forward to Slack' : off ? 'Slack disconnected · reconnecting' : 'Hold to stop forwarding';
  send.setAttribute('aria-label', on ? 'Stop forwarding (hold)' : 'Send');
}
async function toggleForward() {
  let sid = current;
  const s = sessions[sid];
  if (!canForward()) return;
  if (forwarded(s)) return void gotForwardOr(await call('forwardStop', { cid: nativeId(s) }));
  if (!forward.slack.set) await loadForward(); // (set up since the page last heard)
  if (!forward.slack.set) {
    tell('Set up Slack first: Settings → Slack');
    $('settingsBtn').click();
    return;
  }
  if (!alive(s)) {
    const r = await reopen(s);
    if (!r) return;
    sid = r.sid;
  }
  const r = await call('forwardStart', { sid });
  if (!r) return;
  gotForward(r);
  // (what was typed goes as the session's message, now that Slack has the thread)
  if (current === sid && (input.value.trim() || attachments.length)) await sendNow();
}
const gotForwardOr = (f) => { if (f) gotForward(f); };
// send(), for the message typed before forwarding began.
async function sendNow() {
  const s = sessions[current];
  const text = input.value;
  const images = attachments.map(({ media_type, data }) => ({ media_type, data }));
  remember(text);
  const ok = await call('send', { sid: current, text: text.trim() ? text : IMAGE_ONLY, images });
  if (ok !== undefined && sessions[current] === s && input.value.startsWith(text)) clearComposer(input.value.slice(text.length).replace(/^\s*\n/, ''));
}

// The report in a dialog of its own, rendered; Export saves the Markdown file on this computer.
function showReport(r) {
  awaitingReport = null;
  const body = openModal(tilde(r.path));
  body.classList.add('report');
  body.parentElement.style.width = 'min(760px, 100%)';
  const exp = h('button', 'modal-act', 'Export');
  exp.type = 'button';
  exp.title = 'Save the report on this computer';
  exp.onclick = () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([r.text], { type: 'text/markdown' }));
    a.download = r.path.split('/').pop();
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  body.parentElement.querySelector('.modal-head').lastChild.before(exp);
  body.append(markdown(r.text));
}

// A new session starts with the defaults from Settings (model, effort, permission mode, kept on the
// server); one of them left unset follows Claude's own settings, as the terminal does. What you pick in
// a draft (`modeSet`, `modelSet`, `effortSet`) stays; the defaults only fill in what you have not touched.
// A session cleared or branched from another one starts with that one's mode and model.
let appSettings = null; // from the server: { defaults: { model, effort, mode }, usageInterval, intervals }
function fillDraft(d) {
  if (d.engine === 'codex') {
    const def = appSettings?.codexDefaults || {};
    if (!d.modelSet) d.modelChoice = def.model || undefined;
    if (!d.effortSet) d.effortChoice = def.effort || undefined;
    if (!d.modeSet) d.mode = def.mode || 'default';
    if (!d.permissionsSet) { d.permissions = def.permissions; d.approvalsReviewer = def.approvalsReviewer; }
    return;
  }
  const def = appSettings?.defaults || {};
  if (!d.modelSet) d.modelChoice = def.model || undefined;
  if (!d.modeSet) d.mode = def.mode || d.claudeMode || d.mode;
  if (!d.effortSet) {
    // Else the effort Claude's settings give the model it will run (modelSettings), or in general (effortLevel).
    const m = (modelList.find((x) => x.value === d.modelChoice)?.resolvedModel || d.modelChoice || defaultModel || '').replace(/\[.*\]$/, '');
    d.effort = def.effort || (m && d.claudeEfforts?.[m]) || d.claudeEffort || d.effort;
  }
}
async function loadSettings() {
  const st = await call('getSettings', {}, { quiet: true });
  if (st) gotSettings(st);
}
function gotSettings(st) {
  const interval = appSettings?.usageInterval;
  appSettings = st;
  if ('color' in st) gotThemeColor(st.color);
  for (const d of Object.values(sessions)) if (d.draft) fillDraft(d);
  if (sessions[current]?.draft) renderControls();
  // Its charts follow the sampling interval. On a fresh page the usage page may be drawn before the
  // settings arrive: it then assumed 30 minutes.
  if ((interval || 30) !== st.usageInterval && !$('usageView').hidden) showUsagePage({ quiet: true, provider: usagePageProvider });
}
// Where Settings has no default, the terminal's: the draft's folder's settings.json permissions.defaultMode and effortLevel.
function askClaudeDefaults(d) {
  call('claudeDefaults', { cwd: d.cwd }, { quiet: true }).then((c) => {
    if (!c || !d.draft || (d.engine || 'claude') !== 'claude') return;
    d.claudeMode = c.mode; d.claudeEffort = c.effort; d.claudeEfforts = c.modelEfforts;
    fillDraft(d);
    if (sessions[current] === d) renderControls();
  });
}
function newDraft(dir, from, title) {
  const engine = from?.engine || appSettings?.defaultEngine || localStorage.getItem(`iro-engine:${serverId}:${dir}`) || 'claude';
  const modelChoice = from?.modelChoice || (title ? from?.stats?.model || from?.model : undefined);
  const effort = from?.stats?.model ? from.stats.effort : from?.effort;
  const picks = { mode: from?.mode, modeSet: !!from?.mode, modelChoice, modelSet: !!modelChoice,
    effort, effortSet: !!title && effort != null,
    ...(engine === 'codex' ? { modelSet: !!from, effortChoice: from?.effortChoice || (title ? from?.effort : undefined), effortSet: !!from, permissions: from?.permissions, approvalsReviewer: from?.approvalsReviewer, permissionsSet: !!from } : {}) };
  let sid = Object.keys(sessions).find((k) => sessions[k].draft && !sessions[k].pending && sessions[k].cwd === dir && (sessions[k].engine || 'claude') === engine);
  // The folder's draft (one at most) is reused, with its text. /clear carries over the session's title and settings.
  if (sid && from && sessions[sid] !== from) { Object.assign(sessions[sid], picks); fillDraft(sessions[sid]); }
  if (!sid) {
    sid = 'draft-' + nonce().slice(0, 8);
    sessions[sid] = { engine, draft: true, cwd: dir, title: 'New session', state: 'draft', events: [], ...picks };
    fillDraft(sessions[sid]);
    if (engine === 'claude') askClaudeDefaults(sessions[sid]);
  }
  if (title) Object.assign(sessions[sid], { title, keepTitle: true });
  if (collapsedDirs.delete(dir)) saveCollapsed();
  select(sid);
}
// Where the pointer is, for placeNear (layer.js): a rectangle of no size.
const pointer = (ev) => ({ left: ev.clientX, right: ev.clientX, top: ev.clientY, bottom: ev.clientY });
// A small menu below `at` (a rectangle, or a point: pointer()), or above it where there is no room;
// align 'end' puts its right edge at `at`'s. Items: { label, run, title, cls }
// (no `run`: disabled), or 'sep'. A click outside or Esc closes it. `hold`: it runs once held for half
// a second (hold.js), and `info()` (a promise of text) shows beside the menu while it is held.
function contextMenu(items, at, { align = 'start', gap = 0 } = {}) {
  const m = h('div', 'ctx-menu');
  const close = () => { if (isLayer(m)) hideLayer(); };
  const onEsc = (ev) => { if (ev.key === 'Escape') { ev.stopPropagation(); close(); } };
  for (const it of items) {
    if (it === 'sep') { m.append(h('div', 'ctx-sep')); continue; }
    const b = h('button', 'ctx-item' + (it.cls ? ' ' + it.cls : ''), it.label);
    if (it.key) b.append(h('span', 'ctx-key', it.key)); // (the key or click that does the same)
    if (it.title) b.title = it.title;
    if (it.run && it.hold) {
      if (it.info) b.onmouseenter = () => it.info(); // (fetched ahead, to be there when the hold starts)
      holdToRun(b, () => { close(); it.run(); }, it.info && { onStart: () => showInfo(b, it.info), onEnd: hideInfo });
    } else if (it.run) b.onclick = () => { close(); it.run(); }; else b.disabled = true;
    m.append(b);
  }
  // While an item with `info` is held: what it will do, in a card beside the menu.
  let info = null;
  async function showInfo(b, get) {
    const card = h('div', 'ctx-menu hold-info');
    info = card;
    const text = await get();
    if (info !== card || !text) return;
    card.append(h('div', 'dlg-text', text));
    document.body.append(card);
    const mr = m.getBoundingClientRect(), br = b.getBoundingClientRect();
    const right = mr.right + 6 + card.offsetWidth <= window.innerWidth - 8;
    card.style.left = `${right ? mr.right + 6 : Math.max(8, mr.left - 6 - card.offsetWidth)}px`;
    card.style.top = `${Math.max(8, Math.min(br.top - 4, window.innerHeight - card.offsetHeight - 8))}px`;
  }
  function hideInfo() { info?.remove(); info = null; }
  showLayer(m, { onClose: () => { hideInfo(); m.remove(); document.removeEventListener('keydown', onEsc, true); } });
  document.body.append(m);
  placeNear(m, at, { gap, align });
  document.addEventListener('keydown', onEsc, true);
}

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
  const id = nativeId(sessions[sid]);
  contextMenu([
    ...(id ? [{ label: 'Copy session ID', run: () => copyText(id, $('list'), 'Session ID copied') }] : []),
    { label: 'Archive', run: () => archiveSession(sid), hold: alive(sessions[sid]), cls: 'danger', title: 'Hide it from the sidebar; Past sessions can reopen it' },
  ], at);
}

// Stops it if it runs and drops the row; the transcript stays, so Past sessions can reopen it.
async function archiveSession(sid) {
  const s = sessions[sid];
  if (!s) return;
  await call('archive', { sid, claudeSessionId: s.claudeSessionId || null });
}

// Unregisters the folder and detaches its sessions (the server does): Claude's memory of it stays on disk.
async function removeFolder(dir) {
  const r = await call('removeFolder', { path: dir });
  if (!r) return;
  setFolders(r.folders);
  for (const [sid, s] of Object.entries(sessions)) if (s.draft && s.cwd === dir) delete sessions[sid];
  if (current && (!sessions[current] || sessions[current].cwd === dir)) { current = null; renderFeed(); }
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

function select(sid) {
  showPage(null);
  // Each session keeps its own input: what you typed here waits for you to come back, and the
  // session you open shows its own (empty if nothing). An empty draft goes away when you leave it.
  if (current !== sid) {
    const empty = !input.value.trim() && !attachments.length;
    // (while a reconnect replays the log nothing is open yet: what is typed belongs to the session it brings back)
    const from = current ? bufKey(current) : restoreClaude || restoreSid;
    if (from) {
      if (empty) delete buffers[from];
      else buffers[from] = { text: input.value, attachments, skills: selectedSkills };
    }
    // (one with a mode, model or effort picked is kept: those were lost with it)
    const d = current && sessions[current];
    if (empty && d?.draft && !d.pending && !d.modeSet && !d.modelSet && !d.effortSet) delete sessions[current];
    const b = buffers[bufKey(sid)];
    input.value = b?.text || ''; attachments = b?.attachments || []; selectedSkills = b?.skills || [];
    histIndex = null; inputExpanded = false;
    renderAttachments(); hidePopup();
  }
  restoreSid = restoreClaude = null; // picked: the replay does not take you back to the one open before
  current = sid;
  fitInput(); updateGhost();
  renderList();
  opened(sid);
  if (!shell.isOpen()) $('input').focus();
}
// `sid` is the open session now (picked, or the session a stand-in or a detached copy became): what
// belongs to the open session follows it.
function opened(sid) {
  current = sid;
  if (btw && btw.sid !== sid) closeBtw(); // the side window belongs to the session it asks about
  renderFeed();
  refreshBtwList();
  if (!sessions[sid]?.draft) { pollStats(); loadActivity(sid); }
  shell.render();
}

// A session remembered from before a daemon restart has no events here: show its earlier
// conversation, read from the transcript (sending a message reattaches it).
async function loadTranscript(sid) {
  const s = sessions[sid];
  if (!s || s.transcript) return;
  s.transcript = 'loading';
  const result = await call('transcript', { engine: s.engine, nativeSessionId: nativeId(s), claudeSessionId: s.claudeSessionId, cwd: s.cwd }, { quiet: true });
  const evs = s.engine === 'codex' && result ? [{ kind: 'codex_history', ...result }] : result;
  if (s.engine === 'codex' && result) { s.codexCursor = result.cursor; s.historyMode = result.historyMode; }
  // e.g. the transcript is gone: the row still reattaches. Not connected yet (a reload replays the
  // event log before the connection status arrives): asked again once it is up.
  if (!evs) { s.transcript = connected ? 'failed' : null; return; }
  s.transcript = 'done';
  s.events.splice(1, 0, ...evs.map((e) => ({ ...e, sid, ts: null }))); // after 'created', before 'closed'
  recountWaits(s);
  if (current === sid) renderFeed();
}

// "claude-opus-5-5[1m]" -> "Opus 5.5 (1M)", or the catalog's display name when we have it.
function shortModel(m) {
  if (!m) return '';
  const known = modelList.find((x) => x.resolvedModel === m || x.value === m);
  if (known?.displayName && known.value !== 'default') return known.displayName;
  const x = /^(?:claude-)?([a-z]+)-(\d+)(?:-(\d+))?(\[1m\])?/i.exec(m);
  if (!x) return m.replace(/^claude-/, '');
  return `${x[1][0].toUpperCase()}${x[1].slice(1)} ${x[2]}${x[3] ? '.' + x[3] : ''}${x[4] ? ' (1M)' : ''}`;
}

function renderControls() {
  const s = sessions[current];
  shell.render(); // its button shows once the session has started
  const live = connected && (s?.draft || alive(s));
  if (s?.draft) fillDraft(s); // (the model it will run decides the effort Claude's settings give)
  // A detached session still takes input: sending reattaches it first.
  const detached = !!s && !s.draft && !alive(s);
  const canReattach = connected && detached && !!nativeId(s);
  $('send').disabled = !(live || canReattach);
  // (typing goes on through a dropped connection: the keys pressed while it was down went nowhere)
  $('input').disabled = !(s?.draft || alive(s) || (detached && nativeId(s)));
  if (s?.pending || s?.codexSettingsPending) $('send').disabled = true; // typing is fine; it sends once the session has started (or its setting changes are acknowledged)
  $('input').dataset.placeholder = canReattach ? 'Detached · sending a message reattaches it first' : s?.engine === 'codex' ? INPUT_PLACEHOLDER.replace('@ files', '@ files · $ skills') : INPUT_PLACEHOLDER; // updateGhost() shows it
  renderForward(s, live);
  $('stop').disabled = !(live && inTurn(s));
  $('model').disabled = $('mode').disabled = $('effort').disabled = !live || !!s?.pending;
  // Away mode's agent has no permission mode to pick (away mode decides each of its tools): no picker, no ⇧Tab.
  if (s?.own) $('mode').disabled = true;
  if (s?.own && s.draft) $('model').disabled = $('effort').disabled = true; // (it starts as away mode starts it)
  agentOpen(!!s?.own);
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
  $('mode').value = s?.mode || 'default';
  updateGhost();
  $('model').value = s?.modelChoice && [...$('model').options].some((o) => o.value === s.modelChoice) ? s.modelChoice : '';
  if (live && s.engine !== 'codex') loadModels();
  const isCodex = s?.engine === 'codex';
  dd.mode.button.hidden = $('mode').hidden = isCodex; // (Codex: its work mode and permissions, codexControls)
  document.getElementById('loginNotice')?.classList.toggle('codex-hidden', isCodex);
  codexControls.render();
  renderCodexPlan(s);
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
      if (r && current === sid) { putBack(r.text, r.images, r.parts, r.skills); input.focus(); } else if (r) putBackInto(sid, r.text, r.images, [], r.parts, r.skills);
    };
    row.append(h('span', 'q-tag', 'Queued'), text, now, x);
    return row;
  }));
  queueEl.hidden = !items.length;
}

// /color: the session's colour becomes the page accent (question bars, Send, highlights).
const SESSION_COLORS = {
  red: '#d9534f', orange: '#e0843c', yellow: '#c4892c', green: '#3f9b5f', blue: '#3d78c2',
  purple: '#8b6cd9', pink: '#d96ca8', cyan: '#2fa7b8',
};
// Text on a session colour is always white: a colour too light for it is deepened (same hue) until
// white reads at 4.5:1 (the amber yellow is kept at 3:1, enough for the short bold labels it carries).
const luminance = (hex) => {
  const v = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
  return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2];
};
const onWhite = (hex) => 1.05 / (luminance(hex) + 0.05);
const scale = (hex, f) => '#' + [1, 3, 5].map((i) => Math.round(parseInt(hex.slice(i, i + 2), 16) * f).toString(16).padStart(2, '0')).join('');
// Darker in steps of 2% until white reads on it at `target`:1 (never below 40% of the colour).
const deepen = (hex, target) => { let c = hex, f = 1; while (onWhite(c) < target && f > 0.4) { f -= 0.02; c = scale(hex, f); } return c; };
const fillCache = new Map();
function fillFor(hex) {
  if (!fillCache.has(hex)) fillCache.set(hex, deepen(hex, hex.toLowerCase() === SESSION_COLORS.yellow ? 3 : 4.5));
  return fillCache.get(hex);
}
// Accent-coloured text (question titles, links) needs 4.5:1 on the page even for the amber yellow.
const textFor = (fill) => deepen(fill, 4.5);
const sessionColor = (color) => { const c = SESSION_COLORS[color] || (/^#[0-9a-f]{6}$/i.test(color || '') ? color : null); return c && fillFor(c.toLowerCase()); };
// The theme colour: the open session's own (/color), else the server's, picked in Settings (each machine
// keeps its own), else the built-in clay of style.css; it colours the whole page, sidebar included. The server's
// is also --base-accent / --base-fill (a session row with no colour of its own).
// Until the server's settings arrive, the one this browser saw last for that server (no flash of clay).
let baseColor = null, shownColor = null;
const THEME_KEPT = 'iro-theme-color';
try { const k = JSON.parse(localStorage.getItem(THEME_KEPT) || 'null'); if (k && (!serverId || k.server === serverId)) baseColor = k.color || null; } catch {}
function applyBase() {
  const root = document.documentElement.style, c = sessionColor(baseColor);
  for (const v of ['--base-accent', '--base-fill']) { if (c) root.setProperty(v, c); else root.removeProperty(v); }
  applyTheme(shownColor);
}
function gotThemeColor(color) {
  baseColor = color || null;
  try { localStorage.setItem(THEME_KEPT, JSON.stringify({ server: serverId, color: baseColor })); } catch {}
  applyBase();
}
// From Settings: kept on the server (whose settings, sent to every tab, then colour the page).
async function setThemeColor(name) {
  const st = await call('setSettings', { color: name || null });
  if (st && !('color' in st)) { tell('This server runs an older IroWell, which keeps no theme colour: update it first (Reconnect to update, under its name)'); return false; }
  return !!st;
}
function applyTheme(color) {
  shownColor = color || null;
  const root = document.documentElement.style;
  const c = sessionColor(color) || sessionColor(baseColor);
  if (!c) for (const v of ['--accent', '--accent-text', '--q-bg', '--q-border']) root.removeProperty(v);
  else {
    root.setProperty('--accent', c);
    root.setProperty('--accent-text', textFor(c));
    root.setProperty('--q-bg', `color-mix(in srgb, ${c} 13%, var(--bg))`);
    root.setProperty('--q-border', `color-mix(in srgb, ${c} 38%, var(--bg))`);
  }
  setTabIcon(c || getComputedStyle(document.documentElement).getPropertyValue('--accent').trim());
}
// The tab icon: the logo in the page's accent colour (style.css's clay when no colour is picked), on a light
// sharp-cornered frame 5 clear of it all round. Each side of the frame: a 45° cut through the two line tips at a
// corner, a straight line across the notch along the tip's own 30° edge, and the 22.5° rise and fall of the line's
// peak; the hole is a regular octagon. The four sides are the same, turned.
const TAB_FRAME = 'M18.315 5.144L27.412 10.394L32 8.494L36.588 10.394L45.685 5.144L58.856 18.315L53.606 27.412L55.506 32L53.606 36.588L58.856 45.685L45.685 58.856L36.588 53.606L32 55.506L27.412 53.606L18.315 58.856L5.144 45.685L10.394 36.588L8.494 32L10.394 27.412L5.144 18.315Z'
  + 'M38.188 32L36.376 36.376L32 38.188L27.624 36.376L25.812 32L27.624 27.624L32 25.812L36.376 27.624Z';
let tabIconColor = null;
function setTabIcon(color) {
  if (!color || color === tabIconColor) return;
  tabIconColor = color;
  let link = document.querySelector('link[rel="icon"]');
  if (!link) link = document.head.appendChild(Object.assign(document.createElement('link'), { rel: 'icon', type: 'image/svg+xml' }));
  const logo = logoSvg(color, 'tab').replace('<svg ', '<svg x="10.392" y="10.392" width="43.217" height="43.217" ');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="5.144 5.144 53.712 53.712"><path d="${TAB_FRAME}" fill="#EEECE5" fill-rule="evenodd"/>${logo}</svg>`;
  link.href = 'data:image/svg+xml,' + encodeURIComponent(svg);
}
applyBase(); // (the default picked in Settings, from the first paint)
async function setColor(arg) {
  const name = (arg || '').trim().toLowerCase();
  if (!name) {
    const body = openModal('Session colour');
    const row = h('div', 'swatches');
    for (const [n, c] of [...Object.entries(SESSION_COLORS), ['default', null]]) {
      const b = h('button', 'swatch-btn');
      b.title = n;
      b.append(h('span', 'swatch-dot'), h('span', null, n));
      b.firstChild.style.background = c || 'var(--muted)';
      b.onclick = () => { closeModal(); setColor(n); };
      row.append(b);
    }
    body.append(row);
    return;
  }
  const color = name === 'default' || name === 'reset' ? null : name;
  if (color && !SESSION_COLORS[color] && !/^#[0-9a-f]{6}$/.test(color)) return tell(`Unknown colour "${arg}". Try: ${Object.keys(SESSION_COLORS).join(', ')}, default, or #rrggbb.`);
  await call('setColor', { sid: current, color, claudeSessionId: sessions[current]?.claudeSessionId });
}

// ---------------------------------------------------------------- activity indicator (above the composer)
// Like the terminal's spinner: what is running now, for how long, whether the server is still
// talking to us, and which background tasks (background shells, subagents) are alive.

const actOf = (sid) => (sessions[sid].act ??= { tasks: [], tokens: 0 });

// The server's clock can be off from this computer's, and the times it sends (a turn's start, a task's, a
// process's) are on its clock: `skew` is this computer's time less the server's, as of its last heartbeat.
let skew = 0;
const secsSince = (t) => Math.max(0, (Date.now() - skew - t) / 1000); // since `t`, a time on the server's clock

function onActivity(d) {
  const s = sessions[d.sid];
  if (!s) return;
  const a = actOf(d.sid);
  if (d.op === 'tick') { if (d.at) skew = Date.now() - d.at; a.turnStart = d.turnStart; a.tickAt = Date.now(); }
  else if (d.op === 'tasks') { setTasks(d.sid, d.tasks); a.procs = d.procs || []; schedule(); }
  else if (d.what === 'thinking') { a.tokens = d.tokens; a.thinkingAt = Date.now(); }
  else if (d.what === 'tool') a.tool = { id: d.toolUseId, elapsed: d.elapsed, at: Date.now() };
  if (d.sid === current) renderActivity();
}

async function loadActivity(sid) {
  const r = await call('activity', { sid }, { quiet: true });
  if (!r || !sessions[sid]) return;
  const a = actOf(sid);
  setTasks(sid, r.tasks);
  // (the server keeps the start of its last turn when idle too: taken, the next turn's clock began at that one's age)
  Object.assign(a, { turnStart: r.state === 'running' || r.state === 'waiting' ? r.turnStart : null, tickAt: Date.now(), procs: r.procs || [] });
  if (sid === current) renderActivity();
  schedule(); // (loadOverview asks this for every busy session at once: one redraw)
}

// A session's background tasks, open or not: one that was listed and is gone has finished. The last few
// that finished stay listed (the Tasks tab), with when that was seen.
function setTasks(sid, tasks = []) {
  const s = sessions[sid], a = actOf(sid);
  const live = new Set(tasks.map((t) => t.id));
  for (const t of a.tasks || []) {
    if (!live.has(t.id)) (s.finishedTasks ||= []).unshift({ kind: kindOf(t), title: t.description || t.id, ended: Date.now() });
  }
  if (s.finishedTasks) s.finishedTasks.length = Math.min(s.finishedTasks.length, 3);
  a.tasks = tasks;
}

const fmtSecs = (s) => (s < 60 ? `${Math.floor(s)}s` : s < 3600 ? `${Math.floor(s / 60)}m ${Math.floor(s % 60)}s` : `${Math.floor(s / 3600)}h ${Math.floor(s / 60) % 60}m`);

// How the busy line's list and the Tasks tab describe a background task and a process.
const kindOf = (t) => TASK_KIND[t.type] || (t.type && t.type !== 'task' ? 'subagent' : 'task');
const runningFor = (t) => t.started && `running for ${fmtSecs(secsSince(t.started))}`;
const taskFacts = (t) => [t.summary, runningFor(t), t.toolUses != null && `${t.toolUses} tool calls`, t.lastTool && `last: ${t.lastTool}`].filter(Boolean).join(' · ');
const procFacts = (p) => [runningFor(p), p.pid && `pid ${p.pid}`, p.children && `${p.children} child process${p.children > 1 ? 'es' : ''}`].filter(Boolean).join(' · ');
// A process by its command; a systemd unit by its name.
const procTitle = (p) => p.name || p.cmd || `pid ${p.pid}`;

function renderActivity() {
  const s = sessions[current];
  syncThinking();
  const bar = $('busy');
  const turn = !!s && inTurn(s), busy = turn && connected;
  const a = s ? actOf(current) : null;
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
  else if (!connected) label = 'Not connected · the turn goes on on the server';
  else if (asking) label = waitingLabel();
  else if (view?.sid === current) {
    const turnSec = view.turn?.sec;
    const running = [...view.tools.values()].filter((t) => t.status === 'running' && turnSec?.contains(t.card)).pop();
    const live = view.live.get('');
    if (running) {
      const secs = a.tool?.id === running.card.dataset.id ? a.tool.elapsed + (Date.now() - a.tool.at) / 1000
        : running.startedAt ? secsSince(running.startedAt) : null;
      label = `Running ${running.name}${running.label ? ' · ' + running.label : ''}${secs != null ? ' · ' + fmtSecs(secs) : ''}`;
    } else if (live?.block === 'text') label = 'Writing…';
    else if (live?.block === 'thinking' || (a.thinkingAt && Date.now() - a.thinkingAt < 4000)) label = 'Thinking…';
  }
  $('act-label').textContent = label;

  const parts = [];
  if (busy && a.turnStart) parts.push(`turn ${fmtSecs(secsSince(a.turnStart))}`); // (the label may have a time of its own: the tool's)
  if (busy && a.tokens && a.thinkingAt) parts.push(`${fmtK(a.tokens)} thinking tokens`);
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
showRailTab(railTab);

// Right rail, "Tasks" (was "Running"): the main turn, Claude's background tasks (shells, subagents, monitors),
// processes the session left running on its own (nohup'd experiments…), and busy btw threads.
function renderRunList() {
  const box = $('runlist');
  if (holding(box)) return; // not under a Stop being held: drawn again when it ends
  const s = sessions[current];
  box.innerHTML = '';
  const badge = (n) => { $('taskCount').hidden = !n; $('taskCount').textContent = n || ''; }; // the tab's badge: what is running besides main
  badge(0);
  if (!s) return;
  const a = actOf(current);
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
    row('main', s.state === 'waiting' ? waitingLabel() : ($('act-label').textContent || 'Working…'), a.turnStart ? `running for ${fmtSecs(secsSince(a.turnStart))}` : 'running');
  } else {
    row('main', st === 'detached' ? 'Detached' : st === 'draft' ? 'Not started' : 'Idle',
      st === 'detached' ? (s.engine === 'codex' ? 'Codex conversation is detached' : 'no Claude process here') : st === 'draft' ? 'starts when you send the first message' : 'waiting for your next message');
  }
  rows[0].classList.add('main-' + (inTurn(s) ? 'busy' : st));
  for (const t of a.tasks || []) {
    row(kindOf(t), t.description || t.id, taskFacts(t),
      alive(s) ? { title: 'Stop this task', run: () => call('stopTask', { sid: current, taskId: t.id }) } : null);
  }
  for (const p of a.procs || []) {
    row('process', procTitle(p), procFacts(p),
      { title: p.unit ? `Stop the systemd unit ${p.unit}` : 'Send SIGTERM to this process', run: () => call('killProc', { sid: current, pid: p.pid, unit: p.unit }) });
    if (p.unit) rows[rows.length - 1].title = `${p.unit}\n${p.cmd || ''}`;
  }
  if (btw?.streaming != null && btw.sid === current) row('btw', btw.messages[0]?.text || 'side question', 'answering…');
  badge(rows.length - 1);
  for (const f of s.finishedTasks || []) {
    row(f.kind, f.title, `finished · ${ago(f.ended)}`);
    rows[rows.length - 1].classList.add('run-done');
  }
  box.append(...rows);
}
setInterval(() => { if (current && $('busy').hidden && document.visibilityState === 'visible') renderRunList(); }, 5000);
$('runlist').addEventListener('holdend', () => setTimeout(renderRunList));

// Background work of every session, for the sidebar colours (tasks/processes of other sessions).
async function loadOverview() {
  const list = await call('overview', {}, { quiet: true });
  if (!list) return;
  for (const o of list) {
    const s = sessions[o.sid];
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

// ---------------------------------------------------------------- status line (under the composer)
// What the terminal status line shows: mode, model @ effort, directory, branch, tokens, cost,
// time, lines, context use, 5-hour and weekly plan limits, session name and id.

const EFFORTS = [
  ['low', 'Low', 'Fastest; least thinking'],
  ['medium', 'Medium', 'Balanced'],
  ['high', 'High', 'Thinks more before answering'],
  ['xhigh', 'Extra high', 'Deep thinking for hard problems'],
  ['max', 'Max', 'Everything it has; slowest'],
];
function effortBars(value) {
  const level = { none: 0, minimal: 1, ultra: 5 }[value] ?? EFFORTS.findIndex((e) => e[0] === value) + 1;
  const bars = h('span', 'bars' + (value === 'max' || value === 'ultra' ? ` ${value}` : ''));
  for (let i = 1; i <= 5; i++) bars.append(h('span', i <= level ? 'on' : ''));
  return bars;
}
for (const [value, label] of EFFORTS) { const o = h('option', null, label); o.value = value; $('effort').append(o); }
$('effort').onchange = async () => {
  const s = sessions[current];
  if (s?.draft) { s.effort = $('effort').value; s.effortSet = true; return renderControls(); } // applied when it starts
  await call('setEffort', { sid: current, effort: $('effort').value }); pollStats();
};

// Effort: the button shows the level; clicking opens a slider (left = low, right = max).
function effortSlider(value, onInput, choices = EFFORTS) {
  const wrap = h('div', 'eff-slider');
  const range = h('input');
  range.type = 'range'; range.min = '0'; range.max = String(choices.length - 1); range.step = '1'; range.disabled = choices.length < 2;
  range.value = String(Math.max(0, choices.findIndex((e) => e[0] === value)));
  const ticks = h('div', 'eff-ticks');
  choices.forEach(([, label], i) => {
    const t = h('span', null, label);
    t.style.left = `${(i / Math.max(1, choices.length - 1)) * 100}%`;
    t.onclick = () => { range.value = String(i); paint(); onInput(choices[i][0]); };
    ticks.append(t);
  });
  const desc = h('div', 'eff-desc');
  function paint() {
    const i = Number(range.value);
    range.style.setProperty('--fill', `${(i / Math.max(1, choices.length - 1)) * 100}%`);
    ticks.querySelectorAll('span').forEach((t, j) => t.classList.toggle('on', j === i));
    desc.textContent = choices[i][2];
  }
  range.oninput = () => { paint(); onInput(choices[range.value][0]); };
  paint();
  wrap.append(range, ticks, desc);
  wrap.step = (d) => { range.value = String(Math.min(choices.length - 1, Math.max(0, Number(range.value) + d))); paint(); return choices[range.value][0]; };
  return wrap;
}

// The model and effort button opens the same panel as ⌥M.
function refreshModelBtn() {
  const btn = $('modelBtn');
  const s0 = sessions[current];
  let name, v, label;
  if (s0?.engine === 'codex') {
    const c = codexControls.label();
    ({ name, effort: v } = c);
    label = v || 'Effort';
    btn.disabled = c.disabled;
  } else {
    v = $('effort').value;
    const opt = $('model').selectedOptions[0];
    name = opt && opt.value ? opt.textContent : shortModel(s0?.stats?.model || s0?.model || defaultModel) || 'Default';
    label = EFFORTS.find((e) => e[0] === v)?.[1] || '';
    btn.disabled = $('model').disabled;
  }
  // (redrawn only when it changes: the bars stay as they are while a turn streams, so Ultra's runs its course)
  const shown = `${name}\n${v}\n${label}`;
  if (btn.dataset.shown === shown) return;
  btn.dataset.shown = shown;
  const eff = h('span', 'dd-effort');
  eff.append(effortBars(v), h('span', 'dd-label', label));
  btn.replaceChildren(h('span', 'dd-label mb-name', name), eff);
}

function setEffortValue(v) {
  if (!v || $('effort').value === v) return;
  $('effort').value = v;
  refreshModelBtn();
  $('effort').dispatchEvent(new Event('change'));
}

// The open popover (the model panel): { el, anchor, key(ev), onClose(apply) }. A click elsewhere
// closes it and applies; another menu opening closes it without.
let floating = null;
function closeFloating(apply) {
  if (floating) hideLayer(!!apply);
}
function openFloating(el, anchor, opts = {}) {
  const f = { el, anchor, ...opts };
  showLayer(el, { anchor, onClose: (how) => {
    if (floating === f) floating = null;
    el.remove();
    anchor.classList.remove('open');
    f.onClose?.(how === true || how === 'outside');
  } });
  document.body.append(el);
  placeNear(el, anchor.getBoundingClientRect(), { gap: 8, above: true }); // (its button is at the foot of the page)
  anchor.classList.add('open');
  floating = f;
}

// ⌥M: models (↑ ↓) and effort (← →) in one panel; Enter applies, Esc cancels. At its top, the provider:
// Anthropic (Claude) or OpenAI (Codex). A draft can change to the other one (applied with the rest); a session
// that has started stays with its own.
const PROVIDERS = [['claude', 'Anthropic'], ['codex', 'OpenAI']];
async function openModelPanel() {
  const anchor = $('modelBtn');
  const s = sessions[current];
  if (!s || anchor.disabled) return;
  const own = s.engine || 'claude', switchable = !!s.draft && !s.pending;
  const pop = h('div', 'popover model-pop');
  const tabs = h('div', 'seg mp-tabs'), body = h('div', 'mp-body'); // (the segmented control the usage page's views use)
  tabs.setAttribute('role', 'tablist');
  pop.append(h('div', 'pop-title', 'Model & effort'), tabs, body, h('div', 'pop-hint', '↑ ↓ model · ← → effort · Enter apply · Esc cancel'));
  const tabEls = PROVIDERS.map(([engine, label]) => {
    const t = h('button', null, label);
    t.type = 'button'; t.dataset.engine = engine; t.setAttribute('role', 'tab');
    t.disabled = engine !== own && !switchable;
    if (t.disabled) t.title = 'A session stays with the provider it started on: start a new session for the other';
    t.onmousedown = (ev) => ev.preventDefault(); // (the input keeps the focus, and with it the panel's keys)
    t.onclick = () => show(engine);
    tabs.append(t);
    return t;
  });
  // What the panel shows: one provider's models and efforts (`view`), drawn into `body`.
  let view = null, asked = 0;
  // The Claude side: the models Claude Code offers here; for a draft now on Codex, what a Claude draft of
  // its folder would start with (fillDraft).
  async function claudeView() {
    const choices = await loadModels();
    let at = s;
    if (own !== 'claude') {
      at = { engine: 'claude', draft: true, cwd: s.cwd };
      const c = await call('claudeDefaults', { cwd: s.cwd }, { quiet: true });
      if (c) Object.assign(at, { claudeMode: c.mode, claudeEffort: c.effort, claudeEfforts: c.modelEfforts });
      fillDraft(at);
    }
    const value = own === 'claude' ? $('model').value : at.modelChoice || '';
    const running = own === 'claude' ? s.stats?.model || s.model || defaultModel : defaultModel; // (a draft has not started: "Default" runs defaultModel)
    let index = value ? choices.findIndex((m) => m.value === value) : -1;
    if (index < 0) index = choices.findIndex((m) => m.resolvedModel === running || m.value === running);
    return { choices, index: Math.max(0, index), effort: own === 'claude' ? $('effort').value : at.effort || '', efforts: () => EFFORTS,
      empty: 'Claude is not available on this host',
      apply(model, effort, start) {
        if (model !== start && model !== $('model').value) { $('model').value = model; refreshModelBtn(); $('model').dispatchEvent(new Event('change')); }
        setEffortValue(effort);
      } };
  }
  async function codexView() {
    const p = await codexControls.picker(s);
    if (!p?.choices) return { choices: [], empty: p?.error || 'Codex is not available on this host', fix: ['Install or diagnose Codex', () => { closeFloating(false); codexControls.showAccount(); }] };
    const index = p.choices.findIndex((m) => m.value === p.value);
    return { choices: p.choices, index: Math.max(0, index), effort: p.effort, efforts: p.efforts, fallback: p.fallback, apply: p.apply };
  }
  async function show(engine) {
    if (view?.engine === engine) return;
    tabEls.forEach((t) => { t.classList.toggle('active', t.dataset.engine === engine); t.setAttribute('aria-selected', String(t.dataset.engine === engine)); });
    const me = ++asked;
    body.replaceChildren(h('div', 'mp-note', 'Loading…'));
    const v = { engine, ...await (engine === 'codex' ? codexView() : claudeView()) };
    if (me !== asked || (view && !pop.isConnected)) return; // (closed meanwhile: the first view is drawn before the panel opens)
    view = v;
    if (!v.choices.length) {
      body.replaceChildren(h('div', 'mp-note', v.empty));
      if (v.fix) { const b = h('button', 'mp-fix', v.fix[0]); b.type = 'button'; b.onclick = v.fix[1]; body.append(b); }
      if (pop.isConnected) placeNear(pop, anchor.getBoundingClientRect(), { gap: 8, above: true });
      return;
    }
    v.start = v.choices[v.index].value;
    const list = h('div', 'mp-list'), effortBox = h('div');
    v.rows = v.choices.map((m, i) => {
      const r = h('div', 'dd-item');
      const t = h('span', 'dd-rich');
      t.append(h('span', 'dd-label', m.displayName || m.value), h('span', 'dd-desc', m.description || ''));
      r.append(t, h('span', 'dd-check'));
      r.onmousedown = (ev) => { ev.preventDefault(); v.index = i; v.mark(); v.renderEffort(); };
      r.ondblclick = () => closeFloating(true);
      list.append(r);
      return r;
    });
    v.mark = () => v.rows.forEach((r, i) => { r.classList.toggle('hover', i === v.index); r.querySelector('.dd-check').textContent = i === v.index ? '✓' : ''; });
    v.renderEffort = () => {
      const value = v.choices[v.index].value, levels = v.efforts(value);
      effortBox.hidden = !levels.length;
      if (!levels.length) { v.slider = null; effortBox.replaceChildren(); return; }
      // (one the model doesn't take: the model's own default (Codex), else its first; none known yet: left so, until you pick one)
      let shown = v.effort;
      if ((shown || v.fallback) && !levels.some((e) => e[0] === shown)) {
        const preferred = v.fallback?.(value);
        shown = levels.some((e) => e[0] === preferred) ? preferred : levels[0][0];
        if (value !== v.start) v.effort = shown;
      }
      v.slider = effortSlider(shown, (x) => { v.effort = x; }, levels);
      effortBox.replaceChildren(h('div', 'mp-sep'), v.slider);
    };
    v.renderEffort();
    body.replaceChildren(list, effortBox);
    v.mark();
    if (pop.isConnected) placeNear(pop, anchor.getBoundingClientRect(), { gap: 8, above: true }); // (the other provider's list: another height)
    v.rows[v.index].scrollIntoView({ block: 'nearest' });
  }
  await show(own); // (drawn first: the panel opens at the height it has)
  if (sessions[current] !== s) return;
  openFloating(pop, anchor, {
    key(ev) {
      const act = actionFor(ev, 'model'), v = view;
      if (v?.rows && (act === 'model.next' || act === 'model.prev')) { v.index = (v.index + (act === 'model.next' ? 1 : v.choices.length - 1)) % v.choices.length; v.mark(); v.renderEffort(); v.rows[v.index].scrollIntoView({ block: 'nearest' }); return true; }
      if (v?.slider && (act === 'effort.down' || act === 'effort.up')) { v.effort = v.slider.step(act === 'effort.down' ? -1 : 1); return true; }
      if (ev.key === 'Enter') { closeFloating(true); return true; }
      if (ev.key === 'Escape') { closeFloating(false); return true; }
      return false;
    },
    async onClose(apply) {
      const v = view;
      if (!apply || !v?.rows) return;
      if (v.engine !== own) switchEngine(s, v.engine);
      await v.apply(v.choices[v.index].value, v.effort, v.start);
    },
  });
  view?.rows?.[view.index].scrollIntoView({ block: 'nearest' });
}

$('modelBtn').onclick = () => (floating?.anchor === $('modelBtn') ? closeFloating(true) : openModelPanel());

// ⇧Tab cycles the permission mode, like the terminal (bypass is never reached by cycling).
const CYCLE = ['default', 'acceptEdits', 'plan', 'auto'];
async function cycleMode() {
  const s = sessions[current];
  if (s?.engine === 'codex') { const el = $('codexMode'); if (!el.disabled) { el.value = el.value === 'plan' ? 'default' : 'plan'; el.dispatchEvent(new Event('change')); } return; }
  if (!s || $('mode').disabled) return;
  const next = CYCLE[(CYCLE.indexOf(s.mode || 'default') + 1) % CYCLE.length]; // unknown until the first turn: that's default
  $('mode').value = next;
  dd.mode.refresh();
  // (taken as set at once: a second ⇧Tab before the server's word on the first still goes one further)
  const was = s.mode;
  if (s.draft) Object.assign(s, { mode: next, modeSet: true });
  else {
    s.mode = next;
    if (await call('setMode', { sid: current, mode: next }) === undefined) { // (refused: as it was)
      if (s.mode === next) s.mode = was;
      $('mode').value = s.mode || 'default';
      dd.mode.refresh();
      return;
    }
  }
  toast(MODES.find((m) => m[0] === next)[1], dd.mode.button);
  renderControls();
}

// ⌥M is a dead key on some layouts (US Extended: an accent waiting for the next letter). The
// system starts composing it into the focused field before the page sees keydown, so
// preventDefault can't stop it. A composition that starts right after ⌥M is ended at once and
// the field put back as it was; otherwise the accent lands in the input, and keys pressed while it
// is pending (← → in the panel) reach the page twice.
let deadKey = null; // { el, value, start, end, until }
function guardDeadKey() {
  const el = document.activeElement;
  if (!el || !('selectionStart' in el) || el.readOnly) return;
  if (!(deadKey?.el === el && deadKey.composing)) deadKey = { el, value: el.value, start: el.selectionStart, end: el.selectionEnd };
  deadKey.until = Date.now() + 100; // it arrives with the key press, not later (later is typing)
}
document.addEventListener('compositionstart', (ev) => {
  if (deadKey?.el !== ev.target) return;
  deadKey.composing = true;
  if (Date.now() > deadKey.until) { deadKey = null; return; }
  setTimeout(() => { const el = deadKey?.el; if (el && document.activeElement === el) { el.blur(); el.focus(); } }); // commits it
}, true);
document.addEventListener('compositionend', (ev) => {
  const g = deadKey;
  if (g?.el !== ev.target) return;
  deadKey = null;
  setTimeout(() => {
    if (g.el.value === g.value) return;
    g.el.value = g.value;
    g.el.setSelectionRange(g.start, g.end);
    g.el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}, true);

// Each press of a key acts once in a popover: a keydown that isn't a repeat counts only after a
// keyup of that key (a pending composition can deliver one press twice).
const keysDown = new Set();
document.addEventListener('keyup', (ev) => keysDown.delete(ev.code), true);
window.addEventListener('blur', () => keysDown.clear());

document.addEventListener('keydown', (ev) => {
  if (isShellToggle(ev)) { ev.preventDefault(); ev.stopPropagation(); shell.toggle(); return; }
  if (inShell(ev)) return; // ⇧Tab, ⌥M and the rest belong to the shell there
  if (floating?.key && !matches('model.panel', ev)) {
    const again = !ev.repeat && keysDown.has(ev.code);
    keysDown.add(ev.code);
    if (again && /^Arrow/.test(ev.key)) { ev.preventDefault(); ev.stopPropagation(); return; }
    if (floating.key(ev)) { ev.preventDefault(); ev.stopPropagation(); return; }
  }
  if (matches('model.panel', ev)) {
    if ($('modal') || covered()) return; // (it opened behind the dialog, and took its keys)
    ev.preventDefault();
    ev.stopPropagation();
    if (ev.altKey) guardDeadKey();
    if (floating?.anchor === $('modelBtn')) closeFloating(true); // ⌥M again closes (and applies)
    else openModelPanel();
    return;
  }
  // Not while typing somewhere else (btw's follow-up, an answer box, the title): ⇧Tab moves focus there.
  const t = ev.target;
  const elsewhere = t !== input && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
  if (matches('mode.cycle', ev) && !$('modal') && !covered() && !elsewhere) { ev.preventDefault(); cycleMode(); }
  const step = matches('anchor.prev', ev) ? -1 : matches('anchor.next', ev) ? 1 : 0;
  if (step && !$('modal') && !floating && !covered() && !elsewhere) { ev.preventDefault(); stepAnchor(step); }
}, true);
// A page over the conversation (Usage, UI skills, Output style, Plugins, away mode's): the session's keys (⇧Tab,
// ⌥M, Ctrl+C…) would act on a session that doesn't show.
const covered = () => /\b(usage|skills|styles|plugins)-mode\b/.test(document.querySelector('main').className)
  || (document.body.classList.contains('away-on') && !document.body.classList.contains('away-agent-open'));

const dd = { mode: enhanceSelect($('mode'), { className: 'dd-modepick', button: modeView, item: modeItem }) };

function countdown(iso, days) {
  if (!iso) return '';
  const s = Math.max(0, (new Date(iso) - Date.now()) / 1000);
  const pad = (n) => String(Math.floor(n)).padStart(2, '0');
  return days ? `${pad(s / 86400)}d${pad((s % 86400) / 3600)}h` : `${pad(s / 3600)}h${pad((s % 3600) / 60)}m`;
}
// How far into its window a limit is, 0..1, from the reset time and the window's length. Local time
// on the page's minute clock; the reset time is set again by each new reading (every 5 minutes).
function windowElapsed(iso, windowMs) {
  if (!iso) return null;
  const left = new Date(iso) - clockNow;
  return Number.isFinite(left) ? Math.min(1, Math.max(0, 1 - left / windowMs)) : null;
}
// The sidebar's usage card: one row per limit, the number and a thin bar, with a small triangle
// under the bar for how far the reset window has run. Its colour (`level`, render.js limitLevel) is
// where the limit is heading by its reset, not only how much is used.
function usageMeter(el, label, pct, extra, title, elapsed, level) {
  el.innerHTML = '';
  el.className = 'uc-meter' + (pct == null ? ' none' : level === 'hot' || level === 'warm' ? ' ' + level : '');
  const top = h('span', 'uc-top');
  top.append(h('span', null, label), h('span', 'uc-pct', pct == null ? '—' : `${Math.round(pct)}%`));
  const bar = h('span', 'uc-bar');
  const fill = h('span', 'uc-fill');
  fill.style.width = `${Math.min(100, pct || 0)}%`;
  bar.append(fill);
  const time = h('span', 'uc-time');
  if (pct != null && elapsed != null) {
    const tick = h('span', 'uc-tick');
    tick.style.left = `${elapsed * 100}%`;
    time.append(tick);
  }
  el.append(top, bar, time);
  el.title = [title, extra && `resets in ${extra}`].filter(Boolean).join('\n');
}
const USAGE_PROVIDER_KEY = 'iro-usage-provider';
let usageProvider = localStorage.getItem(USAGE_PROVIDER_KEY) === 'codex' ? 'codex' : 'claude';
let usagePageProvider = usageProvider;
let codexLimits = null, codexLimitsRead = null;
function loadCodexLimits() {
  if (codexLimitsRead || !connected) return;
  const read = call('codexLimits', {}, { quiet: true });
  codexLimitsRead = read;
  read.then(limits => {
    if (codexLimitsRead !== read) return;
    codexLimits = limits;
    renderUsageCard();
    redrawCodexUsage?.();
  });
}
const FIVE_MS = 5 * 3600e3, WEEK_MS = 7 * 86400e3;
function renderUsageCard() {
  const codex = usageProvider === 'codex';
  $('usageBtn').querySelector('.uc-head > span').textContent = codex ? 'Codex usage' : 'Claude usage';
  if (codex) {
    if (!codexLimits) loadCodexLimits();
    const limits = codexLimits?.rateLimitsByLimitId?.codex || codexLimits?.rateLimits;
    const windows = [limits?.primary, limits?.secondary].filter(w => w && Number.isFinite(w.usedPercent));
    for (const [index, id] of ['sb-5h', 'sb-7d'].entries()) {
      const el = $(id), window = windows[index];
      el.hidden = index > 0 && !window;
      if (!window) {
        el.className = 'uc-meter';
        el.textContent = 'Provider and account';
        el.title = '';
        continue;
      }
      const minutes = window.windowDurationMins;
      const label = minutes === 10080 ? 'Weekly' : minutes >= 60 && minutes % 60 === 0 ? minutes / 60 + '-hour window'
        : minutes ? minutes + '-minute window' : index ? 'Secondary limit' : 'Primary limit';
      const duration = minutes * 60_000;
      const reset = Number.isFinite(window.resetsAt) ? new Date(window.resetsAt * 1000) : null;
      const w = windowNow({ pct: window.usedPercent, resets: reset }, clockNow);
      usageMeter(el, label, w.pct, countdown(w.resets, duration >= WEEK_MS), label,
        duration ? windowElapsed(w.resets, duration) : null, limitLevel(w, duration, { now: clockNow }));
    }
    return;
  }
  $('sb-7d').hidden = false;
  const limits = lastLimits;
  // (a window whose reset time has passed is over: nothing used in it yet, until a new number arrives)
  const five = windowNow(limits?.five, clockNow), week = windowNow(limits?.week, clockNow);
  // A plan with no 5-hour limit (the API gives the weekly one alone): its row is left out.
  $('sb-5h').hidden = noFiveHour(limits);
  usageMeter($('sb-5h'), '5-hour window', five?.pct, countdown(five?.resets, false), '5-hour limit', windowElapsed(five?.resets, FIVE_MS),
    limitLevel(five, FIVE_MS, { now: clockNow }));
  usageMeter($('sb-7d'), 'Weekly', week?.pct, countdown(week?.resets, true), 'weekly limit', windowElapsed(week?.resets, WEEK_MS),
    limitLevel(week, WEEK_MS, { forecast: lastForecast?.week, now: clockNow }));
}
function miniMeter(el, label, pct, extra, title) {
  el.innerHTML = '';
  if (pct == null) { el.hidden = true; return; }
  el.hidden = false;
  // Quiet by default: grey until half used, dark amber after that, deep red when nearly full.
  const level = pct >= 85 ? 'hot' : pct >= 50 ? 'warm' : 'ok';
  el.className = 'sb-meter ' + level;
  const bar = h('span', 'mini');
  const fill = h('span', 'mini-fill');
  fill.style.width = `${Math.min(100, pct)}%`;
  bar.append(fill);
  el.append(h('span', 'sb-lab', label), bar);
  if (extra) el.append(h('span', 'sb-dim', extra));
  el.title = title || '';
}
function setItem(id, text, title) {
  const el = $(id);
  el.textContent = text || '';
  el.hidden = !text;
  el.title = title || '';
}
function renderStatus() {
  const s = sessions[current];
  renderUsageCard();
  $('statusbar').hidden = !s;
  document.querySelector('.head-sub').hidden = !s || s.draft;
  renderWorkplace(s && !s.draft ? s.stats?.work : null);
  if (!s) return;
  const st = s.stats || {};
  const eff = st.effort || s.effort;
  if ($('effort').value !== (eff || '')) $('effort').value = eff || ''; // (never the last session's)
  $('effort').title = eff ? `Effort: ${eff}` : 'Effort';
  dd.mode.refresh(); refreshModelBtn();
  setItem('sb-dir', `${tilde(st.cwd || s.cwd || '')}${st.branch ? ' · ' + st.branch : ''}`, `${st.cwd || s.cwd}${st.branch ? '\ngit branch: ' + st.branch : ''}`);
  // (cut short at its start, style.css: the folder's own name and the branch are what tell it apart)
  const dir = $('sb-dir');
  if (dir.textContent) dir.replaceChildren(h('bdi', null, dir.textContent));
  const se = st.session;
  setItem('sb-tokens', se ? `↑${fmtK(se.inTok)} ↓${fmtK(se.outTok)}` : '', 'tokens in / out this session');
  setItem('sb-cost', se ? `$${(se.cost || 0).toFixed(2)}` : '', 'this session at API rates');
  setItem('sb-time', se ? `⏱ ${fmtSecs((se.durationMs || 0) / 1000)}` : '', 'session duration');

  const ctx = st.ctx;
  miniMeter($('sb-ctx'), 'Context', ctx?.pct, ctx ? `${fmtK(ctx.used)} / ${fmtK(ctx.max)}` : '', ctx ? `context window: ${fmtK(ctx.used)} of ${fmtK(ctx.max)} tokens · click for details` : '');
  const sid = $('sb-sid');
  const id = st.nativeSessionId || nativeId(s);
  sid.innerHTML = '';
  sid.hidden = !id;
  sid.title = id ? `Session ID ${id} (click to copy)` : '';
  if (id) {
    const dot = h('span', 'sid-dot');
    dot.style.background = sessionColor(s.color) || 'var(--base-fill)'; // the session's colour, as in the sidebar
    const copy = h('span', 'sid-copy');
    copy.innerHTML = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="5" width="9" height="9" rx="1.5"/><path d="M11 5V3.5A1.5 1.5 0 0 0 9.5 2h-6A1.5 1.5 0 0 0 2 3.5v6A1.5 1.5 0 0 0 3.5 11H5"/></svg>';
    sid.append(dot, h('span', null, id.slice(0, 8)), copy); // the short form; the copy is the full id
  }
}
// Beside the title: the git worktree the session works in (named when it isn't the session folder's own
// checkout) and its branch. `w`: stats.work (daemon: workplace()), null outside git.
const BRANCH_ICON = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><circle cx="4.5" cy="3.5" r="1.5"/><circle cx="4.5" cy="12.5" r="1.5"/><circle cx="11.5" cy="5" r="1.5"/><path d="M4.5 5v6M11.5 6.5c0 3-7 2.5-7 4.5"/></svg>';
function renderWorkplace(w) {
  const el = $('sb-work');
  el.hidden = !w;
  if (!w) return;
  const name = w.root.split('/').pop();
  el.innerHTML = w.other && name !== w.branch ? '<span class="wt"></span>' : '';
  el.firstChild?.append(name);
  if (w.branch) { el.insertAdjacentHTML('beforeend', BRANCH_ICON); el.append(h('span', null, w.branch)); }
  else if (!el.firstChild) el.append(h('span', 'wt', name));
  el.title = `${w.other ? 'Worktree' : 'Folder'}: ${w.root}${w.branch ? `\nBranch: ${w.branch}` : ''}`;
}
$('sb-sid').onclick = () => {
  const id = nativeId(sessions[current]);
  if (id) copyText(id, $('sb-sid'), 'Session ID copied');
};

// Copies `text` to the clipboard; a toast above `anchor` (if given) says `ok`, or that it could not. True once copied.
async function copyText(text, anchor, ok = 'Copied') {
  try { await navigator.clipboard.writeText(text); } catch { if (anchor) toast('Could not copy', anchor); return false; }
  if (anchor) toast(ok, anchor);
  return true;
}

// A small note that floats above an element and fades out.
function toast(text, anchor) {
  document.querySelector('.toast')?.remove();
  const t = h('div', 'toast', text);
  document.body.append(t);
  const r = anchor.getBoundingClientRect();
  t.style.top = `${r.top - t.offsetHeight - 8}px`;
  t.style.left = `${Math.min(r.left + r.width / 2 - t.offsetWidth / 2, window.innerWidth - t.offsetWidth - 8)}px`;
  requestAnimationFrame(() => t.classList.add('show'));
  setTimeout(() => { t.classList.remove('show'); setTimeout(() => t.remove(), 250); }, 1400);
}

// Plan limits are per account, not per session: the server keeps one level and pushes every newer
// one (a session finishing a turn, its samples). The page also asks every 5 minutes while in view,
// and on coming back to it; the server checks the usage API at most once per 5 minutes.
let lastLimits = null, lastLimitsAt = 0;
let lastForecast = null; // usageForecast's { week }: where the weekly level is heading, for the card's colour
let redrawUsagePage = null; // set while the plan usage page is open
function gotLimits(l) {
  if (!l || l.t <= lastLimitsAt) return;
  lastLimits = l; lastLimitsAt = l.t;
  renderUsageCard();
  redrawUsagePage?.();
}
async function loadLimits() {
  call('usageForecast', { cached: true }, { quiet: true }).then((f) => { if (f) { lastForecast = f; renderUsageCard(); } });
  gotLimits(await call('limits', {}, { quiet: true }));
}
const STALE_LIMITS = 5 * 60000;
// (lastLimitsAt is a server's time: the reading's)
const comeBack = () => { if (connected && document.visibilityState === 'visible' && Date.now() - skew - lastLimitsAt > STALE_LIMITS) loadLimits(); };
document.addEventListener('visibilitychange', comeBack);
document.addEventListener('visibilitychange', () => { if (connected && document.visibilityState === 'visible') loadOverview(); }); // (not polled while hidden)
// While the page is in view, a new reading every 5 minutes: keeps the numbers and the reset times right.
setInterval(() => { if (connected && document.visibilityState === 'visible') loadLimits(); }, STALE_LIMITS);
window.addEventListener('focus', comeBack);
async function pollStats() {
  const sid = current;
  const s = sessions[sid];
  if (!connected || !alive(s)) return renderStatus();
  const told = s.statsTold;
  const st = await call('stats', { sid }, { quiet: true });
  // (not over stats the server sent meanwhile: this answer may be from before them, a turn's end say)
  if (st && sessions[sid] && sessions[sid].statsTold === told) { sessions[sid].stats = st; if (sid === current) renderControls(); }
}
setInterval(() => { if (current) renderStatus(); }, 30000); // countdowns

let modelList = [];
let defaultModel = ''; // what "Default" runs, for a session that has not said yet (a draft)
let modelsAsked = null; // the model list asked for: one request at a time, none again once it is in (until another server)
// The server's models (a promise of modelList), into the #model select.
function loadModels() {
  if (modelsAsked) return modelsAsked;
  const me = modelsAsked = call('models', { engine: 'claude', sid: sessions[current]?.draft || sessions[current]?.engine === 'codex' ? undefined : current }, { quiet: true }).then((list) => {
    if (modelsAsked !== me) return modelList; // (another server's: see forgetServer)
    if (!list?.length) { modelsAsked = null; return modelList; } // asked again next time
    defaultModel = list.find((m) => m.value === 'default')?.resolvedModel || '';
    // "Default (recommended)" is only an alias: listed under its real name, or not at all when that
    // model has its own entry (Default = Opus 5.5 shows just Opus 5.5).
    modelList = list.flatMap((m) => {
      if (m.value !== 'default') return [m];
      if (list.some((x) => x.value !== 'default' && x.resolvedModel === m.resolvedModel)) return [];
      return [{ ...m, displayName: shortModel(m.resolvedModel) || m.displayName, description: m.description?.replace(/^[^·]*·\s*/, '') }];
    });
    const sel = $('model');
    sel.length = 1; // (drawn anew: all but the first, "Model", which picks none)
    for (const m of modelList) {
      const o = h('option', null, m.displayName || m.value);
      o.value = m.value;
      sel.append(o);
    }
    renderControls();
    return modelList;
  });
  return me;
}

for (const [value, label] of MODES) {
  const o = h('option', null, label);
  o.value = value;
  $('mode').append(o);
}
$('mode').onchange = async () => {
  const mode = $('mode').value;
  if (mode === 'bypassPermissions' && !await ask(null, { ok: 'Bypass permissions' })) return renderControls();
  if (sessions[current]?.draft) { Object.assign(sessions[current], { mode, modeSet: true }); return renderControls(); }
  await call('setMode', { sid: current, mode });
  renderControls();
};
$('model').onchange = async () => {
  if (sessions[current]?.draft) { Object.assign(sessions[current], { modelChoice: $('model').value || undefined, modelSet: true }); return renderControls(); }
  await call('setModel', { sid: current, model: $('model').value || undefined });
  renderControls();
};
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
  if (title.trim()) call('rename', { sid: current, title: title.trim(), claudeSessionId: s.claudeSessionId }); // (a detached row is known by it)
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

// ---------------------------------------------------------------- feed: turns

const feed = () => $('feed');
const nearBottom = () => { const f = feed(); return f.scrollHeight - f.scrollTop - f.clientHeight < 120; };
const scrollDown = () => { const f = feed(); f.scrollTop = f.scrollHeight; scrolledUp = false; };

// The logo turning under the latest message while the main process works: a message sent now would wait for it
// (starting the session counts too, not waiting on you). It also keeps the end of the reply clear of the composer.
// When the work ends it finishes its turn, then hides, keeping its place (the feed does not jump at the end of every
// turn; a feed drawn anew drops it); it is always the feed's last child.
function syncThinking() {
  const s = sessions[current];
  const on = !!s && view?.sid === current && connected && (s.state === 'running' || !!s.pending);
  // (a feed drawn anew drops it: back it goes, as long as it turns for this session, ending its turn or not)
  if (on || (thinkingLogo?.running && thinkingFor === current)) {
    if (!thinkingEl) { thinkingEl = h('div', 'feed-thinking'); thinkingLogo = new LogoMotion(thinkingEl, 'feed-thinking'); }
    thinkingFor = current;
    placeThinking();
  }
  if (on) thinkingEl.classList.remove('idle');
  if (!thinkingLogo) return;
  // The message it turned for was just taken back (Stop right after sending it): gone at once, as if never sent.
  if (!on && thinkingFor === current && Date.now() - (s?.unsentAt || 0) < 3000) {
    thinkingLogo.cancel();
    thinkingEl.classList.add('idle');
    return;
  }
  thinkingLogo.hold('work', on);
  if (!on) thinkingLogo.settled().then(() => { if (!thinkingLogo.running) thinkingEl.classList.add('idle'); });
}
function placeThinking() {
  const f = feed();
  if (f.lastElementChild === thinkingEl) return;
  const stick = following();
  f.append(thinkingEl);
  fitFeedPad();
  if (stick) scrollDown();
}
// Whatever goes into the feed itself (a turn, a note) goes above it.
new MutationObserver(() => { if (thinkingEl?.parentElement === feed()) placeThinking(); }).observe(feed(), { childList: true });

// Where you were in a session you left, and what you had opened or typed in it (by its Claude id, else its sid: a
// reconnect gives it a new sid), drawn so again when you come back; at the bottom, it opens at the bottom as before.
const readings = new Map();
const readingKey = (sid) => sessions[sid]?.claudeSessionId || sid;
function saveReading() {
  if (!view || !sessions[view.sid] || !view.turns.length) return;
  const f = feed(), key = readingKey(view.sid);
  const r = { folds: new Map(), drafts: new Map() };
  for (const t of view.turns) {
    if (!t.sec.isConnected) continue;
    t.sec.querySelectorAll('.steps').forEach((g, i) => r.folds.set(`${t.seq}:s${i}`, g.classList.contains('open')));
    t.sec.querySelectorAll('details').forEach((d, i) => r.folds.set(`${t.seq}:d${i}`, d.open));
    r.folds.set(`${t.seq}:q`, t.sec.querySelector('.turn-q')?.classList.contains('open'));
  }
  for (const c of f.querySelectorAll('.tool[data-id]')) r.folds.set(`t:${c.dataset.id}`, c.classList.contains('open'));
  // (a question half answered: its ticks and its own answers)
  for (const [rid, box] of view.approvals) {
    if (box.classList.contains('settled') || !box.querySelector('.q')) continue;
    r.drafts.set(rid, { ticked: [...box.querySelectorAll('.opt input')].map((i) => i.checked), own: [...box.querySelectorAll('textarea')].map((t) => t.value) });
  }
  if (!nearBottom()) {
    const top = f.scrollTop + (parseFloat(getComputedStyle(f).getPropertyValue('--fade')) || 0);
    const t = view.turns.findLast((x) => x.sec.isConnected && x.sec.offsetTop <= top) || view.turns.find((x) => x.sec.isConnected);
    if (t) Object.assign(r, { seq: t.seq, off: f.scrollTop - t.sec.offsetTop, pinned: pinned === t.sec });
  }
  readings.set(key, r);
}
// (true when it put the feed where it was)
function restoreReading(sid) {
  const r = readings.get(readingKey(sid));
  if (!r || !view) return false;
  readings.delete(readingKey(sid));
  for (const t of view.turns) {
    t.sec.querySelectorAll('.steps').forEach((g, i) => { const o = r.folds.get(`${t.seq}:s${i}`); if (o != null && o !== g.classList.contains('open')) g.querySelector(':scope > .steps-head')?.click(); });
    t.sec.querySelectorAll('details').forEach((d, i) => { const o = r.folds.get(`${t.seq}:d${i}`); if (o != null) d.open = o; });
    const q = t.sec.querySelector('.turn-q');
    if (r.folds.get(`${t.seq}:q`) && q && !q.classList.contains('open')) q.querySelector('.turn-expand')?.click();
  }
  for (const c of feed().querySelectorAll('.tool[data-id]')) {
    const o = r.folds.get(`t:${c.dataset.id}`);
    if (o != null && o !== c.classList.contains('open') && !c.querySelector('.q')) c.querySelector('.tool-head')?.click(); // (a question's head folds it instead)
  }
  for (const [rid, d] of r.drafts) {
    const box = view.approvals.get(rid);
    if (!box || box.classList.contains('settled')) continue;
    box.querySelectorAll('.opt input').forEach((i, n) => { i.checked = !!d.ticked[n]; });
    box.querySelectorAll('textarea').forEach((t, n) => { t.value = d.own[n] || ''; fitArea(t); });
  }
  const t = r.seq != null ? view.turns.find((x) => x.seq === r.seq) : null;
  if (!t?.sec.isConnected) return false;
  fitFeedPad();
  const f = feed();
  f.scrollTop = t.sec.offsetTop + r.off;
  if (r.pinned) pinned = t.sec;
  return true;
}
function renderFeed() {
  saveReading();
  const f = feed();
  const last = view?.turns?.at(-1)?.sec;
  if (last) feedSizeObserver.unobserve(last);
  fitObserver.disconnect(); // the old feed's file lists go; the new one observes its own
  f.innerHTML = '';
  unpin();
  $('outline').innerHTML = '';
  const s = sessions[current];
  renderQueue(); // first: the queue above the composer is this session's, even if drawing the feed fails below
  progress.sync(); // and so is the progress list at the rail's foot
  todo.sync(); // and the to-do list in the rail's Todo tab
  view = s ? {
    sid: current, tools: new Map(), groups: new Map(), approvals: new Map(), unsettled: 0, live: new Map(), bare: new Map(),
    turns: [], turn: null, preamble: h('div', 'preamble'),
    pendingCmd: null, // a slash command whose turn is shown only if the model actually runs
  } : null;
  if (s?.engine === 'codex') view.codex = createCodexFeed({
    startTurn: e => startTurn({ ...e, sid: current }), startReport: triggerEvent, turn: () => view.turn, preamble: () => view.preamble,
    sendApproval: (rid, result) => call('approve', { sid: current, rid, result }),
    loadImage: path => call('codexImage', { path }, { quiet: true }),
    plan: () => renderCodexPlan(s),
    step: stepInto, stepChanged: (api) => { const g = groupOf(api.card); if (g) refreshGroup(g); },
  });
  if (!s) { f.append(h('div', 'empty', 'Pick a session on the left, or start one with + on a folder.')); return renderControls(); }
  if (s.draft && !s.pending) {
    const intro = h('div', 'draft-intro');
    if (s.own) intro.append(h('div', 'di-t', 'Away agent'), h('div', 'di-note', 'Write it what the work is about and what to do while you are away. It starts ten minutes after Away, with your message.'));
    else {
      const engines = h('div', 'seg draft-engine');
      engines.setAttribute('role', 'group');
      engines.setAttribute('aria-label', 'Session engine');
      for (const [engine, label] of [['claude', 'Claude Code'], ['codex', 'Codex (GPT)']]) {
        const selected = engine === (s.engine || 'claude');
        const button = h('button', selected ? 'active' : null, label);
        button.type = 'button';
        button.setAttribute('aria-pressed', String(selected));
        button.onclick = () => {
          switchEngine(s, engine);
          input.focus();
        };
        engines.append(button);
      }
      intro.append(h('div', 'di-t', 'New session'), h('div', 'di-dir', tilde(s.cwd)), engines);
    }
    f.append(intro);
    return renderControls();
  }
  // A long session opens on its last turns: drawing thousands (Markdown, highlighting, diffs) froze the page
  // for seconds on every switch. "Show earlier turns" at the top draws more.
  const from = feedStart(s, s.feedTurns || FEED_TURNS);
  if (from.hidden > 0) {
    const btn = h('button', 'feed-earlier', `Show ${Math.min(from.hidden, FEED_MORE)} earlier turn${Math.min(from.hidden, FEED_MORE) > 1 ? 's' : ''} (${from.hidden} not shown)`);
    btn.onclick = () => showEarlier(s);
    f.append(btn);
  }
  f.append(view.preamble);
  if (s.engine === 'codex' && s.codexCursor && !from.hidden) {
    const more = h('button', 'feed-earlier', 'Load earlier Codex turns');
    more.onclick = async () => {
      more.disabled = true;
      const page = await call('transcript', { engine: 'codex', nativeSessionId: nativeId(s), cursor: s.codexCursor });
      if (!page) { more.disabled = false; return; }
      s.codexCursor = page.cursor;
      const index = s.events.findIndex(e => e.kind === 'codex_history' || e.kind === 'codex_reset' || e.kind === 'codex_item');
      s.events.splice(Math.max(0, index), 0, { kind: 'codex_history', ...page, sid: s.events[0]?.sid });
      s.feedTurns = (s.feedTurns || FEED_TURNS) + page.turns.length;
      if (sessions[current] === s) renderFeed();
    };
    f.prepend(more);
  }
  if (s.dormant && !s.transcript) loadTranscript(current);
  if (from.index > 0 && s.events[0]?.kind === 'created') appendEvent(s.events[0]);
  if (s.engine === 'codex') {
    const events = codexReplay(s.events, from.index);
    if (from.offset) events[0] = { ...events[0], turns: events[0].turns.slice(from.offset) };
    for (const e of events) appendEvent(e);
  } else {
    for (let i = from.index; i < s.events.length; i++) appendEvent(s.events[i]);
  }
  resumeLive(s);
  if (s.pending?.kind === 'new' && !isCommand(s.pending.text)) startTurn({ text: s.pending.text, images: s.pending.images, shown: s.pending.shown, ts: s.pending.at });
  if (s.pending) putText(meta(s.pending.waits ? 'the away agent starts with this ten minutes after Away…' : s.pending.kind === 'new' ? 'starting the session…' : 'starting the branch…', 'note pending-note'));
  fitFeedPad();
  if (!restoreReading(current)) scrollDown();
  markActiveTurn();
  renderControls();
}

// Where the feed starts drawing for the last `n` turns. A Codex history event may contain many turns.
// Never after a question or approval still waiting for an answer (its card must be there to answer it).
const FEED_TURNS = 60, FEED_MORE = 100;
function feedStart(s, n) {
  const starts = [], open = new Map(), codexOpen = new Set();
  let total = 0;
  s.events.forEach((e, i) => {
    if (e.kind === 'codex_history' || e.kind === 'codex_reset') {
      const count = e.turns?.length || 0;
      if (count) starts.push({ index: i, count });
      total += count;
    } else if (e.kind === 'notify' || (e.kind === 'user_text' && !isCommand(e.text))) {
      starts.push({ index: i, count: 1 });
      total++;
    }
    else if (e.kind === 'approval') open.set(e.rid, i);
    else if (e.kind === 'approval_done') open.delete(e.rid);
    else if (e.kind === 'codex_approval') codexOpen.add(e.rid);
    else if (e.kind === 'codex_approval_done') codexOpen.delete(e.rid);
  });
  if (total <= n || codexOpen.size) return { index: 0, hidden: 0 };
  const waiting = Math.min(...open.values());
  const hidden = total - n;
  let skipped = 0, cutoff;
  for (const { index, count } of starts) {
    if (index > waiting || skipped > hidden) break;
    const offset = Math.min(hidden - skipped, count - 1);
    cutoff = { index, offset, hidden: skipped + offset };
    skipped += count;
  }
  return cutoff?.hidden ? cutoff : { index: 0, hidden: 0 };
}
// More of the earlier conversation, keeping the turn that was first on screen where it was. It is found
// counted from the end (a transcript's turns, a detached session's, have no seq to find it by).
function showEarlier(s) {
  const first = view?.turns[0], f = feed();
  const n = view?.turns.length || 0, offset = first ? first.sec.offsetTop - f.scrollTop : 0;
  s.feedTurns = (s.feedTurns || FEED_TURNS) + FEED_MORE;
  renderFeed();
  const again = n ? view?.turns.at(-n) : null;
  if (again) { fitFeedPad(); f.scrollTop = again.sec.offsetTop - offset; markActiveTurn(); }
}

const meta = (text, cls = '') => h('div', 'meta ' + cls, text);
const isCommand = (text) => /^\/[\w:.-]+(\s|$)/.test((text || '').trim());

// Like the terminal's fullscreen mode, any question can be scrolled up to the very top: the feed
// always ends with enough blank space for the last one, which its reply then fills. Anchors scroll a
// question there, and so does each new message, whose reply then grows below it (no following the
// bottom) until you scroll yourself.
//
// While a turn is pinned, nothing else moves the feed: the reply streaming in, the composer or the
// activity line changing the feed's height, the blank space shrinking. Any scroll of your own unpins it.
const FEED_PAD = 24;
let pinned = null;    // the turn section held at the top
let smoothing = null; // { timer } while jumpToTurn's smooth scroll runs
const pinTop = (f, sec) => Math.max(0, sec.offsetTop - (parseFloat(getComputedStyle(f).getPropertyValue('--fade')) || 0)); // its card just below the header's fade
// (not once you scroll up yourself, however little: near the bottom, each frame of the reply pulled you back down.
// Back at the very bottom, it follows again)
let scrolledUp = false, sentAt = 0; // (and when this page last sent a message)
const following = () => !pinned && !scrolledUp && nearBottom(); // keep the bottom in view as the reply grows
// The blank space is for your last request, not for a turn a background task or subagent started after it:
// that turn reads on below it, as its reply did, and never lifts your request off the top.
function fitFeedPad() {
  const turns = view?.turns || [];
  const f = feed(), last = (turns.findLast((t) => !t.sec.classList.contains('trigger')) || turns.at(-1))?.sec;
  // measured with the current padding in place: removing it first would clamp the scroll position (a jump)
  const content = f.scrollHeight - (parseFloat(getComputedStyle(f).paddingBottom) || 0);
  const pad = `${Math.max(FEED_PAD, last?.isConnected ? pinTop(f, last) + f.clientHeight - content : 0)}px`;
  if (f.style.paddingBottom !== pad) f.style.paddingBottom = pad;
}
// Puts the pinned turn back at the top, e.g. after the feed grew taller and the browser clamped the
// scroll position. Not during the smooth scroll there: setting scrollTop would cut it short.
function holdPin() {
  if (!pinned || smoothing) return;
  if (!pinned.isConnected) { pinned = null; return; }
  const f = feed(), top = pinTop(f, pinned);
  if (Math.abs(f.scrollTop - top) > 1) f.scrollTop = top;
}
function endSmooth() {
  if (!smoothing) return;
  clearTimeout(smoothing.timer);
  smoothing = null;
  fitFeedPad();
  holdPin(); // it may have stopped short: the feed changed size while it ran
}
function jumpToTurn(sec) {
  const f = feed();
  fitFeedPad();
  pinned = sec;
  const top = pinTop(f, sec);
  if (smoothing) clearTimeout(smoothing.timer);
  smoothing = null;
  if (Math.abs(f.scrollTop - top) <= 1) return markActiveTurn(); // already there: no scroll, so no scrollend either
  smoothing = { timer: setTimeout(endSmooth, 1500) }; // in case scrollend never comes
  f.scrollTo({ top, behavior: lessMotion.matches ? 'instant' : 'smooth' });
}
function unpin() {
  pinned = null;
  if (smoothing) { clearTimeout(smoothing.timer); smoothing = null; }
}
$('feed').addEventListener('scrollend', endSmooth);
// Scrolling yourself (wheel, touch, keys, the scrollbar, find in page) lets go of the pinned turn.
$('feed').addEventListener('wheel', (ev) => { unpin(); if (ev.deltaY < 0) scrolledUp = true; }, { passive: true });
$('feed').addEventListener('touchmove', () => { unpin(); scrolledUp = true; }, { passive: true });
$('feed').addEventListener('keydown', (ev) => { if (/^(ArrowUp|PageUp|Home)$/.test(ev.key)) scrolledUp = true; });
$('feed').addEventListener('scroll', () => { const f = feed(); if (scrolledUp && f.scrollHeight - f.scrollTop - f.clientHeight < 4) scrolledUp = false; }, { passive: true });
$('feed').addEventListener('pointerdown', (ev) => { if (ev.target === feed() || ev.button === 1) unpin(); }); // the scrollbar, middle-click autoscroll
// Our own scrolling keeps the pinned turn at its spot, so a scroll that moved it elsewhere was yours, except
// when the browser clamped it: the feed grew taller (the activity line went away) with the old blank space,
// and the layout was read before the ResizeObserver could refit it. That scroll ends at the very bottom, above
// the pin, where scrolling yourself (up: not at the bottom; down: past the pin) never does.
$('feed').addEventListener('scroll', () => {
  if (!pinned || smoothing || !pinned.isConnected) return;
  const f = feed(), top = pinTop(f, pinned);
  if (Math.abs(f.scrollTop - top) <= 2) return;
  if (f.scrollTop < top && f.scrollHeight - f.clientHeight - f.scrollTop <= 1) { fitFeedPad(); holdPin(); }
  else unpin();
});
// The feed's height (window, composer, activity line) and the last turn's height change outside the
// event flow too, e.g. while the reply streams in: refit the blank space and hold the pin before the
// frame is painted, so neither shows as a jump.
const feedSizeObserver = new ResizeObserver(() => { if (view) { fitFeedPad(); holdPin(); } });
feedSizeObserver.observe($('feed'), { box: 'border-box' }); // not its padding, which fitFeedPad sets
// A question box leaves room for the conversation (style.css, .turn-q): it shows up to four lines, fewer
// when that card (24px a line, 30px around them) would take over a third of the feed's height, and an
// opened one stops short of the feed's. Not a size container query: that would make #feed the containing
// block of the fixed popups inside it.
let questionLines = 4;
new ResizeObserver(() => {
  const f = feed(), h = f.clientHeight;
  const set = (name, value) => { if (f.style.getPropertyValue(name) !== value) f.style.setProperty(name, value); };
  questionLines = Math.max(1, Math.min(4, Math.floor((h / 3 - 30) / 24)));
  set('--feed-h', `${h}px`);
  set('--q-lines', String(questionLines));
  f.classList.toggle('q-one', questionLines === 1);
}).observe($('feed'));

// The time alone today, else with the date (and the year, when not this one).
function sentLabel(ms) {
  const d = new Date(ms), now = new Date();
  const opts = { hour: 'numeric', minute: '2-digit' };
  if (d.toDateString() !== now.toDateString()) Object.assign(opts, { month: 'short', day: 'numeric' }, d.getFullYear() !== now.getFullYear() && { year: 'numeric' });
  return d.toLocaleString([], opts);
}

// A request shows at most four lines (questionLines, above). A longer one is cut there (style.css) and
// gets the input's corner button, which opens it and closes it again. How many lines it takes changes
// with the column's width, so each one is measured whenever it is laid out anew.
const questionObserver = new ResizeObserver((entries) => {
  for (const { target: text } of entries) {
    const q = text.closest('.turn-q');
    if (!q) continue;
    const long = text.scrollHeight > questionLines * parseFloat(getComputedStyle(text).lineHeight) + 2; // the cut lines count too
    q.classList.toggle('long', long);
    if (!long && q.classList.contains('open')) q.querySelector('.turn-expand').click();
  }
});

// An image of a message: the server keeps it and the log names it (an older daemon's log still carries it inline).
const mediaSrc = (im) => (im.ref ? `/media?t=${TOKEN}&ref=${im.ref}&type=${encodeURIComponent(im.media_type)}${serverId ? '&target=' + encodeURIComponent(serverId) : ''}`
  : `data:${im.media_type};base64,${im.data}`);
// A chip for an attachment named in a text (the input's, a sent request's): `label` (p1, q1) and a quote or an image's src.
function chipOf(label, { quote, src }) {
  const c = h('span', 'ref ' + (quote != null ? 'ref-q' : 'ref-p'));
  c.append(h('span', 'ref-label', label));
  if (quote != null) { c.append(h('span', 'ref-sum', `“${excerpt(quote, 28)}”`)); c.title = quote.slice(0, 2000); }
  else { const img = h('img'); img.src = src; img.alt = ''; img.loading = 'lazy'; c.append(img); }
  return c;
}
// A request with quotes, drawn from what was typed (`shown`: { text, quotes }): each quote and image the text names
// as its chip where it was named. Returns the quotes it doesn't name (they go first, with the images).
function requestTyped(el, shown, images = []) {
  const quotes = new Map(shown.quotes.map((q) => [q.label, q]));
  const pics = new Map((images || []).filter((im) => im.placed && im.label).map((im) => [im.label, im]));
  const named = new Set();
  let last = 0;
  for (const m of shown.text.matchAll(REF)) {
    const q = quotes.get(m[1]), im = pics.get(m[1]);
    if (!q && !im) continue;
    if (m.index > last) el.append(shown.text.slice(last, m.index));
    el.append(q ? chipOf(m[1], { quote: q.quote }) : chipOf(m[1], { src: mediaSrc(im) }));
    if (q) named.add(m[1]);
    last = m.index + m[0].length;
  }
  if (last < shown.text.length) el.append(shown.text.slice(last));
  return shown.quotes.filter((q) => !named.has(q.label));
}
// A request's text as it was written: its quote lines (> …) as a quote, the images placed in it (OBJ) where
// they were placed, as chips like the input's.
function requestText(el, text, images = []) {
  const placed = (images || []).filter((im) => im.placed);
  let k = 0;
  const groups = [];
  for (const line of text.split('\n')) {
    const q = /^>\s?(.*)$/.exec(line);
    const kind = q ? 'quote' : 'text';
    if (groups.at(-1)?.kind !== kind) groups.push({ kind, lines: [] });
    groups.at(-1).lines.push(q ? q[1] : line);
  }
  for (const g of groups) {
    if (g.kind === 'quote') { el.append(h('div', 'turn-q-quote', g.lines.join('\n'))); continue; }
    // (a quote is a block of its own: the empty lines that kept it apart from the text are not needed)
    const lines = [...g.lines];
    if (g !== groups[0]) while (lines.length && !lines[0].trim()) lines.shift();
    if (g !== groups.at(-1)) while (lines.length && !lines.at(-1).trim()) lines.pop();
    const parts = lines.join('\n').split(OBJ);
    parts.forEach((t, i) => {
      if (t) el.append(t);
      if (i === parts.length - 1) return;
      const im = placed[k++];
      if (!im) return;
      const c = h('span', 'ref ref-p');
      c.append(h('span', 'ref-label', im.label || `p${k}`));
      const img = h('img');
      img.src = mediaSrc(im);
      img.loading = 'lazy';
      img.alt = '';
      c.append(img);
      el.append(c);
    });
  }
}
function startTurn(e) {
  const sec = h('section', 'turn');
  const q = h('div', 'turn-q');
  const scroll = h('div', 'turn-q-scroll');
  q.append(scroll);
  const expand = h('button', 'turn-expand');
  expand.type = 'button';
  expand.append($('expandInput').firstElementChild.cloneNode(true)); // the same arrows: outwards, and inwards once open
  const setOpen = (open) => {
    q.classList.toggle('open', open);
    expand.title = open ? 'Show less' : 'Show the whole request';
    expand.setAttribute('aria-label', expand.title);
    expand.setAttribute('aria-expanded', String(open));
  };
  setOpen(false);
  expand.onclick = (ev) => {
    ev.stopPropagation();
    setOpen(!q.classList.contains('open'));
    scroll.scrollTop = 0;
    fitFeedPad(); holdPin(); // the card's height is part of the feed's
  };
  q.append(expand);
  const qText = h('div', 'turn-q-text');
  const cmd = isCommand(e.text) && /^\s*(\S+)/.exec(e.text);
  let frontQuotes = [];
  if (cmd) { // the /name stays code; what you wrote after it reads in serif like any request
    requestText(qText, e.text.slice(cmd[0].length), e.images);
    qText.prepend(h('span', 'turn-q-cmd', cmd[1]));
  } else if (e.shown) frontQuotes = requestTyped(qText, e.shown, e.images);
  else requestText(qText, e.text, e.images);
  // Sent for you while you were away (away mode): the IroWell logo in place of your initial, on a card of its own tint.
  if (e.via === 'away') {
    q.classList.add('away');
    qText.prepend(h('span', 'turn-q-logo'));
  }
  // Sent from Slack (forward mode): Slack's mark in place of your initial.
  if (e.via === 'slack') {
    q.classList.add('slack');
    const mark = h('span', 'turn-q-slack');
    mark.title = 'Sent from Slack';
    qText.prepend(mark);
  }
  // The images the text doesn't place come first, as they went to Claude.
  const front = (e.images || []).filter((im) => !im.placed);
  if (front.length || frontQuotes.length) {
    const row = h('div', 'thumbs');
    for (const im of front) {
      const img = h('img');
      img.src = mediaSrc(im);
      img.loading = 'lazy';
      // (with its number from the input, as it was named there: p1…)
      const t = h('span', 'sent-thumb');
      t.append(img);
      if (im.label) t.append(h('span', 'ref-label', im.label));
      row.append(t);
    }
    for (const q of frontQuotes) row.append(chipOf(q.label, { quote: q.quote }));
    scroll.append(row);
  }
  scroll.append(qText);
  questionObserver.observe(qText);
  const body = h('div', 'turn-body');
  const foot = h('div', 'turn-foot');
  // The card sticks only within question + reply: at the end of the reply it is pushed up, so it
  // never covers the footer (the "done …" line that divides one turn from the next).
  const main = h('div', 'turn-main');
  main.append(q);
  const time = sentTime(e, 'turn-time');
  if (time) main.append(time);
  main.append(body);
  const item = h('div', 'ol-item', requestTitle(e.text).slice(0, 80) || '(image)');
  item.title = e.text.replaceAll(OBJ, '[image]').slice(0, 400); // (cut short in the rail)
  if (e.via === 'away') item.prepend(h('span', 'ol-logo'));
  const turn = addTurn(e, sec, main, body, foot, item);
  turn.command = isCommand(e.text) ? e.text.trim() : null;
  if (turn.command) sec.classList.add('command');
  q.request = { e, turn }; // (for the right-click menu)
  if (e.sid) { // ⋯ on the question
    const more = h('button', 'turn-more', '⋯');
    more.title = 'More';
    more.onclick = (ev) => { ev.stopPropagation(); turnMenu(e, turn, more.getBoundingClientRect()); };
    q.append(more);
  }
}

// When a message was sent, in this computer's time zone. A replayed transcript carries the original time
// (`sent`, null if unknown); otherwise it is the event's own.
function sentTime(e, cls) {
  const at = 'sent' in e ? e.sent : e.ts;
  if (!at) return null;
  const time = h('time', cls, sentLabel(at));
  time.dataset.at = at; // (relabelled when the day turns: refreshTimes)
  time.dateTime = new Date(at).toISOString();
  time.title = new Date(at).toLocaleString([], { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' });
  return time;
}

// A label says the time alone on the day it was sent, and the date too after that: drawn once, yesterday's still read
// as today's the morning after. Looked at again as the day turns, and when the tab comes back into view.
let labelDay = new Date().toDateString();
function refreshTimes() {
  const today = new Date().toDateString();
  if (today === labelDay) return;
  labelDay = today;
  for (const t of document.querySelectorAll('#feed time[data-at]')) t.textContent = sentLabel(Number(t.dataset.at));
}
setInterval(refreshTimes, 60e3);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshTimes(); });

// A turn's section into the feed (and into the outline, with an `item`), as the current turn.
function addTurn(e, sec, main, body, foot, item = null) {
  sec.append(main, foot);
  feed().append(sec);
  feedSizeObserver.observe(sec); // its growth eats into the blank space below it
  const prev = view.turns.at(-1)?.sec;
  if (prev) feedSizeObserver.unobserve(prev);
  const turn = { sec, body, foot, group: null, command: null, changes: new Map(), seq: e.seq };
  view.turn = turn;
  view.turns.push(turn);
  turn.outlineItem = item;
  if (item) {
    item.onclick = () => jumpToTurn(sec);
    $('outline').append(item);
    placeNewestAnchorSoon();
  }
  return turn;
}

// ---- what started a turn you didn't send (the daemon's trigger()) ----
// A bubble at the turn's head says what it was: a subagent or a background task reporting back, a message from
// another session, a schedule firing. It opens to what that said. Several at once share the head; one that comes
// in while Claude works sits in the turn running, where Claude read it.
const TRIGGER_ICONS = {
  agent: '<rect x="4" y="8" width="16" height="12" rx="3"/><path d="M12 4v4M9 13.5h.01M15 13.5h.01"/>',
  task: '<polyline points="5 16 10 11 5 6"/><line x1="12" y1="18" x2="19" y2="18"/>',
  session: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
  wakeup: '<circle cx="12" cy="12" r="8.5"/><polyline points="12 7.5 12 12 15 14"/>',
  other: '<polyline points="14 9 19 14 14 19"/><path d="M5 4v6a4 4 0 0 0 4 4h10"/>',
};
function triggerIcon(source) {
  const av = h('span', 'trig-av');
  av.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${TRIGGER_ICONS[source] || TRIGGER_ICONS.other}</svg>`;
  return av;
}
// (an event from an older daemon: { taskId, status, summary, result, … })
function noteOf(e) {
  if (e.source) return e;
  const named = /^(\w[\w ]*) "([\s\S]*)" \w+/.exec(e.summary || '');
  return { ...e, source: named?.[1] === 'Agent' ? 'agent' : 'task', title: named?.[2] || e.summary || '', body: e.result };
}
function triggerBubble(e, small) {
  const n = noteOf(e);
  const wrap = h('div', `trig src-${TRIGGER_ICONS[n.source] ? n.source : 'other'}${small ? ' small' : ''}`);
  const row = h('div', 'trig-row');
  const btn = h('button', 'trig-btn');
  btn.type = 'button';
  const kind = { agent: 'Subagent', task: 'Background task', wakeup: 'Wakeup', session: n.from || 'Another session' }[n.source]
    || n.from || (n.title ? 'Message' : 'Claude');
  btn.append(triggerIcon(n.source), h('span', 'trig-kind', kind));
  btn.append(h('span', 'trig-title', n.title || (n.source === 'other' && !n.from ? 'continued on its own' : '')));
  const facts = [];
  if (n.exit != null) facts.push([`exit ${n.exit}`, n.exit ? 'bad' : '']);
  else if (n.status) facts.push([{ completed: 'done', killed: 'stopped' }[n.status] || n.status, n.status === 'failed' ? 'bad' : '']);
  if (n.toolUses != null) facts.push([`${n.toolUses} tool${n.toolUses === 1 ? '' : 's'}`]);
  if (n.durationMs != null) facts.push([fmtSecs(n.durationMs / 1000)]);
  if (facts.length) {
    const f = h('span', 'trig-facts');
    facts.forEach(([t, cls], i) => { if (i) f.append(' · '); f.append(cls ? h('span', cls, t) : t); });
    btn.append(f);
  }
  row.append(btn);
  const time = !small && sentTime(e, 'trig-time');
  if (time) row.append(time);
  wrap.append(row);
  const body = String(n.body || '').trim();
  if (body && body !== String(n.title || '').trim()) {
    btn.append(h('span', 'chev'));
    btn.setAttribute('aria-expanded', 'false');
    let pane = null;
    btn.onclick = () => {
      if (!pane) { // a command's output stays as printed; anything else is text Claude or a person wrote
        pane = h('div', 'trig-pane');
        pane.append(n.source === 'task' ? h('pre', 'trig-out', body) : markdown(body));
        wrap.append(pane);
      }
      const open = !wrap.classList.contains('open');
      wrap.classList.toggle('open', open);
      btn.setAttribute('aria-expanded', String(open));
      fitFeedPad(); holdPin();
    };
  } else btn.disabled = true;
  return wrap;
}
function triggerEvent(e) {
  const t = view.turn;
  if (t?.head && !t.body.childElementCount) { t.head.append(triggerBubble(e)); return; } // several at once
  if (e.turn === false && t) { putText(triggerBubble(e, true)); return; } // read in the middle of a turn
  dropLive('');
  view.pendingCmd = null;
  const sec = h('section', 'turn trigger');
  const head = h('div', 'trig-head'), body = h('div', 'turn-body'), foot = h('div', 'turn-foot'), main = h('div', 'turn-main');
  head.append(triggerBubble(e));
  main.append(head, body);
  addTurn(e, sec, main, body, foot).head = head; // not an anchor: the outline lists your requests
}

// Main-thread content goes into the current turn; subagent content into its Agent card.
function target(parentId) {
  if (parentId) return view.tools.get(parentId)?.children || null;
  return view.turn?.body || view.preamble;
}

// A command like /compact only gets a turn when it leads to model output; until then it is invisible.
function materialize() {
  if (!view.pendingCmd) return;
  const e = view.pendingCmd;
  view.pendingCmd = null;
  startTurn(e);
}

function putText(el, parentId) {
  if (!parentId && view.pendingCmd) { feed().append(el); return; }
  const t = target(parentId);
  if (!t) return;
  if (!parentId && view.turn) view.turn.group = null; // text ends a run of steps
  t.append(el);
}

// Consecutive tool calls / thinking collapse into one "steps" line; expand to see them.
const stepGroups = new WeakMap(); // a group's .steps element -> the group
const groupOf = (card) => stepGroups.get(card.closest('.steps')); // (also for a subagent's card, inside its Agent card)
function putStep(el, api, parentId) {
  if (parentId) { target(parentId)?.append(el); return; }
  const turn = view.turn;
  if (!turn) { view.preamble.append(el); return; }
  stepInto(turn, el, api);
}
// (a Codex session's feed puts its items here too, in the turn they belong to: ui/codex.js)
function stepInto(turn, el, api) {
  let g = turn.group;
  if (!g) {
    g = { apis: [], thinking: 0, el: h('div', 'steps'), head: h('div', 'steps-head'), list: h('div', 'steps-list') };
    g.head.onclick = () => {
      if (g.pendingCodexRequest) return;
      g.el.classList.toggle('open'); g.autoOpened = false;
    };
    g.el.append(g.head, g.list);
    stepGroups.set(g.el, g);
    turn.body.append(g.el);
    turn.group = g;
  }
  g.list.append(el);
  if (api) { g.apis.push(api); view.groups.set(api.card.dataset.id, g); } else g.thinking++;
  refreshGroup(g);
}

function refreshGroup(g) {
  const counts = new Map();
  for (const a of g.apis) counts.set(a.name, (counts.get(a.name) || 0) + 1);
  const parts = [...counts].map(([n, c]) => (c > 1 ? `${n} ×${c}` : n));
  if (g.thinking) parts.unshift('thinking');
  const running = g.apis.filter((a) => a.status === 'running').pop();
  // what waits on you: a card of the group, or a subagent's inside one of its Agent cards (looked for only
  // while an approval is open: this runs for every step of a feed drawn anew)
  const nested = view.unsettled ? g.apis.flatMap((a) => (a.children ? [...a.children.querySelectorAll('.tool.asking')] : [])) : [];
  const asking = g.apis.some((a) => a.status === 'asking') || nested.length > 0;
  // Restoring saved folds also clicks the header. Keep pending Codex controls visible.
  g.pendingCodexRequest = g.apis.some((a) => a.status === 'asking' && a.card.querySelector('.codex-approval'));
  const question = g.apis.some((a) => a.status === 'asking' && a.name === 'AskUserQuestion') || nested.some((c) => view.tools.get(c.dataset.id)?.name === 'AskUserQuestion');
  const errors = g.apis.filter((a) => a.status === 'error').length;
  const n = g.apis.length;
  g.head.innerHTML = '';
  g.head.append(h('span', 'chev'), h('span', 'steps-count', n ? `${n} step${n > 1 ? 's' : ''}` : 'thinking'), h('span', 'steps-kinds', parts.join(' · ')));
  if (errors) g.head.append(h('span', 'steps-err', `${errors} failed`));
  if (asking) g.head.append(h('span', 'steps-ask', question ? 'needs your answer' : 'needs your approval'));
  else if (running) g.head.append(h('span', 'steps-now', `${running.name} ${running.label}`.trim()));
  g.el.classList.toggle('busy', !!running || asking);
  // An approval opens the group; once answered it folds back unless you opened it yourself.
  if (asking && !g.el.classList.contains('open')) { g.el.classList.add('open'); g.autoOpened = true; }
  else if (!asking && g.autoOpened) { g.el.classList.remove('open'); g.autoOpened = false; }
}

function appendEvent(e) {
  const s = sessions[view.sid];
  if (e.kind.startsWith('codex_')) { view.codex?.event(e); return; }
  switch (e.kind) {
    // The folder and the model are in the header and the settings line; only a reopen is worth a line here.
    case 'created': if (e.resumed) view.preamble.append(meta('reopened from history')); break;
    case 'init': break;
    case 'notify': if (view.codex) view.codex.report(e); else triggerEvent(e); break;
    // What away mode sent to Slack (the away agent's session): an edit there comes again with the same id.
    case 'away_post': {
      const el = assistantText(e.text);
      el.classList.add('away-post');
      el.dataset.post = e.id;
      const was = feed().querySelector(`.away-post[data-post="${CSS.escape(e.id)}"]`);
      if (was) was.replaceWith(el); else putText(el);
      break;
    }
    case 'user_text':
      dropLive('');
      view.pendingCmd = null;
      if (e.engine === 'codex') view.codex?.question(e);
      else if (isCommand(e.text)) view.pendingCmd = e;
      else startTurn(e);
      break;
    // (a reply cut off by these never gets its message: its live block would blink on for good)
    case 'error': dropAllLive(); putText(h('div', 'err', '⚠ ' + e.text)); break;
    case 'state': if (e.state === 'ended') { dropAllLive(); unfinished(true); if (!s.closedNoted) putText(endedNote(s)); } break;
    case 'closed': dropAllLive(); unfinished(true); s.closedNoted = true; view.pendingCmd = null; view.turn = null; feed().append(endedNote(s, 'detached')); break;
    case 'meta': break; // title, colour, mode, model: each shows where it lives (sidebar, page colour, the pickers)
    case 'sys':
      if (e.subtype === 'compact') putText(meta(`context compacted (${e.trigger}${e.pre ? `, ${fmtK(e.pre)} tokens before` : ''})`, 'divider'));
      else if (e.subtype === 'retry') putText(meta(`API error${e.status ? ' ' + e.status : ''}, retrying (${e.attempt}/${e.max})…`, 'warn'));
      else if (e.subtype === 'local') commandOutput(e.text);
      else if (e.subtype === 'hook') putText(hookNote(e));
      else if (e.subtype === 'info') putText(meta(e.text, e.level === 'warning' ? 'warn' : 'note'));
      else if (e.subtype === 'resumed' || e.subtype === 'branched') {
        view.turn = null; view.preamble = h('div', 'preamble');
        feed().append(meta(e.subtype === 'branched' ? '— branched: the conversation above is a copy; new messages go to this branch only —' : '— earlier conversation above; new messages continue it —', 'divider'), view.preamble);
      }
      break;
    case 'rewound': {
      view.turn = null; view.pendingCmd = null;
      const n = e.files?.length || 0;
      const what = n ? `${n} file${n > 1 ? 's' : ''} restored${e.insertions != null ? ` (+${e.insertions} −${e.deletions})` : ''}` : 'no file changes to undo';
      feed().append(meta(`— rewound: the conversation continues from here · ${what}${e.fileError ? ` · files not restored: ${e.fileError}` : ''} —`, 'divider'));
      break;
    }
    case 'approval': showApproval(e); break;
    case 'approval_done': finishApproval(e); break;
    case 'msg': view.ts = e.ts; renderMsg(e.msg, s.cwd); if (e.msg.type === 'result' && !e.msg.parent_tool_use_id) unfinished(false); break;
  }
}
// Tool calls that will never get their result: the turn is over (`all`: the session is), and they still showed as
// running, their dot pulsing for good. A turn's own calls end with it; a subagent's, inside its card, may run on
// in the background until the session ends.
function unfinished(all) {
  const groups = new Set();
  for (const t of view.tools.values()) {
    if (t.status !== 'running' || (!all && t.card.parentElement?.closest('.tool'))) continue;
    t.card.classList.replace('running', 'stopped');
    t.card.querySelector('.tool-status')?.setAttribute('title', 'No result: the turn was stopped, or the session ended');
    const g = groupOf(t.card);
    if (g) groups.add(g);
  }
  for (const g of groups) refreshGroup(g);
}

// A hook that ran (settings.json "hooks"): one line, its output folded under it.
function hookNote(e) {
  const bad = e.outcome !== 'success';
  const d = h('details', 'hook-note' + (bad ? ' bad' : ''));
  d.append(h('summary', null, `⚓ ${e.event} hook${e.name && e.name !== e.event ? ` · ${e.name}` : ''} ${bad ? `✗ ${e.outcome}${e.exit != null ? ` (exit ${e.exit})` : ''}` : '✓'}`));
  if (e.text) d.append(h('pre', null, e.text));
  if (bad) d.open = true;
  return d;
}

function endedNote(s, why = 'ended') {
  const d = meta(why === 'detached' ? 'Detached. ' : 'Session ended. ', 'warn detached-note');
  if (s.engine === 'codex' && s.fromUi === false) {
    const branch = h('button', null, 'Continue in a new branch'); branch.onclick = () => branchSession(); d.append(branch);
  }
  if (nativeId(s)) {
    const btn = h('button', null, 'Reattach');
    btn.onclick = () => reopen(s);
    d.append(btn);
  }
  return d;
}

function renderMsg(m, cwd) {
  const parentId = m.parent_tool_use_id;
  if (m.type === 'assistant') {
    // Built-in slash commands answer with a "<synthetic>" message instead of a model turn.
    // To an ordinary message it is the CLI's own error (e.g. "Not logged in"): shown in the turn. So is
    // one in a command's turn once the model has answered in it (a skill: an API error, a usage limit), and
    // an API error even before that (the SDK marks it with `error`; a reloaded log keeps only the text).
    if (m.message.model === '<synthetic>' && !parentId) {
      const text = m.message.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n\n');
      const apiError = m.error || m.isApiErrorMessage || /^(API Error|Not logged in)\b/i.test(text.trim());
      if (!apiError && (view.pendingCmd || (view.turn?.command && !view.turn.lastUuid))) return commandOutput(text);
      if (!text.trim()) return;
      materialize();
      return putText(meta(text, 'warn'));
    }
    if (!parentId) materialize();
    if (!parentId && view.turn && m.uuid) view.turn.lastUuid = m.uuid; // where "Branch from here" cuts
    for (const b of m.message.content) {
      if (b.type === 'text' ? b.text.trim() : b.type === 'thinking' || b.type === 'tool_use') settleBare(parentId || '');
      if (b.type === 'text' && b.text.trim()) {
        const el = assistantText(b.text);
        putText(el, parentId);
        noteBare(parentId || '', el, b.text);
        finishLive(parentId || '', el, b.text);
      } else if (b.type === 'thinking') {
        // (opened while it streamed: it stays open where it lands, its group with it)
        const wasOpen = view.live.get(parentId || '')?.el.open;
        dropLive(parentId || '');
        const d = thinkingBlock(b.thinking);
        putStep(d, null, parentId);
        if (wasOpen) { d.open = true; d.closest('.steps')?.classList.add('open'); }
      } else if (b.type === 'tool_use') {
        dropLive(parentId || '');
        const api = toolCard(b, cwd);
        api.startedAt = view.ts || Date.now() - skew; // server time the call was made
        view.tools.set(b.id, api);
        // Questions and plans are part of the conversation, not background steps.
        if (b.name === 'AskUserQuestion' || b.name === 'ExitPlanMode') putText(api.card, parentId);
        else putStep(api.card, api, parentId);
      }
    }
  } else if (m.type === 'user') {
    const content = m.message?.content;
    const texts = typeof content === 'string' ? [content] : (content || []).filter((b) => b.type === 'text').map((b) => b.text);
    for (const b of Array.isArray(content) ? content : []) {
      if (b.type !== 'tool_result') continue;
      const api = view.tools.get(b.tool_use_id);
      if (!api) continue;
      dropLive(b.tool_use_id); // an Agent's: its subagent stopped, maybe in the middle of a text
      api.setResult(b, m.patch, m.agent);
      const g = view.groups.get(b.tool_use_id);
      if (g) refreshGroup(g);
      // The turn's changed files: an edit that failed or was denied changed nothing; several to one file add up.
      if (api.changes && view.turn && !b.is_error) {
        const c = api.changes, was = view.turn.changes.get(c.file);
        view.turn.changes.set(c.file, was ? { ...c, add: was.add + c.add, del: was.del + c.del } : c);
      }
    }
    if (m.isSynthetic || parentId) return; // injected context, subagent prompts
    for (const t of texts) {
      const out = /<local-command-(stdout|stderr)>([\s\S]*?)<\/local-command-\1>/.exec(t);
      if (out) { if (out[2].trim()) commandOutput(out[2]); }
      else putText(meta(t, 'note'));
    }
  } else if (m.type === 'result') {
    dropLive('');
    if (view.pendingCmd) { view.pendingCmd = null; return; } // a command that never reached the model
    finishTurn(m);
  }
}

// Output of a CLI slash command: shown in a dialog to the tab that ran it, never in the conversation.
function commandOutput(text) {
  const title = view.pendingCmd?.text.trim() || view.turn?.command || 'Command output';
  if (pendingCommand && (pendingCommand.sid ?? view.sid) === view.sid && title === pendingCommand.text) {
    pendingCommand = null;
    showOutput(title, text);
  }
}

function showOutput(title, text) {
  const body = openModal(title);
  body.append(markdown(text));
}

// Marks the changed-file paths cut short at their start (see .chg-path.cut), again whenever the width changes.
const fitObserver = new ResizeObserver((entries) => {
  for (const { target } of entries) {
    for (const p of target.querySelectorAll('.chg-path')) p.classList.toggle('cut', p.firstChild.offsetWidth > p.clientWidth + 0.5);
  }
});

function finishTurn(m) {
  const turn = view.turn;
  if (!turn) return;
  if (turn.command && !m.num_turns) { turn.foot.innerHTML = ''; return; } // local command: no model turn
  turn.foot.innerHTML = '';
  if (turn.changes.size) {
    // One file per line; over five, the first four and a line that shows the rest.
    const files = h('div', 'changed');
    const all = [...turn.changes.values()];
    files.append(h('div', 'muted', `Changed ${all.length} file${all.length > 1 ? 's' : ''}`));
    // The +/− counts stay at the end of the line; a long path is cut at its start ("…/name.ext").
    const rows = all.map((c) => {
      const row = h('div', 'chg');
      const f = h('span', 'file-link chg-path');
      f.append(h('bdi', null, relPath(c.file, sessions[view.sid]?.cwd)));
      f.dataset.path = c.file;
      row.append(f, h('span', 'chg-n', ''));
      row.lastChild.append(h('span', 'plus', `+${c.add}`), h('span', 'minus', ` −${c.del}`));
      return row;
    });
    const MAX = 5;
    files.append(...rows);
    if (rows.length > MAX) {
      const more = h('button', 'chg-more');
      const show = (all) => {
        rows.forEach((r, i) => { r.hidden = !all && i >= MAX - 1; });
        more.textContent = all ? 'Show less' : `Show ${rows.length - MAX + 1} more`;
        more.onclick = () => show(!all);
      };
      show(false);
      files.append(more);
    }
    turn.foot.append(files);
    fitObserver.observe(files);
  }
  turn.foot.append(resultLine(m));
  turn.sec.classList.add(m.subtype === 'success' ? 'ok' : 'bad');
}

// A reply's text block -> the markdown it was drawn from (Copy reply as Markdown).
const mdSource = new WeakMap();
function assistantText(text) {
  const el = markdown(text);
  el.classList.add('assistant');
  mdSource.set(el, text);
  return el;
}
// Text Claude left without a marker (skills/system-prompt.md, item 4) reads as the reply while it is the last
// thing Claude wrote in its thread; once more of the turn's model output follows it, it was a progress note
// and shows as a log.
function noteBare(key, el, text) {
  if (el.classList.contains('has-bare')) view.bare.set(key, { el, text, turn: view.turn });
}
function settleBare(key) {
  const b = view.bare.get(key);
  if (!b) return;
  view.bare.delete(key);
  if (b.turn !== view.turn) return; // the next turn's: the last answer stays one
  b.el.replaceChildren(...markdown(b.text, 'log').childNodes);
  b.el.classList.remove('has-bare');
}

function thinkingBlock(text) {
  const d = h('details', 'thinking');
  d.append(h('summary', null, 'Thinking'), markdown(text));
  return d;
}

function resultLine(m) {
  const parts = [m.subtype === 'success' ? '✓ done' : m.subtype === 'error_during_execution' ? '■ stopped' : '✗ ' + m.subtype];
  if (m.duration_ms != null) parts.push(`${(m.duration_ms / 1000).toFixed(1)}s`);
  const u = m.usage;
  if (u) {
    const inTok = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
    parts.push(`${fmtK(inTok)} in · ${fmtK(u.output_tokens || 0)} out`);
  }
  if (m.total_cost_usd != null) parts.push(`session ≈ $${m.total_cost_usd.toFixed(3)} at API rates`);
  const el = meta(parts.join(' · '), 'result');
  if (m.subtype !== 'success' && m.subtype !== 'error_during_execution') el.classList.add('warn');
  return el;
}

// Outline on the right: one entry per request of yours; the one you are reading (or the last before the turn
// you are reading, one Claude started itself) is highlighted.
const anchors = () => view.turns.filter((t) => t.outlineItem);
function activeTurn() {
  const t = readTurn(), all = anchors();
  if (!t || !all.length) return null;
  return view.turns.slice(0, view.turns.indexOf(t) + 1).reverse().find((x) => x.outlineItem) || all[0];
}
function readTurn() {
  if (!view?.turns.length) return null;
  const top = feed().getBoundingClientRect().top + 8;
  let active = pinned && view.turns.find((t) => t.sec === pinned); // the one you jumped to, even if the turns below are short
  if (!active) {
    if (nearBottom()) active = view.turns[view.turns.length - 1]; // the last turn may be too short to reach the top
    else { // the last turn whose top is above that line: turns are in page order, so a binary search
      let lo = 0, hi = view.turns.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (view.turns[mid].sec.getBoundingClientRect().top <= top + 40) { active = view.turns[mid]; lo = mid + 1; } else hi = mid - 1;
      }
    }
  }
  return active || view.turns[0];
}
function markActiveTurn() {
  if (!view) return;
  const active = activeTurn();
  const was = $('outline').querySelector('.ol-item.active');
  if (was !== active?.outlineItem) { was?.classList.remove('active'); active?.outlineItem.classList.add('active'); }
  if (active && active.outlineItem !== was) revealInRail(active.outlineItem);
}
// ⌥↑ / ⌥↓: the anchor before or after the turn you are reading (the first or last stays put). Counted from
// that turn, not its anchor: from a turn Claude started above the first request, ⌥↓ goes to that request.
function stepAnchor(dir) {
  const t = readTurn();
  if (!t) return;
  const at = view.turns.indexOf(t);
  const next = dir > 0 ? view.turns.slice(at + 1).find((x) => x.outlineItem) : view.turns.slice(0, at).reverse().find((x) => x.outlineItem);
  if (!next) return;
  jumpToTurn(next.sec);
  markActiveTurn();
}
// Scrolls only the rail to show the item. scrollIntoView would also scroll every scrolling ancestor,
// and in Chrome it cuts short a smooth scroll still running in the feed.
function revealInRail(el) {
  const rail = $('rail');
  if (!el.offsetParent) return; // its pane is hidden
  if (el === $('outline').lastElementChild) return placeNewestAnchor();
  const r = el.getBoundingClientRect(), box = rail.getBoundingClientRect();
  const tabs = $('railtabs').getBoundingClientRect().bottom; // the sticky tabs cover the rail's top
  const foot = box.bottom - progress.height(); // and the progress list, when there is one, its foot
  if (r.top < tabs) rail.scrollTop -= tabs - r.top;
  else if (r.bottom > foot) rail.scrollTop += r.bottom - foot;
}
// The newest anchor rests a third of the way down the rail (below the tabs): a new one pushes the list up,
// never down. A short list stays at the top. The blank space below the last anchor is just what it needs
// to reach that spot, and you can still scroll down into it.
function placeNewestAnchor() {
  const rail = $('rail'), list = $('outline'), last = list.lastElementChild;
  if (!last?.offsetParent) return; // no anchors, or the pane is hidden
  const box = rail.getBoundingClientRect();
  const tabs = $('railtabs').getBoundingClientRect().bottom - box.top;
  const foot = progress.height(); // the progress list docked at the rail's foot: the anchors have the room above it
  const spot = tabs + (rail.clientHeight - foot - tabs) / 3;
  const top = last.getBoundingClientRect().top - box.top + rail.scrollTop; // in the rail's content
  // (what follows the list in the rail: its bottom padding, or the progress list, which sits on that padding)
  const pad = top > spot ? `${Math.max(0, rail.clientHeight - spot - last.offsetHeight - (foot || parseFloat(getComputedStyle(rail).paddingBottom) || 0))}px` : '';
  if (list.style.paddingBottom !== pad) list.style.paddingBottom = pad;
  rail.scrollTop = Math.max(0, top - spot);
  placeNewestAnchor.at = rail.scrollTop; // (where it put the rail: scrolled from there, it is yours)
}
function placeNewestAnchorSoon() { // a declaration: showRailTab calls it at startup, before this line runs
  placeNewestAnchorSoon.raf ||= requestAnimationFrame(() => { placeNewestAnchorSoon.raf = 0; placeNewestAnchor(); });
}
let scrollRaf = 0;
$('feed').addEventListener('scroll', () => {
  if (!scrollRaf) scrollRaf = requestAnimationFrame(() => { scrollRaf = 0; markActiveTurn(); });
});

// ---------------------------------------------------------------- streaming (live, not logged)

// What each session is streaming right now, kept whichever session is open (s.streams: thread key ->
// { block, text, gap, lastAt }), so a session opened mid-reply shows it so far and types on from there, at
// the pace its bursts come in.
function keepStream(d) {
  const s = sessions[d.sid];
  if (!s) return;
  const key = d.parent || '';
  if (d.op === 'start') (s.streams ??= {})[key] = { block: d.block, text: '', gap: 0, lastAt: 0 };
  else if (s.streams?.[key]?.block === d.block) {
    const st = s.streams[key];
    st.text += d.text;
    // Deltas that come in together (one network packet) are one burst; the gap is the one between bursts.
    const now = performance.now(), dt = now - st.lastAt;
    if (st.lastAt && dt > TYPE_SAME_BURST_MS) st.gap = st.gap ? st.gap * 0.7 + dt * 0.3 : dt;
    st.lastAt = now;
  }
}
// The event that ends a live block (as appendEvent / renderMsg end it) ends its kept stream too.
function dropStreams(s, e) {
  if (e.kind === 'closed' || e.kind === 'rewound' || e.kind === 'error' || (e.kind === 'state' && e.state === 'ended')) s.streams = null;
  else if (e.kind === 'user_text' || (e.kind === 'notify' && e.turn !== false) || (e.kind === 'msg' && e.msg.type === 'result')) delete s.streams[''];
  else if (e.kind === 'msg' && e.msg.type === 'assistant' && e.msg.message.content.some((b) => b.type === 'text' || b.type === 'thinking' || b.type === 'tool_use')) delete s.streams[e.msg.parent_tool_use_id || ''];
  else if (e.kind === 'msg' && e.msg.type === 'user' && Array.isArray(e.msg.message?.content)) { // an Agent's result: its subagent's stream ends
    for (const b of e.msg.message.content) if (b.type === 'tool_result') delete s.streams[b.tool_use_id];
  }
}
// The open session's kept streams, drawn as they are so far (renderFeed: the feed was just rebuilt).
function resumeLive(s) {
  for (const [key, st] of Object.entries(s.streams || {})) {
    const live = makeLive(key, st.block);
    if (!live) continue;
    live.text = st.text;
    live.shown = st.text.length; // typing goes on from here: what came while away is not typed out again
    if (st.text) drawLive(live, performance.now());
  }
}

// One live block per thread: '' is the main conversation, otherwise the Agent tool_use id.
// From a remote server the text arrives in bursts (a sentence at a time): it is typed out at an even
// pace instead, each burst spread over about the time until the next one, so it never falls behind.
function makeLive(key, block) {
  dropLive(key);
  settleBare(key);
  if (!key) materialize();
  const t = target(key || undefined);
  if (!t) return null;
  const el = block === 'thinking' ? thinkingBlock('') : h('div', 'md assistant live');
  if (block === 'thinking') el.classList.add('live');
  // Thinking goes in once it has text: without its summary it never gets any (the status line says Thinking…).
  else t.append(el);
  const live = { el, at: t, block, text: '', shown: 0, speed: 0, raf: 0, frameAt: 0, drawnAt: 0, cost: 0, final: null };
  view.live.set(key, live);
  return live;
}
function livePartial(d) {
  const key = d.parent || '';
  if (d.op === 'start') {
    const stick = following();
    if (!makeLive(key, d.block)) return;
    renderActivity();
    if (stick) scrollDown();
  } else if (d.op === 'delta') {
    const live = view.live.get(key);
    if (!live || live.block !== d.block) return;
    live.text += d.text;
    if (!live.el.isConnected) {
      if (!live.text.trim() || !live.at.isConnected) return; // (a redrawn feed: it ends here, as in typeFrame)
      const stick = following();
      live.at.append(live.el);
      if (stick) scrollDown();
    }
    const gap = sessions[d.sid]?.streams?.[key]?.gap; // (keepStream times the bursts)
    const over = gap ? Math.min(TYPE_MAX_MS, Math.max(TYPE_MIN_MS, gap)) : TYPE_FIRST_MS;
    live.speed = (live.text.length - live.shown) / over; // chars per ms
    typeOn(live);
  }
}
// a burst is spread over the gap until the next one (the first over TYPE_FIRST_MS), within these bounds
const TYPE_SAME_BURST_MS = 15, TYPE_FIRST_MS = 200, TYPE_MIN_MS = 40, TYPE_MAX_MS = 600;

function typeOn(live) {
  if (document.hidden || lessMotion.matches) live.shown = live.text.length; // no frames to animate in (or less motion asked for): all of it at once
  if (live.raf) return;
  live.frameAt = performance.now();
  live.raf = requestAnimationFrame((t) => typeFrame(live, t));
}
function typeFrame(live, t) {
  live.raf = 0;
  if (!live.el.isConnected) return; // the feed was redrawn
  const dt = Math.min(50, Math.max(0, t - live.frameAt));
  live.frameAt = t;
  live.shown = Math.min(live.text.length, live.shown + Math.max(1, live.speed * dt));
  const done = live.shown >= live.text.length;
  if (done && live.final) { // the finished message takes its place
    const stick = following();
    live.el.remove();
    live.final.style.display = '';
    if (stick) scrollDown();
    return;
  }
  // a long reply takes longer to draw: drawn less often, so typing never costs more than a third of the time
  if (done || t - live.drawnAt >= live.cost * 3) drawLive(live, t);
  if (!done) live.raf = requestAnimationFrame((t2) => typeFrame(live, t2));
}
function drawLive(live, t) {
  const t0 = performance.now();
  const stick = following();
  let n = Math.floor(live.shown);
  if (n < live.text.length && /[\uD800-\uDBFF]/.test(live.text[n - 1] || '')) n++; // never half a surrogate pair
  const rendered = markdown(live.text.slice(0, n));
  if (live.block === 'thinking') live.el.querySelector('.md').replaceWith(rendered);
  else live.el.replaceChildren(...rendered.childNodes); // (its nodes, not a copy of their markup: what watches them, the :::log dot's size, comes along)
  if (stick) scrollDown();
  live.drawnAt = t;
  live.cost = performance.now() - t0;
}
// The text block's final message `el` (already in place, after the live one) arrived. Text still being
// typed out finishes first, quickly (within TYPE_MAX_MS), and then `el` replaces it.
function finishLive(key, el, text) {
  const live = view.live.get(key);
  if (!live || live.block !== 'text' || live.shown >= text.length || document.hidden || !live.el.isConnected || !el.isConnected) return dropLive(key);
  view.live.delete(key); // the next block gets its own; this one ends by itself
  live.text = text;
  live.final = el;
  live.speed = Math.max(live.speed, (text.length - live.shown) / TYPE_MAX_MS);
  el.style.display = 'none';
  el.before(live.el);
  typeOn(live);
}

function dropLive(key) {
  const live = view?.live.get(key);
  if (live) {
    cancelAnimationFrame(live.raf);
    live.el.remove();
    view.live.delete(key);
  }
}
const dropAllLive = () => { for (const key of [...(view?.live.keys() || [])]) dropLive(key); };

// ---------------------------------------------------------------- approvals

// A pending question waits for your answer; anything else for your approval.
function waitingLabel() {
  const open = view?.sid === current ? [...view.approvals.values()].filter((b) => !b.classList.contains('settled')) : [];
  return open.length && open.every((b) => b.querySelector('.q')) ? 'Waiting for your answer' : 'Waiting for your approval';
}

function showApproval(e) {
  materialize();
  const box = h('div', 'approval');
  const decide = (allow, extra) => call('approve', { sid: e.sid, rid: e.rid, allow, ...extra });
  const btns = h('div', 'btns');
  const yes = h('button', 'primary', 'Allow');
  const always = h('button', null, 'Always allow');
  const no = h('button', null, 'Deny');
  yes.onclick = () => decide(true);
  always.onclick = () => decide(true, { always: true });
  no.onclick = () => decide(false);

  if (e.tool === 'AskUserQuestion' && Array.isArray(e.input?.questions)) {
    box.questions = e.input.questions;
    const many = e.input.questions.length > 1; // one question: the card's head already shows its header
    const readers = e.input.questions.map((q, qi) => {
      const qbox = h('div', 'q');
      if (q.header && many) qbox.append(h('span', 'chip', q.header));
      qbox.append(h('div', 'qtext', q.question));
      const opts = h('div', 'opts');
      for (const o of q.options || []) {
        const lab = h('label', 'opt');
        const inp = h('input');
        inp.type = q.multiSelect ? 'checkbox' : 'radio';
        inp.name = `${e.rid}-${qi}`; inp.value = o.label;
        const txt = h('span', 'opt-text');
        txt.append(h('span', 'opt-label', o.label));
        if (o.description) txt.append(h('span', 'desc', o.description));
        lab.append(inp, txt);
        opts.append(lab);
      }
      // Your own answer wraps and grows with what you type instead of scrolling sideways.
      const other = h('textarea', 'other');
      other.rows = 1;
      other.placeholder = 'Something else? Type your own answer';
      other.addEventListener('input', () => fitArea(other));
      other.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) { ev.preventDefault(); yes.click(); } });
      // A single choice is either an option or your own text, never both.
      if (!q.multiSelect) {
        other.addEventListener('input', () => { if (other.value.trim()) opts.querySelectorAll('input:checked').forEach((i) => (i.checked = false)); });
        opts.addEventListener('change', () => { other.value = ''; fitArea(other); });
      }
      qbox.append(opts, other);
      box.append(qbox);
      return () => {
        const picked = [...opts.querySelectorAll('input:checked')].map((i) => i.value);
        if (other.value.trim()) picked.push(other.value.trim());
        return picked.length ? picked.join(', ') : null;
      };
    });
    yes.textContent = 'Submit';
    no.textContent = 'Skip';
    yes.onclick = () => {
      const answers = {};
      for (const [i, read] of readers.entries()) {
        const a = read();
        if (a == null) return tell('Please answer: ' + e.input.questions[i].question);
        answers[e.input.questions[i].question] = a;
      }
      decide(true, { answers });
    };
    btns.append(no, yes); // right-aligned: the quiet Skip, then Submit
  } else {
    box.append(h('div', 'ask', e.title || `Allow ${e.tool}?`));
    if (e.description) box.append(h('div', 'muted', e.description));
    btns.append(yes);
    if (e.canAlways) btns.append(always);
    btns.append(no);
  }
  box.append(btns);
  view.approvals.set(e.rid, box);
  view.unsettled++;
  if (e.sid === current) renderActivity(); // "answer" or "approval"

  const api = e.toolUseId && view.tools.get(e.toolUseId);
  if (api) {
    api.setApproval(box);
    // A subagent's card is inside its Agent card (closed, in a folded group): every card around it opens.
    for (let p = api.card.parentElement?.closest('.tool'); p; p = p.parentElement?.closest('.tool')) view.tools.get(p.dataset.id)?.expand();
    const g = groupOf(api.card);
    if (g) refreshGroup(g);
  } else { // no card to attach to: show it on its own
    const card = h('div', 'tool asking');
    const head = e.tool === 'AskUserQuestion' ? (e.input?.questions || []).map((q) => q.header || q.question).join(' · ') : e.tool;
    card.append(h('div', 'tool-head', head), box);
    putText(card);
  }
}

// A textarea as tall as its text.
function fitArea(ta) {
  ta.style.height = 'auto';
  ta.style.height = ta.scrollHeight + ta.offsetHeight - ta.clientHeight + 'px';
}

// An answered question stays as you left it: the picked options stay selected, your own text stays
// (read-only). The selection is rebuilt from the answers, so a replayed history shows it too.
function showAnswers(box, questions, answers) {
  box.querySelectorAll('.q').forEach((qbox, qi) => {
    let rest = String(answers[questions[qi]?.question] ?? '');
    const has = (label) => (', ' + rest + ', ').includes(', ' + label + ', ');
    for (const inp of qbox.querySelectorAll('.opt input')) {
      inp.checked = !!inp.value && has(inp.value);
      if (inp.checked) rest = (', ' + rest + ', ').replace(', ' + inp.value + ', ', ', ').slice(2, -2);
    }
    const other = qbox.querySelector('.other');
    if (other) other.value = rest.trim();
  });
  box.querySelectorAll('input, textarea').forEach((i) => (i.disabled = true));
  box.querySelectorAll('.other').forEach(fitArea);
}

function finishApproval(e) {
  const box = view.approvals.get(e.rid);
  if (!box) return;
  const card = box.closest('.tool');
  if (e.answers && box.querySelector('.q')) {
    showAnswers(box, box.questions || [], e.answers);
    box.querySelector('.btns')?.remove();
    // Answered, it can fold away to its one-line head (never before: an open question must stay visible).
    if (card) {
      card.classList.add('answered');
      const done = h('span', 'ask-done', e.by === 'away' ? '✓ answered for you' : e.by === 'agent' ? '✓ answered by the away agent' : '✓ answered');
      if (e.quote) done.title = e.by === 'agent' ? e.quote : `Your words: “${e.quote}”`;
      card.querySelector('.tool-head')?.append(done);
      card.querySelector('.tool-head')?.addEventListener('click', () => card.classList.toggle('folded'));
    }
  } else if (box.querySelector('.q') && !e.allow) {
    // Not answered (Skip, or no answer in time): the questions stay, greyed, with what became of them; replaced by
    // the verdict alone, what Claude had asked was gone from the page.
    for (const el of box.querySelectorAll('input, textarea, button')) el.disabled = true;
    box.querySelector('.btns')?.remove();
    box.classList.add('unanswered');
    const verdict = e.cancelled ? '✗ cancelled' : e.by === 'away' ? '✗ not answered in time' : e.by === 'agent' ? '✗ declined by the away agent' : '✗ skipped';
    if (card) { // (it folds as an answered one does)
      card.classList.add('answered');
      const done = h('span', 'ask-done skipped', verdict);
      if (e.quote) done.title = e.quote;
      card.querySelector('.tool-head')?.append(done);
      card.querySelector('.tool-head')?.addEventListener('click', () => card.classList.toggle('folded'));
    } else box.append(meta(verdict, 'warn'));
  } else {
    // (cancelled: nobody answered it, the turn was stopped or the session ended)
    const verdict = e.cancelled ? '✗ cancelled' : e.by === 'away' ? (!e.allow ? '✗ not allowed: no answer in time' : e.answers ? '✓ answered for you' : '✓ approved for you')
      : e.by === 'agent' ? (!e.allow ? '✗ denied by the away agent' : e.answers ? '✓ answered by the away agent' : '✓ approved by the away agent')
      : !e.allow ? '✗ denied' : e.answers ? '✓ answered' : e.always ? '✓ always allowed' : '✓ allowed';
    const v = meta(verdict, e.allow ? 'ok' : 'warn');
    if (e.quote) v.title = e.by === 'agent' ? e.quote : `Your words: “${e.quote}”`;
    box.replaceChildren(v);
  }
  if (!box.classList.contains('settled')) view.unsettled--;
  box.classList.add('settled');
  card?.classList.remove('asking');
  const g = card && groupOf(card);
  if (g) refreshGroup(g);
  // (the button pressed went with its box: the keys go back to the input, not to the page)
  if (document.activeElement === document.body && !$('modal') && !input.disabled && view.sid === current) input.focus({ preventScroll: true });
}

// ---------------------------------------------------------------- new session / history

// `dialog`: the one it was picked in (Past sessions), closed once it is reopened if it is still open.
async function reopen(source, dialog = null) {
  const { engine = 'claude', claudeSessionId, cwd, title, color } = source;
  let confirmStopped = false;
  if (engine === 'codex' && source.fromUi === false) {
    confirmStopped = await ask('Stop the original Codex client before continuing this conversation here. A new branch can be used instead.', { ok: 'Original client has stopped' });
    if (!confirmStopped) return;
  }
  wantNonce = nonce(); wantFrom = current;
  const r = await call('resume', { engine, nativeSessionId: nativeId(source), claudeSessionId, cwd, title, color, confirmStopped, nonce: wantNonce }); // a reattached session keeps its /color
  if (r?.existing) { wantNonce = null; select(r.sid); }
  if (r && dialog?.isConnected) closeModal();
  return r;
}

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
  for (const name of ['claude', 'codex']) { const o = h('option', null, name === 'claude' ? 'Claude' : 'Codex'); o.value = name; engine.append(o); }
  engine.value = sessions[current]?.engine || 'claude';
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
    const open = new Set(Object.values(sessions).filter(s => alive(s) && nativeId(s)).map(identity));
    const past = list.filter(x => !open.has(identity(x)) && !(x.openAs && (!sessions[x.openAs] || alive(sessions[x.openAs]))));
    let shown = 0;
    for (const x of past) {
      if (q && !`${x.title} ${x.cwd}`.toLowerCase().includes(q)) continue;
      shown++;
      const row = h('div', 'hrow');
      const t = h('div', 't', x.title);
      const src = x.source === 'terminal' ? 'terminal' : x.fromUi ? 'this UI' : x.source;
      if (src) t.prepend(h('span', 'tag', src));
      row.append(t, h('div', 'm', [dir ? null : x.cwd || '(unknown directory)', x.gitBranch, ago(x.lastModified)].filter(Boolean).join(' · ')));
      row.onclick = () => {
        if (x.engine === 'codex') {
          const sid = `past-codex-${x.nativeSessionId}`;
          sessions[sid] = { ...x, state: 'ended', closed: true, dormant: true, events: [{ kind: 'created' }, { kind: 'closed' }] };
          closeModal(); select(sid);
        } else reopen(x, box);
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

// ---------------------------------------------------------------- full pages (not tied to a session)

// What shows in place of the conversation: 'usage' (plan usage), 'skills' (UI Skills), 'styles' (Output
// style), 'plugins' (Plugins), or none of them (null: the conversation). A page closes the btw window, which is the conversation's.
function showPage(name) {
  if (name) closeBtw();
  const usage = name === 'usage';
  if (!usage) { redrawUsagePage = null; redrawCodexUsage = null; stopUsageWait(); }
  brandLogo.hold('sync', usage && usageSyncing && $('usageAccount').hidden);
  document.querySelector('main').classList.toggle('usage-mode', usage);
  $('usageView').hidden = !usage;
  $('usageBtn').classList.toggle('on', usage);
  if (name !== 'skills') skillsPage.hide();
  if (name !== 'styles') stylesPage.hide();
  if (name !== 'plugins') pluginsPage.hide();
  if (name === 'skills') skillsPage.show();
  if (name === 'styles') stylesPage.show();
  if (name === 'plugins') pluginsPage.show();
}

let usagePos = { five: 0, cycle: 0, week: 0, month: 0, tok: 0, peek: 'week' }; // how far back each card is paged with its ‹ › (0: the latest); Daily peek's view
let redrawCodexUsage = null;
// While the usage page has nothing to draw, the logo turns, large, in its middle, and the sidebar's with it.
let usageWait = null;
function stopUsageWait() {
  usageWait?.hold('loading', false);
  usageWait = null;
  brandLogo.hold('usage', false);
}
function startUsageWait() {
  const box = h('div', 'usage-wait');
  stopUsageWait();
  usageWait = new LogoMotion(box, 'usage-wait');
  usageWait.hold('loading', true);
  brandLogo.hold('usage', true);
  $('usageBody').replaceChildren(box);
  return usageWait;
}
// `quiet` (opened by itself, on a fresh page): no alert, and nothing asked until the server is connected.
async function showUsagePage({ quiet = false, provider = usageProvider } = {}) {
  usagePageProvider = provider;
  const codex = provider === 'codex';
  for (const button of $('usageProvider').querySelectorAll('button')) {
    const selected = button.dataset.engine === provider;
    button.classList.toggle('active', selected);
    button.setAttribute('aria-pressed', String(selected));
  }
  $('usageTitle').textContent = codex ? 'Codex Usage Analysis' : 'Usage Analysis';
  $('usageAccount').hidden = !codex;
  $('usageSync').hidden = codex;
  redrawUsagePage = redrawCodexUsage = null;
  stopUsageWait();
  showPage('usage');
  usagePos = { five: 0, cycle: 0, week: 0, month: 0, tok: 0, peek: usagePos.peek }; // (the view stays as it was left)
  if (codex) {
    const wait = startUsageWait();
    let result;
    const draw = () => {
      if (result === undefined) return;
      const bucket = codexLimits?.rateLimitsByLimitId?.codex || codexLimits?.rateLimits;
      const live = { t: Date.now() };
      for (const window of [bucket?.primary, bucket?.secondary]) {
        if (!Number.isFinite(window?.usedPercent)) continue;
        const key = { 300: 'five', 10080: 'week' }[window.windowDurationMins];
        if (key) live[key] = { pct: window.usedPercent, resets: Number.isFinite(window.resetsAt) ? window.resetsAt * 1000 : null };
      }
      $('usageBody').replaceChildren(usagePage([], { codex: result || {}, live, cost: result?.cost, pos: usagePos }));
    };
    redrawCodexUsage = draw;
    loadCodexLimits();
    const usage = await call('codexTokenUsage', {}, { quiet });
    if (redrawCodexUsage !== draw) return;
    stopUsageWait();
    await wait.settled();
    if (redrawCodexUsage !== draw) return;
    result = usage ?? null;
    draw();
    return;
  }
  // At once, what this browser drew last time for this server; then what the client has on file (as of
  // its last round of the account's machines, so close to now); then the fresh samples, and after them
  // the fresh cost (one round of the machines at a time), each drawn over the one before: nothing older
  // ever replaces something fresher. (All the client keeps, for good: the cards page back through it; a daemon
  // answering itself has its last 14 days.) What the
  // work cost comes again as the level moves; a server from before the command draws the week bare.
  const kept = keptUsage();
  let samples = kept?.samples || null, forecast = kept?.forecast || null, cost = kept?.cost || null;
  let fresh = false, costFresh = false, costAt = 0;
  // Nothing to draw yet: the logo turns until there is. What comes mid-turn is drawn as the turn ends (the
  // latest by then): the logo never stops half way.
  let wait = samples ? null : startUsageWait(), ending = false;
  const paint = () => $('usageBody').replaceChildren(usagePage(samples, { forecast, live: lastLimits, cost, interval: appSettings?.usageInterval || 30, pos: usagePos }));
  const draw = () => {
    if (!samples) return;
    if (!wait) return paint();
    if (ending) return;
    ending = true;
    if (usageWait === wait) stopUsageWait();
    wait.settled().then(() => { wait = null; if (open()) paint(); });
  };
  const open = () => redrawUsagePage === redraw && !$('usageView').hidden; // (not closed, nor opened again, meanwhile)
  const priced = async () => {
    if (!fresh || Date.now() - costAt < 60 * 1000) return;
    costAt = Date.now();
    const out = await post('usageCost', { days: 35 }).catch(() => null);
    if (out?.data && open()) { cost = out.data; costFresh = true; keepUsage({ samples, forecast, cost }); draw(); }
  };
  const redraw = () => { draw(); priced(); };
  redrawUsagePage = redraw;
  draw();
  // (A client from before `cached` answers it only after its round: by then the fresh answer is in, and
  // its cost is not asked for twice at once.)
  call('usageHistory', { days: 35, all: true, cached: true }, { quiet: true }).then(async (s) => {
    if (fresh || !s?.length) return;
    const f = await call('usageForecast', { cached: true }, { quiet: true });
    if (open() && !fresh) { samples = s; forecast = f; draw(); }
    const c = fresh ? null : await post('usageCost', { days: 35, cached: true }).catch(() => null);
    if (open() && c?.data && !costFresh) { cost = c.data; draw(); }
  });
  const [s, f] = await Promise.all([call('usageHistory', { days: 35, all: true }, { quiet }), call('usageForecast', {}, { quiet: true })]);
  if (!open()) return;
  // Not connected yet (a fresh page): the page opens again once it is (see the connection's handler).
  if (!s) { redrawUsagePage = null; return; }
  samples = s; forecast = f; fresh = true;
  keepUsage({ samples, forecast, cost });
  redraw();
}
// The usage page as this browser drew it last, for the server it was on: drawn at once on opening. Its last
// 35 days only (the history grows for good, browser storage is small): the rest comes with the client's answer.
const USAGE_KEPT = 'iro-usage-page';
function keptUsage() {
  try { const k = JSON.parse(localStorage.getItem(USAGE_KEPT) || 'null'); return k?.server === serverId ? k : null; } catch { return null; }
}
function keepUsage({ samples, forecast, cost }) {
  const cut = Date.now() - 35 * 24 * 3600 * 1000;
  try { localStorage.setItem(USAGE_KEPT, JSON.stringify({ server: serverId, samples: samples?.filter((x) => x.t >= cut), forecast, cost: cost?.filter((r) => r[0] >= cut) })); } catch {}
}
$('usageBtn').onclick = () => (!$('usageView').hidden ? showPage(null) : !away?.on && showUsagePage()); // (dimmed while away: see showAwayView)
for (const button of $('usageProvider').querySelectorAll('button')) {
  button.onclick = () => {
    if (button.dataset.engine === usageProvider && button.dataset.engine === usagePageProvider) return;
    usageProvider = button.dataset.engine;
    localStorage.setItem(USAGE_PROVIDER_KEY, usageProvider);
    renderUsageCard();
    showUsagePage();
  };
}
$('usageAccount').onclick = () => codexControls.showAccount();
// The sync bar beside the page's title: the round of questions the client has out to the account's
// machines (their samples and costs read, the samples one missed copied to it), as far as the data of
// their answers has arrived, and in its tooltip who hasn't answered yet. `s`: null when no round is under
// way; the bar then fades.
function gotUsageSync(s) {
  const el = $('usageSync');
  el.classList.toggle('on', !!s);
  usageSyncing = !!s;
  brandLogo.hold('sync', usageSyncing && !el.hidden && !$('usageView').hidden); // (the logo turns while the bar is seen moving)
  el.title = s?.waiting.length ? `Waiting for ${s.waiting.join(', ')}` : '';
  if (!s) return;
  const top = h('span', 'uc-top');
  top.append(h('span', null, s.text + '…'), h('span', 'uc-pct', `${s.pct}%`));
  const bar = h('span', 'uc-bar');
  const fill = h('span', 'uc-fill');
  fill.style.width = `${s.pct}%`;
  bar.append(fill);
  el.replaceChildren(top, bar);
}
$('usageBack').onclick = () => showPage(null);
$('settingsBtn').onclick = async () => {
  if (!appSettings) await loadSettings();
  if (!appSettings) return tell('Not connected to the server right now.');
  // (the pages open from the Settings dialog, which goes)
  openSettings({
    openModal, call, openSkills: () => { closeModal(); showPage('skills'); }, openPlugins: () => { closeModal(); showPage('plugins'); }, openStyles: () => { closeModal(); showPage('styles'); },
    getSettings: () => appSettings, modes: MODES, efforts: EFFORTS.map(([v, label]) => [v, label]), models: loadModels,
    colors: Object.keys(SESSION_COLORS), setThemeColor, serverName: () => serverName,
    engine: sessions[current]?.engine, cwd: sessions[current]?.cwd || folders?.[0],
    sid: sessions[current]?.engine === 'codex' && alive(sessions[current]) ? current : undefined,
    openCodexAccount: cwd => codexControls.showAccount({ cwd }),
    refreshCodex: () => { codexControls.reset(); renderControls(); }, effortBars,
  });
};

// ---------------------------------------------------------------- modal + file viewer

// Image thumbnails (in a sent message, or attached in the composer): hovering shows a larger
// preview next to it, clicking opens it full size.
const isThumb = (el) => el?.tagName === 'IMG' && el.closest('.thumbs, .thumb, .ref');
let peek = null;
function hidePeek() { peek?.remove(); peek = null; }
document.addEventListener('mouseover', (ev) => {
  const img = isThumb(ev.target) ? ev.target : null;
  if (!img) return hidePeek();
  if (peek?.dataset.src === img.src) return;
  hidePeek();
  peek = h('div', 'img-peek');
  peek.dataset.src = img.src;
  const big = h('img');
  big.src = img.src;
  peek.append(big);
  document.body.append(peek);
  const place = () => { if (peek) placeNear(peek, img.getBoundingClientRect(), { gap: 8 }); }; // below the thumbnail, or above it when there is no room
  if (big.complete) place(); else big.onload = place;
});
document.addEventListener('scroll', hidePeek, true);
document.addEventListener('click', (ev) => {
  if (!isThumb(ev.target)) return;
  ev.stopPropagation();
  hidePeek();
  const body = openModal('Image');
  body.parentElement.classList.add('media-modal');
  body.classList.add('img-full');
  const img = h('img');
  img.src = ev.target.src;
  body.append(img);
}, true);


let onModalClose = null; // what closing the open dialog also does (e.g. stop a login it started)
let onModalLeave = null; // the open dialog's own way out (a fade), played before ✕, Esc or a click outside closes it: a promise
let leaving = null; // the dialog on its way out
let modalFrom = null; // where the keys were before the dialog: they go back there when it closes
function openModal(title) {
  closeModal();
  hideLayer();
  modalFrom = document.activeElement;
  const back = h('div', 'modal-back');
  back.id = 'modal';
  const m = h('div', 'modal');
  m.tabIndex = -1;
  // The keys go to the dialog (typed behind it, they went to the input: ↑ recalled history, Enter sent), unless
  // whoever opened it puts them in a field of its own. Its lists of rows (Past sessions, /model) take ↑ ↓ and Enter.
  queueMicrotask(() => { if (back.isConnected && !back.contains(document.activeElement)) m.focus({ preventScroll: true }); });
  back.addEventListener('keydown', (ev) => {
    if (imeKey(ev) || ev.defaultPrevented) return;
    const rows = [...m.querySelectorAll('.hrow')].filter((r) => r.offsetParent);
    if (!rows.length) return;
    const at = rows.indexOf(document.activeElement);
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault();
      const next = rows[Math.max(0, Math.min(rows.length - 1, at < 0 ? (ev.key === 'ArrowDown' ? 0 : rows.length - 1) : at + (ev.key === 'ArrowDown' ? 1 : -1)))];
      next.tabIndex = -1;
      next.focus();
      next.scrollIntoView({ block: 'nearest' });
    } else if (ev.key === 'Enter' && at >= 0) { ev.preventDefault(); rows[at].click(); }
  });
  const head = h('div', 'modal-head');
  const x = h('button', null, '✕');
  x.onclick = leaveModal;
  const t = h('span', 'modal-title', title);
  t.title = title; // (a long path is cut short)
  head.append(t, x);
  const body = h('div', 'modal-body');
  m.append(head, body);
  back.append(m);
  // A click on the backdrop closes it, if the press started there too: not text selected in the dialog
  // and let go over the backdrop.
  let pressed = false;
  back.onmousedown = (ev) => { pressed = ev.target === back; };
  back.onclick = (ev) => { if (ev.target === back && pressed) leaveModal(); };
  document.body.append(back);
  return body;
}
function closeModal() {
  if (!$('modal')) return;
  const then = onModalClose;
  onModalClose = null;
  onModalLeave = null;
  leaving = null;
  then?.();
  $('modal').remove();
  const from = modalFrom;
  modalFrom = null;
  // (a field the keys were in: btw's follow-up, a shell, a page's editor; a link or button in the conversation gives them to the input, as before)
  const field = from?.isConnected && !from.disabled && from.offsetParent && (from.matches('input, textarea, [contenteditable]:not([contenteditable="false"])') || from.closest('#shell, #btw'));
  if (field) from.focus({ preventScroll: true }); else $('input').focus();
}
// Closes the dialog the way its user does: after its way out, if it has one (closed at once otherwise).
function leaveModal() {
  const back = $('modal');
  if (!back || leaving === back) return;
  const go = onModalLeave;
  if (!go) return closeModal();
  leaving = back;
  Promise.resolve().then(go).catch(() => {}).then(() => { if ($('modal') === back) closeModal(); });
}
initDiagrams(openModal); // mermaid diagrams: pan, zoom, source, a larger view
const widgets = createWidgets({ post, openModal, leaveModal, onClose: (fn) => { onModalClose = fn; }, onLeave: (fn) => { onModalLeave = fn; }, connected: () => connected }); // the plugins' tiles above the Usage card

// Paths Claude references: click copies the absolute path on the server (relative paths are taken
// from the session directory); ⌘/Ctrl/Shift-click opens it: text in the file viewer (at the lines the
// reference names, if any), images and videos in a dialog of their own (ui/resources.js).
function absPath(p) {
  const cwd = sessions[current]?.cwd || remoteHome || '/';
  let full = p;
  if (p === '~' || p.startsWith('~/')) full = (remoteHome || '~') + p.slice(1);
  else if (!p.startsWith('/')) full = `${cwd}/${p}`;
  const out = [];
  for (const seg of full.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') out.pop(); else out.push(seg);
  }
  return (full.startsWith('/') ? '/' : '') + out.join('/');
}

async function copyPathRef(el) {
  const abs = absPath(el.dataset.path);
  const text = abs + (el.dataset.line ? `:${el.dataset.line}${el.dataset.lineEnd ? `-${el.dataset.lineEnd}` : ''}` : '');
  if (!await copyText(text, el, `Copied ${text}`)) return;
  const st = await call('stat', { sid: current, path: abs }, { quiet: true });
  if (st && !st.exists) toast(`Copied, but ${abs} does not exist on the server`, el);
}

// A folder doesn't open: once known to be one, its reference only copies its path.
async function openPathRef(el) {
  if (el.classList.contains('path-dir')) return;
  const st = await call('stat', { sid: current, path: absPath(el.dataset.path) });
  if (!st) return;
  if (!st.exists) return toast(`Not found on the server: ${st.path}`, el);
  if (st.dir) return markDir(el);
  const from = Number(el.dataset.line);
  resources.open(st.path, st, { lines: from ? { from, to: Number(el.dataset.lineEnd) || from } : null, anchor: el });
}
function markDir(el) {
  el.classList.add('path-dir');
  el.title = 'A folder · click: copy the absolute path';
}
// A reference is looked up the first time the pointer rests on it, so a folder never shows as openable.
document.addEventListener('mouseover', async (ev) => {
  const ref = ev.target.closest?.('.path-ref');
  if (!ref?.dataset.path || ref.dataset.checked) return;
  ref.dataset.checked = '1';
  if (/\/$/.test(ref.dataset.path)) return markDir(ref);
  const st = await call('stat', { sid: current, path: absPath(ref.dataset.path) }, { quiet: true });
  if (st?.dir) markDir(ref);
});

const resources = createResources({ call, post, openModal: (t) => openModal(t), closeModal, label: (p) => relPath(p, sessions[current]?.cwd), showText, toast, token: () => TOKEN });

// A text file ({ path, size, text, binary, truncated }) in the dialog opened for it.
// `lines` ({ from, to }, from a reference like a.py:12-40): the viewer opens at them, marked in the gutter.
function showText(body, r, lines) {
  body.innerHTML = '';
  body.parentElement.querySelector('.modal-title').title = r.path;
  if (r.binary) return body.append(meta(`Binary file, ${fmtK(r.size)} bytes`));
  if (r.truncated) body.append(meta(`Showing the first 1 MB of ${fmtK(r.size)} bytes`, 'warn'));
  const html = r.text.length < 300000 ? highlight(r.text, langOf(r.path)) : esc(r.text);
  const n = r.text.split('\n').length;
  const wrap = h('div', 'fileview');
  const nums = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i).join('\n');
  const gutter = h('pre', 'gutter');
  const to = Math.min(lines?.to, n);
  const mark = lines?.from <= n ? h('span', 'lines', nums(lines.from, to)) : null; // (a block: it breaks the line before and after itself)
  if (mark) gutter.append(nums(1, lines.from - 1), mark, nums(to + 1, n));
  else gutter.textContent = nums(1, n);
  const pre = h('pre', 'src');
  pre.innerHTML = `<code class="hljs">${html}</code>`;
  wrap.append(gutter, pre);
  body.append(wrap);
  // (the first of them two fifths of the way down the viewer)
  if (mark) body.scrollTop = mark.getBoundingClientRect().top - body.getBoundingClientRect().top - 0.4 * body.clientHeight;
}

// On macOS, Control-click arrives as a context-menu click.
document.addEventListener('contextmenu', (ev) => {
  const ref = ev.target.closest('.path-ref, .file-link');
  if (ref?.dataset.path && ev.ctrlKey) { ev.preventDefault(); openPathRef(ref); }
});

// ---------------------------------------------------------------- right-click in the conversation
// The menu is for what is under the pointer: the selection (when the click is on it), then a file path, a link,
// a code block or a tool's output, your message, a reply. Anything else, Shift+right-click, and the text fields
// keep the browser's own menu.
const isMac = /Mac/.test(navigator.platform);
// The selection in the conversation, if the point (x, y) is on it: { text, code (all of it in one code block) }.
function feedSelection(x, y) {
  const sel = getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const feed = $('feed'), r = sel.getRangeAt(0);
  if (!feed.contains(r.commonAncestorContainer)) return null;
  if (x != null && ![...r.getClientRects()].some((b) => x >= b.left - 2 && x <= b.right + 2 && y >= b.top - 2 && y <= b.bottom + 2)) return null;
  const text = String(sel);
  if (!text.trim()) return null;
  const at = r.commonAncestorContainer.nodeType === 1 ? r.commonAncestorContainer : r.commonAncestorContainer.parentElement;
  return { text, code: !!at?.closest('pre') };
}
// A reply's text without the UI's block markers (:::reply, :::log, :::ask[1], :::).
const withoutMarkers = (md) => md.split('\n').filter((l) => !/^\s*:::(\w+(\[\d+\])?)?\s*$/.test(l)).join('\n').replace(/\n{3,}/g, '\n\n').trim();
const codeOf = (block) => (block.querySelector('code') || block).textContent.replace(/\n$/, '');
function feedMenu(t, x, y) {
  const copyKey = isMac ? '⌘C' : 'Ctrl+C';
  const picked = feedSelection(x, y);
  if (picked) return [
    { label: 'Quote', key: '>', run: () => addQuote(picked.text, picked.code) },
    { label: 'Ask aside (btw)…', run: () => askAside(picked.text, picked.code) },
    { label: 'Copy', key: copyKey, run: () => copyText(picked.text, t) },
  ];
  const ref = t.closest('.path-ref, .file-link');
  if (ref?.dataset.path) return [
    { label: 'Open', key: isMac ? '⌘-click' : 'Ctrl+click', run: () => openPathRef(ref) },
    { label: 'Copy path', key: 'click', run: () => copyPathRef(ref) },
  ];
  const link = t.closest('a[href]');
  if (link && /^https?:/.test(link.href)) return [
    { label: 'Open link', run: () => window.open(link.href, '_blank', 'noopener') },
    { label: 'Copy link', run: () => copyText(link.href, link, 'Link copied') },
  ];
  const code = t.closest('.codeblock, pre');
  if (code && !t.closest('.turn-q')) return [
    { label: 'Quote code block', run: () => addQuote(codeOf(code), true) },
    { label: 'Copy code', run: () => copyText(codeOf(code), code) },
  ];
  const q = t.closest('.turn-q');
  if (q?.request) {
    const { e, turn } = q.request;
    return [
      { label: 'Copy message', run: () => copyText(e.text.replaceAll(OBJ, ''), q) },
      ...(e.sid ? ['sep', ...turnItems(e, turn)] : []),
    ];
  }
  const md = t.closest('.md.assistant');
  if (md) {
    const block = t.closest('p, li, blockquote, h1, h2, h3, h4, h5, h6, td, th, .math-block');
    const para = block && md.contains(block) && block.innerText.trim();
    return [
      ...(para ? [{ label: 'Quote paragraph', run: () => addQuote(para) }] : []),
      { label: 'Copy reply as Markdown', run: () => copyText(mdSource.has(md) ? withoutMarkers(mdSource.get(md)) : md.innerText, md) },
    ];
  }
  return null;
}
$('feed').addEventListener('contextmenu', (ev) => {
  if (ev.shiftKey || ev.defaultPrevented) return;
  const t = ev.target;
  if (t.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return;
  if (ev.ctrlKey && t.closest('.path-ref, .file-link')) return; // (Control-click on a path opens it: above)
  const items = feedMenu(t, ev.clientX, ev.clientY);
  if (!items) return;
  ev.preventDefault();
  contextMenu(items, pointer(ev));
});
// > with text selected in the conversation quotes it (outside the text fields, where it types).
document.addEventListener('keydown', (ev) => {
  if (ev.key !== '>' || ev.ctrlKey || ev.altKey || ev.metaKey || imeKey(ev) || ev.defaultPrevented || inShell(ev)) return;
  const t = ev.target;
  if (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || $('modal')) return;
  const picked = feedSelection();
  if (!picked) return;
  ev.preventDefault();
  addQuote(picked.text, picked.code);
});
// Ask aside (btw) on a selection: a side question with the selection quoted in its box, for you to ask about.
function askAside(text, code) {
  const s = sessions[current];
  if (!s || s.draft || !nativeId(s)) return void tell('/btw needs a conversation to ask about: send a message first');
  openBtwCard({});
  const f = btw.els.follow;
  f.value = quoteBlock({ quote: text.replace(/\s+$/, ''), code }) + '\n\n';
  fitArea(f);
  f.focus();
  f.setSelectionRange(f.value.length, f.value.length);
}

// A code block's Copy button says how the copy went for a moment: { label (its own), timer }.
const copyFlash = new WeakMap();
document.addEventListener('click', async (ev) => {
  const ref = ev.target.closest('.path-ref, .file-link');
  if (ref?.dataset.path) {
    ev.preventDefault();
    return ev.metaKey || ev.ctrlKey || ev.shiftKey ? openPathRef(ref) : copyPathRef(ref);
  }
  const code = ev.target.closest('code.code-copy');
  if (code) {
    const text = code.textContent.trim();
    return copyText(text, code, `Copied ${text}`);
  }
  const btn = ev.target.closest('.codeblock .copy');
  if (btn) {
    const f = copyFlash.get(btn) || { label: btn.innerHTML }; // clicked again before it went back: still its own label
    copyFlash.set(btn, f);
    btn.textContent = await copyText(btn.closest('.codeblock').querySelector('code').textContent) ? 'Copied' : 'Failed';
    clearTimeout(f.timer);
    f.timer = setTimeout(() => { btn.innerHTML = f.label; copyFlash.delete(btn); }, 1200);
    return;
  }
  // A log in a reply opens and closes from its dot (style.css: .md-log-dot), if it has more than its first line.
  const log = ev.target.closest('.turn-body > .md > .md-log > .md-log-dot')?.parentElement;
  if (log && (log.classList.contains('more') || log.classList.contains('open'))) toggleLog(log);
});

// ---------------------------------------------------------------- slash commands handled here
// Commands the terminal shows as panels, or that the SDK can't run, open a dialog in the page.

const LOCAL_COMMANDS = {
  help: { desc: 'List commands and shortcuts', run: showHelp },
  keybindings: { desc: 'Change the keyboard shortcuts', run: showKeys },
  usage: { desc: 'Plan limits and this session’s usage', run: showUsage },
  cost: { desc: 'This session’s cost at API rates, with the plan limits', run: showUsage },
  context: { desc: 'What fills the context window', run: showContext },
  btw: { desc: 'Side question; doesn’t touch the conversation (no argument: list them)', hint: '<question>', run: askBtw },
  status: { desc: 'Session, account and MCP status', run: showStatus },
  login: { desc: 'Sign in on this server (or switch accounts)', run: () => sessions[current]?.engine === 'codex' ? codexControls.showAccount() : showLogin() },
  mcp: { desc: 'MCP servers and their state', run: () => showStatus('mcp') },
  model: { desc: 'Pick the model for this session', run: showModelPicker, when: (args) => !args },
  resume: { desc: 'Reopen a past session of this folder', run: () => openHistory(sessions[current]?.cwd) },
  // (archives the session, which stops its background work)
  clear: { desc: 'Start a fresh session in the same directory', run: clearSession, queue: true, stopsWork: true },
  // (its Claude process stops, and the background tasks and processes it started with it)
  detach: { desc: 'Detach this session: it stops, with its background tasks (reattach any time)', run: () => detachSession(true), queue: true, stopsWork: true },
  branch: { desc: 'Branch this conversation into a new session (this one stays as it is)', hint: '[name]', run: (args) => branchSession(args || undefined), queue: true },
  rename: { desc: 'Rename this session', hint: '<title>', run: (args) => renameCurrent(args || undefined) },
  color: { desc: 'Colour of this session (page accent)', hint: '<red|orange|yellow|green|blue|purple|pink|cyan|default>', run: setColor },
  suggest: {
    desc: 'Grey next-prompt suggestions on or off', hint: 'on|off',
    run: async (args) => {
      const r = await call('setSuggest', { on: args.trim().toLowerCase() !== 'off' });
      if (r) showOutput('Suggestions', `Next-prompt suggestions are now **${r.suggest ? 'on' : 'off'}**. ${sessions[current]?.engine === 'codex' ? 'In a Codex conversation they are Codex’s own prediction.' : 'They come from a small model that sees only the last exchange.'}`);
    },
  },
};

// The ones that change the session (`queue`) wait their turn like a message while it is in a turn or has
// messages queued: the server runs them then. One that stops the session's background work (`stopsWork`)
// asks before it is queued while any runs.
function localCommand(text) {
  const m = /^\/([\w:.-]+)\s*([\s\S]*)$/.exec(text.trim());
  if (sessions[current]?.engine === 'codex' && m?.[1] === 'skills') return () => { setInput('$' + m[2].trim()); input.focus(); updateCompletion(); };
  const c = m && LOCAL_COMMANDS[m[1]];
  if (!c || (c.when && !c.when(m[2].trim()))) return null;
  return async () => {
    const sid = current, s = sessions[sid];
    if (c.queue && alive(s)) {
      const queued = inTurn(s) || s.queue?.length;
      if (c.stopsWork && (s.act?.tasks?.length || s.act?.procs?.length)
        && queued && !await ask(null, { ok: `Queue /${m[1]}` })) return;
      const r = await post('queue', { sid, op: 'add', text: text.trim(), ifBusy: !queued });
      if (r.error) {
        tell(r.error);
        if (sessions[sid]) putBackInto(sid, text);
      }
      if (!r.data?.runNow || current !== sid) return;
    }
    return c.run(m[2].trim());
  };
}

// A queued /clear or /branch has run on the server. Where its session is open, what came of it opens:
// the fresh session that took what was queued behind a /clear (else a draft, as /clear gives), with
// what is typed in the input; the branch.
function queuedRan(d) {
  const s = sessions[d.sid];
  if (!s || current !== d.sid) return;
  if (d.op === 'branched') { if (sessions[d.to]) select(d.to); return; }
  const text = input.value, images = attachments, skills = selectedSkills;
  clearComposer();
  if (sessions[d.next]) select(d.next); else newDraft(s.cwd, s, s.title);
  putBack(text, images, undefined, skills);
}

async function showHelp() {
  const body = openModal('Commands and shortcuts');
  const cmds = await allCommands(current);
  // One line per row: a long command or description ends in … and shows whole on hover.
  const table = (rows) => {
    const t = h('table', 'help oneline');
    for (const [a, b] of rows) {
      const tr = h('tr');
      tr.append(h('td', 'mono', a), h('td', null, b));
      tr.title = b ? `${a} — ${b}` : a;
      t.append(tr);
    }
    return t;
  };
  body.append(table(cmds.map((c) => ['/' + c.name + (c.argumentHint ? ' ' + c.argumentHint : ''), c.description])), h('h4', null, 'Keys'), table([['Enter', 'Send'], ['Shift+Enter', 'New line'], ['Esc', 'Close a dialog'],
    ...ACTIONS.map((a) => [label(a.id), a.desc + (a.scope === 'global' ? '' : ` (${SCOPES[a.scope].toLowerCase()})`)]),
    ['/', 'Commands'], ['@', 'Files'], ['Paste', 'Attach an image']]));
  const edit = h('button', 'keys-edit', 'Change shortcuts…');
  edit.onclick = showKeys;
  body.append(edit);
}

// The keyboard shortcuts dialog (/keybindings): click a key, press the new one (Esc cancels).
// The choices stay in this browser (ui/keys.js).
let recording = null; // { id, btn, msg, draw } while a key is being recorded (draw: the dialog again, in place)
function showKeys() {
  const body = openModal('Keyboard shortcuts');
  const draw = () => {
    recording = null;
    body.replaceChildren();
    for (const [scope, title] of Object.entries(SCOPES)) {
      body.append(h('h4', null, scope === 'model' ? `${title} (${label('model.panel')})` : title));
      const t = h('table', 'help keys');
      for (const a of ACTIONS.filter((x) => x.scope === scope)) {
        const tr = h('tr');
        const btn = h('button', 'key-btn' + (isDefault(a.id) ? '' : ' changed'), label(a.id));
        btn.dataset.action = a.id;
        btn.title = 'Click, then press the new key';
        const msg = h('span', 'key-msg');
        btn.onclick = () => {
          if (recording) { recording.btn.classList.remove('rec'); recording.btn.textContent = label(recording.id); recording.msg.textContent = ''; }
          recording = { id: a.id, btn, msg, draw };
          btn.classList.add('rec');
          btn.textContent = 'Press a key…';
        };
        const reset = h('button', 'key-reset', 'Default');
        reset.title = `Back to ${keyLabel(a.key)}`;
        reset.classList.toggle('off', isDefault(a.id));
        reset.onclick = () => {
          const why = resetKey(a.id);
          if (why) msg.textContent = `${keyLabel(a.key)}: ${why}`; else draw();
        };
        const cell = h('td'), act = h('td', 'key-act');
        cell.append(btn, msg);
        act.append(reset);
        tr.append(h('td', null, a.desc), cell, act);
        t.append(tr);
      }
      body.append(t);
    }
    const foot = h('div', 'keys-foot');
    const all = h('button', null, 'Restore all defaults');
    all.disabled = ACTIONS.every((a) => isDefault(a.id));
    all.onclick = () => { resetAll(); draw(); };
    foot.append(h('span', 'muted', 'Enter, Shift+Enter and Esc are fixed. Shortcuts are saved in this browser.'), all);
    body.append(foot);
  };
  draw();
}
// While recording, the next key press is the shortcut: it goes nowhere else (on window, so it runs
// before the page's other key handlers).
window.addEventListener('keydown', (ev) => {
  if (!recording) return;
  if (!$('modal') || !document.contains(recording.btn)) { recording = null; return; }
  ev.preventDefault();
  ev.stopImmediatePropagation();
  const { id, btn, msg, draw } = recording;
  if (ev.key === 'Escape' && !ev.ctrlKey && !ev.altKey && !ev.metaKey && !ev.shiftKey) {
    recording = null; btn.classList.remove('rec'); btn.textContent = label(id); msg.textContent = '';
    return;
  }
  const key = comboOf(ev);
  if (!key) return; // a modifier on its own: wait for the key
  const why = problem(id, key);
  if (why) { msg.textContent = `${keyLabel(key)}: ${why}`; return; }
  setKey(id, key);
  draw();
}, true);

// The key hints in the buttons' tooltips follow the shortcuts.
function keyHints() {
  $('shellBtn').title = `Shell (${label('shell.toggle')})`;
  $('modelBtn').title = `Model and effort (${label('model.panel')})`;
  $('mode').title = `Permission mode (${label('mode.cycle')} to cycle)`;
  $('stop').title = `Interrupt (${label('turn.interrupt')})`;
}
keyHints();
onKeysChange(keyHints);

// Logging Claude Code in on the server from here (the daemon runs `claude auth login`): its sign-in page
// opens in this browser, and the code that page shows is pasted back here. On this machine the page can
// finish by itself instead, calling back to a local port.
let loginNeeded = false; // the server says Claude isn't logged in
let loginView = null;     // the open login dialog: { ended(d) }
// The cancel sent when a login dialog closed. A new login is asked for once the server has it: the other way
// round (Start again, the other kind of account, or closing and opening it at once), it would stop the new one.
let loginCancel = Promise.resolve();
function showLogin(useConsole = false) {
  const body = openModal('Log in to Claude');
  body.classList.add('login');
  const where = serverName === 'local' ? 'this machine' : serverName || 'the server';
  const steps = h('div', 'login-steps');
  const kind = h('div', 'muted small');
  const other = h('button', 'linkish', useConsole ? 'Use a Claude subscription instead' : 'Use an Anthropic Console account (API billing) instead');
  other.onclick = () => showLogin(!useConsole);
  kind.append(useConsole ? 'Anthropic Console account (API billing). ' : 'Claude subscription (Pro, Max, Team or Enterprise). ', other);
  const intro = h('p');
  intro.append(`Logs Claude Code in on ${where}, as `, h('code', null, 'claude auth login'), ` does there.${loginNeeded ? '' : ' It is logged in already: this replaces that login.'}`);
  body.append(intro, kind, steps);
  const me = loginView = { finished: false };
  const open = () => loginView === me && document.contains(body);
  onModalClose = () => { if (loginView === me) loginView = null; if (!me.finished) loginCancel = post('authCancel').catch(() => {}); };
  const fail = (error) => {
    if (!open()) return;
    const again = h('button', 'primary', 'Start again');
    again.onclick = () => showLogin(useConsole);
    steps.replaceChildren(h('div', 'login-err', error || 'The login did not finish.'), again);
  };
  me.ended = (d) => {
    if (!open() || me.finished) return;
    if (!d.ok) return fail(d.error);
    me.finished = true;
    closeModal();
    toast('Claude is logged in', $('conn'));
  };
  steps.append(meta('starting…'));
  loginCancel.then(() => post('authLogin', { console: useConsole })).then((r) => {
    if (!open()) return;
    if (r.error != null) return fail(r.error);
    const { link, local } = r.data;
    const here = serverName === 'local' && local; // the page calls back to this machine: no code to paste
    const a = h('a', 'login-open', 'Open the sign-in page ↗');
    a.href = here ? local : link;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    const inp = h('input', 'login-code');
    inp.placeholder = 'Code from the sign-in page';
    inp.spellcheck = false;
    inp.autocomplete = 'off';
    const go = h('button', 'primary', 'Log in');
    const err = h('div', 'login-err');
    const submit = async () => {
      if (!inp.value.trim()) return inp.focus();
      go.disabled = inp.disabled = true;
      err.textContent = '';
      go.textContent = 'Logging in…';
      const res = await post('authCode', { code: inp.value });
      if (res.error != null) return fail(res.error); // (it has ended)
      if (res.data?.ok) return me.ended({ ok: true });
      err.textContent = res.data?.error || 'That code was not accepted.'; // a malformed code: it waits for another
      go.disabled = inp.disabled = false;
      go.textContent = 'Log in';
      inp.select();
    };
    go.onclick = submit;
    inp.onkeydown = (ev) => { if (ev.key === 'Enter' && !imeKey(ev)) { ev.preventDefault(); submit(); } };
    const row = h('div', 'login-row');
    row.append(inp, go);
    steps.replaceChildren(
      h('div', 'login-step', '1. Sign in and approve on the page this opens:'), a,
      h('div', 'login-step', here ? '2. That finishes the login by itself. If the page shows a code instead, paste it here:' : '2. Then paste the code the page shows:'), row, err);
    a.focus();
  });
}
// The login ended (a code, the page calling back, or an error): every tab hears it.
function loginEnded(d) { loginView?.ended(d); }

// A dialog that shows "loading…" until the command's data is in, then draw(data). Without the data it closes
// (if it is still open: not a dialog opened meanwhile).
async function panelModal(title, type, draw) {
  // (each asks the running session: a draft or a detached one has none to ask, and the dialog only flashed open)
  if (!alive(sessions[current]) || sessions[current]?.draft) {
    if (type === 'usage') return showUsagePage(); // (the plan's usage needs no session)
    return void tell(`${title} needs a running session: send a message first`);
  }
  const body = openModal(title);
  body.append(meta('loading…'));
  const data = await call(type, { sid: current });
  if (data) body.replaceChildren(draw(data)); else if (body.isConnected) closeModal();
}
function showUsage() { if (sessions[current]?.engine === 'codex') return showUsagePage({ provider: 'codex' }); return panelModal('Usage', 'usage', (u) => usagePanel(u, { forecast: lastForecast?.week })); }
function showContext() { return panelModal('Context window', 'context', contextPanel); }
// The context meter under the composer opens the same panel as /context.
$('sb-ctx').onclick = () => { if (alive(sessions[current])) showContext(); };

// /btw: side threads on a fork of the session. The answer streams into a floating card with a
// follow-up box; the conversation is untouched. Past threads are listed under the "btw" tab.
let btw = null; // open card: { bid, sid, messages, streaming, early, els }
// What each thread is answering now (bid -> the text so far), its window open or not: the server keeps no
// deltas, so a window opened in the middle of an answer starts from what came here.
const btwTexts = new Map();
// The btw tab marks the thread whose window is open.
function markBtwRow() {
  for (const r of $('btwlist').querySelectorAll('.btw-item')) r.classList.toggle('active', !!btw?.bid && r.dataset.bid === btw.bid);
}
// Closing only hides the window: the thread stays under the btw tab (and keeps answering on the server).
function closeBtw() {
  document.getElementById('btw')?.remove();
  btw = null;
  markBtwRow();
}

// The window can be dragged by its head anywhere over the session (<main>: the conversation and the rail). Where it
// was put (px from main's corner) holds for the windows opened after it in this page; null: the stylesheet's place.
let btwAt = null;
function placeBtw(card) {
  if (!btwAt) { // (by the rail, as wide as it was dragged)
    const rail = $('rail');
    card.style.right = rail.offsetParent ? `${rail.offsetWidth + 20}px` : '';
    return;
  }
  const m = document.querySelector('main').getBoundingClientRect();
  card.style.left = `${m.left + Math.max(0, Math.min(btwAt.x, m.width - card.offsetWidth))}px`;
  card.style.top = `${m.top + Math.max(0, Math.min(btwAt.y, m.height - card.offsetHeight))}px`;
  card.style.right = 'auto';
}
window.addEventListener('resize', () => { const card = document.getElementById('btw'); if (card) placeBtw(card); });

function openBtwCard(thread) {
  document.getElementById('btw')?.remove();
  const card = h('div', 'btw');
  card.id = 'btw';
  const head = h('div', 'btw-head');
  const x = h('button', 'btw-close', '✕');
  x.title = 'Close (the thread stays under the btw tab)';
  x.onclick = closeBtw;
  const title = h('span', 'btw-q');
  head.append(h('span', 'btw-tag', 'BTW'), title, x);
  const body = h('div', 'btw-body');
  const follow = h('textarea', 'btw-input');
  follow.rows = 1;
  follow.placeholder = 'Follow up on the side…';
  follow.setAttribute('aria-label', 'Follow up');
  const send = h('button', 'primary btw-send');
  send.title = 'Send (Enter)';
  send.setAttribute('aria-label', 'Send');
  send.innerHTML = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 13V3M3.5 7.5L8 3l4.5 4.5"/></svg>';
  // (typed while the answer comes, it waits for it: Enter does nothing until then)
  const submit = () => {
    const text = follow.value.trim();
    if (text && btw && btw.streaming == null) { follow.value = ''; fitArea(follow); btwSend(text); }
    follow.focus();
  };
  follow.addEventListener('input', () => fitArea(follow)); // (a longer follow-up grows the box, as the composer does)
  send.onclick = submit;
  follow.addEventListener('keydown', (ev) => {
    ev.stopPropagation(); // keep Esc/Enter away from the main composer shortcuts
    if (ev.key === 'Escape') { closeBtw(); return; }
    if (ev.key === 'Enter' && !ev.shiftKey && !imeKey(ev)) { ev.preventDefault(); submit(); }
  });
  const pill = h('div', 'btw-pill');
  pill.append(follow, send);
  const foot = h('div', 'btw-foot');
  foot.append(pill);
  card.append(head, body, foot);
  document.body.append(card);
  placeBtw(card);
  let grab = null; // where in the window the pointer took it
  dragEdge(head, {
    cls: 'moving',
    skip: (ev) => ev.button !== 0 || !!ev.target.closest('button'),
    onMove(ev, start) {
      if (!grab) { const r = card.getBoundingClientRect(); grab = { x: start.clientX - r.left, y: start.clientY - r.top }; }
      const m = document.querySelector('main').getBoundingClientRect();
      btwAt = { x: ev.clientX - grab.x - m.left, y: ev.clientY - grab.y - m.top };
      placeBtw(card);
    },
    onEnd() {
      grab = null;
      // kept as the window shows it, so a later resize starts from where it is, not from beyond an edge
      if (btwAt) { const r = card.getBoundingClientRect(), m = document.querySelector('main').getBoundingClientRect(); btwAt = { x: r.left - m.left, y: r.top - m.top }; }
    },
  });
  btw = { bid: thread.bid || null, sid: current, messages: [...(thread.messages || [])], streaming: thread.busy ? btwTexts.get(thread.bid) || '' : null, early: [], els: { title, body, follow, send } };
  drawBtw();
  markBtwRow();
  follow.focus();
  if (thread.busy) recheckBtw();
}
// The window shows an answer coming that may have come (or failed) while nothing told this page: before the window
// was there to take it, or over a dropped connection (its end is not replayed). Asked again, a finished one shows as
// it is. One that failed has lost its question (the server drops it, and keeps no error): the question stays here
// with the failure under it, as a live one shows.
function recheckBtw() {
  const mine = btw;
  if (!mine?.bid || mine.streaming == null) return;
  call('btwList', btwWhom(mine.sid), { quiet: true }).then((list) => {
    const t = list?.find((x) => x.bid === mine.bid);
    if (btw !== mine || mine.streaming == null || !t || t.busy) return;
    if (t.messages.length < mine.messages.length || t.messages.at(-1)?.role === 'user') mine.error = 'The side conversation stopped before answering';
    else mine.messages = [...t.messages];
    mine.streaming = null;
    drawBtw();
  });
}

function drawBtw() {
  if (!btw) return;
  const { title, body, follow } = btw.els;
  title.textContent = title.title = `Side question · ${sessions[btw.sid]?.title || ''} · doesn't interrupt the session`;
  body.innerHTML = '';
  for (const m of btw.messages) {
    if (m.role === 'user') body.append(h('div', 'btw-user', m.text));
    else { const a = markdown(m.text); a.classList.add('btw-answer'); body.append(a); }
  }
  if (btw.streaming != null) {
    const a = btw.streaming ? markdown(btw.streaming) : meta('thinking…');
    a.classList.add('btw-answer', 'live');
    body.append(a);
  }
  if (btw.error) body.append(h('div', 'err', btw.error));
  btw.els.send.disabled = btw.streaming != null;
  body.scrollTop = body.scrollHeight;
}

// Only the answer that is streaming (the thread's earlier messages stay as they are).
function drawBtwLive() {
  const { body } = btw.els;
  const old = body.querySelector('.btw-answer.live');
  if (!old || btw.streaming == null) return drawBtw();
  const a = btw.streaming ? markdown(btw.streaming) : meta('thinking…');
  a.classList.add('btw-answer', 'live');
  const stick = body.scrollHeight - body.scrollTop - body.clientHeight < 40;
  old.replaceWith(a);
  if (stick) body.scrollTop = body.scrollHeight;
}

async function btwSend(text) {
  btw.messages.push({ role: 'user', text });
  btw.streaming = '';
  btw.error = null;
  if (btw.bid) btwTexts.delete(btw.bid); // (a new answer)
  drawBtw();
  const mine = btw;
  const r = await call('btw', { ...btwWhom(mine.sid), text, bid: mine.bid || undefined });
  if (!r) {
    // (the error is told) A first question that failed leaves no thread: no empty window either.
    if (!mine.bid && mine.messages.length === 1 && btw === mine) { closeBtw(); return; }
    mine.messages.pop(); mine.streaming = null; drawBtw();
    // (what was asked goes back into the box, unless something else is typed there by now)
    if (btw === mine && !mine.els.follow.value.trim()) { mine.els.follow.value = text; fitArea(mine.els.follow); }
    return;
  }
  mine.bid = r.bid;
  if (btw === mine) for (const d of mine.early.filter((x) => x.bid === r.bid)) btwCard(d);
  mine.early = [];
}

// Which session a btw request is about: its sid, and for a detached one the server may not hold (detached before
// the server started, or opened from Past sessions), its Claude session id and folder.
function btwWhom(sid) {
  const s = sessions[sid];
  return { sid, claudeSessionId: nativeId(s) || undefined, cwd: s?.cwd || undefined };
}

function askBtw(question) {
  if (!question) { showRailTab('btw'); return; }
  const s = sessions[current];
  if (!s || s.draft || !nativeId(s)) { tell('/btw needs a conversation to ask about: send a message first'); return; }
  openBtwCard({});
  btwSend(question);
}

function btwPartial(d) {
  if (d.op === 'btw') btwTexts.set(d.bid, (btwTexts.get(d.bid) || '') + d.text);
  else { btwTexts.delete(d.bid); refreshBtwList(); } // btw-done
  btwCard(d);
}
// The open window, for a part of an answer or its end.
function btwCard(d) {
  if (!btw) return;
  if (!btw.bid) { btw.early.push(d); return; } // reply to our request not in yet
  if (d.bid !== btw.bid) return;
  if (d.op === 'btw') {
    btw.streaming = btwTexts.get(d.bid) || '';
    // (only the answer being written is drawn again, and less often as it grows: it is rendered whole each time)
    const mine = btw;
    if (!mine.raf) mine.raf = requestAnimationFrame(function draw() {
      if (btw !== mine) return;
      if (performance.now() < (mine.next || 0)) { mine.raf = requestAnimationFrame(draw); return; }
      mine.raf = 0;
      const t0 = performance.now();
      drawBtwLive();
      mine.next = performance.now() + 4 * (performance.now() - t0);
    });
    return;
  }
  if (d.error) btw.error = d.error;
  else btw.messages.push({ role: 'assistant', text: d.text });
  btw.streaming = null;
  drawBtw();
  // Back to the follow-up box, unless you went on typing elsewhere (the main input) meanwhile.
  const f = document.activeElement;
  if (!f || f === document.body || f.closest('#btw')) btw.els.follow.focus();
}

// ---------------------------------------------------------------- btw list (right rail)

async function refreshBtwList() {
  const box = $('btwlist'), sid = current;
  if (!sid) { box.replaceChildren(meta('Open a session first.')); return; }
  if (sessions[sid]?.draft) { box.replaceChildren(h('div', 'side-empty', 'None yet. Side questions need a started session.')); return; }
  const threads = (await call('btwList', btwWhom(sid), { quiet: true })) || [];
  if (current !== sid) return; // another session was opened meanwhile: its own list is on its way
  box.innerHTML = '';
  if (!threads.length) box.append(h('div', 'side-empty', 'None yet.'));
  for (const t of threads) {
    // Only an entry: the question, one line of the answer; the window holds the conversation.
    const row = h('div', 'btw-item' + (btw?.bid === t.bid ? ' active' : ''));
    row.dataset.bid = t.bid;
    row.title = t.messages[0]?.text?.slice(0, 400) || ''; // (its question, cut short in the row)
    const n = t.messages.filter((m) => m.role === 'user').length;
    const top = h('div', 'bi-top');
    top.append(h('span', 'btw-tag', 'BTW'), h('span', 't', t.messages[0]?.text || '(empty)'));
    const answer = t.messages.find((m) => m.role === 'assistant')?.text || '';
    // (its first line of text: not a `:::reply`-style marker line)
    row.append(top, h('div', 'bi-sum', answer.replace(/[#*`>_]/g, '').split('\n').find((l) => l.trim() && !/^\s*:::/.test(l)) || (t.busy ? 'answering…' : '')),
      h('div', 'm', `${n} exchange${n > 1 ? 's' : ''} · ${ago(t.created)}${t.busy ? ' · answering…' : ''}`));
    row.onclick = () => openBtwCard(t);
    box.append(row);
  }
  box.append(h('div', 'side-hint', 'Start one with /btw in the message box.'));
}

function showStatus(only) {
  return panelModal(only === 'mcp' ? 'MCP servers' : 'Status', 'status', (st) => statusPanel(st, only));
}
function statusPanel(st, only) {
  const out = document.createDocumentFragment();
  if (only !== 'mcp') {
    const t = h('table', 'help');
    const acct = st.account || {};
    const rows = [
      ['Host', st.host], ['Directory', st.cwd], ['Model', st.model], ['Permission mode', MODES.find((m) => m[0] === st.mode)?.[1] || st.mode],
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

async function showModelPicker() {
  if (sessions[current]?.engine === 'codex') return openModelPanel();
  await loadModels();
  const body = openModal('Model');
  const s = sessions[current];
  body.append(meta(`current: ${shortModel(s?.stats?.model || s?.model) || 'default'}`));
  for (const m of modelList) {
    const row = h('div', 'hrow');
    row.append(h('div', 't', m.displayName || m.value), h('div', 'm', m.description || m.value));
    row.onclick = async () => { closeModal(); $('model').value = m.value; $('model').dispatchEvent(new Event('change')); };
    body.append(row);
  }
}

// The ⋯ menu of a turn. Branch copies the conversation up to the end of this turn (so it needs the
// turn to have an answer); Rewind goes back to just before its message.
function turnMenu(e, turn, at) {
  contextMenu(turnItems(e, turn), at, { align: 'end', gap: 4 });
}
const turnItems = (e, turn) => [
  { label: 'Branch from here', run: turn.lastUuid && (() => branchSession(undefined, turn.lastUuid)),
    title: turn.lastUuid ? 'New session with the conversation up to the end of this turn; this one stays as it is' : 'Available once this turn has an answer' },
  e.engine === 'codex' ? { label: 'Revert conversation to here',
    run: turn.lastUuid && (() => rewindTo({ ...e, turnId: turn.codexId || e.turnId })),
    title: 'Remove this turn and later turns from the conversation' }
  : { label: 'Rewind to here', run: () => rewindTo(e), hold: alive(sessions[current]), info: rewindPreview(e),
    title: 'Back to just before this message: undo Claude\'s file changes since, drop this and later turns (hold)' },
];

// What a rewind to before `e` would restore, shown while "Rewind to here" is held: which files go
// back (seen nowhere else). Asked once, when first wanted.
function rewindPreview(e) {
  const sid = current, s = sessions[sid];
  let p = null;
  return () => p ||= call('rewind', { sid, uuid: e.uuid, dryRun: true }, { quiet: true }).then((dry) => {
    if (!dry) return null;
    const n = dry.filesChanged?.length || 0;
    return n ? `Files restored (${n}${dry.insertions != null ? `, +${dry.insertions} −${dry.deletions}` : ''}):\n${dry.filesChanged.slice(0, 12).map((f) => '  ' + relPath(f, s.cwd)).join('\n')}${n > 12 ? `\n  … and ${n - 12} more` : ''}`
      : dry.canRewind === false && dry.error ? `Files can't be restored: ${dry.error}` : 'No file changes to undo.';
  });
}
// Rewind (the terminal's Esc Esc): back to just before the message `e` (held: hold.js); the message
// goes back into the input, as in the terminal.
async function rewindTo(e) {
  const sid = current, s = sessions[sid];
  if (!alive(s)) return tell('Reattach this session first (send a message or click Reattach), then rewind.');
  if (s.engine === 'codex' && !await ask('This removes this turn and later turns from the conversation. Files on disk will not be restored.', { ok: 'Revert conversation' })) return;
  const at = { sid, uuid: e.uuid, turnId: e.turnId, text: e.text, confirmConversationOnly: s.engine === 'codex' };
  const r = await call('rewind', at);
  if (!r) return;
  if (current === sid) { putBack(r.text, r.images, r.parts, r.skills); input.focus(); } // (with the images of the messages that were queued; ready to edit and send again)
  toast(r.files.length ? `Rewound · ${r.files.length} file${r.files.length > 1 ? 's' : ''} restored` : 'Rewound', $('input'));
}

// A new session that starts as a copy of this conversation: all of it, or up to the assistant
// message `at` (a turn's "Branch from here"). The new session opens; the original is untouched.
// It keeps the original's model, effort and mode (what the page shows is only used when the server
// no longer runs the original: a detached one). It opens at once with the conversation as this page
// has it; the server's copy (read from the transcript) replaces it when ready.
async function branchSession(title, at) {
  const src = current, s = sessions[src];
  if (!s || s.draft) return;
  if (s.engine === 'codex') {
    const r = await call('branch', { sid: src, cwd: s.cwd, title, sourceTitle: s.title, at });
    if (r && current === src) select(r.sid);
    return;
  }
  let evs = s.events;
  const cut = at ? evs.findIndex((e) => e.kind === 'msg' && e.msg.uuid === at) : -1;
  if (cut >= 0) evs = evs.slice(0, cut + 1);
  // what the server's copy holds: the messages, not the turns' results, approvals or notes (and no ⋯ menus: no sid)
  const copied = evs.filter((e) => e.kind === 'user_text' || e.kind === 'notify' || (e.kind === 'msg' && (e.msg.type === 'assistant' || e.msg.type === 'user')))
    .map(({ sid: _, seq: __, ...e }) => (e.kind === 'user_text' && !('sent' in e) ? { ...e, sent: e.ts } : e));
  const stand = 'draft-' + nonce().slice(0, 8);
  sessions[stand] = { draft: true, pending: { kind: 'branch', at: Date.now() }, cwd: s.cwd, state: 'draft', lastActive: Date.now(),
    title: String(title || '').trim().slice(0, 120) || `${s.title || 'Session'} (branch)`,
    mode: s.mode, modeSet: true, modelChoice: s.modelChoice, modelSet: true, effort: s.effort, effortSet: true, model: s.stats?.model || s.model,
    events: [{ kind: 'created', resumed: true }, ...copied, { kind: 'sys', subtype: 'branched' }] };
  recountWaits(sessions[stand]);
  select(stand);
  await startPending(stand, 'branch', { sid: src, claudeSessionId: s.claudeSessionId, cwd: s.cwd, title, at,
    model: s.stats?.model || s.model, mode: s.mode, effort: s.stats?.model ? s.stats.effort || undefined : s.effort }, src);
}

// A fresh draft in the same folder, with the same title and settings; the session it clears is archived
// (Past sessions can still reopen it). A busy one is only archived if you say so.
async function clearSession() {
  const sid = current, s = sessions[sid];
  if (!s) return;
  if (!s.draft && sessionStatus(s) === 'busy' && !await ask(null, { ok: 'Clear' })) return;
  newDraft(s.cwd, s, s.draft ? undefined : s.title);
  if (!s.draft) await call('archive', { sid, claudeSessionId: s.claudeSessionId || null });
}

// ---------------------------------------------------------------- composer: send, images, /, @ and $ completion

// The message's attachments, in the order they came: images ({ media_type, data (base64), url }) and quotes
// ({ quote: the text, code: true for a piece of code }). Each has its number (n), which names it in the text
// (<p1>, <q1>: a chip there, ui/richinput.js) and in the row above the box.
let attachments = [];
const isQuote = (a) => a.quote != null;
const refLabel = (a) => (isQuote(a) ? 'q' : 'p') + a.n;
const imagesIn = (list) => list.filter((a) => !isQuote(a));
function numberAttachments(list) {
  for (const a of list) if (!a.n) a.n = 1 + Math.max(0, ...list.filter((b) => b.n && isQuote(b) === isQuote(a)).map((b) => b.n));
  return list;
}
// At most 5 images per message (what Claude takes); quotes don't count.
function capImages(list) { let k = 0; return list.filter((a) => isQuote(a) || ++k <= 5); }
// Two inputs' attachments as one list, the first's then the second's: the second's are numbered on from the
// first's, and its text (`text`) names them by their new numbers.
function mergeRefs(first, second, text = '') {
  const out = numberAttachments([...first]), map = new Map();
  for (const a of second) {
    const was = a.n ? refLabel(a) : null;
    const b = { ...a, n: 0 };
    out.push(b);
    numberAttachments(out);
    if (was) map.set(was, refLabel(b));
  }
  return { list: capImages(out), text: text.replace(REF, (m, l) => (map.has(l) ? `<${map.get(l)}>` : m)) };
}
const excerpt = (t, n) => { t = t.replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1).trimEnd() + '…' : t; };
// A reference in the text: its number, and a taste of what it names (the picture, the quote's first words).
const refChip = (a) => chipOf(refLabel(a), isQuote(a) ? { quote: a.quote } : { src: a.url });
const input = richInput($('input'), { chip: (label) => { const a = attachments.find((x) => refLabel(x) === label); return a ? refChip(a) : null; } });
let selectedSkills = []; // Codex: { name, path } selected on the execution host
const mergeSkills = (a = [], b = []) => [...new Map([...a, ...b].map(s => [s.path, s])).values()];
function mentionedSkills(text, skills) {
  const names = new Set([...text.matchAll(/(?:^|[^\p{L}\p{N}_$])\$([\p{L}\p{N}_:.-]+)/gu)].map(m => m[1]));
  return skills.filter(s => names.has(s.name));
}

// ---- input history (↑/↓, like the terminal) and inline suggestions (→ to accept)

const HISTORY_KEY = 'iro-input-history';
// The browser's one list, which every tab adds to (null: storage can't be read).
const storedHistory = () => { try { return JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]'); } catch { return null; } };
let history = storedHistory() || [];
let histIndex = null; // position while browsing with ↑/↓; null = editing a fresh draft
let histList = []; // what ↑/↓ steps through: the open session's own messages, taken when browsing starts

function remember(text) {
  text = text.trim();
  if (!text) return;
  history = (storedHistory() || history).filter((h0) => h0 !== text); // read again: what other tabs sent since stays
  history.push(text);
  if (history.length > 500) history = history.slice(-500);
  try { localStorage.setItem(HISTORY_KEY, JSON.stringify(history)); } catch {}
  // (also kept on the session: a command the page runs itself never becomes one of its messages)
  const s = sessions[current];
  if (s) (s.typed ||= []).push({ text, ts: Date.now() - skew });
  histIndex = null;
}

// ↑ recalls what was sent in this session (from any page or Slack, or before a reopen), oldest first,
// each text once, at its last use.
function sessionHistory(s) {
  if (!s) return [];
  const sent = (s.events || []).filter((e) => e.kind === 'user_text' && e.text && e.text !== IMAGE_ONLY).map((e) => ({ text: e.text.replaceAll(OBJ, '').trim(), ts: e.ts || 0 }));
  const all = [...sent, ...(s.typed || [])].sort((a, b) => a.ts - b.ts).map((x) => x.text).filter(Boolean);
  return all.filter((t, i) => all.lastIndexOf(t) === i);
}

function setInput(v) {
  input.value = v;
  selectedSkills = mentionedSkills(v, selectedSkills);
  input.setSelectionRange(v.length, v.length);
  updateGhost();
  fitInput();
}

// Grey text after the caret: Claude's predicted next prompt when the box is empty,
// otherwise the most recent history entry that starts with what you typed.
let ghostText = '';
function updateGhost() {
  const v = input.value;
  ghostText = '';
  if (!input.disabled && popup.hidden && input.selectionStart === v.length && !v.includes('\n')) {
    if (!v) ghostText = sessions[current]?.suggestion || '';
    else {
      for (let i = history.length - 1; i >= 0; i--) {
        if (history[i].length > v.length && history[i].startsWith(v) && !history[i].includes('\n')) { ghostText = history[i].slice(v.length); break; }
      }
    }
  }
  const g = $('ghost');
  // (behind the box: a copy of what it shows, chips too, so the grey text starts where the text ends)
  g.replaceChildren(...(ghostText ? [...[...input.childNodes].map((n) => n.cloneNode(true)), h('span', 'g', ghostText)] : []));
  g.scrollTop = input.scrollTop;
  input.placeholder = !v && ghostText ? '' : input.dataset.placeholder;
}
input.dataset.placeholder = input.placeholder;
input.addEventListener('scroll', () => { $('ghost').scrollTop = input.scrollTop; });
input.addEventListener('keyup', (ev) => { if (ev.key.startsWith('Arrow') || ev.key === 'Home' || ev.key === 'End') updateGhost(); });
input.addEventListener('click', updateGhost);

function acceptGhost() {
  if (!ghostText) return false;
  setInput(input.value + ghostText);
  updateCompletion();
  return true;
}

function historyKey(ev) {
  const v = input.value, caret = input.selectionStart;
  if (ev.key === 'ArrowUp' && !v.slice(0, caret).includes('\n')) {
    // Only an empty box starts browsing: with text in it, ↑ just moves the caret.
    if (histIndex === 0 || (histIndex == null && v)) return false;
    if (histIndex == null) {
      histList = sessionHistory(sessions[current]);
      if (!histList.length) return false;
      histIndex = histList.length;
    }
    histIndex--;
    setInput(histList[histIndex]);
    return true;
  }
  if (ev.key === 'ArrowDown' && histIndex != null && !v.slice(caret).includes('\n')) {
    histIndex++;
    if (histIndex >= histList.length) { histIndex = null; setInput(''); }
    else setInput(histList[histIndex]);
    return true;
  }
  return false;
}

const IMAGE_ONLY = 'See the attached image.'; // what an image sent with no text goes with

// The message as it goes out: each reference in the text replaced by what it names, and the attachments the
// text doesn't name before it. A quote on a line of its own becomes a quote block (> lines; code in a fence),
// one inside a sentence a quotation (“…”, or `code`). An image named in the text goes where it is named
// (OBJ marks the place, which the server cuts the text at: server/daemon.mjs, sendText).
const quoteBlock = (a) => (a.code ? '```\n' + a.quote + '\n```' : a.quote.split('\n').map((l) => (l.trim() ? '> ' + l : '>')).join('\n'));
const quoteInline = (a) => { const one = a.quote.replace(/\s+/g, ' ').trim(); return a.code ? '`' + one + '`' : `“${one}”`; };
function composeMessage(text, list) {
  numberAttachments(list);
  const byLabel = new Map(list.map((a) => [refLabel(a), a]));
  const used = new Set(), placed = [];
  let out = text.replace(REF, (m, label, at) => {
    const a = byLabel.get(label);
    if (!a) return m;
    used.add(a);
    if (!isQuote(a)) { placed.push({ media_type: a.media_type, data: a.data, placed: true, label }); return OBJ; }
    const from = text.lastIndexOf('\n', at - 1) + 1, to = text.indexOf('\n', at);
    return text.slice(from, to < 0 ? text.length : to).trim() === m ? quoteBlock(a) : quoteInline(a);
  });
  const rest = list.filter((a) => !used.has(a));
  const blocks = rest.filter(isQuote).map(quoteBlock).join('\n\n');
  if (blocks) {
    const cmd = isCommand(out) && /^[^\n]*/.exec(out)[0]; // (a command stays first: the quotes go under its line)
    out = cmd ? `${cmd}\n\n${blocks}${out.slice(cmd.length)}` : out.trim() ? `${blocks}\n\n${out}` : blocks;
  }
  const images = [...rest.filter((a) => !isQuote(a)).map((a) => ({ media_type: a.media_type, data: a.data, label: refLabel(a) })), ...placed];
  // (with quotes, the request is drawn from what was typed: q1 where Claude got the quote's text)
  const quotes = list.filter(isQuote).map((a) => ({ label: refLabel(a), quote: a.quote, ...(a.code ? { code: true } : {}) }));
  return { text: out, images, shown: quotes.length ? { text, quotes } : undefined };
}

let sending = false; // a send waiting for the server: Enter again must not send it twice
async function send() {
  const text = input.value;
  if (sending || (!text.trim() && !attachments.length) || !current || sessions[current]?.pending || sessions[current]?.codexSettingsPending || forwarded(sessions[current])) return;
  const { text: composed, images, shown } = composeMessage(text, attachments);
  if ($('send').disabled && !localCommand(composed)) return void tell('Not connected to the server right now: what you typed stays here'); // (the input stays on while the connection is down)
  remember(composed.replaceAll(OBJ, ''));
  sentAt = Date.now();
  const local = !images.length && localCommand(composed);
  if (local) { clearComposer(); return local(); }
  const sent = [...attachments];
  const body = composed.trim() ? composed : IMAGE_ONLY;
  const s = sessions[current], from = bufKey(current);
  const skills = s.engine === 'codex' ? mentionedSkills(text, selectedSkills) : [];
  let ok;
  sending = true;
  try {
    if (s.draft && s.own) {
      // The away agent's first message starts it (in the first ten minutes away, when they are over, with the rest of them).
      const stand = current;
      s.pending = { kind: 'new', text: body, typed: text, images, attachments: sent, at: Date.now() };
      s.lastActive = Date.now();
      clearComposer();
      renderList(); renderFeed();
      const r = await startPending(stand, 'awayAgent', { text: body, images });
      // (in the first ten minutes away it starts when they are over)
      if (r?.waits && sessions[stand]?.pending) { sessions[stand].pending.waits = true; if (current === stand) renderFeed(); }
      return;
    } else if (s.draft) {
      // The first message is what creates the session. It shows as started at once (the message, its
      // row in the sidebar, titled as the server will title it); the server's session replaces it.
      const stand = current;
      if (isCommand(body)) pendingCommand = { sid: null, text: body.trim() };
      s.pending = { kind: 'new', text: body, typed: text, images, shown, attachments: sent, skills, at: Date.now() };
      const title = s.keepTitle ? s.title : undefined;
      if (!title) s.title = requestTitle(body).slice(0, 60);
      s.lastActive = Date.now();
      clearComposer();
      renderList(); renderFeed();
      const codex = s.engine === 'codex';
      await startPending(stand, 'new', { engine: s.engine || 'claude', cwd: s.cwd, title, text: body, images, shown, skills, permissions: s.permissions, approvalsReviewer: s.approvalsReviewer,
        mode: codex ? s.mode : s.modeSet || appSettings?.defaults.mode ? s.mode : undefined, // else settings.json decides
        model: s.modelChoice || undefined, effort: codex ? s.effortChoice : s.effortSet || appSettings?.defaults.effort ? s.effort : undefined });
      return;
    } else {
      let sid = current;
      if (!alive(s)) {
        // Detached: reattach first, then send to the reattached session.
        const r = nativeId(s) && await reopen(s);
        if (!r) return;
        sid = r.sid;
      }
      if (isCommand(body)) pendingCommand = { sid, text: body.trim() };
      const msg = { sid, text: body, images, shown, skills, messageId: nonce() };
      ok = await call('send', { ...msg, cold: 'ask' });
      if (ok?.cold) {
        // Not sent: after an hour idle the cache of the conversation is gone (Codex's: it may be), and a long one costs a lot to write again.
        const { idle, tokens } = ok.cold;
        const how = await ask(`Idle for ${ago(Date.now() - idle).replace(' ago', '')}: the cached context has ${s.engine === 'codex' ? 'probably ' : ''}expired. Sending writes its ${fmtK(tokens)} tokens again.`,
          { ok: 'Send', also: 'Compact, then send' });
        if (!how) { pendingCommand = null; return; } // (what was typed stays in the input)
        ok = await call('send', how === 'also' ? { ...msg, cold: 'compact' } : msg);
      }
    }
  } finally { sending = false; }
  // Only what was sent leaves the input: the send can take seconds (a reattach first), and what was
  // typed or pasted meanwhile stays. Moved to another session meanwhile: it leaves that session's
  // kept input instead.
  if (ok === undefined) return;
  if (bufKey(current) !== from) {
    const b = buffers[from];
    if (b?.text.startsWith(text)) {
      b.text = b.text.slice(text.length).replace(/^\s*\n/, '');
      b.attachments = b.attachments.filter((a) => !sent.includes(a));
      b.skills = mentionedSkills(b.text, b.skills || []);
      if (!b.text && !b.attachments.length) delete buffers[from];
    }
  } else if (input.value.startsWith(text)) {
    clearComposer(input.value.slice(text.length).replace(/^\s*\n/, ''), attachments.filter((a) => !sent.includes(a)));
  }
}
// The input after a send (or on another server): what is left of its text and images, none by default.
function clearComposer(text = '', images = []) {
  input.value = text; attachments = images;
  selectedSkills = mentionedSkills(text, selectedSkills);
  if (!text) inputExpanded = false; // empty: back to the small box
  renderAttachments(); fitInput();
  hidePopup(); // (it draws the grey suggestion again too)
}
$('send').onclick = send;
// Held for a second: forward mode on (or off again): see toggleForward.
holdToRun($('send'), () => toggleForward(), { ms: 1000, ring: true, keys: false, when: canForward });
// Stop (Ctrl+C). Right after a message is sent the server still holds it (a moment, before Claude gets it):
// then Stop takes it back instead, out of the conversation and into the input again.
$('stop').onclick = async () => {
  const sid = current, s = sessions[sid];
  const from = s && { cwd: s.cwd, title: s.keepTitle ? s.title : undefined, mode: s.mode, modelChoice: s.modelChoice || s.model };
  const r = await call('interrupt', { sid, reclaim: true });
  if (r?.unsent) gotUnsent(sid, r.unsent, from);
};
// A message the server took back (`unsent`: { text, images, first }) goes into session `sid`'s input, before
// what was typed there since. The first message of a new session took the session with it: back to a draft
// of its folder (`from`: the session's folder, mode and model), with the message in its input.
function gotUnsent(sid, { text = '', images = [], first, parts, skills }, from) {
  if (images?.length && text === IMAGE_ONLY) text = '';
  if (!first || !from) return putBackInto(sid, text, images, [], parts, skills);
  let typed = '', typedImages = [];
  if (current === sid || current == null) { typed = input.value; typedImages = attachments; clearComposer(); }
  newDraft(from.cwd, from, from.title);
  putBackInto(current, text, images, [], parts);
  if (typed.trim() || typedImages.length) putBack(typed, typedImages); // (what was typed since: after it)
}
// Text and images handed back to session `sid`'s input, before what is in it (`extra`: images already
// attached, after those); the caret goes to the end of what came back.
// (`parts`: the messages as the server hands them back, each as it was typed when it can say: see fromParts)
function putBackInto(sid, text = '', images = [], extra = [], parts, skills = []) {
  const was = parts?.length ? fromParts(parts) : fromSent(text, images);
  const back = mergeRefs(was.list, extra);
  text = was.text;
  if (current !== sid) {
    const k = bufKey(sid), b = buffers[k], m = mergeRefs(back.list, b?.attachments || [], b?.text || '');
    buffers[k] = { text: joinText(text, m.text), attachments: m.list, skills: mergeSkills(skills, b?.skills) };
    return;
  }
  const m = mergeRefs(back.list, attachments, input.value);
  input.value = joinText(text, m.text);
  attachments = m.list;
  selectedSkills = mergeSkills(skills, selectedSkills);
  renderAttachments(); fitInput(); updateGhost();
  input.focus();
  const at = text.trim() ? text.length : 0;
  input.setSelectionRange(at, at);
}

const IMAGE_TYPES = /^image\/(png|jpeg|gif|webp)$/; // what Claude takes
const reading = new WeakMap(); // an input's attachments -> how many images are still being read into it
function addImageFile(file) {
  if (!IMAGE_TYPES.test(file.type)) return;
  if (file.size > 5 * 1024 * 1024) return tell(`${file.name || 'image'} is larger than 5 MB`);
  const into = attachments, busy = reading.get(into) || 0; // the session it was added to, even if you move on meanwhile
  if (imagesIn(into).length + busy >= 5) return tell('At most 5 images per message'); // (several dropped at once: the ones still read count too)
  reading.set(into, busy + 1);
  const reader = new FileReader();
  reader.onload = () => {
    const url = reader.result;
    into.push({ media_type: file.type, data: url.slice(url.indexOf(',') + 1), url });
    numberAttachments(into);
    if (into === attachments) { renderAttachments(); fitInput(); }
  };
  reader.onloadend = () => reading.set(into, reading.get(into) - 1);
  reader.readAsDataURL(file);
}
// Images pasted or dropped into the input: those Claude takes are attached; when none is, it says so.
const imageFiles = (files) => [...(files || [])].filter((f) => f.type.startsWith('image/'));
function addImages(files) {
  const ok = files.filter((f) => IMAGE_TYPES.test(f.type));
  if (!ok.length) return tell(`Images of type ${files[0].type.slice(6)} can't be attached (PNG, JPEG, GIF or WebP)`);
  ok.forEach(addImageFile);
}
// A message taken back (from the queue, or by a rewind) goes into the input, after anything already there.
// (`images`: a sent message's, or attachments kept in another input)
function putBack(text = '', images = [], parts, skills = []) {
  const was = parts?.length ? fromParts(parts) : fromSent(text, images);
  const m = mergeRefs(attachments, was.list, was.text);
  if (m.text) input.value = input.value.trim() ? `${input.value.replace(/\s+$/, '')}\n\n${m.text}` : m.text;
  attachments = m.list;
  selectedSkills = mergeSkills(selectedSkills, skills);
  renderAttachments(); fitInput(); updateGhost();
}
// A message's text and images as they went out, as the input's again: the images back as attachments (those
// placed in the text named there again). Quotes went out as text and come back as text. Attachments of an input
// (they have their url) are taken as they are.
function fromSent(text = '', images = []) {
  const list = [], placed = [];
  for (const im of images || []) {
    if (im.url || isQuote(im)) { list.push({ ...im }); continue; }
    const a = { media_type: im.media_type, data: im.data, url: `data:${im.media_type};base64,${im.data}`, n: Number(/^p(\d+)$/.exec(im.label || '')?.[1]) || 0 };
    list.push(a);
    if (im.placed) placed.push(a);
  }
  // (numbers kept where they are free: two images can't share one)
  const seen = new Set();
  for (const a of list) { if (a.n && !isQuote(a) && seen.has(a.n)) a.n = 0; if (a.n && !isQuote(a)) seen.add(a.n); }
  numberAttachments(list);
  let k = 0;
  text = text.replace(new RegExp(OBJ, 'g'), () => (placed[k] ? `<${refLabel(placed[k++])}>` : ''));
  return { text, list };
}
// Messages handed back by the server ({ text, images, shown }), as one input: each as it was typed when it
// came with that (`shown`: its text with <q1>, its quotes; its images by their numbers), else as fromSent
// makes it; one after another, a blank line between, numbered on (mergeRefs).
function fromParts(parts) {
  let acc = { text: '', list: [] };
  for (const p of parts) {
    const one = p.shown ? fromTyped(p.shown, p.images) : fromSent(p.text, p.images);
    if (p.shown == null && p.images?.length && p.text === IMAGE_ONLY) one.text = '';
    const m = mergeRefs(acc.list, one.list, one.text);
    acc = { text: joinText(acc.text, m.text), list: m.list };
  }
  return acc;
}
function fromTyped(shown, images = []) {
  const n = (label) => Number(label.slice(1)) || 0;
  const list = [
    ...shown.quotes.map((q) => ({ quote: q.quote, ...(q.code ? { code: true } : {}), n: n(q.label) })),
    ...(images || []).filter((im) => im.data).map((im) => ({ media_type: im.media_type, data: im.data, url: `data:${im.media_type};base64,${im.data}`, n: n(im.label || '') })),
  ];
  const seen = new Set(list.map(refLabel));
  // (a picture that didn't come back, e.g. the rewound message's, which stays in the log: its name goes too)
  return { text: shown.text.replace(REF, (m, l) => (seen.has(l) ? m : '')), list: numberAttachments(list) };
}
// The row above the box: each attachment with its number. Dragged into the text, it is named there (the
// browser drops its <p1> as text, and the box makes the chip).
function renderAttachments() {
  const row = $('attach');
  numberAttachments(attachments);
  row.replaceChildren(...attachments.map((a) => {
    const label = refLabel(a);
    const t = h('div', isQuote(a) ? 'thumb quote' : 'thumb');
    t.draggable = true;
    t.ondragstart = (ev) => { ev.dataTransfer.setData('text/plain', `<${label}>`); ev.dataTransfer.effectAllowed = 'copy'; t.classList.add('dragging'); };
    t.ondragend = () => t.classList.remove('dragging');
    if (isQuote(a)) {
      const sum = h('div', 'quote-sum' + (a.code ? ' code' : ''));
      sum.append(h('span', 'ref-label', label), document.createTextNode(a.quote.replace(/\s+/g, ' ').trim()));
      t.title = a.quote.slice(0, 2000);
      t.append(sum);
    } else {
      const img = h('img');
      img.src = a.url;
      img.draggable = false;
      t.append(img, h('span', 'ref-label', label));
    }
    const x = h('button', null, '✕');
    x.title = `Remove ${label}`;
    x.setAttribute('aria-label', `Remove ${label}`);
    x.onclick = () => removeAttachment(a);
    t.append(x);
    return t;
  }));
  row.hidden = !attachments.length;
  input.redraw();
}
// Gone from the message: from the row, and from the text where it was named.
function removeAttachment(a) {
  const token = `<${refLabel(a)}>`;
  attachments.splice(attachments.indexOf(a), 1);
  if (input.value.includes(token)) {
    const at = input.selectionStart, v = input.value;
    const before = v.slice(0, at).split(token).length - 1;
    input.value = v.split(token).join('');
    input.setSelectionRange(Math.max(0, at - before * token.length));
  }
  renderAttachments(); fitInput(); updateGhost();
}
// A quote of the conversation into the message (the right-click menu's Quote, or > on a selection).
function addQuote(text, code = false) {
  text = String(text || '').replace(/^\s*\n/, '').replace(/\s+$/, '');
  if (!text.trim() || !current) return;
  attachments.push({ quote: text, ...(code ? { code: true } : {}) });
  renderAttachments(); fitInput(); updateGhost();
  if (!input.disabled) input.focus();
}
// A paste with text pastes the text: an app that copies text often adds a picture of it (Excel, Word,
// Feishu, some voice input tools). Images are attached when there is no text, or the text is only their
// file names (a file copied in Finder).
input.addEventListener('paste', (ev) => {
  const files = imageFiles(ev.clipboardData?.files);
  if (!files.length) return;
  const text = ev.clipboardData.getData('text/plain').trim();
  if (text && text.split(/\s*\n\s*/).some((t) => !files.some((f) => f.name === t))) return;
  ev.preventDefault();
  addImages(files);
});
// Files dropped on the composer; dropped text goes into the input as the browser puts it there.
const dropsFiles = (ev) => !!ev.dataTransfer?.types.includes('Files');
$('composer').addEventListener('dragover', (ev) => { if (dropsFiles(ev)) ev.preventDefault(); });
$('composer').addEventListener('drop', (ev) => {
  if (!dropsFiles(ev)) return;
  ev.preventDefault();
  const files = imageFiles(ev.dataTransfer.files);
  if (files.length) addImages(files);
  else tell('Only images can be attached (png, jpeg, gif, webp)'); // (a PDF or a .py dropped here went nowhere, without a word)
});

// Completion popup for /commands, @files and Codex $skills
const popup = $('popup');
let pop = null; // { items, index, start, end }
let completeTimer = 0;
let completionVersion = 0;

function hidePopup() { clearTimeout(completeTimer); completionVersion++; popup.hidden = true; pop = null; updateGhost(); }

function popupNote(text) {
  pop = null;
  popup.replaceChildren(h('div', 'pop-note', text));
  popup.hidden = false;
  updateGhost();
}

function showPopup(items, start, end) {
  if (!items.length) return hidePopup();
  pop = { items, index: 0, start, end };
  drawPopup();
}
function drawPopup() {
  popup.innerHTML = '';
  pop.items.forEach((it, i) => {
    const row = h('div', 'pop-item' + (i === pop.index ? ' sel' : '') + (it.skill ? ' pop-skill' : ''));
    if (it.title) row.title = it.title;
    row.append(h('span', 'pop-main', it.label));
    if (it.desc) row.append(h('span', 'pop-desc', it.desc));
    row.onmousedown = (ev) => { ev.preventDefault(); pop.index = i; acceptPopup(); };
    popup.append(row);
  });
  popup.hidden = false;
  popup.querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
  $('ghost').replaceChildren();
  ghostText = '';
}
function acceptPopup() {
  const it = pop.items[pop.index];
  const v = input.value;
  input.value = v.slice(0, pop.start) + it.insert + v.slice(pop.end);
  if (it.skill) selectedSkills = mergeSkills(selectedSkills, [it.skill]);
  const caret = pop.start + it.insert.length;
  input.setSelectionRange(caret, caret);
  hidePopup();
  fitInput();
  input.focus();
  if (it.again) updateCompletion(); // descended into a directory
}

async function commandsFor(sid) {
  const s = sessions[sid];
  if (!s) return [];
  if (s.draft) { // not running yet: borrow the list from a running session of its engine
    const other = Object.keys(sessions).find((k) => alive(sessions[k]) && (sessions[k].engine || 'claude') === (s.engine || 'claude'));
    return other ? commandsFor(other) : [];
  }
  if (!s.commands) s.commands = (await call('commands', { sid }, { quiet: true })) || null;
  return s.commands || [];
}
// The page's own commands, then the session's (less those the page runs itself).
async function allCommands(sid) {
  const local = Object.entries(LOCAL_COMMANDS).map(([name, c]) => ({ name, description: c.desc, argumentHint: c.hint || '' }));
  if (sessions[sid]?.engine === 'codex') local.push({ name: 'skills', description: 'Choose a native Codex skill' });
  return [...local, ...(await commandsFor(sid)).filter((c) => !LOCAL_COMMANDS[c.name])];
}

let dismissed = null; // input text when the popup was closed with Esc; stays closed until it changes

async function updateCompletion() {
  if (!current) return hidePopup();
  clearTimeout(completeTimer);
  const version = ++completionVersion, sid = current, host = serverId, s = sessions[sid], engine = s.engine;
  const caret = input.selectionStart;
  const before = input.value.slice(0, caret);
  const stale = () => version !== completionVersion || current !== sid || serverId !== host || s.engine !== engine || input.value.slice(0, input.selectionStart) !== before || input.value === dismissed;
  if (input.value === dismissed) return hidePopup();
  dismissed = null;
  const skill = engine === 'codex' && /(^|\s)\$([^\s$]*)$/.exec(before);
  if (skill) {
    const q = skill[2].toLowerCase(), start = caret - skill[2].length - 1;
    popupNote('Loading skills…');
    completeTimer = setTimeout(async () => {
      const r = await post('engineSkills', { engine: 'codex', cwd: s.cwd, forceReload: !q });
      if (stale()) return;
      if (r.error) return popupNote(`Could not load skills: ${r.error}`);
      const skills = r.data.data.flatMap(entry => entry.skills).filter(s => s.enabled);
      const matches = skills.filter(s => [s.name, s.description, s.interface?.displayName, s.interface?.shortDescription].some(v => v?.toLowerCase().includes(q)))
        .sort((a, b) => Number(b.name.toLowerCase().startsWith(q)) - Number(a.name.toLowerCase().startsWith(q))).slice(0, 50);
      if (!matches.length) return popupNote(q ? 'No matching skills' : 'No enabled skills in this project');
      showPopup(matches.map(s => ({ label: '$' + s.name, insert: '$' + s.name + ' ', skill: { name: s.name, path: s.path },
        desc: [s.scope, skills.filter(other => other.name === s.name).length > 1 ? s.path : null, s.interface?.shortDescription || s.shortDescription || s.description].filter(Boolean).join(' · '),
        title: `${s.description}\n${s.path}` })), start, caret);
    }, 120);
    return;
  }
  const slash = /^\/(\S*)$/.exec(before);
  if (slash) {
    const q = slash[1].toLowerCase();
    const exact = (c) => c.name.toLowerCase() === q || !!c.aliases?.some((a) => a.toLowerCase() === q);
    const cmds = (await allCommands(current))
      .filter((c) => c.name.toLowerCase().startsWith(q) || c.aliases?.some((a) => a.toLowerCase().startsWith(q)))
      .sort((a, b) => exact(b) - exact(a)) // "/usage" must not pick "/usage-credits"
      .slice(0, 50)
      .map((c) => ({ label: '/' + c.name + (c.argumentHint ? ' ' + c.argumentHint : ''), desc: c.description, insert: '/' + c.name + ' ', run: !c.argumentHint }));
    if (!stale()) showPopup(cmds, 0, caret);
    return;
  }
  const at = /(^|\s)@([^\s@]*)$/.exec(before);
  if (at) {
    const q = at[2];
    const start = caret - q.length - 1;
    // The list shown is for the text before this: until the new one comes, it keeps only what still
    // matches (as the daemon matches: the letters in order), so Tab never puts in a stale entry.
    if (pop && !popup.hidden && pop.start === start && pop.items[0].insert.startsWith('@')) { // (a list of paths, for this @)
      const lq = q.toLowerCase();
      const fits = (it) => { let j = 0; for (const ch of it.label.toLowerCase()) if (ch === lq[j]) j++; return j === lq.length; };
      const items = pop.items.filter(fits);
      if (!items.length) { popup.hidden = true; pop = null; }
      else { pop = { items, index: Math.max(0, items.indexOf(pop.items[pop.index])), start, end: caret }; drawPopup(); }
    }
    clearTimeout(completeTimer);
    completeTimer = setTimeout(async () => {
      const paths = await call('complete', { sid: current, cwd: sessions[current]?.cwd, query: q }, { quiet: true });
      if (!paths || stale()) return;
      showPopup(paths.map((p) => ({ label: p, insert: '@' + p + (p.endsWith('/') ? '' : ' '), again: p.endsWith('/') })), start, caret);
    }, 120);
    return;
  }
  hidePopup();
}

input.addEventListener('input', () => {
  histIndex = null;
  selectedSkills = mentionedSkills(input.value, selectedSkills);
  if (!input.value) inputExpanded = false; // cleared: back to the small box
  updateCompletion(); updateGhost(); fitInput();
});

// The pill grows with its text up to about eight lines, then scrolls inside; the corner button
// (shown from the third line on) opens a half-screen editor. No drag handle.
let inputExpanded = false;
function fitInput() {
  const line = parseFloat(getComputedStyle(input).lineHeight) || 21;
  const max = inputExpanded ? Math.round(window.innerHeight * 0.5) : Math.min(Math.round(line * 8 + 14), Math.round(window.innerHeight * 0.3));
  const min = Math.round(line + 14);
  input.style.height = '0px'; // measure the text alone ('auto' can keep the previous height)
  const need = input.value ? Math.max(min, input.scrollHeight + 2) : min + 2; // (empty: one line as a line of text takes, whatever the hint's length)
  input.style.height = `${inputExpanded ? max : Math.min(need, max)}px`;
  input.style.overflowY = need > max ? 'auto' : 'hidden';
  const btn = $('expandInput');
  btn.classList.toggle('expanded', inputExpanded);
  const roomy = inputExpanded || need > min + line * 1.5; // three lines or more
  btn.classList.toggle('show', roomy); // two lines need no editor of their own
  $('composer').classList.toggle('tall', inputExpanded || need > min + 4); // once it wraps, the pill becomes a rounded box
  $('composer').classList.toggle('roomy', roomy);
  btn.title = inputExpanded ? 'Shrink the input' : 'Expand the input (half screen)';
}
document.querySelector('.input-box').addEventListener('mousedown', (ev) => { if (ev.target.closest('#input, #expandInput')) return; ev.preventDefault(); input.focus(); });
$('expandInput').onclick = () => { inputExpanded = !inputExpanded; fitInput(); input.focus(); };
window.addEventListener('resize', fitInput);
requestAnimationFrame(fitInput);

// A narrow window (style.css): the rail opens over the page from the header's button, and goes again on a press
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
input.addEventListener('blur', () => setTimeout(() => { if (document.activeElement !== input) hidePopup(); }, 150));
input.addEventListener('keydown', (ev) => {
  if (imeKey(ev)) return; // the input method's (pinyin, kana…): choosing a candidate, not the popup or a send
  if (pop && !popup.hidden) {
    if (ev.key === 'ArrowDown') { ev.preventDefault(); pop.index = (pop.index + 1) % pop.items.length; return drawPopup(); }
    if (ev.key === 'ArrowUp') { ev.preventDefault(); pop.index = (pop.index + pop.items.length - 1) % pop.items.length; return drawPopup(); }
    if (ev.key === 'Enter' || ev.key === 'Tab') {
      ev.preventDefault();
      // Like the terminal: Enter on a command that takes no arguments runs it; Tab only completes.
      const it = pop.items[pop.index];
      acceptPopup();
      if (ev.key === 'Enter' && it.run) send();
      return;
    }
    if (ev.key === 'Escape') { ev.preventDefault(); dismissed = input.value; return hidePopup(); }
  } else if (ev.key === 'Escape' && /^\/\S*$|(^|\s)[@$]\S*$/.test(input.value)) {
    dismissed = input.value; // popup may still be on its way
    hidePopup();
    ev.preventDefault(); // …so this Esc is about the popup, not a dialog behind it
  }
  if ((ev.key === 'ArrowUp' || ev.key === 'ArrowDown') && !ev.shiftKey && !ev.altKey && !ev.metaKey && historyKey(ev)) { ev.preventDefault(); return; }
  if ((ev.key === 'ArrowRight' || ev.key === 'Tab') && !ev.shiftKey && input.selectionStart === input.value.length && ghostText) {
    ev.preventDefault();
    acceptGhost();
    return;
  }
  if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); send(); }
});

// Esc outside the popup closes a dialog. It does not interrupt the turn: Ctrl+C does that.
// Not the Esc that cancels an input method's candidates.
document.addEventListener('keydown', (ev) => {
  if (ev.key !== 'Escape' || imeKey(ev) || ev.defaultPrevented || inShell(ev)) return;
  if ($('modal')) leaveModal();
});
// Ctrl+C (by default; ui/keys.js) stops the running turn (the terminal's interrupt key). Only
// the Ctrl key: ⌘C still copies on a Mac, and elsewhere a Ctrl+C with text selected is left to copy it.
document.addEventListener('keydown', (ev) => {
  if (!matches('turn.interrupt', ev) || ev.defaultPrevented || inShell(ev) || covered()) return;
  const f = document.activeElement;
  const picked = String(window.getSelection() || '') || (f && 'selectionStart' in f && f.selectionStart !== f.selectionEnd);
  if (picked && keyOf('turn.interrupt') === 'Ctrl+KeyC' && !/Mac/.test(navigator.platform)) return;
  if ($('stop').disabled) return;
  ev.preventDefault();
  $('stop').click();
});
// '/' outside any text field jumps to the input, as on Google: the cursor goes to the end and the
// '/' itself is not typed. Inside a field, a dialog or the shell it types as usual.
document.addEventListener('keydown', (ev) => {
  if (ev.key !== '/' || ev.ctrlKey || ev.altKey || ev.metaKey || imeKey(ev) || ev.defaultPrevented || inShell(ev)) return;
  const t = ev.target;
  if (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) return;
  if ($('modal') || floating || input.disabled || !input.offsetParent) return;
  ev.preventDefault();
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
});
