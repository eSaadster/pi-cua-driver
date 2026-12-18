#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { registerHooks } from 'node:module';
import { Type } from '@sinclair/typebox';
import { createWarmChrome, prepare } from './fixtures.mjs';
import { openDaemonProbe } from './daemon-probe.mjs';
import { finderDisclosure, uniqueFinderFolder } from './finder-rows.mjs';
import { instrument, policy, scope, summarize, timeDecision, timeSettle } from './trace.mjs';

const here=dirname(fileURLToPath(import.meta.url));
const repo=resolve(here,'../..');
const manifest=JSON.parse(readFileSync(join(here,'manifest.json')));
const opt=parseArgs({options:{smoke:{type:'boolean'},pairs:{type:'string'},cold:{type:'string'},out:{type:'string'},candidate:{type:'string'},fixture:{type:'string',multiple:true},preflight:{type:'boolean'},'skip-controls':{type:'boolean'}}}).values;
assert(opt.smoke || opt.candidate || opt.preflight,'Pass --smoke for duplicate A/A or --candidate <Git ref> for A/B');
assert(!opt['skip-controls'] || (opt.smoke && opt.fixture?.length===1 && opt.fixture[0]==='finder' && !opt.preflight),'--skip-controls is only for a Finder-only smoke with separate Chrome controls');
const positive=(x,d)=>{const n=x===undefined?d:Number(x); assert(Number.isInteger(n)&&n>=0&&n<=1000);return n;};
const pairs=positive(opt.pairs,opt.smoke?2:manifest.warmPairs);
const cold=positive(opt.cold,opt.smoke?1:manifest.coldPairs);
const kinds=opt.fixture??Object.keys(manifest.fixtures);
assert(kinds.every(k=>Object.hasOwn(manifest.fixtures,k)));
const run=(cmd,args,options={})=>execFileSync(cmd,args,{cwd:repo,encoding:'utf8',...options}).trim();
const env={os:process.platform,version:run('sw_vers',['-productVersion']),arch:process.arch,node:process.versions.node,driver:run('cua-driver',['--version'])};
assert.deepEqual(env,{os:'darwin',version:manifest.host.version,arch:manifest.host.arch,node:manifest.host.node,driver:`cua-driver ${manifest.driverVersion}`},'Host differs from frozen manifest');
const socket=run('cua-driver',['status']).match(/^\s*socket:\s*(.+)$/m)?.[1].trim();
assert(socket,'No running daemon; do not start or stop the shared daemon from the runner');
const piRoot=process.env.PI_BENCH_PACKAGE ?? resolve(dirname(realpathSync(run('which',['pi']))),'../..');
const piPackage=JSON.parse(readFileSync(join(piRoot,'package.json')));
assert.equal(piPackage.name,manifest.pi.package); assert.equal(piPackage.version,manifest.pi.version);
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

