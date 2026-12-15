// What the fake engine answers in modes.mjs.
import fs from 'node:fs';
import path from 'node:path';

const userTexts = (ctx) => ctx.turns.flatMap((t) => t.events).filter((e) => e.type === 'item' && e.kind === 'user').map((e) => e.text);
export default [
  // (says what it was given: the image reached it as an image)
  { match: (text, ctx) => !!ctx.message.images?.length, steps: (m, ctx) => [{ text: `I got an ${ctx.message.images[0].type} image.` }] },
  // an edit that asks in the "ask" mode only
  { match: /^Change the print line/, steps: (m, ctx) => {
    const file = path.join(ctx.cwd, 'calc.py');
    return [
      { tool: 'edit', ask: true, files: [{ path: file, how: 'change', added: 1, removed: 1, diff: '@@ -5 +5 @@\n-print(add(2, 3))\n+print(add(4, 5))\n' }] },
      { write: { path: 'calc.py', text: fs.readFileSync(file, 'utf8').replace('print(add(2, 3))', 'print(add(4, 5))') } },
      { text: 'edited' },
    ];
  } },
  // a command that runs until it is stopped
  { match: /^Run a long command/, steps: [{ tool: 'command', command: 'sleep 60', describe: 'Wait a minute', ms: 60000 }, { text: 'slept' }] },
  // the codeword it was given earlier in the conversation
  { match: /^What was the codeword/, steps: (m, ctx) => [{ text: userTexts(ctx).flatMap((t) => [...t.matchAll(/codeword ([A-Z]{3,})/g)].map((x) => x[1])).pop() || 'none' }] },
];
