import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';

// Independent control socket. The implicit session is shared by the driver,
// not by a particular connection. Never include a public session override here.
export async function openDaemonProbe(path) {
  const socket=createConnection({path,timeout:10_000});
  const connected=once(socket,'connect');
  socket.on('timeout',()=>socket.destroy(new Error('Benchmark control RPC timed out')));
  const reader=createInterface({input:socket,crlfDelay:Infinity});
  const lines=reader[Symbol.asyncIterator]();
  let busy=false;
  try {await connected; socket.setTimeout(0);} catch (e) {reader.close();socket.destroy();throw e;}
  async function call(name,args={},allowFailure=false) {
    assert(!busy,'Benchmark control socket calls must be sequential');
    if(socket.destroyed)throw new Error('Benchmark control socket is closed');
    busy=true;
    // The controller is intentionally idle during fixture and timed work.
    // Bound only a pending control call, not the time between calls.
    socket.setTimeout(10_000);
    try {
      const start=performance.now();
      socket.write(JSON.stringify({method:'call',name,args})+'\n');
      const {value}=await lines.next();
      const end=performance.now();
      if(value===undefined)throw new Error(`Benchmark control socket closed during ${name}`);
      const reply=JSON.parse(value), details=reply.result?.structuredContent??{};
      const ok=reply.ok===true&&!reply.result?.isError&&details.effect!=='refused';
      if(!ok&&!allowFailure)throw new Error(`${name}: ${details.refusal?.message??details.message??details.reason??reply.error??'driver refusal'}`);
      return {ok,details,wall_ms:end-start,bytes_rx:Buffer.byteLength(value)+1,started_ms:start,ended_ms:end};
    } finally {socket.setTimeout(0);busy=false;}
  }
  async function cursorState() {
    const {details}=await call('get_agent_cursor_state');
    assert.equal(typeof details.enabled,'boolean','Driver did not report the implicit cursor state');
    return details.enabled;
  }
  async function setCursor(enabled) {
    assert.equal(typeof enabled,'boolean');
    const {details}=await call('set_agent_cursor_enabled',{enabled});
    assert.equal(details.enabled,enabled,'Driver did not accept the cursor override');
    assert.equal(await cursorState(),enabled,'Implicit cursor verification failed');
    return enabled;
  }
  return {call,cursorState,setCursor,close(){reader.close();socket.destroy();}};
}
