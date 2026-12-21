// What the fake engine does in the background suite: commands that really run (units, a job left running), and the
// turns it begins by itself, each headed by a note (a background task's end, another session's message, a schedule
// firing), as Claude's are read (claude-session.mjs).
export default [
  // ---- triggers ----
  { match: /^Start a background command/, steps: [
    { task: 'Wait, then print marker', run: 'while [ ! -e go-trig ]; do sleep 0.1; done; echo TRIG-DONE' },
    { text: 'started' },
  ] },
  { match: /^Launch a subagent and keep working/, steps: [
    { tool: 'agent', describe: 'Reply with fixed string', prompt: 'Reply with exactly MID-REPORT-3', agent: 'general-purpose', output: 'Async agent launched successfully.' },
    { tool: 'command', command: 'sleep 0.2', describe: 'Work in the foreground', ms: 200, output: '', exit: 0 },
    { note: { source: 'agent', title: 'Reply with fixed string', status: 'completed', body: 'MID-REPORT-3', toolUses: 0, durationMs: 2213 } },
    { text: 'after' },
  ] },
  { match: /^Wait for a message from another session/, steps: [
    { text: 'waiting' },
    { self: [{ note: { source: 'session', from: 'work-trig-b', title: 'PING-FROM-B, reply with just ack.', body: 'PING-FROM-B, reply with just ack.' } }, { text: 'ack' }] },
  ] },
  { match: /^Schedule a prompt/, steps: [
    { tool: 'other', name: 'Schedule', input: { cron: '43 17 26 10 *', prompt: 'Reply with just: TICK-9' }, output: 'Scheduled once.' },
    { text: 'scheduled' },
    { self: [{ note: { source: 'wakeup', title: 'Reply with just: TICK-9', body: 'Reply with just: TICK-9' } }, { text: 'TICK-9' }] },
  ] },

  // ---- units: what the session starts outside its engine ----
  // `Start the units: {sr, u1, u2}`: two units with systemd-run (they end once go-units is there, one printing and
  // exiting 3), and a job left running with nohup.
  { match: /^Start the units: (.*)$/, steps: (m) => {
    const { sr, u1, u2 } = JSON.parse(m[1]);
    const wait1 = "bash -c 'while [ ! -e go-units ]; do sleep 0.2; done; echo UNIT-OUT-7; exit 3'", wait2 = "bash -c 'while [ ! -e go-units ]; do sleep 0.2; done; exit 0'";
    return [
      { tool: 'command', run: true, command: `${sr} --user --unit=${u1} --working-directory=$PWD ${wait1}; ${sr} --user --unit=${u2} --working-directory=$PWD ${wait2}`, describe: 'Start two units' },
      { tool: 'command', run: true, command: 'nohup node job.js > job.log 2>&1 &', describe: 'Start the job' },
      { text: 'launched' },
    ];
  } },
  // `Start more units: {sr, bf1, bf2}`: two that run until they are stopped
  { match: /^Start more units: (.*)$/, steps: (m) => {
    const { sr, bf1, bf2 } = JSON.parse(m[1]);
    return [{ tool: 'command', run: true, command: `${sr} --user --unit=${bf1} sleep 600; ${sr} --user --unit=${bf2} sleep 600`, describe: 'Start two more units' }, { text: 'started' }];
  } },
  // `Start a unit, then crash: {sr, unit}`: the session ends by itself, its unit left running (once the suite has seen it
  // bound to the session: fire('crash'))
  { match: /^Start a unit, then crash: (.*)$/, steps: (m) => {
    const { sr, unit } = JSON.parse(m[1]);
    return [{ tool: 'command', run: true, command: `${sr} --user --unit=${unit} sleep 600`, describe: 'Start a unit' }, { wait: 60000, gate: 'crash' }, { crash: 'the engine’s process ended' }];
  } },
  // a turn that stays busy until the suite lets it go (the file go-turn)
  { match: /^Hold on until go-turn/, steps: [
    { tool: 'command', run: true, command: 'while [ ! -e go-turn ]; do sleep 0.1; done', describe: 'Wait for go-turn' },
    { text: 'held' },
  ] },
];
