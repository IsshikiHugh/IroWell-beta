// Gemini, run through the Antigravity CLI (`agy`): one long-lived `agy acp` JSON-RPC process for conversations
// (./acp.mjs), plus CLI subcommands for login, quota limits and ephemeral cleanup. Native translation is in
// ./translate.mjs, transcript cost accounting in ./usage.mjs and ./prices.mjs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { accessValueProblem } from '../contract.mjs';
import { defineEngine } from '../registry.mjs';
import { within } from '../util.mjs';
import { GeminiAcp, geminiInstallation } from './acp.mjs';
import support from './support.mjs';
import { accessOf, accountOf, commandsOf, historyOf, isOwnToolsPermission, mcpServersOf, mergeTool, modelsOf, permissionOf, readEvents, splitModelId, tokensOf, toolItem, turnEnd, windowsOf } from './translate.mjs';
import { costOf, geminiRows } from './usage.mjs';
import { PAGE, PRICES, pageName, parsePage } from './prices.mjs';
import { priceLearner } from '../../prices-learn.mjs';

const readJson = (file, none) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return none; } };
const envList = (env = {}) => Object.entries(env).map(([name, value]) => ({ name, value: String(value) }));
const acpToolsServer = (t) => ({ name: t.name, command: t.command, args: t.args, env: envList(t.env) });
const skillsNote = (skills = []) => (skills.length ? '## IroWell skills\nThe following IroWell skills are available (read a skill file when needed):\n'
  + skills.map((s) => `- \`irowell:${s.name}\` (${s.path}): ${s.description}`).join('\n') : '');

export default defineEngine({ ...support, create });

