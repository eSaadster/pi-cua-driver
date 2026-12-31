import assert from 'node:assert/strict';
import {test} from 'node:test';
import {providerUsage, measureLivePi} from './live-e2e.mjs';
import {requestAccounting, summarize} from './trace.mjs';

test('provider usage keeps reported zeros and leaves missing counters unknown', () => {
  assert.equal(providerUsage(undefined), undefined);
  assert.equal(providerUsage({input:'120',output:NaN}), undefined);
  assert.deepEqual(providerUsage({input:0,output:12,cacheRead:4,cacheWrite:0,cost:{input:1}}), {
    input_tokens:0,output_tokens:12,cache_read_tokens:4,cache_write_tokens:0,
  });
});

test('live Pi records usage after the stream resolves, without turning a missing report into zeros', async () => {
  const trial={started:performance.now()};
  const pinned={provider:'fixture-provider',model:'fixture-model'};
  const message=(usage)=>({provider:pinned.provider,model:pinned.model,stopReason:'stop',usage});
  const streams=[
    {result:()=>Promise.resolve(message({input:120,output:6,cacheRead:80,cacheWrite:10}))},
    {result:()=>Promise.resolve(message(undefined))},
  ];
  const session={agent:{streamFunction:()=>streams.shift()}};
  measureLivePi(session,trial,pinned);
  const model={provider:pinned.provider,id:pinned.model};
  const first=await session.agent.streamFunction(model,{},{});
  const second=await session.agent.streamFunction(model,{},{});
  assert.equal(first.result!==undefined,true);
  assert.equal(second.result!==undefined,true);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(trial.piTurns.length,2);
  assert.deepEqual(trial.piTurns[0].usage,{input_tokens:120,output_tokens:6,cache_read_tokens:80,cache_write_tokens:10});
  assert.equal(trial.piTurns[1].usage,undefined);
  assert.equal(trial.piTurns[0].stop_reason,'stop');
});

test('wire accounting counts logical action steps, wait checks and delta reads without counting polls as actions', () => {
  assert.deepEqual(requestAccounting('get_window_state',{since:'latest'}),{action_steps:0,native_wait_steps:0,native_expect_checks:0,delta_reads:1});
  assert.deepEqual(requestAccounting('click',{}),{action_steps:1,native_wait_steps:0,native_expect_checks:0,delta_reads:0});
  assert.deepEqual(requestAccounting('run_steps',{steps:[
    {tool:'click',expect:[{role:'button'},{role:'statictext'}]},
    {tool:'press_key',wait_for:{role:'statictext'}},
    {tool:'scroll'},
  ]}),{action_steps:3,native_wait_steps:1,native_expect_checks:2,delta_reads:0});
});

test('summary keeps dispatched actions, proof, decisions and provider tokens separate', () => {
  const read=()=>({name:'get_window_state',args:{},wall_ms:5,bytes_rx:10,ok:true,...requestAccounting('get_window_state',{})});
  const delta=()=>({name:'get_window_state',args:{since:'latest'},wall_ms:2,bytes_rx:5,ok:true,...requestAccounting('get_window_state',{since:'latest'})});
  const confirmed={name:'click',args:{},wall_ms:3,bytes_rx:2,ok:true,effect:'confirmed',...requestAccounting('click',{}),action_verified:1};
  const unproven={name:'click',args:{},wall_ms:3,bytes_rx:2,ok:true,effect:'unverifiable',...requestAccounting('click',{}),action_verified:0};
  const fused={name:'run_steps',args:{steps:[{tool:'click',expect:[{}]},{tool:'set_value',wait_for:{}}]},wall_ms:10,bytes_rx:4,ok:true,
    ...requestAccounting('run_steps',{steps:[{tool:'click',expect:[{}]},{tool:'set_value',wait_for:{}}]}),action_verified:1};
  const trial={
    rpcs:[read(),delta(),confirmed,unproven,fused],decisions:[{outcome:'accepted',wall_ms:2},{outcome:'abstain',wall_ms:3},{outcome:'error',wall_ms:4}],
    settles:[],wrong_target_actions:0,livePi:true,piTurns:[
      {wall_ms:10,usage:{input_tokens:100,output_tokens:4,cache_read_tokens:80,cache_write_tokens:7}},
      {wall_ms:10,usage:{input_tokens:120,output_tokens:6,cache_read_tokens:90,cache_write_tokens:8}},
    ],
  };
  const metrics=summarize(trial,100);
  assert.equal(metrics.ax_ms,7);
  assert.equal(metrics.decision_ms,29);
  assert.equal(metrics.actions_dispatched,4);
  assert.equal(metrics.actions_verified,2);
  assert.equal(metrics.native_wait_steps,1);
  assert.equal(metrics.native_expect_checks,1);
  assert.equal(metrics.delta_reads,1);
  assert.equal(metrics.model_calls,3);
  assert.equal(metrics.decision_attempts,3);
  assert.equal(metrics.decision_accepted,1);
  assert.equal(metrics.decision_abstained,1);
  assert.equal(metrics.decision_errors,1);
  assert.equal(metrics.pi_input_tokens,220);
  assert.equal(metrics.pi_output_tokens,10);
  assert.equal(metrics.pi_cache_read_tokens,170);
  assert.equal(metrics.pi_cache_write_tokens,15);
  assert.equal(metrics.pi_usage_turns,2);
  assert.equal('pi_total_tokens' in metrics,false);
});

test('a lost reply and an unreported provider usage remain unknown rather than zero', () => {
  const lost={name:'click',args:{},wall_ms:undefined,bytes_rx:0,...requestAccounting('click',{})};
  const trial={rpcs:[lost],decisions:[],settles:[],wrong_target_actions:0,livePi:true,piTurns:[]};
  const metrics=summarize(trial,100);
  assert.equal(metrics.actions_dispatched,1);
  assert.equal('actions_verified' in metrics,false);
  assert.equal('pi_input_tokens' in metrics,false);
  assert.equal(metrics.pi_usage_turns,0);
  trial.piTurns.push({wall_ms:10,usage:{input_tokens:10,output_tokens:2}});
  const partial=summarize(trial,100);
  assert.equal(partial.pi_input_tokens,10);
  assert.equal('pi_cache_read_tokens' in partial,false);
  assert.equal(partial.pi_usage_turns,1);
});
