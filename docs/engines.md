# What each engine supports

<!-- Made by `node server/engines/matrix.mjs` from server/engines/*/support.mjs. Don't edit it by hand. -->

An engine is what runs a conversation: Claude Code, Codex. Everything that can differ between engines is a feature in `server/engines/contract.mjs`; each engine says in its `support.mjs` whether it has it. A feature that is missing looks the same for every engine.

The page doesn't follow this list yet: until an engine has moved over to the contract, its pages can still differ in ways this list doesn't show.

|  | Supported | Not finished | Not possible |
| --- | --- | --- | --- |
| Claude | 23 of 27 | 3 | 1 |
| Codex | 22 of 27 | 4 | 1 |

**What the page does without a feature**

- **grey**: the control stays where it is, greyed out, with the reason as its tooltip
- **absent**: nothing is shown, and no space is left for it
- **fallback**: IroWell does it another way
- **note**: the main function works; the page says what is missing before it is used

## Not possible

The engine can't do it.

### Claude

| Feature | On the page | Why | Without it |
| --- | --- | --- | --- |
| `runtime.install` | Install button in Settings | Claude Code comes with IroWell: updating the server updates it | note: how to install it by hand |

### Codex

| Feature | On the page | Why | Without it |
| --- | --- | --- | --- |
| `suggest` | A guess at your next message | asked for already, but Codex 0.173 and 0.174 answer “not implemented yet” | absent |

## Not finished

The engine can do it (or probably can, where it says "not tried"); IroWell's side is missing, or not complete. Until then it counts as missing.

### Claude

| Feature | On the page | What is missing | Without it |
| --- | --- | --- | --- |
| `account` | Account and plan, signing in and out | signing out is missing: `claude auth logout` does it | grey |
| `mcp.manage` | MCP servers: add, change, remove, switch on and off, sign in, reconnect | the SDK switches servers on and off and reconnects them, `claude mcp` adds, removes and signs in | grey |
| `ask.question` | Question card (choices, your own answer, skip); an MCP server’s form or authorization page | an MCP server’s forms are missing: the SDK’s `onElicitation` asks for them | absent: the engine can only ask in its reply |

### Codex

| Feature | On the page | What is missing | Without it |
| --- | --- | --- | --- |
| `mcp.manage` | MCP servers: add, change, remove, switch on and off, sign in, reconnect | `mcpServer/oauth/login` signs in, `config/value/write` and `config/mcpServer/reload` do the rest; not tried yet | grey |
| `item.subagent` | A subagent’s steps inside its card | a subagent’s items name their thread | fallback: in one flat list |
| `notice` | What a hook said, the API being retried, actions refused without asking you | `hook/completed`, an `error` with `willRetry` and `item/autoApprovalReview/completed` say it | absent |
| `helper.agent` | An agent of IroWell’s own with limited tools, or none (reading another server’s session) | an ephemeral thread with approvals could do it; not tried yet | fallback: another engine on this host, or greyed out |

## Every feature

✓ supported, ○ not finished, — not possible

### Required

| Feature | On the page | Claude | Codex | Without it |
| --- | --- | --- | --- | --- |
| `runtime` | Whether the engine is installed, its version and path, or why it can’t run | ✓ | ✓ | not an engine |
| `session.start` | Start a conversation, with IroWell’s system prompt (message format, output style) and skills | ✓ | ✓ | not an engine |
| `session.resume` | Continue one by its native id, with the same | ✓ | ✓ | not an engine |
| `session.stop` | End one | ✓ | ✓ | not an engine |
| `turn.send` | Send a text, with what IroWell has to tell the engine (your change to the progress list…), and get a turn | ✓ | ✓ | not an engine |
| `turn.interrupt` | Stop the running turn (ending the process is allowed) | ✓ | ✓ | not an engine |
| `item.text` | The reply’s text (in one piece is enough) | ✓ | ✓ | not an engine |
| `turn.end` | How a turn ended (done, interrupted, or failed and why) and the tokens it used | ✓ | ✓ | not an engine |

### Engine and account

| Feature | On the page | Claude | Codex | Without it |
| --- | --- | --- | --- | --- |
| `runtime.install` | Install button in Settings | — | ✓ | note: how to install it by hand |
| `account` | Account and plan, signing in and out | ○ | ✓ | grey |
| `usage.limits` | Plan limits in the usage card, /usage and the Usage page, with their history and forecast | ✓ | ✓ | grey |
| `usage.spend` | Tokens and cost on the Usage page | ✓ | ✓ | grey |

### Configuration

| Feature | On the page | Claude | Codex | Without it |
| --- | --- | --- | --- | --- |
| `model.list` | Models and their effort levels | ✓ | ✓ | grey: shows the current model’s name |
| `model.switch` | A message can go to another model or effort than the last one | ✓ | ✓ | grey |
| `access` | Permissions control and ⇧Tab | ✓ | ✓ | grey |
| `mcp.status` | MCP servers: state, tools, what went wrong | ✓ | ✓ | grey |
| `mcp.manage` | MCP servers: add, change, remove, switch on and off, sign in, reconnect | ○ | ○ | grey |

### Sessions

| Feature | On the page | Claude | Codex | Without it |
| --- | --- | --- | --- | --- |
| `fork` | /branch, and Branch from here | ✓ | ✓ | grey |
| `rewind` | Rewind to here (the conversation; files stay as they are) | ✓ | ✓ | grey |
| `history` | Past sessions: the list, reading one that isn’t attached, a new title shown in the engine’s own list | ✓ | ✓ | grey |

### Input

| Feature | On the page | Claude | Codex | Without it |
| --- | --- | --- | --- | --- |
| `input.images` | Pasting images | ✓ | ✓ | grey |
| `input.commands` | The engine’s own commands and skills, offered in the composer | ✓ | ✓ | absent |
| `compact` | /compact, and a line where the context was compacted | ✓ | ✓ | grey |

### Conversation

| Feature | On the page | Claude | Codex | Without it |
| --- | --- | --- | --- | --- |
| `stream.text` | The reply appears as it is written | ✓ | ✓ | fallback: it comes in one piece, and the page types it out |
| `item.thinking` | Thinking steps | ✓ | ✓ | absent |
| `item.tool` | Tool cards, diffs of changed files, “Changed N files” | ✓ | ✓ | absent |
| `item.subagent` | A subagent’s steps inside its card | ✓ | ○ | fallback: in one flat list |
| `notice` | What a hook said, the API being retried, actions refused without asking you | ✓ | ○ | absent |

### Requests to the user

| Feature | On the page | Claude | Codex | Without it |
| --- | --- | --- | --- | --- |
| `ask.permission` | Approval card, with the engine’s own choices and what to do instead | ✓ | ✓ | note: “doesn’t ask while it runs; the permissions control decides” |
| `ask.question` | Question card (choices, your own answer, skip); an MCP server’s form or authorization page | ○ | ✓ | absent: the engine can only ask in its reply |

### Live state

| Feature | On the page | Claude | Codex | Without it |
| --- | --- | --- | --- | --- |
| `context` | How full the context is, and what fills it | ✓ | ✓ | grey |
| `tasks` | Background tasks: the list, stopping one, which session a process left running belongs to | ✓ | ✓ | absent |
| `side` | /btw | ✓ | ✓ | grey |
| `suggest` | A guess at your next message | ✓ | — | absent |

### Background helpers

| Feature | On the page | Claude | Codex | Without it |
| --- | --- | --- | --- | --- |
| `helper.agent` | An agent of IroWell’s own with limited tools, or none (reading another server’s session) | ✓ | ○ | fallback: another engine on this host, or greyed out |
