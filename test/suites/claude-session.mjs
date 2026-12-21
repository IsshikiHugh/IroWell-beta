// Claude Code's side of what the page's suites test on the fake engine: what IroWell sends it and reads from it, on the
// stand-in CLI (test/fakeclaude; its rules here: claude-session.fake.mjs). No browser: what reaches the page is the
// same for every engine, and is tested there.
// - its account, models, MCP servers and commands, and a command of its own (/agents) (commands.mjs)
// - its tool calls as cards: thinking, Read, Edit (its real patch), Bash, a subagent's steps under it (cards.mjs)
// - a question's answer as it reaches the CLI (delivery.mjs); an image as an image block, a rename of a detached
//   session in its transcript (modes.mjs); the workplace script run by its Bash (workplace.mjs)
// - which point of its transcript a branch, a rewind and a reattach go on from, and the rewind point kept until the next
//   message (branch.mjs); how long ago it last answered and how long its context is, read from the transcript (cold.mjs)
// - its next-message guess, and a side question's CLI: a fork with the session's tools, gone with its answer (btw.mjs)
// - background work (background.mjs): units bound by the systemd-run command that names them in its transcript; its
//   background tasks, subagents, other sessions' messages and schedules as notes, live and read from its transcript
import { PORT, check, until, startClient, eventStream, transcript, workDir, outDir, cleanEnv, wait, fire, openGate, daemonPids, finish } from '../lib.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// (units: the daemon scans every 500 ms, and when the suite fires its scan; a unit counts as a Bash call's for 0.3 s after
// the call, and is looked for in the transcripts once it is twice that old: no unit here is a Bash call's own)
const BIND_MS = 300;
Object.assign(process.env, { IRO_SCAN_MS: '500', IRO_UNIT_BIND_MS: String(BIND_MS) });
const FAKE = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'fakeunits');
const SR = path.join(FAKE, 'systemd-run');
const UNITS = process.env.FAKE_UNITS_DIR = workDir('cs-fake-units');
process.env.PATH = `${FAKE}:${process.env.PATH}`;
// How the fake systemd's latest run of `unit` ended, or null while it runs.
const fakeEnd = (unit) => {
  const u = fs.readdirSync(UNITS).filter((x) => x.endsWith('.json')).map((x) => JSON.parse(fs.readFileSync(path.join(UNITS, x), 'utf8'))).filter((x) => x.unit === `${unit}.service`).sort((a, b) => a.mono - b.mono).pop();
  try { return fs.readFileSync(path.join(UNITS, `${u.inv}.exit`), 'utf8').trim(); } catch { return null; }
};
const killUnits = () => {
  for (const x of fs.readdirSync(UNITS).filter((n) => n.endsWith('.json'))) {
    try { process.kill(-JSON.parse(fs.readFileSync(path.join(UNITS, x), 'utf8')).pid, 'SIGKILL'); } catch {}
  }
};
process.on('exit', () => { try { killUnits(); } catch {} });

const { client, token, cmd } = await startClient(PORT);
const T = eventStream(PORT, token, cmd);
const { of, results, claudeId, ask, userTexts, turnOf } = T;
await until(() => T.up, 15000, 'transport up');
const items = (sid, pick = () => true) => of(sid).filter((e) => e.kind === 'ev' && e.ev.type === 'item' && pick(e.ev)).map((e) => e.ev);
const notes = (sid, past = false) => of(sid).filter((e) => e.kind === 'ev' && !!e.past === past && e.ev.type === 'item' && e.ev.kind === 'note').map((e) => e.ev);
const start = async (cwd, text, mode = 'bypassPermissions') => {
  const sid = (await cmd({ type: 'new', engine: 'claude', cwd, text, settings: { access: { mode } } })).data.sid;
  await until(() => results(sid).length >= 1, 15000, `the first turn of "${text.slice(0, 30)}"`);
  return sid;
};

