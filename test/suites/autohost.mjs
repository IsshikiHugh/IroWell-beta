// Auto Host (server/autohost.mjs): a session (the host) hosts another (the target) for the user. On a daemon of its own,
// with the fake engine (autohost.engine.mjs) and a stand-in Slack: the host's tool is called as its tools' process calls it
// (sessionTool); what the host is told comes as its reports. Then the page: the line in place of the input, the list.
import { PORT, check, until, workDir, tempDaemon, onFakes, startSuite, addFolder, endSuite, wait, cleanEnv, daemonAsk, fire, moveClock } from '../lib.mjs';
import { fakeSlack } from '../fakeslack.mjs';

onFakes();
const ME = 'U0USER0001', APP = 'xapp-1-A0TEST-1234567890-abcdef', BOT = 'xoxb-1234567890-abcdefghij';
// (a sleep and a quiet while: long, so neither comes by itself; the suite runs them out at once, below)
const ENV = { IRO_HOLD_MS: '0', IRO_AUTOHOST_SLEEP_MS: '60000', IRO_AUTOHOST_IDLE_MS: '60000', IRO_AUTOHOST_TICK_MS: '400', IRO_AUTOHOST_NOTIFY_MS: '1' };

async function daemonOnly() {
  const slack = await fakeSlack();
  const { ask, evs, close, dir } = await tempDaemon({ ...ENV, IRO_TEST_SLACK_API: slack.api }, 'iro-host-');
  // What waits IDLE_MS is due at once: the daemon's clock moved on by that much (server/shared.mjs clock), and its tick run.
  const idle = async () => { await moveClock(Number(ENV.IRO_AUTOHOST_IDLE_MS), dir); await fire('autohostTick', dir); };
  try {
    await ask({ type: 'slackSet', appToken: APP, botToken: BOT, userId: ME });
    const of = (sid) => evs.filter((e) => e.sid === sid);
    const ends = (sid) => of(sid).filter((e) => e.kind === 'ev' && !e.past && e.ev.type === 'turn.end');
    const said = (sid) => of(sid).filter((e) => e.kind === 'ev' && e.ev.type === 'item' && e.ev.kind === 'text' && e.ev.phase === 'end').map((e) => e.ev.text);
    const reports = (sid) => of(sid).filter((e) => e.kind === 'notify' && e.from === 'Auto Host');
    const open = async (cwd, text) => {
      const { data } = await ask({ type: 'new', engine: 'fake-a', cwd, text });
      await until(() => ends(data.sid).length, 10000, `${text}: answered`);
      return { sid: data.sid, cid: of(data.sid).find((e) => e.nativeSessionId)?.nativeSessionId };
    };
    const tool = (sid, args) => ask({ type: 'sessionTool', sid, tool: 'auto_host', args });
    const T = await open(workDir('host-target'), 'Reply with just: target ready');
    const L = await open(workDir('host-host', { 'notes.txt': 'notes\n' }), 'Reply with just: host ready'); // (notes.txt: what the host reads, in its folder)
    const U = await open(workDir('host-other'), 'Reply with just: other ready');
    const T8 = T.cid.slice(0, 8);

    // ---- hosting begins only once the user has named the target in the host ----
    const unnamed = await tool(L.sid, { action: 'host', session: T8, brief: 'Get it done' });
    check(/has not named that session here/.test(unnamed.error || ''), `a session the user has not named is not hosted (${unnamed.error})`);
    await ask({ type: 'send', sid: L.sid, text: `Host ${T8} until it says done` });
    await until(() => ends(L.sid).length >= 2, 10000, 'the host answers the user');
    const hosted = await tool(L.sid, { action: 'host', session: T8, brief: 'Get it to say done 42; check its output.' });
    const st = (await ask({ type: 'autoHostState' })).data;
    check(/^You host session /.test(hosted.data?.text || '') && st.hosts.length === 1 && st.hosts[0].host.sid === L.sid && st.hosts[0].target.sid === T.sid && st.hosts[0].phase === 'hosting',
      `named, it is hosted (${hosted.error || hosted.data?.text.split('\n')[0]}; ${JSON.stringify(st)})`);
    const look = await ask({ type: 'sessionTool', sid: L.sid, tool: 'read_session', args: { session: T8 } });
    check(/target ready/.test(look.data?.text || ''), `the host reads its target, in another folder, with nobody to allow it (${look.error || ''})`);
    const twice = await tool(U.sid, { action: 'host', session: T8, brief: 'x' });
    check(/hosted already|has not named/.test(twice.error || ''), `nobody else hosts it meanwhile (${twice.error})`);

    // ---- the page may not write to either; who sent a message is the daemon's to say ----
    const toHost = await ask({ type: 'send', sid: L.sid, text: 'hello' }), toTarget = await ask({ type: 'send', sid: T.sid, text: 'hello' });
    check(/hosts session .*hold its pause button to stop/.test(toHost.error || '') && /hosts this session/.test(toTarget.error || ''), `a page's message to the host or the target is refused (${toHost.error} / ${toTarget.error})`);
    await ask({ type: 'send', sid: U.sid, text: 'Reply with just: as slack', via: 'slack' });
    await until(() => ends(U.sid).length >= 2, 10000, 'the other session answers');
    check(!of(U.sid).find((e) => e.kind === 'user_text' && e.text === 'Reply with just: as slack')?.via, 'a page can\'t say a message came from elsewhere');
    const other = await ask({ type: 'sessionTool', sid: U.sid, tool: 'send_to_session', args: { session: T8, text: 'hi' } });
    const fwd = await ask({ type: 'forwardStart', sid: T.sid });
    check(/hosted by session/.test(other.error || '') && /Auto Host/.test(fwd.error || ''), `nor does another session, nor forward mode (${other.error} / ${fwd.error})`);

    // ---- the host writes to the target; each of its turns is reported to the host ----
    const r0 = reports(L.sid).length;
    const sent = await tool(L.sid, { action: 'send', text: 'Reply with just: done 42' });
    await until(() => reports(L.sid).length > r0, 10000, 'the host is told the target\'s turn ended');
    const msg = of(T.sid).find((e) => e.kind === 'user_text' && e.text === 'Reply with just: done 42');
    const rep = reports(L.sid).at(-1);
    check(/^Sent/.test(sent.data?.text || '') && msg?.via === 'autohost', `its message reaches the target as Auto Host's (${sent.error || ''} ${JSON.stringify(msg)?.slice(0, 120)})`);
    check(/Its turn ended/.test(rep.body) && /```text\ndone 42\n```/.test(rep.body) && /Now \(IroWell's view[^\n]*\n`{3,}text\nSession .*: idle/.test(rep.body) && /nothing runs in the background/.test(rep.body),
      `the report says how the turn ended, what it said (quoted as data) and what it does now (${rep.body.slice(0, 400)})`);

    // ---- its question: answered by the host ----
    let r1 = reports(L.sid).length;
    await tool(L.sid, { action: 'send', text: 'Ask me' });
    await until(() => reports(L.sid).length > r1, 10000, 'the host is told of the question');
    const qrep = reports(L.sid).at(-1).body, rid = /asks a question \(request ([^)]+)\)/.exec(qrep)?.[1];
    check(!!rid && /\[colour\] Which colour\?/.test(qrep) && /\[blue\] Blue — Like the sea/.test(qrep), `the question, with its ids, goes to the host (${qrep.slice(0, 300)})`);
    const answered = await tool(L.sid, { action: 'answer', request: rid, answers: { colour: 'blue' } });
    await until(() => said(T.sid).includes('You chose blue.'), 10000, 'the target goes on with the answer');
    check(answered.data?.text === 'Answered.', 'the host answers it');

    // ---- permissions: the host judges; it allows what only reads, leaves the rest to the user (told on Slack), or denies ----
    const permOf = (from) => reports(L.sid).slice(from).map((n) => n.body).find((t) => /asks for a permission \(request/.test(t));
    r1 = reports(L.sid).length;
    await tool(L.sid, { action: 'send', text: 'Ask before ls -la' });
    await until(() => permOf(r1), 10000, 'the host is asked');
    let prep = permOf(r1), prid = /permission \(request ([^)]+)\)/.exec(prep)?.[1];
    check(!!prid && /If it only reads, allow it/.test(prep) && /ls -la/.test(prep), `a permission goes to the host to judge (${prep.slice(0, 300)})`);
    const bare = await tool(L.sid, { action: 'answer', request: prid, answers: {} });
    check(/takes allow/.test(bare.error || ''), `a permission takes allow, user or deny (${bare.error})`);
    r1 = reports(L.sid).length;
    const allowedIt = await tool(L.sid, { action: 'answer', request: prid, allow: true });
    await until(() => said(T.sid).includes('That was all.'), 10000, 'what the host allows goes on');
    const allowed = of(T.sid).findLast((e) => e.kind === 'ev' && e.ev.type === 'ask.done');
    check(allowedIt.data?.text === 'Allowed.' && allowed?.ev.choice === 'yes', `the host allows it once (${allowedIt.error || ''} ${JSON.stringify(allowed?.ev)})`);
    await until(() => reports(L.sid).length > r1, 10000, 'that turn is reported');
    let posts = slack.posts().length;
    r1 = reports(L.sid).length;
    await tool(L.sid, { action: 'send', text: 'Ask before rm -rf build' });
    await until(() => permOf(r1), 10000, 'the host is asked again');
    prid = /permission \(request ([^)]+)\)/.exec(permOf(r1))?.[1];
    const left = await tool(L.sid, { action: 'answer', request: prid, user: true });
    let post = slack.posts().slice(posts).find((p) => /waits for you/.test(p.text));
    check(/^Left to the user/.test(left.data?.text || '') && /rm -rf build/.test(post?.text || ''), `one it leaves to the user is told on Slack (${left.error || left.data?.text}; ${post?.text})`);
    await wait(300);
    check(!of(T.sid).some((e) => e.kind === 'ev' && e.ev.type === 'ask.done' && e.ev.id === prid), 'and waits for them');
    await ask({ type: 'answer', sid: T.sid, rid: prid, choice: 'no', reason: 'not this' });
    await until(() => said(T.sid).includes('Then: not this'), 10000, 'the user answers it');
    posts = slack.posts().length;
    r1 = reports(L.sid).length;
    await tool(L.sid, { action: 'send', text: 'Ask before make' });
    await until(() => permOf(r1), 10000, 'the host is asked a third time');
    prid = /permission \(request ([^)]+)\)/.exec(permOf(r1))?.[1];
    check(!slack.posts().slice(posts).some((p) => /waits for you/.test(p.text)), 'one the host has just been asked about stays with it');
    await idle();
    await until(() => slack.posts().slice(posts).some((p) => /waits for you/.test(p.text) && /make/.test(p.text)), 10000, 'one it leaves unjudged goes to the user');
    check(true, 'a permission the host leaves unjudged goes to the user after a while');
    await tool(L.sid, { action: 'answer', request: prid, deny: true, reason: 'not now' });
    await until(() => said(T.sid).includes('Then: not now'), 10000, 'the host may still deny it, and the target hears why');

    // ---- a sleep: reported after a while, and stopped; not when it does more than sleep ----
    r1 = reports(L.sid).length;
    await tool(L.sid, { action: 'send', text: 'Sleep 20000' });
    await until(async () => await fire('autohostSleep', dir) === 1, 10000, 'it sleeps'); // (and has slept SLEEP_MS: the timer run now)
    await until(() => reports(L.sid).slice(r1).some((n) => /sleeping for/.test(n.body)), 10000, 'the host is told it sleeps');
    const stopped = await tool(L.sid, { action: 'stop_sleep' });
    await until(() => ends(T.sid).at(-1)?.ev.how === 'interrupted', 5000, 'the sleep is stopped');
    check(/^Stopped/.test(stopped.data?.text || ''), `a turn that only sleeps is stopped (${stopped.error || stopped.data?.text})`);
    await tool(L.sid, { action: 'send', text: 'Sleep then build 20000' });
    await until(() => of(T.sid).some((e) => e.kind === 'ev' && e.ev.type === 'item' && e.ev.command === 'sleep 600 && make'), 5000, 'it sleeps, then builds');
    const notStopped = await tool(L.sid, { action: 'stop_sleep' });
    check(/not only sleeping/.test(notStopped.error || ''), `one that does more than sleep is not (${notStopped.error?.split('\n')[0]})`);
    await ask({ type: 'interrupt', sid: T.sid }); // (the user's Stop still works)
    await until(() => ends(T.sid).at(-1)?.ev.how === 'interrupted', 5000, 'the user stops it');

    // ---- the host's own question is declined, its own read allowed ----
    await tool(L.sid, { action: 'send', text: 'Reply with just: QUESTION-FOR-HOST' });
    await until(() => said(L.sid).some((t) => /^skipped: The user is away/.test(t)), 15000, 'the host\'s question is declined');
    await tool(L.sid, { action: 'send', text: 'Reply with just: HOST-READS' });
    await until(() => said(L.sid).includes('Read it.'), 15000, 'the host\'s read is allowed');
    check(true, 'the host\'s own question is declined with why, its read allowed');

    // ---- quiet, with nothing running: told once ----
    r1 = reports(L.sid).length;
    await idle();
    await until(() => reports(L.sid).slice(r1).some((n) => /has been quiet/.test(n.body)), 15000, 'the host is told the target is quiet');
    check(true, 'a target quiet with nothing running is reported');

    // ---- its messages show as the host's in its history too ----
    const past = (await ask({ type: 'transcript', engine: 'fake-a', nativeSessionId: T.cid })).data || [];
    const users = past.filter((x) => x.ev.type === 'item' && x.ev.kind === 'user');
    check(users.find((x) => x.ev.text === 'Reply with just: done 42')?.ev.via === 'autohost' && !users.find((x) => x.ev.text === 'Reply with just: target ready')?.ev.via,
      `read again, the host's messages are its own, the user's the user's (${users.map((x) => `${x.ev.text.slice(0, 20)}:${x.ev.via || '-'}`).join(', ')})`);

    // ---- paused: the user writes to the target, the host acts on nothing; resumed, it is told what was said meanwhile ----
    await until(() => of(L.sid).findLast((e) => e.kind === 'state')?.state === 'idle' && of(T.sid).findLast((e) => e.kind === 'state')?.state === 'idle', 10000, 'both wait');
    await tool(L.sid, { action: 'send', text: 'Work for 60000' }); // (until fire('fakeWait') ends it)
    await until(() => of(T.sid).findLast((e) => e.kind === 'state')?.state === 'running', 3000, 'the target works');
    await tool(L.sid, { action: 'send', text: 'Reply with just: too late' });
    await until(() => of(T.sid).findLast((e) => e.kind === 'queue')?.items.length === 1, 3000, 'the host\'s next message is queued');
    r1 = reports(L.sid).length;
    const paused = (await ask({ type: 'autoHostPause', sid: L.sid })).data;
    check(paused?.pause && paused.hosts[0]?.phase === 'paused' && paused.hosts[0].pausedAt > 0 && paused.hosts[0].target.sid === T.sid, `paused, the target is still the host's (${JSON.stringify(paused)})`);
    await until(() => !of(T.sid).findLast((e) => e.kind === 'queue')?.items.length, 3000, 'the host\'s queued message is taken back');
    const early = await tool(L.sid, { action: 'send', text: 'Reply with just: not now' }), looked = await tool(L.sid, { action: 'status' });
    check(/has paused hosting/.test(early.error || '') && /paused by the user/.test(looked.data?.text || ''), `the host may look, not act (${early.error} / ${looked.error || looked.data?.text.split('\n')[0]})`);
    const stillHost = await ask({ type: 'send', sid: L.sid, text: 'hello' }), stillFwd = await ask({ type: 'forwardStart', sid: T.sid });
    check(/hosts session/.test(stillHost.error || '') && /Auto Host/.test(stillFwd.error || ''), `the host still takes no messages, nor may the target be forwarded (${stillHost.error} / ${stillFwd.error})`);
    await fire('fakeWait', dir);
    const own = await ask({ type: 'send', sid: T.sid, text: 'Reply with just: my own words' });
    await until(() => said(T.sid).includes('my own words'), 10000, 'the user writes to the target');
    check(!own.error && !of(T.sid).find((e) => e.kind === 'user_text' && e.text === 'Reply with just: my own words')?.via, `as the user (${own.error || ''})`);
    await ask({ type: 'send', sid: T.sid, text: 'Ask me' }); // (left for the host)
    await until(() => of(T.sid).findLast((e) => e.kind === 'state')?.state === 'waiting', 10000, 'the target asks');
    await idle();
    check(reports(L.sid).length === r1, 'the host is told nothing meanwhile');
    const resumed = (await ask({ type: 'autoHostResume', sid: L.sid })).data;
    await until(() => reports(L.sid).length > r1, 10000, 'resumed, the host is told');
    const sync = reports(L.sid)[r1].body;
    check(resumed?.hosts[0]?.phase === 'hosting' && !resumed.hosts[0].pausedAt && /has resumed it/.test(sync) && /USER: Reply with just: my own words\n+ASSISTANT: my own words/.test(sync) && /taken back: “Reply with just: too late”/.test(sync) && !/HOST-READS/.test(sync),
      `first what was said there meanwhile, that alone, and what was taken back (${sync.slice(0, 900)})`);
    const askedAgain = () => reports(L.sid).slice(r1).map((n) => /asks a question \(request ([^)]+)\)/.exec(n.body)?.[1]).find(Boolean);
    await until(askedAgain, 10000, 'then what the target asks');
    check(!(await tool(L.sid, { action: 'answer', request: askedAgain(), answers: { colour: 'red' } })).error, 'which is the host\'s to answer again');
    r1 = reports(L.sid).length;
    await until(() => reports(L.sid).slice(r1).some((n) => /Its turn ended/.test(n.body)) && said(T.sid).includes('You chose red.'), 10000, 'and it is woken as before');
    check(!said(T.sid).includes('too late'), 'what was taken back never went');

    // ---- stopped while the target works and the host waits: hosting ends at once; the target finishes its turn; the
    // host's queued message is taken back; then the handover ----
    await tool(L.sid, { action: 'send', text: 'Work for 60000' }); // (until fire('fakeWait') ends it)
    await until(() => of(T.sid).at(-1) && evs.some((e) => e.sid === T.sid && e.kind === 'state' && e.state === 'running'), 3000, 'the target works');
    await tool(L.sid, { action: 'send', text: 'Reply with just: never sent' });
    await until(() => of(T.sid).findLast((e) => e.kind === 'queue')?.items.some((q) => q.text === 'Reply with just: never sent' && q.via === 'autohost'), 3000, 'it is queued, as the host\'s');
    await until(() => of(L.sid).findLast((e) => e.kind === 'state')?.state === 'idle', 10000, 'the host waits');
    const stopping = (await ask({ type: 'autoHostStop', sid: L.sid })).data;
    check(stopping && !stopping.hosts.length && of(T.sid).findLast((e) => e.kind === 'state')?.state === 'running', `held × while the host waits: hosting ends at once, the target still working (${JSON.stringify(stopping)})`);
    await until(() => !of(T.sid).findLast((e) => e.kind === 'queue')?.items.length, 3000, 'the queued message is taken back');
    await fire('fakeWait', dir);
    await until(() => said(T.sid).includes('Finished.'), 10000, 'the target finishes its turn');
    await wait(300);
    check(ends(T.sid).at(-1)?.ev.how === 'done' && !said(T.sid).includes('never sent'), `the target was not cut off, and the queued message never went (${ends(T.sid).at(-1)?.ev.how})`);
    await until(() => reports(L.sid).some((n) => /^Hosting of .* ended/.test(n.title)), 10000, 'the host is told to write the handover');
    const hand = reports(L.sid).find((n) => /^Hosting of .* ended/.test(n.title)).body;
    check(/the user stopped it/.test(hand) && /taken back: “Reply with just: never sent”/.test(hand) && /newest first/.test(hand) && /You sent: Reply with just: done 42/.test(hand) && /:::log/.test(hand),
      `the handover report: why, what was taken back, the record newest first, how to write it (${hand.slice(0, 300)})`);
    await until(() => ends(L.sid).length && ends(L.sid).at(-1).seq > of(L.sid).find((e) => e.kind === 'notify' && /^Hosting of/.test(e.title)).seq, 10000, 'the host writes it');
    const after = await ask({ type: 'send', sid: L.sid, text: 'Reply with just: and now?' });
    check(!after.error, `then the user writes to it again (${after.error || ''})`);
    const again = await tool(L.sid, { action: 'host', session: T8, brief: 'again' });
    check(/has not named that session here/.test(again.error || ''), `hosting again needs the user's word again (${again.error})`);

    // ---- stopped while the target waits for an answer: it is the user's now, and hosting ends at once ----
    await ask({ type: 'send', sid: L.sid, text: `Host ${T8} once more` });
    await until(() => { const u = of(L.sid).findLast((e) => e.kind === 'user_text' && e.text === `Host ${T8} once more`); return u && ends(L.sid).at(-1)?.seq > u.seq; }, 10000, 'the host answers the user again'); // (as below)
    check(!(await tool(L.sid, { action: 'host', session: T8, brief: 'Once more' })).error, 'named again, it is hosted again');
    r1 = reports(L.sid).length;
    await tool(L.sid, { action: 'send', text: 'Ask me' });
    await until(() => reports(L.sid).length > r1, 10000, 'the host is told of the question');
    let posted = slack.posts().length;
    await idle();
    await until(() => reports(L.sid).slice(r1).some((n) => /still waits for your answer/.test(n.body)), 10000, 'the host is reminded of it');
    check(!slack.posts().slice(posted).some((p) => /left it unanswered/.test(p.text)), 'reminded, it is still the host\'s');
    await idle();
    await until(() => slack.posts().slice(posted).some((p) => /left it unanswered/.test(p.text) && /Which colour/.test(p.text)), 10000, 'left unanswered, it goes to the user');
    check(true, 'a question the host leaves unanswered is reminded once, then goes to the user');
    await ask({ type: 'autoHostStop', sid: L.sid });
    const waiting = of(T.sid).findLast((e) => e.kind === 'ev' && e.ev.type === 'ask');
    await until(async () => !(await ask({ type: 'autoHostState' })).data.hosts.length, 3000, 'hosting ends at once');
    const mine = await ask({ type: 'answer', sid: T.sid, rid: waiting.ev.id, answers: { colour: ['red'] } });
    await until(() => said(T.sid).includes('You chose red.'), 5000, 'the user answers it');
    check(!mine.error, `the question left waiting is the user's (${mine.error || ''})`);

    // ---- stopped while the host's turn runs: that turn ends first (what it sends goes), then hosting ends ----
    await ask({ type: 'send', sid: L.sid, text: `Host ${T8} a third time` });
    // (that message's own end: the handover's turn may still be running, the message queued behind it)
    await until(() => { const u = of(L.sid).findLast((e) => e.kind === 'user_text' && e.text === `Host ${T8} a third time`); return u && ends(L.sid).at(-1)?.seq > u.seq; }, 10000, 'the host answers the user a third time');
    check(!(await tool(L.sid, { action: 'host', session: T8, brief: 'A third time' })).error, 'hosted a third time');
    await tool(L.sid, { action: 'send', text: 'Reply with just: HOST-SLOW' });
    await until(() => said(L.sid).at(-1) === 'Looking.', 10000, 'the host\'s turn runs');
    const hands = () => of(L.sid).filter((e) => e.kind === 'notify' && /^Hosting of/.test(e.title)), h0 = hands().length;
    await tool(L.sid, { action: 'send', text: 'Work for 60000' }); // (until fire('fakeWait') ends it)
    const slow = (await ask({ type: 'autoHostStop', sid: L.sid })).data;
    check(slow?.hosts[0]?.phase === 'stopping', `held × while the host's turn runs: hosting ends once it ends (${JSON.stringify(slow)})`);
    const late = await tool(L.sid, { action: 'status' }), lateSend = await tool(L.sid, { action: 'send', text: 'Reply with just: sent while ending' });
    check(/ending once your turn ends/.test(late.data?.text || '') && /queued/.test(lateSend.data?.text || ''), `meanwhile the host still acts (${late.error || late.data?.text.split('\n')[0]} / ${lateSend.error || lateSend.data?.text})`);
    await fire('hostSlow', dir); // (the host's turn goes on to its end)
    await until(async () => !(await ask({ type: 'autoHostState' })).data.hosts.length, 10000, 'hosting ends');
    const lookedAt = of(L.sid).find((e) => e.kind === 'ev' && e.ev.type === 'item' && e.ev.kind === 'text' && e.ev.phase === 'end' && e.ev.text === 'Looked.')?.seq;
    await until(() => hands().length > h0, 10000, 'the handover comes');
    check(lookedAt && hands().at(-1).seq > lookedAt && !ends(L.sid).some((e) => e.ev.how === 'interrupted'), 'the host\'s turn was not cut off, and the handover came after it');
    await fire('fakeWait', dir); // (and the target's work to its end)
    await until(() => said(T.sid).includes('sent while ending'), 10000, 'what it sent in that turn goes');
    check(!/taken back/.test(hands().at(-1).body), 'and is not taken back');

  } finally { await close(); slack.close?.(); }
}

