// The server picker, connection controls, and sign-in notice.
import { h } from "./render.js";
import { copyText } from "./modal.js";
import { $ } from "./shared.js";
import { portsButton } from "./ports.js";
import { leftRunningButton, gotLeftRunning } from "./leftrunning.js";
import { holdToRun } from "./hold.js";

export function createServerBar(context) {
  const { showAccount, loadTranscript, showUsagePage, meterTop, renderControls } = context;

  // The browser tab: "IroWell at <server>", with a bell in front while any session waits on you
  // (a question or an approval), so a tab in the background shows it.
  function updateTabTitle() {
    const asking = Object.values(context.sessions).some((s) => s.state === 'waiting' && !s.closed);
    const t = (asking ? '\u{1F514} ' : '') + 'IroWell' + (context.serverName ? ' at ' + context.serverName : '');
    if (document.title !== t) document.title = t;
  }

  // ⏻: the same one each time (a hold on it goes on through a status that draws the line again).
  let stopBtn = null;
  // An engine that isn't signed in on the server: every turn would end at once. Said up front for the engine of the session
  // shown (none: of a new one), with Log in (its account panel) and, where the engine has one, the command that signs in
  // from a terminal there. It goes by itself once the server sees the sign-in.
  let signinOf = { host: '', signins: {} };
  const signinFor = () => { const id = context.sessions[context.current]?.engine || [context.appSettings?.defaultEngine].find((x) => context.engineList().some((e) => e.id === x)) || context.engineList()[0]?.id; return signinOf.signins[id]?.signedIn === false ? id : ''; };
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
    box.append(h('b', null, `${context.engines.of(id)?.vendor || x.label || id} is not logged in`), h('span', null, ` on ${signinOf.host}.`), btn);
    if (x.command) {
      const cmd = h('code', null, x.command);
      cmd.title = 'Click to copy';
      cmd.onclick = () => copyText(x.command, cmd);
      box.append(h('span', 'muted', 'Or run this there in a terminal; this notice goes away by itself:'), cmd);
    }
    $('conn').append(box);
  }
  function setConn(up, text, error, t = {}) {
    const was = context.connected();
    context.setConnected(up);
    if (up && !was && context.current && context.sessions[context.current]?.dormant) loadTranscript(context.current); // asked for before the connection was up
    if (up && !was && !$('usageView').hidden && !context.status.redrawUsagePage) showUsagePage({ quiet: true }); // (opened before it was)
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
      server.onclick = () => context.pickServer();
    } else label.title = text;
    line.append(server);
    c.append(line);
    // A server reached over ssh: its ports at localhost on this computer (ui/ports.js).
    const ports = portsButton(t, { openModal: context.openModal, closeModal: context.closeModal, post: context.post, onClose: context.onModalClose });
    if (ports) line.append(ports);
    // What sessions that have ended left running (ui/leftrunning.js): there while there is any.
    line.append(leftRunningButton({ openModal: context.openModal, closeModal: context.closeModal, post: context.post, onClose: context.onModalClose, tilde: (p) => context.tilde(p), facts: (p) => context.activity.procFacts(p), title: context.activity.procTitle }));
    if (up && !t.deploying) {
      if (!stopBtn) {
        stopBtn = h('button', 'conn-icon conn-stop', '⏻');
        stopBtn.id = 'stopServer';
        stopBtn.title = 'Stop the server (closes every session and stops what they run; they reattach when you send to them)';
        stopBtn.setAttribute('aria-label', 'Stop the server');
        holdToRun(stopBtn, () => context.call('shutdown'));
      }
      line.append(stopBtn);
    }
    if (t.stopped) {
      const b = h('button', 'conn-update', 'Start server');
      b.id = 'startServer';
      b.onclick = () => context.call('start');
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
      b.onclick = () => context.call('deploy');
      c.append(b);
    } else if (t.target && !up && !t.stopped) {
      // Being connected again (after a drop, or an attempt that hangs): now, instead of waiting for the next try.
      const b = h('button', 'conn-update', 'Reconnect now');
      b.id = 'reconnectNow';
      b.title = 'Drop the attempt under way and connect again at once';
      b.onclick = () => { b.disabled = true; context.call('reconnect').finally(() => { b.disabled = false; }); };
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
    const list = await context.call('leftRunning', {}, { quiet: true });
    if (list && leftPushes === n) gotLeftRunning(list);
  }

  function pushedLeftRunning(list) {
    leftPushes++;
    gotLeftRunning(list);
  }

  function refreshSignin() {
    if ((document.getElementById('loginNotice')?.dataset.engine || '') !== signinFor()) renderSignin();
  }

  return {
    pushedLeftRunning, refreshSignin,
    setConn,
    updateTabTitle,
    loadLeftRunning,
  };
}
