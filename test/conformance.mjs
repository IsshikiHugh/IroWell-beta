// Does an engine do what the contract says (server/engines/contract.mjs)? The same script for every engine: what it
// declares is tried, one check per feature; what it doesn't is refused. Used by test/suites/conformance.mjs.
//
//   await conformance(engine, kit)
//
// The kit says how to make this engine do each thing (its stand-in is scripted to):
//   home, cwd    folders of its own
//   env          the sessions' environment
//   say          what to send for it to do a thing: { text, thinking, tool, images, question, … } (SAY below)
//   given        (reply text) → what the model was given, after `say.given`: { instructions, skills, tools (the names of
//                its MCP servers IroWell gave it, in a line), notes, images }
//   taskEnv      (native id) → the environment of a process the session left running
//   skill        a skill of its own, when it has to be on disk ({ name, description, path }; none: a made-up one)
//   signIn       the answers the sign-in wants, one per step: { method } or { answer }
//   install      takes the installed engine away first (none: installing over it is tried)
//   check        (ok, text)
import { EVENTS, FEATURES, OPS, accessProblem, accessValueProblem, eventProblem } from '../server/engines/contract.mjs';
import { follow } from '../server/engines/order.mjs';
import { openEngine, supports } from '../server/engines/registry.mjs';

