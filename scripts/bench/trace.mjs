import { AsyncLocalStorage } from 'node:async_hooks';
import { Socket } from 'node:net';
import { finderDisclosure } from './finder-rows.mjs';

export const scope = new AsyncLocalStorage();
export const liveInferenceScope = new AsyncLocalStorage();
const now = () => performance.now();
const readNames = new Set(['get_window_state','get_accessibility_tree','list_windows']);
const actionNames = new Set(['click','set_value']);
const actionStepNames = new Set(['click','right_click','double_click','set_value','type_text','press_key','hotkey','drag','scroll']);
const exempt = new Set([...readNames,'set_agent_cursor_enabled','get_config','set_config']);
const zenURL = 'https://opencode.ai/inference/systemone/v1/systemone';
const zenModel = 'jev-1.13-free';

export async function timeDecision(call) {
  const trial=scope.getStore();
  if (!trial) return call();
  const start=now();
  const entry={start_ms:start-trial.started};
  trial.decisions.push(entry);
  try {
    entry.choice=await call();
    entry.outcome=entry.choice ? 'accepted' : 'abstain';
    return entry.choice;
  } catch (error) {
    entry.outcome='error';
    throw error;
  } finally {entry.wall_ms=now()-start;}
}

// Count requested work from the wire request itself: how many mutating steps
// were dispatched and how many driver waits/checks were requested. Confirmation
// is recorded separately when a reply arrives so a lost reply stays unknown.
export function requestAccounting(name, args) {
  const steps=name==='run_steps'&&Array.isArray(args.steps)?args.steps:[];
  return {
    action_steps:name==='run_steps'?steps.filter(step=>actionStepNames.has(step.tool)).length:(actionStepNames.has(name)?1:0),
    native_wait_steps:steps.filter(step=>step.wait_for!==undefined).length,
    native_expect_checks:steps.reduce((count,step)=>count+(Array.isArray(step.expect)?step.expect.length:0),0),
    delta_reads:name==='get_window_state'&&args.since!==undefined?1:0,
  };
}

export async function timeSettle(call) {
  const trial=scope.getStore();
  if (!trial) return call();
  if (trial.settling) throw new Error('Concurrent settle intervals are not supported');
  const start=now();
  const entry={start_ms:start-trial.started};
  (trial.settles??=[]).push(entry);
  trial.settling=true;
  try {return await call();}
  finally {trial.settling=false;entry.wall_ms=now()-start;}
}

function timingKeys(value, path = '', depth = 0) {
  if (!value || typeof value !== 'object' || depth > 5 || Array.isArray(value)) return [];
  return Object.entries(value).flatMap(([k,v]) => {
    const p = path ? `${path}.${k}` : k;
    return [...(/(?:time|elapsed|duration|wait|timing|latency|_ms$)/i.test(k) ? [p] : []), ...timingKeys(v,p,depth+1)];
  });
}
export function rowFor(tree, index) {
  const line = tree?.split('\n').find(s => new RegExp(`^\\s*- \\[${index}\\] `).test(s));
  if (!line) return;
  const [,role,tail] = /^\s*- \[\d+\] (AX\w+)(.*)$/.exec(line) ?? [];
  const title = /^\s*"([^"]*)"/.exec(tail ?? '');
  const remaining = (tail ?? '').slice(title?.[0].length ?? 0);
  return {role, title:title?.[1], label:/^\s*\(([^)]*)\)/.exec(remaining)?.[1], identifier:/\[id=([^\s\]]+)/.exec(remaining)?.[1],
    value:/\s+=\s+"([^"]*)"/.exec(remaining)?.[1], open:/\bactions=\[[^\]]*\bopen\b/.test(remaining)};
}
const matches = (selector, row) => row && Object.entries(selector).every(([k,v])=>row[k]===v);
export function policy(event, ctx, trial) {
  if (!['cua_click','cua_set_value'].includes(event.toolName)) return;
  const a = event.input;
  const action = trial.fixture.allow[trial.auth.length];
  const row = rowFor(trial.snapshot?.tree_markdown,a.element_index);
  let reason;
  if (scope.getStore() !== trial) reason = 'ALS store missing';
  else if (event.parentToolCallId !== trial.goalId || !ctx) reason = 'no goal parent';
  else if (a.pid !== trial.fixture.target.pid || a.window_id !== trial.fixture.target.window_id) reason = 'wrong fixture window';
  else if (!action || event.toolName !== ({press:'cua_click',set_value:'cua_set_value',disclose:'cua_click'})[action.action]) reason = 'unexpected fixture action or order';
  else if (action.action==='disclose' ? !Number.isInteger(a.element_index)||trial.snapshot?.window_title!==action.windowTitle||finderDisclosure(trial.snapshot?.tree_markdown,action.folder)!==a.element_index||Object.keys(a).some(k=>!['pid','window_id','element_index'].includes(k)) : !matches(action.target,row)) reason='exact fixture selector not proven in latest AX snapshot';
  else if (action.action === 'set_value' && a.value !== action.value) reason = 'unexpected field value';
  else if (trial.deny) reason = 'benchmark deny-first policy';
  trial.policy.push({name:event.toolName, parent:event.parentToolCallId ?? null, als:scope.getStore()===trial, allowed:!reason, reason});
  if (reason) {
    if (!trial.deny) trial.wrong_target_actions++;
    return {block:true,reason};
  }
  trial.auth.push({name:event.toolName.slice(4), index:a.element_index, value:a.value, used:false, snapshotId:trial.snapshot?.snapshot_id,
    ...(action.action==='disclose'?{folder:action.folder,windowTitle:action.windowTitle}:{})});
}

