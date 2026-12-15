// What the fake engine answers in layout.mjs: a turn of tool calls (two of them ask), and long numbered answers.
import path from 'node:path';
import { facts } from './_f2.mjs';

export default [
  { match: /^Read calc\.py and README\.md/, steps: (m, ctx) => {
    const f = (name) => path.join(ctx.cwd, name);
    return [
      { tool: 'read', path: f('calc.py'), output: 'def add(a, b):\n    return a - b\n' },
      { tool: 'read', path: f('README.md'), output: '# demo\n' },
      { tool: 'edit', ask: true, files: [{ path: f('calc.py'), how: 'change', added: 1, removed: 1, diff: '@@ -1,2 +1,2 @@\n def add(a, b):\n-    return a - b\n+    return a + b\n' }] },
      { tool: 'command', ask: true, command: 'grep -c "a + b" calc.py', describe: 'Check the fix', output: '1\n', exit: 0 },
      { text: 'The function subtracted instead of adding.\n\nIt now returns `a + b`.\n\nRunning it prints 5, as it should.' },
    ];
  } },
  // "list N numbered … facts about X": in four parts, a moment apart, so the reply comes in while the page is watched
  { match: /list (\d+) numbered .*?facts about (\w+)/i, steps: (m) => {
    const lines = facts(Number(m[1]), m[2]).split('\n'), per = Math.ceil(lines.length / 4), out = [];
    for (let i = 0; i < lines.length; i += per) out.push(...(out.length ? [{ wait: 200 }] : []), { text: lines.slice(i, i + per).join('\n') });
    return out;
  } },
];
