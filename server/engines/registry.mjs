// Takes an engine's declaration and checks it against the contract: every feature answered, nothing the contract
// doesn't have, and an operation exactly where a feature is supported. An engine that doesn't fit is refused.
import { FEATURES, OPS } from './contract.mjs';

const KEYS = ['id', 'label', 'vendor', 'supports', 'create'];

// Everything wrong with a declaration, as one line each.
export function declarationProblems(engine) {
  const out = [];
  for (const k of Object.keys(engine)) if (!KEYS.includes(k)) out.push(`${k}: not in the contract`);
  for (const k of ['id', 'label', 'vendor']) if (!engine[k] || typeof engine[k] !== 'string') out.push(`${k}: missing`);
  if (engine.create !== undefined && typeof engine.create !== 'function') out.push('create: not a function');
  const supports = engine.supports || {};
  for (const f of Object.keys(supports)) if (!Object.hasOwn(FEATURES, f)) out.push(`${f}: no such feature`);
  for (const [f, { required }] of Object.entries(FEATURES)) {
    const a = supports[f];
    if (a === undefined) out.push(`${f}: not answered`);
    else if (a !== true && !(['no', 'todo'].includes(a?.can) && typeof a.why === 'string' && a.why.trim())) out.push(`${f}: answer true, no('why') or todo('why')`);
    else if (required && a !== true) out.push(`${f}: an engine can't do without it`);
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
