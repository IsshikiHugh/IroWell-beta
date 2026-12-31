// What Claude Code supports of the contract (Agent SDK 0.3.346).
import { defineEngine } from '../registry.mjs';
import { no } from '../contract.mjs';

export default defineEngine({
  id: 'claude', label: 'Claude', vendor: 'Anthropic',
  packages: ['@anthropic-ai/claude-agent-sdk'], // (Claude Code comes in it, for each platform)
  env: ['CLAUDE_CODE_SESSION_ID', 'CLAUDE_PID'],
  // (the vendor's mark, from Simple Icons, CC0)
  icon: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M17.304 3.541h-3.672l6.696 16.918H24Zm-10.608 0L0 20.459h3.744l1.37-3.553h7.005l1.369 3.553h3.744L10.536 3.541Zm-.371 10.223L8.616 7.82l2.291 5.945Z"/></svg>',
  supports: {
    'runtime': true,
    'session.start': true,
    'session.resume': true,
    'session.stop': true,
    'session.tools': true,
    'turn.send': true,
    'turn.interrupt': true,
    'item.text': true,
    'turn.end': true,

    'runtime.install': no('Claude Code comes with IroWell: updating the server updates it'),
    'account': true,
    'usage.limits': true,
    'usage.spend': true,

    'model.list': true,
    'model.switch': true,
    'access': true,
    'mcp.status': true,
    'mcp.manage': true,

    'fork': true,
    'rewind': true,
    'history': true,
    'history.rename': true,

    'input.images': true,
    'input.commands': true,
    'compact': true,

    'stream.text': true,
    'item.thinking': true,
    'item.tool': true,
    'item.subagent': true,
    'notice': true,

    'ask.permission': true,
    'ask.question': true,

    'context': true,
    'tasks': true,
    'side': true,
    'suggest': no('Claude Code doesn’t guess the next message itself'),

    'helper.agent': true,
  },
});
