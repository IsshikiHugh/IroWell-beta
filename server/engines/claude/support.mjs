// What Claude Code supports of the contract (Agent SDK 0.3.346).
import { defineEngine } from '../registry.mjs';
import { no, todo } from '../contract.mjs';

export default defineEngine({
  id: 'claude', label: 'Claude', vendor: 'Anthropic',
  supports: {
    'runtime': true,
    'session.start': true,
    'session.resume': true,
    'session.stop': true,
    'turn.send': true,
    'turn.interrupt': true,
    'item.text': true,
    'turn.end': true,

    'runtime.install': no('Claude Code comes with IroWell: updating the server updates it'),
    'account': todo('signing out is missing: `claude auth logout` does it'),
    'usage.limits': true,
    'usage.spend': true,

    'model.list': true,
    'model.switch': true,
    'access': true,
    'mcp.status': true,
    'mcp.manage': todo('the SDK switches servers on and off and reconnects them, `claude mcp` adds, removes and signs in'),

    'fork': true,
    'rewind': true,
    'history': true,

    'input.images': true,
    'input.commands': true,
    'compact': true,

    'stream.text': true,
    'item.thinking': true,
    'item.tool': true,
    'item.subagent': true,
    'notice': true,

    'ask.permission': true,
    'ask.question': todo('an MCP server’s forms are missing: the SDK’s `onElicitation` asks for them'),

    'context': true,
    'tasks': true,
    'side': true,
    'suggest': true,

    'helper.agent': true,
  },
});
