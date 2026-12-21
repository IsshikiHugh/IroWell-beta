// What the fake engine answers in session.mjs.
const asks = { tool: 'edit', ask: 'Write the file?' };
// (the file written for real: the edit card alone writes nothing)
const write = (file, text) => ({ tool: 'command', command: `printf %s '${text}' > ${file}`, describe: `Write ${file}`, run: true });

export default [
  { match: /^Ask me which color I prefer/, steps: () => [
    { question: [{ id: 'color', title: 'Color', text: 'Which color do you prefer?', own: true, options: [{ id: 'Red', label: 'Red', description: 'Warm' }, { id: 'Blue', label: 'Blue', description: 'Cool' }] }],
      // (nothing waits on the user until the suite has seen the page's bell go: fire('asked'); then the edit asks)
      then: (a) => { const color = a.answers?.color?.[0] || ''; return [{ wait: 60000, gate: 'asked' }, { ...asks, files: [{ path: 'color.txt', how: 'add', added: 1, removed: 0 }] }, write('color.txt', color), { text: 'ok' }]; } },
  ] },
  // (an MCP server's form, as an engine passes it on: the answers come back by field)
  { match: /^Fill in the tracker's form/, steps: () => [
    { form: { text: 'The tracker needs the issue', fields: [{ id: 'title', label: 'Title', kind: 'text', required: true }, { id: 'count', label: 'Count', kind: 'number' },
      { id: 'urgent', label: 'Urgent', kind: 'bool' }, { id: 'tag', label: 'Tag', kind: 'choice', options: [{ id: 'bug', label: 'Bug' }, { id: 'idea', label: 'Idea' }] }] },
      then: (a) => [{ text: `Filed: ${JSON.stringify(a.answers || null)}` }] },
  ] },
  { match: /^Write b\.txt/, steps: [{ ...asks, files: [{ path: 'b.txt', how: 'add', added: 1, removed: 0 }] }, write('b.txt', 'b'), { text: 'ok2' }] },
];
