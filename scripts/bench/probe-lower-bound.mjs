import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {openDaemonProbe} from './daemon-probe.mjs';
import {prepare,createWarmChrome} from './fixtures.mjs';
import {finderDisclosure} from './finder-rows.mjs';
const manifest=JSON.parse(readFileSync(new URL('./manifest.json',import.meta.url)));
const path=execFileSync('cua-driver',['status'],{encoding:'utf8'}).match(/^\s*socket:\s*(.+)$/m)[1].trim();
const rpc=await openDaemonProbe(path),initial=await rpc.cursorState();
const log=(key,r,more={})=>console.log(JSON.stringify({key,ms:r.wall_ms,bytes:r.bytes_rx,ok:r.ok,...more}));
const targetFor=(tree,title)=>tree.split('\n').find(l=>l.includes(`"${title}"`))?.match(/\[(\d+)\]/)?.[1];
const samples=Number(process.argv[2]??5);
try {
 await rpc.setCursor(false);
 for(const kind of (process.argv.slice(3).length?process.argv.slice(3):['finder','form','delayed'])){
  const pool=kind==='finder'?undefined:await createWarmChrome();
  try {
   for(let i=0;i<samples;i++){
    const fixture=await prepare(kind,manifest,pool), t=fixture.target;
    try {
     const read=(diff=false)=>rpc.call('get_window_state',{...t,include_screenshot:false,...(diff?{since:'latest'}:{})});
     const act=(name,s,index,options)=>rpc.call(name,{...t,element_token:`${s.details.snapshot_id}:${index}`,...options});
     let s=await read();log(`${kind}/launch-reset`,{wall_ms:fixture.launch_reset_ms,ok:true});
     if(kind!=='delayed'){
      for(const diff of (i%2?[true,false]:[false,true])){const r=await read(diff);log(`${kind}/unchanged/${diff?'diff':'full'}`,r,{since:r.details.since_status});}
      s=await read();
     }
     if(kind==='finder'){
      const order=i%2?['default','none']:['none','default'];
      for(const [j,wait] of order.entries()){
       const index=finderDisclosure(s.details.tree_markdown,fixture.allow[j].folder);
       if(index===undefined)throw new Error('Finder disclosure missing');
       const a=await act('click',s,index,{post_action_wait:wait});
       if(a.details.route!=='accessibility')throw new Error('Non-AX Finder delivery');
       log(`finder/click/${wait}`,a);
       const diff=(i+j)%2===0;const after=await read(diff);
       log(`finder/changed/${diff?'diff':'full'}`,after,{since:after.details.since_status});
       s=diff?await read():after;
      }
     } else {
      if(kind==='form'){
       const a=await act('set_value',s,targetFor(s.details.tree_markdown,'Fixture Code'),{post_action_wait:'none',value:manifest.fixtures.form.code});log('form/set_value/none',a);s=await read();
      }
      const button=kind==='form'?'Continue to Options':'Start Stage One', next=kind==='form'?'Choose Blue':'Start Stage Two';
      const a=await act('click',s,targetFor(s.details.tree_markdown,button),{post_action_wait:'none'});log(`${kind}/click/none`,a);
      const diff=kind==='form'&&i%2===0;
      let r=await read(diff);log(`${kind}/first-successor/${diff?'diff':'full'}`,r,{since:r.details.since_status});
      const deadline=a.started_ms+2500;
      while(!(r.details.tree_markdown??r.details.tree_diff??'').includes(next)&&performance.now()<deadline)r=await read();
      const ready=(r.details.tree_markdown??r.details.tree_diff??'').includes(next);
      log(`${kind}/action-start-to-ready`,{wall_ms:r.ended_ms-a.started_ms,ok:ready});
      log(`${kind}/action-return-to-ready`,{wall_ms:r.ended_ms-a.ended_ms,ok:ready});
     }
    } catch(e){console.log(JSON.stringify({kind,i,error:e.message}));}
    finally {try {const note=await fixture.cleanup(); if(note)console.log(JSON.stringify({kind,i,error:note}));} catch(e){console.log(JSON.stringify({kind,i,error:e.message}));}}
   }
  } finally {await pool?.close();}
 }
} finally {try {await rpc.setCursor(initial);} finally {rpc.close();}}
