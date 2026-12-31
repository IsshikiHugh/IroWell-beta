# Gemini in IroWell

Gemini runs through the **Antigravity CLI** (`agy`) over its native Agent Client Protocol server (`agy acp`), following IroWell's engine contract (`server/engines/contract.mjs`, the table in [engines.md](engines.md)).

Pick **Google** at the top of a new conversation (or in the **Model & effort** panel, ⌥M). Everything Gemini lacks in the contract is greyed out with the reason, the same as for every engine.

## Runtime and account

Install the Antigravity CLI (`agy`) on the execution host from [antigravity.google](https://antigravity.google). IroWell looks for `agy` on `PATH`, in `~/.local/bin`, and in `~/.gemini/antigravity-cli/bin`.

An existing `agy` login is picked up automatically via `agy login --status`. Open **Settings → Google → Runtime & account** (or `/login` in a Gemini conversation) to check the runtime and account, sign in (via `agy login --no-browser`, which prints the Google OAuth URL and accepts the authorization code or callback URL so it works over SSH too), or sign out (`agy logout`).

## Models, permissions and conversations

- **Models & thinking levels** come from `agy acp` (`configOptions` / `models`), with 1M context windows and per-model thinking levels (`Low`, `Medium`, `High`, `Extra`).
- **Permissions** map to Antigravity's `default` (**Ask before edits**), `accept-edits` (**Accept edits**), and `auto` (**Auto**), plus a per-session `bypass` (**Bypass permissions**) mode enforced by IroWell on top of ACP `auto` (auto-approving pending and incoming tool permission requests without leaking `--dangerously-skip-permissions` across sessions). Plan mode is not offered, matching IroWell's rule across all engines. Mode changes apply immediately (`session/set_mode`).
- **IroWell layer**: IroWell's system prompt and UI skills list are appended via ACP's `_meta.antigravity.systemPrompt.append`, and IroWell's cross-session tools (`server/tools.mjs`) are attached as an ACP stdio `mcpServers` entry whose permission prompts are auto-approved (IroWell asks the user itself before cross-folder or cross-server access).
- **Streaming & approvals**: text, thinking steps, tool calls (commands, file reads, unified diffs, searches, fetches, MCP calls), image attachments, slash commands, `/compact`, and interactive permission approvals (`session/request_permission`) all flow over ACP JSON-RPC.
- **History & transcript replay**: past sessions come from ACP `session/list`, and reading unattached or resumed conversations (including after daemon handovers and reattaches) replays turns via ACP `session/load`. Renaming stays in IroWell's own session list (`history.rename` is not supported by Antigravity CLI/ACP).
- **Usage & costs**: quota windows (5-hour and weekly limits) come from `agy usage --json`. Token and cost totals are read from `~/.gemini/antigravity-cli/brain/<conversation-id>/.system_generated/logs/transcript.jsonl` (`PLANNER_RESPONSE` entries) and priced at Google's official Gemini API prices (`server/engines/gemini/prices.mjs`).
- **Background helpers**: `helper.agent` (used for next-message suggestions and IroWell's own helper tasks) runs an ephemeral ACP session in `default` mode with approval gating and cleans up the conversation afterwards via `agy conversations clean -y <id>`.

## Validation

```sh
# Contract, conformance, pricing and usage checks (no real model calls):
node test/run.mjs engines conformance prices gemini usage-engines
```

`test/fixtures/gemini-acp-server.mjs` is the deterministic protocol stand-in for `agy` (both CLI subcommands and `agy acp`). `IRO_TEST_GEMINI_BIN`, `IRO_TEST_GEMINI_STATE`, `IRO_TEST_GEMINI_HOME`, `IRO_TEST_GEMINI_APP_DATA`, `IRO_TEST_GEMINI_LIMITS`, and `IRO_NO_LOCAL_GEMINI` are test-only overrides.
