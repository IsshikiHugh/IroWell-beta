// Protocol + browser + handover regression, using the pinned protocol peer; no model calls.
import {startSuite,startClient,eventStream,addFolder,check,until,finish,outDir,REPO,wait,onFail,daemonAsk,killDaemon,openFolderHistory,command,reloadPage,PORT} from '../lib.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {zstdCompressSync} from 'node:zlib';
import {CODE_FILES} from '../../server/shared.mjs';
const work=fs.realpathSync(outDir()), state=path.join(work,'native');fs.mkdirSync(state,{recursive:true});
process.env.IRO_TEST_CODEX_BIN=path.join(REPO,'test/fixtures/codex-app-server.mjs');
process.env.IRO_TEST_CODEX_STATE=state;
process.env.CODEX_HOME=path.join(work,'codex-home');
const rollouts=path.join(process.env.CODEX_HOME,'sessions');
fs.mkdirSync(rollouts,{recursive:true});
const usage={input_tokens:100000,cached_input_tokens:50000,output_tokens:10000,reasoning_output_tokens:8000,total_tokens:110000};
fs.writeFileSync(path.join(rollouts,'rollout-usage.jsonl'),[
 {type:'session_meta',payload:{model_provider:'openai'}},
 {type:'turn_context',payload:{model:'gpt-5.6-terra'}},
 {type:'event_msg',payload:{type:'token_count',info:{last_token_usage:usage,total_token_usage:usage,last_usage_includes_reasoning:false}}},
].map(row=>JSON.stringify({...row,timestamp:new Date().toISOString()})).join('\n'));
const earlier = Object.fromEntries(Object.entries(usage).map(([key, value]) => [key, value * 2]));
fs.appendFileSync(path.join(rollouts,'rollout-usage.jsonl'), '\n' + JSON.stringify({
 type:'event_msg',timestamp:new Date(Date.now()-10*86400e3).toISOString(),
 payload:{type:'token_count',info:{last_token_usage:earlier,total_token_usage:earlier}},
}));
const archived=path.join(process.env.CODEX_HOME,'archived_sessions');
fs.mkdirSync(archived);
const historicalTime=new Date(Date.now()-40*86400e3).toISOString();
const historicalRows=[
 {type:'session_meta',payload:{model_provider:'openai'}},
 {type:'turn_context',payload:{model:'gpt-5.6-terra'}},
 {type:'event_msg',payload:{type:'token_count',info:{last_token_usage:usage,total_token_usage:usage}}},
].map(row=>JSON.stringify({...row,timestamp:historicalTime})).join('\n');
fs.writeFileSync(path.join(archived,'rollout-historical.jsonl.zst'),zstdCompressSync(Buffer.from(historicalRows)));
let {client,cmd,token,browser,page,pageErrors}=await startSuite(PORT);
let T=eventStream(PORT,token);
const wire=()=>fs.readFileSync(path.join(state,'wire.jsonl'),'utf8').trim().split('\n').map(l=>JSON.parse(l));
const turns=sid=>T.of(sid).filter(e=>e.kind==='codex_turn');
const ask=async(type,args={})=>{const r=await cmd({type,engine:'codex',...args});if(r.error)throw Error(type+': '+r.error);return r.data;};
onFail(async(n)=>{await page.screenshot({path:path.join(work,`codex-fail-${n}.png`)});});
try {
 await addFolder(page,work);
 await page.click(`.folder[data-dir="${work}"] .folder-new`);
 const engines=page.getByRole('group',{name:'Session engine'});
 const usageProvider=page.getByRole('group',{name:'Usage provider'});
 await page.fill('#input','keep this draft');
 await engines.getByRole('button',{name:'Codex (GPT)'}).click();
 check(await engines.getByRole('button',{name:'Codex (GPT)'}).getAttribute('aria-pressed')==='true'
   &&await page.locator('#input').innerText()==='keep this draft','direct engine switch keeps the composer text');
 check(await page.locator('#usageBtn .uc-head > span').innerText()==='Claude usage','Usage stays on Claude after switching the draft to Codex');
 await page.click('#usageBtn');
 await usageProvider.getByRole('button',{name:'Codex'}).click();
 await page.locator('#sb-5h').getByText('25%',{exact:true}).waitFor();
 await page.click('#usageBack');
 await engines.getByRole('button',{name:'Claude Code'}).click();
 check(await page.locator('#usageBtn .uc-head > span').innerText()==='Codex usage','Usage stays pinned to Codex after switching the draft back to Claude');
 await page.fill('#input','');
 // The provider: the tabs at the top of the model panel (Anthropic: Claude, OpenAI: Codex).
 await page.click('#modelBtn');await page.locator('.model-pop .mp-tabs button.active').waitFor();
 const tabs=await page.locator('.model-pop .mp-tabs button').evaluateAll(b=>b.map(x=>`${x.textContent}:${x.classList.contains('active')}:${x.disabled}`));
 check(tabs.join()==='Anthropic:true:false,OpenAI:false:false',`a new draft's model panel opens on its provider, with the other one to pick (${tabs})`);
 await page.locator('.model-pop .mp-tabs button[data-engine="codex"]').click();
 await page.locator('.model-pop .eff-slider').waitFor();
 check(await page.locator('.model-pop .mp-list .dd-item').count()===1&&await page.locator('.model-pop .mp-list .hover .dd-label').innerText()==='Fixture model','the model panel selects the configured model without a duplicate alias');
 await page.keyboard.press('Escape');
 check(await page.locator('#mode').isVisible()&&await page.locator('#codexMode').count()===0,'Esc leaves the draft on Claude');
 await page.click('#modelBtn');await page.locator('.model-pop .mp-tabs button[data-engine="codex"]').click();await page.locator('.model-pop .eff-slider').waitFor();
 await page.keyboard.press('Enter');
 await page.waitForFunction(()=>!document.querySelector('#codexModel').disabled);
 check(await page.locator('#mode').isHidden(),'Claude controls hidden for Codex draft');
 check(/Fixture model|fixture-model/.test(await page.locator('#modelBtn .mb-name').innerText())&&await page.locator('#modelBtn .dd-effort').isVisible(),'the status line groups Codex model and effort in one button');
 await cmd({type:'setSettings',defaults:{effort:'max'}});
 const settingsRequests=[];
 const recordSettings=req=>{if(req.url().endsWith('/cmd')&&req.postData())settingsRequests.push(JSON.parse(req.postData()));};
 page.on('request',recordSettings);
 await page.click('#settingsBtn');
 await page.locator('select[name="codex-effort"]').waitFor();
 check(await page.inputValue('select[name="codex-model"]')==='fixture-model'&&await page.inputValue('select[name="codex-effort"]')==='medium'&&await page.inputValue('select[name="codex-permissions"]')===':read-only','Codex Settings selects the effective native values');
 check(!settingsRequests.some(r=>r.type==='models'&&r.engine!=='codex'),'Codex Settings opens without loading Claude models');
 page.off('request',recordSettings);
 check((await page.locator('#settings-codex').innerText()).includes('user config'),'Settings displays the native configuration source');
 await page.locator('select[name="codex-effort"]').selectOption('high');
 await page.waitForFunction(()=>document.querySelector('#codexEffort').value==='high');
 await page.locator('select[name="codex-permissions"]').selectOption(':workspace');
 await page.waitForFunction(()=>document.querySelector('#codexPermissions').value===':workspace');
 const defaults=(await cmd({type:'getSettings'})).data;
 check(defaults.defaults.effort==='max'&&defaults.codexDefaults.effort==='high'&&defaults.codexDefaults.permissions===':workspace','Claude and Codex defaults are stored separately and reach untouched drafts');
 await page.locator('#settings-codex summary').filter({hasText:'Skills & MCP'}).click();
 await page.getByText('fixture-skill · user',{exact:true}).waitFor();
 check((await page.locator('#settings-codex').innerText()).includes('fixture-mcp · Connection status unavailable'),'native environment lists skills and reports unknown MCP status honestly');
 await page.screenshot({path:path.join(work,'codex-settings.png')});
 await page.locator('.modal-head button').click();
 // A draft's concrete effort selection survives later Settings changes.
 await page.selectOption('#codexEffort','medium');
 await cmd({type:'setSettings',engine:'codex',defaults:{effort:'high'}});
 check(await page.inputValue('#codexEffort')==='medium','explicit draft effort survives subsequent default changes');
 await page.selectOption('#codexEffort','high');
 await ask('authLogin',{device:true});
 check(!!(await cmd({type:'new',engine:'codex',cwd:work,text:'blocked during login'})).error,'account switching blocks new work until completed or cancelled');
 await ask('authCancel');
 await page.fill('#input','approve');await page.click('#send');
 await page.locator('.codex-approval .btns button').first().waitFor();
 const approvalSteps=page.locator('.steps').filter({has:page.locator('.codex-approval')});
 await approvalSteps.locator('.steps-head').click();
 check(await approvalSteps.getByRole('button',{name:'Allow once'}).isVisible(),'folding steps cannot hide a pending Codex approval');
 const A=T.events.find(e=>e.kind==='created'&&e.engine==='codex').sid;
 const native=T.of(A).find(e=>e.kind==='created').nativeSessionId;
 check(await engines.count()===0,'the direct engine switch only appears before the first message');
 check(wire().find(x=>x.method==='turn/start').params.collaborationMode.settings.reasoning_effort==='high'&&wire().find(x=>x.method==='thread/start').params.permissions===':workspace','Codex settings reach the native thread and turn');
 await cmd({type:'setSettings',engine:'codex',defaults:{effort:null,permissions:null,approvalsReviewer:null}});
 check(await page.inputValue('#codexEffort')==='high','changing defaults leaves existing Codex sessions unchanged');
 check(native && native!=='tree-id','branch identity uses thread.id');
 await openFolderHistory(page,work);
 await page.locator('.hlist').getByText('No past sessions in this folder.').waitFor();
 await page.keyboard.press('Escape');
 check(await page.locator('#modelBtn .dd-effort').innerText()==='high','the shared model button shows the active effort');
 await page.locator('#sb-5h').getByText('25%', { exact: true }).waitFor();
 check((await page.locator('#sb-5h').innerText()).includes('5-hour window') && await page.locator('#sb-7d').isHidden(), 'sidebar shows the Codex limit and omits the missing secondary window');
 await page.click('#modelBtn');await page.locator('.model-pop .mp-tabs button.active').waitFor();
 const fixed=await page.locator('.model-pop .mp-tabs button').evaluateAll(b=>b.map(x=>`${x.dataset.engine}:${x.classList.contains('active')}:${x.disabled}`));
 check(fixed.join()==='claude:false:true,codex:true:false',`a started session stays with its provider: the other tab is off (${fixed})`);
 check(await page.locator('#railtabs [data-tab="btw"]').isVisible(),'a Codex session has the btw tab');
 await page.keyboard.press('Escape');
 const modeButton=page.locator('#codexMode + .dd-btn');
 check(await modeButton.innerText()==='Execute','the status line shows the current work mode');
 await modeButton.click();
 await page.locator('.dd-menu .dd-item').filter({hasText:'Plan'}).click();
 await page.waitForFunction(()=>document.querySelector('#codexMode').value==='plan'&&document.querySelector('#codexMode + .dd-btn').innerText==='Plan');
 check((await ask('stats',{sid:A})).mode==='plan','selecting Plan in the status line updates the session');
 await cmd({type:'setMode',sid:A,engine:'codex',mode:'default'});
 // IroWell's own layer is the same as Claude's: the UI prompt and IroWell's skills.
 const started=wire().find(x=>x.method==='thread/start').params;
 check(started.developerInstructions.includes('Keep native instructions.')&&started.developerInstructions.includes('# IroWell UI')&&started.developerInstructions.includes(':::reply'),'a Codex session gets the UI prompt Claude gets, after its own developer instructions');
 const codexFormat = started.developerInstructions.split('## Codex messages in IroWell\n')[1] || '';
 check(codexFormat.includes('In commentary, start progress updates with `:::log`')&&codexFormat.includes('In the final answer, start with `:::reply`')&&codexFormat.includes('`:::ask[1]`'),'Codex gets explicit format instructions for each kind of user-visible text');
 check(JSON.parse(fs.readFileSync(path.join(state,'extra-roots.json'),'utf8'))[0]===path.join(REPO,'skills'),'IroWell\'s skills are offered to Codex as an extra skills root');
 { // the progress list: the skill's script finds a Codex session by its thread id, and the rail shows the list
   const out=await new Promise((res)=>{const p=spawn(process.execPath,[path.join(REPO,'skills/progress/progress.mjs'),'add','Port the thin harness'],{env:{...process.env,CLAUDE_CODE_SESSION_ID:'',CODEX_THREAD_ID:native}});let o='';p.stdout.on('data',d=>o+=d);p.stderr.on('data',d=>o+=d);p.on('close',()=>res(o));});
   check(/Port the thin harness/.test(out),`the progress script works in a Codex session (${out.trim().split('\n')[0]})`);
   await page.locator('.pg-list').filter({hasText:'Port the thin harness'}).waitFor({timeout:5000}).catch(()=>{});
   check(await page.locator('.pg-list').filter({hasText:'Port the thin harness'}).isVisible(),'the rail shows a Codex session\'s progress list');
 }
 const approval=T.of(A).find(e=>e.kind==='codex_approval');
 await page.reload();await page.locator('.sess').filter({hasText:'approve'}).first().click();await page.locator('.codex-approval .btns button').first().waitFor();
 check(wire().filter(x=>x.method==='turn/start').length===1,'reload preserves approval without resending');
 await ask('send',{sid:A,text:'queued',messageId:'same'});await ask('send',{sid:A,text:'queued',messageId:'same'});
 check(wire().filter(x=>x.method==='turn/start').length===1,'busy duplicate message queues once');
 const results=await Promise.all([cmd({type:'approve',sid:A,rid:approval.rid,result:{decision:'accept'}}),cmd({type:'approve',sid:A,rid:approval.rid,result:{decision:'accept'}})]);
 check(results.filter(r=>!r.error).length===1,'only the first approval answer succeeds');
 await until(()=>turns(A).length===2,5000,'queue completes');
 await page.waitForFunction(()=>document.querySelectorAll('.turn-foot').length===2);
 await approvalSteps.locator('.steps-head').click();
 check(await approvalSteps.locator('.steps-list').isVisible(),'a resolved Codex approval no longer prevents toggling steps');
 check((await page.locator('.codex-item').allTextContents()).filter(x=>x.trim()==='Answer: approve').length===1,'completed snapshot replaces deltas');
 check(await page.locator('.codex-turn-diff table.diff').count()===2,'native diffs use the shared line-numbered diff renderer');
 check(await page.locator('.codex-item .tool .tool-head').count()>0,'Codex commands use the shared tool cards');
 await page.click('#usageBtn');
 await page.locator('#usageView .tok-day path.k-in').first().waitFor();
 check(await page.locator('#usageBody .usage-page > :first-child').evaluate(el=>el.classList.contains('stat-row')),
   'Codex Usage starts with the usage tiles like Claude, without a text row');
 const usageHistory=await ask('codexTokenUsage');
 check(Math.abs(usageHistory.cost[0][1]-0.23)<1e-9
   &&usageHistory.cost[0][0]<Date.now()-30*86400e3
   &&Math.abs(usageHistory.periods[1].usd-0.69)<1e-9,'Codex reads older compressed rollouts without adding them to the 30-day total');
 check(await page.locator('#usageTitle').innerText()==='Codex Usage Analysis'
   &&await page.getByRole('heading',{name:'Weekly tokens'}).isVisible()
   &&await page.getByRole('heading',{name:'Daily peek'}).isVisible(),'Codex opens Usage Analysis with the shared token and cost charts');
 check(await page.locator('#usageView .week-foot-l').innerText()==='cost\nactive'
   &&await page.locator('#usageView .week-sum').filter({hasText:'$0.23'}).count()===1
   &&await page.locator('#usageView .week-tot-sum').getByText('$0.23',{exact:true}).isVisible()
   &&await page.locator('#usageView .stat-v').filter({hasText:'25%'}).isVisible(),'Codex shows live limits, daily and weekly USD totals, and active time');
 const relative = page.locator('#usageView .chart-sec').filter({has:page.getByRole('heading',{name:'Relative cost'})});
 const hoverToday = async length => {
   const hit = relative.locator('.hit');
   await hit.waitFor();
   const box = await hit.boundingBox();
   await page.mouse.move(box.x + box.width * (1 - 0.5 / length), box.y + box.height / 2);
   return relative.locator('.tip-v').innerText();
 };
 check(await hoverToday(7)==='100% of peak','Codex cost curve normalizes to the 7-day maximum');
 await relative.getByRole('button',{name:'30 days'}).click();
 check(await hoverToday(30)==='50% of peak','Codex cost curve rescales when an older, higher day comes into view');
 const cell = page.locator('#usageView .week-cell.b5').first();
 const row = Number(await cell.getAttribute('data-i')) % 48;
 await cell.hover();
 check((await page.locator('#usageView .week-read').innerText()).includes('$0.23'),'Codex heatmap shows the estimated USD for the half hour');
 await page.locator(`#usageView .week-bar[data-r="${row}"]`).hover();
 check((await page.locator('#usageView .week-read').innerText()).includes('$0.23'),'Codex heatmap shows the estimated USD for the hour band across the week');
 await page.getByRole('button',{name:'Month',exact:true}).click();
 check(await page.locator('#usageView .week-sec.month').isVisible(),'Codex Daily peek switches to the monthly cost grid');
 await page.locator('#usageView .week-cell.b5').first().hover();
 check(/\$\d+\.\d+.*· day \$\d+\.\d+/.test(await page.locator('#usageView .week-read').innerText()),'Codex monthly hover shows USD for the half hour and its day');
 await page.click('#usageBack');
 check(await page.locator('#usageView').isHidden(),'returning from Codex Usage reveals the conversation');
 await page.click('#usageBtn');await page.click('#usageAccount');await page.getByText('fixture@example.invalid',{exact:false}).waitFor();
 check((await page.locator('body').innerText()).includes('25% used'),'subscription limits from account endpoint');
 await page.keyboard.press('Escape');
 for(const [mode,auth] of [['env','Authentication: environment variable GATEWAY_API_KEY'],['key','Native Codex credential: API key'],['chatgpt','Native Codex credential: ChatGPT']]) {
   fs.writeFileSync(path.join(state,'provider-mode'),mode);
   await page.reload();await page.locator('.sess').filter({hasText:'approve'}).first().click();
   await page.click('#usageBtn');await page.click('#usageAccount');await page.getByText('Using custom model provider: custom · Fixture Gateway',{exact:true}).waitFor();
   check((await page.locator('body').innerText()).includes(auth)&&!(await page.locator('body').innerText()).includes('Not signed in'),'custom '+mode+' authentication is separate from provider status');
   await page.getByText('API endpoint: https://gateway.example.invalid/v1',{exact:true}).waitFor();
   const info=await ask('engineAccount',{cwd:work});
   check(info.provider.id==='custom'&&!JSON.stringify(info).includes('fixture-secret'),'custom provider exposes display fields without secrets');
   // (a provider of config.toml may run on the host's ChatGPT login, a local proxy say, though account/read names no account)
   const text=await page.locator('body').innerText(),quota=mode!=='key';
   check(!!info.limits===quota&&text.includes('25% used')===quota&&text.includes('managed by your provider')===!quota,`custom ${mode}: the ChatGPT login's limits show when Codex has them (${text.includes('25% used')})`);
   await page.keyboard.press('Escape');
 }
 fs.rmSync(path.join(state,'provider-mode'));
 await page.click('#usageBack');
 await page.click('#codexPermissions + .dd-btn');
 check(await page.locator('.dd-menu .dd-item').filter({hasText:/Default/}).count()===0&&await page.locator('.dd-menu .dd-item.sel').filter({hasText:'Auto · workspace'}).count()===1,'the permission menu selects the active profile without a Default row');
 check(await page.locator('.dd-menu .dd-item.disabled').filter({hasText:'Full access'}).count()===1,'policy-forbidden full access is disabled in the shared menu');
 await page.screenshot({path:path.join(work,'codex-permissions.png')});
 await page.locator('.dd-menu .dd-item').filter({hasText:'Auto-review · Approve for me'}).click();
 await until(()=>T.of(A).some(e=>e.kind==='meta'&&e.approvalsReviewer==='auto_review'),5000,'auto-review selection applied');
 const png={media_type:'image/png',data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a4WQAAAAASUVORK5CYII='};
 await ask('send',{sid:A,text:'third',messageId:'third',images:[png]});await until(()=>turns(A).length===3,5000,'third turn');
 const reviewed=wire().filter(x=>x.method==='turn/start').at(-1).params;
 check(reviewed.permissions===':workspace'&&reviewed.approvalsReviewer==='auto_review'&&reviewed.approvalPolicy==='on-request','auto-review keeps the workspace sandbox and delegates approvals to Codex');
 await page.locator('.codex-turn-diff .tool-head').last().click();
 await page.screenshot({path:path.join(work,'codex-conversation.png')});
 fs.writeFileSync(path.join(state,'manual-review-only'),'');
 check(!!(await cmd({type:'setPermissions',sid:A,permissions:':workspace',approvalsReviewer:'auto_review'})).error,'managed reviewer restriction is enforced');
 check(!!(await cmd({type:'setSettings',engine:'codex',defaults:{permissions:':workspace',approvalsReviewer:'auto_review'}})).error,'managed reviewer restriction also applies to new-session defaults');
 fs.rmSync(path.join(state,'manual-review-only'));
 await ask('setPermissions',{sid:A,permissions:':workspace'});
 check(await until(()=>page.locator('.thumbs img').evaluateAll(xs=>xs.some(x=>x.naturalWidth===1)),5000),'images use an execution-host file and render after native item delivery');
 const hist=await ask('transcript',{nativeSessionId:native});check(hist.turns.length===2 && hist.cursor,'history is paginated');
 const older=await ask('transcript',{nativeSessionId:native,cursor:hist.cursor});check(older.turns.length===1,'earlier history page');
 const fork=await ask('branch',{sid:A,at:turns(A)[0].turn.id,cwd:work});
 const forkNative=T.of(fork.sid).find(e=>e.kind==='created')?.nativeSessionId;
 check(forkNative!==native && (await ask('transcript',{nativeSessionId:forkNative})).turns.length===1,'fork stops at the selected completed turn');
 await ask('rewind',{sid:A,turnId:turns(A)[1].turn.id,confirmConversationOnly:true});
 check((await ask('transcript',{nativeSessionId:native})).turns.length===1,'conversation revert rebuilds history');
 let claude;
 if(fs.existsSync(path.join(REPO,'server/node_modules/@anthropic-ai/claude-agent-sdk/package.json'))) {
   claude=(await cmd({type:'new',engine:'claude',cwd:work,blank:true})).data?.sid;
   const models=await cmd({type:'models',sid:claude});
   check(Array.isArray(models.data)&&models.data.length>0,'Claude runtime answers alongside Codex without a model turn');
 }
 fs.writeFileSync(path.join(state,'background-'+forkNative),'');
 await ask('send',{sid:A,text:'approve',messageId:'upgrade'});
 await until(()=>T.state(A)==='waiting',5000,'upgrade approval');
 const oldApproval=T.of(A).filter(e=>e.kind==='codex_approval').at(-1);
 const pidBefore=wire().filter(x=>x.method==='turn/start'&&x.params.threadId===native).at(-1).pid;
 const upgrade=await cmd({type:'deploy'});check(!upgrade.error,'rolling deployment starts');
 await until(()=>T.downs>0&&T.up,20000,'new daemon connected');
 check(T.state(A)==='waiting','approval stays on old daemon during upgrade');
 if(claude) check(T.of(claude).some(e=>e.kind==='created'&&e.engine==='claude')&&!T.closed(claude),'Claude and Codex keep separate sessions through the same upgrade');
 check(!wire().some(x=>x.method==='thread/resume'&&x.params.threadId===forkNative),'managed background tasks hold the old runtime');
 fs.rmSync(path.join(state,'background-'+forkNative));
 await ask('approve',{sid:A,rid:oldApproval.rid,result:{decision:'accept'}});
 await until(()=>wire().some(x=>x.method==='thread/unsubscribe'&&x.params.threadId===native),5000,'handover begins');
 const queuedDuringMove=ask('send',{sid:A,text:'during migration',messageId:'migration'});
 await until(()=>wire().some(x=>x.method==='thread/resume'&&x.params.threadId===native&&x.pid!==pidBefore),20000,'idle conversation handed over');
 const w=wire(), unloaded=w.findIndex(x=>x.method==='unloaded'&&x.threadId===native&&x.pid===pidBefore), resumed=w.findIndex(x=>x.method==='thread/resume'&&x.params.threadId===native&&x.pid!==pidBefore);
 check(unloaded>=0&&resumed>unloaded,'old writer unloads before new writer resumes');
 check(resumed>=0&&w[resumed].params.developerInstructions===started.developerInstructions,'a resumed Codex session receives the same UI format instructions');
 await queuedDuringMove;
 await until(()=>T.state(A)==='idle',5000,'message sent during migration completes');
 check(wire().filter(x=>x.method==='turn/start'&&x.params.clientUserMessageId==='migration').length===1,'message during migration executes once');
 fs.writeFileSync(path.join(state,'block-unload'),'');
 const held=await cmd({type:'close',sid:A});
 check(!!held.error && T.state(A)!=='ended','unload timeout keeps the existing runtime attached');
 check(wire().filter(x=>x.method==='launched').every(x=>x.argv.join(' ').includes('-c thread_unload_delay_secs=0 app-server')),'IroWell\'s Codex unloads a thread as soon as no one is subscribed (not a minute later)');
 // What a Claude session's hooks tell it, a Codex one gets with its next turn; /compact, /context and a task's Stop.
 {const C=(await ask('new',{cwd:work,text:'notes'})).sid;await until(()=>T.state(C)==='idle',5000,'session for notes answers');
  const nat=T.of(C).find(e=>e.kind==='created').nativeSessionId, starts=()=>wire().filter(x=>x.method==='turn/start'&&x.params.threadId===nat);
  const script=(...args)=>new Promise((res)=>{const p=spawn(process.execPath,[path.join(REPO,'skills/progress/progress.mjs'),...args],{env:{...process.env,CLAUDE_CODE_SESSION_ID:'',CODEX_THREAD_ID:nat}});let o='';p.stdout.on('data',d=>o+=d);p.stderr.on('data',d=>o+=d);p.on('close',()=>res(o));});
  await script('add','First step');
  const edit=await cmd({type:'progressEdit',claudeSessionId:nat,op:'add',texts:['Added by the user']});if(edit.error)throw Error('progressEdit: '+edit.error);
  let n=turns(C).length;await ask('send',{sid:C,text:'go on',messageId:'notes-1'});await until(()=>turns(C).length>n,5000,'turn with notes');
  const note=starts().at(-1).params.additionalContext?.['irowell:progress'];
  check(note?.kind==='application'&&/Added by the user/.test(note.value),`the user's change to the progress list goes with their next message to Codex (${JSON.stringify(note)?.slice(0,80)})`);
  n=turns(C).length;await ask('send',{sid:C,text:'again',messageId:'notes-2'});await until(()=>turns(C).length>n,5000,'turn without notes');
  check(JSON.stringify(starts().at(-1).params.additionalContext)==='{}','and is said once: the next turn clears it');
  // IroWell's skill scripts: a thread started here has the `irowell` tool, and Codex asks IroWell to run one (no sandboxed command).
  check(wire().filter(x=>x.method==='thread/start').every(x=>x.params.dynamicTools?.[0]?.name==='irowell')&&wire().filter(x=>x.method==='thread/resume'||x.method==='thread/fork').every(x=>!('dynamicTools' in x.params)),
   'a Codex thread IroWell starts has the tool that runs IroWell\'s skill scripts (Codex keeps it through a resume)');
  const tool=async(args,id)=>{const n=turns(C).length;await ask('send',{sid:C,text:'tool '+JSON.stringify(args),messageId:id});await until(()=>turns(C).length>n,10000,'turn with a tool call');return wire().filter(x=>!x.method&&x.result?.contentItems).at(-1).result;};
  const ran=await tool({script:'progress',args:['add','From the tool']},'tool-1');
  check(ran.success===true&&/From the tool/.test(ran.contentItems[0].text)&&/From the tool/.test(await script()),`the tool runs the skill's script for its session, outside any sandbox (${ran.contentItems[0].text.slice(0,60)})`);
  const none=await tool({script:'../daemon',args:[]},'tool-2');
  check(none.success===false&&/No IroWell script/.test(none.contentItems[0].text),'only IroWell\'s own scripts, by name');
  // /btw: Codex answers from the conversation as it is (thread/sample), and the conversation gets no turn of it.
  const asides=()=>wire().filter(x=>x.method==='thread/sample'&&x.params.threadId===nat), done=bid=>T.msgs.filter(m=>m.type==='partial'&&m.op==='btw-done'&&m.bid===bid);
  const sentBefore=starts().length, side=await ask('btw',{sid:C,text:'What is this about?'});
  await until(()=>done(side.bid).length===1,5000,'the side answer');
  check(done(side.bid)[0].text==='Aside: What is this about?'&&asides()[0].params.allowInProgressTurn===true&&asides()[0].params.expectedTurnId===turns(C).at(-1).turn.id&&starts().length===sentBefore,
   `/btw in a Codex session: its model answers aside, with no turn in the conversation (${done(side.bid)[0].text||done(side.bid)[0].error})`);
  await ask('btw',{sid:C,text:'And then?',bid:side.bid});await until(()=>done(side.bid).length===2,5000,'the second side answer');
  const thread=(await ask('btwList',{sid:C})).find(t=>t.bid===side.bid);
  check(thread?.messages.map(m=>m.role).join()==='user,assistant,user,assistant'&&/Earlier in this side discussion:\nQ: What is this about\?\nA: Aside: What is this about\?/.test(asides()[1].params.prompt),'a follow-up goes with the side thread\'s earlier questions, and the thread is kept');
  const before=starts().length;n=turns(C).length;
  await ask('send',{sid:C,text:'/compact',messageId:'compact-1'});await until(()=>turns(C).length>n&&T.state(C)==='idle',5000,'compaction ends');
  check(wire().some(x=>x.method==='thread/compact/start'&&x.params.threadId===nat)&&starts().length===before,'/compact asks Codex to compact the conversation: no turn of the model\'s');
  check((await ask('commands',{sid:C})).some(c=>c.name==='compact'),'a Codex session lists /compact');
  const ctx=await ask('context',{sid:C});
  check(ctx.totalTokens===42000&&ctx.maxTokens===200000&&ctx.categories.map(k=>k.tokens).join()==='30000,10000,500,1500,158000',`/context: a Codex session's context window, as the panel draws a Claude one's (${ctx.categories.map(k=>k.tokens)})`);
  check(T.of(C).some(e=>e.kind==='stats'&&e.ctx?.used===42000&&e.ctx.max===200000),'the context meter follows Codex\'s token usage, turn by turn');
  const pushed=()=>T.msgs.filter(m=>m.type==='partial'&&m.sid===C&&m.op==='tasks').at(-1)?.tasks;
  fs.writeFileSync(path.join(state,'background-'+nat),'');
  n=turns(C).length;await ask('send',{sid:C,text:'left running',messageId:'notes-3'});await until(()=>turns(C).length>n&&pushed()?.length===1,5000,'the Tasks tab is told of the background terminal');
  check(pushed()[0].description==='fixture background process'&&pushed()[0].background,'a turn that leaves a terminal running shows it in the Tasks tab, without reopening the session');
  const tasks=(await ask('activity',{sid:C})).tasks;const stopped=await cmd({type:'stopTask',sid:C,taskId:tasks[0]?.id});
  await until(()=>pushed()?.length===0,5000,'the Tasks tab is told the terminal is gone');
  check(tasks.length===1&&!stopped.error&&!(await ask('activity',{sid:C})).tasks.length,`a Codex session's background terminal stops from the Tasks tab (${stopped.error||'ok'})`);
  // The grey next prompt: Codex's own prediction, when its version makes them (0.173 and 0.174 do not yet).
  check(!T.of(C).some(e=>e.kind==='suggest'),'no suggestion from a Codex without predictions');
  fs.writeFileSync(path.join(state,'prediction'),'');
  n=turns(C).length;await ask('send',{sid:C,text:'what next',messageId:'notes-4'});
  await until(()=>T.of(C).some(e=>e.kind==='suggest'),5000,'Codex\'s prediction').catch(()=>{});
  fs.rmSync(path.join(state,'prediction'));
  check(T.of(C).find(e=>e.kind==='suggest')?.text==='Run the tests'&&wire().some(x=>x.method==='thread/prediction/request'&&x.params.sourceTurnId===turns(C).at(-1).turn.id),'Codex\'s prediction of the next prompt shows as the input\'s suggestion');
  await cmd({type:'archive',sid:C});}
 // Archived (/clear): let go of at once, though Codex unloads an idle thread only about a minute later.
 {const B=(await ask('new',{cwd:work,text:'archive me'})).sid;await until(()=>T.state(B)==='idle',5000,'session to archive answers');
  const t0=Date.now(),r=await cmd({type:'archive',sid:B});
  check(!r.error&&Date.now()-t0<5000&&T.state(B)==='ended',`archiving does not wait for Codex to unload the thread (${r.error||Date.now()-t0+' ms'})`);}
 fs.rmSync(path.join(state,'block-unload'));
 {
   const active = () => page.locator('.sess.active').getAttribute('data-sid');
   const queue = () => page.locator('#queue .q-text').allTextContents();
   const working = () => page.locator('.sess.active .dot.st-busy').waitFor();
   const { sid } = await ask('new', { cwd: work, blank: true, title: 'Queued Codex commands', effort: 'high' });
   const row = page.locator(`.sess[data-sid="${sid}"]`);
   await row.click();
   await row.click({ button: 'right' });
   check(await page.getByRole('button', { name: 'Copy session ID' }).isVisible(), 'Codex rows offer the same session ID action');
   await page.keyboard.press('Escape');
   await ask('send', { sid, text: 'hold' });
   await working();
   await command(page, '/branch A queued branch');
   await until(async () => (await queue()).includes('/branch A queued branch'), 5000, 'the branch waits in the browser queue');
   await ask('send', { sid, text: 'Still belongs to the source' });
   await ask('interrupt', { sid });
   const branch = page.locator('.sess.active .sess-title', { hasText: 'A queued branch' });
   await branch.waitFor();
   const branchId = await active();
   await until(() => turns(sid).length === 2, 5000, 'the source receives its next queued message');
   check(await page.locator('.turn').count() === 1 && (await ask('status', { sid: branchId })).effort === 'high',
     'a queued Codex branch stops at the previous turn and inherits effort');
   await ask('archive', { sid: branchId });

   await row.click();
   await ask('send', { sid, text: 'hold' });
   await working();
   await command(page, '/clear');
   await until(async () => (await queue()).includes('/clear'), 5000, 'clear waits in the browser queue');
   await ask('send', { sid, text: 'New conversation after queued clear' });
   await page.fill('#input', 'Text already in the composer');
   check(await row.isVisible(), 'queuing clear leaves the running session open');
   await ask('interrupt', { sid });
   await row.waitFor({ state: 'hidden' });
   const nextId = await active();
   await until(() => turns(nextId).length === 1, 5000, 'the queued message completes in the new conversation');
   check(await page.locator('#title').textContent() === 'Queued Codex commands'
     && await page.$eval('#input', input => input.value) === 'Text already in the composer'
     && (await ask('status', { sid: nextId })).effort === 'high',
   'queued clear keeps the title, effort, and composer while moving the next message');

   await ask('send', { sid: nextId, text: 'hold' });
   await working();
   await command(page, '/detach');
   await until(async () => (await queue()).includes('/detach'), 5000, 'detach waits in the browser queue');
   await ask('send', { sid: nextId, text: 'Take back this queued message' });
   await ask('interrupt', { sid: nextId });
   await page.getByRole('button', { name: 'Reattach' }).first().waitFor();
   await page.waitForFunction(() => document.querySelector('#input').value.includes('Take back this queued message'));
   check(turns(nextId).length === 2 && await page.$eval('#input', input => input.value) === 'Take back this queued message',
     'queued detach returns unsent input and does not run it');
   await ask('archive', { sid: nextId });
 }
 {
   const source = await ask('new', { cwd: work, text: 'Conversation before clearing' });
   await until(() => turns(source.sid).length === 1 && T.state(source.sid) === 'idle', 5000, 'the conversation to clear');
   const title = 'A renamed Codex session';
   await ask('rename', { sid: source.sid, title });
   const row = page.locator(`.sess[data-sid="${source.sid}"]`);
   await row.getByText(title, { exact: true }).click();
   await command(page, '/clear');
   await page.locator('.draft-intro').waitFor();
   await row.waitFor({ state: 'hidden' });
   check(await page.locator('#title').textContent() === title && await page.locator('.turn').count() === 0,
     '/clear opens an empty Codex draft with the original title');

   await command(page, 'Different first message after clearing');
   const completed = page.locator('.turn-foot').getByText('Completed');
   await completed.waitFor();
   const newSid = await page.locator('.sess.active').getAttribute('data-sid');
   await until(() => T.of(newSid).some(e => e.kind === 'created'), 5000, 'the fresh Codex session');
   const next = T.of(newSid).find(e => e.kind === 'created');
   check(next.title === title && newSid !== source.sid && await page.locator('#title').textContent() === title,
     'the first message creates a separate Codex session with the original title');
   check(wire().some(x => x.method === 'thread/name/set' && x.params.threadId === next.nativeSessionId && x.params.name === title),
     'the fresh native Codex thread receives the original title');
   await reloadPage(page, title);
   await completed.waitFor();
   check(await page.locator('#title').textContent() === title && await page.locator('.turn').count() === 1,
     'the new Codex conversation and its title survive a reload');
   await ask('archive', { sid: newSid });
   const history = await ask('history', { cwd: work });
   check(history.data.find(entry => entry.nativeSessionId === next.nativeSessionId)?.title === title,
     'the new Codex conversation keeps the original title in History');
 }
 const before=turns(A).length;
 await ask('send',{sid:A,text:'after upgrade',messageId:'after-upgrade'});await until(()=>turns(A).length>before,5000,'same sid sends after upgrade');
 await ask('send',{sid:A,text:'stream-hold',messageId:'stream'});
 T.req.destroy();
 const exited=new Promise(r=>client.once('exit',r));client.kill('SIGTERM');await exited;
 ({client,cmd,token}=await startClient(PORT,{fresh:false}));T=eventStream(PORT,token);
 await until(()=>T.up,5000,'client reconnects to the running daemon');
 await page.reload();await page.locator('.sess').filter({hasText:'approve'}).first().click();
 check((await page.locator('.codex-item').filter({hasText:'Still working'}).innerText()).trim()==='Still working','client restart replays each mid-turn delta once');
 await ask('interrupt',{sid:A});
 await ask('send',{sid:A,text:'hold',messageId:'hold'});await ask('interrupt',{sid:A});
 await until(()=>turns(A).at(-1)?.turn.status==='interrupted',5000,'interrupt reaches terminal state');
 await ask('send',{sid:A,text:'approve',messageId:'crash-approval'});await until(()=>T.state(A)==='waiting',5000,'approval before crash');
 const stale=T.of(A).filter(e=>e.kind==='codex_approval').at(-1);
 const B=await ask('new',{cwd:work,text:'crash',nonce:'crasher'});
 await until(()=>T.state(A)==='ended',5000,'shared runtime crash ends affected sessions');
 const refused=await cmd({type:'approve',sid:A,rid:stale.rid,result:{decision:'accept'}});check(!!refused.error,'stale approval rejected after runtime crash');
 const sends=wire().filter(x=>x.method==='turn/start').length;
 const re=await ask('resume',{nativeSessionId:native,cwd:work});
 check(re.sid!==A && wire().filter(x=>x.method==='turn/start').length===sends,'recovery reads history without replaying input');
 for (const [text,result] of [['permissions',{permissions:{network:{enabled:true}},scope:'turn'}],['question',{answers:{color:{answers:['Blue']}}}],['form',{action:'accept',content:{name:'Test'}}],['child-approve',{decision:'accept'}]]) {
   await ask('send',{sid:re.sid,text,messageId:text});
   await until(()=>T.state(re.sid)==='waiting',5000,text+' request');
   const q=T.of(re.sid).filter(e=>e.kind==='codex_approval').at(-1);
   await ask('approve',{sid:re.sid,rid:q.rid,result});
   await until(()=>T.state(re.sid)==='idle',5000,text+' response');
 }
 check(wire().some(x=>x.result?.scope==='turn')&&wire().some(x=>x.result?.answers)&&wire().some(x=>x.result?.action==='accept'),'permissions, questions and MCP forms keep their distinct response shapes');
 await ask('send',{sid:re.sid,text:'unknown-request',messageId:'unknown'});
 await until(()=>T.state(re.sid)==='idle',5000,'unknown request rejected');
 check(wire().some(x=>x.error?.code===-32601),'unknown approval is never implicitly allowed');
 // Native skills: the same completion UI, plus exact path references through drafts and the queue.
 await page.click(`.folder[data-dir="${work}"] .folder-new`);
 await page.fill('#input','/skills');
 await page.locator('#popup .pop-main').filter({hasText:'/skills'}).waitFor();
 await page.press('#input','Enter');
 await page.waitForFunction(()=>document.querySelectorAll('#popup .pop-skill').length===2);
 check(!(await page.locator('#popup').innerText()).includes('disabled-skill'),'skill picker excludes disabled skills and distinguishes same-name paths');
 await page.screenshot({path:path.join(work,'codex-skills.png')});
 const beforeSkill=wire().filter(x=>x.method==='turn/start').length;
 await page.press('#input','ArrowDown');await page.press('#input','Enter');
 check(await page.evaluate(()=>document.querySelector('#input').value)==='$fixture-skill '&&wire().filter(x=>x.method==='turn/start').length===beforeSkill,'Enter selects a skill without sending');
 await page.locator('.sess-title').filter({hasText:/^approve$/}).first().click();
 await page.click(`.folder[data-dir="${work}"] .folder-new`);
 check(await page.evaluate(()=>document.querySelector('#input').value)==='$fixture-skill ','skill mention survives switching away from a draft');
 await page.press('#input','End');await page.keyboard.type('draft skill');await page.click('#send');
 await until(()=>wire().filter(x=>x.method==='turn/start').length>beforeSkill,5000,'skill draft sent');
 const skillTurn=wire().filter(x=>x.method==='turn/start').at(-1).params;
 const skillSid=T.events.find(e=>e.kind==='created'&&e.nativeSessionId===skillTurn.threadId).sid;
 const projectSkill={type:'skill',name:'fixture-skill',path:path.join(work,'.agents/skills/fixture/SKILL.md')};
 check(JSON.stringify(skillTurn.input[1])===JSON.stringify(projectSkill),'selected same-name skill uses the execution-host project path in turn/start');
 await until(()=>T.state(skillSid)==='idle',5000,'skill turn finished');
 await ask('send',{sid:skillSid,text:'hold',messageId:'skill-hold'});
 await page.fill('#input','queued $project');
 await page.waitForFunction(()=>document.querySelectorAll('#popup .pop-skill').length===1);
 await page.press('#input','Tab');await page.click('#send');
 await page.locator('#queue .q-x').waitFor();await page.locator('#queue .q-x').click();
 await page.waitForFunction(()=>document.querySelector('#input').value==='queued $fixture-skill ');
 await page.click('#send');await page.locator('#queue .q-x').waitFor();
 await ask('interrupt',{sid:skillSid});
 await until(()=>turns(skillSid).length===3,5000,'queued skill turn completes');
 check(JSON.stringify(wire().filter(x=>x.method==='turn/start').at(-1).params.input[1])===JSON.stringify(projectSkill),'skill reference survives queue removal, editing and re-send');
 await page.fill('#input','$fixture');await page.locator('#popup .pop-skill').first().waitFor();
 // (read further up first: only a message just sent brings its turn to the top from there, app.js)
 await page.setViewportSize({width:1400,height:420});
 await page.hover('#feed');await page.mouse.wheel(0,-3000);
 await page.waitForFunction(()=>document.getElementById('feed').scrollTop===0);
 await page.press('#input','Tab');await page.fill('#input','plain message');await page.click('#send');
 await until(()=>turns(skillSid).length===4,5000,'message after deleting skill');
 await page.waitForFunction(()=>{const f=document.getElementById('feed'),q=[...document.querySelectorAll('.turn-q')].at(-1);
   return /plain message/.test(q?.textContent)&&Math.abs(q.getBoundingClientRect().top-f.getBoundingClientRect().top-(parseFloat(getComputedStyle(f).getPropertyValue('--fade'))||0))<=2;},null,{timeout:5000}).catch(()=>{});
 check(await page.evaluate(()=>{const f=document.getElementById('feed'),q=[...document.querySelectorAll('.turn-q')].at(-1);
   return Math.abs(q.getBoundingClientRect().top-f.getBoundingClientRect().top-(parseFloat(getComputedStyle(f).getPropertyValue('--fade'))||0))<=2;}),'a message sent in a Codex session glides to the top, as a Claude session\'s');
 await page.setViewportSize({width:1400,height:900});
 check(!wire().filter(x=>x.method==='turn/start').at(-1).params.input.some(i=>i.type==='skill'),'deleting a mention removes its structured skill input');
 await page.fill('#input','$does-not-exist');await page.getByText('No matching skills',{exact:true}).waitFor();
 await page.press('#input','Escape');check(await page.locator('#popup').isHidden(),'Escape dismisses an empty skill search');
 await page.fill('#input','');
 await ask('send',{sid:re.sid,text:'malformed',messageId:'malformed'});
 await until(()=>T.state(re.sid)==='ended',5000,'malformed protocol shuts down runtime');
 const isolated=path.join(work,'no-claude'), release=path.join(isolated,'release');fs.mkdirSync(release,{recursive:true});
 for(const f of CODE_FILES)fs.copyFileSync(path.join(REPO,'server',f),path.join(release,f));
 // (its other packages, but not the Claude SDK)
 const mods=path.join(REPO,'server','node_modules');fs.mkdirSync(path.join(release,'node_modules'));
 for(const f of fs.readdirSync(mods))if(f!=='@anthropic-ai'&&!f.startsWith('.'))fs.symlinkSync(path.join(mods,f),path.join(release,'node_modules',f));
 const daemon=spawn(process.execPath,[path.join(release,'daemon.mjs')],{cwd:isolated,env:{...process.env,IRO_DIR:isolated},stdio:'ignore'});
 try {
   await until(()=>fs.existsSync(path.join(isolated,'daemon.sock')),10000,'daemon without Claude SDK');
   const r=await daemonAsk(isolated,{type:'new',engine:'codex',cwd:work,text:'Codex only'});
   check(!!r?.data?.sid&&!r.error,'Codex works in a release with no Claude SDK installed');
 } finally {killDaemon(isolated);daemon.kill();}
 // No Codex installed by IroWell: the one on PATH runs, whatever its version.
 {const bin=path.join(work,'own-bin'),dir=path.join(work,'own-iro');fs.mkdirSync(bin,{recursive:true});
  fs.writeFileSync(path.join(bin,'codex'),`#!/bin/sh\necho "codex-cli 0.1.0"\n`,{mode:0o755});
  const probe=`import {codexInstallation} from ${JSON.stringify(path.join(REPO,'server/codex-rpc.mjs'))};const i=codexInstallation(${JSON.stringify(dir)});await i.check();console.log(JSON.stringify({...i.status(),cmd:i.command().cmd}));`;
  const env={...process.env,PATH:`${bin}:/usr/bin:/bin`,HOME:work};delete env.IRO_TEST_CODEX_BIN;delete env.IRO_NO_LOCAL_CODEX;
  const out=JSON.parse(await new Promise(r=>{let o='';const c=spawn(process.execPath,['--input-type=module','-e',probe],{env});c.stdout.on('data',d=>o+=d);c.on('close',()=>r(o||'{}'));}));
  check(out.source==='local'&&out.version==='0.1.0'&&out.cmd===path.join(bin,'codex')&&out.installed&&!out.error,`with no pinned runtime, the codex on PATH is used at its own version (${JSON.stringify(out)})`);}
 fs.writeFileSync(path.join(state,'sandbox-only'),'');
 const sandboxOnly=await ask('new',{cwd:work,text:'Sandbox-only session'});
 fs.rmSync(path.join(state,'sandbox-only'));
 await page.locator('.sess').filter({hasText:'Sandbox-only session'}).click();
 const sandboxPermission=page.locator('#codexPermissions + .dd-btn');
 await sandboxPermission.getByText('Auto · workspace',{exact:true}).waitFor();
 check(T.of(sandboxOnly.sid).some(e=>e.kind==='init'&&e.nativePermissions===':workspace'),'a new session with only a sandbox policy displays its effective workspace label');
 check(await sandboxPermission.evaluate(el=>{
   const next = document.querySelector('#sb-ctx:not([hidden]), #stop');
   return el.getBoundingClientRect().right <= next.getBoundingClientRect().left;
 }),'the workspace label fits before the next visible status control');
 await page.reload();await page.locator('#conn .dot.up').waitFor();
 check(!pageErrors.length,`browser has no script errors: ${pageErrors.join('; ')}`);
 check(T.dupes===0,'transport has no duplicate event sequences');
} finally {T.req.destroy();await browser.close();client.kill('SIGTERM');}
await finish();
