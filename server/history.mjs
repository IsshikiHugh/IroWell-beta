// A conversation as text for another session to read (IroWell's read_session tool, server/tools.mjs): made from the
// events an engine's `read` gives (the contract's EVENTS), so it reads the same for every engine.
//   turnsOf(events)                         the turns: { n, at, request, items, end }
//   outline(turns)                          one line per turn: time, the request, its tool count, the answer's start
//   show(turns, { turns: 'A-B', last, tools: none|brief|full })
//   grep(turns, regex)                      the lines that match, with their turn numbers

export const oneLine = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const clip = (s, n) => { const t = String(s ?? ''); return t.length > n ? `${t.slice(0, n)}\n… [${t.length - n} more characters]` : t; };
export const stamp = (ms) => (ms ? new Date(ms).toLocaleString('sv-SE', { hour12: false }).slice(0, 16) : '?');
export function ago(ms) {
  const m = Math.round((Date.now() - ms) / 60000);
  return m < 60 ? `${Math.max(m, 0)}m ago` : m < 48 * 60 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`;
}

// A note's line: what began the turn or was read in it that the user didn't write.
const NOTE = { agent: 'SUBAGENT', task: 'BACKGROUND TASK', session: 'ANOTHER SESSION', wakeup: 'WAKEUP', other: 'NOTE' };
const noteText = (i) => `${NOTE[i.source] || 'NOTE'}${i.from ? ` (${i.from})` : ''}: ${[i.title, i.body && i.body !== i.title ? i.body : ''].filter(Boolean).join('\n')}`;

// `notesOf(text)`: the notes a message that IroWell sent stands for ([]: the user wrote it), as the core shows them.
export function turnsOf(events, notesOf = () => []) {
  const out = [], byId = new Map();
  let cur = null;
  const open = (at) => { cur = { n: out.length + 1, at: at || 0, request: '', items: [], end: null }; out.push(cur); return cur; };
  for (const e of events) {
    if (e.type === 'turn.start') { open(e.at); continue; }
    if (e.type === 'turn.end') { if (cur) cur.end = { how: e.how, error: e.error, at: e.at }; continue; }
    if (e.type === 'notice' && e.code === 'compacted') { (cur || open(e.at)).items.push({ kind: 'line', text: '[the conversation was compacted here]' }); continue; }
    if (e.type !== 'item' || e.parent) continue; // (a subagent's steps: its card's output says what it found)
    const t = cur || open(e.at);
    if (e.kind === 'user') {
      const notes = notesOf(e.text);
      if (notes.length) for (const n of notes) t.items.push({ kind: 'note', ...n });
      else if (!t.request) t.request = (e.via === 'autoloop' ? '[sent by Auto Loop] ' : '') + e.text.trim() + (e.images?.length ? ` [${e.images.length} image${e.images.length > 1 ? 's' : ''}]` : '');
      else t.items.push({ kind: 'line', text: `${e.via === 'autoloop' ? 'AUTO LOOP' : 'USER'}: ${e.text.trim()}` });
    } else if (e.kind === 'note') t.items.push(e);
    else if (e.kind === 'text' && e.text.trim()) t.items.push({ kind: 'text', text: e.text.trim() });
    else if (e.kind === 'tool') {
      const was = byId.get(e.id);
      if (was) Object.assign(was, e); else { const x = { ...e }; byId.set(e.id, x); t.items.push(x); }
    }
  }
  for (const t of out) if (!t.request) { const n = t.items.find((i) => i.kind === 'note'); t.request = n ? noteText(n).split('\n')[0] : '(no request)'; }
  return out;
}

// A tool call in a line, by what it was given.
function toolLine(i) {
  const arg = { command: i.command, read: i.path, search: i.query, fetch: i.url, websearch: i.query, agent: i.describe || i.prompt, skill: i.skill,
    edit: i.files?.map((f) => `${f.how} ${f.path}`).join(', '), mcp: `${i.server}${i.input != null ? ` ${JSON.stringify(i.input)}` : ''}`,
    other: i.input != null ? JSON.stringify(i.input) : '' }[i.tool] ?? '';
  return `${i.name}(${oneLine(arg, 160)})`;
}
const diffLines = (diff, max = 8) => {
  const ls = String(diff || '').split('\n').filter((l) => /^[-+][^-+]/.test(l) || l === '+' || l === '-');
  return [...ls.slice(0, max).map((l) => `      ${oneLine(l, 140)}`), ...(ls.length > max ? [`      … ${ls.length - max} more lines`] : [])];
};

function render(t, tools) {
  const out = [`## Turn ${t.n} · ${stamp(t.at)}`, '', `USER: ${t.request}`, ''];
  for (const i of t.items) {
    if (i.kind === 'line') out.push(i.text, '');
    else if (i.kind === 'note') out.push(noteText(i), '');
    else if (i.kind === 'text') out.push(`ASSISTANT: ${i.text}`, '');
    else if (tools === 'brief') {
      out.push(`  · ${toolLine(i)}${i.failed ? '  [failed]' : ''}`);
      for (const f of i.files || []) out.push(...diffLines(f.diff));
    } else if (tools === 'full') {
      out.push(`  · ${toolLine(i)}${i.failed ? '  [failed]' : ''}`);
      const output = i.output ?? i.files?.map((f) => f.diff || '').join('\n') ?? '';
      if (output) out.push(clip(output, 4000).replace(/^/gm, '    | '));
    }
  }
  if (t.end && t.end.how !== 'done') out.push(`[the turn ${t.end.how === 'failed' ? `failed${t.end.error ? `: ${t.end.error}` : ''}` : 'was interrupted'}]`, '');
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd();
}

export function outline(turns) {
  return turns.map((x) => {
    const tools = x.items.filter((i) => i.kind === 'tool').length, answer = x.items.filter((i) => i.kind === 'text').at(-1)?.text;
    return `#${x.n}  ${stamp(x.at)}  ${oneLine(x.request, 120)}${tools ? `  [${tools} tools]` : ''}${answer ? `\n      → ${oneLine(answer, 140)}` : ''}`;
  }).join('\n');
}

// (`turns`: 'A-B' or 'A'; else the last `last`, 3 if none)
export function show(all, { turns, last, tools = 'brief' } = {}) {
  let pick;
  if (turns != null && String(turns).trim()) {
    const m = /^\s*#?(\d+)\s*(?:[-–]\s*#?(\d+))?\s*$/.exec(String(turns));
    if (!m) throw new Error(`turns is a number or a range, like 4 or 2-5 (not ${JSON.stringify(turns)})`);
    const a = Number(m[1]), b = Number(m[2] ?? m[1]);
    pick = all.filter((x) => x.n >= a && x.n <= b);
  } else pick = all.slice(-Math.max(1, Number(last) || 3));
  if (!['none', 'brief', 'full'].includes(tools)) throw new Error('tools is none, brief or full');
  return { from: pick[0]?.n, to: pick.at(-1)?.n, text: pick.map((x) => render(x, tools)).join('\n\n') };
}

export function grep(all, pattern) {
  let re;
  try { re = new RegExp(pattern, 'i'); } catch (e) { throw new Error(`Not a regular expression: ${e.message}`); }
  const hits = [];
  for (const x of all) for (const l of render(x, 'full').split('\n')) if (re.test(l)) { hits.push(`#${x.n}  ${oneLine(l, 240)}`); if (hits.length >= 200) return hits; }
  return hits;
}
