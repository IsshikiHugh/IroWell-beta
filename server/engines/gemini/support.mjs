// What Gemini supports of the contract (Antigravity CLI, `agy acp` and CLI subcommands).
import { defineEngine } from '../registry.mjs';
import { no } from '../contract.mjs';

export default defineEngine({
  id: 'gemini', label: 'Gemini', vendor: 'Google',
  env: ['ANTIGRAVITY_CONVERSATION_ID', 'ANTIGRAVITY_ROOT_CONVERSATION_ID'],
  // (the vendor's mark, from Simple Icons, CC0)
  icon: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M11.04 19.32Q12 21.51 12 24q0-2.49.93-4.68.96-2.19 2.58-3.81t3.81-2.55Q21.51 12 24 12q-2.49 0-4.68-.93a12.3 12.3 0 0 1-3.81-2.58 12.3 12.3 0 0 1-2.58-3.81Q12 2.49 12 0q0 2.49-.96 4.68-.93 2.22-2.55 3.81a12.3 12.3 0 0 1-3.81 2.58Q2.49 12 0 12q2.49 0 4.68.96 2.19.93 3.81 2.55t2.55 3.81"/></svg>',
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

    'runtime.install': no('Install the Antigravity CLI (agy) on this host from antigravity.google'),
    'account': true,
    'usage.limits': true,
    'usage.spend': true,

    'model.list': true,
    'model.switch': true,
    'access': true,
    'mcp.status': true,
    'mcp.manage': no('Antigravity CLI has no MCP OAuth login or live reconnect command'),

    'fork': no('Antigravity ACP only forks at the latest turn, not from an earlier turn'),
    'rewind': no('Antigravity ACP does not expose conversation rewind'),
    'history': true,
    'history.rename': no('Antigravity CLI and ACP have no way to rename a conversation in their own history list'),

    'input.images': true,
    'input.commands': true,
    'compact': true,

    'stream.text': true,
    'item.thinking': true,
    'item.tool': true,
    'item.subagent': no('Antigravity ACP does not link a subagent’s steps to the agent call that started it'),
    'notice': no('Antigravity ACP does not emit separate hook, retry or auto-denial notices'),

    'ask.permission': true,
    'ask.question': no('Antigravity ACP does not expose a separate question or MCP form request'),

    'context': true,
    'tasks': no('Antigravity ACP does not list or stop background tasks'),
    'side': no('Antigravity ACP does not support side questions outside a conversation'),
    'suggest': no('Antigravity ACP does not predict the next message itself'),

    'helper.agent': true,
  },
});