// ---- its account, models, MCP servers and commands (commands.mjs) ----
const CMD = workDir('cs-commands');
const S1 = await start(CMD, 'Reply with just: ok', 'default');
const st = (await cmd({ type: 'status', sid: S1 })).data;
check(st?.account?.email === 'test@example.com' && st.mcp?.some((m) => m.name === 'fake-docs' && m.status === 'connected'), `/status and /mcp: the CLI's account and MCP server (${JSON.stringify(st)})`);
const usage = (await cmd({ type: 'usage', sid: S1 })).data;
check(usage?.plan === 'Claude Max', `/usage: the CLI's plan (${usage?.plan})`);
const models = (await cmd({ type: 'engine', engine: 'claude', op: 'models', args: { cwd: CMD } })).data?.models || [];
check(models.some((m) => m.label === 'Sonnet 5.5') && models.find((m) => m.label === 'Opus 5.5')?.efforts?.some((e) => e.label === 'High'), `/model: the CLI's models, and their efforts (${models.map((m) => m.label).join(', ')})`);
const commands = (await cmd({ type: 'engine', engine: 'claude', op: 'commands', args: { cwd: CMD } })).data?.commands || [];
check(commands.some((c) => c.name === 'review'), `/help: the CLI's commands (${commands.map((c) => c.name).join(' ')})`);
const agents = await ask(S1, '/agents');
check(/\(fake\) \/agents/.test(agents), `the CLI's own /agents runs as a turn, with what the CLI answered (${agents})`);

// ---- its tool calls as cards (cards.mjs) ----
const CARDS = workDir('cs-cards', {
  'calc.py': 'def add(a, b):\n    return a - b\n\n\nif __name__ == "__main__":\n    print("add(2, 3) =", add(2, 3))\n',
  'secret.txt': 'The secret number is 4817.\n',
});
const S2 = await start(CARDS, 'Fix calc.py, run it, and find the secret number.');
const ended = (pick) => items(S2, (ev) => ev.phase === 'end' && pick(ev));
const tool = (name, more = () => true) => ended((ev) => ev.kind === 'tool' && ev.name === name && more(ev));
check(ended((ev) => ev.kind === 'thinking' && /add\(\) subtracts/.test(ev.text || '')).length === 1, 'its thinking is a step');
check(tool('Read', (ev) => ev.tool === 'read' && /calc\.py$/.test(ev.path) && !ev.parent).length === 1, 'a Read is a read card');
const edit = tool('Edit', (ev) => ev.tool === 'edit')[0];
check(edit?.files?.[0]?.added === 1 && edit.files[0].removed === 1 && /\+\s+return a \+ b/.test(edit.files[0].diff || ''), `an Edit is an edit card, with the patch it made (${JSON.stringify(edit?.files)})`);
check(tool('Bash', (ev) => ev.tool === 'command' && /add\(2, 3\) = 5/.test(ev.output || '')).length === 1, 'a Bash call is a command card, with its output');
const sub = tool('Agent', (ev) => ev.tool === 'agent')[0];
check(!!sub && tool('Read', (ev) => ev.parent === sub.id && /secret\.txt$/.test(ev.path)).length === 1 && /4817/.test(sub.output || ''), 'a subagent\'s tool calls are under its card, its report in it');
check(fs.readFileSync(path.join(CARDS, 'calc.py'), 'utf8').includes('a + b'), 'the file was fixed');