export function instrument(socketPath) {
  const connect = Socket.prototype.connect, write = Socket.prototype.write, emit = Socket.prototype.emit;
  const oldFetch = globalThis.fetch;
  const watched = new WeakSet(), pending = new WeakMap();
  Socket.prototype.connect = function (...args) {
    if (args[0]?.path === socketPath || args[0] === socketPath) watched.add(this);
    return connect.apply(this,args);
  };
  Socket.prototype.write = function (data,...rest) {
    const trial = scope.getStore();
    if (!watched.has(this) || !trial) return write.call(this,data,...rest);
    const denyWire = message => { this.destroy(new Error(message)); return false; };
    const req = JSON.parse(String(data));
    const {name,args={}} = req;
    const {pid,window_id} = trial.fixture.target;
    if (name==='run_steps') {
      const auth=trial.auth.find(x=>!x.used);
      const step=args.steps?.[0], action=step?.args, observe=args.observe;
      const keys=(object,expected)=>object&&Object.keys(object).every(k=>expected.includes(k));
      const next = trial.fixture.allow[trial.auth.length]?.target ?? trial.fixture.done?.target;
      const hint = step?.expect?.[0];
      const validHint = step?.expect === undefined || (!trial.relative && next?.title && Array.isArray(step.expect) && step.expect.length === 1 &&
        keys(hint,['role','name','timeout_ms']) && hint.name===next.title && hint.role===next.role.slice(2).toLowerCase() && hint.timeout_ms===550);
      if (!auth || !auth.snapshotId || trial.snapshotSocket!==this || trial.snapshot?.snapshot_id!==auth.snapshotId ||
        (auth.folder && (!trial.relative || trial.snapshot?.window_title!==auth.windowTitle || finderDisclosure(trial.snapshot.tree_markdown,auth.folder)!==auth.index)) ||
        args.pid!==pid || args.window_id!==window_id || !keys(args,['pid','window_id','steps','observe']) ||
        !Array.isArray(args.steps) || args.steps.length!==1 || !keys(step,['tool','args','expect']) || !validHint || step.tool!==auth.name ||
        !keys(action,['pid','window_id','element_token','value','post_action_wait']) || action.pid!==pid || action.window_id!==window_id ||
        action.element_token!==`${auth.snapshotId}:${auth.index}` || action.value!==auth.value || action.post_action_wait!=='none' ||
        !keys(observe,['pid','window_id','include_screenshot','since',...(trial.relative?['max_elements']:[])]) || (observe.pid??args.pid)!==pid || (observe.window_id??args.window_id)!==window_id ||
        observe.include_screenshot!==false || observe.since!==null || (trial.relative && observe.max_elements!==2000)) {
        trial.wrong_target_actions++;
        return denyWire('Benchmark wire guard: fused step did not match a current, unused Pi authorization');
      }
      auth.used=true;
    } else if (actionNames.has(name)) {
      const auth = trial.auth.find(x=>!x.used);
      const index = args.element_index ?? (typeof args.element_token === 'string' ? Number(args.element_token.split(':')[1]) : undefined);
      if (!auth || auth.name !== name || auth.index !== index || auth.value !== args.value || args.pid !== pid || args.window_id !== window_id || args.x !== undefined || args.y !== undefined || args.delivery_mode === 'foreground' || args.modifier?.length || args.count > 1 || (args.action && args.action !== 'press')) {
        trial.wrong_target_actions++;
        return denyWire('Benchmark wire guard: unauthorized action');
      }
      if (args.element_token!==undefined && (!auth.snapshotId || trial.snapshotSocket!==this || trial.snapshot?.snapshot_id!==auth.snapshotId || args.element_token!==`${auth.snapshotId}:${auth.index}`)) {
        trial.wrong_target_actions++;
        return denyWire('Benchmark wire guard: token does not match the authorized snapshot');
      }
      if (auth.folder&&(trial.snapshot?.snapshot_id!==auth.snapshotId||trial.snapshot?.window_title!==auth.windowTitle||finderDisclosure(trial.snapshot.tree_markdown,auth.folder)!==index||Object.keys(args).some(k=>!['pid','window_id','element_index','element_token'].includes(k)))) {
        trial.wrong_target_actions++;
        return denyWire('Benchmark wire guard: Finder parent row or snapshot changed');
      }
      auth.used = true;
      if (trial.compat && args.element_index !== undefined) {
        if (!trial.snapshot?.snapshot_id || trial.snapshotSocket !== this) return denyWire('No current snapshot on action socket');
        args.element_token = `${trial.snapshot.snapshot_id}:${args.element_index}`;
        delete args.element_index;
        data = JSON.stringify(req)+'\n';
      }
    } else if (!exempt.has(name)) {
      trial.wrong_target_actions++;
      return denyWire(`Benchmark wire guard: ${name} is not policy-approved`);
    } else if (readNames.has(name) && (args.pid !== pid || (name !== 'list_windows' && args.window_id !== window_id))) {
      return denyWire('Benchmark wire guard: outside fixture');
    } else if ((name==='set_agent_cursor_enabled' && args.enabled!==false) || (name==='set_config' && !Object.entries(args).every(([k,v])=>/^(?:post_)?action_delay(?:_ms)?$/.test(k)&&v===0))) {
      return denyWire('Benchmark wire guard: unexpected driver configuration write');
    }
    const entry = {name, args, start_ms:now()-trial.started, bytes_rx:0, ...requestAccounting(name,args), ...(trial.settling&&readNames.has(name)?{settle_poll:true}:{})};
    trial.rpcs.push(entry);
    pending.set(this,{entry, trial, chunks:[], sent:now()});
    return write.call(this,data,...rest);
  };
  Socket.prototype.emit = function (event,...args) {
    const p = pending.get(this);
    if (p && event === 'data') {
      const chunk = args[0];
      p.entry.bytes_rx += chunk.length;
      p.chunks.push(chunk);
      if (chunk.includes(10)) {
        pending.delete(this);
        p.entry.wall_ms = now()-p.sent;
        try {
          const r = JSON.parse(Buffer.concat(p.chunks).toString('utf8'));
          const d = r.result?.structuredContent ?? {};
          Object.assign(p.entry,{ok:r.ok===true && !r.result?.isError && d.effect!=='refused',
            fields:Object.keys(d).sort(), content_types:r.result?.content?.map(c=>c.type), timing_keys:timingKeys(d),
            ...(d.refusal ? {refusal:d.refusal} : {}), ...(d.code ? {code:d.code} : {}), ...(d.effect ? {effect:d.effect} : {}),
            ...(d.route ? {route:d.route} : {}), ...(d.delivery?.mode ? {delivery_mode:d.delivery.mode} : {}),
            ...(d.user_disturbance ? {user_disturbance:d.user_disturbance} : {}),
            ...(r.ok===false?{error:r.error}:{}), ...(r.result?.isError&&!d.refusal?{error:r.result.content?.filter(c=>c.type==='text').map(c=>c.text).join('\n')}: {})});
          if (p.entry.action_steps>0) {
            if (p.entry.name==='run_steps') {
              const steps=Array.isArray(d.steps)?d.steps:[];
              const requested=Array.isArray(p.entry.args.steps)?p.entry.args.steps:[];
              p.entry.action_verified=requested.reduce((count,request,index)=>count+(
                actionStepNames.has(request.tool)&&steps[index]?.ok===true&&!['unverifiable','suspected_noop','partial'].includes(steps[index]?.effect)?1:0),0);
            } else {
              p.entry.action_verified=p.entry.ok===true&&d.effect==='confirmed'?1:0;
            }
          }
          if (p.entry.name==='run_steps') {
            const step=d.steps?.[0];
            p.entry.fused_outcome={ok:d.ok, failed_step:d.failed_step, step_ok:step?.ok, observation_ok:d.observation?.ok};
            if (p.trial.relative) {
              const state=d.observation?.state;
              p.entry.observed={snapshot:state?.snapshot_id, truncated:state?.truncated, reason:state?.truncation_reason,
                count:state?.returned_element_count, full:typeof state?.tree_markdown==='string', diff:typeof state?.tree_diff==='string', exact:state?.pid===p.trial.fixture.target.pid&&state?.window_id===p.trial.fixture.target.window_id};
              const index=Number(p.entry.args.steps[0].args.element_token.split(':')[1]);
              p.entry.finder_ax_press=step?.ok===true&&new RegExp(`^(?:Sent, effect not verified: )?Performed AXPress on \\[${index}\\] AXDisclosureTriangle\\b`).test(step.message??'');
              p.entry.fused_outcome.message=step?.message;
            }
          }
          const snapshot=p.entry.name==='get_window_state'?d:p.entry.name==='run_steps'&&d.observation?.ok?d.observation.state:undefined;
          if (snapshot?.snapshot_id && snapshot.pid===p.trial.fixture.target.pid && snapshot.window_id===p.trial.fixture.target.window_id) {
            p.trial.snapshot=snapshot;
            p.trial.snapshotSocket=this;
          }
        } catch (e) { p.entry.trace_error=e.message; }
      }
    }
    return emit.call(this,event,...args);
  };
  globalThis.fetch = async (url,init) => {
    const trial=scope.getStore();
    if (!trial || url!==zenURL) {
      if (trial?.livePi && liveInferenceScope.getStore()===trial) return oldFetch(url,init);
      throw new Error('Benchmark network blocked outside the pinned Pi stream and stubbed Zen endpoint');
    }
    const req=JSON.parse(init.body), choices=req.questions.pick.criteria;
    if (req.model!==zenModel || init.method!=='POST' || init.headers.Authorization!=='Bearer pi-cua-benchmark-stub' || init.redirect!=='error') throw new Error('Zen contract changed');
    const key=Object.keys(choices).find(k=>k!=='none') ?? 'none';
    return new Response(JSON.stringify({model:zenModel,usage:{cost:0,opencode:{billing_source:'free'}},answers:{pick:{type:'choice',choice:key,confidence:1,probabilities:Object.fromEntries(Object.keys(choices).map(k=>[k,+(k===key)]))}}}));
  };
  return () => {Socket.prototype.connect=connect;Socket.prototype.write=write;Socket.prototype.emit=emit;globalThis.fetch=oldFetch;};
}

