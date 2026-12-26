#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { registerHooks } from 'node:module';
import { Type } from '@sinclair/typebox';
import { createWarmChrome, prepare } from './fixtures.mjs';
import { openDaemonProbe } from './daemon-probe.mjs';
import { measureLivePi, safeModelError } from './live-e2e.mjs';
import { finderDisclosure, uniqueFinderFolder } from './finder-rows.mjs';
import { instrument, policy, scope, summarize, timeDecision, timeSettle } from './trace.mjs';

const here=dirname(fileURLToPath(import.meta.url));
const repo=resolve(here,'../..');
const manifest=JSON.parse(readFileSync(join(here,'manifest.json')));
const opt=parseArgs({options:{smoke:{type:'boolean'},pairs:{type:'string'},cold:{type:'string'},out:{type:'string'},candidate:{type:'string'},fixture:{type:'string',multiple:true},preflight:{type:'boolean'},'skip-controls':{type:'boolean'},'live-pi':{type:'boolean'},'finder-goal':{type:'boolean'}}}).values;
const finderGoal=!!opt['finder-goal'];
assert(finderGoal || opt.smoke || opt.candidate || opt.preflight,'Pass --smoke, --candidate <Git ref>, or --finder-goal');
assert(!finderGoal || (!opt.smoke && !opt.candidate && !opt.preflight && !opt['live-pi'] && !opt.fixture && !opt['skip-controls']),'--finder-goal compares HEAD against the current worktree on Finder only');
assert(!opt['skip-controls'] || (opt.smoke && opt.fixture?.length===1 && opt.fixture[0]==='finder' && !opt.preflight),'--skip-controls is only for a Finder-only smoke with separate Chrome controls');
const positive=(x,d)=>{const n=x===undefined?d:Number(x); assert(Number.isInteger(n)&&n>=0&&n<=1000);return n;};
const live=!!opt['live-pi'];
const pairs=positive(opt.pairs,live?3:opt.smoke?2:manifest.warmPairs);
const cold=positive(opt.cold,live?0:opt.smoke?1:manifest.coldPairs);
const kinds=finderGoal?['finder']:opt.fixture??(live?['form','delayed']:Object.keys(manifest.fixtures));
assert(kinds.every(k=>Object.hasOwn(manifest.fixtures,k)));
assert(!live||(opt.candidate&&!opt.smoke&&!opt.preflight&&pairs===3&&cold===0&&kinds.length===new Set(kinds).size&&kinds.every(k=>k==='form'||k==='delayed')),
  'Live Pi check requires a committed candidate and three warm pairs, on form and/or delayed only');
const run=(cmd,args,options={})=>execFileSync(cmd,args,{cwd:repo,encoding:'utf8',...options}).trim();
const env={os:process.platform,version:run('sw_vers',['-productVersion']),arch:process.arch,node:process.versions.node,driver:run('cua-driver',['--version'])};
if (!finderGoal) assert.deepEqual(env,{os:'darwin',version:manifest.host.version,arch:manifest.host.arch,node:manifest.host.node,driver:`cua-driver ${manifest.driverVersion}`},'Host differs from frozen manifest');
else assert.equal(env.os,'darwin');
const socket=run('cua-driver',['status']).match(/^\s*socket:\s*(.+)$/m)?.[1].trim();
assert(socket,'No running daemon; do not start or stop the shared daemon from the runner');
const piRoot=process.env.PI_BENCH_PACKAGE ?? resolve(dirname(realpathSync(run('which',['pi']))),'../..');
const piPackage=JSON.parse(readFileSync(join(piRoot,'package.json')));
assert.equal(piPackage.name,manifest.pi.package);
if (!finderGoal) assert.equal(piPackage.version,manifest.pi.version);
else env.pi=piPackage.version;
const load=path=>import(pathToFileURL(path).href);
const pi=await load(join(piRoot,'dist/index.js'));
const ai=await load(join(piRoot,'node_modules/@earendil-works/pi-ai/dist/index.js'));
const out=resolve(opt.out??await mkdtemp('/tmp/pi-cua-bench-results-'));
await mkdir(out,{recursive:true});
const rowsFile=join(out,'trials.jsonl');
await writeFile(rowsFile,'',{flag:'wx'});
const work=realpathSync(await mkdtemp('/tmp/pi-cua-bench-build-'));