// ---- a question's answer as it reaches the CLI (delivery.mjs) ----
await cmd({ type: 'send', sid: S1, text: 'Ask me which color I prefer' });
await until(() => T.asks(S1).some((e) => e.ev.kind === 'question'), 10000, 'the question');
const q = T.asks(S1).find((e) => e.ev.kind === 'question').ev;
check(q.questions[0].options.length === 2, 'AskUserQuestion is a question with its options');
await cmd({ type: 'answer', sid: S1, rid: q.id, answers: { [q.questions[0].id]: ['Blue'] } });
await until(() => results(S1).length >= 3, 10000, 'the answered turn');
// (the CLI's transcript has what went back to it)
const answer = transcript(claudeId(S1)).match(/User has answered[^"]*"[^\n]*?continue/)?.[0];
check(/\\"Which color do you prefer\?\\"=\\"Blue\\"/.test(String(answer)), `the answer is delivered to Claude (${answer})`);

// ---- an image, a rename while detached (modes.mjs) ----
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
await cmd({ type: 'send', sid: S1, text: 'What is in this image?', images: [{ media_type: 'image/png', data: PNG }] });
await until(() => results(S1).length >= 4, 10000, 'the turn with an image');
check(/got an image\/png image/.test(T.lastText(S1)), `the image reaches Claude as an image (${T.lastText(S1)})`);
await cmd({ type: 'close', sid: S1 });
await until(() => T.closed(S1), 10000, 'detached');
await cmd({ type: 'rename', sid: S1, engine: 'claude', nativeSessionId: claudeId(S1), title: 'Calc detached' });
check(await until(() => /"customTitle":"Calc detached"/.test(transcript(claudeId(S1))), 5000), 'a detached session renamed: its transcript takes the name');

// ---- the workplace script, run by its Bash (workplace.mjs) ----
const GIT = workDir('cs-wp-git', { 'a.txt': 'a\n' }), FEAT = path.join(outDir(), 'cs-wp-git-feat');
fs.rmSync(FEAT, { recursive: true, force: true });
const git = (...args) => execFileSync('git', args, { cwd: GIT, stdio: 'pipe' });
git('init', '-q', '-b', 'main');
git('add', '.'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'a');
git('worktree', 'add', '-q', '-b', 'feat', FEAT);
const S3 = await start(GIT, 'Reply with just: ok');
await ask(S3, `workplace set ${JSON.stringify(fs.realpathSync(FEAT))}`);
let work;
check(await until(async () => (work = (await cmd({ type: 'stats', sid: S3 })).data?.work)?.branch === 'feat', 5000), `the script run by Claude's Bash sets the session's workplace (${JSON.stringify(work)})`);

// ---- branch and rewind: which point of the transcript it goes on from (branch.mjs) ----
const BR = workDir('cs-branch'), RW = workDir('cs-rewind', { 'a.txt': 'one\n' });
const ASK = 'What is the codeword now?';
const A = await start(BR, 'Remember the codeword PELICAN. Reply with just: ok', 'default');
const at = T.assistants(A).pop()?.ev.turn;
await ask(A, 'The codeword is now HERON instead. Reply with just: ok');
const B = (await cmd({ type: 'branch', sid: A, at, nonce: 'b1' })).data?.sid;
check(await ask(B, ASK) === 'PELICAN' && claudeId(B) !== claudeId(A), 'a branch from a turn goes on from that point, a conversation of its own');
const C = (await cmd({ type: 'branch', sid: A, nonce: 'c1' })).data?.sid;
check(await ask(C, ASK) === 'HERON', '/branch copies the whole conversation');
const E = (await cmd({ type: 'branch', sid: A, nonce: 'e1' })).data?.sid;
await cmd({ type: 'rewind', sid: E, turn: turnOf(E, userTexts(E).find((e) => /HERON/.test(e.text))) });
check(await ask(E, ASK) === 'PELICAN', 'a branch rewound before its first message keeps the conversation before that point');
check(!transcript(claudeId(A)).includes(ASK) && await ask(A, ASK) === 'HERON', 'nothing asked in a branch reaches the original');
const rewinds = () => { try { return JSON.parse(fs.readFileSync(path.join(process.env.IRO_DIR, 'engines', 'claude', 'rewinds.json'), 'utf8')); } catch { return {}; } };
const R = await start(RW, 'Remember the codeword PELICAN. Reply with just: ok', 'default');
await ask(R, 'Change "one" to "two" in a.txt. Also, the codeword is now HERON. Then reply with just: done');
await cmd({ type: 'rewind', sid: R, turn: turnOf(R, userTexts(R)[1]) });
check(fs.readFileSync(path.join(RW, 'a.txt'), 'utf8').trim() === 'two' && await ask(R, ASK) === 'PELICAN', 'a rewind goes on from before the turn, the files as they are');
await ask(R, 'The codeword is now OSPREY. Reply with just: ok');
await cmd({ type: 'rewind', sid: R, turn: turnOf(R, userTexts(R).pop()) });
const cid = claudeId(R);
check(!!rewinds()[cid], 'the rewind point is remembered until the next message');
await cmd({ type: 'close', sid: R });
await until(() => T.closed(R), 10000, 'detached');
const R2 = (await cmd({ type: 'resume', engine: 'claude', nativeSessionId: cid, cwd: RW, title: 'reattached' })).data.sid;
check(!userTexts(R2).some((e) => /OSPREY/.test(e.text)) && await ask(R2, ASK) === 'PELICAN', 'a reattach starts at the rewind point');
check(!rewinds()[cid], 'forgotten once the conversation goes on');
for (const sid of [A, B, C, E, R2]) await cmd({ type: 'close', sid }); // (the branches' CLIs are forks too: below, only a side question's may run)

// ---- gone cold: how long ago it answered and how long its context is, from the transcript (cold.mjs) ----
const COLD = workDir('cs-cold');
let K = await start(COLD, 'Reply with just: first');
async function answered(hoursAgo, tokens) {
  const id = claudeId(K);
  await cmd({ type: 'close', sid: K });
  await until(() => T.closed(K), 10000, 'detached');
  const file = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', fs.realpathSync(COLD).replace(/[^a-zA-Z0-9]/g, '-'), `${id}.jsonl`);
  const last = JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n').pop());
  fs.appendFileSync(file, JSON.stringify({ ...last, type: 'assistant', parentUuid: last.uuid, uuid: randomUUID(), timestamp: new Date(Date.now() - hoursAgo * 3600e3).toISOString(),
    message: { id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'long ago' }], usage: { input_tokens: 2, cache_read_input_tokens: tokens, cache_creation_input_tokens: 0, output_tokens: 0 } } }) + '\n');
  K = (await cmd({ type: 'resume', engine: 'claude', nativeSessionId: id, cwd: COLD })).data.sid;
  await until(async () => (await cmd({ type: 'stats', sid: K })).data?.ctx, 5000, 'the context it goes on with'); // (whether it has gone cold goes by it)
  return (await cmd({ type: 'send', sid: K, text: 'Reply with just: again', cold: 'ask' })).data?.cold;
}
const within = await answered(0.9, 350_000);
check(!within, `a long one answered within the hour: not cold (${JSON.stringify(within)})`);
await until(() => results(K).length >= 1, 10000, 'the message sent');
const cold = await answered(3.2, 350_000);
check(cold && Math.abs(cold.idle - 3.2 * 3600e3) < 60e3 && Math.abs(cold.tokens - 350_000) < 1000, `a long one idle for hours: cold, for that long and with that much (${JSON.stringify(cold)})`);

