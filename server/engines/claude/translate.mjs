// What Claude Code's messages (the Agent SDK's, and the transcript's) mean in the contract's events (../contract.mjs).
// The same functions read a live session (./index.mjs), a conversation read again (history), and what an older
// daemon still running a Claude session relays (../../core/legacy.mjs): so the three can't come out different.
// Nothing here starts anything or reads a file.
const MAX = 8000; // (of a note's body)
const clip = (t, n = MAX) => (typeof t === 'string' && t.length > n ? `${t.slice(0, n)}\n… (${t.length - n} more chars)` : t);
// An object without the keys that say nothing (the contract's shapes have no room for an `undefined`).
export const some = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== ''));

// ---- what a message says ----
export const textOf = (content) => (typeof content === 'string' ? content
  : Array.isArray(content) ? content.filter((b) => b.type === 'text').map((b) => b.text).join('\n') : '');
export const firstLine = (t) => String(t || '').trim().split('\n')[0].slice(0, 200);
const exitOf = (summary) => { const x = /exit code (\d+)/.exec(summary || ''); return x ? Number(x[1]) : undefined; };
const imagesOf = (content) => (Array.isArray(content) ? content.filter((b) => b.type === 'image' && b.source?.type === 'base64').map((b) => ({ type: b.source.media_type, data: b.source.data })) : []);

// A background task or a subagent reporting back, from the message the CLI writes for it (one of IroWell's own
// reports is written the same way). With `taskId`, which is not shown (see note()).
export function parseNotification(content) {
  const text = textOf(content);
  if (!text.trimStart().startsWith('<task-notification>')) return null;
  const tag = (t) => (new RegExp(`<${t}>([\\s\\S]*?)</${t}>`).exec(text)?.[1] ?? '').trim();
  const num = (t) => { const v = tag(t); return v ? Number(v) : undefined; };
  const summary = tag('summary');
  const named = /^(Agent|Background command|Monitor|Workflow) "([\s\S]*)" \w+/.exec(summary); // Agent "Find X" finished
  return some({
    source: named?.[1] === 'Agent' ? 'agent' : 'task', taskId: tag('task-id'), status: tag('status'),
    title: named?.[2] || summary, exit: exitOf(summary), body: clip(tag('result')), toolUses: num('tool_uses'), durationMs: num('duration_ms'),
  });
}
// Every note of a message that holds several (IroWell's reports of jobs that ended together).
export const parseNotifications = (content) => textOf(content).split(/(?<=<\/task-notification>)\s*/).map(parseNotification).filter(Boolean);

// The same, from the CLI's task_notification (`t`: the task as its task_* messages described it; `tail`: the end of
// what a command printed, which the caller reads).
export function taskNote(m, t, tail) {
  const agent = t.agent ?? /agent/.test(t.type || '');
  const body = agent ? clip(String(m.summary || '')) : tail;
  return some({
    source: agent ? 'agent' : 'task', taskId: m.task_id, status: m.status,
    title: t.description || /^\w[\w ]* "([\s\S]*)" \w+/.exec(m.summary || '')?.[1] || firstLine(m.summary),
    exit: exitOf(m.summary), body: body?.trim() ? body : undefined, toolUses: m.usage?.tool_uses,
    durationMs: m.usage?.duration_ms ?? (t.started ? Date.now() - t.started : undefined),
  });
}

