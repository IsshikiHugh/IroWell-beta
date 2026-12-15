// What the fake engine answers in session.mjs.
const asks = { tool: 'edit', ask: 'Write the file?' };
// (the file written for real: the edit card alone writes nothing)
const write = (file, text) => ({ tool: 'command', command: `printf %s '${text}' > ${file}`, describe: `Write ${file}`, run: true });

export default [
  { match: /^Ask me which color I prefer/, steps: () => [
    { question: [{ id: 'color', title: 'Color', text: 'Which color do you prefer?', own: true, options: [{ id: 'Red', label: 'Red', description: 'Warm' }, { id: 'Blue', label: 'Blue', description: 'Cool' }] }],
      // (nothing waits on the user for a moment: the page's bell goes before the edit asks)
      then: (a) => { const color = a.answers?.color?.[0] || ''; return [{ wait: 2000 }, { ...asks, files: [{ path: 'color.txt', how: 'add', added: 1, removed: 0 }] }, write('color.txt', color), { text: 'ok' }]; } },
  ] },
  { match: /^Write b\.txt/, steps: [{ ...asks, files: [{ path: 'b.txt', how: 'add', added: 1, removed: 0 }] }, write('b.txt', 'b'), { text: 'ok2' }] },
];