// ---- its next-message guess; a side question's CLI (btw.mjs) ----
const BTW = workDir('cs-btw');
const Q = await start(BTW, 'Remember the codeword PELICAN. Reply with just: ok', 'default');
await ask(Q, 'Write a Python function is_prime(n) in a code block, nothing else. Do not create files.');
check(await until(() => of(Q).some((e) => e.kind === 'suggest' && e.text === 'Now add unit tests for is_prime'), 10000), 'its guess at the next message is the page\'s');
await cmd({ type: 'send', sid: Q, text: 'Write 40 numbered one-sentence facts about rivers.' });
await until(() => fs.existsSync(path.join(process.env.CLAUDE_CONFIG_DIR, 'btw-main')), 10000, 'the main turn is under way');
const { data: { bid } } = await cmd({ type: 'btw', sid: Q, text: 'what codeword did I give you?' });
const said = () => T.msgs.find((m) => m.bid === bid && m.op === 'btw-done');
await until(said, 15000, 'the side answer');
check(said().text === 'PELICAN' && T.state(Q) === 'running', `a side question is answered from the conversation while the main turn runs (${said().text})`);
openGate('btw-main');
await until(() => results(Q).length >= 3, 30000, 'the main turn');
const startedWith = (f) => JSON.parse(fs.readFileSync(path.join(process.env.CLAUDE_CONFIG_DIR, f), 'utf8'));
// (started as the session's is, its tools too: the API's cache of the conversation serves only a request that begins alike)
const own = /^--(resume|fork-session|no-session-persistence|max-turns|replay-user-messages|include-hook-events)\b/; // (what only one of them has; none of it is in a request's beginning)
const shared = (argv) => argv.filter((a, i) => !own.test(a) && !(own.test(argv[i - 1] || '') && !a.startsWith('--'))).map((a) => a.replace(/claude-opus-5-5|claude-sonnet-5-5/, 'M')).sort().join(' ');
const side = startedWith('btw-asked'), main = startedWith('btw-main');
const toolArgs = (argv) => argv.flatMap((a, i) => (/^--(tools|disallowedTools)\b/.test(a) ? [a, a.includes('=') ? '' : argv[i + 1]] : [])).join(' ');
check(side.some((a) => a.startsWith('--fork-session')) && toolArgs(side) === toolArgs(main), 'a side question goes to a fork that has the session\'s tools');
check(shared(main).split(' ').every((a) => shared(side).includes(a)), `… started with what the session was\n  ${shared(main)}\n  ${shared(side)}`);
const forks = () => daemonPids().flatMap((pid) => { try { return execFileSync('pgrep', ['-f', '-P', pid, 'fork-session']).toString().trim().split('\n').filter(Boolean); } catch { return []; } });
check(await until(() => !forks().length, 10000), 'its CLI has ended with its answer');
// asked while a tool call runs: the fork goes on from the last message before it (one that ends on a call with no
// result gets no answer from the real CLI), and is told what runs
await cmd({ type: 'send', sid: Q, text: 'Take the long step.' });
await until(() => items(Q, (ev) => ev.kind === 'tool' && ev.phase === 'start' && /Wait for the long step/.test(JSON.stringify(ev))).length, 10000, 'the long tool call is under way');
const { data: { bid: bid2 } } = await cmd({ type: 'btw', sid: Q, text: 'what codeword did I give you?' });
const said2 = () => T.msgs.find((m) => m.bid === bid2 && m.op === 'btw-done');
await until(said2, 15000, 'the side answer during the tool call');
const sideAt = startedWith('btw-asked').find((a) => a.startsWith('--resume-session-at='))?.split('=')[1];
const entry = fs.readFileSync(path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', fs.realpathSync(BTW).replace(/[^a-zA-Z0-9]/g, '-'), `${claudeId(Q)}.jsonl`), 'utf8')
  .split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.uuid === sideAt);
