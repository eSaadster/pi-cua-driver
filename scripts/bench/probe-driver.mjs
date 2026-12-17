import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { prepare, eventually } from './fixtures.mjs';

const manifest=JSON.parse(readFileSync(new URL('./manifest.json',import.meta.url)));
const status=execFileSync('cua-driver',['status'],{encoding:'utf8'});
const path=status.match(/^\s*socket:\s*(.+)$/m)?.[1].trim();
assert(path);
const fixture=await prepare('form',manifest);
let socket, reader;
try {
  socket=createConnection({path});
  socket.setTimeout(20_000,()=>socket.destroy(new Error('RPC timeout')));
  const ready=once(socket,'connect');
  reader=createInterface({input:socket,crlfDelay:Infinity});
  const lines=reader[Symbol.asyncIterator]();
  await ready;
  async function call(name,args={},required=true) {
    const start=performance.now();
    socket.write(JSON.stringify({method:'call',name,args})+'\n');
    const line=(await lines.next()).value;
    const reply=JSON.parse(line), result=reply.result, d=result?.structuredContent??{};
    function shape(value,depth=0) {
      if (!value||typeof value!=='object'||depth>5) return typeof value;
      if (Array.isArray(value)) return value.length?[shape(value[0],depth+1)]:[];
      return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,shape(v,depth+1)]));
    }
    console.log(JSON.stringify({name,ms:performance.now()-start,bytes:Buffer.byteLength(line)+1,
      envelope:Object.keys(reply), result:Object.keys(result??{}), content_types:result?.content?.map(c=>c.type), fields:shape(d),
      effect:d.effect, refused:d.refusal??d.code}));
    if(required) assert(reply.ok&&!result?.isError&&d.effect!=='refused',`${name}: ${d.refusal?.message??d.reason??reply.error}`);
    return d;
  }
  const read=()=>call('get_window_state',{...fixture.target,include_screenshot:false});
  const token=(snap,control)=>{
    const line=snap.tree_markdown.split('\n').find(x=>x.includes(control));
    const index=line?.match(/\[(\d+)\]/)?.[1];
    return index===undefined?undefined:`${snap.snapshot_id}:${index}`;
  };
  const first=await read();
  const field=token(first,'AXTextField "Fixture Code"');
  assert(field);
  await call('set_value',{...fixture.target,element_token:field,value:manifest.fixtures.form.code,post_action_wait:'none'});
  const button=await eventually(async()=>token(await read(),'AXButton "Continue to Options"'));
  await call('click',{...fixture.target,element_token:button,post_action_wait:'none'});
  const link=await eventually(async()=>token(await read(),'AXLink "Choose Blue"'));
  const fused=await call('run_steps',{...fixture.target,steps:[{tool:'click',args:{element_token:link,post_action_wait:'none'}}],
    observe:{include_screenshot:false,since:null}});
  assert(fused.executed===1 && fused.failed_step===null && fused.observation?.ok===true);
} finally {reader?.close();socket?.destroy();await fixture.cleanup();}