export const SAY = {
  text: 'answers with `text`’s own words (kit.words)', slow: 'works for a minute', fail: 'the turn fails', given: 'answers with what it was given',
  thinking: 'thinks, then answers', tool: 'uses a tool', subagent: 'a subagent uses a tool', notice: 'a notice of its own', permission: 'asks before a tool', question: 'asks a question', task: 'leaves something running',
};
const IMAGE = { type: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==' };
const SKILL = { name: 'ports', description: 'Opens a port of this machine', path: '/skills/ports/SKILL.md' };
// IroWell's tools (no daemon answers them here: the model is only given them).
const TOOLS = { name: 'irowell', command: process.execPath, args: [new URL('../server/tools.mjs', import.meta.url).pathname], env: { IRO_SID: 'none' } };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export async function conformance(engine, { home, cwd, env, say, words, given, taskEnv, signIn, install, check, skill = SKILL, ms = 10000 }) {
  const has = (f) => supports(engine, f);
  const problems = [], narrowed = [], events = []; // events: { sid, e }
  const wakes = new Set();
  const host = {
    home, log() {}, narrow: (...a) => narrowed.push(a), skills: () => [],
    event(sid, e) { events.push({ sid, e }); for (const w of wakes) w(); },
  };
  const api = openEngine(engine, host, (text) => problems.push(text));
  let n = 0;
  const NEW = () => ({ sid: `s${++n}`, cwd, instructions: 'Write in blocks, says IroWell.', skills: [skill], tools: TOOLS, ...(env ? { env } : {}) });
  const of = (sid) => events.filter((x) => x.sid === sid).map((x) => x.e);
  const until = (test, what) => new Promise((resolve, reject) => {
    const look = () => { let v; try { v = test(); } catch (e) { v = null; stop(); return reject(e); } if (v) { stop(); resolve(v); } };
    const stop = () => { wakes.delete(look); clearTimeout(t); };
    const t = setTimeout(() => { stop(); reject(new Error(`waited in vain for ${what}`)); }, ms);
    wakes.add(look);
    look();
  });
  const ended = (sid, turn) => until(() => of(sid).find((e) => e.type === 'turn.end' && e.turn === turn), 'the end of the turn');
  const ask = async (s, sid, text, more = {}) => { const { turn } = await s.send({ text, ...more }); const end = await ended(sid, turn); return { turn, end, items: items(of(sid), turn) }; };
  // The items of a turn (none: all), as they ended.
  const items = (list, turn) => list.filter((e) => e.type === 'item' && e.phase === 'end' && (!turn || e.turn === turn));
  const bare = (list) => list.map(({ at, ...e }) => e);
  const textOf = (list) => list.filter((e) => e.kind === 'text').map((e) => e.text).join('\n');
  const idOf = (sid) => until(() => of(sid).filter((e) => e.type === 'session').at(-1), 'the session’s id').then((e) => e.id);
  const fails = async (p) => { try { await p; return ''; } catch (e) { return e.message || 'failed'; } };
  // One check: `what` holds if `run` finds nothing wrong (a text) and the engine broke no rule meanwhile.
  const test = async (feature, what, run) => {
    const before = problems.length;
    let why;
    try { why = await run(); } catch (e) { why = e.message; }
    const broken = problems.slice(before);
    const bad = [why, ...broken].filter(Boolean);
    check(!bad.length, `${engine.id} · ${feature}: ${what}${bad.length ? ` — ${bad.slice(0, 4).join('; ')}` : ''}`);
  };
  // One for a feature: only when the engine has it.
  const may = (feature, what, run) => (has(feature) ? test(feature, what, run) : null);
  const needs = (ok, why) => (ok ? '' : why);

  // ---- what every engine does ----
  await test('contract', 'its operations are the ones it declares', async () => problems.splice(0).join('; '));
  await test('runtime', 'is installed', async () => { const r = await api.runtime(); return needs(r.ok && r.version, r.why || 'no version'); });

  const A = NEW(), s = await api.start(A);
  let first;
  await test('turn.send', 'a message gives one turn: the message, the reply, the end with its tokens', async () => {
    first = await ask(s, A.sid, say.text, { notes: ['a note from IroWell'] });
    const list = of(A.sid).filter((e) => e.turn === first.turn);
    return needs(list[0]?.type === 'turn.start' && list[0].by === 'user', 'no turn.start by the user')
      || needs(first.items[0]?.kind === 'user' && first.items[0].text === say.text, `the turn doesn't begin with the message alone: ${JSON.stringify(first.items[0])}`)
      || needs(textOf(first.items).includes(words), `the reply is ${JSON.stringify(textOf(first.items))}`)
      || needs(first.end.how === 'done' && first.end.tokens.output > 0, `it ended ${JSON.stringify(first.end)}`)
      || needs(first.end.tokens.input >= (first.end.tokens.cached || 0) + (first.end.tokens.written || 0) && first.end.tokens.output >= (first.end.tokens.thinking || 0), `its tokens don't add up: ${JSON.stringify(first.end.tokens)}`);
  });
  const id = await idOf(A.sid);
  await test('session.start', 'the model is given the instructions, the skills and the notes', async () => {
    const r = given(textOf((await ask(s, A.sid, say.given, { notes: ['mind the gap'] })).items));
    return needs(r.instructions.includes(A.instructions), 'no instructions') || needs(r.skills.includes(skill.path), 'no skills') || needs(r.notes.includes('mind the gap'), 'no notes');
  });
  await test('session.tools', 'the model is given IroWell’s tools', async () => {
    const r = given(textOf((await ask(s, A.sid, say.given)).items));
    return needs(String(r.tools || '').split(/[\s,]+/).includes(TOOLS.name), `it was given ${JSON.stringify(r.tools)}`);
  });
  await test('turn.send', 'the next message is taken the moment the turn before it ends', async () => {
    const { turn } = await s.send({ text: say.text });
    const next = await new Promise((resolve) => {
      const look = () => { if (!of(A.sid).some((e) => e.type === 'turn.end' && e.turn === turn)) return; wakes.delete(look); resolve(s.send({ text: say.text }).catch((e) => e)); };
      wakes.add(look);
      look();
    });
    return next instanceof Error ? `refused: ${next.message}` : needs((await ended(A.sid, next.turn)).how === 'done', 'it failed');
  });
  await test('turn.interrupt', 'stops the turn, which says so, and the next message works', async () => {
    const { turn } = await s.send({ text: say.slow });
    await until(() => of(A.sid).some((e) => e.type === 'item' && e.turn === turn && e.kind !== 'user'), 'the first step');
    await s.interrupt();
    const { how } = await ended(A.sid, turn);
    const next = await ask(s, A.sid, say.text);
    return needs(how === 'interrupted', `it ended ${how}`) || needs(textOf(next.items).includes(words), 'the next message got no answer');
  });
  await test('turn.end', 'a turn that fails says why, and the next message works', async () => {
    const { end } = await ask(s, A.sid, say.fail);
    const next = await ask(s, A.sid, say.text);
    return needs(end.how === 'failed' && end.error, `it ended ${JSON.stringify(end)}`) || needs(next.end.how === 'done', 'the next message failed');
  });

  // ---- the conversation ----
  const deltas = (sid, turn, what) => { const ids = new Set(items(of(sid), turn).map((i) => i.id)); return of(sid).filter((e) => e.type === 'delta' && e.of === what && ids.has(e.item)); };
  await may('stream.text', 'the reply comes in pieces, which make up the whole', async () => {
    const r = await ask(s, A.sid, say.text), i = r.items.find((x) => x.kind === 'text'), got = deltas(A.sid, r.turn, 'text').filter((d) => d.item === i.id).map((d) => d.text).join('');
    return needs(got === i.text, `the pieces make ${JSON.stringify(got)}`);
  });
  await may('item.thinking', 'thinking is a step of its own', async () => needs((await ask(s, A.sid, say.thinking)).items.some((i) => i.kind === 'thinking'), 'no thinking step'));
  await may('item.tool', 'a tool is a step, with what it was asked and whether it failed', async () => {
    const i = (await ask(s, A.sid, say.tool)).items.find((x) => x.kind === 'tool');
    return needs(i, 'no tool step') || needs(!i.failed, 'it says it failed');
  });
  await may('item.subagent', 'a subagent’s steps name the step they are inside', async () => {
    const r = await ask(s, A.sid, say.subagent), agent = r.items.find((i) => i.tool === 'agent');
    return needs(agent, 'no agent step') || needs(r.items.some((i) => i.parent === agent.id), 'none is inside it');
  });
  await may('notice', 'what it has to say besides the reply is a notice', async () => { const r = await ask(s, A.sid, say.notice); return needs(of(A.sid).some((e) => e.type === 'notice' && e.turn === r.turn), 'no notice'); });
  await may('input.images', 'an image reaches the model, and stays with the message', async () => {
    const r = await ask(s, A.sid, say.given, { images: [IMAGE] });
    return needs(r.items[0].images?.length === 1, 'the message has none') || needs(given(textOf(r.items)).images === 1, 'the model got none');
  });

  // ---- requests ----
  const request = async (text, kind) => { const { turn } = await s.send({ text }); return { turn, q: await until(() => of(A.sid).find((e) => e.type === 'ask' && e.kind === kind && e.turn === turn), `a ${kind} request`) }; };
  const settled = (q) => until(() => of(A.sid).find((e) => e.type === 'ask.done' && e.id === q.id), 'the request’s end');
  await may('ask.permission', 'a yes, a no with what to do instead, and an interruption each settle it', async () => {
    const pick = (q, tone) => q.choices.find((c) => c.tone === tone)?.id;
    const yes = await request(say.permission, 'permission');
    if ((has('item.tool') && !yes.q.item) || !pick(yes.q, 'allow') || !pick(yes.q, 'deny')) return `it asks ${JSON.stringify(yes.q)}`;
    await s.answer({ id: yes.q.id, choice: pick(yes.q, 'allow') });
    const a = await settled(yes.q);
    await ended(A.sid, yes.turn);
    const no = await request(say.permission, 'permission');
    await s.answer({ id: no.q.id, choice: pick(no.q, 'deny'), reason: 'look first' });
    const b = await settled(no.q);
    await ended(A.sid, no.turn);
    const gone = await request(say.permission, 'permission');
    await s.interrupt();
    const c = await settled(gone.q);
    await ended(A.sid, gone.turn);
    const tool = (r) => items(of(A.sid), r.turn).find((i) => i.id === r.q.item);
    return needs(a.how === 'answered' && a.choice === pick(yes.q, 'allow') && b.choice === pick(no.q, 'deny') && b.reason === 'look first' && c.how === 'gone', JSON.stringify([a, b, c]))
      || (has('item.tool') && needs(!tool(yes)?.failed && tool(no)?.failed, 'the refused tool doesn’t say it failed'));
  });
  await may('ask.question', 'an answer reaches the model, and a question can be skipped', async () => {
    const one = await request(say.question, 'question'), { id: key, options } = one.q.questions[0];
    await s.answer({ id: one.q.id, answers: { [key]: [options[0].id] } });
    const a = await settled(one.q);
    await ended(A.sid, one.turn);
    const two = await request(say.question, 'question');
    await s.answer({ id: two.q.id });
    const b = await settled(two.q);
    await ended(A.sid, two.turn);
    const reply = textOf(items(of(A.sid), one.turn));
    return needs(same(a.answers, { [key]: [options[0].id] }) && !b.answers, JSON.stringify([a, b])) || needs(reply.includes(options[0].id) || reply.includes(options[0].label), `the reply is ${JSON.stringify(reply)}`);
  });

  // ---- configuration ----
  const settings = (sid) => of(sid).filter((e) => e.type === 'settings').reduce((all, e) => ({ ...all, ...e.settings }), {});
  await may('model.list', 'the models, with the default among them', async () => { const r = await api.models({ cwd }); return needs(r.models.length && (!r.default || r.models.some((m) => m.id === r.default)), JSON.stringify(r)); });
  await may('model.switch', 'a message can go to another model', async () => {
    const { models } = await api.models({ cwd }), other = models.find((m) => m.id !== settings(A.sid).model);
    await ask(s, A.sid, say.text, { model: other.id });
    const now = settings(A.sid).model;
    return needs(now === other.id, `asked for ${other.id}, it says ${now}`);
  });
  await may('access', 'the permissions can be changed, and it says from when', async () => {
    const access = await api.access({ cwd });
    const wrong = accessProblem(access);
    if (wrong) return wrong;
    const now = settings(A.sid).access, g = access.groups[0], other = { ...now, [g.id]: g.options.find((o) => o.id !== now?.[g.id] && !o.disabled).id };
    const bad = now ? accessValueProblem(access, now) : 'the session doesn’t say what it has';
    if (bad) return bad;
    const { from } = await s.setAccess({ access: other });
    if (from === 'next') await ask(s, A.sid, say.text);
    const after = settings(A.sid).access;
    await ask(s, A.sid, say.text, { access: now });
    return needs(same(after, other), `asked for ${JSON.stringify(other)}, it says ${JSON.stringify(after)}`) || needs(same(settings(A.sid).access, now), 'a message’s own choice did nothing');
  });
  await may('input.commands', 'the commands and skills it offers', async () => { const { commands } = await api.commands({ cwd, id }); return needs(commands.length && commands.every((c) => c.name && !c.name.startsWith('/')), JSON.stringify(commands)); });
  await may('mcp.status', 'the MCP servers', async () => needs(Array.isArray((await api.mcp({ cwd })).servers), 'no list'));
  await may('mcp.manage', 'one can be added, switched off and on, signed in to, reconnected and removed', async () => {
    const find = async () => (await api.mcp({ cwd })).servers.find((x) => x.name === 'conformance');
    await api.mcpSave({ name: 'conformance', cwd, config: { url: 'https://example.com/mcp' } });
    if (!await find()) return 'the new one isn’t in the list';
    await api.mcpSwitch({ name: 'conformance', on: false, cwd });
    if ((await find()).state !== 'off') return 'it is not off';
    await api.mcpSwitch({ name: 'conformance', on: true, cwd });
    await api.mcpReconnect({ name: 'conformance' });
    if ((await find()).state === 'off') return 'it is still off';
    const { open } = await api.mcpLogin({ name: 'conformance', cwd });
    await api.mcpRemove({ name: 'conformance', cwd });
    return needs(/^https?:/.test(open), `nothing to open: ${open}`) || needs(!await find(), 'it is still there');
  });

  // ---- live ----
  await may('context', 'how full the context is, and what fills it', async () => { const r = await s.context(); return needs(r.used <= r.max && r.parts.length, JSON.stringify(r)) || needs(of(A.sid).some((e) => e.type === 'context'), 'never reported by itself'); });
  await may('side', 'a question on the side is answered, and stays out of the conversation', async () => {
    const before = of(A.sid).filter((e) => e.type === 'item' || e.type.startsWith('turn')).length, { text } = await s.side({ prompt: say.text });
    return needs(text.trim(), 'no answer') || needs(of(A.sid).filter((e) => e.type === 'item' || e.type.startsWith('turn')).length === before, 'it is in the conversation');
  });
  await may('suggest', 'a guess at the next message, after a turn', async () => { const r = await ask(s, A.sid, say.text); await until(() => of(A.sid).some((e) => e.type === 'suggestion' && (!e.turn || e.turn === r.turn)), 'a suggestion'); });
  await may('tasks', 'what runs on is listed, can be stopped, and its processes are known by their environment', async () => {
    await ask(s, A.sid, say.task);
    const tasks = () => of(A.sid).filter((e) => e.type === 'tasks').at(-1)?.tasks || [];
    const t = await until(() => tasks().find((x) => x.state === 'running'), 'a running task');
    await s.stopTask({ id: t.id });
    await until(() => !tasks().some((x) => x.id === t.id && x.state === 'running'), 'its end');
    const mine = api.ownerOf({ env: taskEnv(id) }), other = api.ownerOf({ env: { PATH: '/bin' } });
    return needs(!(mine instanceof Promise), 'whose a process is comes as a promise, not at once') || needs(mine.id === id && !other.id, JSON.stringify([mine, other]));
  });

  // ---- the same conversation, read again ----
  let kept;
  await may('history', 'it is in the list, and its steps read again are the ones that were reported', async () => {
    const { sessions } = await api.history({ cwd });
    if (!sessions.some((x) => x.id === id && x.title && x.cwd === cwd)) return `not in the list: ${JSON.stringify(sessions)}`;
    const { events: read } = await api.read({ id, cwd });
    const step = follow(), bad = read.map((e) => eventProblem(e) || step(e)).find(Boolean);
    if (bad) return `read again: ${bad}`;
    // (by when they began; live they come as they ended)
    const order = [...new Set(of(A.sid).filter((e) => e.type === 'item').map((e) => e.id))];
    const a = bare(items(of(A.sid))).sort((x, y) => order.indexOf(x.id) - order.indexOf(y.id)), b = bare(items(read)), at = a.findIndex((x, i) => !same(x, b[i]));
    if (at >= 0 || a.length !== b.length) return `step ${at}: ${JSON.stringify(a[at])} is read as ${JSON.stringify(b[at])} (${a.length} and ${b.length} steps)`;
    kept = read;
    return '';
  });
  await may('history.rename', 'a new title holds in the engine’s own list', async () => {
    await api.rename({ id, title: 'Another title', cwd });
    return needs((await api.history({ cwd })).sessions.find((x) => x.id === id).title === 'Another title', 'the title is the old one');
  });
  await may('compact', 'the context is compacted, and the line says so', async () => {
    const before = of(A.sid).length;
    await s.compact({});
    const line = await until(() => of(A.sid).slice(before).find((e) => e.type === 'notice' && e.code === 'compacted'), 'the compacted line');
    if (line.turn) await ended(A.sid, line.turn); // (an engine may compact in a turn of its own)
    return needs((await ask(s, A.sid, say.text)).end.how === 'done', 'the next message failed');
  });
  await may('rewind', 'takes back a turn and the ones after it', async () => {
    const r = await ask(s, A.sid, say.text);
    await ask(s, A.sid, say.text);
    await s.rewind({ to: r.turn });
    const next = await ask(s, A.sid, say.text);
    const turns = has('history') && (await api.read({ id, cwd })).events.filter((e) => e.type === 'turn.start').map((e) => e.turn);
    return needs(!turns || (!turns.includes(r.turn) && turns.at(-1) === next.turn), 'the turns are still there');
  });
  const B = NEW();
  await may('fork', 'a branch ends with the turn it is cut after, and the first conversation stays as it was', async () => {
    const b = await api.fork({ ...B, id, at: first.turn }), other = await idOf(B.sid);
    const r = await ask(b, B.sid, say.text);
    await b.stop();
    if (other === id) return 'it has the same id';
    if (!kept) return '';
    const turns = async (x) => (await api.read({ id: x, cwd })).events.filter((e) => e.type === 'turn.end').length;
    return needs(await turns(other) === 2 && r.end.how === 'done', `it has ${await turns(other)} turns, not 2`) || needs(await turns(id) > 2, 'the first one changed');
  });

  // ---- ending and coming back ----
  await test('session.stop', 'ends the running turn first, and nothing comes after it', async () => {
    const { turn } = await s.send({ text: say.slow });
    await s.stop();
    const count = events.length, end = of(A.sid).find((e) => e.type === 'turn.end' && e.turn === turn);
    await new Promise((r) => setTimeout(r, 100));
    return needs(end?.how === 'interrupted', `the turn ended ${JSON.stringify(end)}`) || needs(events.length === count, 'something came after') || needs(await fails(s.send({ text: 'x' })), 'a message is still taken');
  });
  const C = NEW();
  await test('session.resume', 'goes on under the same id', async () => {
    const c = await api.resume({ ...C, id });
    const r = await ask(c, C.sid, say.text), now = await idOf(C.sid);
    await c.stop();
    return needs(now === id, `the id is ${now}, it was ${id}`) || needs(textOf(r.items).includes(words), 'no answer');
  });
  await test('session.resume', 'a conversation that does not exist is refused, and the next one starts', async () => {
    const d = NEW(), why = await fails(api.resume({ ...d, id: '00000000-0000-4000-8000-000000000000' }));
    await (await api.start(d)).stop();
    return needs(why, 'it was taken');
  });

  // ---- the engine and the account ----
  await may('runtime.install', 'installs it', async () => { await install?.(); await api.install(); return needs((await api.runtime()).ok, 'it is not there'); });
  await may('usage.limits', 'the plan’s limits, in percent', async () => { const { windows } = await api.limits(); return needs(windows.every((w) => w.used >= 0 && w.used <= 100), JSON.stringify(windows)); });
  await may('usage.spend', 'what each answer used, and when; of all conversations, or of one', async () => {
    const from = Date.now() - 86400000, { rows } = await api.spend({ from }), none = await api.spend({ from: Date.now() + 86400000 });
    const one = (await api.spend({ from, id })).rows, nobody = (await api.spend({ from, id: '00000000-0000-4000-8000-000000000000' })).rows;
    return needs(rows.length && rows.every((r) => r.at > from && r.at <= Date.now() && r.tokens.input >= (r.tokens.cached || 0) + (r.tokens.written || 0) && r.tokens.output >= (r.tokens.thinking || 0)) && !none.rows.length, JSON.stringify(rows))
      || needs(one.length && one.length <= rows.length && !nobody.length, `of this conversation ${one.length} of ${rows.length}, of none ${nobody.length}`);
  });
  await may('helper.agent', 'answers by itself, asks before a tool, and leaves no conversation', async () => {
    const list = async () => (has('history') ? (await api.history({ cwd })).sessions.length : 0), before = await list(), asked = [];
    const plain = await api.agent({ prompt: say.text, cwd }), tools = await api.agent({ prompt: say.tool, cwd, tools: ['Read'], approve: async (t) => { asked.push(t.name); return 'not now'; } });
    return needs(plain.text && tools.text && asked.length, `it asked ${asked.length} times`) || needs(await list() === before, 'it is in the list of conversations');
  });
  await may('helper.agent', 'it is given IroWell’s tools, as a session is', async () => {
    const r = given((await api.agent({ prompt: say.given, cwd, sessionTools: TOOLS })).text);
    return needs(String(r.tools || '').split(/[\s,]+/).includes(TOOLS.name), `it was given ${JSON.stringify(r.tools)}`);
  });
  await may('account', 'signing out and in again, step by step', async () => {
    if (!(await api.account()).signedIn) return 'not signed in to begin with';
    await api.logout();
    if ((await api.account()).signedIn) return 'still signed in';
    let step = await api.login({});
    for (const a of signIn) step = await api.login({ ...(step.id ? { id: step.id } : {}), ...a });
    return needs(step.done && (await api.account()).signedIn, `the last step says ${JSON.stringify(step)}`);
  });

  // ---- what it hasn't ----
  await test('contract', 'what it does not support it neither offers nor reports', async () => {
    const lacks = Object.keys(FEATURES).filter((f) => !has(f));
    const offered = Object.entries(OPS).filter(([name, o]) => !o.for.some(has) && (name in api || name in s)).map(([name]) => name);
    const used = lacks.includes('access') ? '' : await (async () => {
      const x = NEW(), t = await api.start(x), args = Object.entries(OPS.send.uses).filter(([, f]) => !has(f));
      const sample = { images: [IMAGE], skills: [], model: 'x', effort: 'x', access: {} };
      const taken = [];
      for (const [a] of args) if (!await fails(t.send({ text: 'x', [a]: sample[a] }))) taken.push(a);
      await t.stop();
      return taken.length ? `it takes ${taken.join(', ')}` : '';
    })();
    return needs(!offered.length, `it has ${offered.join(', ')}`) || used || needs(lacks.every((f) => api.missing(f)), 'without a reason');
  });
  return { events: events.map((x) => x.e), narrowed, unseen: Object.keys(EVENTS).filter((t) => !events.some((x) => x.e.type === t)) };
}
