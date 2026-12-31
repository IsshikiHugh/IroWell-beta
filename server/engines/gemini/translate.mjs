// Pure translation between Antigravity CLI / ACP (Agent Client Protocol) payloads and IroWell's engine contract
// (../contract.mjs). Nothing here talks to a process or reads the network.
import path from 'node:path';
import { COLD_MS } from '../../shared.mjs';
import { defined, pretty } from '../util.mjs';

const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const EFFORT_RE = new RegExp(`-(${EFFORTS.join('|')})$`);
const EFFORT_LABEL = { none: 'None', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra', max: 'Max' };
const CONTEXT_DEFAULT = 1048576;

const stripAnsi = (s) => String(s || '').replace(/\x1b\]8;;[^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, '');

// ---- models and efforts ----
// Splits a full model id like "gemini-4-neon-high" into { base: "gemini-4-neon", effort: "high" }.
export function splitModelId(id) {
  const m = EFFORT_RE.exec(String(id || ''));
  return m ? { base: id.slice(0, m.index), effort: m[1] } : { base: String(id || ''), effort: '' };
}

// Parses ACP session/new (models + configOptions) and/or `agy models` CLI text into the contract's models response.
export function modelsOf(sessionResult, cliText = '') {
  const byBase = new Map(); // baseId -> { id, label, efforts: Map(id -> label), defaultEffort }
  const ensure = (id, label) => {
    if (!byBase.has(id)) byBase.set(id, { id, label: label || id, efforts: new Map(), defaultEffort: '' });
    const entry = byBase.get(id);
    if (label && entry.label === entry.id) entry.label = label;
    return entry;
  };

  const opts = sessionResult?.configOptions || [];
  const modelOpt = opts.find((o) => o.id === 'model' || o.category === 'model');
  const effortOpt = opts.find((o) => o.id === 'thought_level' || o.category === 'thought_level');
  const effortLabels = new Map((effortOpt?.options || []).map((o) => [o.value, o.name || EFFORT_LABEL[o.value] || o.value]));

  if (modelOpt?.options?.length) {
    for (const o of modelOpt.options) ensure(o.value, o.name || o.value);
  }
  const avail = sessionResult?.models?.availableModels || [];
  for (const m of avail) {
    const { base, effort } = splitModelId(m.modelId);
    const cleanName = String(m.name || base).replace(/\s*\((?:None|Minimal|Low|Medium|High|XHigh|Extra|Max)\)\s*$/i, '').trim();
    const entry = ensure(base, cleanName || base);
    if (effort) {
      entry.efforts.set(effort, effortLabels.get(effort) || EFFORT_LABEL[effort] || effort);
      if (!entry.defaultEffort) entry.defaultEffort = effort;
    }
  }
  // Fallback: parse `agy models` output (`gemini-4-neon-high  Gemini Neon (High)`).
  if (!byBase.size && cliText) {
    for (const raw of stripAnsi(cliText).split('\n')) {
      const m = /^([a-z0-9][a-z0-9._-]+)\s+(.+)$/i.exec(raw.trim());
      if (!m) continue;
      const { base, effort } = splitModelId(m[1]);
      const cleanName = m[2].replace(/\s*\((?:None|Minimal|Low|Medium|High|XHigh|Extra|Max)\)\s*$/i, '').trim();
      const entry = ensure(base, cleanName || base);
      if (effort) {
        entry.efforts.set(effort, EFFORT_LABEL[effort] || effort);
        if (!entry.defaultEffort) entry.defaultEffort = effort;
      }
    }
  }

  const currentModel = modelOpt?.currentValue || splitModelId(sessionResult?.models?.currentModelId).base;
  const currentEffort = effortOpt?.currentValue || splitModelId(sessionResult?.models?.currentModelId).effort;
  const rank = (e) => (EFFORTS.includes(e) ? EFFORTS.indexOf(e) : EFFORTS.length);
  const models = [...byBase.values()].map((m) => {
    const efforts = [...m.efforts.entries()].sort(([a], [b]) => rank(a) - rank(b)).map(([id, label]) => ({ id, label }));
    const effort = efforts.length ? (efforts.some((e) => e.id === currentEffort) ? currentEffort : efforts.some((e) => e.id === 'high') ? 'high' : m.defaultEffort || efforts[0].id) : undefined;
    return { id: m.id, label: m.label, context: CONTEXT_DEFAULT, ...(efforts.length ? { efforts, effort } : {}), cacheMs: COLD_MS };
  });
  const def = models.some((m) => m.id === currentModel) ? currentModel : models[0]?.id;
  return { models, ...(def ? { default: def } : {}) };
}

// ---- permissions (access) ----
// Plan mode is not offered in IroWell for any engine. Bypass is enforced per-session by IroWell's ACP permission
// handler on top of Antigravity's `auto` mode (so `--dangerously-skip-permissions` never leaks across sessions).
const MODE_META = {
  'default': { label: 'Ask before edits', description: 'Ask before edits and commands, per your permission settings', tone: 'ask', cycle: true },
  'accept-edits': { label: 'Accept edits', description: 'Approve file edits in the workspace without asking', tone: 'auto', cycle: true },
  'auto': { label: 'Auto', description: 'Approve edits and safe commands; ask before irreversible actions', tone: 'auto', cycle: true },
  'bypass': { label: 'Bypass permissions', description: 'Runs every tool without asking', tone: 'open', confirm: 'Gemini will run every tool without asking you first.' },
};
export function accessOf(sessionResult) {
  const raw = sessionResult?.modes?.availableModes || sessionResult?.configOptions?.find((o) => o.id === 'mode' || o.category === 'mode')?.options?.map((o) => ({ id: o.value, name: o.name, description: o.description })) || null;
  const list = raw?.length ? raw.filter((m) => m.id !== 'plan') : Object.keys(MODE_META).map((id) => ({ id }));
  if (!list.some((m) => m.id === 'bypass')) list.push({ id: 'bypass' });
  const options = list.map((m) => {
    const meta = MODE_META[m.id] || { label: m.name || m.id, tone: 'ask' };
    return { id: m.id, label: meta.label, ...defined({ description: m.description || meta.description || null }), tone: meta.tone, ...(meta.cycle ? { cycle: true } : {}), ...(meta.confirm ? { confirm: meta.confirm } : {}) };
  });
  const cur = sessionResult?.modes?.currentModeId || sessionResult?.configOptions?.find((o) => o.id === 'mode' || o.category === 'mode')?.currentValue;
  const def = options.some((o) => o.id === cur) ? cur : options[0]?.id;
  return { groups: [{ id: 'mode', label: 'Permissions', options }], ...(def ? { default: { mode: def } } : {}) };
}

// ---- account and quota limits ----
export function accountOf(statusText, tier) {
  const clean = stripAnsi(statusText || '').trim();
  const m = /Signed in as\s+([^\s(]+)(?:\s*\(([^)]+)\))?/i.exec(clean);
  if (!m) return { signedIn: false, command: 'agy login' };
  const email = m[1].replace(/[.,;]+$/, ''), method = m[2]?.trim() || null;
  return { signedIn: true, id: email, ...defined({ email, plan: tier?.name || null, method }) };
}

export function windowsOf(usageJson) {
  const groups = usageJson?.command?.data?.groups;
  if (!Array.isArray(groups)) return [];
  const sorted = [...groups].sort((a, b) => (/^gemini/i.test(b.name || '') ? 1 : 0) - (/^gemini/i.test(a.name || '') ? 1 : 0));
  const out = [];
  for (const g of sorted) {
    const primary = /^gemini/i.test(g.name || '');
    for (const b of g.buckets || []) {
      if (!Number.isFinite(b?.remaining_fraction)) continue;
      const used = Math.min(100, Math.max(0, Number(((1 - b.remaining_fraction) * 100).toFixed(2))));
      const minutes = b.window === '5h' ? 300 : b.window === 'weekly' ? 10080 : null;
      const resets = b.reset_time && Number.isFinite(Date.parse(b.reset_time)) ? Date.parse(b.reset_time) : null;
      const span = minutes === 300 ? '5 hours' : minutes === 10080 ? '7 days' : b.name || b.id;
      out.push({ id: b.id || `${g.name}-${b.window || out.length}`, label: primary ? span : `${g.name} · ${span}`, used, ...defined({ resets, minutes }) });
    }
  }
  return out;
}

// ---- MCP servers and commands ----
export function mcpServersOf(configJson) {
  const map = configJson?.mcpServers;
  if (!map || typeof map !== 'object') return { servers: [] };
  return { servers: Object.entries(map).map(([name, c]) => ({ name, state: c?.disabled ? 'off' : 'unknown' })) };
}

export function commandsOf(availableCommands = [], skills = []) {
  const out = [];
  const seen = new Set();
  for (const c of availableCommands || []) {
    const name = String(c?.name || '').replace(/^\/+/, '').trim();
    if (!name || name === 'plan' || seen.has(name)) continue;
    seen.add(name);
    out.push({ name, kind: 'command', ...defined({ description: c.description || null, args: c.input?.hint || null }) });
  }
  for (const s of skills || []) {
    if (!s?.name || seen.has(s.name)) continue;
    seen.add(s.name);
    out.push({ name: s.name, kind: 'skill', ...defined({ path: s.path || null, description: s.description || null }) });
  }
  return { commands: out };
}

// ---- diffs and tool items ----
function unifiedDiff(oldText, newText) {
  const a = oldText ? String(oldText).replace(/\n$/, '').split('\n') : [];
  const b = newText ? String(newText).replace(/\n$/, '').split('\n') : [];
  if (!a.length && !b.length) return { diff: '', added: 0, removed: 0 };
  if (!a.length) return { diff: `@@ -0,0 +1,${b.length} @@\n${b.map((l) => '+' + l).join('\n')}\n`, added: b.length, removed: 0 };
  if (!b.length) return { diff: `@@ -1,${a.length} +0,0 @@\n${a.map((l) => '-' + l).join('\n')}\n`, added: 0, removed: a.length };
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const del = a.slice(pre, a.length - suf), add = b.slice(pre, b.length - suf);
  if (!del.length && !add.length) return { diff: '', added: 0, removed: 0 };
  const ctx = 3, startA = Math.max(0, pre - ctx), endA = Math.min(a.length, a.length - suf + ctx);
  const before = a.slice(startA, pre).map((l) => ' ' + l);
  const after = a.slice(a.length - suf, endA).map((l) => ' ' + l);
  const oldLen = before.length + del.length + after.length, newLen = before.length + add.length + after.length;
  const body = [...before, ...del.map((l) => '-' + l), ...add.map((l) => '+' + l), ...after].join('\n');
  return { diff: `@@ -${startA + 1},${oldLen} +${startA + 1},${newLen} @@\n${body}\n`, added: add.length, removed: del.length };
}

function contentOutput(tc) {
  const texts = [], images = [], diffs = [];
  for (const c of tc.content || []) {
    if (!c) continue;
    if (c.type === 'diff') diffs.push(c);
    else if (c.type === 'content' && c.content) {
      if (c.content.type === 'text' && typeof c.content.text === 'string') texts.push(c.content.text);
      else if (c.content.type === 'image' && c.content.data) images.push({ type: c.content.mimeType || 'image/png', data: c.content.data });
    } else if (c.type === 'text' && typeof c.text === 'string') texts.push(c.text);
    else if (c.type === 'image' && c.data) images.push({ type: c.mimeType || 'image/png', data: c.data });
  }
  if (!texts.length && tc.rawOutput != null) {
    if (typeof tc.rawOutput === 'string') texts.push(tc.rawOutput);
    else if (typeof tc.rawOutput.output === 'string') texts.push(tc.rawOutput.output);
    else if (typeof tc.rawOutput.stdout === 'string' || typeof tc.rawOutput.stderr === 'string') {
      texts.push([tc.rawOutput.stdout, tc.rawOutput.stderr].filter(Boolean).join('\n'));
    } else if (typeof tc.rawOutput.error === 'string') texts.push(tc.rawOutput.error);
    else texts.push(pretty(tc.rawOutput));
  }
  return { output: texts.length ? texts.join('\n') : undefined, images: images.length ? images : undefined, diffs };
}

const firstStr = (...xs) => xs.find((x) => typeof x === 'string' && x.length > 0) || '';
const absPath = (p, cwd) => (p && cwd ? path.resolve(cwd, p) : p);

// ACP tool_call_update uses patch semantics: omitted fields keep their previous values, provided fields replace them.
export function mergeTool(prev, u) {
  const next = { ...prev };
  for (const k of ['title', 'name', 'kind', 'status', 'args', 'rawInput', 'rawOutput', 'locations']) {
    if (u[k] !== undefined) next[k] = u[k];
  }
  if (Array.isArray(u.content)) {
    next.content = u.content;
  }
  return next;
}

// Translates an accumulated ACP tool_call object into a contract `item` (kind: 'tool').
export function toolItem(tc, { turn, phase = 'end', cwd, time, cut = false }) {
  const inp = tc.rawInput && typeof tc.rawInput === 'object' ? tc.rawInput
    : tc.args && typeof tc.args === 'object' ? tc.args : {};
  const { output, images, diffs } = contentOutput(tc);
  const open = phase === 'end' && (!tc.status || tc.status === 'pending' || tc.status === 'in_progress');
  const exit = typeof tc.rawOutput?.exitCode === 'number' ? tc.rawOutput.exitCode : typeof tc.rawOutput?.exit_code === 'number' ? tc.rawOutput.exit_code : undefined;
  const failed = tc.status === 'failed' || tc.status === 'cancelled' || (open && cut) || (exit != null && exit !== 0);
  const base = { type: 'item', id: String(tc.toolCallId), turn, kind: 'tool', phase, ...defined({ at: time }), ...(failed ? { failed: true } : {}), ...(images ? { images } : {}) };
  const rawName = firstStr(tc.name, tc.title, tc.kind, 'Tool');
  const mcpMatch = /^mcp__([^_]+)__(.+)$/.exec(rawName);
  const locPath = tc.locations?.[0]?.path || '';

  if (mcpMatch || tc.kind === 'mcp') {
    const server = mcpMatch ? mcpMatch[1] : firstStr(inp.server, 'mcp');
    const name = mcpMatch ? mcpMatch[2] : rawName;
    return { ...base, tool: 'mcp', name, server, ...defined({ input: tc.rawInput, output }) };
  }
  if (diffs.length || ['edit', 'delete', 'move'].includes(tc.kind)) {
    const files = diffs.length ? diffs.map((d) => {
      const how = !d.oldText && d.newText ? 'add' : d.oldText && !d.newText ? 'delete' : 'change';
      const u = unifiedDiff(d.oldText || '', d.newText || '');
      return { path: absPath(d.path || locPath || 'file', cwd), how, added: u.added, removed: u.removed, ...(u.diff ? { diff: u.diff } : {}) };
    }) : [{ path: absPath(firstStr(locPath, inp.path, inp.Path, inp.TargetFile, tc.title, 'file'), cwd), how: tc.kind === 'delete' ? 'delete' : tc.kind === 'move' ? 'move' : 'change' }];
    return { ...base, tool: 'edit', name: firstStr(tc.title, tc.name, 'Edit'), files };
  }
  if (tc.kind === 'execute' || inp.CommandLine || inp.command) {
    const command = firstStr(inp.CommandLine, inp.command, tc.title, rawName);
    const dir = firstStr(inp.Cwd, inp.cwd);
    const describe = tc.title && tc.title !== command ? tc.title : undefined;
    return { ...base, tool: 'command', name: firstStr(tc.name, 'Shell'), command, ...defined({ cwd: dir || null, describe, output, exit }) };
  }
  if (tc.kind === 'read') {
    const file = absPath(firstStr(locPath, inp.Path, inp.path, inp.AbsolutePath, tc.title, 'file'), cwd);
    const from = typeof inp.StartLine === 'number' ? inp.StartLine : typeof inp.offset === 'number' ? inp.offset : undefined;
    const linesCount = typeof inp.EndLine === 'number' && from != null ? Math.max(1, inp.EndLine - from + 1) : typeof inp.limit === 'number' ? inp.limit : undefined;
    return { ...base, tool: 'read', name: firstStr(tc.name, 'Read'), path: file, ...defined({ from, lines: linesCount, output }) };
  }
  if (tc.kind === 'search') {
    const query = firstStr(inp.Query, inp.query, inp.pattern, tc.title, rawName);
    const dir = firstStr(inp.SearchPath, inp.path, locPath);
    return { ...base, tool: 'search', name: firstStr(tc.name, 'Search'), query, ...defined({ path: dir ? absPath(dir, cwd) : null, output }) };
  }
  if (tc.kind === 'fetch') {
    const url = firstStr(inp.Url, inp.url);
    if (url) return { ...base, tool: 'fetch', name: firstStr(tc.name, 'Fetch'), url, ...defined({ output }) };
    return { ...base, tool: 'websearch', name: firstStr(tc.name, 'Web search'), query: firstStr(inp.query, inp.Query, tc.title, rawName) };
  }
  if (rawName === 'invoke_subagent' || inp.Prompt) {
    return { ...base, tool: 'agent', name: firstStr(tc.title, rawName), prompt: firstStr(inp.Prompt, inp.prompt, tc.title, rawName), ...defined({ describe: inp.Role || null, agent: inp.TypeName || null, output }) };
  }
  return { ...base, tool: 'other', name: rawName, ...defined({ input: tc.rawInput, output }) };
}

// ---- permission requests ----
const CHOICE_TONE = { allow_once: 'allow', allow_always: 'always', reject_once: 'deny', reject_always: 'deny' };
const CHOICE_LABEL = { allow_once: 'Allow', allow_always: 'Always allow', reject_once: 'Deny', reject_always: 'Always deny' };

export function isOwnToolsPermission(params, toolsName) {
  if (!toolsName) return false;
  const tc = params?.toolCall || {}, name = firstStr(tc.name, tc.title);
  return name.startsWith(`mcp__${toolsName}__`) || name.startsWith(`${toolsName}:`) || tc.rawInput?.server === toolsName;
}

export function permissionOf(params) {
  const tc = params?.toolCall || {};
  const opts = Array.isArray(params?.options) && params.options.length ? params.options : [
    { optionId: 'allow_once', kind: 'allow_once', name: 'Allow' },
    { optionId: 'reject_once', kind: 'reject_once', name: 'Deny' },
  ];
  const choices = opts.map((o) => ({
    id: String(o.optionId),
    label: String(o.name || CHOICE_LABEL[o.kind] || o.optionId),
    tone: CHOICE_TONE[o.kind] || (/deny|reject/i.test(o.optionId) ? 'deny' : /always/i.test(o.optionId) ? 'always' : 'allow'),
  }));
  const inp = tc.rawInput && typeof tc.rawInput === 'object' ? tc.rawInput : {};
  const why = firstStr(inp.CommandLine, inp.command, tc.locations?.[0]?.path, Object.keys(inp).length ? pretty(inp) : '');
  const text = firstStr(tc.title, tc.name && `Run ${tc.name}?`, 'Allow this action?');
  return {
    ask: { kind: 'permission', text, choices, ...(why && why !== text ? { why } : {}) },
    reply: ({ choice, reason }) => ({ outcome: { outcome: 'selected', optionId: choice }, ...(reason ? { _meta: { reason } } : {}) }),
    allowId: choices.find((c) => c.tone === 'allow')?.id || choices[0].id,
    denyId: choices.find((c) => c.tone === 'deny')?.id || choices[choices.length - 1].id,
  };
}

// ---- tokens and turn end ----
// Extracts contract TOKENS from ACP session/prompt response (`result.usage` or `result._meta.antigravity.turnUsage`),
// ensuring input >= cached + written and output >= thinking; falls back to an estimate with `guess: true` when absent.
export function tokensOf(result, { inputText = '', outputText = '' } = {}) {
  const u = result?.usage || result?._meta?.antigravity?.turnUsage;
  if (u && typeof u === 'object') {
    const cached = Math.max(0, Number(u.cachedReadTokens ?? u.cacheReadTokens ?? u.cache_read_tokens ?? 0) || 0);
    const written = Math.max(0, Number(u.cachedWriteTokens ?? u.cacheWriteTokens ?? u.cache_write_tokens ?? 0) || 0);
    const rawIn = Math.max(0, Number(u.inputTokens ?? u.input_tokens ?? 0) || 0);
    const thinking = Math.max(0, Number(u.thoughtTokens ?? u.thinkingTokens ?? u.thinking_tokens ?? 0) || 0);
    const rawOut = Math.max(0, Number(u.outputTokens ?? u.output_tokens ?? 0) || 0);
    // In Antigravity transcripts/usage, inputTokens may be uncached-only; if rawIn < cached + written, add cached + written.
    const input = rawIn >= cached + written ? rawIn : rawIn + cached + written;
    const output = rawOut >= thinking ? rawOut : rawOut + thinking;
    if (input > 0 || output > 0) {
      return { input, output, ...(cached ? { cached } : {}), ...(written ? { written } : {}), ...(thinking ? { thinking } : {}) };
    }
  }
  const input = Math.max(1, Math.ceil(String(inputText || '').length / 4));
  const output = Math.max(1, Math.ceil(String(outputText || '').length / 4));
  return { input, output, guess: true };
}

export function turnEnd(turn, result, { tokens, cost, error, time = Date.now() }) {
  const how = error ? 'failed' : result?.stopReason === 'cancelled' ? 'interrupted' : 'done';
  return { type: 'turn.end', turn, how, ...(how === 'failed' ? { error: String(error || 'Gemini gave no reason') } : {}), tokens, ...defined({ cost, at: time }) };
}

// ---- history and session/load replay ----
const isNoteBlock = (t) => t.startsWith('[IroWell note]\n');
const isSkillBlock = (t) => /^Use skill `[^`]+` \([^)]+\)\.$/.test(t.trim());

// Translates ACP `session/list` response into the contract's history response.
export function historyOf(result, { cwd, liveIds, ignoreIds, limit = 50, offset = 0 } = {}) {
  const want = cwd ? path.resolve(cwd) : null;
  const rows = [];
  for (const s of result?.sessions || []) {
    const id = s?.sessionId ? String(s.sessionId) : '';
    if (!id || ignoreIds?.has(id)) continue;
    const dir = String(s.cwd || cwd || '');
    if (want && (!dir || path.resolve(dir) !== want)) continue;
    const parsed = typeof s.updatedAt === 'number' ? s.updatedAt : Date.parse(s.updatedAt);
    const at = Number.isFinite(parsed) ? parsed : 0;
    const title = String(s.title || '').trim() || 'Gemini session';
    rows.push({ id, title, cwd: dir, at, inUse: liveIds?.has(id) ? 'yes' : 'unknown' });
  }
  rows.sort((a, b) => b.at - a.at);
  const nextFromAcp = result?.nextCursor || result?.cursor || null;
  if (nextFromAcp) {
    return { sessions: rows.slice(0, limit), cursor: String(nextFromAcp) };
  }
  const page = rows.slice(offset, offset + limit);
  return { sessions: page, ...(rows.length > offset + limit ? { cursor: `offset:${offset + limit}` } : {}) };
}

// Translates ACP `session/load` replayed `session/update` payloads into contract EVENTS (one item per step, phase: 'end').
export function readEvents(updates = [], { cwd } = {}) {
  const events = [];
  const seenIds = new Set();
  let turnNum = 0;
  let cur = null;

  const uniqueId = (raw, turn) => {
    let id = raw;
    if (seenIds.has(id)) id = `${turn}:${raw}`;
    let n = 2;
    while (seenIds.has(id)) id = `${turn}:${raw}:${n++}`;
    seenIds.add(id);
    return id;
  };

  function openTurn() {
    const id = `t${++turnNum}`;
    cur = { id, seq: 0, phase: 'user', userTexts: [], images: [], compacting: false, stream: null, tools: new Map(), out: [] };
    return cur;
  }

  function flushUser() {
    if (!cur || cur.phase !== 'user') return;
    cur.phase = 'assistant';
    if (!cur.userTexts.length && !cur.images.length) return;
    const nonMeta = cur.userTexts.filter((t) => !isNoteBlock(t) && !isSkillBlock(t));
    const text = nonMeta.length
      ? nonMeta.join('')
      : cur.userTexts.map((t) => (isNoteBlock(t) ? t.slice('[IroWell note]\n'.length) : t)).join('\n');
    if (/^\/compact(\s|$)/.test(text.trim()) && !cur.images.length) {
      cur.compacting = true;
      return;
    }
    cur.out.push({
      type: 'item', id: uniqueId(`${cur.id}:user`, cur.id), turn: cur.id, kind: 'user', phase: 'end',
      text, ...(cur.images.length ? { images: cur.images } : {}),
    });
  }

  function flushStream() {
    if (!cur?.stream) return;
    const { kind, text } = cur.stream;
    cur.stream = null;
    if (!text && kind === 'thinking') return;
    cur.out.push({
      type: 'item', id: uniqueId(`${cur.id}:${kind}:${++cur.seq}`, cur.id), turn: cur.id, kind, phase: 'end',
      ...(kind === 'text' ? { text } : text ? { text } : {}),
    });
  }

  function closeTurn() {
    if (!cur) return;
    flushUser();
    flushStream();
    for (const entry of cur.tools.values()) {
      cur.out[entry.slot] = toolItem({ ...entry.tc, toolCallId: entry.itemId }, { turn: cur.id, phase: 'end', cwd });
    }
    if (cur.out.length || cur.compacting) {
      events.push({ type: 'turn.start', turn: cur.id, by: 'user' });
      events.push(...cur.out);
      if (cur.compacting) {
        events.push({ type: 'notice', code: 'compacted', level: 'info', text: 'Context compacted', turn: cur.id });
      }
      events.push({ type: 'turn.end', turn: cur.id, how: 'done', tokens: { input: 0, output: 0 } });
    }
    cur = null;
  }

  for (const u of updates || []) {
    if (!u || typeof u !== 'object') continue;
    switch (u.sessionUpdate) {
      case 'user_message_chunk': {
        if (!cur || cur.phase !== 'user') { closeTurn(); openTurn(); }
        const c = u.content;
        if (c?.type === 'text' && typeof c.text === 'string') cur.userTexts.push(c.text);
        else if (c?.type === 'image' && typeof c.data === 'string') cur.images.push({ type: c.mimeType || 'image/png', data: c.data });
        break;
      }
      case 'agent_thought_chunk':
      case 'agent_message_chunk': {
        const text = u.content?.type === 'text' ? u.content.text : '';
        if (!text) break;
        if (!cur) openTurn();
        flushUser();
        const kind = u.sessionUpdate === 'agent_thought_chunk' ? 'thinking' : 'text';
        if (cur.stream && cur.stream.kind !== kind) flushStream();
        if (!cur.stream) cur.stream = { kind, text: '' };
        cur.stream.text += text;
        break;
      }
      case 'tool_call':
      case 'tool_call_update': {
        if (!u.toolCallId) break;
        if (!cur) openTurn();
        flushUser();
        flushStream();
        const rawId = String(u.toolCallId);
        let entry = cur.tools.get(rawId);
        if (!entry) {
          entry = { tc: mergeTool({ toolCallId: rawId }, u), itemId: uniqueId(rawId, cur.id), slot: cur.out.length };
          cur.out.push(null);
          cur.tools.set(rawId, entry);
        } else {
          entry.tc = mergeTool(entry.tc, u);
        }
        break;
      }
    }
  }
  closeTurn();
  return events;
}