// Instrument the compiled export in memory only. Never edit even the archived
// src/ tree. Fail closed if a candidate changes the measured function boundary.
const intervals=[
  {file:'decision.js',fn:'pickDecision',hook:'pi-cua-bench.timeDecision',measure:timeDecision},
  {file:'goal-observation.js',fn:'settleGoalObservation',hook:'pi-cua-bench.timeSettle',measure:timeSettle},
];
for(const {hook,measure} of intervals) globalThis[Symbol.for(hook)]=measure;
const moduleHooks=registerHooks({load(url,context,nextLoad) {
  const loaded=nextLoad(url,context);
  if (!url.startsWith(pathToFileURL(`${work}/`).href)) return loaded;
  const interval=intervals.find(({file})=>url.endsWith(`/dist/src/${file}`));
  if (!interval) return loaded;
  const {fn,hook}=interval, source=Buffer.from(loaded.source).toString('utf8');
  const signature=`export async function ${fn}(`;
  assert(source.includes(signature),`Cannot instrument ${fn} boundary`);
  return {...loaded,source:source.replace(signature,`async function instrumentedBody(`)+
    `\nexport function ${fn}(...args) { return globalThis[Symbol.for(${JSON.stringify(hook)})](() => instrumentedBody(...args)); }\n`};
}});

async function build(ref, dirty=false) {
  const base=run('git',['rev-parse','--verify',`${ref}^{commit}`]);
  const paths=['src','extensions','tsconfig.json','package.json'];
  const patch=dirty?execFileSync('git',['diff','--no-ext-diff','--binary',base,'--',...paths],{cwd:repo,maxBuffer:8*1024*1024}):null;
  if (dirty) assert(patch.length,'No tracked production changes to compare');
  const sha=patch?`${base}+${createHash('sha256').update(patch).digest('hex').slice(0,12)}`:base;
  const dir=join(work,sha);
  await mkdir(dir);
  const tar=execFileSync('git',['archive',base,...paths],{cwd:repo,maxBuffer:8*1024*1024});
  execFileSync('tar',['-x','-C',dir],{input:tar});
  if (patch) execFileSync('git',['apply'],{cwd:dir,input:patch});
  await symlink(join(repo,'node_modules'),join(dir,'node_modules'),'dir');
  run(process.execPath,[join(repo,'node_modules/typescript/bin/tsc'),'-p',join(dir,'tsconfig.json')]);
  const d=join(dir,'dist');
  return {sha, extension:(await load(join(d,'extensions/cua-driver.js'))).default,
    client:await load(join(d,'src/client.js')), daemon:await load(join(d,'src/daemon.js'))};
}

function scriptMessage(model, call) {
  return {role:'assistant', api:model.api, provider:model.provider, model:model.id, timestamp:Date.now(),
    content:[call??{type:'text',text:'Fixture tool completed.'}], stopReason:call?'toolUse':'stop',
    usage:{input:0, output:0, cacheRead:0, cacheWrite:0, totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}};
}

