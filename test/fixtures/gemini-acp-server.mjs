#!/usr/bin/env node
// Deterministic stand-in for the Antigravity CLI (`agy`) and its ACP stdio server (`agy acp`), for tests.
// No real model calls, no network, no access to the user's ~/.gemini. State lives in IRO_TEST_GEMINI_STATE
// and transcripts in IRO_TEST_GEMINI_APP_DATA.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';

const stateDir = process.env.IRO_TEST_GEMINI_STATE || path.join(process.cwd(), '.gemini-fixture');
const appDataDir = process.env.IRO_TEST_GEMINI_APP_DATA || path.join(stateDir, 'app-data');
fs.mkdirSync(stateDir, { recursive: true });
fs.mkdirSync(appDataDir, { recursive: true });

const AUTH_FILE = path.join(stateDir, 'auth.json');
const SESSIONS_FILE = path.join(stateDir, 'sessions.json');
const WIRE_FILE = path.join(stateDir, 'wire.jsonl');

const readJson = (file, dflt) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return dflt; } };
const writeJson = (file, val) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(val, null, 2)); };
const authState = () => readJson(AUTH_FILE, { signedIn: true, email: 'gemini-fixture@example.invalid', method: 'Google OAuth' });
const allSessions = () => readJson(SESSIONS_FILE, {});
const saveSessions = (s) => writeJson(SESSIONS_FILE, s);
const logWire = (obj) => fs.appendFileSync(WIRE_FILE, JSON.stringify(obj) + '\n');

