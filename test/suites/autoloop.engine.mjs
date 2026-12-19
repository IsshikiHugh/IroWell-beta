// How the fake engine answers in test/suites/autoloop.mjs: the loop's reports (it does nothing but in the cases below; the
// handover, which quotes them all, is only noted), and the target's sleeps.
export default [
  // (the loop's own question while it hosts: declined by IroWell, nobody being there to answer it)
  { match: /^<auto-loop>(?![^]*Write the handover)[^]*QUESTION-FOR-LOOP/, steps: [{ question: [{ id: 'q', text: 'Which way?', options: [{ id: 'a', label: 'A' }] }], then: (a) => [{ text: a.answers ? 'answered' : `skipped: ${a.reason || ''}` }] }] },
  // (the loop's own read, asked first: allowed by IroWell)
  { match: /^<auto-loop>(?![^]*Write the handover)[^]*LOOP-READS/, steps: [{ tool: 'read', path: 'notes.txt', ask: true, output: 'notes\n' }, { text: 'Read it.' }] },
  { match: /^<auto-loop>/, steps: [{ text: 'Noted.' }] },
  { match: /^Sleep (\d+)$/, steps: (m) => [{ tool: 'command', command: 'sleep 600', ms: Number(m[1]) }, { text: 'Woke up.' }] },
  { match: /^Sleep then build (\d+)$/, steps: (m) => [{ tool: 'command', command: 'sleep 600 && make', ms: Number(m[1]) }, { text: 'Built.' }] },
];
