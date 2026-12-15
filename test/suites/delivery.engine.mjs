// What the fake engine answers in the delivery suite.
export default [
  // a file written once allowed (it asks in the "ask" mode)
  { match: /^Create hi\.txt/, steps: [{ tool: 'command', command: "printf 'hi from remote\\n' > hi.txt", describe: 'Write hi.txt', ask: 'Write hi.txt?', run: true }, { text: 'done' }] },
  // a command that runs until it is interrupted
  { match: /^Run a 30-second command/, steps: [{ tool: 'command', command: 'sleep 30', describe: 'Sleep 30 s', run: true }, { text: 'slept' }] },
];