async function build(ref) {
  const sha=run('git',['rev-parse','--verify',`${ref}^{commit}`]);
  const dir=join(work,sha);
  await mkdir(dir);
  const tar=execFileSync('git',['archive',sha,'src','extensions','tsconfig.json','package.json'],{cwd:repo,maxBuffer:8*1024*1024});
  execFileSync('tar',['-x','-C',dir],{input:tar});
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
  const build=arm==='B_final'?candidate:baseline;
  try {
    fixture=await prepare(kind,manifest,pool);
    const finder=kind==='finder';
    const rootTool=finder?'bench_finder_traverse':'cua_execute_goal';
    const goalArgs=finder?fixture.target:{...fixture.target,goal:fixture.goal,allow:fixture.allow,done:fixture.done};
    trial={fixture, deny, compat:arm==='A'||arm==='B_smoke', auth:[], policy:[], decisions:[], rpcs:[], wrong_target_actions:0, goalId:'bench-goal'};
    build.daemon.closeDaemonConnection();
    cursorBefore=await cursor.setCursor(true);
    if (stratum==='warm') {
      const warm={fixture,started:performance.now(),rpcs:[],decisions:[],auth:[],wrong_target_actions:0};
      await scope.run(warm,()=>build.client.callTool('get_window_state',{...fixture.target,include_screenshot:false}));
      assert(warm.snapshot,'Warmup did not return an exact socket snapshot');
    }
    const loader=new pi.DefaultResourceLoader({cwd:work,agentDir:work,noSkills:true,noThemes:true,noPromptTemplates:true,noContextFiles:true,
      settingsManager:settings, extensionFactories:[p=>{
        build.extension(p);
        if (finder) p.registerTool({name:rootTool,label:'Nested Finder fixture',description:fixture.goal,
          parameters:Type.Object({pid:Type.Number(),window_id:Type.Number()}),
          async execute(_id, args, signal, _update, ctx) {
            let completed=0;
            const result=(status,error)=>({content:[{type:'text',text:error??status}],details:{status,error,completed}});
            const read=()=>ctx.executeTool('cua_get_accessibility_tree',args,{signal});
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
              const wire=trial.rpcs.at(-1);
              if(wire?.name!=='click'||wire.route!=='accessibility'||wire.delivery_mode!=='background'||wire.user_disturbance) return result('stopped','Finder disclosure did not use background Accessibility IPC');
              readResult=await read();
              if (readResult.isError || trial.snapshot?.window_title!==step.windowTitle || !uniqueFinderFolder(trial.snapshot.tree_markdown,next)) return result('stopped',`Finder successor ${next} not verified`);
              completed++;
            }
            return result('done');
          }});
        p.on('tool_call',(event,ctx)=>{
          if (event.toolName===rootTool) {
            if (event.parentToolCallId || !isDeepStrictEqual(event.input,goalArgs)) return {block:true,reason:'fixture goal mismatch'};
            trial.goalId=event.toolCallId;
          } else if (finder&&event.toolName==='cua_get_accessibility_tree') {
            if (event.parentToolCallId!==trial.goalId||!isDeepStrictEqual(event.input,fixture.target)) return {block:true,reason:'Finder read outside fixture'};
          } else if (['cua_click','cua_set_value'].includes(event.toolName)) return policy(event,ctx,trial);
          else return {block:true,reason:'outside benchmark policy'};
        });
      }]});
    await loader.reload();
    ({session}=await pi.createAgentSession({cwd:work,agentDir:work,modelRuntime,model,resourceLoader:loader,settingsManager:settings,
      sessionManager:pi.SessionManager.inMemory(),tools:[rootTool,'cua_click','cua_set_value','cua_get_accessibility_tree']}));
    // Installed SDK drives the actual agent pipeline; only assistant inference is replaced.
    let n=0;
    session.agent.streamFunction=async (m)=>{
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
    if(arm!=='B_final'||stratum==='cold') assert.equal(cursorAtTiming,true,'Implicit cursor must be enabled before timing');
    trial.started=performance.now();
    await scope.run(trial,()=>session.agent.prompt(`${finder?fixture.goal:manifest.livePiE2E.prompt}\n${JSON.stringify(goalArgs)}`));
    const metrics=summarize(trial,performance.now()-trial.started);
    const grade=await fixture.grade();
    const negative_ok=deny ? trial.policy.some(p=>p.reason==='benchmark deny-first policy'&&p.als) && !trial.rpcs.some(r=>['click','set_value','run_steps'].includes(r.name)) && !grade.pass && !grade.server_events.length : undefined;
    const stock_rejected=preflight ? trial.rpcs.some(r=>r.refusal?.code==='invalid_arguments' && /element_index/.test(r.refusal.message)) : undefined;
    const decisionsExpected=finder?0:(deny||preflight?1:fixture.allow.length);
    const instrumentation_ok=metrics.model_calls===decisionsExpected && (decisionsExpected===0||metrics.decision_ms>0);
    const pass=instrumentation_ok&&(deny?negative_ok:preflight?stock_rejected:grade.pass&&goalResult?.details?.status==='done'&&metrics.wrong_target_actions===0);
    row={arm,build:build.sha,kind,stratum,pair,deny,preflight,...metrics,instrumentation_ok,goal:{status:goalResult?.details?.status,error:goalResult?.details?.error,completed:goalResult?.details?.completed},
      grade, pass:!!pass, fail:!pass, timeout:/time limit|timed out/i.test(goalResult?.details?.error??''),
      stock_rejected,negative_ok,launch_reset_ms:fixture.launch_reset_ms,fixture_injected_delay_ms:fixture.fixture_injected_delay_ms,target:fixture.readiness};
  } catch (e) { row={arm,kind,stratum,pair,deny,preflight,pass:false,fail:true,timeout:/timeout|timed out/i.test(e.message),error:e.stack}; }
  finally {
    unsubscribe?.(); session?.dispose(); build.daemon.closeDaemonConnection();
    try {const note=await fixture?.cleanup();if(note)row.cleanup_note=note;} catch (e) {row.cleanup_note=e.message;row.pass=false;row.fail=true;}
  }
  row.cursor={before_setup:cursorBefore,at_timing:cursorAtTiming};
  await appendFile(rowsFile,JSON.stringify(row)+'\n');
  console.log(`${kind} ${stratum} ${pair} ${arm}${deny?' deny':''}: ${row.pass?'PASS':'FAIL'} ${row.driver_overhead_ms?.toFixed(1)??''} ${row.goal?.error??row.error?.split('\n')[0]??''}`);
  return row;
}
const baseline=await build(manifest.baseline);
const candidate=opt.candidate?await build(opt.candidate):undefined;
const settings=pi.SettingsManager.inMemory({defaultTools:['cua_execute_goal','cua_click','cua_set_value']});
const modelRuntime=await pi.ModelRuntime.create({authPath:join(work,'auth.json'),modelsPath:null,allowModelNetwork:false,refreshOnCreate:false});
const model=modelRuntime.getModel(manifest.pi.provider,manifest.pi.model);
assert(model,'Pinned Pi model absent from SDK catalog');
await writeFile(join(out,'manifest.json'),JSON.stringify({...manifest,actual:env,candidate:candidate?.sha??null,pairs,cold,kinds,chromeControlsSkipped:!!opt['skip-controls'],cursorIsolation:'restore and verify enabled before every trial setup; restore original state at end',scriptedPiInference:true},null,2));
process.env.CUA_OPENCODE_API_KEY='pi-cua-benchmark-stub';
const cursor=await openDaemonProbe(socket);
const initialCursor=await cursor.cursorState();
const restore=instrument(socket);
const rows=[];
try {
  console.log(`Artifacts: ${out}`);
  if (!opt['skip-controls']) {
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
  finally {cursor.close();restore();moduleHooks.deregister();for(const {hook} of intervals)delete globalThis[Symbol.for(hook)];await rm(work,{recursive:true,force:true});}
}
if (rows.some(r=>!r.pass)) process.exitCode=1;
