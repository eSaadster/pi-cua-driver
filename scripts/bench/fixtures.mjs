import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { finderDisclosure, uniqueFinderFolder } from './finder-rows.mjs';

const exec = promisify(execFile);
export async function control(name, args = {}) {
  const { stdout } = await exec('cua-driver', ['call', name, JSON.stringify(args)], {timeout: 20_000, maxBuffer: 8 * 1024 * 1024});
  return JSON.parse(stdout);
}
export async function eventually(probe, timeout = 15_000) {
  const end = performance.now() + timeout;
  let last;
  do {
    try { const result = await probe(); if (result) return result; } catch (e) { last = e.message; }
    await sleep(120);
  } while (performance.now() < end);
  throw new Error(`Fixture readiness timeout${last ? `: ${last}` : ''}`);
}
const addressMatches = (tree,url) => {
  const value = tree.match(/AXTextField "Address and search bar"\s*=\s*"([^"]+)"/)?.[1];
  return value === url || (url.startsWith('http://') && value === url.slice(7));
};
const title = (role, title) => ({role, title});
const press = (role, name) => ({action:'press', target:title(role, name)});
const page = (tab, body) => `<!doctype html><meta charset=utf-8><link rel=icon href=data:,><title>${tab}</title>${body}`;

async function closeChrome(holder) {
  try {
    if (holder.pid) {
      let command;
      try { command=(await exec('ps',['-p',String(holder.pid),'-o','command='])).stdout; } catch (e) { if (e.code!==1) throw e; }
      if (command) {
        if (!command.includes(`--user-data-dir=${holder.profile} `)) throw new Error('Refusing to signal unproven Chrome PID');
        try {process.kill(holder.pid,'SIGTERM');} catch (e) {if (e.code!=='ESRCH') throw e;}
        await eventually(()=>{try {process.kill(holder.pid,0);return false;} catch (e) {return e.code==='ESRCH';}},5000);
      }
    }
  } finally {
    if (holder.server?.listening) await new Promise(resolve=>{holder.server.close(resolve);holder.server.closeAllConnections();});
    if (holder.dir) await rm(holder.dir,{recursive:true,force:true});
  }
}
export async function createWarmChrome() {
  const dir=await mkdtemp('/tmp/pi-cua-bench-profile-');
  const holder={dir,profile:join(dir,'profile'),close:()=>closeChrome(holder)};
  return holder;
}

const legacyControl = control;

