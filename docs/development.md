# Development notes

What to keep to when changing IroWell, whoever makes the change: a person, or an agent on any engine. This is the only copy of these rules; add to it here. Related: [engines.md](engines.md) (what each engine supports), [codex.md](codex.md) (Codex's own details).

## Architecture

- **The daemon owns the sessions**, one long-lived daemon per machine. Closing the page, the client or the laptop loses nothing.
- **An update never interrupts a session.** The old daemon keeps the busy ones and hands each over to the new daemon once it is idle.
- Remote machines can run an old version for a long time. A change to the protocol must work with an old daemon or an old client at the other end, or be refused with a clear way to update (`PROTOCOL` in `server/shared.mjs`).
- **Different machines are different machines**, also when they share a home directory: each has its own state folder, and IroWell shares nothing between them. Whether `~/.claude` or `~/.codex` is shared is the engines' business.
- Keep modules separate and the code that couples them small. Write each piece of logic once. A module starts with a comment that says what it does and what it owns.
- A new file under `server/` must be added to `CODE_FILES` in `server/shared.mjs`, or releases to other machines lack it.

## Engines

- **Every difference between engines is listed in `server/engines/contract.mjs`.** A difference that is not there is not allowed. Ask the user before adding a feature to it.
- A feature is supported, or it is not (`no` / `todo`, with the reason). There is no partial support: split the feature instead.
- What the page does without a feature is set in the contract, the same for every engine.
- **Shared code and the page name no engine** and never check which one it is. Names, icons, wording, packages and process variables come from the engine's declaration.
- An engine only translates between its own runtime and the contract. The queue, states, timing, usage and the like are written once, in `server/core`.
- **Consistency comes first.** Implementations may differ; what is shown, how it behaves and how it loads may not. What one engine can't do, and IroWell can't supply itself, is left out for all.
- IroWell's own features (its skills, tools, Auto Host…) belong to the harness, not to an engine: they must work on every engine.
- Tokens and costs are counted the same way for every engine, at the official API price of the model that answered. A model missing from a price table is added at once.
- Usage limits are the ones the engine itself reports, whatever the provider. When it reports none, show none.
- An engine switched off in Settings is visible nowhere else.

## Interface

- **Low noise.** Details are collapsed by default. No legend or caption for a symbol that reads at a glance; extra detail goes in a tooltip.
- **Loading never blocks the user.** It happens in the background while everything else stays usable.
- Text written in the code is always English. Only what an agent generates may be in another language.
- A new control reuses the variables and base rules of `client/ui/style/base.css` instead of its own copy. The browser's default blue never shows (focus, selection, radio buttons, checkboxes).
- Charts: a hue of its own for each series, low in saturation; an outline never has the colour of the fill it surrounds.
- The rings of a status dot mean "come and look", never "working".
- Motion is calm, isn't cut off when the sidebar is redrawn, and respects the system's reduced-motion setting.
- Confirmations are drawn in the page (`client/ui/dialog.js`, never `window.confirm` or `alert`) and kept short. Simplifying one means less text, not dropping the confirmation.
- **An error leaves a next step that works**: a retry button or a command. Try that step before shipping it.
- Badges lie over a tab and never change its width.
- File references are explicit links with absolute paths. The page never guesses a path.
- For a larger redesign, show a prototype first, then build from its latest version: the user may have edited it.

## Security

- The user's computer doesn't trust the servers it is connected to, and servers don't trust each other. The user confirms in the page what goes across servers.
- A server opens no TCP port: it is reached over ssh and a local socket. The local page listens on `127.0.0.1` only, and every request's origin is checked.
- Start child processes with argument arrays, never a shell string put together from input. Check paths by their real path. State folders and files are readable by their owner only.
- No personal paths, host names, tokens or keys in tracked files, examples and tests included.

## Testing

`test/suites/*` run on stand-ins for Claude and Codex: no model, no login, no network. `test/real/*` and `test/remote.mjs` use the real Claude.

### While developing: only what the change needs

- Run the suites that cover what you changed, once, when the edits are done: `node test/run.mjs usage settings`. Not after every edit.
- **Never run the whole tier locally** (`node test/run.mjs` with no names) unless the user asks for it. CI runs all of it on every push to main and on every pull request. This holds before a commit and after a merge too, and for subagents: say so in their brief.
- Text, comments, CSS only: no suite. Look at a screenshot if it shows.
- `test/real` and `test/remote.mjs`: only when the user allowed it in this conversation.
- What you run for one change ends within 5 minutes (most take seconds), a real-model run within 10. Something slower is a problem to fix, not to wait for.
- Leave `IRO_TEST_JOBS` at its default (2 suites at a time): the user works on the same machine.
- After a push, follow its CI run (`gh run watch <id> --exit-status`). If a suite fails there, run that suite here, fix the cause and push again.

Which suites: the comment at the top of each says what it covers, so `grep -l "server/forward.mjs" test/suites/*.mjs` or `head -3 test/suites/<name>.mjs` finds them. The usual ones:

| Changed | Run |
|---|---|
| `server/core`, the queue, held messages | core queue turns |
| `server/daemon.mjs`, `server/daemon/` | daemon delivery, and the part's own: peers, workplace, leftrunning, background, handover |
| the engine contract, the fake engine | engines conformance features |
| `server/engines/claude` | claude-session claude-feed claude-sidebar conformance |
| `server/engines/codex` | see [codex.md](codex.md) |
| updates, releases | update update2 update3 handover sharedhome |
| connections (`client/connections.mjs`) | connections delivery update |
| usage, prices | usage usage-engines usagesync prices |
| Auto Host, forward mode, Slack | autohost, forward, slack |
| the feed, how replies are drawn | feed render cards layout |
| sidebar, status dots, status line | sidebar states statusline archive |
| the composer, commands, dialogs | input commands quote btw |
| settings, plugins, ports, files | settings mcp, plugins, ports, files |
| `test/lib.mjs`, `test/run.mjs` | three or four suites that use the helper; CI does the rest |

A git worktree has no `node_modules`: copy the three first, or every suite with a browser crashes on `playwright-core` (`for d in client server test; do cp -cR $d/node_modules <worktree>/$d/; done`; `cp -R` on Linux).

### Writing a test

#### Keep it cheap to run

- Add checks to the suite that covers the area. A new suite costs a daemon, a client and a browser: make one only for an area of its own, with a first comment that names what it covers and the source file.
- Use the smallest set-up that shows the thing: a plain function call, then a daemon alone (`tempDaemon`), then a page (`startSuite`). What the page does for every engine goes on the fake engine (`onFakes`).
- Aim for under 10 s a suite. Look at the `[t s]` stamps of its log: a gap of over a second between two checks needs a reason.
- It must run by itself, at once, on a fresh checkout after `npm install`: nothing to set up by hand, no order between suites.

#### Never wait for time to pass: wait for the thing itself

- Wait with `until`, `expectSoon`, a locator's `waitFor`, or a process's exit. No `wait(1000)` in the hope that something is done by then.
- A delay of the product (a hold, a retry, a heartbeat, an idle check) goes through `later(name, ms, fn)` or `every(name, ms, fn)` in `server/shared.mjs`, and the suite runs it at once: `fire(name)` in the daemon, `fireClient(port, name)` in the client. A time that is compared goes through `clock()`, moved with `moveClock(ms)`. Outside the tests these are the plain timers and `Date.now()`. Don't add an environment variable that only makes a delay shorter.
- A turn that must stay busy waits at a gate (`{ gate: 'name' }`), never `{ sleep: 5000 }`: the suite lets it go with `openGate(name)` (fake Claude) or `fire(name)` (fake engine).
- Timers and animations of the page: Playwright's `page.clock`, `getAnimations()` + `finish()`, or reduced motion.
- To show that something does *not* happen, make a later thing happen on the same path, then check that the first never came. Only where nothing like that exists: a wait of 300 ms at most, with a comment that says why.

#### Make it robust: it passes on a machine ten times slower, with other suites beside it

- Start listening before the action that causes the event.
- Before you act, wait until what you act on is ready. The suite's own event stream can be ahead of the page, and a response that has arrived may not have been read by the page yet: wait for what the page shows or keeps.
- Read things that belong together in one `evaluate`; the page can be redrawn between two.
- A readiness check must be false while the thing isn't there: no pid file, pid 0 (`kill(0, 0)` always succeeds), an empty list.
- Check order ("not before it fired, then right after"), not how many milliseconds something took. Timeouts are only for failing: be generous (10 s), it costs nothing when the check passes.
- A page whose clock is paused draws no frames: ask it from the suite, with `until(() => page.evaluate(…))`.
- Share nothing: `PORT`, `IRO_DIR` and `workDir()` from `test/lib.mjs`; never a fixed port, the real `~/.claude` or `~/.iro-coding`, or the network. Stop processes by pid, never `pkill` by a pattern that can match the user's.
- CI is Linux: scripts must run in `dash`, and code with a branch per platform needs both read.

#### Before it goes in

- See a new check fail without the change it is for.
- Run a new or changed suite three times in a row, and once on slow cores (macOS: `taskpolicy -b node test/run.mjs <name>`).
- A suite that is reported flaky (passed on retry) is broken: find the race and fix it. A longer timeout, another retry or a weaker check is not a fix.
- Don't delete or weaken a check to make a suite pass or run faster. If one looks redundant, say what else covers it and ask.

## Working in the repository

- Do what was asked and nothing more. Propose anything else first.
- Several sessions can share one checkout and its git index. Commit only your own changes, hunk by hunk, and leave what others haven't committed alone.
- Larger work goes in a git worktree. Once verified, merge it into `main` right away and remove the worktree and its branch. Ignored files in it go with it: move out what should be kept.
- When the work is finished, commit and push. Look at `git log origin/main..HEAD` first, and follow the CI run afterwards.
- Never experiment on the client, daemon or sessions the user is using. Start a throwaway instance with its own `IRO_DIR`, on a short path (a socket's path has a length limit).
- At the end, say exactly what it takes for the change to show: restart the client, reload the page, update the server.
