// Small helpers that the engines (and the core) share.

// `p`, or `else_` once `ms` have passed (the timer keeps nothing running).
export const within = (p, ms, else_) => { let t; return Promise.race([p, new Promise((r) => { t = setTimeout(() => r(else_), ms); t.unref?.(); })]).finally(() => clearTimeout(t)); };
// An object without the keys that say nothing (the contract's shapes have no room for an `undefined`): `some` leaves out
// undefined, null and '', `defined` only undefined and null.
export const some = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== ''));
export const defined = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null));
// A text cut to `n` characters, with how many more there were (anything else as it is).
export const clip = (t, n) => (typeof t === 'string' && t.length > n ? `${t.slice(0, n)}\n… (${t.length - n} more chars)` : t);
// A value as text: a text as it is, anything else as JSON.
export const pretty = (v) => (typeof v === 'string' ? v : JSON.stringify(v, null, 2));
