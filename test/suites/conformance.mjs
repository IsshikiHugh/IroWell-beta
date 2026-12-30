// No browser, no daemon: every engine does what the contract says (test/conformance.mjs). The fake one does so with
// everything, and with each feature switched off in turn, so that what the page is tested with keeps the same rules as
// the engines it stands for; and a fake that breaks a rule is caught.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { REPO, check, finish, log } from '../lib.mjs';
import { conformance } from '../conformance.mjs';
import { FEATURES } from '../../server/engines/contract.mjs';
import { follow } from '../../server/engines/order.mjs';
import { openEngine } from '../../server/engines/registry.mjs';
import { fakeEngine } from '../../server/engines/fake/index.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iro-conf-'));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
let n = 0;
const folder = () => { const d = path.join(dir, String(++n)); fs.mkdirSync(d); return d; };

// How to make the fake do each thing.
const kit = () => ({
  home: folder(), cwd: folder(), check,
  words: 'all of it works', say: {
    text: 'Reply with just: all of it works', slow: 'Work for 60000', fail: 'Fail', given: 'What were you given?', thinking: 'Think, then say hello', tool: 'Run `ls`', subagent: 'Use an agent',
    notice: 'Show a notice', permission: 'Ask before rm', question: 'Ask me', task: 'Leave a server running',
  },
  given: (text) => { const g = JSON.parse(text); return { instructions: g.instructions, skills: JSON.stringify(g.skills), tools: g.tools?.name, notes: (g.notes || []).join('\n'), images: g.images.length }; },
  taskEnv: (id) => ({ FAKE_SESSION: id }),
  signIn: [{ method: 'browser' }, { answer: 'ok' }],
});

{
  const { unseen } = await conformance(fakeEngine(), kit());
  check(!unseen.filter((t) => t !== 'gone').length, `the fake reports every kind of event${unseen.length ? ` (but ${unseen.join(', ')})` : ''}`);
}

// Each feature off in turn: the rest goes on as it should. (One line per feature here, the details only when it fails.)
for (const f of Object.keys(FEATURES).filter((x) => !FEATURES[x].required)) {
  const bad = [];
  await conformance(fakeEngine({ id: `without ${f}`, without: [f] }), { ...kit(), check: (ok, text) => { if (!ok) bad.push(text); } });
  check(!bad.length, `without ${f}, the rest works${bad.length ? `: ${bad.join(' | ')}` : ''}`);
}