check(said2().text === 'PELICAN' && entry?.message?.content?.[0]?.text === 'Starting the long step.',
  `a side question asked during a tool call goes on from the last message before it (${said2().text}; ${JSON.stringify(entry?.message?.content)})`);
const sidePrompt = fs.readFileSync(path.join(process.env.CLAUDE_CONFIG_DIR, 'btw-asked-prompt'), 'utf8');
check(/Its tool calls since then, the last 1: Bash: Prepare the long step: echo prepared\. Running now: Bash: Wait for the long step: for i/.test(sidePrompt), `… told what it did since then and what runs (${sidePrompt})`);
await until(() => results(Q).length >= 4, 30000, 'the long step');

// ---- background work (background.mjs) ----
// a job its Bash leaves running is the session's (by the session id in its environment); units started elsewhere are
// bound by the systemd-run command that names them in the session's transcript
const tag = randomBytes(3).toString('hex'), BF1 = `iro-bf-a-${tag}`, BF2 = `iro-bf-b-${tag}`;
const W = workDir('cs-work-units', { 'job.js': "const fs = require('fs'); setInterval(() => { if (fs.existsSync('go-job')) process.exit(0); }, 100);\n" });
process.on('exit', () => { try { fs.writeFileSync(path.join(W, 'go-job'), ''); } catch {} });
const U = await start(W, `Name the units: ${JSON.stringify({ bf1: BF1, bf2: BF2 })}`);
const named = Date.now(); // (its Bash calls have ended)
const procs = async () => { await cmd({ type: 'overview' }); return (await cmd({ type: 'activity', sid: U })).data?.procs || []; };
const has = async (unit) => (await procs()).some((p) => p.unit === `${unit}.service`);
check(await until(async () => (await procs()).some((p) => !p.unit && /job\.js/.test(p.cmd)), 10000), `a job its Bash left running is the session's background process (${JSON.stringify(await procs())})`);
await wait(named + BIND_MS + 1100 - Date.now()); // (past the Bash call's window, a Mac's uptime being whole seconds: only the transcript can tell whose they are)
for (const u of [BF1, BF2]) spawnSync(SR, ['--user', `--unit=${u}`, 'sleep', '600'], { env: cleanEnv() });
const how = (unit) => fs.readdirSync(path.join(process.env.IRO_DIR, 'units')).map((f) => JSON.parse(fs.readFileSync(path.join(process.env.IRO_DIR, 'units', f), 'utf8'))).find((e) => e.unit === `${unit}.service`)?.how;
check(await until(async () => { await fire('unitScan'); return (await has(BF1)) && (await has(BF2)); }, 15000) && how(BF1) === 'transcript' && how(BF2) === 'transcript',
  `both are bound to the session by its transcript (${JSON.stringify(await procs())}; bound by: ${how(BF1)}, ${how(BF2)})`);
