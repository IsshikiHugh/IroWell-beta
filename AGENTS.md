# IroWell

**Before changing anything, read [docs/development.md](docs/development.md)**: the rules for the architecture, engines, interface, security, testing and commits. It is the only copy; new rules go there, not here.

The ones broken most easily:

- Run only the test suites your change affects, never the whole tier (CI does that). No real-model tests without the user's permission.
- Shared code and the page name no engine. Every difference between engines is in `server/engines/contract.mjs`.
- Commit only your own changes: other sessions may be working in this checkout.
- No personal paths, host names or secrets in tracked files.
