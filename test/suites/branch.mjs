// Branching and rewinding a conversation (/branch, a turn's "Branch from here" and "Rewind to here"): which
// point the CLI goes on from (the fake answers "what is the codeword" from the conversation it was resumed
// with, so a wrong point shows), files left as they are, and the bookkeeping around it: a
// branch keeps the original's settings and leaves it untouched; a rewind point outlives a detach.
import { PORT, check, until, startClient, openPage, eventStream, transcript, hold, workDir, endSuite } from '../lib.mjs';
import fs from 'node:fs';
import path from 'node:path';

const WORK = workDir('work-branch');
const RW = workDir('work-rewind', { 'a.txt': 'one\n' });
const A_TXT = path.join(RW, 'a.txt');
const aTxt = () => fs.readFileSync(A_TXT, 'utf8').trim();
const rewinds = () => { try { return JSON.parse(fs.readFileSync(path.join(process.env.IRO_DIR, 'engines', 'claude', 'rewinds.json'), 'utf8')); } catch { return {}; } };

const { client, token, cmd } = await startClient(PORT);
const T = eventStream(PORT, token, cmd);
const { of, results, assistants, claudeId, ask } = T;
// The messages: sent here, or read from the conversation it was opened from ({ text, turn }).
const userTexts = (sid) => of(sid).filter((e) => e.kind === 'user_text' || (e.kind === 'ev' && e.ev.type === 'item' && e.ev.kind === 'user')).map((e) => (e.kind === 'ev' ? { seq: e.seq, text: e.ev.text, turn: e.ev.turn } : e));
// The turn that answers a message (going back is by turn).
const turnOf = (sid, u) => u?.turn || of(sid).find((e) => e.kind === 'ev' && e.ev.type === 'turn.start' && e.of === u?.uuid)?.ev.turn;
// What the page shows: a `rewound` event drops the events from the rewound message on.
const shown = (sid) => { const ev = []; for (const e of of(sid)) { if (e.kind === 'rewound') { const k = ev.findIndex((x) => x.seq >= e.from); if (k >= 0) ev.length = k; } ev.push(e); } return ev; };
const ASK = 'What is the codeword now?';
await until(() => T.up, 15000, 'transport up');

// ---- branch ----
const A = (await cmd({ type: 'new', cwd: WORK, text: 'Remember the codeword PELICAN. Reply with just: ok', mode: 'default' })).data.sid;
await cmd({ type: 'rename', sid: A, title: 'original' });
await until(() => results(A).length >= 1, 10000, 'turn 1');
const at = assistants(A).pop()?.ev.turn;
check(!!at, 'an answer names its turn');
await ask(A, 'The codeword is now HERON instead. Reply with just: ok');
const by = await cmd({ type: 'setAccess', sid: A, access: { mode: 'bypassPermissions' } });
check(by.error == null, `bypass permissions can be switched on${by.error ? ': ' + by.error : ''}`);
await cmd({ type: 'setAccess', sid: A, access: { mode: 'acceptEdits' } });
await cmd({ type: 'choose', sid: A, effort: 'low' });
const modelA = of(A).filter((e) => e.kind === 'stats').pop()?.model;

// from the first turn
const b = await cmd({ type: 'branch', sid: A, at, nonce: 'b1' });
const B = b.data?.sid;
check(!!B, `branch from a turn${b.error ? ': ' + b.error : ''}`);
const made = of(B)[0]?.choice || {};
check(userTexts(B).length === 1, 'the branch shows the conversation up to that turn');
const fromB = await ask(B, ASK);
check(fromB === 'PELICAN', `the branch continues from that point (${fromB})`);
const modelB = of(B).filter((e) => e.kind === 'stats').pop()?.model;
check(!!modelA && modelB === modelA && made.effort === 'low' && made.access?.mode === 'acceptEdits',
  `the branch keeps the original's model, effort and mode (${modelB} ${made.effort} ${made.access?.mode}; the original: ${modelA} low acceptEdits)`);
check(claudeId(B) && claudeId(B) !== claudeId(A), 'the branch is a session of its own');

// /branch: the whole conversation
const C = (await cmd({ type: 'branch', sid: A, title: 'whole', nonce: 'c1' })).data?.sid;
check(of(C)[0]?.title === 'whole', 'a /branch name becomes its title');
const fromC = await ask(C, ASK);
check(fromC === 'HERON', `/branch copies the whole conversation (${fromC})`);

// a branch rewound before anything was sent in it: still a copy of the original, up to the answer before
const E = (await cmd({ type: 'branch', sid: A, nonce: 'e1' })).data?.sid;
await cmd({ type: 'rewind', sid: E, turn: turnOf(E, userTexts(E).find((e) => /HERON/.test(e.text))) });
const fromE = await ask(E, ASK);
check(fromE === 'PELICAN', `a branch rewound before its first message keeps the conversation before that point (${fromE})`);

// the original is untouched
check(!transcript(claudeId(A)).includes(ASK), 'nothing asked in a branch reaches the original');
const fromA = await ask(A, ASK);
check(fromA === 'HERON', `the original carries on (${fromA})`);

