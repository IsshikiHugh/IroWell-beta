# Codex in IroWell

Pick the engine at the top of a new session (or the provider tabs of the **Model & effort** panel, ⌥M): **Claude Code** or **Codex**. A new conversation can change engine until its first message is sent; after that it stays with its own. The last choice is remembered for that host and project. Claude and Codex conversations can run together.

Codex follows the engine contract (`server/engines/contract.mjs`, the table in [engines.md](engines.md)): the page draws a Codex session from what its adapter (`server/engines/codex/`) declares and reports, as it draws any engine's on the contract. What Codex lacks is greyed out with the reason, the same everywhere.

## Runtime and native environment

Open **Settings → Codex → Runtime & account** (or `/login` in a Codex conversation) and **Install on this host** once. IroWell installs exactly `@openai/codex@0.174.0` under:

```
$IRO_DIR/engines/codex/runtimes/codex-0.174.0-<platform>-<arch>/
```

(A runtime an older IroWell installed under `$IRO_DIR/runtimes/` is used as it is.)

`IRO_DIR` defaults to `~/.iro-coding`. Installation runs on the execution host, including over SSH; it does not copy a local binary to a different platform or replace a global Codex installation. Claude is optional and can be absent.

The daemon inherits the execution host's `CODEX_HOME` (default `~/.codex`). Codex reads its own authentication, config, project instructions, Skills and MCP configuration. Start the daemon with the desired environment; restarting just the browser does not change an existing daemon's environment. IroWell keeps each session's record (title, colour, choices, unsent messages) in `$IRO_DIR/sessions/codex/` and its own Codex state in `$IRO_DIR/engines/codex/`, and never edits Codex databases or transcripts. What an older IroWell kept in `$IRO_DIR/codex/<home-hash>/` is read once into these and left in place.

