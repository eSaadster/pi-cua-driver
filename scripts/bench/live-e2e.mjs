import assert from 'node:assert/strict';
import {liveInferenceScope} from './trace.mjs';

export function safeModelError(error) {
  return String(error?.message??error)
    .replace(/\bBearer\s+[^\s,;"']+/gi,'Bearer [redacted]')
    .replace(/\b(?:sk-[\w-]{16,}|eyJ[\w-]{12,}\.[\w-]+\.[\w-]+)\b/g,'[redacted]')
    .slice(0,700);
}

// Keep only provider-reported counters. Missing or non-numeric counters stay
// unknown (omitted), never zero. Report cache tokens separately; never add them
// to input again because providers may already include them.
export function providerUsage(usage) {
  if (!usage || typeof usage !== 'object') return undefined;
  const fields={input:'input_tokens',output:'output_tokens',cacheRead:'cache_read_tokens',cacheWrite:'cache_write_tokens'};
  const recorded={};
  for (const [source,key] of Object.entries(fields)) {
    if (Number.isFinite(usage[source]) && usage[source] >= 0) recorded[key]=usage[source];
  }
  return Object.keys(recorded).length ? recorded : undefined;
}

// Measure the SDK's original, eager provider stream from invocation until its
// terminal result. Hooks outside the stream (including tool execution) remain
// in the agent's timing, but cannot use the live-provider fetch allowance.
export function measureLivePi(session, trial, pinned) {
  const original=session.agent.streamFunction;
  const turns=trial.piTurns=[];
  session.agent.streamFunction=async (model, context, options)=>{
    assert.equal(model.provider,pinned.provider,'Unexpected live Pi provider');
    assert.equal(model.id,pinned.model,'Unexpected live Pi model');
    assert(turns.length<2,'Live Pi attempted more than the requested tool turn and final answer');
    const start=performance.now();
    const turn={start_ms:start-trial.started,provider:model.provider,model:model.id};
    turns.push(turn);
    const done=()=>{turn.wall_ms=performance.now()-start;};
    try {
      const stream=await liveInferenceScope.run(trial,()=>original(model,context,options));
      void stream.result().then(message=>{
        done();
        turn.stop_reason=message.stopReason;
        turn.usage=providerUsage(message.usage);
        if(message.provider!==pinned.provider||message.model!==pinned.model) turn.error='SDK returned an unpinned model';
        else if(message.stopReason==='error'||message.stopReason==='aborted') turn.error=safeModelError(message.errorMessage??message.stopReason);
      },error=>{done();turn.error=safeModelError(error);});
      return stream;
    } catch(error) {
      done();turn.error=safeModelError(error);throw error;
    }
  };
}