const AVAILABLE_MODELS = [
  { modelId: 'gemini-4-neon-high', name: 'Gemini Neon (High)' },
  { modelId: 'gemini-4-neon-xhigh', name: 'Gemini Neon (XHigh)' },
  { modelId: 'gemini-4-neon-medium', name: 'Gemini Neon (Medium)' },
  { modelId: 'gemini-4-neon-low', name: 'Gemini Neon (Low)' },
  { modelId: 'gemini-helium-high', name: 'Gemini Helium (High)' },
  { modelId: 'gemini-helium-low', name: 'Gemini Helium (Low)' },
  { modelId: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
];
const AVAILABLE_MODES = [
  { id: 'default', name: 'Default', description: 'Ask before edits and commands, per your permission settings.' },
  { id: 'accept-edits', name: 'Accept edits', description: 'Approve file edits in the workspace without asking.' },
  { id: 'auto', name: 'Auto', description: 'Approve edits and safe commands; ask before irreversible actions.' },
  { id: 'plan', name: 'Plan', description: 'Plan carefully before executing a task.' },
];
const configOptionsOf = (s) => [
  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: s.model, options: [
    { value: 'gemini-4-neon', name: 'Gemini Neon' },
    { value: 'gemini-helium', name: 'Gemini Helium' },
    { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
  ] },
  { id: 'thought_level', name: 'Thinking Level', category: 'thought_level', type: 'select', currentValue: s.effort, options: [
    { value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }, { value: 'xhigh', name: 'Extra' },
  ] },
  { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: s.mode, options: AVAILABLE_MODES.map((m) => ({ value: m.id, name: m.name, description: m.description })) },
];

const argv = process.argv.slice(2);
const cmd = argv[0];

// ---- CLI subcommands ----
if (cmd === '--version') {
  console.log('1.6.6');
  process.exit(0);
}
if (cmd === 'login') {
  if (argv.includes('--status')) {
    const a = authState();
    if (!a.signedIn) { console.error('Not signed in.'); process.exit(1); }
    console.log(`Signed in as ${a.email} (${a.method}).`);
    process.exit(0);
  }
  if (argv.includes('--no-browser')) {
    process.stdout.write('Open this URL in a browser to sign in with Google:\n\n  https://accounts.google.com/o/oauth2/auth?state=fixture\n\nPaste the authorization code (or full callback URL) and press Enter:\n');
    const rl = createInterface({ input: process.stdin });
    rl.once('line', (line) => {
      rl.close();
      const code = line.trim();
      if (!code || code === 'bad') { console.error('Invalid authorization code'); process.exit(1); }
      writeJson(AUTH_FILE, { signedIn: true, email: 'gemini-fixture@example.invalid', method: 'Google OAuth' });
      console.log('Signed in.');
      process.exit(0);
    });
    // keep process open for line
  } else {
    writeJson(AUTH_FILE, { signedIn: true, email: 'gemini-fixture@example.invalid', method: 'Google OAuth' });
    process.exit(0);
  }
} else if (cmd === 'logout') {
  writeJson(AUTH_FILE, { signedIn: false });
  process.exit(0);
} else if (cmd === 'models') {
  for (const m of AVAILABLE_MODELS) console.log(`${m.modelId.padEnd(30)}${m.name}`);
  process.exit(0);
} else if (cmd === 'usage') {
  const custom = process.env.IRO_TEST_GEMINI_LIMITS ? JSON.parse(process.env.IRO_TEST_GEMINI_LIMITS) : null;
  const groups = custom || [{
    name: 'Gemini Models',
    buckets: [
      { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.85, reset_time: new Date(Date.now() + 5 * 86400e3).toISOString() },
      { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.72, reset_time: new Date(Date.now() + 3 * 3600e3).toISOString() },
    ],
  }];
  console.log(JSON.stringify({ conversation_id: '', status: 'SUCCESS', command: { name: 'usage', data: { groups } } }));
  process.exit(0);
} else if (cmd === 'conversations' && argv[1] === 'clean') {
  const ids = argv.slice(2).filter((a) => !a.startsWith('-'));
  const sessions = allSessions();
  for (const id of ids) {
    delete sessions[id];
    fs.rmSync(path.join(appDataDir, 'brain', id), { recursive: true, force: true });
  }
  saveSessions(sessions);
  process.exit(0);
} else if (cmd === 'acp') {
  runAcp();
} else {
  console.error(`Unknown fixture command: ${argv.join(' ')}`);
  process.exit(1);
}

// ---- ACP JSON-RPC 2.0 stdio server ----
function runAcp() {
  const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\n');
  const notify = (method, params) => send({ method, params });
  const pendingClient = new Map(); // serverRequestId -> { resolve }
  const activePrompts = new Map(); // sessionId -> { rpcId, cancel() }
  let serverReqId = 1;

  function askClient(method, params) {
    const id = serverReqId++;
    return new Promise((resolve) => {
      pendingClient.set(id, { resolve });
      send({ id, method, params });
    });
  }

  function recordTranscript(sessionId, model, effort, inputUncached, cached, output) {
    const file = path.join(appDataDir, 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const fullModel = effort && !/orchestrator/.test(model) ? `${model}-${effort}` : model;
    const row = {
      step_index: Date.now() % 100000,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date().toISOString(),
      model: fullModel,
      input_tokens: inputUncached,
      cache_read_tokens: cached,
      output_tokens: output,
    };
    fs.appendFileSync(file, JSON.stringify(row) + '\n');
  }

  const rl = createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    logWire(msg);
    // Response to a server->client request (e.g. session/request_permission).
    if (!msg.method && msg.id != null) {
      const p = pendingClient.get(msg.id);
      if (p) { pendingClient.delete(msg.id); p.resolve(msg.result); }
      return;
    }
    const { id, method, params: p = {} } = msg;
    if (method === 'initialize') {
      return send({
        id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: true, audio: true, embeddedContext: true },
            sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, fork: {} },
            mcpCapabilities: { http: true },
            auth: { logout: {} },
            _meta: { antigravity: { tier: true, systemPrompt: { append: true }, autoReview: true, turnUsage: true } },
          },
          agentInfo: { name: 'Antigravity ACP Server', version: '1.6.6' },
          authMethods: [{ id: 'oauth-personal', name: 'Continue with Google', description: 'Log in with your Google account' }],
        },
      });
    }
    if (method === 'logout') {
      writeJson(AUTH_FILE, { signedIn: false });
      return send({ id, result: {} });
    }
    if (method === 'session/new') {
      const sid = randomUUID();
      const s = {
        id: sid, cwd: p.cwd || process.cwd(), mcpServers: p.mcpServers || [],
        systemPrompt: p._meta?.antigravity?.systemPrompt?.append || '',
        model: 'gemini-4-neon', effort: 'high', mode: 'auto', contextUsed: 0,
        title: '', updatedAt: new Date().toISOString(), updates: [],
      };
      const all = allSessions();
      all[sid] = s;
      saveSessions(all);
      send({
        id,
        result: {
          sessionId: sid,
          models: { availableModels: AVAILABLE_MODELS, currentModelId: `${s.model}-${s.effort}` },
          modes: { currentModeId: s.mode, availableModes: AVAILABLE_MODES },
          configOptions: configOptionsOf(s),
          _meta: { antigravity: { tier: { name: 'Google AI Pro', id: 'g1-pro-tier' } } },
        },
      });
      notify('session/update', {
        sessionId: sid,
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            { name: 'compact', description: 'Compact the conversation now' },
            { name: 'goal', description: 'Run until the specified goal is finished' },
            { name: 'plan', description: 'Plan carefully before executing' },
          ],
        },
      });
      notify('session/update', { sessionId: sid, update: { sessionUpdate: 'usage_update', used: 0, size: 1048576 } });
      return;
    }
    if (method === 'session/list') {
      const want = p.cwd ? path.resolve(p.cwd) : null;
      const sessions = Object.values(allSessions())
        .filter((s) => (s.updates || []).length > 0 && (!want || path.resolve(s.cwd) === want))
        .sort((a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0))
        .map((s) => ({ sessionId: s.id, cwd: s.cwd, title: s.title || 'Gemini session', updatedAt: s.updatedAt || new Date().toISOString() }));
      return send({ id, result: { sessions } });
    }
    if (method === 'session/load' || method === 'session/resume') {
      const all = allSessions(), s = all[p.sessionId];
      if (!s) return send({ id, error: { code: -32002, message: `Session not found: ${p.sessionId}` } });
      if (p.mcpServers?.length) s.mcpServers = p.mcpServers;
      if (p._meta?.antigravity?.systemPrompt?.append) s.systemPrompt = p._meta.antigravity.systemPrompt.append;
      saveSessions(all);
      if (method === 'session/load') {
        for (const update of s.updates || []) notify('session/update', { sessionId: s.id, update });
      }
      return send({
        id,
        result: {
          sessionId: s.id,
          models: { availableModels: AVAILABLE_MODELS, currentModelId: `${s.model}-${s.effort}` },
          modes: { currentModeId: s.mode, availableModes: AVAILABLE_MODES },
          configOptions: configOptionsOf(s),
          _meta: { antigravity: { tier: { name: 'Google AI Pro', id: 'g1-pro-tier' } } },
        },
      });
    }
    if (method === 'session/close') {
      return send({ id, result: {} });
    }
    if (method === 'session/set_mode') {
      const all = allSessions(), s = all[p.sessionId];
      if (!s) return send({ id, error: { code: -32002, message: 'Session not found' } });
      s.mode = p.modeId;
      saveSessions(all);
      send({ id, result: {} });
      notify('session/update', { sessionId: s.id, update: { sessionUpdate: 'current_mode_update', currentModeId: s.mode } });
      return;
    }
    if (method === 'session/set_config_option') {
      const all = allSessions(), s = all[p.sessionId];
      if (!s) return send({ id, error: { code: -32002, message: 'Session not found' } });
      if (p.configId === 'model') s.model = p.value;
      else if (p.configId === 'thought_level') s.effort = p.value;
      else if (p.configId === 'mode') s.mode = p.value;
      saveSessions(all);
      const configOptions = configOptionsOf(s);
      send({ id, result: { configOptions } });
      notify('session/update', { sessionId: s.id, update: { sessionUpdate: 'config_option_update', configOptions } });
      return;
    }
    if (method === 'session/cancel') {
      const active = activePrompts.get(p.sessionId);
      if (active) active.cancel();
      return;
    }
    if (method === 'session/prompt') {
      void handlePrompt(id, p);
      return;
    }
    if (id != null) send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  });

  async function handlePrompt(rpcId, p) {
    const all = allSessions(), s = all[p.sessionId];
    if (!s) return send({ id: rpcId, error: { code: -32002, message: 'Session not found' } });
    const blocks = p.prompt || [];
    const texts = blocks.filter((b) => b.type === 'text').map((b) => b.text);
    const images = blocks.filter((b) => b.type === 'image');
    const notes = texts.filter((t) => t.startsWith('[IroWell note]'));
    const userText = texts.at(-1) || '';
    s.updates ||= [];
    const emitUpdate = (update) => {
      s.updates.push(update);
      notify('session/update', { sessionId: s.id, update });
    };
    if (!s.title && userText && !userText.startsWith('/compact')) s.title = userText.split('\n')[0].slice(0, 60);
    s.updatedAt = new Date().toISOString();
    for (const b of blocks) {
      if (b.type === 'text') s.updates.push({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: b.text } });
      else if (b.type === 'image') s.updates.push({ sessionUpdate: 'user_message_chunk', content: { type: 'image', data: b.data, mimeType: b.mimeType } });
    }
    saveSessions(all);

    let cancelled = false;
    let cancelResolve = null;
    const cancelWait = new Promise((r) => { cancelResolve = r; });
    activePrompts.set(s.id, { rpcId, cancel() { cancelled = true; cancelResolve?.(); } });

    const done = (stopReason = 'end_turn', extraUsage = null) => {
      activePrompts.delete(s.id);
      const usage = extraUsage || { inputTokens: 1200, cachedReadTokens: 400, outputTokens: 150, thoughtTokens: 20 };
      s.contextUsed = (s.contextUsed || 0) + usage.inputTokens + usage.outputTokens;
      s.updatedAt = new Date().toISOString();
      saveSessions(all);
      notify('session/update', { sessionId: s.id, update: { sessionUpdate: 'usage_update', used: s.contextUsed, size: 1048576 } });
      if (stopReason === 'end_turn') {
        recordTranscript(s.id, s.model, s.effort, usage.inputTokens - usage.cachedReadTokens, usage.cachedReadTokens, usage.outputTokens);
      }
      send({ id: rpcId, result: { stopReason, usage } });
    };

    if (userText === 'fail') {
      activePrompts.delete(s.id);
      return send({ id: rpcId, error: { code: -32000, message: 'Simulated Gemini error' } });
    }
    if (userText === 'stream-hold') {
      emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working...' } });
      await cancelWait;
      return done('cancelled');
    }
    if (userText === 'given') {
      const payload = JSON.stringify({
        instructions: s.systemPrompt,
        skills: s.systemPrompt,
        tools: (s.mcpServers || []).map((m) => m.name),
        notes,
        images: images.length,
      });
      emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: payload } });
      return done('end_turn');
    }
    if (userText === 'think') {
      emitUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Analyzing ' } });
      emitUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'carefully.' } });
      emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'All thought through.' } });
      return done('end_turn');
    }
    if (userText === 'edit') {
      const tid = `tc-${randomUUID().slice(0, 8)}`;
      emitUpdate({ sessionUpdate: 'tool_call', toolCallId: tid, name: 'edit_file', title: 'Edit hello.txt', kind: 'edit', status: 'in_progress', locations: [{ path: 'hello.txt' }] });
      emitUpdate({ sessionUpdate: 'tool_call_update', toolCallId: tid, status: 'completed', content: [{ type: 'diff', path: 'hello.txt', oldText: 'hello\n', newText: 'hello world\n' }] });
      emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Edited hello.txt.' } });
      return done('end_turn');
    }
    if (userText === 'run' || userText === 'approve') {
      const tid = `tc-${randomUUID().slice(0, 8)}`;
      const needsAsk = userText === 'approve' || s.mode === 'default';
      const toolCall = { toolCallId: tid, name: userText === 'approve' ? 'run_command' : 'read_file', title: userText === 'approve' ? 'Run echo approved' : 'Read README.md', kind: userText === 'approve' ? 'execute' : 'read', status: 'in_progress', rawInput: userText === 'approve' ? { CommandLine: 'echo approved' } : { Path: 'README.md' } };
      emitUpdate({ sessionUpdate: 'tool_call', ...toolCall });
      if (needsAsk) {
        const resp = await Promise.race([
          askClient('session/request_permission', {
            sessionId: s.id,
            toolCall,
            options: [
              { optionId: 'allow_once', kind: 'allow_once', name: 'Allow' },
              { optionId: 'allow_always', kind: 'allow_always', name: 'Always allow' },
              { optionId: 'reject_once', kind: 'reject_once', name: 'Deny' },
            ],
          }),
          cancelWait.then(() => ({ outcome: { outcome: 'cancelled' } })),
        ]);
        if (cancelled || resp?.outcome?.outcome === 'cancelled') {
          emitUpdate({ sessionUpdate: 'tool_call_update', toolCallId: tid, status: 'cancelled' });
          return done('cancelled');
        }
        const chosen = resp?.outcome?.optionId || 'reject_once';
        if (chosen.startsWith('reject')) {
          emitUpdate({ sessionUpdate: 'tool_call_update', toolCallId: tid, status: 'failed', rawOutput: { error: 'Denied by user' } });
          emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Understood, skipped.' } });
          return done('end_turn');
        }
      }
      emitUpdate({ sessionUpdate: 'tool_call_update', toolCallId: tid, status: 'completed', rawOutput: { stdout: 'ok\n', exitCode: 0 } });
      emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Tool finished.' } });
      return done('end_turn');
    }
    if (userText.startsWith('/compact')) {
      s.contextUsed = 100;
      emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Compacted.' } });
      return done('end_turn', { inputTokens: 200, cachedReadTokens: 0, outputTokens: 20 });
    }
    // Default text reply (streamed in two chunks).
    const parts = /all of it works/i.test(userText) ? ['all of it ', 'works'] : ['Hello from ', 'Gemini!'];
    for (const chunk of parts) {
      emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: chunk } });
    }
    return done('end_turn');
  }
}