// A note from a user message's provenance (`origin`; `turnOrigin`: the transcript's, 'scheduled' for a schedule
// firing); null for what you sent and for the CLI's own context (skills, image notes, reminders). `taskOf(id)`: a
// subagent's task as the live session knows it.
export function originNote(origin, turnOrigin, content, taskOf = () => null) {
  const text = textOf(content);
  const o = origin || {};
  if (o.kind === 'human') return null;
  if (turnOrigin === 'scheduled' || o.subkind === 'scheduled-trigger') return { source: 'wakeup', title: firstLine(text), body: clip(text) };
  const note = parseNotification(content);
  if (note) return note;
  // (older transcripts carry no origin, only the envelope)
  const env = !o.kind && /^Another Claude session sent a message:\s*<[\w-]+ ([^>]*)>\n?([\s\S]*?)<\/[\w-]+>/.exec(text);
  if (env) {
    const body = env[2].trim();
    return { source: 'session', from: /from-name="([^"]*)"/.exec(env[1])?.[1] || 'Another session', title: firstLine(body), body: clip(body) };
  }
  if (o.kind === 'peer') {
    const body = o.body ?? text;
    if (o.handback || o.senderTaskId) { // one of this session's subagents
      const report = o.handback ? body.replace(/^\[Subagent hand-back\][\s\S]*?The report follows:\n/, '').replace(/^ {2}/gm, '') : body;
      return some({ source: 'agent', taskId: o.senderTaskId, status: o.handback ? 'completed' : undefined, title: taskOf(o.senderTaskId)?.description || o.name || 'Subagent', body: clip(report.trim()) });
    }
    return { source: 'session', from: o.name || 'Another session', title: firstLine(body), body: clip(body.trim()) };
  }
  if (o.kind === 'task-notification' && o.subkind === 'peer-send-message') return { source: 'session', from: 'Another session', title: firstLine(text), body: clip(text) };
  if (o.kind === 'coordinator') return { source: 'session', from: 'Coordinator', title: firstLine(text), body: clip(text) };
  if (o.kind === 'channel') return some({ source: 'other', from: o.server, title: firstLine(text), body: clip(text) });
  if (o.kind && o.kind !== 'unclassified' && text.trim()) return { source: 'other', title: firstLine(text), body: clip(text) };
  return null;
}
// What turn a note begins, when it begins one.
export const byOf = (note) => (note.source === 'agent' || note.source === 'task' ? 'report' : 'self');

// What the user typed, from a user message: its text and pictures, '' for text the CLI put in itself, null for no
// prompt at all (a tool's result, the CLI's note that a turn was stopped). A slash command reads as it was typed.
export function promptOf(content) {
  if (Array.isArray(content) && content.some((b) => b.type === 'tool_result')) return null;
  const images = imagesOf(content);
  const text = textOf(content);
  const cmd = /<command-name>([^<]*)<\/command-name>/.exec(text);
  if (cmd) return { text: `${cmd[1]} ${/<command-args>([^<]*)<\/command-args>/.exec(text)?.[1] || ''}`.trim(), images: [] };
  if (/^\s*(<local-command-|<system-reminder>|Caveat: The messages below)/.test(text)) return '';
  if (/^\s*\[Request interrupted by user[^\]\n]*\]\s*$/.test(text)) return null;
  if (!text.trim() && !images.length) return '';
  // (a picture after the first text was placed in it: it stands there as the mark the page put in, OBJ, as it was
  // sent; the pictures come in the order the contract gives them, those in front first, see placeImages)
  const first = Array.isArray(content) ? content.findIndex((b) => b.type === 'text') : -1;
  const said = first >= 0 && images.length ? content.slice(first).map((b) => (b.type === 'text' ? b.text : b.type === 'image' ? OBJ : '')).join('') : text;
  return some({ text: said, images: images.length ? images : undefined });
}
// A message's content: the pictures `images` (in the contract's order: those in front of the text first) with the
// text, where the last k of them stand at the text's k marks (OBJ). (A mark without its picture is left out.) Text
// blocks are never empty: the API refuses those.
export const OBJ = '\uFFFC';
export function placeImages(text, images) {
  const block = (im) => ({ type: 'image', source: { type: 'base64', media_type: im.type, data: im.data } });
  const parts = text.split(OBJ), k = Math.min(parts.length - 1, images.length);
  const front = images.slice(0, images.length - k).map(block), placed = images.slice(images.length - k), out = [];
  parts.forEach((t, i) => {
    if (t.trim()) out.push({ type: 'text', text: t });
    if (i < parts.length - 1 && placed.length) out.push(block(placed.shift()));
  });
  return [...front, ...out];
}
// What a command the CLI ran itself printed (/cost, say), from its message.
export const commandOutput = (content) => /^\s*<local-command-(stdout|stderr)>([\s\S]*?)<\/local-command-\1>/.exec(textOf(content))?.[2].trim() || null;

