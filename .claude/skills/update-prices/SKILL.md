---
name: update-prices
description: Check IroWell's API price tables (what the Usage page's "cost" is priced by: Claude's and OpenAI's) against the official pricing pages and update them, so that past totals are repriced only where the new price really applied. Use when the user asks to update/check the price tables or the cost figures, when a new Claude or OpenAI model comes out, or when Anthropic or OpenAI changes its prices.
---

# Update the price tables

The Usage page's cost is each answer in an engine's own records priced at its maker's official API rates,
whoever served it. Every engine's table has the same format, explained at the top of `server/pricing.mjs`:

- Claude: `PRICE_ROWS` in `server/engines/claude/prices.mjs`
- Codex (OpenAI): `PRICE_ROWS` in `server/engines/codex/prices.mjs`

A model a table lacks is not left at $0 meanwhile: each daemon reads the maker's page for it and keeps the row it
finds in `<engine home>/prices-learned.json` (`server/prices-learn.mjs`, with the `parsePage` of each `prices.mjs`).
That is a stopgap: a row put in the table here takes over, and the learned one is dropped. If those learned files name
models, or the Usage page says "No price for …", add those models here. If a `parsePage` no longer reads the page
(its daemon logs "has no prices that read"), mend it with the table.

Each daemon prices its own machine's answers again whenever it starts, by the time of each answer, and the
client replaces the totals it keeps for a machine when that machine's table changes (`prices` in
`costDump`). So whatever a table says for a past moment becomes the past cost: get the dates right.

## 1. Read the official prices

Claude: fetch `https://platform.claude.com/docs/en/about-claude/pricing.md` (the .md form is plain text).
For every model take base input, cache hits, the 5-minute and 1-hour cache writes, output, and the
long-prompt prices (Claude Haiku 5.5 has a second set over 100,000 tokens). Check the rule the table's
comment states: fast mode = 2 × every price (`modes` in `prices.mjs`; compare the fast mode table with the
base prices).

OpenAI: fetch `https://developers.openai.com/api/docs/pricing?latest-pricing=standard&latest-pricing-expanded=true`
(Standard tier). For every model Codex runs take input, cached input, cache write, output. Check the rules
the table's comment states: a prompt over 272k tokens costs 2 × the input prices and 1.5 × the output (the
`long()` helper), and which models have such a long-context price at all.

If a rule no longer holds, say so to the user before changing anything.

## 2. Compare and decide, row by row

For each difference, decide which case it is, and tell the user which you chose and why:

| Case | What to do | Effect on past totals |
|---|---|---|
| The table was wrong (a price that never was the official one) | Fix the row where it stands | All past work repriced |
| A model the table doesn't cover yet (a new model) | Add a row with no `since`, above any broader pattern that would match its id first | All its past work priced |
| Anthropic or OpenAI changed a price, and the page, release notes or announcement says from when | Add a new row above the old one, with `since` = that moment (ISO, UTC) | Work from then on repriced; earlier keeps the old price |
| Anthropic or OpenAI changed a price and the date is unknown | Same, with `since` = now (ISO, UTC) | Only work from now on |

Never edit an old price in place for a real price change: the old row is what prices the work before it.
An old row can be deleted once the row that replaced it has been in effect for more than 35 days (the
history keeps 35 days). Rows are tried top to bottom, the first match that is in effect wins, so a
specific id (`sonnet-5-5`) goes above a broader one (`sonnet-5`). Patterns are regular expressions on the
model id (`claude-opus-5-5`, …); OpenAI's rows take one id each (`id('gpt-6.2-sol')`, which also covers its dated ids).

Then update the date in "checked …" in the comment above the table you changed.

## 3. Check it

- `node --check server/engines/claude/prices.mjs` and the same for `server/engines/codex/prices.mjs`
- Recompute this machine's last days with the new table and compare by model with the old one (the
  engines' `spendRows(~/.claude/projects, { from })` and `codexRows(~/.codex, log)({ from })`, imported from
  a copy of the old tree and from the checkout), so the user sees what changes and by how much.
- Run the test suite (`node test/run.mjs quick`, and `node test/run.mjs usagesync usage-engines`). If the quick suite's
  expected cost changes because a fixture's model price changed, update the fixture's comment and numbers
  to the official prices, not to whatever the code now prints.
- Other sessions may test the same checkout at the same time (fixed ports): check `ps` for a running
  `test/run.mjs` first.

## 4. Tell the user

- each change, its case and `since`, and what it does to their past totals (in dollars)
- that totals change once each machine's daemon runs the new code (the UI's update for each server; this
  machine's daemon restarts from the checkout the same way), and that a half hour whose transcripts are
  gone keeps its old total
- if `client/` changed too: the client has to be restarted and the page reloaded
- don't commit or push unless asked
