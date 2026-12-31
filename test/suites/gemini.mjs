// Gemini engine (server/engines/gemini): ACP session lifecycle, diffs, MCP config status, spend calculation
// (uncached + cached = total input), quota limits, and end-to-end daemon turn flow via the protocol fixture. No model.
import fs from 'node:fs';
import path from 'node:path';
import { check, finish, geminiFixture, tempDaemon, until, workDir } from '../lib.mjs';
import { eventProblem } from '../../server/engines/contract.mjs';
import { follow } from '../../server/engines/order.mjs';
import { openEngine } from '../../server/engines/registry.mjs';
import { accessOf, accountOf, historyOf, modelsOf, readEvents, toolItem, tokensOf, windowsOf } from '../../server/engines/gemini/translate.mjs';
import { PRICES } from '../../server/engines/gemini/prices.mjs';

const work = workDir('gemini');
const { home, appData } = geminiFixture(work);

// ---- pure translation checks ----
{
  const parsed = modelsOf(null, 'gemini-4-neon-high  Gemini Neon (High)\ngemini-4-neon-low   Gemini Neon (Low)\ngemini-pro-orchestrator-neon  Orchestrator (Neon)\n');
  check(parsed.models.length === 2 && parsed.models[0].efforts?.map((e) => e.id).join() === 'low,high' && !parsed.models[1].efforts, `CLI model fallback groups efforts per base model (${JSON.stringify(parsed)})`);

  const acc = accessOf({ modes: { currentModeId: 'plan', availableModes: [{ id: 'default', name: 'Default' }, { id: 'auto', name: 'Auto' }, { id: 'plan', name: 'Plan' }] } });
  const bypass = acc.groups[0].options.find((o) => o.id === 'bypass');
  check(!acc.groups[0].options.some((o) => o.id === 'plan') && acc.default.mode === 'default', 'plan mode is excluded and falls back to default');
  check(!!bypass && bypass.tone === 'open' && !!bypass.confirm && !bypass.cycle, `bypass mode is offered with confirmation and excluded from ⇧Tab cycle (${JSON.stringify(bypass)})`);

  const diffItem = toolItem({ toolCallId: 'tc1', kind: 'edit', status: 'completed', content: [{ type: 'diff', path: 'a.txt', oldText: 'one\ntwo\n', newText: 'one\nTHREE\n' }] }, { turn: 't1', phase: 'end', cwd: work, time: 1 });
  check(diffItem.tool === 'edit' && diffItem.files[0].path === path.join(work, 'a.txt') && diffItem.files[0].added === 1 && diffItem.files[0].removed === 1 && /\-two\n\+THREE/.test(diffItem.files[0].diff), `ACP diff block translates to unified diff (${JSON.stringify(diffItem.files[0])})`);

  const tok = tokensOf({ usage: { inputTokens: 500, cachedReadTokens: 1000, outputTokens: 200 } });
  check(tok.input === 1500 && tok.cached === 1000 && tok.output === 200, `uncached input + cache_read sums to total contract input (${JSON.stringify(tok)})`);

  const who = accountOf('Signed in as user@example.invalid (Google OAuth).', { name: 'Google AI Pro' });
  check(who.signedIn && who.email === 'user@example.invalid' && who.plan === 'Google AI Pro' && who.method === 'Google OAuth', `account parsing merges tier (${JSON.stringify(who)})`);

  const wins = windowsOf({ command: { data: { groups: [
    { name: 'Claude and GPT models', buckets: [{ id: '3p-5h', window: '5h', remaining_fraction: 1 }] },
    { name: 'Gemini Models', buckets: [{ id: 'g-5h', window: '5h', remaining_fraction: 0.75, reset_time: '2026-12-30T15:00:00Z' }] },
  ] } } });
  check(wins[0].id === 'g-5h' && wins[0].used === 25 && wins[0].minutes === 300, `Gemini limits sort ahead of third-party limits (${JSON.stringify(wins)})`);

  // History list translation filters by cwd, ignores ephemeral helpers, sorts newest first, and paginates.
  const hist = historyOf({
    sessions: [
      { sessionId: 'old', cwd: work, title: 'Older', updatedAt: '2026-12-30T10:00:00Z' },
      { sessionId: 'other', cwd: '/other', title: 'Other folder', updatedAt: '2026-12-30T12:00:00Z' },
      { sessionId: 'helper', cwd: work, title: 'Helper', updatedAt: '2026-12-30T13:00:00Z' },
      { sessionId: 'new', cwd: work, title: 'Newer', updatedAt: '2026-12-30T11:00:00Z' },
    ],
  }, { cwd: work, liveIds: new Set(['new']), ignoreIds: new Set(['helper']), limit: 1 });
  check(hist.sessions.length === 1 && hist.sessions[0].id === 'new' && hist.sessions[0].inUse === 'yes' && hist.cursor === 'offset:1', `historyOf filters, sorts and paginates (${JSON.stringify(hist)})`);

  // Session replay translation converts ACP session/load updates into contract-valid turns and strips internal notes.
  const replayed = readEvents([
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '[IroWell note]\nProgress updated' } },
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'edit hello' } },
    { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Think ' } },
    { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'first.' } },
    { sessionUpdate: 'tool_call', toolCallId: 'c1', name: 'edit_file', kind: 'edit', status: 'completed', content: [{ type: 'diff', path: 'hello.txt', oldText: 'a\n', newText: 'b\n' }] },
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } },
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '/compact' } },
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Compacted.' } },
  ], { cwd: work });
  const step = follow(), badReplay = replayed.map((e) => eventProblem(e) || step(e)).find(Boolean);
  check(!badReplay, `readEvents produces valid ordered contract events (${badReplay || 'ok'})`);
  check(replayed.filter((e) => e.type === 'turn.start').length === 2
    && replayed.find((e) => e.type === 'item' && e.kind === 'user')?.text === 'edit hello'
    && replayed.find((e) => e.type === 'item' && e.kind === 'thinking')?.text === 'Think first.'
    && replayed.find((e) => e.type === 'item' && e.kind === 'tool')?.files?.[0]?.diff?.includes('+b')
    && replayed.some((e) => e.type === 'notice' && e.code === 'compacted'),
    `readEvents preserves user text, thinking, diffs, and compact notice (${JSON.stringify(replayed)})`);
}

