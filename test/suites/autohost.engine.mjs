// How the fake engine answers in test/suites/autohost.mjs: the host's reports (it does nothing but in the cases below; the
// handover, which quotes them all, is only noted), and the target's sleeps.
export default [
  // (the host's own question while it hosts: declined by IroWell, nobody being there to answer it)
  { match: /^<auto-host>(?![^]*Write the handover)[^]*QUESTION-FOR-HOST/, steps: [{ question: [{ id: 'q', text: 'Which way?', options: [{ id: 'a', label: 'A' }] }], then: (a) => [{ text: a.answers ? 'answered' : `skipped: ${a.reason || ''}` }] }] },
  // (the host's own read, asked first: allowed by IroWell)
  { match: /^<auto-host>(?![^]*Write the handover)[^]*HOST-READS/, steps: [{ tool: 'read', path: 'notes.txt', ask: true, output: 'notes\n' }, { text: 'Read it.' }] },
  // (a turn of the host's that takes a while, until the suite ends it (fire('hostSlow')): a stop waits for it)
  { match: /^<auto-host>(?![^]*Write the handover)[^]*HOST-SLOW/, steps: [{ text: 'Looking.' }, { wait: 60000, name: 'hostSlow' }, { text: 'Looked.' }] },
  { match: /^<auto-host>/, steps: [{ text: 'Noted.' }] },
  { match: /^Sleep (\d+)$/, steps: (m) => [{ tool: 'command', command: 'sleep 600', ms: Number(m[1]) }, { text: 'Woke up.' }] },
  { match: /^Sleep then build (\d+)$/, steps: (m) => [{ tool: 'command', command: 'sleep 600 && make', ms: Number(m[1]) }, { text: 'Built.' }] },
];