async function runTrial(arm, kind, stratum, pair, opts={}) {
  const {deny=false, preflight=false, pool}=opts;
  let fixture, session, unsubscribe, trial, row, cursorBefore, cursorAtTiming;
  const livePi=live&&!deny&&!preflight;
  let liveTimedOut=false, rootCalls=0, rootViolations=0;
  const build=arm==='B_final'?candidate:baseline;
  try {
    fixture=await prepare(kind,manifest,pool,finderGoal?async (name,args)=>(await fixtureProbe.call(name,args)).details:undefined);
    const finder=kind==='finder';
    const relative=finderGoal&&arm==='B_final';
    const finderScript=finder&&!relative;
    const rootTool=finderScript?'bench_finder_traverse':'cua_execute_goal';
    const finderRead={...fixture.target,...(finderGoal&&{max_elements:2000})};
    const parent=value=>({role:'AXRow',contains:{role:'AXTextField',value}});
    const goalArgs=finderScript?fixture.target:relative?{
      ...fixture.target,goal:fixture.goal,ordered:true,
      allow:fixture.allow.map(({folder})=>({action:'press',target:{role:'AXDisclosureTriangle',parent:parent(folder)}})),
      done:{target:{...fixture.done.target,parent:parent(fixture.done.value)},value:fixture.done.value},
    }:{...fixture.target,goal:fixture.goal,allow:fixture.allow,done:fixture.done};
    trial={fixture, deny, livePi, relative, compat:!finderGoal&&(arm==='A'||arm==='B_smoke'), auth:[], policy:[], decisions:[], rpcs:[], wrong_target_actions:0, goalId:'bench-goal'};
    build.daemon.closeDaemonConnection();
    cursorBefore=await cursor.setCursor(true);
    if (stratum==='warm') {
      const warm={fixture,started:performance.now(),rpcs:[],decisions:[],auth:[],wrong_target_actions:0};
      await scope.run(warm,()=>build.client.callTool('get_window_state',{...(finderGoal?finderRead:fixture.target),include_screenshot:false}));
      assert(warm.snapshot,'Warmup did not return an exact socket snapshot');
    }
    const loader=new pi.DefaultResourceLoader({cwd:work,agentDir:work,noSkills:true,noThemes:true,noPromptTemplates:true,noContextFiles:true,
      settingsManager:settings, extensionFactories:[p=>{
        build.extension(p);
        if (finderScript) p.registerTool({name:rootTool,label:'Nested Finder fixture',description:fixture.goal,
          parameters:Type.Object({pid:Type.Number(),window_id:Type.Number()}),
          async execute(_id, args, signal, _update, ctx) {
            let completed=0;
            const result=(status,error)=>({content:[{type:'text',text:error??status}],details:{status,error,completed}});
            const read=()=>ctx.executeTool('cua_get_accessibility_tree',finderRead,{signal});
            let readResult=await read();
            for (const [i,step] of fixture.allow.entries()) {
              if (readResult.isError || trial.snapshot?.window_title!==step.windowTitle) return result('stopped','Finder predecessor window not verified');
              const index=finderDisclosure(trial.snapshot.tree_markdown,step.folder);
              if (index===undefined) return result('stopped',`Missing unique pressable disclosure under ${step.folder}`);
              const next=fixture.allow[i+1]?.folder??fixture.done.value;
              if (uniqueFinderFolder(trial.snapshot.tree_markdown,next)) return result('stopped',`Finder successor ${next} was visible before expansion`);
              const action=await ctx.executeTool('cua_click',{...args,element_index:index},{signal});
              const detail=action.result?.content?.filter(c=>c.type==='text').map(c=>c.text).join('\n');
              if(action.isError) return result('stopped',detail??'Finder action refused');
              const wire=trial.rpcs.findLast(r=>r.name==='click');
              if(wire?.route!=='accessibility'||wire.delivery_mode!=='background'||wire.user_disturbance) return result('stopped','Finder disclosure did not use background Accessibility IPC');
              const nextReady=()=>fixture.allow[i+1]
                ? finderDisclosure(trial.snapshot?.tree_markdown,next)!==undefined
                : uniqueFinderFolder(trial.snapshot?.tree_markdown,next);
              if(!finderGoal||!nextReady()) readResult=await read();
              if (readResult.isError || trial.snapshot?.window_title!==step.windowTitle || !uniqueFinderFolder(trial.snapshot.tree_markdown,next)) return result('stopped',`Finder successor ${next} not verified`);
              completed++;
            }
            return result('done');
          }});
        p.on('tool_call',(event,ctx)=>{
          if (event.toolName===rootTool) {
            if (event.parentToolCallId || !isDeepStrictEqual(event.input,goalArgs) || (livePi&&rootCalls!==0)) {
              rootViolations++;
              return {block:true,reason:'fixture goal mismatch or repeated live goal'};
            }
            rootCalls++;
            trial.goalId=event.toolCallId;
          } else if (finderScript&&event.toolName==='cua_get_accessibility_tree') {
            if (event.parentToolCallId!==trial.goalId||!isDeepStrictEqual(event.input,finderRead)) return {block:true,reason:'Finder read outside fixture'};
          } else if (['cua_click','cua_set_value'].includes(event.toolName)) return policy(event,ctx,trial);
          else {
            if(livePi) rootViolations++;
            return {block:true,reason:'outside benchmark policy'};
          }
        });
      }]});
    await loader.reload();
    ({session}=await pi.createAgentSession({cwd:work,agentDir:work,modelRuntime,model,resourceLoader:loader,settingsManager:settings,
      sessionManager:pi.SessionManager.inMemory(),tools:[rootTool,'cua_click','cua_set_value','cua_get_accessibility_tree']}));
    if(livePi) measureLivePi(session,trial,manifest.pi);
    // Scripted diagnostics and controls still use the real SDK tool pipeline.
    let n=0;
    if(!livePi) session.agent.streamFunction=async (m)=>{
      if (++n>2) throw new Error('Unexpected scripted assistant turn');
      const stream=ai.createAssistantMessageEventStream();
      const call=n===1?{type:'toolCall',id:trial.goalId,name:rootTool,arguments:goalArgs}:undefined;
      const message=scriptMessage(m,call);
      stream.push({type:'start',partial:message});
      stream.push({type:'done',reason:message.stopReason,message});
      stream.end();
      return stream;
    };
    let goalResult;
    unsubscribe=session.subscribe(e=>{
      if (e.type==='tool_execution_end' && e.toolName===rootTool) goalResult={details:e.result?.details, isError:e.isError};
    });
    cursorAtTiming=await cursor.cursorState();
    if (finderGoal) assert.equal(cursorAtTiming,stratum==='cold','Unexpected cursor state before timing');
    else if (arm!=='B_final'||stratum==='cold') assert.equal(cursorAtTiming,true,'Implicit cursor must be enabled before timing');
    const prompt=`${finder?fixture.goal:manifest.livePiE2E.prompt}\n${JSON.stringify(goalArgs)}`;
    const timer=livePi?setTimeout(()=>{liveTimedOut=true;void session.abort().catch(()=>{});},120_000):undefined;
    trial.started=performance.now();
    try {
      await scope.run(trial,()=>livePi?session.prompt(prompt,{expandPromptTemplates:false}):session.agent.prompt(prompt));
    } finally {clearTimeout(timer);}
    const metrics=summarize(trial,performance.now()-trial.started);
    const grade=await fixture.grade();
    const negative_ok=deny ? trial.policy.some(p=>p.reason==='benchmark deny-first policy'&&p.als) && !trial.rpcs.some(r=>['click','set_value','run_steps'].includes(r.name)) && !grade.pass && !grade.server_events.length : undefined;
    const stock_rejected=preflight ? trial.rpcs.some(r=>r.refusal?.code==='invalid_arguments' && /element_index/.test(r.refusal.message)) : undefined;
    // A deterministic-first build reports each step's decision source. Its measured Zen calls must
    // equal the model decisions it reports; older builds call Zen once per action (once when denied).
    const reported=goalResult?.details?.decisions;
    const decisionsExpected=finder?0:preflight?1:Array.isArray(reported)?reported.filter(d=>d.source!=='deterministic').length:(deny?1:fixture.allow.length);
    const instrumentation_ok=metrics.model_calls===decisionsExpected && (decisionsExpected===0||metrics.decision_ms>0);
    const liveError=livePi?(trial.piTurns.find(t=>t.error)?.error??(rootCalls!==1||rootViolations?'Pinned model did not issue exactly one authorized goal':
      trial.piTurns.length!==2||trial.piTurns.at(-1)?.stop_reason!=='stop'?'Pinned model did not finish with a final response':undefined)):undefined;
    const finderRoutes=relative?trial.rpcs.filter(r=>r.name==='run_steps'):undefined;
    const routeOK=!finderRoutes||finderRoutes.length===fixture.allow.length&&finderRoutes.every(r=>r.finder_ax_press);
    const pass=!liveTimedOut&&!liveError&&instrumentation_ok&&(deny?negative_ok:preflight?stock_rejected:grade.pass&&routeOK&&goalResult?.details?.status==='done'&&metrics.wrong_target_actions===0);
    row={arm,build:build.sha,kind,stratum,pair,deny,preflight,live_pi:livePi,...metrics,instrumentation_ok,goal:{status:goalResult?.details?.status,error:goalResult?.details?.error,completed:goalResult?.details?.completed},
      grade, pass:!!pass, fail:!pass, timeout:liveTimedOut||/time limit|timed out/i.test(goalResult?.details?.error??liveError??''),
      ...(livePi?{pi_error:liveError,root_calls:rootCalls,root_violations:rootViolations,thinking_level:session.thinkingLevel}:{}),
      stock_rejected,negative_ok,launch_reset_ms:fixture.launch_reset_ms,fixture_injected_delay_ms:fixture.fixture_injected_delay_ms,target:fixture.readiness};
  } catch (e) { row={arm,kind,stratum,pair,deny,preflight,live_pi:livePi,pass:false,fail:true,timeout:liveTimedOut||/timeout|timed out/i.test(e.message),error:livePi?safeModelError(e):e.stack}; }
  finally {
    unsubscribe?.(); session?.dispose(); build.daemon.closeDaemonConnection();
    try {const note=await fixture?.cleanup();if(note)row.cleanup_note=note;} catch (e) {row.cleanup_note=e.message;row.pass=false;row.fail=true;}
  }
  row.cursor={before_setup:cursorBefore,at_timing:cursorAtTiming};
  await appendFile(rowsFile,JSON.stringify(row)+'\n');
  console.log(`${kind} ${stratum} ${pair} ${arm}${deny?' deny':''}: ${row.pass?'PASS':'FAIL'} ${row.driver_overhead_ms?.toFixed(1)??''} ${row.goal?.error??row.pi_error??row.error?.split('\n')[0]??''}`);
  return row;
}
const baseline=await build(finderGoal?'HEAD':manifest.baseline);
const candidate=finderGoal?await build('HEAD',true):opt.candidate?await build(opt.candidate):undefined;
const settings=pi.SettingsManager.inMemory({defaultTools:['cua_execute_goal','cua_click','cua_set_value'],
  ...(live?{cacheWarming:'off',compaction:{enabled:false},retry:{enabled:false,provider:{maxRetries:0,timeoutMs:60_000}}}:{})});