// ---- items ----
const item = (kind, id, turn, phase, own, { parent, at } = {}) => ({ type: 'item', id, turn, kind, phase, ...some({ parent, at }), ...own });
const resultText = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b) => b.type === 'text').map((b) => b.text).join('\n') : c == null ? '' : JSON.stringify(c));
// A diff of hunks with real line numbers (Edit's and Write's structuredPatch).
const hunksText = (hunks) => hunks.map((h) => [`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`, ...h.lines].join('\n')).join('\n');
const count = (hunks, sign) => hunks.reduce((n, h) => n + h.lines.filter((l) => l[0] === sign).length, 0);
// The same from what was asked, when the result doesn't say (no line numbers known).
const guessed = (before, after) => {
  const a = before ? String(before).split('\n') : [], b = after ? String(after).split('\n') : [];
  return [{ oldStart: a.length ? 1 : 0, oldLines: a.length, newStart: b.length ? 1 : 0, newLines: b.length, lines: [...a.map((l) => `-${l}`), ...b.map((l) => `+${l}`)] }];
};
function fileOf(input, useResult, name) {
  const p = input.file_path || input.notebook_path || useResult?.filePath || '';
  const hunks = Array.isArray(useResult?.structuredPatch) && useResult.structuredPatch.length ? useResult.structuredPatch
    : name === 'Write' ? guessed(useResult?.originalFile, input.content)
    : name === 'Edit' ? guessed(input.old_string, input.new_string)
    : name === 'MultiEdit' && Array.isArray(input.edits) ? input.edits.flatMap((e) => guessed(e.old_string, e.new_string)) : null;
  const how = name === 'Write' && useResult?.type === 'create' ? 'add' : 'change';
  return some({ path: p, how, ...(hunks ? { added: count(hunks, '+'), removed: count(hunks, '-'), diff: hunksText(hunks.slice(0, 200)) } : {}) });
}
const links = (text) => {
  const list = /Links: (\[[\s\S]*?\])\s*(?:\n|$)/.exec(text)?.[1];
  try { return JSON.parse(list).filter((l) => l?.url).map((l) => some({ url: String(l.url), title: l.title && String(l.title) })); } catch {}
  return [...new Set(String(text).match(/https?:\/\/[^\s)"'\]]+/g) || [])].slice(0, 20).map((url) => ({ url }));
};
// One tool call, as its card shows it. `result`: its tool_result block, `useResult`: what the CLI says of it besides
// (structuredPatch, a subagent's report), at its end.
export function toolItem(use, { turn, parent, phase, at, result, useResult }) {
  const name = use.name, input = use.input || {};
  const ended = phase === 'end', out = ended ? resultText(result?.content) : undefined, failed = ended && !!result?.is_error;
  const images = ended ? imagesOf(Array.isArray(result?.content) ? result.content : []) : [];
  const base = { name, ...(failed ? { failed } : {}), ...(images.length ? { images } : {}) };
  const own = (() => {
    switch (name) {
      case 'Bash': return { tool: 'command', command: String(input.command || ''), ...some({ describe: input.description, background: input.run_in_background ? true : undefined, output: out, exit: failed ? Number(/Exit code (\d+)/.exec(out || '')?.[1]) || undefined : undefined }) };
      case 'Read': return { tool: 'read', path: String(input.file_path || ''), ...some({ from: input.offset, lines: input.limit, output: out }) };
      case 'Edit': case 'Write': case 'MultiEdit': case 'NotebookEdit': return { tool: 'edit', files: [fileOf(input, ended ? useResult : null, name)] };
      case 'Grep': return { tool: 'search', query: String(input.pattern || ''), ...some({ path: input.path, output: out }) };
      case 'Glob': return { tool: 'search', query: String(input.pattern || ''), ...some({ path: input.path, output: out }) };
      case 'WebFetch': return { tool: 'fetch', url: String(input.url || ''), ...some({ output: out }) };
      case 'WebSearch': return { tool: 'websearch', query: String(input.query || ''), ...(ended && out ? { links: links(out) } : {}) };
      case 'Agent': case 'Task': {
        const report = Array.isArray(useResult?.content) ? useResult.content.map((c) => c.text || '').join('\n') : out?.replace(/\n*agentId: [\s\S]*$/, '');
        return { tool: 'agent', prompt: String(input.prompt || ''), ...some({ describe: input.description, agent: input.subagent_type, model: input.model, output: ended ? report : undefined }) };
      }
      case 'Skill': return { tool: 'skill', skill: String(input.skill || input.command || ''), ...some({ input: input.args == null ? undefined : String(input.args), output: out }) };
      default: {
        const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
        if (mcp) return { tool: 'mcp', server: mcp[1], input, ...some({ output: out }), name: mcp[2] };
        return { tool: 'other', input, ...some({ output: out }) };
      }
    }
  })();
  return item('tool', use.id, turn, phase, { ...base, ...own }, { parent, at });
}
// Asked in a card of its own (an ask), not as a step.
export const askedOnly = (name) => name === 'AskUserQuestion';

// ---- a turn's end ----
// The tokens of a result (or of the answers of a turn read again): all the input, the cache's share in it.
export function tokensOf(u) {
  const read = u?.cache_read_input_tokens || 0, written = u?.cache_creation_input_tokens || 0;
  return { input: (u?.input_tokens || 0) + read + written, output: u?.output_tokens || 0, ...(read ? { cached: read } : {}), ...(written ? { written } : {}) };
}
// A turn's tokens: the sum of its answers' usage (each answer once).
export function sumTokens(usages) {
  const t = usages.map(tokensOf).reduce((a, x) => ({ input: a.input + x.input, output: a.output + x.output, cached: (a.cached || 0) + (x.cached || 0), written: (a.written || 0) + (x.written || 0) }), { input: 0, output: 0 });
  for (const k of ['cached', 'written']) if (!t[k]) delete t[k];
  return t;
}
// How a turn ended, from its result: { how, error? }. `stopped`: IroWell interrupted it.
export function endOf(m, stopped) {
  if (m.subtype === 'success' && !m.is_error) return { how: 'done' };
  if (stopped || (m.subtype === 'error_during_execution' && !m.errors?.length)) return { how: 'interrupted' };
  const why = { error_max_turns: 'The turn limit was reached', error_max_budget_usd: 'The budget was used up' }[m.subtype];
  return { how: 'failed', error: why || [].concat(m.errors || []).filter(Boolean).join('\n') || (typeof m.result === 'string' && m.result) || m.subtype || 'The turn failed' };
}

// ---- what the CLI tells besides ----
// A system message of the CLI's as a notice, or null.
export function noticeOf(m) {
  switch (m.subtype) {
    case 'hook_response': {
      const out = String(m.stderr || m.stdout || m.output || '').trim();
      if (!out && m.outcome === 'success') return null;
      return { code: 'hook', level: m.outcome === 'success' ? 'info' : 'warn', text: `Hook (${[m.hook_event, m.hook_name].filter(Boolean).join(' · ')})${out ? `: ${clip(out, 4000)}` : `: ${m.outcome}${m.exit_code != null ? ` (exit ${m.exit_code})` : ''}`}` };
    }
    case 'informational': return m.level === 'info' ? null : { code: 'info', level: m.level === 'error' ? 'error' : 'warn', text: clip(String(m.content || ''), 4000) };
    case 'compact_boundary': {
      const md = m.compact_metadata || {}, k = (n) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
      return { code: 'compacted', level: 'info', text: `Context compacted${md.trigger === 'auto' ? ' automatically' : ''}${md.pre_tokens ? ` · ${k(md.pre_tokens)} → ${k(md.post_tokens || 0)} tokens` : ''}` };
    }
    case 'api_retry': return { code: 'retry', level: 'warn', text: `The API is being retried${m.attempt ? ` (${m.attempt}${m.max_retries ? ` of ${m.max_retries}` : ''})` : ''}${m.error_status ? ` · ${m.error_status}` : ''}${m.retry_delay_ms ? ` · in ${Math.round(m.retry_delay_ms / 1000)} s` : ''}` };
    case 'permission_denied': return { code: 'denied', level: 'warn', text: [`Not allowed: ${m.tool_name || 'a tool'}`, m.decision_reason || m.message].filter(Boolean).map((x) => clip(String(x), 2000)).join('\n') };
    default: return null;
  }
}
// The plan's limit, as an answer left it: a notice when it starts to warn or refuses.
export function limitNotice(info) {
  if (!info?.status || info.status === 'allowed') return null;
  const t = info.resetsAt && new Date(info.resetsAt < 1e12 ? info.resetsAt * 1000 : info.resetsAt);
  const until = t ? ` until ${t.toISOString().slice(0, 16).replace('T', ' ')} UTC` : '';
  return info.status === 'rejected' ? { code: 'info', level: 'error', text: `Rate limited${until}` }
    : { code: 'info', level: 'warn', text: `Close to the plan's limit${info.utilization != null ? ` (${Math.round(info.utilization * 100)}%)` : ''}${until}` };
}

// ---- reading the messages of a conversation ----
// What the steps of the messages are: the same for a live session and for one read again. `idOf(block, parent, n,
// message id)`: the id a text or thinking block gets (the live session's: the one its stream began).
export function createReader({ idOf = (b, parent, n, mid) => `${mid}:${n}` } = {}) {
  const uses = new Map(); // tool_use id -> { use, parent }
  const counts = new Map(); // message id -> its blocks so far (Claude Code writes a message a block at a time)
  return {
    uses,
    // An assistant message: its texts and thoughts (ended), and the tools it calls (begun).
    assistant(m, turn, at) {
      const parent = m.parent_tool_use_id || undefined, mid = m.message?.id || m.uuid, out = [];
      let n = counts.get(mid) || 0;
      for (const b of m.message?.content || []) {
        const at_ = n++;
        if (b.type === 'tool_use') {
          uses.set(b.id, { use: b, parent, quiet: askedOnly(b.name) });
          if (!askedOnly(b.name)) out.push(toolItem(b, { turn, parent, phase: 'start', at }));
        } else if (b.type === 'text' || b.type === 'thinking') {
          out.push(item(b.type, idOf(b, parent, at_, mid), turn, 'end', b.type === 'text' ? { text: String(b.text ?? '') } : some({ text: b.thinking }), { parent, at }));
        }
      }
      counts.set(mid, n);
      if (counts.size > 2000) counts.delete(counts.keys().next().value);
      return out;
    },
    // A user message with tool results: those tools, ended.
    results(m, turn, at, useResult) {
      const out = [];
      for (const b of Array.isArray(m.message?.content) ? m.message.content : []) {
        if (b.type !== 'tool_result') continue;
        const u = uses.get(b.tool_use_id);
        if (!u) continue;
        uses.delete(b.tool_use_id);
        if (!u.quiet) out.push(toolItem(u.use, { turn, parent: u.parent, phase: 'end', at, result: b, useResult }));
      }
      return out;
    },
    // The tools still open when the turn ends: ended, cut off.
    cut(turn) {
      const out = [...uses.values()].filter((u) => !u.quiet).map((u) => toolItem(u.use, { turn, parent: u.parent, phase: 'end', result: { content: '', is_error: true } }));
      uses.clear();
      return out;
    },
  };
}

// The events of a conversation read again (`messages`: as the SDK's getSessionMessages gives them, the conversation's
// path in order; `users`: what the transcript says besides of each user message, uuid -> { t, origin, turnOrigin }),
// each item once, as it ended, in the order they began. `until`: the last message of it (a rewind point).
export function readEvents(messages, { users = new Map(), until } = {}) {
  const out = [], reader = createReader();
  let turn = null, slots = [], used = new Map(), stopped = false, last = 0;
  const end = () => {
    if (!turn) return;
    for (const x of reader.cut(turn.id)) { const i = slots.findIndex((s) => s.id === x.id); if (i >= 0) slots[i] = x; }
    out.push(...slots.filter((x) => x.phase === 'end' || x.type !== 'item'));
    out.push({ type: 'turn.end', turn: turn.id, how: stopped ? 'interrupted' : 'done', tokens: sumTokens([...used.values()]), ...(last ? { at: last } : {}) });
    turn = null; slots = []; used = new Map(); stopped = false; last = 0;
  };
  const begin = (id, by, at) => { end(); turn = { id }; last = at || 0; out.push({ type: 'turn.start', turn: id, by, ...some({ at }) }); };
  for (const m of messages) {
    const u = users.get(m.uuid), at = u?.t || undefined;
    if (at && turn) last = at;
    if (m.type === 'user' && !m.parent_tool_use_id) {
      const content = m.message?.content;
      if (/^\s*\[Request interrupted by user/.test(textOf(content))) { stopped = true; continue; }
      const said = commandOutput(content);
      if (said) { if (turn) slots.push({ type: 'notice', code: 'info', level: 'info', text: clip(said, 4000), turn: turn.id }); continue; }
      const notes = parseNotifications(content), note = notes.length ? null : originNote(u?.origin, u?.turnOrigin, content);
      if (notes.length || note) {
        const all = notes.length ? notes : [note];
        begin(m.uuid, byOf(all[0]), at);
        all.forEach(({ taskId, ...n }, i) => slots.push(item('note', `${m.uuid}:${i}`, m.uuid, 'end', n, { at })));
        continue;
      }
      const p = promptOf(content);
      if (p) { begin(m.uuid, 'user', at); slots.push(item('user', m.uuid, m.uuid, 'end', p, { at })); continue; }
      if (p === '') continue;
    }
    if (!turn && (m.type === 'assistant' || m.type === 'user')) begin(m.uuid, 'self', at);
    if (m.type === 'assistant') {
      if (m.message?.usage && !m.parent_tool_use_id && m.message.model !== '<synthetic>') used.set(m.message.id || m.uuid, m.message.usage);
      slots.push(...reader.assistant(m, turn.id));
    } else if (m.type === 'user') {
      for (const x of reader.results(m, turn.id, undefined, m.tool_use_result)) { const i = slots.findIndex((s) => s.type === 'item' && s.id === x.id); if (i >= 0) slots[i] = x; else slots.push(x); }
    }
    if (until && m.uuid === until) break;
  }
  end();
  return out;
}

// The uuid of the last answer of the conversation's path before message `uuid` (where a rewind to it goes on from), or
// null when none comes before it; `after`: of the turn that begins with it, up to the next turn (where a branch at it ends).
export function pointOf(messages, uuid, { after = false } = {}) {
  const i = messages.findIndex((m) => m.uuid === uuid);
  if (i < 0) return undefined;
  const starts = (m) => m.type === 'user' && !m.parent_tool_use_id && (() => { const c = m.message?.content; return !!(parseNotification(c) || promptOf(c)); })();
  if (!after) {
    for (let j = i - 1; j >= 0; j--) if (messages[j].type === 'assistant' && !messages[j].parent_tool_use_id) return messages[j].uuid;
    return null;
  }
  let last = null;
  for (let j = i; j < messages.length; j++) {
    if (j > i && starts(messages[j])) break;
    if (messages[j].type === 'assistant' && !messages[j].parent_tool_use_id) last = messages[j].uuid;
  }
  return last;
}
