// What the fake Claude answers in claude-feed.mjs.
import path from 'node:path';

// The answer to the last AskUserQuestion of this conversation, read from its tool result (as the model would).
const answered = (ctx) => {
  const e = [...ctx.chain()].reverse().find((x) => JSON.stringify(x.message?.content || '').includes('User has answered your questions'));
  return /="([^"]*)"/.exec(e.message.content[0].content)?.[1] || '';
};

export default [
  { match: /^Ask me which color I prefer/, steps: (m, ctx) => [
    { tool: 'AskUserQuestion', input: { questions: [{ question: 'Which color do you prefer?', header: 'Color', multiSelect: false,
      options: [{ label: 'Red', description: 'Warm' }, { label: 'Blue', description: 'Cool' }] }] } },
    // (a getter: read when the step runs, after the question was answered)
    { tool: 'Write', get input() { return { file_path: path.join(ctx.session.cwd, 'color.txt'), content: answered(ctx) }; } },
    { text: 'ok' },
  ] },
  { match: /^Write b\.txt/, steps: (m, ctx) => [{ tool: 'Write', input: { file_path: path.join(ctx.session.cwd, 'b.txt'), content: 'b' } }, { text: 'ok2' }] },
  // a Bash that runs until it is stopped
  { match: /^Run sleep 30/, steps: [{ tool: 'Bash', input: { command: 'sleep 30', description: 'Sleep 30 s' }, ask: false }, { text: 'slept' }] },
  // a background shell that runs on after the turn (until stopped)
  { match: /^Start a background wait/, steps: [{ background: { command: 'sleep 600', description: 'Long wait' } }, { text: 'started' }] },
];