// ---- rewind (the terminal's Esc Esc) ----
const R = (await cmd({ type: 'new', cwd: RW, text: 'Remember the codeword PELICAN. Reply with just: ok', mode: 'default' })).data.sid;
await until(() => results(R).length >= 1, 10000, 'turn 1');
await ask(R, 'Change "one" to "two" in a.txt. Also, the codeword is now HERON. Then reply with just: done');
check(aTxt() === 'two', 'the edit happened');
const u2 = userTexts(R)[1];
check(!!turnOf(R, u2), 'a message names the turn that answers it');
const rw = await cmd({ type: 'rewind', sid: R, turn: turnOf(R, u2) });
check(rw.error == null, `that message's turn is rewound${rw.error ? ': ' + rw.error : ''}`);
check(aTxt() === 'two', 'the files stay as they are: a rewind is of the conversation');
check(userTexts(R).length === 2 && shown(R).filter((e) => e.kind === 'user_text').length === 1, 'the page drops the rewound turn');
const said = await ask(R, ASK);
check(said === 'PELICAN', `the conversation goes on from before it (${said})`);

// rewound, then detached before anything new is sent: a reattach must still start at the rewind point
await ask(R, 'The codeword is now OSPREY. Reply with just: ok');
const u4 = userTexts(R).pop();
// two rewinds at once (a double click, a second tab): one goes through, the other is turned away instead of
// restarting the CLI a second time and leaving the first new one running unseen
const both = await Promise.all([cmd({ type: 'rewind', sid: R, turn: turnOf(R, u4) }), cmd({ type: 'rewind', sid: R, turn: turnOf(R, u4) })]);
check(both.filter((r) => r.error == null).length === 1 && both.some((r) => /try again|no longer in the conversation/.test(r.error || '')), `two rewinds at once: one goes through (${JSON.stringify(both.map((r) => r.error || 'ok'))})`);
const cid = claudeId(R);
check(!!rewinds()[cid], 'the rewind point is remembered until the next message');
await cmd({ type: 'close', sid: R });
await until(() => T.closed(R), 10000, 'detached');
const R2 = (await cmd({ type: 'resume', engine: 'claude', nativeSessionId: cid, cwd: RW, title: 'reattached' })).data.sid;
check(!userTexts(R2).some((e) => /OSPREY/.test(e.text)), 'the reattached conversation does not show the rewound turn');
const after = await ask(R2, ASK);
check(after === 'PELICAN', `a reattach starts at the rewind point (${after})`);
check(!rewinds()[cid], 'forgotten once the conversation goes on');

// ---- the page: each question's ⋯ menu ----
const { browser, page, errors } = await openPage(PORT);
await page.locator('.sess-title', { hasText: /^original$/ }).click();
await page.locator('.turn').first().waitFor({ timeout: 10000 });
check(await page.locator('.turn-q .turn-more').count() === await page.locator('.turn').count(), 'each question has a ⋯ menu');
await page.locator('.turn-q').last().hover();
check(await page.locator('.turn-q .turn-more').last().isVisible(), 'it shows on hover');
const n = await page.locator('.sess').count();
await page.locator('.turn-q').first().hover();
await page.locator('.turn-q .turn-more').first().click();
check(await page.locator('.ctx-menu .ctx-item', { hasText: 'Rewind to here' }).count() === 1, 'the menu offers Rewind to here');
// Branch from here: a stand-in shows at once (checked elsewhere, with a slow server); then the server's branch takes its place
await page.locator('.ctx-menu .ctx-item', { hasText: 'Branch from here' }).click();
await page.waitForFunction((k) => document.querySelectorAll('.sess').length > k && !document.querySelector('.pending-note') && document.querySelector('.turn-q .turn-more'), n, { timeout: 15000 }).catch(() => {});
check(await page.locator('.sess').count() === n + 1 && /branched/.test(await page.locator('#feed').textContent()) && await page.locator('.turn').count() === 1,
  'Branch from here opens the branch, with the conversation up to that turn');

// Rewind to here (held): the turn goes, its message comes back into the input
await page.locator('.sess-title', { hasText: /^reattached$/ }).click();
await page.locator('.turn').first().waitFor({ timeout: 10000 });
const nq = await page.locator('.turn').count();
const lastQ = (await page.locator('.turn-q-text').last().textContent()).trim();
await page.locator('.turn-q').last().hover();
await page.locator('.turn-q .turn-more').last().click();
await hold(page, page.locator('.ctx-menu .ctx-item', { hasText: 'Rewind to here' }));
await page.waitForFunction((k) => document.querySelectorAll('.turn').length < k, nq, { timeout: 15000 }).catch(() => {});
check(await page.locator('.turn').count() === nq - 1 && (await page.$eval('#input', (e) => e.value)).trim() === lastQ, 'after the hold: the turn is gone, its message is back in the input');
check(/rewound/.test(await page.locator('#feed').textContent()), 'a divider marks the rewind');

await endSuite({ browser, client, errors });
