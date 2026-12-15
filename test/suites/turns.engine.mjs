// What the fake engine answers in the turns suite: the codeword it was told, if it was (in a message it got).
const told = (ctx) => ctx.turns.flatMap((t) => t.events).filter((e) => e.type === 'item' && e.kind === 'user')
  .map((e) => /codeword (\w+)/.exec(e.text)?.[1]).filter(Boolean).at(-1);

export default [
  { match: /^Remember the codeword \w+/, steps: [{ text: 'ok' }] },
  { match: /^What is the codeword\?/, steps: (m, ctx) => [{ text: told(ctx) ? `The codeword is ${told(ctx)}.` : 'I don\'t know the codeword.' }] },
];
