// What the fake engine answers in the states suite.
export default [
  // a foreground command that runs a few seconds: the activity line names it and counts (until the suite lets it end:
  // fire('four'))
  { match: /^Run a four-second command/, steps: [{ tool: 'command', command: 'sleep 4', describe: 'Four seconds', ms: 60000, gate: 'four' }, { text: 'done' }] },
  // a background task that runs on after the turn (until stopped)
  { match: /^Start a background wait/, steps: [{ task: 'Long wait', ms: 600000 }, { text: 'started' }] },
  // a turn that runs until the suite has left the session (fire('moment'))
  { match: /^Take a moment/, steps: [{ wait: 60000, gate: 'moment' }, { text: 'ok' }] },
  // a turn that runs until it is stopped
  { match: /^Run sleep 30/, steps: [{ tool: 'command', command: 'sleep 30', describe: 'Sleep 30 s', ms: 30000 }, { text: 'slept' }] },
];
