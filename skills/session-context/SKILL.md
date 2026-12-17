---
name: session-context
description: Bring in context from another Claude or Codex session (another folder, another conversation, or another server the user's IroWell is connected to) by reading its conversation with IroWell's tools, and report only what is needed; or send that session a message. Use when the user asks what another session did, decided, found or is doing, or wants its results, numbers, paths or conclusions brought into this one ("看看那个 session", "check what the training session found", "pull the context from the paper session"), or asks this session to tell or ask another one something. A session id in the user's message means a session too, even with no word "session" beside it: a UUID like 4f1e9a2b-7c3d-4e8f-9a1b-2c3d4e5f6a7b, or its first 8 hex characters like 4f1e9a2b ("4f1e9a2b 里那个结论", "参考 4f1e9a2b-7c3d…").
---

# Context from another session

IroWell gives this session its tools for the user's other sessions (in Claude Code: `mcp__irowell__…`):

| Tool | What it does |
|---|---|
| `list_servers` | The user's servers IroWell is connected to, by the names the other tools take |
| `list_sessions` | Sessions on a server, newest first: id, engine, folder, title; `query` filters by id, folder or title |
| `read_session` | A session's conversation: `view` outline (one line per turn, the default), turns (`turns` "4" or "2-5", else the last 3; `tools` none, brief or full), grep (`pattern`), or tasks: what it runs now (background shells, subagents, processes), when it is open in IroWell |
| `send_to_session` | A message to another session: it runs a turn with it, shown there as from this session; with `wait` true its answer comes back (up to 10 minutes) |

Each takes `server` for a session on another server; leave it out for this one.

## 1. Find the session

- A UUID, or a run of 8 or more hex characters, that the user gives without saying what it is, is a session id (whole or its start): give it as `session` as it is. If it could as well be a git commit in the folder being worked on, look it up with `list_sessions` (`query`: it) first: it is a session when a listed id starts with it.
- Otherwise find it with `list_sessions`, by the folder or title words the user gave. On another server: `list_servers`, then `list_sessions` with that `server`. If several fit, choose by what the user asked, and name the others.
- Ask the user only when they can't mean any single session.

## 2. Read only what is needed

Read the outline first, then only the turns that matter (`view` turns), or `grep` for a word or a number. Use `tools` full only for the turns whose tool output holds the answer: a conversation runs long, and what is read stays in this one.

What it runs now (a training, a background shell, a subagent) is not in its conversation: the outline's head says how many tasks run, and `view` tasks lists them. Whether a job it started is still going is read there, not guessed from the turns.

When the user gave no specifics: the newest state first, then the most important facts (what it was asked, what it concluded or changed, what is still open).

If it may take many reads, have a subagent read it (it has the same tools) and report back: the target, what to fetch, and in what form; under about 400 words, facts, numbers, paths and commands verbatim with their turn numbers (#n).

## 3. Use it

Answer the user (or carry on with the task) from what you read. Say which session it came from and how recent it is.

## Sending a message

Use `send_to_session` when the user asks this session to tell or ask another one something. Write it as a message to that session: it reads it as a turn of its own, without this conversation. When you need its answer to go on, give `wait` true; otherwise read it later with `read_session` (also when a wait runs out).

## When the user is asked

The first time this session's folder reaches into another folder, or onto another server, the user is asked in the IroWell page; once allowed, it stays allowed while it is used (4 hours after the last use). If a tool says the user did not allow it, did not answer, or has no page open: tell them, and ask again only if they want it.
