// Codex's own messages (app-server protocol of 0.173 and 0.174) as the contract's events. Nothing here asks Codex or
// keeps anything (it reads a picture a message names), so the same translation serves a turn as it runs, a conversation read again, and the events of an
// IroWell from before the contract (../../core/legacy.mjs).
import fs from 'node:fs';
import path from 'node:path';
import { COLD_MS } from '../../shared.mjs';

// A picture on disk, as an item's ({ type, data }), or null: Codex takes one by its path, and shows it from there.
const MIME = { '.png': 'image/png', '.jpeg': 'image/jpeg', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
export const picture = (file) => { const type = MIME[path.extname(file || '').toLowerCase()]; try { return type && fs.statSync(file).size <= 10 << 20 ? { type, data: fs.readFileSync(file).toString('base64') } : null; } catch { return null; } };

const pretty = (v) => (typeof v === 'string' ? v : JSON.stringify(v, null, 2));
const some = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null));

// ---- items ----
// Codex gives the shell it ran a command with around it: /bin/zsh -lc '…'.
export function bareCommand(command) {
  const m = /^\S*sh\s+-l?c\s+(?:'([\s\S]*)'|"([\s\S]*)"|(\S+))$/.exec(String(command || ''));
  if (!m) return String(command || '');
  return m[1] != null ? m[1].replace(/'\\''|'"'"'/g, "'") : m[2] != null ? m[2].replace(/\\(["\\$`])/g, '$1') : m[3];
}
// A changed file. The diff of a new or a deleted one is its text: made a diff here.
function fileOf({ path: file, kind, diff = '' }, cwd) {
  const at = (p) => (p && cwd ? path.resolve(cwd, p) : p), how = kind?.type || 'update', to = kind?.move_path;
  const isDiff = /^(@@ |--- |diff )/.test(diff);
  let text = String(diff).replace(/\n\nMoved to: .*\s*$/, '');
  if (!isDiff && text && (how === 'add' || how === 'delete')) {
    const lines = text.replace(/\n$/, '').split('\n'), n = lines.length;
    text = `@@ -${how === 'add' ? '0,0' : `1,${n}`} +${how === 'add' ? `1,${n}` : '0,0'} @@\n${lines.map((l) => (how === 'add' ? '+' : '-') + l).join('\n')}\n`;
  }
  const count = (sign) => text.split('\n').filter((l) => l[0] === sign && !l.startsWith(sign.repeat(3) + ' ')).length;
  return { path: at(file), how: to ? 'move' : how === 'update' ? 'change' : how, ...(to ? { to: at(to) } : {}), added: count('+'), removed: count('-'), ...(text ? { diff: text } : {}) };
}
// What a tool gave back: text, and images ({ type, data }).
function gave(content) {
  const text = [], images = [];
  for (const c of content || []) {
    if (typeof c?.text === 'string') text.push(c.text);
    else if (c?.type === 'image' && c.data) images.push({ type: c.mimeType || 'image/png', data: c.data });
    else if (c?.type === 'inputImage' && dataImage(c.imageUrl)) images.push(dataImage(c.imageUrl));
    else if (c != null) text.push(pretty(c));
  }
  return { ...(text.length ? { output: text.join('\n') } : {}), ...(images.length ? { images } : {}) };
}
const dataImage = (url) => { const m = /^data:(image\/[\w+.-]+);base64,(.+)$/s.exec(url || ''); return m && { type: m[1], data: m[2] }; };
const AGENT = { spawnAgent: 'Start an agent', sendInput: 'Message to an agent', sendMessage: 'Message to an agent', followupTask: 'Further work for an agent', resumeAgent: 'Resume an agent',
  wait: 'Wait for agents', closeAgent: 'Close an agent', interruptAgent: 'Interrupt an agent', listAgents: 'List agents' };

function toolOf(i, { cwd, phase, cut }) {
  const open = phase === 'end' && i.status === 'inProgress'; // (its turn ended first: cut off, or left running)
  const failed = i.status === 'failed' || i.status === 'declined' || i.success === false || (open && cut);
  switch (i.type) {
    case 'commandExecution': return { tool: 'command', name: 'Shell', command: bareCommand(i.command), ...some({ cwd: i.cwd, output: i.aggregatedOutput || null, exit: i.exitCode }), ...(failed || i.exitCode ? { failed: true } : {}), ...(open && !cut ? { background: true } : {}) };
    case 'fileChange': return { tool: 'edit', name: 'Edit', files: (i.changes || []).map((c) => fileOf(c, cwd)), ...(failed ? { failed } : {}) };
    case 'mcpToolCall': return { tool: 'mcp', name: i.tool, server: i.server, ...some({ input: i.arguments }),
      ...(i.error ? { output: i.error.message } : i.result ? (i.result.content?.length ? gave(i.result.content) : some({ output: i.result.structuredContent != null ? pretty(i.result.structuredContent) : null })) : {}), ...(failed || i.error ? { failed: true } : {}) };
    case 'dynamicToolCall': {
      const a = i.arguments, out = { ...gave(i.contentItems), ...(failed ? { failed } : {}) };
      // (IroWell's skill scripts, run for Codex outside its sandbox: shown as the command they stand for)
      if (i.tool === 'irowell' && a?.script) return { tool: 'command', name: 'Shell', command: ['irowell', a.script, ...(Array.isArray(a.args) ? a.args : [])].join(' '), describe: `IroWell ${a.script}`, ...out };
      return { tool: 'other', name: i.tool, ...some({ input: a }), ...out };
    }
    case 'webSearch': {
      const a = i.action || {};
      if (a.type === 'openPage' && a.url) return { tool: 'fetch', name: 'Open page', url: a.url };
      if (a.type === 'findInPage' && a.url) return { tool: 'fetch', name: 'Find in page', url: a.url, ...some({ output: a.pattern && `Looked for “${a.pattern}”` }) };
      const links = (i.results || []).filter((r) => /^https?:/.test(r?.url || '')).map((r) => some({ url: r.url, title: typeof r.title === 'string' ? r.title : null }));
      return { tool: 'websearch', name: 'Web search', query: a.query || a.queries?.join(' · ') || i.query || '', ...(links.length ? { links } : {}) };
    }
    case 'collabAgentToolCall': {
      const output = Object.values(i.agentsStates || {}).map((a) => [a.status, a.message].filter(Boolean).join('\n')).join('\n\n');
      const own = { describe: AGENT[i.tool] || i.tool, ...some({ model: i.model }) };
      return { ...(i.prompt ? { tool: 'agent', name: 'Agent', prompt: i.prompt, ...own } : { tool: 'other', name: own.describe }), ...(output ? { output } : {}), ...(failed ? { failed } : {}) };
    }
    case 'subAgentActivity': return { tool: 'other', name: `Agent ${i.kind}`, ...some({ output: i.agentPath }) };
    case 'imageView': return { tool: 'read', name: 'View image', path: i.path };
    case 'imageGeneration': return { tool: 'other', name: 'Generate an image', ...some({ input: i.revisedPrompt, output: i.savedPath }), ...(i.result ? { images: [{ type: 'image/png', data: i.result }] } : {}), ...(i.failure || failed ? { failed: true } : {}) };
    case 'functionCallOutput': return { tool: 'other', name: i.name, ...(typeof i.output === 'string' ? { output: i.output } : gave(i.output)) };
    default: { // (one this doesn't know yet: shown as it is, rather than not at all)
      const { id, type, status, startedAtMs, completedAtMs, ...rest } = i;
      return { tool: 'other', name: type, ...(Object.keys(rest).length ? { input: rest } : {}), ...(failed ? { failed } : {}) };
    }
  }
}

// An item as one event, or null for nothing to show. `cut`: its turn ended before it did, interrupted or failed;
// `image(path)`: { type, data } of a picture on disk, or null.
export function itemEvent(i, { turn, phase = 'end', cwd, time, cut = false, image = () => null }) {
  const base = { type: 'item', id: i.id, turn, phase, ...some({ at: i.startedAtMs ?? time }) };
  switch (i.type) {
    case 'userMessage': {
      const parts = i.content || [], images = parts.map((c) => (c.type === 'image' ? dataImage(c.url) : c.type === 'localImage' ? image(c.path) : null)).filter(Boolean);
      return { ...base, phase: 'end', kind: 'user', text: parts.filter((c) => c.type === 'text').map((c) => c.text).join('\n'), ...(images.length ? { images } : {}) };
    }
    case 'hookPrompt': return { ...base, phase: 'end', kind: 'note', source: 'other', title: 'A hook', body: (i.fragments || []).map((f) => f.text).join('\n\n') };
    case 'agentMessage': case 'plan': return { ...base, kind: 'text', text: i.text || '' };
    case 'reasoning': { const text = thought(i); return { ...base, kind: 'thinking', ...(text ? { text } : {}) }; }
    case 'contextCompaction': return phase === 'end' ? { type: 'notice', code: 'compacted', level: 'info', text: 'Context compacted', turn, ...some({ at: i.completedAtMs ?? time }) } : null;
    default: return { ...base, kind: 'tool', ...toolOf(i, { cwd, phase, cut }) };
  }
}
// (Codex keeps most of its reasoning to itself: there may be no text at all)
const thought = (i) => ((i.summary?.length ? i.summary : i.content) || []).join('\n\n');

// The item a delta belongs to grows by this: { of, text }, or null for one that isn't shown as it comes.
export function deltaOf(method, p) {
  switch (method) {
    case 'item/agentMessage/delta': case 'item/plan/delta': return { of: 'text', text: p.delta || '' };
    case 'item/commandExecution/outputDelta': return { of: 'output', text: p.delta || '' };
    case 'item/reasoning/summaryTextDelta': return { of: 'thinking', text: p.delta || '' };
    case 'item/reasoning/summaryPartAdded': return p.summaryIndex ? { of: 'thinking', text: '\n\n' } : null;
    default: return null;
  }
}

// ---- turns ----
const HOW = { completed: 'done', interrupted: 'interrupted', failed: 'failed' };
export const turnEnd = (t, { tokens = { input: 0, output: 0 }, cost, time } = {}) => {
  const how = HOW[t.status] || 'interrupted';
  return { type: 'turn.end', turn: t.id, how, ...(how === 'failed' ? { error: t.error?.message || 'Codex gave no reason' } : {}), tokens, ...some({ cost, at: t.completedAt ? t.completedAt * 1000 : time }) };
};
export const startedBy = (t) => { const first = t.items?.find((i) => !['hookPrompt'].includes(i.type))?.type; return ['userMessage', 'contextCompaction'].includes(first) ? 'user' : 'self'; };
// A conversation as Codex has it on file. A turn it died in has no end there: it gets one.
export function readEvents(turns, { cwd, image } = {}) {
  return turns.flatMap((t) => {
    const time = t.startedAt ? t.startedAt * 1000 : undefined;
    return [{ type: 'turn.start', turn: t.id, by: startedBy(t), ...some({ at: time }) },
      ...(t.items || []).map((i) => itemEvent(i, { turn: t.id, cwd, time, image, cut: t.status !== 'completed' })).filter(Boolean), turnEnd(t)];
  });
}
// What a turn used, by the conversation's totals before and after it (no total from before: its last request only).
export function tokensOf(usage, before) {
  if (!usage) return { input: 0, output: 0 };
  const n = (k) => Math.max(0, before ? (usage.total[k] || 0) - (before[k] || 0) : usage.last[k] || 0);
  return { input: n('inputTokens'), output: n('outputTokens'), cached: n('cachedInputTokens'), ...(usage.total.cacheWriteInputTokens ? { written: n('cacheWriteInputTokens') } : {}), thinking: n('reasoningOutputTokens') };
}

// ---- requests ----
// What Codex asks, and how each answer goes back to it: { ask: the event's own fields, reply({ choice, answers }) → its
// result }, or null for a request IroWell doesn't know.
export function requestOf(method, p) {
  if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
    const offered = p.availableDecisions || ['accept', 'acceptForSession', 'decline', 'cancel'], by = new Map(offered.map((d, i) => [typeof d === 'string' ? d : `rule-${i}`, d]));
    const edit = method.startsWith('item/fileChange'), net = p.networkApprovalContext;
    const why = [p.cwd && `In ${p.cwd}`, p.grantRoot && `Asks to write under ${p.grantRoot} from now on`, p.additionalPermissions && `With more permissions:\n${pretty(clean(p.additionalPermissions))}`].filter(Boolean).join('\n');
    return {
      ask: { kind: 'permission', text: p.reason || (net ? `Connect to ${net.host}?` : edit ? 'Make these changes?' : p.command ? `Run ${bareCommand(p.command)}?` : 'Go on with this command?'), choices: [...by].map(([id, d]) => choiceOf(id, d)), ...(why ? { why } : {}) },
      reply: ({ choice }) => ({ decision: by.get(choice) }),
    };
  }
  if (method === 'item/permissions/requestApproval') {
    const grant = { turn: 'turn', session: 'session' };
    return {
      ask: { kind: 'permission', text: p.reason || 'Give Codex more permissions?', why: pretty(clean(p.permissions)), choices: [
        { id: 'turn', label: 'Allow this turn', tone: 'allow' }, { id: 'session', label: 'Allow this session', tone: 'always', scope: 'until this session ends' }, { id: 'no', label: 'Deny', tone: 'deny' }] },
      reply: ({ choice }) => (grant[choice] ? { permissions: p.permissions, scope: grant[choice] } : { permissions: {}, scope: 'turn' }),
    };
  }
  if (method === 'item/tool/requestUserInput') {
    return {
      ask: { kind: 'question', questions: p.questions.map((q) => ({ id: q.id, text: q.question, ...some({ title: q.header }), own: true, ...(q.isSecret ? { secret: true } : {}),
        options: (q.options || []).map((o) => ({ id: o.label, label: o.label, ...some({ description: o.description || null }) })) })) },
      reply: ({ answers = {} }) => ({ answers: Object.fromEntries(Object.entries(answers).map(([id, list]) => [id, { answers: list }])) }),
    };
  }
  if (method === 'mcpServer/elicitation/request') {
    const fields = Object.entries(p.requestedSchema?.properties || {}).map(([id, s]) => fieldOf(id, s, p.requestedSchema.required?.includes(id)));
    if (p.mode !== 'url' && !fields.length) return null;
    return {
      ask: { kind: 'form', text: p.message || `${p.serverName} asks for something`, ...(p.mode === 'url' ? { url: p.url } : { fields: fields.map((f) => f.shown) }) },
      reply({ answers }) {
        if (!answers) return { action: 'decline', content: null, _meta: null };
        const content = {};
        for (const f of fields) if (answers[f.shown.id]?.length) content[f.shown.id] = f.value(answers[f.shown.id]);
        return { action: 'accept', content: p.mode === 'url' ? null : content, _meta: null };
      },
    };
  }
  return null;
}
const clean = (o) => JSON.parse(JSON.stringify(o, (k, v) => (v === null ? undefined : v)));
const LABELS = { accept: ['Allow', 'allow'], acceptForSession: ['Allow this session', 'always', 'until this session ends'], decline: ['Deny', 'deny'], cancel: ['Deny and stop', 'deny', 'the turn ends here'] };
function choiceOf(id, d) {
  const rule = d?.acceptWithExecpolicyAmendment?.execpolicy_amendment, net = d?.applyNetworkPolicyAmendment?.network_policy_amendment;
  const [label, tone, scope] = LABELS[id] || (rule ? [`Always allow ${rule.join(' ')}`, 'always', 'kept in Codex’s rules'] : net ? [`Always ${net.action === 'deny' ? 'deny' : 'allow'} ${net.host}`, net.action === 'deny' ? 'deny' : 'always', 'kept in Codex’s rules'] : [pretty(d), 'always']);
  return { id, label, tone, ...(scope ? { scope } : {}) };
}
// A field of an MCP server's form, and its value from the page's answer (a list of texts).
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

// ---- configuration ----
// The permissions control: Codex's permission profiles, and its own reviewer as one more step between asking and not.
export const SANDBOX = { readOnly: ':read-only', workspaceWrite: ':workspace', dangerFullAccess: ':danger-full-access' };
export const configProfile = (config) => config.default_permissions || { 'read-only': ':read-only', 'workspace-write': ':workspace', 'danger-full-access': ':danger-full-access' }[config.sandbox_mode] || null;
const PROFILES = {
  ':read-only': { label: 'Read only', description: 'Read files; ask before changes outside the sandbox', tone: 'ask', cycle: true },
  ':workspace': { label: 'Auto · workspace', description: 'Edit files and run commands in the workspace; ask before going outside it', tone: 'auto', cycle: true },
  ':danger-full-access': { label: 'Full access', description: 'No sandbox restrictions or approval prompts', tone: 'open', confirm: 'Codex can access files and run commands without sandbox restrictions or approval prompts.' },
};
const REVIEW = { id: 'auto-review', label: 'Auto-review · Approve for me', description: 'Automatically review requests to go outside the workspace; keep sandbox restrictions', tone: 'auto', cycle: true };
// What one choice means to Codex: { permissions, approvalPolicy?, approvalsReviewer? } (a profile of the user's own
// says nothing about the last two: what the configuration has).
export function profileSettings(id) {
  const permissions = id === REVIEW.id ? ':workspace' : id;
  return { permissions, ...(PROFILES[permissions] ? { approvalPolicy: permissions === ':danger-full-access' ? 'never' : 'on-request', approvalsReviewer: id === REVIEW.id ? 'auto_review' : 'user' } : {}) };
}
export const profileId = (permissions, reviewer) => (permissions === ':workspace' && reviewer === 'auto_review' ? REVIEW.id : permissions);
export function accessOf(profiles, config, requirements) {
  const NOT = 'Not allowed on this host';
  const allowed = (id) => { const { approvalPolicy: p, approvalsReviewer: r } = profileSettings(id);
    return (!p || !requirements?.allowedApprovalPolicies || requirements.allowedApprovalPolicies.some((x) => x === p)) && (!r || !requirements?.allowedApprovalsReviewers || requirements.allowedApprovalsReviewers.includes(r)); };
  const options = profiles.flatMap((p) => {
    const own = { id: p.id, label: p.id, tone: 'ask', ...PROFILES[p.id], ...some({ description: p.description || null }), ...(p.allowed === false || !allowed(p.id) ? { disabled: NOT } : {}) };
    return p.id === ':workspace' ? [own, { ...REVIEW, ...(p.allowed === false || !allowed(REVIEW.id) ? { disabled: NOT } : {}) }] : [own];
  });
  const now = profileId(configProfile(config) || ':workspace', config.approvals_reviewer);
  return { groups: [{ id: 'profile', label: 'Permissions', options }], ...(options.some((o) => o.id === now && !o.disabled) ? { default: { profile: now } } : {}) };
}

export function modelsOf(list, config) {
  const models = list.map((m) => {
    const efforts = (m.supportedReasoningEfforts || []).map((e) => ({ id: e.reasoningEffort, label: e.reasoningEffort })), own = config.model_reasoning_effort;
    const effort = efforts.some((e) => e.id === own) ? own : m.defaultReasoningEffort || undefined;
    return { id: m.model, label: m.displayName || m.model, ...some({ description: m.description || null, effort }), ...(efforts.length ? { efforts } : {}), cacheMs: COLD_MS };
  });
  const now = config.model || list.find((m) => m.isDefault)?.model || list[0]?.model;
  // (a model of the configuration's own provider, which Codex's list doesn't have)
  if (now && !models.some((m) => m.id === now)) models.unshift({ id: now, label: now, ...some({ effort: config.model_reasoning_effort }), cacheMs: COLD_MS });
  return { models, ...(now ? { default: now } : {}) };
}

// The limits of the plan, Codex's own first (Rate limits of other products of it have a name).
export function windowsOf(r) {
  const by = r?.rateLimitsByLimitId || (r?.rateLimits ? { codex: r.rateLimits } : {});
  return Object.entries(by).sort(([a], [b]) => (b === 'codex') - (a === 'codex')).flatMap(([id, b]) => ['primary', 'secondary'].flatMap((k) => {
    const w = b?.[k];
    if (!Number.isFinite(w?.usedPercent)) return [];
    const minutes = w.windowDurationMins, long = minutes > 1440 ? `${Math.round(minutes / 1440)} days` : minutes ? `${Math.round(minutes / 6) / 10} hours` : k;
    return [{ id: `${id}-${k}`, label: id === 'codex' ? long : `${b.limitName || id} · ${long}`, used: Math.min(100, Math.max(0, w.usedPercent)), ...some({ resets: Number.isFinite(w.resetsAt) ? w.resetsAt * 1000 : null, minutes: minutes || null }) }];
  }));
}
const word = (s) => s[0].toUpperCase() + s.slice(1);
export function accountOf({ account: a, requiresOpenaiAuth }, config) {
  const id = config.model_provider || 'openai', p = config.model_providers?.[id] || {}, custom = !['openai', 'ollama', 'lmstudio'].includes(id);
  let base = '';
  if (p.base_url) try { const url = new URL(p.base_url); url.username = url.password = url.search = url.hash = ''; base = url.toString(); } catch {} // (only what may be shown: a key can be in it)
  const key = !p.requires_openai_auth && p.env_key;
  return { signedIn: !!a || requiresOpenaiAuth === false, ...some({ name: a?.workspaceName, email: a?.email, plan: a?.planType ? `ChatGPT ${word(a.planType)}` : null,
    method: key ? `the key in ${key}` : { chatgpt: 'ChatGPT', apiKey: 'API key', amazonBedrock: 'Amazon Bedrock', gcp: 'Google Cloud' }[a?.type] || (requiresOpenaiAuth === false ? 'the provider’s own configuration' : null),
    provider: custom || base ? [p.name || id, base].filter(Boolean).join(' · ') : null }) };
}
const MCP = { notStarted: 'unknown', starting: 'starting', connected: 'connected', authenticationRequired: 'signin', failed: 'failed', cancelled: 'failed', disabled: 'off' };
export const serverOf = (m) => ({ name: m.name, state: MCP[m.runtimeStatus] || (m.authStatus === 'notLoggedIn' ? 'signin' : 'unknown'), ...(m.tools && Object.keys(m.tools).length ? { tools: Object.values(m.tools).map((t) => t.name) } : {}), ...some({ why: m.toolsError }) });
