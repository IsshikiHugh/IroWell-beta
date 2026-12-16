// Takes an engine's declaration and checks it against the contract: every feature answered, nothing the contract
// doesn't have, and an operation exactly where a feature is supported. An engine that doesn't fit is refused.
// openEngine() runs one behind the same checks: IroWell can't ask it for what it doesn't support, and what it reports
// that the contract doesn't have goes no further.
import { FEATURES, HOST, OPS, accessProblem, eventProblem, featuresOf, mismatch } from './contract.mjs';
import { follow } from './order.mjs';

// (icon: optional, the vendor's mark as an SVG of 24×24 drawn in currentColor, shown on the session's row; none: its initial.
// packages: optional, for an engine that comes with IroWell: the npm packages of server/package.json that are its runtime,
// whose newest an update of the server fetches. env: with `tasks`, the environment variables by which a process says it is
// one of the engine's conversations' (what its ownerOf reads): the daemon takes them out of its own environment as it
// starts, so that what it starts isn't taken for the conversation that started the daemon.)
const KEYS = ['id', 'label', 'vendor', 'icon', 'packages', 'env', 'supports', 'create'];
const names = (x) => Array.isArray(x) && x.length > 0 && x.every((v) => typeof v === 'string' && v.trim());

// Everything wrong with a declaration, as one line each.
export function declarationProblems(engine) {
  const out = [];
  for (const k of Object.keys(engine)) if (!KEYS.includes(k)) out.push(`${k}: not in the contract`);
  for (const k of ['id', 'label', 'vendor']) if (!engine[k] || typeof engine[k] !== 'string') out.push(`${k}: missing`);
  if (engine.create !== undefined && typeof engine.create !== 'function') out.push('create: not a function');
  if (engine.icon !== undefined && !(typeof engine.icon === 'string' && /^<svg[\s>]/.test(engine.icon.trim()))) out.push('icon: not an SVG');
  const supports = engine.supports || {};
  if (engine.packages !== undefined && !names(engine.packages)) out.push('packages: not a list of npm packages');
  if (engine.env !== undefined ? !names(engine.env) : supports.tasks === true) out.push(engine.env !== undefined ? 'env: not a list of variables' : 'env: missing (tasks: the variables its ownerOf reads)');
  for (const f of Object.keys(supports)) if (!Object.hasOwn(FEATURES, f)) out.push(`${f}: no such feature`);
  for (const [f, { required, needs }] of Object.entries(FEATURES)) {
    const a = supports[f];
    if (a === undefined) out.push(`${f}: not answered`);
    else if (a !== true && !(['no', 'todo'].includes(a?.can) && typeof a.why === 'string' && a.why.trim())) out.push(`${f}: answer true, no('why') or todo('why')`);
    else if (required && a !== true) out.push(`${f}: an engine can't do without it`);
    else if (a === true) for (const n of needs || []) if (supports[n] !== true) out.push(`${f}: not without ${n}`);
  }
  return out;
}

export const supports = (engine, feature) => {
  if (!Object.hasOwn(FEATURES, feature)) throw new Error(`no such feature: ${feature}`);
  return engine.supports[feature] === true;
};
// Why a feature is missing ('' when it isn't).
export const whyNot = (engine, feature) => (supports(engine, feature) ? '' : engine.supports[feature].why);

// What is wrong with the operations an engine ('engine': what `create` returned) or a session ('session') has.
export function operationProblems(engine, scope, api) {
  const out = [];
  const ops = Object.entries(OPS).filter(([, o]) => o.scope === scope);
  for (const [name, o] of ops) {
    const wanted = o.for.some((f) => supports(engine, f)), there = typeof api?.[name] === 'function';
    if (wanted && !there) out.push(`${name}: missing, though ${o.for.filter((f) => supports(engine, f)).join(', ')} is supported`);
    if (!wanted && there) out.push(`${name}: there, though ${o.for.join(', ')} is not supported`);
  }
  for (const name of Object.keys(api || {})) if (!ops.some(([n]) => n === name)) out.push(`${name}: no such ${scope} operation`);
  return out;
}

export function defineEngine(engine) {
  const why = declarationProblems(engine);
  if (why.length) throw new Error(`engine ${engine.id || '?'} doesn't fit the contract:\n  ${why.join('\n  ')}`);
  return Object.freeze({ ...engine, supports: Object.freeze({ ...engine.supports }) });
}

