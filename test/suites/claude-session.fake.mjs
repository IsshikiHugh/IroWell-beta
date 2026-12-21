// What the fake Claude CLI answers in claude-session.mjs (the protocol checks of the page's suites, which run on the fake
// engine). The messages the real CLI sends for background work (checked in test/real/triggers.mjs; shapes as Claude
// Code 2.1.310 wrote them):
// - a background Bash call's end: task_notification, then a `<task-notification>` user message (origin
//   { kind: 'task-notification' }) in a turn of its own: the fake's `background`, here through Bash run_in_background.
// - a background subagent that reports while the turn still runs: task_started (is_backgrounded) after the Agent
//   call, task_notification, and the `<task-notification>` read in that turn (its transcript keeps it as a
//   queued_command attachment, not a user entry): `raw` steps below.
// - another session's message (SendMessage): a user entry with isMeta, turnOrigin 'peer', origin { kind: 'peer',
//   from, name, fromMode, body } and the "Another Claude session sent a message:" envelope: `deliver` below.
// - a schedule firing (CronCreate): a user entry with the prompt as it is, isMeta, turnOrigin 'scheduled',
//   wakeupSource 'schedule_wakeup', no origin: `deliver` below.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { facts } from './_f2.mjs';

const AGENT = 'amid0001';
const report = '<task-notification>\n<task-id>amid0001</task-id>\n<status>completed</status>\n<summary>Agent "Reply with fixed string" finished</summary>\n'
  + '<result>MID-REPORT-3</result>\n<usage><subagent_tokens>42745</subagent_tokens><tool_uses>0</tool_uses><duration_ms>2213</duration_ms></usage>\n</task-notification>';
const peer = 'Another Claude session sent a message:\n<cross-session-message from="uds:/tmp/cc-socks/44974.sock" from-name="work-trig-b" from-mode="bypass">\n'
  + 'PING-FROM-B, reply with just ack.\n</cross-session-message>\n\nThis came from another Claude session — not typed by your user, but very likely working on their behalf.';

