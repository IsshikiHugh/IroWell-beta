// An engine's runtime and account on this server, as its declaration offers them (server/engines/contract.mjs: runtime,
// install, account, login, loginCancel, logout): whether it can run here and installing it, who is signed in, signing
// in step by step and out. The same for every engine on the contract; /login and Settings open it.
import { h, imeKey } from './render.js';

const button = (text, run, cls = '') => { const b = h('button', cls, text); b.type = 'button'; b.onclick = run; return b; };

// `engine`: its declaration ({ id, label, supports }). `op(name, args)`: the answer of one of its operations, or
// undefined (the page has said why). `failed`: the error text of the last op that failed. `onChange`: its models,
// access… may now be other (a new install or login).
export function openAccount({ engine, body, op, ask, where, onChange, onClose }) {
  const has = (f) => engine.supports[f] === true;
  let signing = null, gen = 0, closed = false;
  onClose(() => { closed = true; if (signing) void op('loginCancel', { id: signing }); signing = null; });
  const live = () => !closed && body.isConnected;

  async function draw(note = '') {
    const me = ++gen;
    body.replaceChildren(h('div', 'muted', 'loading…'));
    const rt = await op('runtime', {});
    if (me !== gen || !live()) return;
    body.replaceChildren();
    if (note) body.append(h('div', 'login-err', note));
    if (!rt) return void body.append(button('Try again ↻', () => draw(), 'primary'));
    body.append(h('p', null, rt.ok ? `${engine.label} ${rt.version || ''}`.trim() + ` on ${where()}` : rt.why || `${engine.label} can’t run on ${where()}`));
    if (rt.path) body.append(h('code', 'set-path', rt.path));
    if (!rt.ok) {
      if (!has('runtime.install')) return void body.append(button('Check again ↻', () => draw()));
      const go = button(`Install on ${where()}`, async () => {
        go.disabled = true; go.textContent = 'Installing…';
        const r = await op('install', {});
        if (!live()) return;
        if (r !== undefined) onChange();
        draw();
      }, 'primary');
      return void body.append(go);
    }
    if (!has('account')) return;
    const a = await op('account', {});
    if (me !== gen || !live()) return;
    if (!a) return void body.append(button('Try again ↻', () => draw()));
    const how = a.method && !a.plan?.includes(a.method) ? a.method : ''; // (“ChatGPT Plus” says ChatGPT already)
    body.append(h('p', null, a.signedIn ? `Signed in${[a.email || a.name, a.plan, how].filter(Boolean).map((x) => ` · ${x}`).join('')}` : 'Not signed in'));
    if (a.provider) body.append(h('p', 'muted', `Model provider: ${a.provider}`));
    const steps = h('div', 'login-steps');
    const begin = button(a.signedIn ? 'Sign in again' : 'Sign in', () => step({}, a.signedIn), 'primary');
    steps.append(begin);
    if (a.signedIn) steps.append(button('Sign out', async () => {
      if (!await ask(`This signs ${engine.label} out on ${where()}, for its other clients there too.`, { ok: 'Sign out' })) return;
      if (await op('logout', {}) !== undefined) onChange();
      draw();
    }));
    body.append(steps);

    // One step of signing in: what the engine asks next.
    async function step(args, replacing) {
      if (replacing && !args.method && !args.id && !await ask(`This changes the ${engine.label} login on ${where()}, for its other clients there too.`, { ok: 'Change login' })) return;
      const r = await op('login', args);
      if (!live()) { if (r?.id) void op('loginCancel', { id: r.id }); return; }
      if (!r) return;
      if (r.done) { signing = null; onChange(); return draw(); }
      signing = r.id || signing;
      steps.replaceChildren();
      if (r.methods) {
        for (const m of r.methods) {
          const row = h('div', 'login-row login-method');
          row.append(button(m.label, () => step({ method: m.id }), steps.children.length ? '' : 'primary'));
          if (m.description) row.append(h('span', 'muted small', m.description));
          steps.append(row);
        }
        steps.append(button('Cancel', () => draw()));
        return;
      }
      if (r.open) {
        const link = h('a', 'login-open', 'Open the sign-in page ↗');
        Object.assign(link, { href: r.open, target: '_blank', rel: 'noopener noreferrer' });
        steps.append(h('div', 'login-step', 'Sign in and approve on the page this opens' + (r.code ? ', with this code:' : ':')), link);
        if (r.code) steps.append(h('pre', 'login-code-shown', r.code));
      }
      const err = h('div', 'login-err');
      if (r.ask) {
        const inp = h('input', 'login-code');
        Object.assign(inp, { placeholder: r.ask.label, type: r.ask.secret ? 'password' : 'text', autocomplete: 'off', spellcheck: false });
        const go = button('Sign in', async () => {
          if (!inp.value.trim()) return inp.focus();
          go.disabled = inp.disabled = true;
          const answer = inp.value;
          inp.value = '';
          await finish({ id: signing, answer }, err);
          go.disabled = inp.disabled = false;
        }, 'primary');
        inp.onkeydown = (ev) => { if (ev.key === 'Enter' && !imeKey(ev)) { ev.preventDefault(); go.click(); } };
        const row = h('div', 'login-row');
        row.append(inp, go);
        steps.append(row);
        inp.focus();
      } else steps.append(button('I have signed in', () => finish({ id: signing }, err), 'primary'));
      steps.append(err, button('Cancel', () => { if (signing) void op('loginCancel', { id: signing }); signing = null; draw(); }));
    }
    async function finish(args, err) {
      err.textContent = '';
      const r = await op('login', args, (why) => { err.textContent = why; });
      if (r?.done) { signing = null; onChange(); draw(); }
    }
  }
  void draw();
  return {
    // The engine says its account changed (signed in from the browser, or out elsewhere): a sign-in waiting ends.
    changed() {
      if (!live()) return;
      if (signing) return void op('login', { id: signing }, () => {}).then((r) => { if (r?.done) { signing = null; onChange(); draw(); } });
      draw();
    },
  };
}
