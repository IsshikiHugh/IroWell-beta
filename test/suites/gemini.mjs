// Gemini engine (server/engines/gemini): ACP session lifecycle, diffs, MCP config status, spend calculation
// (uncached + cached = total input), quota limits, and end-to-end daemon turn flow via the protocol fixture. No model.
import fs from 'node:fs';
import path from 'node:path';
import { check, finish, geminiFixture, tempDaemon, until, workDir } from '../lib.mjs';
import { openEngine } from '../../server/engines/registry.mjs';
import { accessOf, accountOf, modelsOf, toolItem, tokensOf, windowsOf } from '../../server/engines/gemini/translate.mjs';
import { PRICES } from '../../server/engines/gemini/prices.mjs';

const work = workDir('gemini');
const { home, appData } = geminiFixture(work);

// ---- pure translation checks ----
{
  const parsed = modelsOf(null, 'gemini-4-neon-high  Gemini Neon (High)\ngemini-4-neon-low   Gemini Neon (Low)\ngemini-pro-orchestrator-neon  Orchestrator (Neon)\n');
  check(parsed.models.length === 2 && parsed.models[0].efforts?.map((e) => e.id).join() === 'low,high' && !parsed.models[1].efforts, `CLI model fallback groups efforts per base model (${JSON.stringify(parsed)})`);

  const acc = accessOf({ modes: { currentModeId: 'plan', availableModes: [{ id: 'default', name: 'Default' }, { id: 'auto', name: 'Auto' }, { id: 'plan', name: 'Plan' }] } });
  check(!acc.groups[0].options.some((o) => o.id === 'plan') && acc.default.mode === 'default', 'plan mode is excluded and falls back to default');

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
  await s.stop();

  // Transcript spend: fixture wrote 800 uncached + 400 cached = 1200 input, 150 output on gemini-4-neon-high ($3/$0.15/$15 per 1M).
  const { rows } = await api.spend({ from: Date.now() - 60000, id: nativeId });
  const expectedCost = PRICES.cost('gemini-4-neon-high', Date.now(), { input: 1200, cached: 400, output: 150 });
  check(rows.length === 1 && rows[0].tokens.input === 1200 && rows[0].tokens.cached === 400 && Math.abs(rows[0].cost - expectedCost) < 1e-12, `spend counts total input and official API cost (${JSON.stringify(rows[0])})`);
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
    await d.ask({ type: 'close', sid });
  } finally {
    await d.close();
  }
}

finish();
