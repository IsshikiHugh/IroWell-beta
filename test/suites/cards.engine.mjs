// What the fake engine answers in cards.mjs: one turn that has each kind of card (the edit and the command ask first).
import fs from 'node:fs';
import path from 'node:path';

const SUMMARY = [
  'Fixed `add()`: it now returns $f(a,b)=a+b$. For the record,',
  '',
  '$$\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}$$',
  '',
  '| a | b | add(a, b) |',
  '|---|---|---|',
  '| 2 | 3 | 5 |',
  '| 4 | 5 | 9 |',
  '',
  'The secret number is 4817.',
].join('\n');

export default [
  { match: /^Fix calc\.py/, steps: (m, ctx) => {
    const f = (name) => path.join(ctx.cwd, name), calc = fs.readFileSync(f('calc.py'), 'utf8');
    return [
      { thinking: 'add() subtracts. Read it, fix it, run it, then have a subagent find the secret.' },
      { tool: 'read', path: f('calc.py'), output: calc },
      { tool: 'edit', ask: true, files: [{ path: f('calc.py'), how: 'change', added: 1, removed: 1, diff: '@@ -1,2 +1,2 @@\n def add(a, b):\n-    return a - b\n+    return a + b\n' }] },
      { write: { path: 'calc.py', text: calc.replace('return a - b', 'return a + b') } },
      { tool: 'command', ask: true, run: true, command: 'python3 calc.py', describe: 'Run calc.py' },
      { tool: 'agent', describe: 'Find the secret number', prompt: 'Find the secret number in secret.txt.', agent: 'general-purpose', output: 'The secret number is 4817.', steps: [
        { tool: 'read', path: f('secret.txt'), output: 'The secret number is 4817.\n' },
        { text: 'I read secret.txt, which holds one line. '.repeat(20) + 'The secret number is 4817.' },
      ] },
      { text: SUMMARY },
    ];
  } },
];