// ---- MCP config status + edit diff + spend accounting ----
{
  const mcpDir = path.join(home, 'config');
  fs.mkdirSync(mcpDir, { recursive: true });
  fs.writeFileSync(path.join(mcpDir, 'mcp_config.json'), JSON.stringify({ mcpServers: { docs: { serverUrl: 'https://example.invalid/mcp', disabled: false }, old: { command: 'node', disabled: true } } }));
  const { default: gemini } = await import('../../server/engines/gemini/index.mjs');
  const events = [];
  const api = openEngine(gemini, { home: path.join(work, 'engine-home'), event: (sid, e) => events.push({ sid, e }), narrow: () => {}, log: () => {}, skills: () => [] });
  const { servers } = await api.mcp();
  check(servers.some((s) => s.name === 'docs' && s.state === 'unknown') && servers.some((s) => s.name === 'old' && s.state === 'off'), `MCP servers read from mcp_config.json (${JSON.stringify(servers)})`);

  const s = await api.start({ sid: 'g1', cwd: work, instructions: 'Be brief.', skills: [], tools: { name: 'irowell', command: process.execPath, args: ['-e', ''], env: {} } });
  await s.send({ text: 'edit' });
  await until(() => events.some((x) => x.sid === 'g1' && x.e.type === 'turn.end'), 10000, 'edit turn finished');
  const editEv = events.find((x) => x.sid === 'g1' && x.e.type === 'item' && x.e.kind === 'tool' && x.e.tool === 'edit' && x.e.phase === 'end')?.e;
  check(!!editEv?.files?.[0]?.diff && editEv.files[0].diff.includes('+hello world'), `live edit tool emits diff (${JSON.stringify(editEv)})`);
  const nativeId = events.find((x) => x.sid === 'g1' && x.e.type === 'session').e.id;

  // Switching to bypass mid-turn immediately approves pending permission cards, auto-approves subsequent requests,
  // survives model/effort config updates (ACP echoing `auto`), and switching back to default restores prompts.
  await s.setAccess({ access: { mode: 'default' } });
  const askBefore = events.filter((x) => x.sid === 'g1' && x.e.type === 'ask').length;
  const endBefore = events.filter((x) => x.sid === 'g1' && x.e.type === 'turn.end').length;
  await s.send({ text: 'approve' });
  await until(() => events.filter((x) => x.sid === 'g1' && x.e.type === 'ask').length > askBefore, 10000, 'default mode prompts on permission request');
  const pendingAsk = events.filter((x) => x.sid === 'g1' && x.e.type === 'ask').at(-1).e;
  await s.setAccess({ access: { mode: 'bypass' } });
  await until(() => events.some((x) => x.sid === 'g1' && x.e.type === 'ask.done' && x.e.id === pendingAsk.id && x.e.how === 'answered'), 10000, 'switching to bypass approves pending permission card at once');
  await until(() => events.filter((x) => x.sid === 'g1' && x.e.type === 'turn.end').length > endBefore, 10000, 'unblocked turn finishes');

  // Subsequent tool permission requests in bypass mode never emit an ask card; model switch does not downgrade bypass.
  const askMid = events.filter((x) => x.sid === 'g1' && x.e.type === 'ask').length;
  const endMid = events.filter((x) => x.sid === 'g1' && x.e.type === 'turn.end').length;
  await s.send({ text: 'approve', model: 'gemini-4-carbon', effort: 'medium' });
  await until(() => events.filter((x) => x.sid === 'g1' && x.e.type === 'turn.end').length > endMid, 10000, 'bypass turn finishes without asking');
  const lastSettings = events.filter((x) => x.sid === 'g1' && x.e.type === 'settings').at(-1)?.e.settings;
  check(events.filter((x) => x.sid === 'g1' && x.e.type === 'ask').length === askMid, 'bypass mode emits no permission card');
  check(lastSettings?.access?.mode === 'bypass', `bypass survives model/effort config updates (${JSON.stringify(lastSettings)})`);

  // Switching back to default restores interactive permission prompts.
  await s.setAccess({ access: { mode: 'default' } });
  const endBack = events.filter((x) => x.sid === 'g1' && x.e.type === 'turn.end').length;
  await s.send({ text: 'approve' });
  await until(() => events.filter((x) => x.sid === 'g1' && x.e.type === 'ask').length > askMid, 10000, 'switching back to default prompts again');
  const backAsk = events.filter((x) => x.sid === 'g1' && x.e.type === 'ask').at(-1).e;
  await s.answer({ id: backAsk.id, choice: backAsk.choices[0].id });
  await until(() => events.filter((x) => x.sid === 'g1' && x.e.type === 'turn.end').length > endBack, 10000, 'default turn finishes after approval');

  await s.stop();

  // After stop(), history() lists the past session and read() loads its full transcript via session/load + session/close.
  const listed = await api.history({ cwd: work });
  check(listed.sessions.some((x) => x.id === nativeId && x.inUse === 'unknown'), `history lists stopped Gemini session (${JSON.stringify(listed)})`);
  const unloaded = await api.read({ id: nativeId, cwd: work });
  const stepUnloaded = follow(), badUnloaded = unloaded.events.map((e) => eventProblem(e) || stepUnloaded(e)).find(Boolean);
  check(!badUnloaded && unloaded.events.filter((e) => e.type === 'turn.start').length === 4
    && unloaded.events.some((e) => e.type === 'item' && e.kind === 'tool' && e.tool === 'edit' && e.files?.[0]?.diff?.includes('+hello world')),
    `read() replays unattached Gemini session via session/load (${badUnloaded || unloaded.events.length})`);

  // Transcript spend: fixture wrote 4 turns (800 uncached + 400 cached = 1200 input, 150 output each);
  // first 2 turns on gemini-4-neon-high ($3/$0.15/$15 per 1M).
  const { rows } = await api.spend({ from: Date.now() - 60000, id: nativeId });
  const neonRow = rows.find((r) => r.model === 'gemini-4-neon-high');
  const expectedCost = PRICES.cost('gemini-4-neon-high', Date.now(), { input: 1200, cached: 400, output: 150 });
  check(!!neonRow && neonRow.tokens.input === 1200 && neonRow.tokens.cached === 400 && Math.abs(neonRow.cost - expectedCost) < 1e-12, `spend counts total input and official API cost (${JSON.stringify(neonRow)})`);
}

