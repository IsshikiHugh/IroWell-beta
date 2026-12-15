// What the fake engine answers in the forward suite (a session forwarded to a stand-in Slack).
const PLOT = process.env.IRO_TEST_PLOT || '/nonexistent/plot.png';
const reply = (text) => ({ text: `:::reply\n\n${text}\n\n:::` });
export default [
  // a turn with a log, a tool, then a reply and a question (and a picture it links to)
  { match: /Start the work/, steps: [
    { text: ':::log\n\nLooking at the tests first.\n\n:::' },
    { tool: 'command', command: 'echo ok', describe: 'Check', output: 'ok\n', exit: 0 },
    { text: `:::reply\n\nDone: **3 tests** pass. See [plot.png](${PLOT}).\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n:::\n\n:::ask[1]\n\nDelete \`old.js\` too?\n\n:::` },
  ] },
  // a turn that leaves nothing for the user
  { match: /Be quiet/, steps: [{ text: ':::log\n\nNothing to say.\n\n:::' }] },
  // two questions at once (the second takes the user's own words too), then one
  { match: /Ask me two/, steps: [{ question: [
    { id: 'db', title: 'DB', text: 'Which database?', options: [{ id: 'postgres', label: 'Postgres', description: 'big' }, { id: 'sqlite', label: 'SQLite', description: 'small' }] },
    { id: 'port', title: 'Port', text: 'Which port?', own: true, options: [{ id: '8080', label: '8080' }, { id: '3000', label: '3000' }] },
  ], then: () => [reply('Noted.')] }] },
  { match: /Ask me one/, steps: [{ question: [{ id: 'flaky', title: 'Flaky', text: 'Retry or fix?', options: [{ id: 'retry', label: 'Retry' }, { id: 'fix', label: 'Fix' }] }], then: () => [reply('Ok.')] }] },
  // a tool permission
  { match: /Clean the build/, steps: [{ tool: 'command', command: 'rm -rf build', describe: 'Remove the build', output: 'removed\n', exit: 0, ask: 'Run rm -rf build?' }, reply('Cleaned.')] },
  // a long turn (Stop ends it)
  { match: /Work for long/, steps: [{ wait: 30000 }, reply('Finally done.')] },
];