// Codex, through the stand-in for its app-server (test/fixtures/codex-app-server.mjs).
{
  const state = folder(), bin = folder(), skills = folder(), cwd = folder();
  fs.writeFileSync(path.join(bin, 'npm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 }); // (installing over it: nothing is fetched)
  fs.mkdirSync(path.join(skills, 'ports'));
  const skill = { name: 'ports', description: 'Opens a port of this machine', path: path.join(skills, 'ports', 'SKILL.md') };
  fs.writeFileSync(skill.path, '---\nname: ports\ndescription: Opens a port of this machine\n---\n');
  Object.assign(process.env, { IRO_TEST_CODEX_BIN: path.join(REPO, 'test', 'fixtures', 'codex-app-server.mjs'), IRO_TEST_CODEX_STATE: state, CODEX_HOME: folder(), IRO_NO_LOCAL_CODEX: '1', PATH: `${bin}:${process.env.PATH}` });
  const { default: codex } = await import('../../server/engines/codex/index.mjs');
  const { unseen } = await conformance(codex, {
    home: path.join(folder(), 'engines', 'codex'), cwd, check, skill,
    words: 'all of it works', say: { text: 'Say all of it works', slow: 'stream-hold', fail: 'fail', given: 'given', thinking: 'think', tool: 'run', subagent: 'spawn', notice: 'retry', permission: 'approve', question: 'question', task: 'background' },
    given: (text) => { const g = JSON.parse(text); return { instructions: g.instructions, skills: JSON.stringify(g.skills), tools: (g.tools || []).join(' '), notes: g.notes.join('\n'), images: g.images }; },
    taskEnv: (id) => ({ CODEX_THREAD_ID: id }),
    signIn: [{ method: 'key' }, { answer: 'sk-conformance' }],
  });
  log(`codex: never reported ${unseen.join(', ') || 'nothing'}`);
}

// Gemini, through the stand-in for `agy` and `agy acp` (test/fixtures/gemini-acp-server.mjs).
{
  const state = folder(), home = folder(), appData = path.join(home, 'antigravity-cli'), cwd = folder();
  fs.mkdirSync(appData, { recursive: true });
  Object.assign(process.env, { IRO_TEST_GEMINI_BIN: path.join(REPO, 'test', 'fixtures', 'gemini-acp-server.mjs'), IRO_TEST_GEMINI_STATE: state, IRO_TEST_GEMINI_HOME: home, IRO_TEST_GEMINI_APP_DATA: appData, IRO_NO_LOCAL_GEMINI: '1' });
  const { default: gemini } = await import('../../server/engines/gemini/index.mjs');
  const { unseen } = await conformance(gemini, {
    home: path.join(folder(), 'engines', 'gemini'), cwd, check,
    words: 'all of it works', say: { text: 'Say all of it works', slow: 'stream-hold', fail: 'fail', given: 'given', thinking: 'think', tool: 'run', permission: 'approve' },
    given: (text) => { const g = JSON.parse(text); return { instructions: g.instructions, skills: g.skills, tools: (g.tools || []).join(' '), notes: (g.notes || []).join('\n'), images: g.images }; },
    signIn: [{ method: 'google' }, { answer: 'auth-code-ok' }],
  });
  log(`gemini: never reported ${unseen.join(', ') || 'nothing'}`);
}

// ---- what breaks a rule is caught ----
{
  const rules = (...list) => { const step = follow(); return list.map((e) => step(e)).find(Boolean) || ''; };
  const start = { type: 'turn.start', turn: 't', by: 'user' }, end = { type: 'turn.end', turn: 't', how: 'done', tokens: { input: 1, output: 1 } };
  const item = (phase, own = {}) => ({ type: 'item', id: 'i', turn: 't', kind: 'text', phase, text: '', ...own });
  const delta = { type: 'delta', item: 'i', of: 'text', text: 'ab' };
  const ask = { type: 'ask', id: 'a', kind: 'permission', turn: 't', text: 'x', choices: [] };
  for (const [what, re, ...list] of [
    ['a second turn while one runs', /while t runs/, start, { ...start, turn: 'u' }],
    ['an end without a turn', /none runs/, end],
    ['two ends', /none runs/, start, end, end],
    ['a step after the turn', /is over/, start, end, item('end')],
    ['a step left open', /item i open/, start, item('start'), end],
    ['a step that goes on after its end', /after its end/, start, item('end'), item('update')],
    ['a step that becomes another kind', /began as text/, start, item('start'), item('end', { kind: 'thinking' })],
    ['pieces that are not the text', /another text/, start, item('start'), delta, item('end', { text: 'xyz' })],
    ['pieces of nothing', /did not start/, start, delta],
    ['a step inside nothing', /inside p/, start, item('end', { parent: 'p' })],
    ['a request left open', /request a open/, start, ask, end],
    ['a request settled twice', /settled twice/, start, ask, { type: 'ask.done', id: 'a', how: 'gone' }, { type: 'ask.done', id: 'a', how: 'gone' }],
    ['a failure without a reason', /without saying why/, start, { ...end, how: 'failed' }],
    ['anything after the session is gone', /after the session was gone/, { type: 'gone', why: 'x' }, start],
  ]) { const got = rules(...list); check(re.test(got), `${what} is out of order${re.test(got) ? '' : `: got “${got}”`}`); }
  check(!rules(start, item('start'), delta, item('end', { text: 'abc' }), ask, { type: 'ask.done', id: 'a', how: 'answered' }, end, { ...start, turn: 'u' }, { ...end, turn: 'u' }), 'two turns as they should be are not');
}
{
  const seen = [], wrong = [];
  let given;
  const engine = fakeEngine({ without: ['notice', 'fork'], script: [{ match: /^crash/, steps: [{ text: 'a' }, { crash: 'out of memory' }] }] });
  const api = openEngine({ ...engine, create(host) { given = host; return { ...engine.create(host), odd() {} }; } },
    { home: folder(), log() {}, narrow() {}, event: (sid, e) => seen.push(e) }, (t) => wrong.push(t));
  check(wrong.length === 1 && /^odd: no such engine operation/.test(wrong[0]), 'an operation the contract does not have is reported');
  check(!('fork' in api) && !('odd' in api), 'and not offered');
  const args = { sid: 's1', cwd: dir, instructions: '', skills: [], tools: { name: 'irowell', command: 'true', args: [], env: {} } };
  const s = await api.start(args);
  const why = async (p) => { try { await p; return ''; } catch (e) { return e.message; } };
  check(/open already/.test(await why(api.start(args))), 'a session is opened once');
  check(/not in the contract/.test(await why(s.send({ text: 'x', lease: 1 }))) && /text: missing/.test(await why(s.send({}))), 'an operation called wrongly is refused');
  wrong.length = seen.length = 0;
  for (const [sid, e] of [['s1', { type: 'codex_item' }], ['s1', { type: 'notice', code: 'hook', level: 'info', text: 'x' }], ['nobody', { type: 'title', text: 'x' }], [null, { type: 'title', text: 'x' }]]) given.event(sid, e);
  check(!seen.length && wrong.length === 4 && /codex_item.*not in the contract/.test(wrong[0]) && /notice is not supported/.test(wrong[1]) && /not open/.test(wrong[2]) && /no session/.test(wrong[3]), 'an event that is unknown, not declared or of no open session goes no further');
  given.narrow('s1', 'fork', 'x');
  given.narrow('s1', 'rewind', 'an old format');
  check(wrong.length === 5 && api.missing('rewind', 's1') === 'an old format' && !api.missing('rewind') && /an old format/.test(await why(s.rewind({ to: 'x' }))), 'a session can do less than its engine, not more');
  await s.send({ text: 'crash' });
  for (let i = 0; i < 200 && !seen.some((e) => e.type === 'gone'); i++) await new Promise((r) => setTimeout(r, 10));
  const last = seen.slice(-2);
  check(last[0].type === 'turn.end' && last[0].how === 'failed' && last[1].type === 'gone' && last[1].why === 'out of memory', 'an engine that dies ends its turn first and says it is gone');
}
finish();