// ---- daemon integration: start a Gemini session through server/daemon.mjs ----
{
  const d = await tempDaemon();
  try {
    const engines = (await d.ask({ type: 'engines' })).data;
    check(engines.some((e) => e.id === 'gemini' && e.label === 'Gemini' && e.vendor === 'Google'), 'daemon advertises Gemini engine');
    const { sid } = (await d.ask({ type: 'new', engine: 'gemini', cwd: work, text: 'Say all of it works' })).data;
    await until(() => d.evs.some((e) => e.sid === sid && e.kind === 'state' && e.state === 'idle'), 10000, 'daemon Gemini session answered');
    const reply = d.evs.find((e) => e.sid === sid && e.kind === 'ev' && e.ev.type === 'item' && e.ev.kind === 'text' && e.ev.phase === 'end');
    check(reply?.ev?.text === 'all of it works', `daemon runs a Gemini turn end-to-end (${JSON.stringify(reply?.ev)})`);
    const usage = (await d.ask({ type: 'usage', sid })).data;
    check(usage?.windows?.length === 2 && usage.plan === 'Google AI Pro', `daemon /usage returns Gemini windows and plan (${JSON.stringify(usage)})`);
    const nativeSessionId = d.evs.find((e) => e.sid === sid && e.nativeSessionId)?.nativeSessionId;
    await d.ask({ type: 'close', sid });

    // Past sessions modal, unattached transcript preview, and resume/handover replay past turns instead of an empty feed.
    const hist = (await d.ask({ type: 'history', engine: 'gemini', cwd: work })).data;
    check(hist?.data?.some((x) => x.nativeSessionId === nativeSessionId), `daemon history lists Gemini session (${JSON.stringify(hist)})`);
    const transcript = (await d.ask({ type: 'transcript', engine: 'gemini', nativeSessionId, cwd: work })).data;
    check(transcript?.some((e) => e.ev?.type === 'item' && e.ev.kind === 'user' && e.ev.text === 'Say all of it works')
      && transcript?.some((e) => e.ev?.type === 'item' && e.ev.kind === 'text' && e.ev.text === 'all of it works'),
      `daemon transcript reads unattached Gemini session (${JSON.stringify(transcript)})`);
    const resumed = (await d.ask({ type: 'resume', engine: 'gemini', nativeSessionId, cwd: work })).data;
    await until(() => d.evs.some((e) => e.sid === resumed.sid && e.kind === 'sys' && e.subtype === 'resumed'), 10000, 'resumed Gemini session replayed history');
    const pastItems = d.evs.filter((e) => e.sid === resumed.sid && e.kind === 'ev' && e.past && e.ev.type === 'item');
    check(pastItems.some((e) => e.ev.kind === 'user' && e.ev.text === 'Say all of it works')
      && pastItems.some((e) => e.ev.kind === 'text' && e.ev.text === 'all of it works'),
      `resuming a Gemini session replays its past turns (${JSON.stringify(pastItems)})`);
    await d.ask({ type: 'send', sid: resumed.sid, text: 'think' });
    await until(() => d.evs.some((e) => e.sid === resumed.sid && e.kind === 'ev' && !e.past && e.ev.type === 'turn.end'), 10000, 'resumed Gemini session answers new turn');
    await d.ask({ type: 'close', sid: resumed.sid });
  } finally {
    await d.close();
  }
}

finish();
