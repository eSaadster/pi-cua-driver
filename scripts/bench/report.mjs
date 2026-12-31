import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const path=process.argv[2];
if(!path) throw new Error('Usage: node scripts/bench/report.mjs <artifact directory>');
const data=readFileSync(join(path,'trials.jsonl'),'utf8').trim().split('\n').filter(Boolean).map(x=>JSON.parse(x));
function quantile(values,p) {
  const sorted=values.slice().sort((a,b)=>a-b);
  return sorted.length ? sorted[Math.max(0,Math.ceil(sorted.length*p)-1)] : null;
}
function stats(rows,key) {
  const values=rows.map(r=>r[key]).filter(Number.isFinite);
  return {n:values.length,missing:rows.length-values.length,p50:quantile(values,.5),p95:quantile(values,.95)};
}
let seed=0x1a220fc;
function rand(n) {seed=(Math.imul(seed,1664525)+1013904223)>>>0;return Math.floor(seed/4294967296*n);}
function ratio(pairs,key) {
  const a=pairs.map(p=>p[0][key]), b=pairs.map(p=>p[1][key]);
  const point=quantile(a,.95)/quantile(b,.95);
  const simulations=Array.from({length:3000},()=>{
    const indices=Array.from({length:a.length},()=>rand(a.length));
    return quantile(indices.map(i=>a[i]),.95)/quantile(indices.map(i=>b[i]),.95);
  });
  return {point, CI95:[quantile(simulations,.025),quantile(simulations,.975)]};
}
const groups={};
for (const row of data) {
  if (row.deny||row.preflight) continue;
  (groups[`${row.kind}/${row.stratum}`]??=[]).push(row);
}
const report=Object.fromEntries(Object.entries(groups).map(([name,rows])=>{
  const pairGroups=Map.groupBy(rows,r=>r.pair);
  const pairs=[...pairGroups.values()].map(rs=>[rs.find(r=>r.arm==='A'),rs.find(r=>r.arm.startsWith('B_'))]);
  const allowRatio=pairs.length>=40 && pairs.every(p=>p[0]?.pass && p[1]?.pass && p[1].arm==='B_final');
  const metrics=['driver_overhead_ms','e2e_ms','launch_reset_ms','ax_ms','transport_parse_ms','app_settle_ms','decision_ms','ax_walks','daemon_rpcs','settle_polls','delta_reads','model_calls','decision_attempts','decision_accepted','decision_abstained','decision_errors','native_wait_steps','native_expect_checks','actions_dispatched','actions_verified','bytes_rx','fused_rpc_ms'];
  const live=rows.every(r=>r.live_pi);
  if(live) metrics.push('pi_model_ms','pi_model_calls','zen_decision_ms','zen_model_calls','pi_usage_turns','pi_input_tokens','pi_output_tokens','pi_cache_read_tokens','pi_cache_write_tokens');
  const liveP95=live&&pairs.length===3&&pairs.every(p=>p[0]?.pass&&p[1]?.pass)
    ? {A:quantile(pairs.map(p=>p[0].e2e_ms),.95),B:quantile(pairs.map(p=>p[1].e2e_ms),.95)}:null;
  return [name,{requested_pairs:pairs.length,verified_pairs:pairs.filter(p=>p.every(r=>r?.pass)).length,
    arms:Object.fromEntries([...Map.groupBy(rows,r=>r.arm)].map(([arm,rs])=>[arm,{
      pass:rs.filter(r=>r.pass).length, fail:rs.filter(r=>r.fail).length, timeout:rs.filter(r=>r.timeout).length,
      wrong_target_actions:rs.reduce((a,r)=>a+(r.wrong_target_actions??0),0),
      ...Object.fromEntries(metrics.map(k=>[k,stats(rs,k)]))}])),
    comparison:allowRatio ? {driver_p95_speedup:ratio(pairs,'driver_overhead_ms'),e2e_p95_speedup:ratio(pairs,'e2e_ms')} : null,
    ...(live?{live_e2e_p95:liveP95&&{...liveP95,no_observed_regression:liveP95.B<=liveP95.A,descriptive_only:true}}:{})}];
}));
console.log(JSON.stringify({groups:report,controls:data.filter(r=>r.deny||r.preflight).map(({kind,arm,deny,preflight,pass,goal,policy})=>({kind,arm,deny,preflight,pass,goal,policy}))},null,2));