function create(host) {
  const geminiRoot = path.resolve(process.env.IRO_TEST_GEMINI_HOME || path.join(os.homedir(), '.gemini'));
  const appDataDir = path.resolve(process.env.IRO_TEST_GEMINI_APP_DATA || path.join(geminiRoot, 'antigravity-cli'));
  const mcpConfigFile = path.join(geminiRoot, 'config', 'mcp_config.json');
  const installation = geminiInstallation();
  const acp = new GeminiAcp(installation);
  const learned = priceLearner({ engine: 'gemini', table: PRICES, url: PAGE, parse: parsePage, name: pageName, file: path.join(host.home, 'prices-learned.json'), log: host.log });

  const live = new Map(); // ACP sessionId -> session state
  const helpers = new Map(); // ACP sessionId -> helper agent state
  const loading = new Map(); // ACP sessionId -> buffered session/load replay updates
  const reading = new Map(); // ACP sessionId -> in-flight unattached read() promise
  const opening = new Map(); // ACP sessionId -> in-flight resume promise
  let metaCache = null; // last ACP session/new result (models, modes, configOptions, _meta.antigravity.tier)
  let commandsCache = []; // last ACP available_commands_update list
  let tierCache = null; // last _meta.antigravity.tier
  let metaProbe = null;
  let signing = null; // { id, proc, url, done, error }

  // ---- session event helpers (strict order.mjs compliance) ----
  const emit = (S, e, run = S.run) => {
    if (S.over) return;
    host.event(S.sid, e);
    // Keep completed turns' events as read() returns them (items at where they began, phase: 'end').
    if (run && ['turn.start', 'item', 'turn.end', 'notice', 'ask', 'ask.done'].includes(e.type)) {
      const log = run.log;
      if (e.type === 'item') {
        const kept = { ...e, phase: 'end' };
        const at = log.findIndex((x) => x.type === 'item' && x.id === e.id);
        if (at < 0) log.push(kept); else log[at] = kept;
      } else {
        log.push(e);
      }
      if (e.type === 'turn.end') S.history.push(...log);
    }
  };
  function tellSettings(S) {
    const now = { ...(S.model ? { model: S.model } : {}), ...(S.effort ? { effort: S.effort } : {}), ...(S.mode ? { access: { mode: S.mode } } : {}) };
    const text = JSON.stringify(now);
    if (text !== S.told) { S.told = text; emit(S, { type: 'settings', settings: now }); }
  }
  function closeStream(S) {
    const run = S.run;
    if (!run?.stream) return;
    const { id, kind, text } = run.stream;
    run.stream = null;
    emit(S, { type: 'item', id, turn: run.id, kind, phase: 'end', at: Date.now(), ...(kind === 'text' ? { text } : text ? { text } : {}) });
  }
  function pushChunk(S, kind, delta) {
    const run = S.run;
    if (!run || !delta) return;
    if (run.stream && run.stream.kind !== kind) closeStream(S);
    if (!run.stream) {
      const id = `${run.id}:${kind}:${++run.seq}`;
      run.stream = { id, kind, text: '' };
      emit(S, { type: 'item', id, turn: run.id, kind, phase: 'start', at: Date.now(), ...(kind === 'text' ? { text: '' } : {}) });
    }
    run.stream.text += delta;
    if (kind === 'text') run.outputText += delta;
    emit(S, { type: 'delta', item: run.stream.id, of: kind, text: delta });
  }
  function upsertTool(S, u) {
    const run = S.run;
    if (!run || !u?.toolCallId) return;
    closeStream(S);
    const id = String(u.toolCallId);
    let own = run.tools.get(id);
    if (!own) {
      own = { tc: { toolCallId: id }, started: false, done: false, at: Date.now() };
      run.tools.set(id, own);
    }
    if (own.done) return;
    own.tc = mergeTool(own.tc, u);
    const finished = ['completed', 'failed', 'cancelled'].includes(own.tc.status);
    const phase = finished ? 'end' : own.started ? 'update' : 'start';
    own.started = true;
    own.done = finished;
    emit(S, toolItem(own.tc, { turn: run.id, phase, cwd: S.cwd, time: own.at }));
  }
  function settleAsks(S, cancel = true) {
    for (const [id, a] of S.asks) {
      if (cancel) try { acp.answer(a.rpcId, { outcome: { outcome: 'cancelled' } }); } catch {}
      emit(S, { type: 'ask.done', id, how: 'gone' });
    }
    S.asks.clear();
  }
  function finishTurn(S, result, error = null) {
    const run = S.run;
    if (!run) return;
    const cut = !!error || result?.stopReason === 'cancelled';
    closeStream(S);
    for (const own of run.tools.values()) {
      if (own.started && !own.done) {
        own.done = true;
        emit(S, toolItem(own.tc, { turn: run.id, phase: 'end', cwd: S.cwd, time: own.at, cut }));
      }
    }
    settleAsks(S, true);
    if (run.compacting && !cut) {
      emit(S, { type: 'notice', code: 'compacted', level: 'info', text: 'Context compacted', turn: run.id, at: Date.now() });
    }
    const used = tokensOf(result, { inputText: run.inputText, outputText: run.outputText });
    const fullModel = S.effort ? `${S.model}-${S.effort}` : S.model;
    const usd = used.guess ? undefined : costOf(fullModel || S.model, used);
    S.lastUsage = used;
    S.run = null;
    emit(S, turnEnd(run.id, result, { tokens: used, cost: usd ?? undefined, error, time: Date.now() }), run);
    S.stopped?.();
  }
  function lose(S, why) {
    if (S.over) return;
    if (S.run) finishTurn(S, null, why); else settleAsks(S, false);
    emit(S, { type: 'gone', why });
    S.over = true;
    live.delete(S.id);
    S.stopped?.();
  }

  // ---- ACP incoming notifications & requests ----
  acp.on('notification', ({ method, params: p }) => {
    if (method !== 'session/update' || !p?.sessionId || !p?.update) return;
    const u = p.update;
    if (u.sessionUpdate === 'available_commands_update' && Array.isArray(u.availableCommands)) {
      commandsCache = u.availableCommands;
    }
    if (loading.has(p.sessionId)) { loading.get(p.sessionId).push(u); return; }
    if (helpers.has(p.sessionId)) return helperUpdate(helpers.get(p.sessionId), u);
    const S = live.get(p.sessionId);
    if (!S || S.over) return;
    switch (u.sessionUpdate) {
      case 'agent_message_chunk':
        if (u.content?.type === 'text' && u.content.text) pushChunk(S, 'text', u.content.text);
        return;
      case 'agent_thought_chunk':
        if (u.content?.type === 'text' && u.content.text) pushChunk(S, 'thinking', u.content.text);
        return;
      case 'tool_call':
      case 'tool_call_update':
        return upsertTool(S, u);
      case 'usage_update':
        if (Number.isFinite(u.used) && Number.isFinite(u.size) && u.size > 0) {
          S.context = { used: u.used, max: u.size };
          emit(S, { type: 'context', used: u.used, max: u.size });
        }
        return;
      case 'current_mode_update':
        if (u.currentModeId) { syncAcpMode(S, u.currentModeId); tellSettings(S); }
        return;
      case 'config_option_update':
        if (Array.isArray(u.configOptions)) {
          applyConfigOptions(S, u.configOptions);
          tellSettings(S);
        }
        return;
      case 'session_info_update':
        if (u.title) emit(S, { type: 'title', text: String(u.title) });
        return;
    }
  });

  const askId = (id) => `${acp.proc?.pid || 0}-${id}`;
  acp.on('request', ({ id, method, params: p }) => {
    if (method !== 'session/request_permission') return acp.reject(id, `IroWell does not handle ${method}`);
    if (helpers.has(p?.sessionId)) return void helperAsked(helpers.get(p.sessionId), id, p);
    const S = live.get(p?.sessionId);
    if (!S || S.over) return acp.answer(id, { outcome: { outcome: 'cancelled' } });
    const perm = permissionOf(p);
    // IroWell's own tools ask the user themselves where needed, and bypass mode approves every tool without asking.
    if (S.mode === 'bypass' || isOwnToolsPermission(p, S.toolsName)) return acp.answer(id, { outcome: { outcome: 'selected', optionId: perm.allowId } });
    const aid = askId(id);
    S.asks.set(aid, { rpcId: id, ...perm });
    const itemId = p?.toolCall?.toolCallId ? String(p.toolCall.toolCallId) : null;
    emit(S, { type: 'ask', id: aid, ...(S.run ? { turn: S.run.id } : {}), ...(itemId && S.run?.tools.get(itemId)?.started ? { item: itemId } : {}), ...perm.ask });
  });

  acp.on('exit', (why) => {
    for (const H of [...helpers.values()]) H.done?.(new Error(why));
    helpers.clear();
    for (const S of [...live.values()]) lose(S, why);
  });

  function syncAcpMode(S, reported) {
    if (!reported) return;
    S.acpMode = reported;
    if (reported === 'plan') return;
    if (S.mode === 'bypass' && reported === 'auto') return;
    S.mode = reported;
  }

  function approvePendingAsks(S) {
    for (const [id, a] of [...S.asks]) {
      S.asks.delete(id);
      try { acp.answer(a.rpcId, { outcome: { outcome: 'selected', optionId: a.allowId } }); } catch {}
      emit(S, { type: 'ask.done', id, how: 'answered', choice: a.allowId });
    }
  }

  function applyConfigOptions(S, opts) {
    const m = opts.find((o) => o.id === 'model' || o.category === 'model');
    const e = opts.find((o) => o.id === 'thought_level' || o.category === 'thought_level');
    const mode = opts.find((o) => o.id === 'mode' || o.category === 'mode');
    if (m?.currentValue) S.model = m.currentValue;
    if (e?.currentValue) S.effort = e.currentValue;
    if (mode?.currentValue) syncAcpMode(S, mode.currentValue);
  }

  function cacheSessionMeta(r) {
    if (!r) return;
    metaCache = r;
    if (r._meta?.antigravity?.tier) tierCache = r._meta.antigravity.tier;
  }

  // Probes ACP once with a throwaway session/new + session/close (no prompt, leaves no saved conversation) to learn
  // available models, modes, commands and plan tier before any user session is opened.
  async function ensureMeta(cwd) {
    if (metaCache) return metaCache;
    if (metaProbe) return metaProbe;
    metaProbe = (async () => {
      try {
        const r = await acp.call('session/new', { cwd: cwd || os.homedir(), mcpServers: [] });
        cacheSessionMeta(r);
        if (r?.sessionId) await acp.call('session/close', { sessionId: r.sessionId }).catch(() => {});
        return r;
      } catch { return null; }
    })().finally(() => { metaProbe = null; });
    return metaProbe;
  }

  // ---- helper.agent: ephemeral ACP session cleaned up on exit ----
  function helperUpdate(H, u) {
    if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text' && u.content.text) H.text += u.content.text;
  }
  async function helperAsked(H, rpcId, p) {
    const perm = permissionOf(p);
    if (H.toolsName && isOwnToolsPermission(p, H.toolsName)) {
      return acp.answer(rpcId, { outcome: { outcome: 'selected', optionId: perm.allowId } });
    }
    const tc = p?.toolCall || {};
    const tool = { name: tc.name || tc.title || tc.kind || 'tool', input: tc.rawInput ?? {} };
    let ok;
    try { ok = H.tools.length && H.approve ? await H.approve(tool) : 'This agent has no tools'; } catch (e) { ok = e.message; }
    acp.answer(rpcId, { outcome: { outcome: 'selected', optionId: ok === true ? perm.allowId : perm.denyId } });
  }
  async function agent({ prompt, cwd, tools = [], approve, system, sessionTools, quick, signal }) {
    const mcpServers = sessionTools ? [acpToolsServer(sessionTools)] : [];
    const r = await acp.call('session/new', {
      cwd,
      mcpServers,
      ...(system ? { _meta: { antigravity: { systemPrompt: { append: system } } } } : {}),
    });
    cacheSessionMeta(r);
    const id = r.sessionId;
    const H = { text: '', tools, approve, toolsName: sessionTools?.name || null };
    helpers.set(id, H);
    const abort = () => { try { acp.notify('session/cancel', { sessionId: id }); } catch {} };
    if (signal?.aborted) { helpers.delete(id); await acp.call('session/close', { sessionId: id }).catch(() => {}); throw new Error('Stopped'); }
    signal?.addEventListener('abort', abort, { once: true });
    try {
      await acp.call('session/set_mode', { sessionId: id, modeId: 'default' }).catch(() => {});
      if (quick) {
        const list = modelsOf(r).models;
        const fast = list.find((m) => /helium|flash|hydrogen/i.test(m.id)) || list[0];
        if (fast) {
          await acp.call('session/set_config_option', { sessionId: id, configId: 'model', value: fast.id }).catch(() => {});
          if (fast.efforts?.length) await acp.call('session/set_config_option', { sessionId: id, configId: 'thought_level', value: fast.efforts[0].id }).catch(() => {});
        }
      }
      const res = await acp.call('session/prompt', { sessionId: id, prompt: [{ type: 'text', text: prompt }] }, 0);
      if (signal?.aborted || res?.stopReason === 'cancelled') throw new Error('Stopped');
      return { text: H.text };
    } finally {
      signal?.removeEventListener('abort', abort);
      helpers.delete(id);
      await acp.call('session/close', { sessionId: id }).catch(() => {});
      await installation.cli(['conversations', 'clean', '-y', id], { timeout: 10000 }).catch(() => {});
    }
  }

  // ---- session lifecycle (start / resume) ----
  async function applySettings(S, { model, effort, access }) {
    if (access) {
      const why = accessValueProblem(accessOf(metaCache), access);
      if (why) throw new Error(why);
      if (access.mode) {
        const prevMode = S.mode;
        const targetAcpMode = access.mode === 'bypass' ? 'auto' : access.mode;
        S.mode = access.mode;
        // Approve any already-open permission cards right away so switching to bypass unblocks ACP immediately.
        if (S.mode === 'bypass') approvePendingAsks(S);
        if (targetAcpMode !== S.acpMode) {
          try {
            await acp.call('session/set_mode', { sessionId: S.id, modeId: targetAcpMode });
            S.acpMode = targetAcpMode;
          } catch (e) {
            if (S.mode !== 'bypass' || !S.run) { S.mode = prevMode; throw e; }
          }
        }
      }
    }
    if (model && model !== S.model) {
      const r = await acp.call('session/set_config_option', { sessionId: S.id, configId: 'model', value: model });
      S.model = model;
      if (Array.isArray(r?.configOptions)) applyConfigOptions(S, r.configOptions);
    }
    if (effort && effort !== S.effort) {
      const r = await acp.call('session/set_config_option', { sessionId: S.id, configId: 'thought_level', value: effort });
      S.effort = effort;
      if (Array.isArray(r?.configOptions)) applyConfigOptions(S, r.configOptions);
    }
    tellSettings(S);
  }

  async function open(method, a) {
    const isResume = method === 'session/resume';
    if (isResume) {
      if (reading.has(a.id)) await reading.get(a.id).catch(() => {});
      if (live.has(a.id)) throw new Error('This conversation is open already');
    }
    const work = (async () => {
      const append = [a.instructions, skillsNote(a.skills)].filter(Boolean).join('\n\n');
      const params = {
        cwd: a.cwd,
        mcpServers: a.tools ? [acpToolsServer(a.tools)] : [],
        ...(isResume ? { sessionId: a.id } : {}),
        ...(append ? { _meta: { antigravity: { systemPrompt: { append } } } } : {}),
      };
      const replayed = [];
      let r;
      if (isResume) {
        loading.set(a.id, replayed);
        try {
          try { r = await acp.call('session/load', params); }
          catch (e) { if (e?.code !== -32601) throw e; replayed.length = 0; r = await acp.call('session/resume', params); }
        } finally { loading.delete(a.id); }
      } else {
        r = await acp.call(method, params);
      }
      const id = isResume ? (r?.sessionId || a.id) : r?.sessionId;
      if (!id) throw new Error(`Gemini ${method} returned no session id`);
      if (live.has(id)) throw new Error('This conversation is open already');
      if (!isResume) cacheSessionMeta(r);
      else if (r?._meta?.antigravity?.tier) tierCache = r._meta.antigravity.tier;

      const split = splitModelId(r?.models?.currentModelId);
      const rawMode = r?.modes?.currentModeId || r?.configOptions?.find((o) => o.id === 'mode' || o.category === 'mode')?.currentValue || '';
      const initialHistory = isResume ? readEvents(replayed, { cwd: a.cwd }) : [];
      const S = {
        sid: a.sid, id, cwd: a.cwd, toolsName: a.tools?.name || null, over: false,
        run: null, turnSeq: initialHistory.filter((e) => e.type === 'turn.start').length, asks: new Map(), pendingNotes: [],
        history: initialHistory,
        model: split.base || '', effort: split.effort || '',
        acpMode: rawMode,
        mode: rawMode === 'plan' ? 'default' : (rawMode || 'default'),
        told: '', context: null, lastUsage: null,
      };
      if (Array.isArray(r?.configOptions)) applyConfigOptions(S, r.configOptions);
      live.set(id, S);
      try {
        emit(S, { type: 'session', id });
        // Never leave a session in plan mode (IroWell doesn't offer plan mode for any engine).
        if (S.acpMode === 'plan' && !a.settings?.access) {
          await acp.call('session/set_mode', { sessionId: id, modeId: 'default' }).catch(() => {});
          S.acpMode = 'default';
          S.mode = 'default';
        }
        if (a.settings) await applySettings(S, a.settings);
        else tellSettings(S);
        return handle(S);
      } catch (e) {
        S.over = true;
        live.delete(id);
        await acp.call('session/close', { sessionId: id }).catch(() => {});
        throw e;
      }
    })();
    if (isResume) {
      opening.set(a.id, work);
      return work.finally(() => { if (opening.get(a.id) === work) opening.delete(a.id); });
    }
    return work;
  }

  function handle(S) {
    const idle = () => { if (S.over) throw new Error('This conversation has ended'); if (S.run) throw new Error('A turn is running'); };
    function startPrompt(promptBlocks, { userText = null, images = [], compacting = false, inputText = '' }) {
      const turn = `t${++S.turnSeq}`;
      S.run = { id: turn, seq: 0, stream: null, tools: new Map(), log: [], inputText, outputText: '', compacting };
      emit(S, { type: 'turn.start', turn, by: 'user', at: Date.now() });
      if (userText !== null) {
        emit(S, { type: 'item', id: `${turn}:user`, turn, kind: 'user', phase: 'end', at: Date.now(), text: userText, ...(images.length ? { images } : {}) });
      }
      const pending = acp.call('session/prompt', { sessionId: S.id, prompt: promptBlocks }, 0)
        .then((res) => finishTurn(S, res, null), (err) => finishTurn(S, null, err?.message || 'Gemini failed'));
      return { turn, pending };
    }
    return {
      async send({ text, notes = [], images = [], skills = [], model, effort, access }) {
        idle();
        const targetAcpMode = S.mode === 'bypass' ? 'auto' : S.mode;
        const syncAccess = !access && targetAcpMode && targetAcpMode !== S.acpMode ? { mode: S.mode } : undefined;
        if (model || effort || access || syncAccess) await applySettings(S, { model, effort, access: access || syncAccess });
        const extra = [...S.pendingNotes.splice(0), ...notes];
        const skillLines = skills.map((s) => `Use skill \`${s.name}\` (${s.path}).`);
        const prompt = [
          ...extra.map((n) => ({ type: 'text', text: `[IroWell note]\n${n}` })),
          ...skillLines.map((s) => ({ type: 'text', text: s })),
          { type: 'text', text },
          ...images.map((im) => ({ type: 'image', data: im.data, mimeType: im.type })),
        ];
        const { turn } = startPrompt(prompt, { userText: text, images, inputText: [text, ...extra, ...skillLines].join('\n') });
        return { turn };
      },
      async setAccess({ access }) {
        if (S.over) throw new Error('This conversation has ended');
        await applySettings(S, { access });
        return { from: 'now' };
      },
      async interrupt() {
        if (!S.run) return;
        settleAsks(S, true);
        acp.notify('session/cancel', { sessionId: S.id });
      },
      async stop() {
        if (S.run) {
          const ended = new Promise((r) => { S.stopped = r; });
          settleAsks(S, true);
          try { acp.notify('session/cancel', { sessionId: S.id }); } catch {}
          if (S.run) await within(ended, 10000);
          if (S.run) finishTurn(S, { stopReason: 'cancelled' }, null);
        }
        if (S.over) return;
        S.over = true;
        live.delete(S.id);
        await acp.call('session/close', { sessionId: S.id }).catch((e) => host.log(`[${S.sid}] close: ${e.message}`));
      },
      async answer({ id, choice, answers, reason }) {
        const a = S.asks.get(id);
        if (!a) throw new Error('This request has already been answered or expired');
        if (a.ask.kind === 'permission' && !a.ask.choices.some((c) => c.id === choice)) throw new Error('That choice was not offered by Gemini');
        acp.answer(a.rpcId, a.reply({ choice, answers, reason }));
        S.asks.delete(id);
        emit(S, { type: 'ask.done', id, how: 'answered', ...(choice ? { choice } : {}), ...(reason ? { reason } : {}) });
        if (reason) S.pendingNotes.push(`The user denied the previous permission request and said: ${reason}`);
      },
      async compact({ text } = {}) {
        idle();
        const cmd = text ? `/compact ${text}` : '/compact';
        const { pending } = startPrompt([{ type: 'text', text: cmd }], { compacting: true, inputText: cmd });
        await pending;
      },
      async context() {
        const ctx = S.context;
        if (!ctx) throw new Error('Gemini has not reported context usage yet');
        const u = S.lastUsage;
        if (u && !u.guess) {
          const cached = u.cached || 0, newIn = Math.max(0, (u.input || 0) - cached), thinking = u.thinking || 0, out = Math.max(0, (u.output || 0) - thinking);
          return { used: ctx.used, max: ctx.max, parts: [['Input, cached', cached], ['Input, new', newIn], ['Thinking', thinking], ['Output', out]].map(([label, tokens]) => ({ label, tokens })) };
        }
        return { used: ctx.used, max: ctx.max, parts: [{ label: 'Context', tokens: ctx.used }] };
      },
    };
  }

  // ---- engine-level operations ----
  async function account() {
    if (!installation.status().installed) throw new Error('Antigravity CLI (agy) is not installed on this host');
    try {
      const out = await installation.cli(['login', '--status'], { timeout: 15000 });
      return accountOf(out, tierCache);
    } catch {
      return { signedIn: false, command: 'agy login' };
    }
  }

  function startOAuthLogin() {
    return new Promise((resolve, reject) => {
      const proc = installation.spawnCli(['login', '--no-browser']);
      const id = randomUUID();
      let buf = '', settled = false;
      const rec = { id, proc, done: false, error: '', exit: null };
      rec.exit = new Promise((res) => proc.once('close', (code) => {
        rec.done = code === 0;
        if (code !== 0 && !rec.error) rec.error = buf.trim() || `agy login exited with ${code}`;
        res(code);
      }));
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { proc.kill(); } catch {}
        reject(new Error('agy login did not print a sign-in URL in time'));
      }, 15000);
      const onData = (chunk) => {
        buf += chunk.toString('utf8');
        if (settled) return;
        const m = /https:\/\/[^\s]+/.exec(buf);
        if (m) {
          settled = true;
          clearTimeout(timer);
          signing = rec;
          resolve({ id, open: m[0], ask: { label: 'Authorization code (or full callback URL)' } });
        }
      };
      proc.stdout.on('data', onData);
      proc.stderr.on('data', onData);
      proc.on('error', (e) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(e);
      });
    });
  }

  return {
    async runtime() {
      let why = '';
      try { await installation.check(); } catch (e) { why = e.message; }
      const s = installation.status();
      return { ok: s.installed && !why, ...(s.version ? { version: s.version } : {}), ...(s.path ? { path: s.path } : {}), ...(why ? { why } : {}) };
    },
    account,
    async login({ method, id, answer }) {
      if (method === 'google') return startOAuthLogin();
      if (!id) return { methods: [{ id: 'google', label: 'Continue with Google', description: 'Opens a Google sign-in URL and pastes the authorization code back' }] };
      if (signing?.id !== id) throw new Error('That sign-in is over: start again');
      if (!answer?.trim()) throw new Error('Enter the authorization code');
      const rec = signing;
      signing = null;
      rec.proc.stdin.write(answer.trim() + '\n');
      rec.proc.stdin.end();
      const code = await within(rec.exit, 20000, -1);
      if (code !== 0) { try { rec.proc.kill(); } catch {} throw new Error(rec.error || 'Sign-in failed'); }
      // Reset cached meta and notify listeners of the new account.
      metaCache = null; tierCache = null;
      await acp.stop().catch(() => {});
      void account().then((a) => host.event(null, { type: 'account', account: a }), () => {});
      return { done: true };
    },
    async loginCancel({ id }) {
      if (signing?.id !== id) return;
      const rec = signing; signing = null;
      try { rec.proc.kill(); } catch {}
    },
    async logout() {
      if (acp.proc) await acp.call('logout', {}).catch(() => {});
      await installation.cli(['logout'], { timeout: 15000 }).catch(() => {});
      metaCache = null; tierCache = null;
      void account().then((a) => host.event(null, { type: 'account', account: a }), () => {});
    },
    async limits() {
      const out = await installation.cli(['usage', '--json'], { timeout: 20000 });
      let data;
      try { data = JSON.parse(out); } catch { throw new Error('agy usage --json returned invalid JSON'); }
      return { windows: windowsOf(data) };
    },
    async spend({ from, to = Date.now(), id }) {
      const rows = await rowsOf({ from, to, id });
      void learned.poke();
      return { prices: PRICES.version, rows };
    },
    async models({ cwd } = {}) {
      const meta = await ensureMeta(cwd);
      if (meta) return modelsOf(meta);
      const text = await installation.cli(['models'], { timeout: 20000 });
      return modelsOf(null, text);
    },
    async access({ cwd } = {}) {
      const meta = await ensureMeta(cwd);
      return accessOf(meta);
    },
    async mcp() {
      return mcpServersOf(readJson(mcpConfigFile, {}));
    },
    async commands({ cwd } = {}) {
      if (!commandsCache.length) await ensureMeta(cwd);
      return commandsOf(commandsCache, host.skills());
    },
    async history({ cwd, cursor, limit = 50 } = {}) {
      const isOffset = typeof cursor === 'string' && cursor.startsWith('offset:');
      const offset = isOffset ? Math.max(0, Number(cursor.slice('offset:'.length)) || 0) : 0;
      const r = await acp.call('session/list', { ...(cwd ? { cwd } : {}), ...(!isOffset && cursor ? { cursor } : {}) });
      return historyOf(r, { cwd, liveIds: live, ignoreIds: helpers, limit, offset });
    },
    async read({ id, cwd } = {}) {
      if (opening.has(id)) await opening.get(id).catch(() => {});
      if (live.has(id)) return { events: live.get(id).history.slice() };
      if (reading.has(id)) return reading.get(id);
      const work = (async () => {
        let dir = cwd;
        if (!dir) {
          const list = await acp.call('session/list', {}).catch(() => null);
          dir = list?.sessions?.find((s) => s.sessionId === id)?.cwd || os.homedir();
        }
        const updates = [];
        loading.set(id, updates);
        try {
          await acp.call('session/load', { sessionId: id, cwd: dir, mcpServers: [] });
        } finally {
          loading.delete(id);
          if (!live.has(id)) await acp.call('session/close', { sessionId: id }).catch(() => {});
        }
        return { events: readEvents(updates, { cwd: dir }) };
      })();
      reading.set(id, work);
      return work.finally(() => { if (reading.get(id) === work) reading.delete(id); });
    },
    agent,
    start: (a) => open('session/new', a),
    resume: (a) => open('session/resume', a),
  };

  function rowsOf(which) { return (rowsOf.read ||= geminiRows(appDataDir, host.log))(which); }
}