// ---- the page: the line in place of the input, the list ----
async function page() {
  const { page, client, browser, errors, cmd } = await startSuite(PORT, { env: cleanEnv(ENV) });
  const daemon = (c) => daemonAsk(process.env.IRO_DIR, c, 10000);
  const cidOf = async (sid) => (await daemon({ type: 'stats', sid }))?.data?.nativeSessionId || '';
  try {
    const host = workDir('host-page'), work = workDir('host-page-work');
    await addFolder(page, host);
    await addFolder(page, work);
    const make = async (cwd, text) => { const r = await cmd({ type: 'new', engine: 'fake-a', cwd, text }); return r.data.sid; };
    const T = await make(work, 'Reply with just: target ready');
    await until(async () => (await page.locator(`.sess[data-sid="${T}"]`).count()) > 0, 10000, 'the target is listed');
    await until(async () => (await cidOf(T)).length > 8, 10000, 'the target has its id');
    const T8 = (await cidOf(T)).slice(0, 8);
    const L = await make(host, `Host ${T8} please`);
    await until(async () => (await page.locator(`.sess[data-sid="${L}"]`).count()) > 0, 10000, 'the host is listed');
    await until(async () => (await cidOf(L)).length > 8, 10000, 'the host has its id');
    const r = await daemon({ type: 'sessionTool', sid: L, tool: 'auto_host', args: { action: 'host', session: T8, brief: 'x' } });
    check(!r.error, `hosted (${r.error || ''})`);
    // the target sits under the host, the arrow under its robot (the box of its line holds half the stroke, 0.7px, to the left)
    await until(async () => (await page.locator(`.sess[data-sid="${L}"] + .sess.child[data-sid="${T}"]`).count()) === 1, 5000, 'the target is nested under the host');
    const robot = await page.locator(`.sess[data-sid="${L}"] .host-robot`).boundingBox(), arrow = await page.locator(`.sess[data-sid="${T}"] .host-arrow path`).boundingBox();
    check(robot && arrow && Math.abs((robot.x + robot.width / 2) - (arrow.x + 0.7)) < 0.3, `the arrow comes down from the robot (${JSON.stringify(robot)} / ${JSON.stringify(arrow)})`);
    await page.locator(`.sess[data-sid="${L}"]`).click();
    await until(async () => /^Hosting session [0-9a-f]{8} · running for 0m$/.test(await page.locator('#hostbar .hostbar-text').textContent()), 5000, 'the host shows the hosting line');
    check(await page.locator('#composer .row').isHidden(), 'in place of the input');
    await page.screenshot({ path: `${process.env.IRO_TEST_OUT}/autohost-host.png` });
    await page.locator(`.sess[data-sid="${T}"]`).click();
    const L8 = (await cidOf(L)).slice(0, 8);
    await until(async () => (await page.locator('#hostbar').textContent()).trim() === `Hosted by session ${L8}`, 5000, 'the target shows who hosts it');
    await page.screenshot({ path: `${process.env.IRO_TEST_OUT}/autohost-target.png` });
    await page.locator('#hostbar .hostbar-link').click();
    await until(async () => (await page.locator(`.sess.active[data-sid="${L}"]`).count()) === 1, 5000, 'its link opens the host');
    // its button: a press pauses (the target has its input back, still under the host) and resumes; let go before the ring is
    // full it does nothing; held, hosting ends
    const x = page.locator('#hostbar .hostbar-stop'), phase = async () => (await daemon({ type: 'autoHostState' })).data.hosts[0]?.phase;
    check((await x.getAttribute('data-sign')) === 'pause', 'it shows a pause');
    await x.click();
    await until(async () => /· paused for 0m$/.test(await page.locator('#hostbar .hostbar-text').textContent()) && (await x.getAttribute('data-sign')) === 'play', 5000, 'pressed, it pauses, and offers to go on');
    check(await page.locator('#composer .row').isHidden(), 'the host still takes no messages');
    await until(() => x.evaluate((el) => getComputedStyle(el.querySelector('.hb-play')).opacity === '1' && getComputedStyle(el.querySelector('.hb-pause')).opacity === '0'), 5000, 'its sign is a play');
    await page.screenshot({ path: `${process.env.IRO_TEST_OUT}/autohost-paused.png` });
    await page.locator(`.sess[data-sid="${T}"]`).click();
    await until(async () => (await page.locator('#hostbar').isHidden()) && (await page.locator('#composer .row').isVisible()), 5000, 'the target has its input back');
    check((await page.locator(`.sess[data-sid="${L}"] + .sess.child[data-sid="${T}"]`).count()) === 1, 'still under the host');
    await page.locator('#input').fill('Reply with just: from me');
    await page.locator('#send').click();
    await until(async () => (await page.locator('#feed').textContent()).includes('from me'), 10000, 'the user writes to it');
    await page.locator(`.sess[data-sid="${L}"]`).click();
    await x.focus();
    await page.keyboard.press('Enter');
    await until(async () => (await phase()) === 'hosting' && (await x.getAttribute('data-sign')) === 'pause', 5000, 'pressed again (by Enter), it goes on');
    const box = await x.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await until(() => x.evaluate((el) => getComputedStyle(el.querySelector('.hb-stop')).opacity === '1' && getComputedStyle(el.querySelector('.hb-pause')).opacity === '0' && getComputedStyle(el.querySelector('.hold-ring-svg circle')).opacity === '1'), 5000, 'held, it turns into a ×, and the ring fills');
    await page.screenshot({ path: `${process.env.IRO_TEST_OUT}/autohost-held.png` });
    await page.mouse.up();
    await wait(300); // (nothing follows such a press: no later thing to wait for)
    check((await phase()) === 'hosting', 'let go before the ring is full, it does nothing');
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await until(async () => !(await daemon({ type: 'autoHostState' })).data.hosts.length, 10000, 'hosting ends'); // (let go once it has)
    await page.mouse.up();
    await until(async () => (await page.locator('#composer .row').isVisible()) && (await page.locator('#hostbar').isHidden()), 5000, 'the input is back');
    check((await page.locator(`.sess[data-sid="${L}"] .host-robot`).count()) === 0 && (await page.locator('.sess.child').count()) === 0, 'and the list is as before');
  } finally { await endSuite({ browser, client, errors }); }
}

await daemonOnly();
await page();