const authPath=join(live?pi.getAgentDir():work,'auth.json');
const modelRuntime=await pi.ModelRuntime.create({authPath,modelsPath:null,allowModelNetwork:false,refreshOnCreate:false});
const model=modelRuntime.getModel(manifest.pi.provider,manifest.pi.model);
assert(model,'Pinned Pi model absent from SDK catalog');
await writeFile(join(out,'manifest.json'),JSON.stringify({...manifest,actual:env,baseline:baseline.sha,candidate:candidate?.sha??null,pairs,cold,kinds,finderGoal,chromeControlsSkipped:finderGoal||!!opt['skip-controls'],cursorIsolation:'restore and verify enabled before every trial setup; restore original state at end',scriptedPiInference:!live,liveControlsScripted:live,liveTrialTimeoutMs:live?120000:undefined},null,2));
if(live) {
  let error;
  try {
    if((await modelRuntime.checkAuth(manifest.pi.provider,{signal:AbortSignal.timeout(15_000)}))===undefined) error=`Host SDK checkAuth returned no usable credential for ${manifest.pi.provider}`;
  } catch(e) {error=safeModelError(e);}
  await writeFile(join(out,'auth-preflight.json'),JSON.stringify({ok:!error,provider:manifest.pi.provider,model:manifest.pi.model,error},null,2));
  if(error) throw new Error(error);
}
process.env.CUA_OPENCODE_API_KEY='pi-cua-benchmark-stub';
if (finderGoal) process.env.PI_CUA_FOREGROUND='never';
const cursor=await openDaemonProbe(socket);
const fixtureProbe=finderGoal?await openDaemonProbe(socket):undefined;
const initialCursor=await cursor.cursorState();
const restore=instrument(socket);
const rows=[];
try {
  console.log(`Artifacts: ${out}`);
  if (finderGoal) {
    rows.push(await runTrial('A','finder','warm',0,{deny:true}));
    rows.push(await runTrial('B_final','finder','warm',0,{deny:true}));
  } else if (!opt['skip-controls']) {
    rows.push(await runTrial('stock','form','warm',0,{preflight:true}));
    rows.push(await runTrial('stock','delayed','warm',0,{preflight:true}));
    rows.push(await runTrial('A','form','warm',0,{deny:true}));
    if (candidate) rows.push(await runTrial('B_final','form','warm',0,{deny:true}));
  }
  if (!opt.preflight) for(const kind of kinds) for(const [stratum,count] of [['warm',pairs],['cold',cold]]) {
    if(!count) continue;
    const b=candidate?'B_final':'B_smoke';
    const pool=stratum==='warm'&&kind!=='finder'?await createWarmChrome():undefined;
    try {
      for(let pair=1;pair<=count;pair++) for(const arm of pair%2===1?['A',b]:[b,'A']) rows.push(await runTrial(arm,kind,stratum,pair,{pool}));
    } finally {await pool?.close();}
  }
} finally {
  try {await cursor.setCursor(initialCursor);}
  finally {fixtureProbe?.close();cursor.close();restore();moduleHooks.deregister();for(const {hook} of intervals)delete globalThis[Symbol.for(hook)];await rm(work,{recursive:true,force:true});}
}
if (rows.some(r=>!r.pass)) process.exitCode=1;
