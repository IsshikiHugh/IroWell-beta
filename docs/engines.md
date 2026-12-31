# What each engine supports

<!-- Made by `node server/engines/matrix.mjs` from server/engines/*/support.mjs. Don't edit it by hand. -->

An engine is what runs a conversation: Claude Code, Codex, Gemini. Everything that can differ between engines is a feature in `server/engines/contract.mjs`; each engine says in its `support.mjs` whether it has it. A feature that is missing looks the same for every engine.

|  | Supported | Not finished | Not possible |
| --- | --- | --- | --- |
| Claude | 26 of 28 | 0 | 2 |
| Codex | 27 of 28 | 0 | 1 |
| Gemini | 17 of 28 | 0 | 11 |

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
| `suggest` | A guess at your next message | Claude Code doesn’t guess the next message itself | fallback: IroWell asks the engine’s helper agent (helper.agent) for one, quick |

### Codex

| Feature | On the page | Why | Without it |
| --- | --- | --- | --- |
| `suggest` | A guess at your next message | Codex 0.173 and 0.174 answer `thread/prediction/request` with “not implemented yet” | fallback: IroWell asks the engine’s helper agent (helper.agent) for one, quick |

### Gemini

| Feature | On the page | Why | Without it |
| --- | --- | --- | --- |
| `runtime.install` | Install button in Settings | Install the Antigravity CLI (agy) on this host from antigravity.google | note: how to install it by hand |
| `mcp.manage` | MCP servers: add, change, remove, switch on and off, sign in, reconnect | Antigravity CLI has no MCP OAuth login or live reconnect command | grey |
| `fork` | /branch, and Branch from here | Antigravity ACP only forks at the latest turn, not from an earlier turn | grey |
| `rewind` | Rewind to here (the conversation; files stay as they are) | Antigravity ACP does not expose conversation rewind | grey |
| `history.rename` | A new title shown in the engine’s own list | Antigravity CLI and ACP have no way to rename a conversation in their own history list | fallback: IroWell keeps the new title in its own list |
| `item.subagent` | A subagent’s steps inside its card | Antigravity ACP does not link a subagent’s steps to the agent call that started it | fallback: in one flat list |
| `notice` | What a hook said, the API being retried, actions refused without asking you | Antigravity ACP does not emit separate hook, retry or auto-denial notices | absent |
| `ask.question` | Question card (choices, your own answer, skip); an MCP server’s form or authorization page | Antigravity ACP does not expose a separate question or MCP form request | absent: the engine can only ask in its reply |
| `tasks` | Background tasks: the list, stopping one, which session a process left running belongs to | Antigravity ACP does not list or stop background tasks | absent |
| `side` | /btw | Antigravity ACP does not support side questions outside a conversation | grey |
| `suggest` | A guess at your next message | Antigravity ACP does not predict the next message itself | fallback: IroWell asks the engine’s helper agent (helper.agent) for one, quick |

## Not finished

The engine can do it (or probably can, where it says "not tried"); IroWell's side is missing, or not complete. Until then it counts as missing.

### Claude

None.

### Codex

None.

### Gemini

None.

## Every feature

✓ supported, ○ not finished, — not possible

### Required

| Feature | On the page | Claude | Codex | Gemini | Without it |
| --- | --- | --- | --- | --- | --- |
| `runtime` | Whether the engine is installed, its version and path, or why it can’t run | ✓ | ✓ | ✓ | not an engine |
| `session.start` | Start a conversation, with IroWell’s system prompt (message format, output style) and skills | ✓ | ✓ | ✓ | not an engine |
| `session.resume` | Continue one by its native id, with the same | ✓ | ✓ | ✓ | not an engine |
| `session.stop` | End one | ✓ | ✓ | ✓ | not an engine |
| `session.tools` | IroWell’s own tools (the user’s other sessions: list, read, send to), as an MCP server the model can call without asking | ✓ | ✓ | ✓ | not an engine |
| `turn.send` | Send a text, with what IroWell has to tell the engine (your change to the progress list…), and get a turn | ✓ | ✓ | ✓ | not an engine |
| `turn.interrupt` | Stop the running turn (ending the process is allowed) | ✓ | ✓ | ✓ | not an engine |
| `item.text` | The reply’s text (in one piece is enough) | ✓ | ✓ | ✓ | not an engine |
| `turn.end` | How a turn ended (done, interrupted, or failed and why) and the tokens it used | ✓ | ✓ | ✓ | not an engine |

### Engine and account

| Feature | On the page | Claude | Codex | Gemini | Without it |
| --- | --- | --- | --- | --- | --- |
| `runtime.install` | Install button in Settings | — | ✓ | — | note: how to install it by hand |
| `account` | Account and plan, signing in and out | ✓ | ✓ | ✓ | grey |
| `usage.limits` | Plan limits in the usage card, /usage and the Usage page, with their history and forecast | ✓ | ✓ | ✓ | grey |
| `usage.spend` | Tokens and cost on the Usage page | ✓ | ✓ | ✓ | grey |

### Configuration

| Feature | On the page | Claude | Codex | Gemini | Without it |
| --- | --- | --- | --- | --- | --- |
| `model.list` | Models and their effort levels | ✓ | ✓ | ✓ | grey: shows the current model’s name |
| `model.switch` | A message can go to another model or effort than the last one | ✓ | ✓ | ✓ | grey |
| `access` | Permissions control and ⇧Tab | ✓ | ✓ | ✓ | grey |
| `mcp.status` | MCP servers: state, tools, what went wrong | ✓ | ✓ | ✓ | grey |
| `mcp.manage` | MCP servers: add, change, remove, switch on and off, sign in, reconnect | ✓ | ✓ | — | grey |

### Sessions

| Feature | On the page | Claude | Codex | Gemini | Without it |
| --- | --- | --- | --- | --- | --- |
| `fork` | /branch, and Branch from here | ✓ | ✓ | — | grey |
| `rewind` | Rewind to here (the conversation; files stay as they are) | ✓ | ✓ | — | grey |
| `history` | Past sessions: the list, and reading one that isn’t attached | ✓ | ✓ | ✓ | grey |
| `history.rename` | A new title shown in the engine’s own list | ✓ | ✓ | — | fallback: IroWell keeps the new title in its own list |

### Input

| Feature | On the page | Claude | Codex | Gemini | Without it |
| --- | --- | --- | --- | --- | --- |
| `input.images` | Pasting images | ✓ | ✓ | ✓ | grey |
| `input.commands` | The engine’s own commands and skills, offered in the composer | ✓ | ✓ | ✓ | absent |
| `compact` | /compact, and a line where the context was compacted | ✓ | ✓ | ✓ | grey |

### Conversation

| Feature | On the page | Claude | Codex | Gemini | Without it |
| --- | --- | --- | --- | --- | --- |
| `stream.text` | The reply appears as it is written | ✓ | ✓ | ✓ | fallback: it comes in one piece, and the page types it out |
| `item.thinking` | Thinking steps | ✓ | ✓ | ✓ | absent |
| `item.tool` | Tool cards, diffs of changed files, “Changed N files” | ✓ | ✓ | ✓ | absent |
| `item.subagent` | A subagent’s steps inside its card | ✓ | ✓ | — | fallback: in one flat list |
| `notice` | What a hook said, the API being retried, actions refused without asking you | ✓ | ✓ | — | absent |

### Requests to the user

| Feature | On the page | Claude | Codex | Gemini | Without it |
| --- | --- | --- | --- | --- | --- |
| `ask.permission` | Approval card, with the engine’s own choices and what to do instead | ✓ | ✓ | ✓ | note: “doesn’t ask while it runs; the permissions control decides” |
| `ask.question` | Question card (choices, your own answer, skip); an MCP server’s form or authorization page | ✓ | ✓ | — | absent: the engine can only ask in its reply |

### Live state

| Feature | On the page | Claude | Codex | Gemini | Without it |
| --- | --- | --- | --- | --- | --- |
| `context` | How full the context is, and what fills it | ✓ | ✓ | ✓ | grey |
| `tasks` | Background tasks: the list, stopping one, which session a process left running belongs to | ✓ | ✓ | — | absent |
| `side` | /btw | ✓ | ✓ | — | grey |
| `suggest` | A guess at your next message | — | — | — | fallback: IroWell asks the engine’s helper agent (helper.agent) for one, quick |

### Background helpers

| Feature | On the page | Claude | Codex | Gemini | Without it |
| --- | --- | --- | --- | --- | --- |
| `helper.agent` | An agent of IroWell’s own: a temporary session in a folder, with limited tools or none | ✓ | ✓ | ✓ | fallback: another engine on this host, or greyed out |