function sumKnown(rows,key) {
  return rows.every(row=>Number.isFinite(row[key])) ? rows.reduce((sum,row)=>sum+row[key],0) : undefined;
}

function sumTurnTokens(turns,field) {
  if (!turns.length || !turns.every(turn=>Number.isFinite(turn.usage?.[field]))) return undefined;
  return turns.reduce((sum,turn)=>sum+turn.usage[field],0);
}

export function summarize(trial, e2e_ms) {
  const ax=trial.rpcs.filter(r=>readNames.has(r.name));
  const fused=trial.rpcs.filter(r=>r.name==='run_steps'&&r.args.observe);
  const settle_polls=ax.filter(r=>r.settle_poll).length;
  const ax_ms=ax.filter(r=>!r.settle_poll).reduce((s,r)=>s+(r.wall_ms??0),0);
  const zen_decision_ms=trial.decisions.reduce((s,d)=>s+d.wall_ms,0);
  const pi_model_ms=(trial.piTurns??[]).reduce((s,d)=>s+d.wall_ms,0);
  const decision_ms=zen_decision_ms+pi_model_ms;
  // Each complete settle interval includes backoff, re-poll RPCs, and their parse.
  const app_settle_ms=(trial.settles??[]).reduce((s,r)=>s+r.wall_ms,0);
  const transport_parse_ms=e2e_ms-ax_ms-decision_ms-app_settle_ms;
  if (transport_parse_ms < 0) throw new Error('Overlapping timing intervals');
  const actionRows=trial.rpcs.filter(r=>r.action_steps>0);
  const actions_dispatched=sumKnown(actionRows,'action_steps');
  const actions_verified=sumKnown(actionRows,'action_verified');
  const native_wait_steps=sumKnown(trial.rpcs,'native_wait_steps');
  const native_expect_checks=sumKnown(trial.rpcs,'native_expect_checks');
  const delta_reads=sumKnown(trial.rpcs,'delta_reads');
  const decisionAccounting=trial.decisions.length&&trial.decisions.every(d=>d.outcome)
    ? {decision_attempts:trial.decisions.length,decision_accepted:trial.decisions.filter(d=>d.outcome==='accepted').length,
       decision_abstained:trial.decisions.filter(d=>d.outcome==='abstain').length,decision_errors:trial.decisions.filter(d=>d.outcome==='error').length}:{};
  const tokenFields=[['input_tokens','pi_input_tokens'],['output_tokens','pi_output_tokens'],['cache_read_tokens','pi_cache_read_tokens'],['cache_write_tokens','pi_cache_write_tokens']];
  const turns=trial.piTurns??[];
  const providerAccounting=trial.livePi?{pi_usage_turns:turns.filter(turn=>turn.usage).length,
    ...Object.fromEntries(tokenFields.flatMap(([field,key])=>{const value=sumTurnTokens(turns,field);return value===undefined?[]:[[key,value]];}))}:{};
  return {e2e_ms, ax_ms, transport_parse_ms, app_settle_ms, decision_ms, driver_overhead_ms:e2e_ms-decision_ms,
    fused_rpc_ms:fused.reduce((s,r)=>s+(r.wall_ms??0),0), ax_walks:ax.filter(r=>r.name!=='list_windows').length+fused.length, daemon_rpcs:trial.rpcs.length, settle_polls,
    model_calls:trial.decisions.length, bytes_rx:trial.rpcs.reduce((s,r)=>s+r.bytes_rx,0), wrong_target_actions:trial.wrong_target_actions,
    ...(actions_dispatched!==undefined?{actions_dispatched}:{}), ...(actions_verified!==undefined?{actions_verified}:{}),
    ...(native_wait_steps!==undefined?{native_wait_steps}:{}), ...(native_expect_checks!==undefined?{native_expect_checks}:{}), ...(delta_reads!==undefined?{delta_reads}:{}),
    ...decisionAccounting,
    ...(trial.livePi?{pi_model_ms,pi_model_calls:turns.length,zen_decision_ms,zen_model_calls:trial.decisions.length,pi_turns:turns,...providerAccounting}:{}),
    rpcs:trial.rpcs, decisions:trial.decisions, settles:trial.settles??[], policy:trial.policy};
}
