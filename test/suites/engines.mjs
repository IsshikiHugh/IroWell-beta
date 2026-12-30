// No browser, no daemon: the contract between IroWell and its engines (server/engines). The contract holds together,
// a declaration that doesn't fit is refused, what Claude and Codex declare fits, and docs/engines.md is up to date.
import fs from 'node:fs';
import { check, finish } from '../lib.mjs';
import { AREAS, EVENTS, FEATURES, OPS, TOOLS, WITHOUT, accessProblem, accessValueProblem, eventProblem, featuresOf, mismatch, no, todo } from '../../server/engines/contract.mjs';
import { declarationProblems, defineEngine, operationProblems, supports, whyNot } from '../../server/engines/registry.mjs';
import { ENGINES, FILE, matrix } from '../../server/engines/matrix.mjs';

const ids = Object.keys(FEATURES);
// JavaScript with its comments blanked out (strings and regular expressions kept), line for line.
function codeOf(src) {
  let out = '', i = 0, prev = '';
  while (i < src.length) {
    const c = src[i], d = src[i + 1];
    if (c === '/' && d === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
    if (c === '/' && d === '*') { const end = src.indexOf('*/', i + 2), to = end < 0 ? src.length : end + 2; out += src.slice(i, to).replace(/[^\n]/g, ' '); i = to; continue; }
    if (c === '"' || c === "'" || c === '`' || (c === '/' && /[(,=:[!&|?{};+\-*%<>~^]|^$|return$/.test(prev))) {
      let j = i + 1, cls = false;
      while (j < src.length && (src[j] !== c || cls)) { if (src[j] === '\\') j++; else if (c === '/' && src[j] === '[') cls = true; else if (c === '/' && src[j] === ']') cls = false; else if (c !== '`' && src[j] === '\n') break; j++; }
      out += src.slice(i, j + 1); i = j + 1; prev = 'x'; continue;
    }
    out += c; i++;
    if (!/\s/.test(c)) prev = /\w/.test(c) ? (/\w/.test(prev.slice(-1)) ? prev + c : c) : c;
  }
  return out;
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// The problems are exactly these (each a pattern), and every one is there.
const exactly = (problems, ...patterns) => problems.length === patterns.length && patterns.every((p) => problems.some((x) => p.test(x)));

// ---- the contract itself ----
{
  const bad = ids.filter((id) => { const f = FEATURES[id]; return !AREAS[f.area] || !f.shows || !!f.required === !!f.without || (f.without && !WITHOUT[f.without.how]) || (['fallback', 'note'].includes(f.without?.how) && !f.without.text); });
  check(ids.length > 30 && !bad.length, `every feature says what it shows and what the page does without it${bad.length ? ': not ' + bad.join(', ') : ''}`);

  // One sample of each kind of event, so nothing in the list is unreachable.
  const item = (kind, own) => ({ type: 'item', id: 'i', turn: 't', kind, phase: 'end', ...own });
  const tool = (name, own) => item('tool', { tool: name, name: 'X', ...own });
  const events = [
    { type: 'session', id: 'n' }, { type: 'turn.start', turn: 't', by: 'user' }, item('user', { text: 'hi' }), item('text', { text: 'hello', parent: 'p' }), item('thinking', {}), item('note', { source: 'task', title: 'x', exit: 0 }),
    tool('command', { command: 'ls', describe: 'List files', exit: 0 }), tool('read', { path: '/a' }), tool('edit', { files: [{ path: '/a', how: 'change', diff: '@@' }] }),
    tool('search', { query: 'x' }), tool('fetch', { url: 'https://example.com' }), tool('websearch', { query: 'x' }), tool('agent', { prompt: 'x', agent: 'explorer' }),
    tool('mcp', { server: 's', input: { a: 1 } }), tool('skill', { skill: 's' }), tool('other', { input: 'x' }),
    ...['text', 'thinking', 'output'].map((of) => ({ type: 'delta', item: 'i', of, text: 'x' })),
    { type: 'turn.end', turn: 't', how: 'done', tokens: { input: 1, output: 2 } },
    { type: 'ask', id: 'a', kind: 'permission', text: 'Run ls?', choices: [{ id: 'yes', label: 'Allow', tone: 'allow' }] },
    { type: 'ask', id: 'a', kind: 'question', questions: [{ id: 'q', text: 'Which?', options: [{ id: '1', label: 'One' }] }] },
    { type: 'ask', id: 'a', kind: 'form', text: 'Sign in', url: 'https://example.com' },
    { type: 'ask.done', id: 'a', how: 'answered', answers: { q: ['1'] } },
    ...['info', 'hook', 'retry', 'denied', 'compacted'].map((code) => ({ type: 'notice', code, level: 'info', text: 'x' })),
    { type: 'context', used: 1, max: 2 }, { type: 'tasks', tasks: [{ id: '1', text: 'x', kind: 'command', state: 'running' }] },
    { type: 'limits', windows: [{ id: '5h', label: '5 hours', used: 20 }] }, { type: 'account', account: { signedIn: true } },
    { type: 'settings', settings: { model: 'm', access: { mode: 'auto' } } }, { type: 'title', text: 'x' }, { type: 'suggestion', text: 'x' }, { type: 'gone', why: 'x' },
  ];
  const wrong = events.map(eventProblem).filter(Boolean);
  const unseen = [...Object.keys(EVENTS).filter((t) => !events.some((e) => e.type === t)), ...TOOLS.filter((t) => !events.some((e) => e.tool === t))];
  check(!wrong.length && !unseen.length, `a sample of every event fits${wrong.length || unseen.length ? ': ' + [...wrong, ...unseen].join('; ') : ''}`);

  // (a field of its own called like one that every event or item has would overwrite it)
  const clash = Object.entries(EVENTS.item.shapes).filter(([, s]) => s.type?.$one?.[0] !== 'item' || s.id !== 'str' || s.turn !== 'str' || !s.kind?.$one || !s.phase?.$one || ['type', 'id', 'turn', 'kind', 'phase'].some((k) => `${k}?` in s)).map(([k]) => k);
  check(!clash.length, `no item's own field is called like one that all have${clash.length ? `: ${clash.join(', ')}` : ''}`);

  // Features without an interface would be promises nobody can keep, and the other way round.
  const reached = new Set([...events.flatMap(featuresOf), ...Object.values(OPS).flatMap((o) => [...o.for, ...Object.values(o.uses)])]);
  const loose = ids.filter((id) => !reached.has(id)), unknown = [...reached].filter((id) => !FEATURES[id]);
  check(!loose.length && !unknown.length, `every feature has an operation, an argument or an event, and no other ones${loose.length || unknown.length ? `: ${loose.join(', ')} / ${unknown.join(', ')}` : ''}`);
  const noArg = Object.entries(OPS).flatMap(([name, o]) => Object.keys(o.uses).filter((a) => !(a in o.args) && !(`${a}?` in o.args)).map((a) => `${name}.${a}`));
  check(!noArg.length, `the arguments tied to a feature exist${noArg.length ? ': not ' + noArg.join(', ') : ''}`);

  check(/item tool:read\.lease: not in the contract/.test(eventProblem(tool('read', { path: '/a', lease: 1 }))) && /missing/.test(eventProblem(tool('read', {})))
    && /not in the contract/.test(eventProblem({ type: 'codex_item' })) && /not in the contract/.test(eventProblem(tool('toString', {}))) && /not in the contract/.test(eventProblem(null)),
    'an event with a field of one engine’s own, without a field, or of an unknown kind does not fit');
  check(/turn\.end\.tokens: missing/.test(eventProblem({ type: 'turn.end', turn: 't', how: 'done' })), 'a turn that does not say what it used does not fit');
  check(mismatch({ a: [1, 'x'] }, { a: { $list: 'num' } }) === 'value.a[1]: not a number' && mismatch(NaN, 'num') && mismatch([], {}) && !mismatch({}, { 'a?': 'str' }), 'a value that does not fit says where');
}

// ---- permissions: one control with k groups ----
{
  const o = (id, own = {}) => ({ id, label: id, ...own });
  const one = { groups: [{ id: 'mode', label: 'Mode', options: [o('ask', { cycle: true }), o('auto', { cycle: true }), o('open', { confirm: 'Sure?' })] }], default: { mode: 'auto' } };
  const two = { groups: [{ id: 'work', label: 'Work mode', options: [o('do', { cycle: true }), o('plan', { cycle: true })] }, { id: 'access', label: 'Permissions', options: [o('read'), o('full', { disabled: 'managed' })] }], default: { access: 'read' } };
  check(!accessProblem(one) && !accessValueProblem(one, { mode: 'open' }), 'one group of options');
  check(!accessProblem(two) && !accessValueProblem(two, { work: 'plan', access: 'read' }), 'two groups, each with its own choice');
  check(/access: missing/.test(accessValueProblem(two, { work: 'plan' })) && /managed/.test(accessValueProblem(two, { work: 'do', access: 'full' })) && /no option x/.test(accessValueProblem(one, { mode: 'x' })) && /no group y/.test(accessValueProblem(one, { y: 'x' })),
    'a choice that leaves a group out, is disabled or does not exist is refused');
  check(/at least one/.test(accessProblem({ groups: [] })) && /two groups/.test(accessProblem({ groups: [one.groups[0], one.groups[0]] })) && /two options/.test(accessProblem({ groups: [{ id: 'm', label: 'M', options: [o('a'), o('a')] }] }))
    && /one group only/.test(accessProblem({ groups: [one.groups[0], two.groups[0]] })) && /no option z/.test(accessProblem({ ...one, default: { mode: 'z' } })), 'a control that makes no sense is refused');
}

// ---- declarations and operations ----
{
  const all = Object.fromEntries(ids.map((id) => [id, true]));
  const base = { id: 'x', label: 'X', vendor: 'Y', env: ['X_SESSION'] };
  const less = (own) => ({ ...base, supports: { ...all, ...own } });
  check(!declarationProblems(less({})).length && !declarationProblems(less({ fork: no('can’t'), compact: todo('later') })).length, 'a complete declaration is taken');
  check(exactly(declarationProblems(less({ fork: undefined, compact: false, side: no(''), 'turn.send': no('can’t'), telepathy: true })), /^fork: not answered/, /^compact: answer/, /^side: answer/, /^turn\.send: .*without it/, /^telepathy: no such/),
    'one left open, without a reason, without a required feature or with an unknown one is not');
  check(exactly(declarationProblems(less({ 'item.tool': no('x') })), /^item\.subagent: not without item\.tool/), 'nor one with a feature that needs a missing one');
  check(exactly(declarationProblems({ ...less({}), vendor: '', quirks: {}, create: 1 }), /^vendor: missing/, /^quirks: not in the contract/, /^create: not a function/), 'nor one with fields of its own');
  check(exactly(declarationProblems({ ...less({}), env: undefined, packages: [] }), /^packages: not a list/, /^env: missing/) && !declarationProblems({ ...less({ tasks: no('x') }), env: undefined, packages: ['x-runtime'] }).length,
    'packages: npm names, if any; env: the variables of its processes, with tasks');
  let threw = '';
  try { defineEngine(less({ fork: undefined })); } catch (e) { threw = e.message; }
  check(/engine x doesn't fit the contract:\n {2}fork: not answered/.test(threw), 'registering it fails and says why');

  const some = defineEngine(less({ fork: no('can’t'), 'ask.permission': no('x'), 'ask.question': no('x'), compact: todo('later') }));
  const api = (scope) => Object.fromEntries(Object.entries(OPS).filter(([, o]) => o.scope === scope && o.for.some((f) => supports(some, f))).map(([n]) => [n, () => {}]));
  check(!operationProblems(some, 'engine', api('engine')).length && !operationProblems(some, 'session', api('session')).length && !api('engine').fork && !api('session').answer, 'operations follow the declaration');
  const { send, ...rest } = api('session');
  check(send && exactly(operationProblems(some, 'session', { ...rest, compact() {}, lease() {} }), /^send: missing/, /^compact: there, though/, /^lease: no such/), 'one missing, one too many and one unknown are reported');
  let asked = '';
  try { supports(some, 'forc'); } catch (e) { asked = e.message; }
  check(whyNot(some, 'fork') === 'can’t' && whyNot(some, 'side') === '' && /no such feature: forc/.test(asked), 'asking about a feature gives the reason, and a typo fails');
}

// ---- the engines there are ----
const base = () => ({ id: 'x', label: 'X', vendor: 'Y', env: ['X_SESSION'], supports: Object.fromEntries(ids.map((id) => [id, true])) });
check(same(ENGINES.map((e) => e.id), ['claude', 'codex', 'gemini']) && ENGINES.every((e) => !declarationProblems(e).length), 'what Claude, Codex and Gemini declare fits');
check(fs.readFileSync(FILE, 'utf8') === matrix(), 'docs/engines.md is up to date (else: node server/engines/matrix.mjs)');
check(exactly(declarationProblems({ ...base(), icon: '<img src=x>' }), /^icon: not an SVG/) && !declarationProblems({ ...base(), icon: '<svg viewBox="0 0 24 24"></svg>' }).length, 'an icon is an SVG or nothing');

// ---- the page knows no engine by name ----
// What the page does follows from each engine's declaration alone: its code (outside comments) names no engine there is,
// by its id, label or vendor.
{
  const UI = new URL('../../client/ui/', import.meta.url);
  const names = [...new Set(ENGINES.flatMap((e) => [e.id, e.label, e.vendor]))];
  const found = [];
  for (const f of fs.readdirSync(UI).filter((f) => f.endsWith('.js'))) {
    codeOf(fs.readFileSync(new URL(f, UI), 'utf8')).split('\n').forEach((line, i) => {
      for (const n of names) if (new RegExp(`\\b${n}\\b`, 'i').test(line)) found.push(`${f}:${i + 1} ${n}`);
    });
  }
  check(!found.length, `the page's code names no engine${found.length ? ': ' + found.join(', ') : ''}`);
}

finish();