// /btw: written when a side question is asked (what its CLI was started with), and by the main turn (what the
// session's was); the main turn waits for the side question.
const ASKED = path.join(process.env.CLAUDE_CONFIG_DIR, 'btw-asked');
const MAIN = path.join(process.env.CLAUDE_CONFIG_DIR, 'btw-main');
const textOf = (c) => (typeof c === 'string' ? c : (c || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n'));

const SUMMARY = 'Fixed `add()`: it now returns a + b. The secret number is 4817.';
const WORKPLACE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'skills', 'workplace', 'workplace.mjs');

// For /mcp and /status: an MCP server to list.
export const mcpServers = [{ name: 'fake-docs', status: 'connected', serverInfo: { name: 'fake-docs', version: '1.0.0' } }];

export default [
  // ---- triggers ----
  { match: 'Start a background command', steps: [
    { tool: 'Bash', input: { command: 'while [ ! -e go-trig ]; do sleep 0.1; done; echo TRIG-DONE', description: 'Wait, then print marker', run_in_background: true } },
    { text: 'started' },
  ] },
  { match: 'Launch a subagent and keep working', steps: [
    { tool: 'Agent', input: { description: 'Reply with fixed string', prompt: 'Reply with exactly MID-REPORT-3', subagent_type: 'general-purpose', run_in_background: true },
      result: `Async agent launched successfully.\nagentId: ${AGENT}` },
    { raw: { type: 'system', subtype: 'task_started', task_id: AGENT, description: 'Reply with fixed string', subagent_type: 'general-purpose', task_type: 'local_agent', is_backgrounded: true } },
    { tool: 'Bash', input: { command: 'sleep 0.2', description: 'Work in the foreground' } },
    { raw: { type: 'system', subtype: 'task_notification', task_id: AGENT, status: 'completed', summary: 'MID-REPORT-3', usage: { total_tokens: 42745, tool_uses: 0, duration_ms: 2213 } } },
    { raw: { type: 'user', message: { role: 'user', content: report }, isReplay: true, origin: { kind: 'task-notification' }, timestamp: new Date().toISOString() } },
    { text: 'after' },
  ] },
  { match: 'Wait for a message from another session', steps: [
    { text: 'waiting' },
    { deliver: { content: peer, replay: true, steps: [{ text: 'ack' }], entry: { isMeta: true, turnOrigin: 'peer',
      origin: { kind: 'peer', from: 'uds:/tmp/cc-socks/44974.sock', name: 'work-trig-b', fromMode: 'bypass', body: 'PING-FROM-B, reply with just ack.' } } } },
  ] },
  { match: 'Schedule a prompt', steps: [
    { tool: 'CronCreate', input: { cron: '43 17 26 10 *', prompt: 'Reply with just: TICK-9', recurring: false },
      result: 'Scheduled one-shot task f1a32822 (43 17 26 10 *). It will fire once then auto-delete.' },
    { text: 'scheduled' },
    { deliver: { content: 'Reply with just: TICK-9', replay: true, entry: { isMeta: true, turnOrigin: 'scheduled', wakeupSource: 'schedule_wakeup' } } },
  ] },

  // ---- units ----
  // `Name the units: {bf1, bf2}`: a job left running with nohup, and a call that only names two units, which are
  // started elsewhere later (bound by it, in the transcript)
  { match: /^Name the units: (.*)$/, steps: (m) => {
    const { bf1, bf2 } = JSON.parse(m[1]);
    return [
      { tool: 'Bash', input: { command: 'nohup node job.js > job.log 2>&1 &', description: 'Start the job' } },
      { tool: 'Bash', input: { command: `echo "for later: systemd-run --user --unit=${bf1} sleep 600; systemd-run --user --unit=${bf2} sleep 600"`, description: 'Note the next units' } },
      { text: 'noted' },
    ];
  } },

  // ---- /btw ----
  // the daemon's guess of the next prompt: one after the is_prime turn, none after the others
  { match: (t, ctx) => ctx.oneShot && t.startsWith('This is the end of a session'), steps: (m, ctx) => [{ text: /is_prime/.test(ctx.text) ? 'Now add unit tests for is_prime' : '-' }] },
  // a side question: written down with what its CLI was started with
  { match: (t, ctx) => ctx.oneShot && t.startsWith('(Side question.'), steps: (m, ctx) => {
    fs.writeFileSync(ASKED, JSON.stringify(process.argv.slice(2)));
    fs.writeFileSync(`${ASKED}-prompt`, ctx.text);
    const word = ctx.chain().filter((e) => e.type === 'user').flatMap((e) => [...textOf(e.message?.content).matchAll(/codeword ([A-Z]{3,})/g)].map((x) => x[1])).pop() || 'none';
    return [{ text: word }];
  } },
  // the main turn that is busy while a side question is asked
  { match: /^Write 40 numbered one-sentence facts about rivers/, steps: () => {
    fs.rmSync(ASKED, { force: true });
    fs.writeFileSync(MAIN, JSON.stringify(process.argv.slice(2)));
    const lines = facts(40, 'rivers').split('\n');
    return (function* () {
      yield { text: lines.slice(0, 20).join('\n') };
      for (const end = Date.now() + 20000; !fs.existsSync(ASKED) && Date.now() < end;) yield { sleep: 100 };
      yield { gate: 'btw-main' }; // (the side answer reaches the page meanwhile: the suite then lets the turn go on)
      yield { text: lines.slice(20).join('\n') };
    })();
  } },

  // the main turn that runs a tool call while a side question is asked (the call ends once it has been)
  { match: /^Take the long step\./, steps: () => {
    fs.rmSync(ASKED, { force: true });
    return [
      { text: 'Starting the long step.' },
      { tool: 'Bash', input: { command: 'echo prepared', description: 'Prepare the long step' }, ask: false },
      { tool: 'Bash', input: { command: `for i in $(seq 200); do [ -e '${ASKED}' ] && break; sleep 0.1; done`, description: 'Wait for the long step' }, ask: false },
      { text: 'done' },
    ];
  } },

  // ---- an edit (a rewind to before it leaves the file) ----
  { match: /^Change "(\w+)" to "(\w+)" in (\S+)\./, steps: (m) => [{ tool: 'Edit', input: { file_path: m[3], old_string: m[1], new_string: m[2] }, ask: false }, { text: 'done' }] },

  // ---- a question ----
  { match: /^Ask me which color I prefer/, steps: [{ tool: 'AskUserQuestion', input: { questions: [{ question: 'Which color do you prefer?', header: 'Color', multiSelect: false,
    options: [{ label: 'Red', description: 'Warm' }, { label: 'Blue', description: 'Cool' }] }] } }, { text: 'noted' }] },

  // ---- an image: says what it was given (it reached Claude Code as an image block) ----
  { match: (text, ctx) => Array.isArray(ctx.content) && ctx.content.some((b) => b.type === 'image'),
    steps: (m, ctx) => [{ text: `I got an ${ctx.content.find((b) => b.type === 'image').source?.media_type} image.` }] },

  // ---- one turn with each kind of tool call ----
  { match: /^Fix calc\.py/, steps: (m, ctx) => {
    const f = (name) => path.join(ctx.session.cwd, name);
    return [
      { thinking: 'add() subtracts. Read it, fix it, run it, then have a subagent find the secret.' },
      { tool: 'Read', input: { file_path: f('calc.py') } },
      { tool: 'Edit', input: { file_path: f('calc.py'), old_string: 'return a - b', new_string: 'return a + b' } },
      { tool: 'Bash', input: { command: 'python3 calc.py', description: 'Run calc.py' } },
      { agent: { description: 'Find the secret number', prompt: 'Find the secret number in secret.txt.', steps: [
        { tool: 'Read', input: { file_path: f('secret.txt') } },
        { text: 'The secret number is 4817.' },
      ] } },
      { text: SUMMARY },
    ];
  } },

  // ---- "workplace <args>": the skill's script, run by the session's Bash ----
  { match: /^workplace (.+)$/, steps: (m) => [{ tool: 'Bash', ask: false, input: { command: `${JSON.stringify(process.execPath)} ${JSON.stringify(WORKPLACE)} ${m[1]}`, description: 'Workplace' } }, { text: 'done' }] },
];
