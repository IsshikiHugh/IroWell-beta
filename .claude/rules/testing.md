# Testing

`test/suites/*` run on stand-ins for Claude and Codex: no model, no login, no network. `test/real/*` and `test/remote.mjs` use the real Claude.

## While developing: only what the change needs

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
| `server/engines/codex` | see docs/codex.md |
| updates, releases, connections | update update2 update3 handover sharedhome |
| usage, prices | usage usage-engines usagesync prices |
| Auto Host, forward mode, Slack | autohost, forward, slack |
| the feed, how replies are drawn | feed render cards layout |
| sidebar, status dots, status line | sidebar states statusline archive |
| the composer, commands, dialogs | input commands quote btw |
| settings, plugins, ports, files | settings mcp, plugins, ports, files |
| `test/lib.mjs`, `test/run.mjs` | three or four suites that use the helper; CI does the rest |

A git worktree has no `node_modules`: copy the three first, or every suite with a browser crashes on `playwright-core` (`for d in client server test; do cp -cR $d/node_modules <worktree>/$d/; done`; `cp -R` on Linux).

## Writing a test

**Keep it cheap to run**

- Add checks to the suite that covers the area. A new suite costs a daemon, a client and a browser: make one only for an area of its own, with a first comment that names what it covers and the source file.
- Use the smallest set-up that shows the thing: a plain function call, then a daemon alone (`tempDaemon`), then a page (`startSuite`). What the page does for every engine goes on the fake engine (`onFakes`).
- Aim for under 10 s a suite. Look at the `[t s]` stamps of its log: a gap of over a second between two checks needs a reason.
- It must run by itself, at once, on a fresh checkout after `npm install`: nothing to set up by hand, no order between suites.

**Never wait for time to pass**: wait for the thing itself

- Wait with `until`, `expectSoon`, a locator's `waitFor`, or a process's exit. No `wait(1000)` in the hope that something is done by then.
- A delay of the product (a hold, a retry, a heartbeat, an idle check) goes through `later(name, ms, fn)` or `every(name, ms, fn)` in `server/shared.mjs`, and the suite runs it at once: `fire(name)` in the daemon, `fireClient(port, name)` in the client. A time that is compared goes through `clock()`, moved with `moveClock(ms)`. Outside the tests these are the plain timers and `Date.now()`. Don't add an environment variable that only makes a delay shorter.
- A turn that must stay busy waits at a gate (`{ gate: 'name' }`), never `{ sleep: 5000 }`: the suite lets it go with `openGate(name)` (fake Claude) or `fire(name)` (fake engine).
- Timers and animations of the page: Playwright's `page.clock`, `getAnimations()` + `finish()`, or reduced motion.
- To show that something does *not* happen, make a later thing happen on the same path, then check that the first never came. Only where nothing like that exists: a wait of 300 ms at most, with a comment that says why.

**Make it robust**: it passes on a machine ten times slower, with other suites beside it

- Start listening before the action that causes the event.
- Before you act, wait until what you act on is ready. The suite's own event stream can be ahead of the page, and a response that has arrived may not have been read by the page yet: wait for what the page shows or keeps.
- Read things that belong together in one `evaluate`; the page can be redrawn between two.
- A readiness check must be false while the thing isn't there: no pid file, pid 0 (`kill(0, 0)` always succeeds), an empty list.
- Check order ("not before it fired, then right after"), not how many milliseconds something took. Timeouts are only for failing: be generous (10 s), it costs nothing when the check passes.
- A page whose clock is paused draws no frames: ask it from the suite, with `until(() => page.evaluate(…))`.
- Share nothing: `PORT`, `IRO_DIR` and `workDir()` from `test/lib.mjs`; never a fixed port, the real `~/.claude` or `~/.iro-coding`, or the network. Stop processes by pid, never `pkill` by a pattern that can match the user's.
- CI is Linux: scripts must run in `dash`, and code with a branch per platform needs both read.

**Before it goes in**

- See a new check fail without the change it is for.
- Run a new or changed suite three times in a row, and once on slow cores (macOS: `taskpolicy -b node test/run.mjs <name>`).
- A suite that is reported flaky (passed on retry) is broken: find the race and fix it. A longer timeout, another retry or a weaker check is not a fix.
- Don't delete or weaken a check to make a suite pass or run faster. If one looks redundant, say what else covers it and ask.
