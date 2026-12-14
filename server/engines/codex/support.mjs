// What Codex supports of the contract (app-server, protocol of 0.173 and 0.174).
import { defineEngine } from '../registry.mjs';
import { no, todo } from '../contract.mjs';

export default defineEngine({
  id: 'codex', label: 'Codex', vendor: 'OpenAI',
  supports: {
    'runtime': true,
    'session.start': true,
    'session.resume': true,
    'session.stop': true,
    'turn.send': true,
    'turn.interrupt': true,
    'item.text': true,
    'turn.end': true,

    'runtime.install': true,
    'account': true,
    'usage.limits': true,
    'usage.spend': true,

    'model.list': true,
    'model.switch': true,
    'access': true,
    'mcp.status': true,
    'mcp.manage': todo('`mcpServer/oauth/login` signs in, `config/value/write` and `config/mcpServer/reload` do the rest; not tried yet'),

    'fork': true,
    'rewind': true,
    'history': true,

    'input.images': true,
    'input.commands': true,
    'compact': true,

    'stream.text': true,
    'item.thinking': true,
    'item.tool': true,
    'item.subagent': todo('a subagent’s items name their thread'),
    'notice': todo('`hook/completed`, an `error` with `willRetry` and `item/autoApprovalReview/completed` say it'),

    'ask.permission': true,
    'ask.question': true,

    'context': true,
    'tasks': true,
    'side': true,
    'suggest': no('asked for already, but Codex 0.173 and 0.174 answer “not implemented yet”'),

    'helper.agent': todo('an ephemeral thread with approvals could do it; not tried yet'),
  },
});