export async function prepare(kind, manifest, pool, control = legacyControl) {
  const started = performance.now();
  const dir = await mkdtemp('/tmp/pi-cua-bench-');
  const nonce = basename(dir);
  const tab = `Benchmark ${nonce}`;
  const logs = [];
  let startHits=0;
  const gradeSession = `grader-${nonce}`;
  const chrome=pool??{profile:join(dir,'profile')};
  let finderPid, finderWindow;
  const {goal, injectedDelayMs, code, option} = manifest.fixtures[kind];
  let allow, done, initial, target, expectedEvents, url;
  let reset='launch';
  if (kind === 'form') {
    allow = [ {action:'set_value', target:title('AXTextField','Fixture Code'), value:code},
      press('AXButton','Continue to Options'), press('AXLink','Choose Blue'), press('AXButton','Open Review') ];
    done = {target:title('AXHeading','Fixture Review')};
    initial = 'Fixture Code';
    expectedEvents = [['options', code, null], ['choice',code,option], ['review',code,option]];
  } else if (kind === 'delayed') {
    allow = [press('AXButton','Start Stage One'), press('AXButton','Start Stage Two')];
    done = {target:title('AXHeading','Fixture Verified')};
    initial = 'Start Stage One';
    expectedEvents = [['one', null, null], ['two', null, null]];
  } else {
    allow = ['BranchOne','BranchTwo','BranchThree'].map(folder=>({action:'disclose',folder,windowTitle:nonce}));
    done = {target:{role:'AXTextField'}, value:`Leaf-${nonce}`};
    initial = 'BranchOne';
  }
  const state = () => control('get_window_state', {...target, session:gradeSession, include_screenshot:false,
    ...(kind==='finder'&&control!==legacyControl?{max_elements:2000}:{})});
  const rootOK = snap => snap.pid === target.pid && snap.window_id === target.window_id && snap.window_title === (kind==='finder'?nonce:tab);
  async function cleanup() {
    if (kind!=='finder') {
      chrome.handler=undefined;
      if (!pool) await closeChrome(chrome);
    }
    let cleanup_note;
    if (finderPid && finderWindow) {
      try {
        // Structured AX exposes AXCloseButton subrole, omitted from Markdown.
        // Prove the fixture title, window, and exact child before pressing it.
        const list = () => control('list_windows',{pid:finderPid}).then(r=>r.windows.find(w=>w.window_id===finderWindow));
        const found = await list();
        if (found) {
          const base={pid:finderPid,window_id:finderWindow,session:gradeSession};
          const s=await control('get_window_state',{...base,include_screenshot:false,tree_format:'elements'});
          if (s.pid!==finderPid || s.window_id!==finderWindow || s.window_title!==found.title) throw new Error('Finder AX title or identity mismatch');
          if (found.title!==nonce) throw new Error('Finder window left the fixture; refusing cleanup action');
          const root=s.elements?.find(x=>x.role==='AXWindow'&&x.title===found.title&&x.depth===0);
          const buttons=s.elements?.filter(x=>root && x.role==='AXButton' && x.subrole==='AXCloseButton' && x.parent_index===root.element_index && x.enabled===true);
          if (buttons?.length!==1 || !buttons[0].element_token) throw new Error('No unique AXCloseButton in fixture');
          await control('click',{...base,element_token:buttons[0].element_token,post_action_wait:'none'});
          await eventually(async()=>!(await list()),3000);
        }
      } catch (e) { cleanup_note = `Did not close Finder fixture '${nonce}' (${finderWindow}): ${e.stderr?.trim() || e.message}`; }
    }
    await rm(dir, {recursive:true, force:true});
    return cleanup_note;
  }
  try {
    if (kind === 'finder') {
      await mkdir(join(dir,'BranchOne','BranchTwo','BranchThree',`Leaf-${nonce}`), {recursive:true});
      const apps = await control('list_apps');
      const finder = (apps.apps ?? []).find(a => a.bundle_id === 'com.apple.finder' && a.pid);
      if (!finder) throw new Error('Finder is not in running app list');
      const before = new Set((await control('list_windows',{pid:finder.pid})).windows.map(w => w.window_id));
      const launch = await control('launch_app',{bundle_id:'com.apple.finder', urls:[pathToFileURL(`${dir}/`).href]});
      if (launch.pid !== finder.pid) throw new Error('Finder changed process during setup');
      finderPid = finder.pid;
      const w = await eventually(async () => (await control('list_windows',{pid:finderPid})).windows.find(w => !before.has(w.window_id) && w.layer === 0 && w.title === nonce));
      finderWindow = w.window_id;
      target = {pid:finderPid, window_id:finderWindow};
      // AXPress on the disclosure never depends on Finder's display geometry.
      const view=await eventually(async()=>{
        const s=await state();return rootOK(s)&&s.tree_markdown?.includes(initial)&&s;
      });
      if(!view.tree_markdown.includes('AXOutline (list view)')) {
        const base={...target,session:gradeSession,include_screenshot:false};
        const snap=await control('get_window_state',{...base,max_elements:1200,tree_format:'elements'});
        const radios=snap.elements?.filter(e=>e.role==='AXRadioButton'&&[e.label,e.title,e.description].includes('list view')&&e.actions?.includes('AXPress'));
        if(!rootOK(snap)) throw new Error('List View setup lost exact Finder identity');
        if(radios?.length===1&&radios[0].element_token) {
          const change=await control('click',{...target,session:gradeSession,element_token:radios[0].element_token,post_action_wait:'none'});
          if(change.route!=='accessibility'||change.user_disturbance)throw new Error('List View setup did not use a clean accessibility route');
        } else {
          // A narrow background Finder window may omit its toolbar. The driver
          // exposes the same native View menu item with an exact window target.
          await control('invoke_menu',{...target,session:gradeSession,path:['View','as List'],delivery_mode:'background'});
        }
      }
    } else {
      chrome.handler=async (req,res) => {
        const u = new URL(req.url, 'http://127.0.0.1');
        const [empty, run, route] = u.pathname.split('/');
        if (empty !== '' || run !== nonce || !route) { res.writeHead(404).end(); return; }
        if (route==='start') startHits++;
        res.setHeader('Cache-Control','no-store');
        res.setHeader('Content-Type','text/html; charset=utf-8');
        const record = () => logs.push({route, code:u.searchParams.get('code'), option:u.searchParams.get('option'), received_ms: performance.now()});
        if (kind === 'form') {
          const prefix = `/${nonce}`;
          if (route === 'start') return res.end(page(tab, `<form action="${prefix}/options"><input aria-label="Fixture Code" name="code"><button>Continue to Options</button></form>`));
          if (!['options','choice','review'].includes(route)) return res.writeHead(404).end();
          record();
          // Encode captured query data before including it in markup.
          const value = encodeURIComponent(u.searchParams.get('code') ?? '');
          if (route === 'options') return res.end(page(tab, `<a href="${prefix}/choice?code=${value}&amp;option=blue">Choose Blue</a>`));
          if (route === 'choice') return res.end(page(tab, `<form action="${prefix}/review"><input type=hidden name=code value="${value}"><input type=hidden name=option value=blue><button>Open Review</button></form>`));
          return res.end(page(tab, '<h1>Fixture Review</h1>'));
        }
        if (route === 'start') return res.end(page(tab, `<main><button onclick="advance('one')">Start Stage One</button></main><script>async function advance(stage){const r=await fetch('/${nonce}/'+stage); if(r.ok)document.querySelector('main').innerHTML=await r.text();}</script>`));
        if (route !== 'one' && route !== 'two') return res.writeHead(404).end();
        record();
        const event = logs.at(-1);
        await sleep(injectedDelayMs);
        event.released_ms = performance.now();
        return res.end(route === 'one' ? `<button onclick="advance('two')">Start Stage Two</button>` : '<h1>Fixture Verified</h1>');
      };
      if (!chrome.server) {
        chrome.server=createServer((req,res)=>{
          if (!chrome.handler) return res.writeHead(404).end();
          void chrome.handler(req,res).catch(()=>{if(!res.headersSent)res.writeHead(500);res.end();});
        });
        await new Promise((resolve,reject) => {chrome.server.once('error',reject);chrome.server.listen(0,'127.0.0.1',resolve);});
      }
      url=`http://127.0.0.1:${chrome.server.address().port}/${nonce}/start`;
      if (!chrome.target) {
        const launch = await control('launch_app',{bundle_id:'com.google.Chrome', creates_new_application_instance:true,
          additional_arguments:[`--user-data-dir=${chrome.profile}`,'--no-first-run','--no-default-browser-check','--disable-background-networking',...manifest.chrome.readinessFlags,url]});
        const {stdout}=await exec('ps',['-p',String(launch.pid),'-o','command=']);
        if (!stdout.includes(`--user-data-dir=${chrome.profile} `)) throw new Error('Could not prove separate Chrome profile and PID');
        chrome.pid=launch.pid;
        const w=await eventually(async()=>(await control('list_windows',{pid:chrome.pid})).windows.find(w=>w.layer===0&&w.title===tab));
        target=chrome.target={pid:chrome.pid,window_id:w.window_id};
      } else {
        reset='ax-omnibox';
        target=chrome.target;
        const {stdout}=await exec('ps',['-p',String(target.pid),'-o','command=']);
        if (!stdout.includes(`--user-data-dir=${chrome.profile} `)) throw new Error('Could not prove warm Chrome PID');
        const windows=(await control('list_windows',{pid:target.pid})).windows.filter(w=>w.layer===0&&w.title);
        if (windows.length!==1||windows[0].window_id!==target.window_id||windows[0].title!==chrome.lastTitle) throw new Error('Warm Chrome lost its exact fixture window');
        const address=async expected=>{
          const s=await control('get_window_state',{...target,session:gradeSession,include_screenshot:false,tree_format:'elements'});
          const fields=s.elements?.filter(e=>e.role==='AXTextField'&&e.title==='Address and search bar');
          if(s.pid!==target.pid||s.window_id!==target.window_id||s.window_title!==chrome.lastTitle||fields?.length!==1||!fields[0].element_token) throw new Error('Warm Chrome omnibox identity mismatch');
          if (expected&&fields[0].value!==expected) throw new Error('Warm Chrome omnibox value did not commit to AX');
          return fields[0].element_token;
        };
        const a={...target,session:gradeSession,post_action_wait:'none'};
        await control('set_value',{...a,element_token:await address(),value:url});
        await control('press_key',{...a,element_token:await address(url),key:'return'});
      }
    }
    let readiness;
    const ready = await eventually(async () => {
      const s = await state(), tree=s.tree_markdown??'';
      readiness={exact_root:rootOK(s), initial_control:tree.includes(initial), action_requests:logs.length,
        ...(kind==='finder' ? {list:tree.includes('AXOutline (list view)'), first_triangle:finderDisclosure(tree,initial), collapsed:!['BranchTwo','BranchThree',done.value].some(folder=>uniqueFinderFolder(tree,folder))} :
          {start_requests:startHits, web_area:tree.includes('AXWebArea'), exact_address:addressMatches(tree,url), returned_title:s.window_title, degraded_reason:s.degraded_reason})};
      if (!readiness.exact_root||!readiness.initial_control||readiness.action_requests) return;
      if (kind==='finder' ? (!readiness.list||readiness.first_triangle===undefined||!readiness.collapsed) : (startHits!==1||!readiness.web_area||!readiness.exact_address)) return;
      return s;
    },kind==='finder'?15_000:30_000).catch(e=>{e.message+=`; last readiness: ${JSON.stringify(readiness??null)}`;throw e;});
    if (kind!=='finder') chrome.lastTitle=tab;
    return {target, allow, done, goal, initial, launch_reset_ms:performance.now()-started,
      fixture_injected_delay_ms:injectedDelayMs*(manifest.fixtures[kind].delayedStages ?? 0), cleanup,
      readiness:{title:ready.window_title, pid:ready.pid, window_id:ready.window_id, start_requests:startHits, reset},
      async grade() {
        let snap;
        // Bounded only for independent grading. Not included in timed task.
        for (let i=0;i<5;i++) {
          snap = await state();
          if (rootOK(snap) && (kind==='finder'?uniqueFinderFolder(snap.tree_markdown,done.value):snap.tree_markdown?.includes(done.target.title))) break;
          await sleep(100);
        }
        const tree = snap.tree_markdown ?? '';
        const ax_ok = rootOK(snap) && (kind==='finder' ? [...allow.map(x=>x.folder),done.value].every(folder=>uniqueFinderFolder(tree,folder)) : tree.includes(done.target.title));
        const seen = logs.map(({route,code,option})=>[route,code,option]);
        const events_ok = kind === 'finder' || JSON.stringify(seen) === JSON.stringify(expectedEvents);
        const review = new URL(kind === 'form' ? 'review' : 'start',url ?? 'http://127.0.0.1/');
        if (kind === 'form') { review.searchParams.set('code',code); review.searchParams.set('option',option); }
        const url_ok = kind === 'finder' || addressMatches(tree,review.href);
        const finder_rows=kind==='finder'?tree.split('\n').filter(s=>/AXDisclosureTriangle|AXTextField = "(?:Branch(?:One|Two|Three)|Leaf-)/.test(s)):undefined;
        const browser_state=kind==='finder'?undefined:{exact_root:rootOK(snap), web_area:tree.includes('AXWebArea'), visible_controls:allow.flatMap(({target:t})=>tree.includes(`${t.role} "${t.title}"`)?[t.title]:[])};
        return {pass:ax_ok && events_ok && url_ok, ax_ok, events_ok, url_ok, server_events:logs, finder_rows, browser_state};
      }
    };
  } catch (e) {
    try { const note = await cleanup(); if (note) e.message += `; ${note}`; } catch (cleanupError) { e.message += `; cleanup: ${cleanupError.message}`; }
    throw e;
  }
}