// one started after the session was detached (by hand, say): Left running lists it, and stops it there
const ucid = claudeId(U);
await cmd({ type: 'close', sid: U });
await until(() => T.closed(U), 10000, 'detached');
await until(() => fakeEnd(BF2) === 'stopped 15', 10000, 'its units stopped with it'); // (a run started before that stop would be the one stopped)
const since = Date.now() - 1000;
spawnSync(SR, ['--user', `--unit=${BF2}`, 'sleep', '600'], { env: cleanEnv() });
const lr = async () => ((await cmd({ type: 'leftRunning' })).data || []).find((g) => g.cid === ucid)?.procs || [];
// (the run started now: the one the detach stopped can still be listed until the daemon's next look at the units, and
// stopping that one fails, as it is no longer running. Its session is found by reading the conversations, which on a
// slow machine (background priority, `taskpolicy -b`) took over half a minute: the scans every half second are left
// to it, not fired on top)
check(await until(async () => (await lr()).some((x) => x.unit === `${BF2}.service` && x.started >= since), 60000), `a unit of the session started after the detach: Left running lists it (${JSON.stringify(await lr())})`);
const r = await cmd({ type: 'stopLeftRunning', unit: `${BF2}.service` });
check(r.error == null, `Left running stops it (${r.error || 'ok'})`);
check(await until(async () => !(await lr()).length, 5000), 'and it is gone from there');
killUnits();

// what it reads that you didn't write: a note each, heading a turn of its own or inside the turn that read it
const TA = workDir('cs-work-trig-a');
const G = await start(TA, 'Start a background command');
fs.writeFileSync(path.join(TA, 'go-trig'), ''); // (the command ends)
await until(() => results(G).length >= 2, 15000, 'the background command reported back');
const startsTurn = (n) => { const i = of(G).findIndex((e) => e.kind === 'ev' && e.ev === n); const before = of(G).slice(0, i).filter((e) => e.kind === 'ev' && e.ev.turn === n.turn); return before.every((e) => e.ev.type === 'turn.start'); };
const task = notes(G).find((n) => n.source === 'task');
check(task && task.exit === 0 && /TRIG-DONE/.test(task.body || '') && startsTurn(task),
  `a background Bash call's end heads a turn of its own: its exit code and output (${JSON.stringify(task)})`);
let n0 = results(G).length;
await ask(G, 'Launch a subagent and keep working');
const mid = notes(G).find((n) => n.source === 'agent');
check(mid && /MID-REPORT-3/.test(mid.body || '') && !startsTurn(mid) && results(G).length === n0 + 1, `a background subagent's report read mid-turn is a note inside that turn (${JSON.stringify(mid)})`);
n0 = results(G).length;
await ask(G, 'Wait for a message from another session');
await until(() => results(G).length >= n0 + 2, 15000, 'the other session answered');
const msg = notes(G).find((n) => n.source === 'session');
check(msg && msg.from === 'work-trig-b' && /PING-FROM-B/.test(msg.title) && startsTurn(msg), `another session's message heads a turn of its own, with its sender (${JSON.stringify(msg)})`);
n0 = results(G).length;
await ask(G, 'Schedule a prompt');
await until(() => results(G).length >= n0 + 2, 15000, 'the schedule answered');
const wake = notes(G).find((n) => n.source === 'wakeup');
check(wake && /TICK-9/.test(wake.title) && startsTurn(wake), `a schedule firing heads a turn of its own, with its prompt (${JSON.stringify(wake)})`);
// read back from the transcript (as a reattach or another page reads it)
const read = (await cmd({ type: 'transcript', engine: 'claude', nativeSessionId: claudeId(G), cwd: TA })).data || [];
const back = read.filter((e) => e.ev.type === 'item' && e.ev.kind === 'note').map((e) => e.ev.source);
check(['task', 'session', 'wakeup'].every((s) => back.includes(s)), `from the transcript: the same notes (${back.join(', ')})`);
check(!read.some((e) => e.ev.type === 'item' && e.ev.kind === 'user' && /^(Another Claude session|PING-FROM-B|<task-notification>|Reply with just: TICK-9)/.test(e.ev.text)), 'none of them reads as a message of yours');

T.req.destroy();
client.kill('SIGTERM');
finish();
