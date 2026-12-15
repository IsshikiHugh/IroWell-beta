// What the fake engine answers in branch.mjs: the codeword, from the conversation it has (so a branch or a rewind that
// goes on from the wrong point shows), and an edit made for real (a rewind to before it leaves the file).
import fs from 'node:fs';
import path from 'node:path';

const codeword = (ctx) => ctx.turns.flatMap((t) => t.events).filter((e) => e.type === 'item' && e.kind === 'user')
  .flatMap((e) => [...e.text.matchAll(/codeword (?:is now )?([A-Z]{3,})/g)].map((x) => x[1])).pop() || 'none';
export default [
  { match: /^What is the codeword now\?/, steps: (m, ctx) => [{ text: codeword(ctx) }] },
  { match: /^Change "(\w+)" to "(\w+)" in (\S+)\./, steps: (m, ctx) => {
    const file = path.join(ctx.cwd, m[3]);
    return [
      { tool: 'edit', files: [{ path: file, how: 'change', added: 1, removed: 1, diff: `@@ -1 +1 @@\n-${m[1]}\n+${m[2]}\n` }] },
      { write: { path: m[3], text: fs.readFileSync(file, 'utf8').replace(m[1], m[2]) } },
      { text: 'done' },
    ];
  } },
];
