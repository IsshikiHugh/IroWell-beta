// Local slash commands, account dialogs, and keyboard shortcut preferences.
import { tell, ask } from "./dialog.js";
import { alive, inTurn, $, meta } from "./shared.js";
import { h } from "./render.js";
import { ACTIONS, label, SCOPES, isDefault, keyLabel, resetKey, resetAll, comboOf, problem, setKey, onKeysChange } from "./keys.js";
import { openAccount } from "./account.js";
import { usagePanel, contextPanel } from "./panels.js";

export function createCommands(context) {
  const { showStatus, showModelDialog, clearSession, detachSession, branchSession, renameCurrent, showOutput, setInput, updateCompletion, putBackInto, select, clearComposer, newDraft, putBack, allCommands, showUsagePage } = context;

  // ---------------------------------------------------------------- slash commands handled here
  // Commands the terminal shows as panels, or that the SDK can't run, open a dialog in the page.

  // (`needs`: the engine's feature it is nothing without, or the reason it can't be used in a session)
  const lacking = (s, c) => (typeof c.needs === 'function' ? c.needs(s) : c.needs ? context.engines.missing(s, c.needs) : '');
  const LOCAL_COMMANDS = {
    help: { desc: 'List commands and shortcuts', run: showHelp },
    keybindings: { desc: 'Change the keyboard shortcuts', run: showKeys },
    usage: { desc: 'Plan limits and this session’s usage', run: showUsage },
    cost: { desc: 'This session’s cost at API rates, with the plan limits', run: showUsage },
    context: { desc: 'What fills the context window', run: showContext, needs: 'context' },
    btw: { desc: 'Side question; doesn’t touch the conversation (no argument: list them)', hint: '<question>', run: (...args) => context.askBtw(...args), needs: 'side' },
    status: { desc: 'Session, account and MCP status', run: showStatus },
    login: { desc: 'Sign in on this server (or switch accounts)', run: () => showAccount(), needs: 'account' },
    mcp: { desc: 'MCP servers and their state', run: () => showStatus('mcp'), needs: 'mcp.status' },
    model: { desc: 'Pick the model and effort for this session', run: showModelDialog, when: (args) => !args, needs: (s) => context.engines.label(s).why },
    permissions: { desc: 'Pick what this session may do without asking', run: async () => { const why = await context.engines.openAccess(); if (why) tell(`/permissions: ${why}`); }, needs: 'access' },
    resume: { desc: 'Reopen a past session of this folder', run: () => context.openHistory(context.sessions[context.current]?.cwd), needs: 'history' },
    // (archives the session, which stops its background work)
    clear: { desc: 'Start a fresh session in the same directory', run: clearSession, queue: true, stopsWork: true },
    // (its Claude process stops, and the background tasks and processes it started with it)
    detach: { desc: 'Detach this session: it stops, with its background tasks (reattach any time)', run: () => detachSession(true), queue: true, stopsWork: true },
    branch: { desc: 'Branch this conversation into a new session (this one stays as it is)', hint: '[name]', run: (args) => branchSession(args || undefined), queue: true, needs: 'fork' },
    rename: { desc: 'Rename this session', hint: '<title>', run: (args) => renameCurrent(args || undefined) },
    color: { desc: 'Colour of this session (page accent)', hint: '<red|orange|yellow|green|blue|purple|pink|cyan|default>', run: context.setColor },
    suggest: {
      desc: 'Grey next-prompt suggestions on or off', hint: 'on|off',
      run: async (args) => {
        const r = await context.call('setSuggest', { on: args.trim().toLowerCase() !== 'off' });
        if (r) showOutput('Suggestions', `Next-prompt suggestions are now **${r.suggest ? 'on' : 'off'}**. Each engine makes its own.`);
      },
    },
  };

  // The ones that change the session (`queue`) wait their turn like a message while it is in a turn or has
  // messages queued: the server runs them then. One that stops the session's background work (`stopsWork`)
  // asks before it is queued while any runs.
  function localCommand(text) {
    const m = /^\/([\w:.-]+)\s*([\s\S]*)$/.exec(text.trim());
    if (m?.[1] === 'skills' && context.engines.skills(context.sessions[context.current])) return () => { setInput('$' + m[2].trim()); context.composer.input.focus(); updateCompletion(); };
    if (m?.[1] === 'compact' && context.engines.missing(context.sessions[context.current], 'compact')) return () => tell(`/compact: ${context.engines.missing(context.sessions[context.current], 'compact')}`);
    const c = m && LOCAL_COMMANDS[m[1]];
    if (!c || (c.when && !c.when(m[2].trim()))) return null;
    const why = lacking(context.sessions[context.current], c);
    if (why) return () => tell(`/${m[1]}: ${why}`);
    return async () => {
      const sid = context.current, s = context.sessions[sid];
      if (c.queue && alive(s)) {
        const queued = inTurn(s) || s.queue?.length;
        if (c.stopsWork && (s.act?.tasks?.length || s.act?.procs?.length)
          && queued && !await ask(null, { ok: `Queue /${m[1]}` })) return;
        const r = await context.post('queue', { sid, op: 'add', text: text.trim(), ifBusy: !queued });
        if (r.error) {
          tell(r.error);
          if (context.sessions[sid]) putBackInto(sid, text);
        }
        if (!r.data?.runNow || context.current !== sid) return;
      }
      return c.run(m[2].trim());
    };
  }

  // A queued /clear or /branch has run on the server. Where its session is open, what came of it opens:
  // the fresh session that took what was queued behind a /clear (else a draft, as /clear gives), with
  // what is typed in the input; the branch.
  function queuedRan(d) {
    const s = context.sessions[d.sid];
    if (!s || context.current !== d.sid) return;
    if (d.op === 'branched') { if (context.sessions[d.to]) select(d.to); return; }
    const text = context.composer.input.value, images = context.composer.attachments, skills = context.composer.selectedSkills;
    clearComposer();
    if (context.sessions[d.next]) select(d.next); else newDraft(s.cwd, s, s.title);
    putBack(text, images, undefined, skills);
  }

  async function showHelp() {
    const body = context.openModal('Commands and shortcuts');
    const cmds = await allCommands(context.current);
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
    const body = context.openModal('Keyboard shortcuts');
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
    $('modelBtn').title = `Model and effort (${label('model.panel')})`;
    $('stop').title = `Interrupt (${label('turn.interrupt')})`;
  }
  keyHints();
  onKeysChange(keyHints);

  // An engine's runtime and account (account.js), the open session's by default: /login, Settings, the model panel, the connection notice.
  let accountView = null;
  function showAccount(id = context.sessions[context.current]?.engine) {
    const engine = context.engines.of(id);
    if (!engine) return tell('Reconnect to update this server first');
    const body = context.openModal(`${engine.vendor} · runtime and account`);
    body.parentElement.style.width = 'min(560px, 100%)'; // (as Settings, which opens it)
    const me = accountView = { id, ...openAccount({ engine, body, ask,
      op: (op, args, failed) => context.call('engine', { engine: id, op, args }, failed ? { failed } : {}),
      where: () => (context.serverName === 'local' ? 'this machine' : context.serverName || 'the server'),
      onChange: () => context.engines.load(), // (its models and permissions may be other now)
      onClose: (fn) => { context.onModalClose(() => { if (accountView === me) accountView = null; fn(); }); } }) };
  }
  // What an engine reports of itself, not of a session: its account changed.
  function engineSaid(d) {
    if (d.ev?.type === 'account' && accountView?.id === d.engine) accountView.changed();
  }

  // A dialog that shows "loading…" until the command's data is in, then draw(data). Without the data it closes
  // (if it is still open: not a dialog opened meanwhile).
  async function panelModal(title, type, draw) {
    // (each asks the running session: a draft or a detached one has none to ask, and the dialog only flashed open)
    if (!alive(context.sessions[context.current]) || context.sessions[context.current]?.draft) {
      if (type === 'usage') return showUsagePage({ engine: context.sessions[context.current]?.engine }); // (the plan's usage needs no session)
      return void tell(`${title} needs a running session: send a message first`);
    }
    const body = context.openModal(title);
    body.append(meta('loading…'));
    const data = await context.call(type, { sid: context.current });
    if (data) body.replaceChildren(draw(data)); else if (body.isConnected) context.closeModal();
  }
  function showUsage() { return panelModal('Usage', 'usage', (u) => usagePanel(u, { forecast: context.status.levelOf(context.sessions[context.current]?.engine).forecast?.week })); }
  function showContext() {
    const s = context.sessions[context.current];
    const why = context.engines.missing(s, 'context');
    if (why) return void tell(why);
    const COLORS = ['accent', 'blue', 'green', 'orange', 'purple', 'cyan'];
    return panelModal('Context window', 'context', (c) => contextPanel({ totalTokens: c.used, maxTokens: c.max, percentage: (c.used / c.max) * 100, model: context.engines.label(s).name,
      categories: [...c.parts.map((p, i) => ({ name: p.label, tokens: p.tokens, kind: 'used', color: COLORS[i % COLORS.length] })), { name: 'Free space', tokens: Math.max(0, c.max - c.used), kind: 'free' }] }));
  }
  // The context meter under the composer opens the same panel as /context.
  $('sb-ctx').onclick = () => { if (alive(context.sessions[context.current])) showContext(); };

  return {
    engineSaid,
    queuedRan,
    showAccount,
    panelModal,
    localCommand,
    get LOCAL_COMMANDS() { return LOCAL_COMMANDS; },
    get lacking() { return lacking; }
  };
}
