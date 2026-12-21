// What the fake engine does in feed.mjs, besides its own rules: a subagent's step, and a request about it that comes in a
// later turn (as a background subagent's comes, after the conversation went on), settled once the file it names is there.
import fs from 'node:fs';

export default [
  // (a long turn, over when the suite lets it go: fire('feed-long'))
  { match: /^Work until let go$/, steps: [{ text: 'Working.' }, { wait: 60000, gate: 'feed-long' }, { text: 'Finished.' }] },
  { match: /^Start a helper/, steps: [
    { tool: 'agent', id: 'late-agent', prompt: 'Clean up', describe: 'Helper', agent: 'explorer', output: 'Started.', steps: [{ tool: 'command', id: 'late-cmd', command: 'rm -r build', describe: 'Remove the build', output: '' }] },
    { text: 'The helper is started.' },
  ] },
  { match: /^Let the helper ask, until (.+)$/, steps: (m) => [
    { text: 'The helper asks.' },
    { event: { type: 'ask', id: 'late-ask', kind: 'permission', item: 'late-cmd', text: 'Allow Shell?', choices: [{ id: 'yes', label: 'Allow', tone: 'allow' }, { id: 'no', label: 'Deny', tone: 'deny' }] } },
    { wait: 15000, until: () => fs.existsSync(m[1]) },
    { event: { type: 'ask.done', id: 'late-ask', how: 'answered', choice: 'yes' } },
    { text: 'The helper went on.' },
  ] },
  // (a request that comes while you are in another session, in a group of steps you saw folded)
  { match: /^Think, then ask once (.+) is there$/, steps: (m) => [
    { thinking: 'Let me look first.' },
    { wait: 15000, until: () => fs.existsSync(m[1]) },
    { tool: 'command', command: 'rm -r dist', ask: 'Run rm -r dist?', output: '' },
    { text: 'Removed.' },
  ] },
];
