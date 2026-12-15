// An MCP server's request for input (an elicitation: a form, or a page to open), as the contract's `form` request. The
// same for every engine whose MCP servers can ask: what it is asked, and the content of the answer.
const pretty = (v) => (typeof v === 'string' ? v : JSON.stringify(v, null, 2));
const some = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null));

// A field of the form, and its value from the page's answer (a list of texts).
function fieldOf(id, s, required) {
  const many = s.type === 'array';
  const options = (s.oneOf || s.items?.anyOf)?.map((o) => ({ id: String(o.const), label: o.title || String(o.const) })) || (s.enum || s.items?.enum)?.map((v, i) => ({ id: String(v), label: s.enumNames?.[i] || String(v) }));
  const kind = options ? (many ? 'choices' : 'choice') : { boolean: 'bool', integer: 'number', number: 'number' }[s.type] || 'text', json = kind === 'text' && s.type !== 'string';
  return {
    shown: { id, label: s.title || id, kind, ...some({ description: s.description || null, value: json && s.default != null ? pretty(s.default) : s.default }), ...(required ? { required: true } : {}), ...(options ? { options } : {}) },
    value([first, ...rest]) {
      if (kind === 'choices') return [first, ...rest];
      if (kind === 'bool') return first === 'true';
      if (kind === 'number') { const n = Number(first); if (!Number.isFinite(n) || (s.type === 'integer' && !Number.isInteger(n))) throw new Error(`${s.title || id}: enter a ${s.type === 'integer' ? 'whole ' : ''}number`); return n; }
      if (json) { try { return JSON.parse(first); } catch { throw new Error(`${s.title || id}: enter valid JSON`); } }
      return first;
    },
  };
}
// { serverName, message, mode ('form' or 'url'), url, requestedSchema } -> { ask: the request's own fields, content(answers):
// what goes back (null: declined) }, or null when there is nothing to ask.
export function mcpForm(p) {
  const fields = Object.entries(p.requestedSchema?.properties || {}).map(([id, s]) => fieldOf(id, s, p.requestedSchema.required?.includes(id)));
  if (p.mode !== 'url' && !fields.length) return null;
  return {
    ask: { kind: 'form', text: p.message || `${p.serverName} asks for something`, ...(p.mode === 'url' ? { url: p.url } : { fields: fields.map((f) => f.shown) }) },
    content(answers) {
      if (!answers) return null;
      const out = {};
      for (const f of fields) if (answers[f.shown.id]?.length) out[f.shown.id] = f.value(answers[f.shown.id]);
      return out;
    },
  };
}