// ---- an engine at work ----
const HANDLES = ['start', 'resume', 'fork']; // (they return a session)
const SYNC = ['ownerOf']; // (answered at once)
// Runs an engine with `host` (HOST): its operations, as functions that take and return what the contract says. One called
// wrongly, or with an argument this engine has no feature for, throws: that is IroWell's mistake. What the engine does
// wrong is told to `problem(text)`: an event that doesn't fit is dropped, one out of order is passed on (a conversation
// is better shown oddly than not at all).
export function openEngine(engine, host, problem = (text) => host.log(`engine ${engine.id}: ${text}`)) {
  const sessions = new Map(); // sid -> { lacks: Map(feature -> why), step: follow() }
  const session = (sid) => { if (!sessions.has(sid)) sessions.set(sid, { lacks: new Map(), step: follow() }); return sessions.get(sid); };
  const missing = (feature, sid) => (!supports(engine, feature) ? whyNot(engine, feature) : sessions.get(sid)?.lacks.get(feature) || '');
  const given = Object.fromEntries(Object.keys(HOST).map((k) => [k, host[k]]));
  given.event = (sid, e) => {
    const wrong = eventProblem(e);
    if (wrong) return problem(wrong);
    const lacks = featuresOf(e).find((f) => !supports(engine, f));
    if (lacks) return problem(`${e.type}: reported, though ${lacks} is not supported`);
    if (sid != null) {
      if (!sessions.has(sid)) return problem(`${e.type}: for a session that is not open (${sid})`);
      const late = session(sid).step(e);
      if (late) problem(late);
    } else if (!['limits', 'account'].includes(e.type)) return problem(`${e.type}: for no session`);
    host.event(sid, e);
  };
  given.narrow = (sid, feature, why) => {
    if (!FEATURES[feature] || FEATURES[feature].required || !supports(engine, feature)) return problem(`narrow: ${feature} is no optional feature of this engine`);
    if (why) session(sid).lacks.set(feature, String(why)); else session(sid).lacks.delete(feature);
    host.narrow(sid, feature, why || null);
  };
  const answered = (name, o, out) => {
    const bad = o.result === 'any' ? null : name === 'access' ? accessProblem(out) : mismatch(out, o.result, `${name} returned`);
    if (bad) problem(bad);
    return out;
  };
  const guard = (api, scope, sid, open = sessions.get(sid)) => {
    // What holds before any operation is asked of the engine.
    const allowed = (name, o, args) => {
      const wrong = mismatch(args, o.args, name);
      if (wrong) throw new TypeError(wrong);
      if (scope === 'session' && sessions.get(sid) !== open) throw new Error(`${name}: the session is not open`);
      const reasons = o.for.map((f) => missing(f, sid));
      if (reasons.every(Boolean)) throw new Error(reasons[0]);
      for (const [k, f] of Object.entries(o.uses)) { const why = args[k] !== undefined && missing(f, sid); if (why) throw new Error(`${name}: no ${k}: ${why}`); }
    };
    const run = (name, o) => {
      if (SYNC.includes(name)) return (args = {}) => { allowed(name, o, args); return answered(name, o, api[name](args)); };
      if (!HANDLES.includes(name)) return async (args = {}) => {
        allowed(name, o, args);
        const out = answered(name, o, await api[name](args));
        if (name === 'stop') sessions.delete(sid);
        return out;
      };
      return async (args = {}) => {
        allowed(name, o, args);
        if (sessions.has(args.sid)) throw new Error(`${name}: session ${args.sid} is open already`);
        session(args.sid);
        try {
          const own = await api[name](args);
          for (const x of operationProblems(engine, 'session', own)) problem(x);
          return guard(own, 'session', args.sid);
        } catch (e) { sessions.delete(args.sid); throw e; }
      };
    };
    return Object.fromEntries(Object.entries(OPS).filter(([n, o]) => o.scope === scope && api[n]).map(([name, o]) => [name, run(name, o)]));
  };
  const api = engine.create(given);
  for (const x of operationProblems(engine, 'engine', api)) problem(x);
  return { ...guard(api, 'engine'), missing }; // (missing(feature, sid): why it isn't there, '' when it is)
}