Model and effort choices come from the runtime. **Permissions** has its own control. Codex's plan mode is not offered. Unavailable permission profiles are disabled. Session changes apply to the next turn. The only lifecycle override is `thread_unload_delay_secs = 0`, so an unsubscribed, idle conversation can be handed over without waiting for Codex's normal unload delay. After the configured developer instructions, IroWell adds the same UI prompt its Claude sessions get (the UI skills' system prompt, see Settings → General), and offers its own skills (`skills/`: mermaid, progress, workplace…) as an extra skills root.

Codex shares Claude’s model/effort panel, dropdowns, tool cards and diff renderer. Permissions distinguish **Auto · workspace** (automatic work inside the workspace, manual approval outside), **Auto-review · Approve for me** (Codex reviews escalation requests while keeping the workspace sandbox), and **Full access** (no sandbox or approval prompts). Auto-review uses native `approvalsReviewer: "auto_review"` with `approvalPolicy: "on-request"`; managed restrictions disable unavailable choices. The default choice retains native settings.

## Login and subscription

An existing native Codex login is recognized automatically. **Runtime & account** shows the runtime and who is signed in, and signs in and out; it opens with `/login` in a Codex conversation, or from Settings → Codex. The subscription windows are in the usage card, `/usage` and the Usage page, as Claude's are. Checking them never sends a model request.

The Usage page’s **Codex** tab is the same page as Claude’s: limits sampled on the clock (while the Codex runtime is up on that host), their history and estimate, and tokens and cost by half hour, read off Codex’s own session records. With a provider that reports no limits, the limit charts say so and the rest works.

Custom providers configured through native Codex settings (including cc-switch) are supported. The account panel names the model provider separately from any native Codex login. Provider credentials stay in Codex configuration or the execution host’s environment. Third-party balance and usage are checked with that provider, not through ChatGPT subscription limits.

- **ChatGPT** opens the browser flow on the execution host.
- **ChatGPT, with a code** requests device login and shows the verification link and one-time code, for an SSH host. Device login must be enabled for the account.
- If device login is unavailable, run `ssh -L 1455:localhost:1455 <host>` and run `codex login` on that host, then refresh the account view. The CLI must use the same `CODEX_HOME` as the daemon. The managed CLI can be run with `node <runtime-directory>/node_modules/@openai/codex/bin/codex.js login`.
- **API key** is an explicit alternative with separate API billing.

Login and logout affect other native Codex clients sharing that home. IroWell never reads or refreshes OAuth tokens itself.

## Settings

Settings has **General** and a tab for each engine, **Claude** and **Codex** among them. General holds the host theme, the default conversation engine, and what every engine shares across hosts: UI skills, UI plugins and the Slack app. An engine's tab is drawn from its declaration, the same for every engine: **Runtime & account**, the defaults of new IroWell conversations on that host (model, reasoning effort, permissions; **Use Codex config** removes the IroWell override, and never edits native settings or credentials), and the MCP servers with their state (of the open Codex session's, else the host's). Existing conversations keep their own choices; one reopened that chose nothing takes these defaults.

## Conversations

Type **$** in the composer to find an enabled native Skill by name or description, or use **/skills** to open the same picker. Select with ↑/↓ and Enter/Tab, or click; Enter selects without sending. The composer inserts `$name` and sends the selected Skill's exact path as a native `skill` input item. Skills come from the execution host and current project, including over SSH. Same-name entries show their own descriptions, and their paths on hover. Selections follow draft switches and queued messages; deleting the mention removes its explicit invocation.

Text, attached images, command output, changes/diffs, MCP calls, searches and subagent activity are drawn as every engine's are, from the items the adapter reports. Images are saved on the execution machine. Approvals keep their native choices; one browser's answer resolves the request for every browser. Closing a browser only stops observation.

**Past sessions → Codex** lists native history. A conversation opens for reading; a message continues it here. One that another client may have open (it was not a session of IroWell's) asks first that you stop that client. IroWell's per-thread lease coordinates its own daemon generations; it does not lock an independent Codex CLI or desktop client.

A turn's menu can branch through a finished turn or **Rewind to here**, which removes that turn and later conversation history and puts its message back in the input. It does not restore files. Sidebar archive hides the IroWell row and retains native history.

The progress list and the workplace work as in a Claude session: their scripts find a Codex session by `CODEX_THREAD_ID`. What a Claude session's hooks tell it, a Codex one gets with its next turn (`turn/start`'s `additionalContext`): your changes to the progress list, and the reminder to say which worktree it works in. A sandboxed command can't reach IroWell's socket (read-only: EPERM), so a thread IroWell starts has the `irowell` tool (`dynamicTools`; Codex keeps it with the thread through unload and resume): Codex asks IroWell to run a skill's script (`item/tool/call`), and IroWell runs the same script a Claude session runs, for that thread. A thread without the tool (started in another client, or before this) still runs the scripts as commands; blocked by the sandbox, they say so, for Codex to ask to run them outside it. Cross-session scripts read Claude transcripts only. Generic file browsing, Markdown/Mermaid, terminals, ports and UI plugins remain available.

`/btw` asks Codex's model a side question from the conversation as it is (`thread/sample`), while a turn runs too; nothing of it enters the conversation, and the btw tab keeps the side threads. A detached conversation has to be reattached first. Codex makes no guess at the next prompt itself (`thread/prediction/request`: Codex 0.173 and 0.174 answer that it is not implemented yet), so the grey next-prompt suggestion is IroWell's: once a turn you started is done, it asks Codex one quick question in an ephemeral thread (Codex's default model for the folder, at its least reasoning effort). That question counts against the Codex plan but leaves no rollout, so the Usage page doesn't show it; `/suggest off` stops it.

`/compact` has Codex summarize the conversation so far (`thread/compact/start`). A message to a long conversation left idle for over an hour is asked about first, as in a Claude session: OpenAI keeps a cached context for at least 30 minutes, and by then has probably dropped it. The context meter in the status line follows Codex's token usage; click it for the context window's breakdown (cached input, new input, reasoning, output). Managed background terminals appear in Tasks as they start and end, each with **Stop**; detaching stops them all.

Processes a session leaves running on its own (`nohup … &`) are followed as a Claude session's, by the `CODEX_THREAD_ID` in their environment (a subagent's carry the subagent's thread: the session's record keeps which those are): they are in Tasks, they stop when the session is detached or archived or its runtime ends (an update keeps them), Codex is told when one ends (a turn of its own, after the queue), and what got away is under the ghost by the server's name. The ghost lists only threads that were sessions in IroWell, and leaves out a process that runs under another Codex (the thread is open in a terminal or the desktop app too). systemd units (`systemd-run --user`) are not followed.

## Recovery and updates

A runtime crash invalidates pending approvals and marks affected conversations detached. Reattach reads native history. Requests with uncertain execution results are never resent automatically. Unsent queued messages remain available through **Send now** or can be taken back into the composer.

Updates prepare the exact managed runtime version before activation. A running turn, approval, or managed background task stays with the old daemon. The old runtime must emit `thread/closed` (or report `notLoaded`) before the new one resumes the same `thread.id` and IroWell `sid`. Commands arriving during handover wait. An unload timeout restores the old subscription. Old runtime directories are retained; downgrading requires checking native-history compatibility first.

The first update from an IroWell before Codex followed the contract works the same: the older daemon's Codex sessions are shown, and answered, through a translation of its events and of the page's commands (`server/core/legacy.mjs`) until each moves over. A page newer than a server's protocol (`PROTOCOL` in `server/shared.mjs`) shows none of that server's sessions and offers only its update.

## Validation and maintenance

App Server is experimental. The version authority is `server/engines/codex/runtime.json`; change it only with a matching generated schema and passing regressions. `server/shared.mjs` is the release file manifest, shared by fingerprinting and SSH packaging.

```sh
npm ci --prefix test
# No model calls: the adapter against the contract, and Codex sessions in the page, through a fake App Server.
node test/run.mjs conformance codex codex-send codex-cold codex-trouble codex-procs codex-context
# Optional real protocol check: fresh temporary CODEX_HOME, no login or model calls.
node test/codex-native.mjs /absolute/path/to/@openai/codex/bin/codex.js
```

The native check generates the experimental JSON schema from the exact executable, checks that every method the adapter calls is in it, and reads the runtime, models, permissions, account, MCP servers and skills, with a conversation started and stopped. `test/fixtures/codex-app-server.mjs` is the small protocol peer for repeatable tests. `IRO_CHROMIUM` may name an existing Chrome executable. `IRO_TEST_CODEX_BIN` and `IRO_TEST_CODEX_STATE` are test-only overrides.

Before publishing a runtime upgrade, explicitly enable real validation in a temporary project on both a local and SSH host: sign in with a subscription, ask for a small temporary-file edit, exercise command/file approvals, attach an image, interrupt a turn, branch, and revert conversation history. Verify the file survives conversation revert. Repeat reconnect and update with pending approval and background work. These steps use the account's model quota and are not run by the automated suites.

Protocol references: [App Server](https://learn.chatgpt.com/docs/app-server), [authentication](https://learn.chatgpt.com/docs/auth), [release notes](https://learn.chatgpt.com/docs/changelog).
