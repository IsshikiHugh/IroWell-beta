// What the fake engine answers in btw.mjs: /btw's side questions (from the conversation, and from the thread's earlier
// answers, which come in the prompt), and a long main turn that runs on until a side question has been asked.
import fs from 'node:fs';
import path from 'node:path';
import { facts } from './_f2.mjs';

// Written when a side question is asked: the long main turn waits for it, so the side question is answered while the
// main turn still runs.
const ASKED = path.join(process.env.IRO_DIR, 'btw-asked');
const userTexts = (ctx) => ctx.turns.flatMap((t) => t.events).filter((e) => e.type === 'item' && e.kind === 'user').map((e) => e.text);

export default [
  { side: true, match: /^\(Side question\./, steps: (m, ctx) => {
    fs.writeFileSync(ASKED, '');
    const t = ctx.message.text, q = t.split('Next question: ').pop(); // (the question, past any recap)
    const before = [...t.matchAll(/^A: (.*)$/gm)].pop()?.[1] || '';
    if (/say nothing/i.test(q)) return [{ text: '' }];
    if (/backwards/i.test(q)) return [{ text: [...before].reverse().join('') }];
    if (/previous side question/i.test(q)) return [{ text: before }];
    if (/codeword/i.test(q)) return [{ text: userTexts(ctx).flatMap((x) => [...x.matchAll(/codeword ([A-Z]{3,})/g)].map((c) => c[1])).pop() || 'none' }];
    return [{ text: 'ok' }];
  } },
  // the main turn that is busy while a side question is asked
  { match: /^Write 40 numbered one-sentence facts about rivers/, steps: () => {
    fs.rmSync(ASKED, { force: true });
    const lines = facts(40, 'rivers').split('\n');
    return [
      { text: lines.slice(0, 20).join('\n') },
      { wait: 20000, until: () => fs.existsSync(ASKED) },
      { wait: 60000, gate: 'btw-main' }, // (the side answer reaches the page meanwhile: the suite lets it go, fire('btw-main'))
      { text: lines.slice(20).join('\n') },
    ];
  } },
];
