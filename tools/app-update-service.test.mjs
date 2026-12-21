import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import ts from 'typescript';
import { BehaviorSubject } from 'rxjs';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const baseline=process.argv.includes('--baseline');
const sourcePath='src/app/core/services/update.service.ts';
const source=baseline?execFileSync('git',['show','96b724cc07a7edb7a94d093d909e56424d573eaf:'+sourcePath],{cwd:root,encoding:'utf8',windowsHide:true}):fs.readFileSync(path.join(root,sourcePath),'utf8');
const compiled=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020,experimentalDecorators:true}}).outputText;
const register=(name,fn)=>test(name,{skip:baseline&&!name.startsWith('ordinary check'),timeout:5000},fn);
const deferred=()=>{let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return{promise,resolve,reject};};
const turn=()=>new Promise(resolve=>setImmediate(resolve));
function harness(options={}) {
 const active={id:'builtin',version:'1.0',status:'success',checksum:''};
 const candidate={id:'cache-new',version:'2.0',status:'pending',checksum:''};
 const calls=[],events=new Map(); let saved=options.saved??null,activeListener;
 const native={
  current:async()=>({bundle:active}),list:async()=>({bundles:[active]}),getNextBundle:async()=>undefined,
  isAutoUpdateEnabled:async()=>({enabled:options.nativeAuto??false}),
  getLatest:async()=>{calls.push(['getLatest']);return{version:'2.0',url:'https://updates.example.invalid/update',sessionKey:'synthetic-session',manifest:[{file_name:'index.html',file_hash:'synthetic-hash',download_url:'https://updates.example.invalid/index'}]};},
  download:async params=>{calls.push(['download',params]);return candidate;},
  next:async params=>{calls.push(['next',params]);},reload:async()=>{calls.push(['reload']);},
  addListener:async(name,callback)=>{events.set(name,callback);return{remove:async()=>{events.delete(name);calls.push(['remove',name]);}};},
 };
 // Manual-feed fixtures explicitly model a host with a verified native endpoint.
 const host={manualFeedVerified:true,available:()=>options.available??true,readPreference:()=>saved,writePreference:value=>{saved=value;calls.push(['preference',value]);},onActive:async callback=>{activeListener=callback;callback(options.active??true);return{remove:async()=>calls.push(['remove-active'])};}};
 const module={exports:{}};
 const context=vm.createContext({console,Promise,setTimeout,clearTimeout});
 const require=name=>{
  if(name==='@angular/core')return{Injectable:()=>x=>x,Inject:()=>()=>{}};
  if(name==='rxjs')return{BehaviorSubject};
  if(name==='./app-updater.port')return{APP_UPDATER:{},APP_UPDATE_HOST:{}};
  if(name==='@capacitor/app')return{App:{getInfo:async()=>({version:'1.0'})}};
  if(name==='@ionic/angular/standalone'||name==='@angular/common/http'||name==='src/app/configs/app.config')return{};
  throw Error('Unexpected runtime dependency '+name);
 };
 vm.runInContext('(function(require,module,exports){'+compiled+'\n})',context,{filename:sourcePath})(require,module,module.exports);
 const service=new module.exports.UpdateService(native,host);
 return{service,native,host,active,candidate,calls,events,get saved(){return saved;},pause:()=>activeListener(false),resume:()=>activeListener(true)};
}
register('ordinary check uses the native configured feed and reports availability',async()=>{
 const h=harness();const result=await h.service.checkForUpdate();assert.equal(result,true);assert.equal(h.calls.filter(c=>c[0]==='getLatest').length,1);
});
register('verified manual mode has no eager query and preserves native mode',async()=>{
 const h=harness();await h.service.init();assert.equal(h.service.state.automatic,false);assert.equal(h.calls.length,0);
 const legacy=harness({nativeAuto:true});await legacy.service.init();assert.equal(legacy.service.state.nativeAutomatic,true);assert.equal(await legacy.service.setAutomatic(false),false);await legacy.service.checkUpdate();assert.equal(legacy.calls.length,0);
});
register('unsupported host never calls the native plugin',async()=>{
 const h=harness({available:false});h.native.current=()=>{throw Error('must not call');};await h.service.init();await h.service.checkUpdate();assert.equal(h.service.state.phase,'unsupported');assert.equal(h.calls.length,0);
});
register('native plugin presence alone cannot authorize an unconfigured channel even with a saved preference',async()=>{
 for (const saved of [true,null]) {
  const h=harness({saved});delete h.host.manualFeedVerified;
    h.native.list=async()=>{throw Error('no feed must not inspect cached updates');};
    h.native.getNextBundle=async()=>{throw Error('no feed must not invoke native next reconciliation');};
    h.host.readPreference=()=>{throw Error('no feed must not use a local opt-in');};
  h.native.triggerUpdateCheck=async()=>{h.calls.push(['trigger']);return{status:'queued',queued:true};};
  await h.service.init();await turn();
  await h.service.checkUpdate(true);await h.service.downloadUpdate(true);await h.service.applyUpdate();
  assert.equal(await h.service.setAutomatic(true),false);
  assert.equal(h.service.state.currentVersion,'1.0');
  assert.equal(h.service.state.phase,'unsupported');assert.equal(h.service.state.supported,false);
  assert.equal(h.service.state.automatic,null);assert.deepEqual(h.calls,[]);
 }
});
register('startup sees the native selection made before the final listener was attached',async()=>{
 const h=harness({nativeAuto:true}),add=h.native.addListener;
 let scheduled=false;
 h.native.list=async()=>({bundles:[scheduled?h.candidate:{...h.candidate,status:'downloading'}]});
 h.native.getNextBundle=async()=>scheduled?h.candidate:null;
 h.native.addListener=async(name,cb)=>{
  if(name==='setNext')scheduled=true; // The bridge does not retain this event.
  return add(name,cb);
 };
 await Promise.all([h.service.init(),h.service.init()]);
 assert.equal(h.events.size,9);
 assert.equal(h.service.state.phase,'ready');assert.equal(h.service.state.nativeWorking,false);
 assert.equal(h.service.state.availableVersion,h.candidate.version);
 assert.deepEqual(h.calls,[]);h.service.ngOnDestroy();
});
register('a native selection during the initial raw list is reconciled even when the first pair disagrees',async()=>{
 const h=harness({nativeAuto:true}),first=deferred();let reads=0;
 h.native.list=async()=>++reads===1?first.promise:{bundles:[h.candidate]};
 h.native.getNextBundle=async()=>h.candidate;
 const opening=h.service.init();await turn();
 h.events.get('setNext')?.({bundle:{...h.candidate,id:'do-not-use'}});
 first.resolve({bundles:[{...h.candidate,status:'downloading'}]});
 await opening;await turn();
 assert.equal(h.service.state.phase,'ready');assert.equal(h.service.state.availableVersion,'2.0');
 assert.deepEqual(h.calls,[]);h.service.ngOnDestroy();
});
register('a confirmed native next is visible even with unrelated historical work in the raw list',async()=>{
 for(const status of ['downloading','deleting']){
  const h=harness({nativeAuto:true});
  h.native.list=async()=>({bundles:[{...h.candidate,id:'older-job',version:'1.5',status},h.candidate]});
  h.native.getNextBundle=async()=>h.candidate;
  await h.service.init();await h.service.refreshStatus();
  assert.equal(h.service.state.phase,'ready');assert.equal(h.service.state.availableVersion,'2.0');
  assert.equal(h.service.state.nativeWorking,true);
  await h.service.checkUpdate(true);await h.service.applyUpdate();
  assert.deepEqual(h.calls,[]);h.service.ngOnDestroy();
 }
});
register('a terminal native selection can be checked again without applying or deleting it',async()=>{
 for(const status of ['error','deleted']){
  const h=harness({nativeAuto:true}),bad={...h.candidate,status,checksum:'a'.repeat(64)};
  h.native.list=async()=>({bundles:[bad]});h.native.getNextBundle=async()=>bad;
  h.native.triggerUpdateCheck=async()=>{h.calls.push(['trigger']);return{status:'queued',queued:true};};
  await h.service.init();
  assert.equal(h.service.state.currentVersion,h.active.version);
  assert.equal(h.service.state.error,'apply');assert.equal(h.service.state.availableVersion,'');
  assert.equal(h.events.size,9);assert.deepEqual(h.calls,[]);
  await h.service.applyUpdate();await h.service.checkUpdate(true);
  assert.deepEqual(h.calls,[['trigger']]);
  const newer={...h.candidate,id:'fresh-copy',version:'3.0'};
  h.native.list=async()=>({bundles:[bad,newer]});h.native.getNextBundle=async()=>newer;
  h.events.get('setNext')({bundle:bad});await turn();
  assert.equal(h.service.state.phase,'ready');assert.equal(h.service.state.availableVersion,'3.0');
  h.service.ngOnDestroy();
 }
});
register('unverified terminal selections cannot be ignored for a new check',async()=>{
 for(const mode of ['missing','duplicate','checksum','version','status','active','manual']){
  const h=harness({nativeAuto:mode!=='manual'});
  const bad={...(mode==='active'?h.active:h.candidate),status:'error',checksum:'a'.repeat(64)};
  const list=mode==='missing'?[]:mode==='duplicate'?[bad,bad]:
   mode==='checksum'?[{...bad,checksum:'b'.repeat(64)}]:mode==='version'?[{...bad,version:'3.0'}]:
   mode==='status'?[{...bad,status:'pending'}]:[bad];
  h.native.list=async()=>({bundles:list});h.native.getNextBundle=async()=>bad;
  h.native.triggerUpdateCheck=async()=>{h.calls.push(['trigger']);return{status:'queued',queued:true};};
  await h.service.init();assert.equal(h.service.state.error,'read',mode);
  await h.service.checkUpdate(true);await h.service.applyUpdate();
  assert.deepEqual(h.calls,[],mode);h.service.ngOnDestroy();
 }
});
register('a native foreground check uses one native queue and never treats enqueue as current',async()=>{
 for(const status of ['queued','already_running']){
  const h=harness({nativeAuto:true});delete h.host.manualFeedVerified;
  h.native.triggerUpdateCheck=async()=>{h.calls.push(['trigger']);return{status,queued:status==='queued'};};
  await h.service.init();await h.service.checkUpdate();
  assert.deepEqual(h.calls,[]);
  await Promise.all([h.service.checkUpdate(true),h.service.checkUpdate(true)]);
  await h.service.checkUpdate(true);
  assert.deepEqual(h.calls,[['trigger']]);assert.equal(h.service.state.phase,'checking');
  h.events.get('updateCheckResult')({kind:'up_to_date',bundle:{...h.active,id:'stale'}});
  assert.equal(h.service.state.phase,'checking');
  h.events.get('updateCheckResult')({kind:'up_to_date',bundle:h.active});
  assert.equal(h.service.state.phase,'current');
  h.service.ngOnDestroy();
 }
});
for (const arrival of ['register', 'snapshot', 'alone', 'after']) {
 register('automatic check can fail for the running version without any download: '+arrival,async()=>{
  const h=harness({nativeAuto:true}), add=h.native.addListener, list=h.native.list;
  Object.assign(h.active,{id:'verified',version:'3.0.154',checksum:'verified-content'});
  const fail=()=>{
   if(arrival!=='alone') h.events.get('updateCheckResult')?.({kind:'failed',bundle:h.active,version:h.active.version});
   h.events.get('downloadFailed')({version:h.active.version});
  };
  h.native.addListener=async(name,cb)=>{
   const handle=await add(name,cb);
   if(arrival==='register'&&name==='downloadFailed') fail();
   return handle;
  };
  let first=true;
  h.native.list=async()=>{
   if(first&&['snapshot','alone'].includes(arrival))fail();
   first=false;return {bundles:[...(await list()).bundles,{...h.candidate,version:'3.0.75'}]};
  };
  await h.service.init();
  if(arrival==='after') h.events.get('downloadFailed')({version:h.active.version});
  for(let step=0;step<2;step++){
   assert.equal(h.service.state.currentVersion,h.active.version);
   assert.equal(h.service.state.error,'check');
   assert.equal(h.service.state.phase,'error');
   assert.equal(h.service.state.nativeWorking,false);
   await h.service.refreshStatus();
  }
  assert.deepEqual(h.calls,[]);h.service.ngOnDestroy();
 });
}
for(const kind of ['up_to_date','failed','stale','other-download','same-version-worker','activation','selected']) {
 register('first native snapshot reconciles check events without hiding actual work: '+kind,async()=>{
  const h=harness({nativeAuto:true});
  const add=h.native.addListener;
  let delivered=false;
  h.native.addListener=async(name,cb)=>{
   const handle=await add(name,cb);
   if (name==='updateCheckResult' && (kind==='failed'||kind==='up_to_date')) {
    delivered=true;cb({kind,bundle:h.active});
   }
   return handle;
  };
  h.native.list=async()=>{
   if(!delivered){
    delivered=true;
    h.events.get('updateCheckResult')({kind:'failed',bundle:kind==='stale'?{...h.active,id:'elsewhere'}:h.active});
    if(kind==='other-download') h.events.get('downloadFailed')({version:h.candidate.version});
    if(kind==='same-version-worker'){
     h.events.get('download')({percent:13});
     h.events.get('downloadFailed')({version:h.active.version});
    }
    if(kind==='activation') h.events.get('updateFailed')({bundle:h.active});
    if(kind==='selected') h.events.get('downloadFailed')({version:h.active.version});
   }
   return {bundles:[h.active,h.candidate]};
  };
  if(kind==='selected') h.native.getNextBundle=async()=>h.candidate;
  await h.service.init();await turn();
  const expected={up_to_date:'current',failed:'check',stale:'idle','other-download':'download','same-version-worker':'download',activation:'apply',selected:'ready'};
  assert.equal(h.service.state.error??h.service.state.phase,expected[kind]);
  assert.deepEqual(h.calls,[]);h.service.ngOnDestroy();
 });
}
for (const beforeSnapshot of [true,false]) {
 register('only a correlated companion belongs to a failed check, before snapshot: '+beforeSnapshot,async()=>{
  const h=harness({nativeAuto:true});
  const pair=()=>{
   h.events.get('updateCheckResult')({kind:'failed',bundle:h.active,version:'1.6'});
   h.events.get('downloadFailed')({version:'1.6'});
  };
  if(beforeSnapshot)h.native.list=async()=>{pair();return {bundles:[h.active]};};
  await h.service.init();
  if(!beforeSnapshot)pair();
  assert.equal(h.service.state.error,'check');
  h.events.get('downloadFailed')({version:h.candidate.version});
  assert.equal(h.service.state.error,'download');
  assert.deepEqual(h.calls,[]);h.service.ngOnDestroy();
 });
}
register('an explicit worker error is never a check error even for the installed version',async()=>{
 const h=harness({nativeAuto:true});await h.service.init();
 h.events.get('updateCheckResult')({kind:'failed',bundle:h.active});
 h.events.get('downloadFailed')({version:h.active.version,error:'storage'});
 assert.equal(h.service.state.error,'download');h.service.ngOnDestroy();
});
register('native offline failure can be retried without manual downloading and ready requires actual next',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const h=harness({nativeAuto:true});delete h.host.manualFeedVerified;
 h.native.triggerUpdateCheck=async()=>{h.calls.push(['trigger']);return{status:'queued',queued:true};};
 await h.service.init();await h.service.checkUpdate(true);
 h.events.get('updateCheckResult')({kind:'failed',bundle:h.active});
 h.events.get('downloadFailed')({version:'1.0'});
 assert.equal(h.service.state.error,'check');
 await h.service.checkUpdate(true);
 h.native.list=async()=>({bundles:[h.active,h.candidate]});
 h.events.get('updateAvailable')({bundle:h.candidate});await turn();
 assert.notEqual(h.service.state.phase,'ready');
 h.native.getNextBundle=async()=>h.candidate;
 t.mock.timers.tick(1000);await turn();
 assert.equal(h.service.state.phase,'ready');
 await h.service.checkUpdate(true);await h.service.applyUpdate();
 assert.deepEqual(h.calls,[['trigger'],['trigger']]);
 h.native.getNextBundle=async()=>null;await h.service.refreshStatus();
 assert.notEqual(h.service.state.phase,'ready');assert.equal(h.service.state.availableVersion,'');
 h.service.ngOnDestroy();
});
register('missing or unavailable native queue cannot fall back to an unverified manual feed',async()=>{
 for(const result of [undefined,{status:'unavailable',queued:false},{status:'queued',queued:false}]){
  const h=harness({nativeAuto:true});delete h.host.manualFeedVerified;
  if(result)h.native.triggerUpdateCheck=async()=>result;
  await h.service.init();await h.service.checkUpdate(true);
  assert.equal(h.service.state.error,'check');assert.deepEqual(h.calls,[]);h.service.ngOnDestroy();
 }
});
function emitNoChange(h,bundle=h.active) {
 h.events.get('noNeedUpdate')({bundle});
 h.events.get('appReady')({status:'No need to update',bundle});
}
function sameVersionHost() {
 const h=harness({nativeAuto:true});delete h.host.manualFeedVerified;
 Object.assign(h.active,{id:'current-v2',version:'3.0.156',checksum:'1'.repeat(64)});
 h.native.triggerUpdateCheck=async()=>{h.calls.push(['trigger']);return{status:'queued',queued:true};};
 return h;
}
register('Android ordinary same-version response reconciles the running bundle without a new job',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 for(const early of [false,true]){
  const h=sameVersionHost(),enqueue=h.native.triggerUpdateCheck;
  if(early)h.native.triggerUpdateCheck=async()=>{emitNoChange(h);return enqueue();};
  await h.service.init();await h.service.checkUpdate(true);
  if(!early)emitNoChange(h);
  await turn();assert.equal(h.service.state.phase,'unchanged');
  t.mock.timers.tick(15000);await turn();
  assert.equal(h.service.state.phase,'unchanged');assert.equal(h.service.state.error,null);
  assert.equal(h.service.currentVersion,h.active.version);assert.equal(h.service.hasNewVersion,false);
  assert.deepEqual(h.calls,[['trigger']]);h.service.ngOnDestroy();
 }
});
register('neither retained appReady nor noNeedUpdate alone confirms a check or carries across visits',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const h=sameVersionHost(),add=h.native.addListener;
 const ready={status:'No need to update',bundle:h.active};
 h.native.addListener=async(name,cb)=>{if(name==='appReady')cb(ready);return add(name,cb);};
 await h.service.init();assert.equal(h.service.state.phase,'idle');
 await h.service.checkUpdate(true);
 h.events.get('noNeedUpdate')({bundle:h.active});
 h.pause();h.resume();await turn();await h.service.checkUpdate(true);
 h.events.get('appReady')(ready);
 h.events.get('noNeedUpdate')({bundle:h.active});
 await turn();assert.equal(h.service.state.phase,'checking');
 t.mock.timers.tick(15000);await turn();emitNoChange(h);await turn();
 assert.equal(h.service.state.error,'check');
 assert.deepEqual(h.calls,[['trigger'],['trigger']]);h.service.ngOnDestroy();
});
register('same-version fallback requires exact native events, a new queue and unchanged verified identity',async()=>{
 for(const change of ['already_running','mismatched-id','checksum','status','message','current','pending','next']){
  const h=sameVersionHost();
  if(change==='already_running')h.native.triggerUpdateCheck=async()=>({status:'already_running',queued:false});
  await h.service.init();await h.service.checkUpdate(true);
  const bundle={...h.active};
  if(change==='mismatched-id')bundle.id='old';
  if(change==='checksum')bundle.checksum='other';
  if(change==='status')bundle.status='pending';
  if(change==='current'||change==='pending')h.native.current=async()=>({bundle:{...h.active,...(change==='current'?{checksum:'other'}:{status:'pending'})}});
  if(change==='next'){h.native.list=async()=>({bundles:[h.candidate]});h.native.getNextBundle=async()=>h.candidate;}
  h.events.get('noNeedUpdate')({bundle});
  h.events.get('appReady')({bundle:h.active,status:change==='message'?'disabled':'No need to update'});
  await turn();
  assert.notEqual(h.service.state.phase,'unchanged',change);assert.notEqual(h.service.state.phase,'current',change);
  if(change==='next')assert.equal(h.service.state.phase,'ready');
  h.service.ngOnDestroy();
 }
});
register('same-version notifications cannot mask failure, worker progress or a stale reconciliation',async()=>{
 for(const event of ['failed','blocked','downloadFailed','updateFailed','download']){
  const h=sameVersionHost(),read=deferred();
  await h.service.init();await h.service.checkUpdate(true);
  h.native.list=()=>read.promise;
  emitNoChange(h);await turn();
  if(event==='failed'||event==='blocked')h.events.get('updateCheckResult')({kind:event,bundle:h.active});
  else h.events.get(event)({version:h.active.version,percent:24});
  emitNoChange(h);read.resolve({bundles:[h.active]});await turn();
  assert.equal(h.service.state.phase,event==='download'?'downloading':'error',event);
  assert.deepEqual(h.calls,[['trigger']]);h.service.ngOnDestroy();
 }
});
register('a native queue with no result expires observation and permits a later explicit check',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const h=harness({nativeAuto:true});
 h.native.triggerUpdateCheck=async()=>{h.calls.push(['trigger']);return{status:'already_running',queued:false};};
 await h.service.init();await h.service.checkUpdate(true);
 t.mock.timers.tick(15000);await turn();
 assert.equal(h.service.state.error,'check');assert.equal(h.service.state.busy,false);
 await h.service.checkUpdate(true);assert.equal(h.calls.length,2);h.service.ngOnDestroy();
});
register('a new native queue cannot inherit an older check deadline after a background visit',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const h=harness({nativeAuto:true});
  h.native.triggerUpdateCheck=async()=>({status:'queued',queued:true});
  await h.service.init();await h.service.checkUpdate(true);
  t.mock.timers.tick(10000);h.pause();h.resume();await turn();await h.service.checkUpdate(true);
  t.mock.timers.tick(5001);await turn();
  assert.equal(h.service.state.phase,'checking');
  h.events.get('updateCheckResult')({kind:'blocked',bundle:h.active});
  assert.equal(h.service.state.error,'check');h.service.ngOnDestroy();
});
register('a native check that finishes before the queue reply cannot be overwritten by a late timeout',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const h=harness({nativeAuto:true});
  h.native.triggerUpdateCheck=async()=>{
    h.events.get('updateCheckResult')({kind:'up_to_date',bundle:h.active});
    return{status:'queued',queued:true};
  };
  await h.service.init();await h.service.checkUpdate(true);
  t.mock.timers.tick(15000);await turn();
  assert.equal(h.service.state.phase,'current');assert.equal(h.service.state.error,null);h.service.ngOnDestroy();
});
for(const observed of ['current','downloading','download','apply']) {
 register('a rejected enqueue cannot erase an earlier native worker outcome: '+observed,async()=>{
  const h=harness({nativeAuto:true}),ack=deferred();
  h.native.triggerUpdateCheck=()=>{h.calls.push(['trigger']);return ack.promise;};
  await h.service.init();
  const checking=h.service.checkUpdate(true);await turn();
  if(observed==='current') h.events.get('updateCheckResult')({kind:'up_to_date',bundle:h.active});
  if(observed==='downloading') h.events.get('download')({percent:42});
  if(observed==='download') h.events.get('downloadFailed')({version:h.candidate.version});
  if(observed==='apply') h.events.get('updateFailed')({bundle:h.active});
  ack.reject(Error('bridge reply lost'));await checking;
  const failure=['apply','download'].includes(observed);
  assert.equal(h.service.state.phase,failure?'error':observed);
  assert.equal(h.service.state.error,failure?observed:null);
  assert.equal(h.service.state.nativeWorking,observed==='downloading');
  if(observed==='downloading') assert.equal(h.service.state.progress,42);
  assert.deepEqual(h.calls,[['trigger']]);
  h.service.ngOnDestroy();
 });
}
register('a rejected native enqueue without an outcome still leaves an explicit retry',async()=>{
 const h=harness({nativeAuto:true});
 h.native.triggerUpdateCheck=async()=>{h.calls.push(['trigger']);throw Error('bridge unavailable');};
 await h.service.init();await h.service.checkUpdate(true);
 assert.equal(h.service.state.phase,'error');assert.equal(h.service.state.error,'check');
 assert.equal(h.service.state.nativeWorking,false);assert.deepEqual(h.calls,[['trigger']]);
 await h.service.checkUpdate(true);assert.deepEqual(h.calls,[['trigger'],['trigger']]);
 h.service.ngOnDestroy();
});
async function slowNativeQueue(t, beforeTimeout) {
  t.mock.timers.enable({apis:['setTimeout']});
  const h=harness({nativeAuto:true}),gate=deferred();
  h.native.triggerUpdateCheck=()=>{h.calls.push(['trigger']);return gate.promise;};
  await h.service.init();
  const checking=h.service.checkUpdate(true);await turn();
  beforeTimeout?.(h);
  t.mock.timers.tick(15000);await checking;await turn();
  assert.equal(h.service.state.busy,false);assert.equal(h.service.state.nativeWorking,true);
  await h.service.checkUpdate(true);assert.deepEqual(h.calls,[['trigger']]);
  return {...h,gate};
}
for (const outcome of ['ready','withdrawn','activated']) {
  register('a late native queue reply reconciles the actual next bundle: '+outcome,async t=>{
    const h=await slowNativeQueue(t,h=>{
      h.native.list=async()=>({bundles:[h.candidate]});
      h.native.getNextBundle=async()=>h.candidate;
      h.events.get('setNext')({bundle:h.candidate});
    });
    assert.equal(h.service.state.phase,'waiting');assert.equal(h.service.state.availableVersion,'2.0');
    if(outcome!=='ready') h.native.getNextBundle=async()=>null;
    if(outcome==='activated') h.native.current=async()=>({bundle:{...h.candidate,status:'success'}});
    h.gate.resolve({status:'queued',queued:true});await turn();
    assert.equal(h.service.state.phase,outcome==='withdrawn'?'idle':outcome);
    assert.equal(h.service.state.currentVersion,outcome==='activated'?'2.0':'1.0');
    assert.equal(h.service.state.availableVersion,outcome==='ready'?'2.0':'');
    assert.equal(h.service.state.nativeWorking,false);assert.deepEqual(h.calls,[['trigger']]);
    h.service.ngOnDestroy();
  });
}
register('a late native queue rejection waits for foreground to reconcile and never resubmits',async t=>{
  const h=await slowNativeQueue(t);h.pause();
  let reads=0;
  h.native.list=async()=>({bundles:[h.candidate]});
  h.native.getNextBundle=async()=>{reads++;return h.candidate;};
  h.gate.reject(Error('bridge unavailable'));await turn();
  assert.equal(reads,0);assert.notEqual(h.service.state.phase,'ready');
  h.resume();await turn();
  assert.equal(reads,1);assert.equal(h.service.state.phase,'ready');
  assert.deepEqual(h.calls,[['trigger']]);h.service.ngOnDestroy();
});
register('foreground activation before a late queue acknowledgement survives reconciliation',async t=>{
  const h=await slowNativeQueue(t);
  h.native.list=async()=>({bundles:[h.candidate]});
  h.native.getNextBundle=async()=>h.candidate;
  h.events.get('setNext')({bundle:h.candidate});await turn();
  h.pause();
  h.native.current=async()=>({bundle:{...h.candidate,status:'success'}});
  h.native.getNextBundle=async()=>null;
  h.resume();await turn();
  assert.equal(h.service.state.currentVersion,'2.0');assert.equal(h.service.state.nativeWorking,true);
  h.gate.resolve({status:'queued',queued:true});await turn();
  assert.equal(h.service.state.phase,'activated');assert.equal(h.service.state.nativeWorking,false);
  assert.equal(h.service.state.availableVersion,'');assert.deepEqual(h.calls,[['trigger']]);
  h.service.ngOnDestroy();
});
for (const when of ['before','after']) {
  register('a native offline result '+when+' the queue timeout survives a late reply and allows retry',async t=>{
    const offline=h=>h.events.get('updateCheckResult')({kind:'failed',bundle:h.active});
    const h=await slowNativeQueue(t,when==='before'?offline:undefined);
    if(when==='after') offline(h);
    await h.service.refreshStatus();
    h.gate.resolve({status:'queued',queued:true});await turn();
    assert.equal(h.service.state.phase,'error');assert.equal(h.service.state.error,'check');
    assert.equal(h.service.state.nativeWorking,false);assert.deepEqual(h.calls,[['trigger']]);
    await h.service.checkUpdate(true);assert.deepEqual(h.calls,[['trigger'],['trigger']]);
    h.events.get('updateCheckResult')({kind:'up_to_date',bundle:h.active});
    assert.equal(h.service.state.phase,'current');h.service.ngOnDestroy();
  });
}
register('a stale status read after the queue timeout cannot release a newer download',async t=>{
  const h=await slowNativeQueue(t),read=deferred();
  let reads=0;
  h.native.list=()=>{reads++;return read.promise;};
  h.gate.resolve({status:'already_running',queued:false});await turn();
  assert.equal(reads,1);
  h.events.get('download')({percent:38});
  read.resolve({bundles:[]});await turn();
  assert.equal(h.service.state.phase,'downloading');assert.equal(h.service.state.progress,38);
  assert.equal(h.service.state.nativeWorking,true);
  await h.service.checkUpdate(true);assert.deepEqual(h.calls,[['trigger']]);h.service.ngOnDestroy();
});
register('an in-flight reconciliation coalesces a new selection and repeated foreground visits',async t=>{
  const h=await slowNativeQueue(t),read=deferred();
  let reads=0;
  h.native.list=async()=>++reads===1?read.promise:{bundles:[h.candidate]};
  h.gate.resolve({status:'queued',queued:true});await turn();
  h.pause();h.resume();h.pause();h.resume();
  h.native.getNextBundle=async()=>h.candidate;
  h.events.get('setNext')({bundle:h.candidate});
  const checking=h.service.checkUpdate(true);
  read.resolve({bundles:[]});await checking;await turn();
  assert.equal(reads,2);assert.equal(h.service.state.phase,'ready');
  assert.equal(h.service.state.availableVersion,'2.0');assert.deepEqual(h.calls,[['trigger']]);
  h.service.ngOnDestroy();
});
register('native background activation reports the running version without claiming it is the latest',async()=>{
  const h=harness({nativeAuto:true});
  h.native.list=async()=>({bundles:[h.active,h.candidate]});h.native.getNextBundle=async()=>h.candidate;
  await h.service.init();h.pause();
  h.native.current=async()=>({bundle:h.candidate});h.native.getNextBundle=async()=>null;
  h.resume();await turn();
  assert.equal(h.service.state.currentVersion,'2.0');assert.notEqual(h.service.state.phase,'current');
  assert.equal(h.service.state.availableVersion,'');h.service.ngOnDestroy();
});
register('a scheduled native recovery to builtin is independent of the downloaded bundle cache',async()=>{
  const h=harness({nativeAuto:true});delete h.host.manualFeedVerified;
  const installed={...h.candidate,status:'success',checksum:'1'.repeat(64)};
  h.native.current=async()=>({bundle:installed});
  // Capgo Android raw list includes only ten-character download IDs, never "builtin".
  h.native.list=async()=>({bundles:[installed]});
  h.native.getNextBundle=async()=>h.active;
  await h.service.init();
  assert.equal(h.service.state.phase,'ready');assert.equal(h.service.state.availableVersion,'1.0');
  assert.equal(h.service.state.cached,false);
  await h.service.applyUpdate();await h.service.checkUpdate(true);
  h.pause();h.native.current=async()=>({bundle:h.active});h.native.getNextBundle=async()=>null;
  h.resume();await turn();
  assert.equal(h.service.state.phase,'activated');assert.equal(h.service.state.currentVersion,'1.0');
  assert.equal(h.service.state.availableVersion,'');assert.deepEqual(h.calls,[]);
  h.service.ngOnDestroy();
});
register('only an explicit native builtin recovery may bypass a missing download cache entry',async()=>{
  for(const [nativeAuto,change] of [[false,{}],[true,{status:'pending'}],[true,{status:'error'}],
    [true,{checksum:'unexpected'}],[true,{checksum:1}],[true,{id:'missing-id'}]]){
    const h=harness({nativeAuto});
    h.native.current=async()=>({bundle:h.candidate});
    h.native.list=async()=>({bundles:[h.candidate]});
    h.native.getNextBundle=async()=>({...h.active,...change});
    await h.service.init();
    assert.equal(h.service.state.error,'read');assert.deepEqual(h.calls,[]);
    h.service.ngOnDestroy();
  }
});
register('a native setNext after the early download events triggers a fresh read, not a selection from the event',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const h=harness({nativeAuto:true});
  await h.service.init();
  h.native.list=async()=>({bundles:[h.candidate]});
  h.events.get('downloadComplete')({bundle:h.candidate});await turn();
  t.mock.timers.tick(1000);await turn();
  h.events.get('setNext')?.({bundle:h.candidate});await turn();
  assert.notEqual(h.service.state.phase,'ready');
  h.native.getNextBundle=async()=>h.candidate;
  h.events.get('setNext')?.({bundle:{...h.candidate,id:'stale-id',version:'999.0'}});await turn();
  assert.equal(h.service.state.phase,'ready');assert.equal(h.service.state.availableVersion,'2.0');
  assert.deepEqual(h.calls,[]);h.service.ngOnDestroy();
});
register('a reused bundle ID with different content cannot confirm native activation',async()=>{
  const h=harness({nativeAuto:true});
  h.native.list=async()=>({bundles:[h.active,h.candidate]});h.native.getNextBundle=async()=>h.candidate;
  await h.service.init();h.pause();
  h.native.current=async()=>({bundle:{...h.candidate,version:'3.0',checksum:'different'}});
  h.native.getNextBundle=async()=>null;h.resume();await turn();
  assert.equal(h.service.state.currentVersion,'3.0');assert.equal(h.service.state.phase,'idle');
  assert.equal(h.service.state.availableVersion,'');h.service.ngOnDestroy();
});
register('duplicate checks share one flight and a successful session query is reused',async()=>{
 const h=harness(),d=deferred();h.native.getLatest=()=>{h.calls.push(['getLatest']);return d.promise;};
 const first=h.service.checkUpdate(),second=h.service.checkUpdate();assert.equal(first,second);await turn();assert.equal(h.calls.length,1);
 d.resolve({kind:'up_to_date',error:'already-current'});await first;await h.service.checkUpdate();assert.equal(h.calls.length,1);assert.equal(h.service.state.phase,'current');
 await h.service.checkUpdate(true);assert.equal(h.calls.length,2);
});
register('cancellation retires a late result but keeps the native single flight',async()=>{
 const h=harness(),d=deferred();h.native.getLatest=()=>{h.calls.push(['getLatest']);return d.promise;};const first=h.service.checkUpdate();await turn();
 h.service.cancelCheck();assert.equal(h.service.state.phase,'waiting');assert.equal(h.service.checkUpdate(),first);assert.equal(h.service.state.busy,true);
 d.resolve({version:'2',url:'https://updates.example.invalid/late'});await first;assert.equal(h.calls.length,1);assert.equal(h.service.state.phase,'idle');assert.equal(h.service.state.availableVersion,'');
});
register('backgrounded query cannot publish or start a duplicate download on resume',async()=>{
 const h=harness(),d=deferred();h.native.getLatest=()=>{h.calls.push(['getLatest']);return d.promise;};const first=h.service.checkUpdate();await turn();h.pause();h.resume();
 d.resolve({version:'2',url:'https://updates.example.invalid/late'});await first;await turn();assert.equal(h.service.state.availableVersion,'');assert.equal(h.calls.length,1);
});
register('saved automatic choice restores and checks/downloads at most once',async()=>{
 const h=harness({saved:true});await h.service.init();for(let i=0;i<8;i++)await turn();h.pause();h.resume();await h.service.init();await turn();
 assert.equal(h.service.state.automatic,true);assert.equal(h.calls.filter(c=>c[0]==='getLatest').length,1);assert.equal(h.calls.filter(c=>c[0]==='download').length,1);assert.equal(h.calls.some(c=>c[0]==='reload'||c[0]==='next'),false);
});
register('disabling while an automatic check is pending prevents a late download',async()=>{
 const h=harness({saved:true}),d=deferred();h.native.getLatest=()=>{h.calls.push(['getLatest']);return d.promise;};await h.service.init();await turn();assert.equal(await h.service.setAutomatic(false),true);
 d.resolve({version:'2',url:'https://updates.example.invalid/late'});for(let i=0;i<5;i++)await turn();assert.equal(h.saved,false);assert.equal(h.calls.filter(c=>c[0]==='download').length,0);
});
register('preference write failure cannot display a choice as applied',async()=>{
 const h=harness();h.host.writePreference=()=>{throw Error('synthetic-storage-failure');};await h.service.init();assert.equal(await h.service.setAutomatic(true),false);assert.equal(h.saved,null);assert.equal(h.service.state.automatic,false);assert.equal(h.service.state.error,'preference');
});
register('classified no-update and blocked responses never become downloadable',async()=>{
 for(const kind of ['up_to_date','blocked']){const h=harness();h.native.getLatest=async()=>({kind,error:'synthetic'});await h.service.checkUpdate();assert.equal(h.service.state.phase,kind==='up_to_date'?'current':'error');assert.equal(h.calls.length,0);}
});
register('query failure allows an explicit retry without changing authority',async()=>{
 const h=harness();h.native.getLatest=async()=>{throw Error('synthetic-failure');};await h.service.checkUpdate();assert.equal(h.service.state.error,'check');
 h.native.getLatest=async()=>({kind:'up_to_date'});await h.service.checkUpdate(true);assert.equal(h.service.state.phase,'current');
});
register('manifest sessionKey is forwarded verbatim without inventing ZIP checksum',async()=>{
 const h=harness();await h.service.checkUpdate();await h.service.downloadUpdate();const params=h.calls.find(c=>c[0]==='download')[1];assert.equal(params.sessionKey,'synthetic-session');assert.equal('checksum'in params,false);assert.equal(params.manifest.length,1);assert.equal(h.service.state.phase,'ready');
});
register('cache reuse requires a native download result with the existing usable ID',async()=>{
 const h=harness();h.native.list=async()=>({bundles:[h.active,h.candidate]});await h.service.checkUpdate();await h.service.downloadUpdate();assert.equal(h.service.state.cached,true);assert.equal(h.calls.filter(c=>c[0]==='download').length,1);
});
register('ambiguous or failed cache is not silently reused or deleted',async()=>{
 for(const copies of [[{id:'a',version:'2.0',status:'error'}],[{id:'a',version:'2.0',status:'pending'},{id:'b',version:'2.0',status:'pending'}]]){
 const h=harness();h.native.list=async()=>({bundles:[h.active,...copies]});await h.service.checkUpdate();await h.service.downloadUpdate();assert.equal(h.service.state.error,'download');assert.equal(h.calls.filter(c=>c[0]==='download').length,0);}
});
register('unsettled native download cannot be duplicated or falsely cancelled',async()=>{
 const h=harness(),d=deferred();h.native.download=()=>{h.calls.push(['download']);return d.promise;};await h.service.checkUpdate();const first=h.service.downloadUpdate();await turn();h.service.cancelCheck();assert.equal(h.service.downloadUpdate(),first);assert.equal(h.service.state.busy,true);d.resolve(h.candidate);await first;assert.equal(h.calls.filter(c=>c[0]==='download').length,1);
});
register('empty undefined next is accepted but a malformed object blocks mutation',async()=>{
 const h=harness();h.native.getNextBundle=async()=>({});await h.service.checkUpdate();assert.equal(h.service.state.error,'read');assert.equal(h.calls.length,0);
});
register('apply revalidates the exact cached ID and no ready acknowledgement is fabricated',async()=>{
 const h=harness();await h.service.checkUpdate();await h.service.downloadUpdate();h.native.list=async()=>({bundles:[h.active,h.candidate]});await h.service.applyUpdate();assert.deepEqual(h.calls.filter(c=>c[0]==='next').map(c=>c[1].id),['cache-new']);assert.equal(h.calls.filter(c=>c[0]==='reload').length,1);assert.equal(h.service.state.phase,'applying');
});
register('disappearing cache or another scheduled version prevents apply',async()=>{
 for(const foreign of [false,true]){const h=harness();await h.service.checkUpdate();await h.service.downloadUpdate();const other={id:'other',version:'3',status:'pending'};
 h.native.list=async()=>({bundles:foreign?[h.active,h.candidate,other]:[h.active]});h.native.getNextBundle=async()=>foreign?other:undefined;await h.service.applyUpdate();assert.equal(h.service.state.error,'apply');assert.equal(h.calls.some(c=>c[0]==='next'||c[0]==='reload'),false);}
});
register('reload failure can recover by reading real pending state without redownload',async()=>{
 const h=harness();await h.service.checkUpdate();await h.service.downloadUpdate();h.native.list=async()=>({bundles:[h.active,h.candidate]});h.native.getNextBundle=async()=>h.candidate;h.native.reload=async()=>{throw Error('synthetic-reload-failure');};await h.service.applyUpdate();assert.equal(h.service.state.error,'apply');await h.service.refreshStatus();assert.equal(h.service.state.phase,'ready');assert.equal(h.calls.filter(c=>c[0]==='download').length,1);assert.equal(h.calls.some(c=>c[0]==='next'),false);
});
register('only owned event handles are removed and disposed work cannot publish',async()=>{
 const h=harness(),d=deferred();h.native.getLatest=()=>d.promise;const check=h.service.checkUpdate();await turn();const previous=h.service.state;h.service.ngOnDestroy();d.resolve({kind:'up_to_date'});await check;assert.equal(h.service.state,previous);assert.equal(h.calls.filter(c=>c[0]==='remove').length,4);
});
register('raw registered downloads block mutation even without a completed target directory',async()=>{
 const h=harness();let raw;h.native.list=async options=>{raw=options.raw;return{bundles:[h.active,{id:'pending-job',version:'2.0',status:'downloading'}]};};await h.service.checkUpdate();assert.equal(raw,true);assert.equal(h.service.state.nativeWorking,true);assert.equal(h.calls.length,0);
});
register('failure events do not prove another native job terminal',async()=>{
 const h=harness();await h.service.init();h.events.get('download')({percent:25,bundle:h.candidate});h.events.get('downloadFailed')({version:'2.0'});assert.equal(h.service.state.nativeWorking,true);assert.equal(h.service.state.error,'download');
 await h.service.refreshStatus();assert.equal(h.service.state.nativeWorking,false);
});
register('explicit failed-cache retry uses normal native download and never claims cache reuse',async()=>{
 const h=harness();h.native.list=async()=>({bundles:[h.active,{...h.candidate,status:'error'}]});await h.service.checkUpdate();await h.service.downloadUpdate(true);assert.equal(h.calls.filter(c=>c[0]==='download').length,1);assert.equal(h.service.state.cached,false);assert.equal(h.service.state.phase,'ready');
});
register('a cache that became current is not applied to itself',async()=>{
 const h=harness();await h.service.checkUpdate();await h.service.downloadUpdate();h.native.current=async()=>({bundle:{...h.candidate,status:'success'}});h.native.list=async()=>({bundles:[h.active,{...h.candidate,status:'success'}]});await h.service.applyUpdate();assert.equal(h.service.state.phase,'current');assert.equal(h.calls.some(c=>c[0]==='next'||c[0]==='reload'),false);
});
register('partial event registration is cleaned before an explicit initialization retry',async()=>{
 const h=harness();const add=h.native.addListener;let fail=true;
 h.native.addListener=async(name,callback)=>{if(name==='downloadFailed'&&fail){fail=false;throw Error('synthetic-listener-failure');}return add(name,callback);};
 await h.service.init();assert.equal(h.events.size,0);assert.equal(h.service.state.error,'read');
 await h.service.refreshStatus();assert.equal(h.events.size,4);
});
register('a failed or unknown classification cannot smuggle downloadable metadata',async()=>{
 for(const kind of ['failed','unknown']){const h=harness();h.native.getLatest=async()=>({kind,version:'2',url:'https://updates.example.invalid/bad'});await h.service.checkUpdate();assert.equal(h.service.state.phase,'error');await h.service.downloadUpdate();assert.equal(h.calls.length,0);}
});
register('disabling auto during its download snapshot prevents actual native dispatch',async()=>{
 const h=harness({saved:true}),gate=deferred();let reads=0,entered=false;
 h.native.current=()=>{reads++;if(reads===3){entered=true;return gate.promise;}return Promise.resolve({bundle:h.active});};
 await h.service.init();for(let i=0;i<20&&!entered;i++)await turn();assert.equal(entered,true);
 await h.service.setAutomatic(false);gate.resolve({bundle:h.active});for(let i=0;i<8;i++)await turn();
 assert.equal(h.calls.filter(c=>c[0]==='download').length,0);
});
register('fresh download guard discovered at apply snapshot blocks next and reload',async()=>{
 const h=harness();await h.service.checkUpdate();await h.service.downloadUpdate();
 h.native.list=async()=>({bundles:[h.active,h.candidate,{id:'another',version:'3',status:'downloading'}]});
 await h.service.applyUpdate();assert.equal(h.calls.some(c=>c[0]==='next'||c[0]==='reload'),false);
});
register('a concurrent status read cannot consume the automatic query opportunity',async()=>{
 const h=harness(),gate=deferred();await h.service.init();h.native.current=()=>gate.promise;
 const status=h.service.refreshStatus();await turn();await h.service.setAutomatic(true);gate.resolve({bundle:h.active});await status;
 for(let i=0;i<10;i++)await turn();assert.equal(h.calls.filter(c=>c[0]==='getLatest').length,1);
});
register('registered deleting metadata is accepted but never reusable or applicable',async()=>{
 const h=harness();h.native.list=async()=>({bundles:[h.active,{id:'removing',version:'2.0',status:'deleting'}]});
 await h.service.init();assert.equal(h.service.state.error,null);assert.equal(h.service.state.nativeWorking,true);await h.service.checkUpdate();assert.equal(h.calls.length,0);
});
register('an initially backgrounded app waits for a real foreground before its one automatic check',async()=>{
 const h=harness({saved:true,active:false});await h.service.init();for(let i=0;i<4;i++)await turn();assert.equal(h.calls.length,0);
 h.resume();for(let i=0;i<8;i++)await turn();h.pause();h.resume();await turn();assert.equal(h.calls.filter(c=>c[0]==='getLatest').length,1);
});
register('a selected cache cannot overwrite the waiting state of another deleting bundle',async()=>{
 const h=harness();await h.service.checkUpdate();await h.service.downloadUpdate();h.native.list=async()=>({bundles:[h.active,h.candidate,{id:'removing',version:'3',status:'deleting'}]});
 await h.service.refreshStatus();assert.equal(h.service.state.phase,'waiting');assert.equal(h.service.state.nativeWorking,true);
});
register('stalled native state reads leave settings usable and a late read cannot downgrade the current version',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const h=harness(),stall=deferred();
 h.native.current=()=>stall.promise;
 const init=h.service.init();await turn();t.mock.timers.tick(8000);await turn();
 assert.equal(h.service.state.error,'read');await init;
 h.native.current=async()=>({bundle:{...h.active,version:'3.0'}});
 await h.service.refreshStatus();
 assert.equal(h.service.state.currentVersion,'3.0');assert.equal(h.service.state.error,null);
 assert.equal(h.service.state.phase,'idle');
 stall.resolve({bundle:h.active});await turn();assert.equal(h.service.state.currentVersion,'3.0');
});
register('a timed out native listener cannot publish through a later successful initialization',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const h=harness(),stall=deferred(),add=h.native.addListener;let obsolete,removed=0;
 h.native.addListener=(name,cb)=>{obsolete=cb;return stall.promise;};
 const init=h.service.init();await turn();t.mock.timers.tick(8000);await turn();
 assert.equal(h.service.state.error,'read');await init;
 h.native.addListener=add;await h.service.init();
 obsolete({percent:75});stall.resolve({remove:async()=>{removed++;}});await turn();
 assert.equal(removed,1);assert.equal(h.service.state.nativeWorking,false);assert.equal(h.service.state.error,null);
});
register('a stalled check stops blocking the UI but cannot enqueue another check or auto-download a late offer',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const h=harness({saved:true}),stall=deferred();
 h.native.getLatest=()=>{h.calls.push(['getLatest']);return stall.promise;};
 await h.service.init();await turn();t.mock.timers.tick(15000);await turn();
 assert.equal(h.service.state.busy,false);assert.equal(h.service.state.phase,'waiting');
 await h.service.refreshStatus();assert.equal(h.service.state.phase,'waiting');
 await h.service.checkUpdate(true);assert.equal(h.calls.filter(c=>c[0]==='getLatest').length,1);
 stall.resolve({version:'2.0',url:'https://updates.example.invalid/late'});await turn();
 assert.equal(h.service.state.phase,'idle');assert.equal(h.service.state.availableVersion,'');
 assert.equal(h.calls.some(c=>c[0]==='download'),false);
 h.native.getLatest=async()=>({kind:'up_to_date'});await h.service.checkUpdate(true);
 assert.equal(h.service.state.phase,'current');
});
for (const operation of ['download','next','reload']) {
 register('a stalled '+operation+' keeps native ownership after the UI deadline, with no late reload or replay',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const h=harness(),gate=deferred();await h.service.checkUpdate();
  h.native[operation]=()=>{h.calls.push([operation]);return gate.promise;};
  if(operation!=='download'){
   await h.service.downloadUpdate();h.native.list=async()=>({bundles:[h.active,h.candidate]});
  }
  const waiting=operation==='download'?h.service.downloadUpdate():h.service.applyUpdate();await turn();
  t.mock.timers.tick(operation==='download'?120000:15000);await turn();
  assert.equal(h.service.state.busy,false);assert.equal(h.service.state.phase,'waiting');await waiting;
  await h.service.refreshStatus();assert.equal(h.service.state.phase,'waiting');
  await h.service.downloadUpdate(true);await h.service.applyUpdate();await h.service.checkUpdate(true);
  assert.equal(h.calls.filter(c=>c[0]===operation).length,1);
  gate.resolve(operation==='download'?h.candidate:undefined);await turn();
  assert.equal(h.calls.filter(c=>c[0]==='reload').length,operation==='reload'?1:0);
  assert.equal(h.calls.filter(c=>c[0]==='download').length,1);
  assert.notEqual(h.service.state.phase,'applying');
  assert.equal(h.service.state.busy,false);
 });
}
register('foreground refreshes the actual pending bundle in native automatic mode without issuing a second updater job',async()=>{
 const h=harness({nativeAuto:true});await h.service.init();h.pause();
 h.native.list=async()=>({bundles:[h.active,h.candidate]});
 h.native.getNextBundle=async()=>h.candidate;h.resume();await turn();
 assert.equal(h.service.state.phase,'ready');assert.equal(h.service.state.availableVersion,'2.0');
 h.pause();h.native.getNextBundle=async()=>null;
 h.native.current=async()=>({bundle:{...h.candidate,status:'success'}});h.resume();await turn();
  assert.equal(h.service.state.phase,'activated');assert.equal(h.service.state.currentVersion,'2.0');assert.equal(h.service.state.availableVersion,'');
 assert.equal(h.calls.length,0);
});
register('rejects the same next ID with a changed version or failed state at final apply',async()=>{
 for(const change of [{version:'different'},{status:'error'}]){
  const h=harness();await h.service.checkUpdate();await h.service.downloadUpdate();
  h.native.list=async()=>({bundles:[h.active,h.candidate]});
  let reads=0;h.native.getNextBundle=async()=>++reads===1?null:{...h.candidate,...change};
  await h.service.applyUpdate();
  assert.equal(h.service.state.error,'apply');assert.equal(h.calls.some(c=>['next','reload'].includes(c[0])),false);
 }
});
register('a late next returning after a background visit does not reload the foreground session',async()=>{
 const h=harness(),d=deferred();await h.service.checkUpdate();await h.service.downloadUpdate();
 h.native.list=async()=>({bundles:[h.active,h.candidate]});h.native.next=()=>d.promise;
 const applying=h.service.applyUpdate();await turn();assert.equal(h.service.state.phase,'applying');
 h.pause();h.resume();d.resolve();await applying;
 assert.equal(h.calls.some(c=>c[0]==='reload'),false);
 assert.equal(h.service.state.phase,'ready');
});
register('a check approved against a previous active bundle is discarded before download',async()=>{
 for(const version of ['2.0','3.0']){
  const h=harness();await h.service.checkUpdate();
  h.native.current=async()=>({bundle:{id:'now-active',version,status:'success'}});
  await h.service.downloadUpdate();
  assert.equal(h.calls.some(c=>c[0]==='download'),false);
  assert.equal(h.service.state.availableVersion,'');
  assert.equal(h.service.state.phase,version==='2.0'?'current':'idle');
 }
});
register('a late download status event cannot replay a stale percentage into the next download',async()=>{
 const h=harness({nativeAuto:true});await h.service.init();
 h.events.get('download')({percent:91});
 h.native.list=async()=>({bundles:[h.active,h.candidate]});
 h.native.getNextBundle=async()=>h.candidate;
 h.events.get('downloadComplete')({bundle:h.candidate});await turn();
 assert.equal(h.service.state.phase,'ready');assert.equal(h.service.state.nativeWorking,false);
 h.native.getNextBundle=async()=>undefined;
 h.native.list=async()=>({bundles:[h.active,{id:'different',version:'4.0',status:'downloading'}]});
 await h.service.refreshStatus();assert.equal(h.service.state.progress,null);
 assert.equal(h.service.state.availableVersion,'');
});
register('a changed checksum for the selected cached ID cannot trigger a restart',async()=>{
 const h=harness();h.candidate.checksum='a'.repeat(64);await h.service.checkUpdate();await h.service.downloadUpdate();
 h.native.list=async()=>({bundles:[h.active,{...h.candidate,checksum:'b'.repeat(64)}]});
 await h.service.applyUpdate();assert.equal(h.service.state.error,'apply');
 assert.equal(h.calls.some(c=>['next','reload'].includes(c[0])),false);
});
register('switching the current bundle invalidates the previous approval even when next still points at the selected ID',async()=>{
 const h=harness();await h.service.checkUpdate();await h.service.downloadUpdate();
 h.native.current=async()=>({bundle:{...h.active,id:'installed-elsewhere',version:'3.1'}});
 h.native.list=async()=>({bundles:[h.candidate]});
 h.native.getNextBundle=async()=>h.candidate;
 await h.service.applyUpdate();
 assert.equal(h.service.state.error,'apply');
 assert.equal(h.calls.some(c=>['next','reload'].includes(c[0])),false);
});
register('a malformed feed response does not consume the next explicit check',async()=>{
 const h=harness();h.native.getLatest=async()=>({version:'2.0'});
 await h.service.checkUpdate();assert.equal(h.service.state.error,'check');
 h.native.getLatest=async()=>({kind:'up_to_date'});
 await h.service.checkUpdate();assert.equal(h.service.state.phase,'current');
});
register('a second foreground visit during a status read gets one fresh snapshot',async()=>{
 const h=harness({nativeAuto:true}),gate=deferred();await h.service.init();
 let reads=0;
 h.native.current=async()=>++reads===1?gate.promise:{bundle:{...h.active,version:'2.0'}};
 h.pause();h.resume();await turn();
 h.pause();h.resume();h.pause();h.resume();
 gate.resolve({bundle:h.active});await turn();
 assert.equal(reads,2);assert.equal(h.service.state.currentVersion,'2.0');
 assert.equal(h.calls.length,0);
});
for (const outcome of ['match','changed','foreign','duplicate','missing']) {
 register('a late download needs a fresh unique native receipt before reuse: '+outcome,async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const h=harness(),stall=deferred(),receipt={...h.candidate,checksum:'1'.repeat(64)};
  h.native.download=()=>{h.calls.push(['download']);return stall.promise;};
  await h.service.checkUpdate();const request=h.service.downloadUpdate();await turn();
  t.mock.timers.tick(120000);await turn();await request;
  const copies=outcome==='missing'?[]:outcome==='duplicate'?[receipt,receipt]:
   [outcome==='foreign'?{...receipt,checksum:'2'.repeat(64)}:receipt];
  h.native.list=async()=>({bundles:[h.active,...copies]});
  if(outcome==='changed')h.native.current=async()=>({bundle:{...h.active,id:'another'}});
  stall.resolve(receipt);await turn();
  if(outcome==='match'){
   assert.equal(h.service.state.phase,'ready');assert.equal(h.service.state.availableVersion,'2.0');
   await h.service.checkUpdate(true);await h.service.downloadUpdate(true);
  } else assert.notEqual(h.service.state.phase,'ready');
  assert.equal(h.calls.filter(c=>c[0]==='download').length,1);
  assert.equal(h.calls.some(c=>c[0]==='next'||c[0]==='reload'),false);
 });
}

for (const outcome of ['old progress', 'late read error']) {
 register('native failure survives a foreground snapshot with '+outcome,async()=>{
  const h=harness({nativeAuto:true}), list=deferred();
  await h.service.init();
  h.events.get('download')({percent:71,bundle:h.candidate});
  h.pause();
  let reads=0;
  h.native.list=async()=>++reads===1?list.promise:{bundles:[{...h.candidate,status:'error'}]};
  h.resume();await turn();
  assert.equal(reads,1);
  h.events.get('downloadFailed')({version:h.candidate.version,error:'download_fail'});
  assert.equal(h.service.state.nativeWorking,true);
  if(outcome==='old progress')list.resolve({bundles:[{...h.candidate,status:'downloading'}]});
  else list.reject(Error('late read'));
  await turn();
  assert.equal(reads,2);
  assert.equal(h.service.state.error,'download');
  assert.equal(h.service.state.phase,'error');
  assert.equal(h.service.state.nativeWorking,false);
  assert.deepEqual(h.calls,[]);
  h.native.triggerUpdateCheck=async()=>{h.calls.push(['trigger']);return{status:'queued',queued:true};};
  await h.service.checkUpdate(true);
  assert.deepEqual(h.calls,[['trigger']]);
  h.events.get('updateCheckResult')({kind:'up_to_date',bundle:h.active});
  assert.equal(h.service.state.phase,'current');h.service.ngOnDestroy();
 });
}
register('an automatic next selected during the manual check preflight prevents a second queue',async()=>{
 const h=harness({nativeAuto:true}), list=deferred();
 await h.service.init();
 let reads=0;
 h.native.list=async()=>++reads===1?list.promise:{bundles:[h.candidate]};
 h.native.triggerUpdateCheck=async()=>{h.calls.push(['trigger']);return{status:'queued',queued:true};};
 const checking=h.service.checkUpdate(true);await turn();
 assert.equal(reads,1);
 h.native.getNextBundle=async()=>h.candidate;
 h.events.get('setNext')({bundle:{...h.candidate,version:'event-only'}});
 list.resolve({bundles:[]});await checking;await turn();
 assert.equal(reads,2);
 assert.equal(h.service.state.phase,'ready');
 assert.equal(h.service.state.availableVersion,h.candidate.version);
 assert.deepEqual(h.calls,[]);h.service.ngOnDestroy();
});
register('a failure before Android saves the terminal status keeps its reason and rechecks once',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const h=harness({nativeAuto:true});
 await h.service.init();
 let reads=0;
 h.native.list=async()=>({bundles:[{...h.candidate,status:++reads===1?'downloading':'error'}]});
 h.events.get('download')({percent:91,bundle:h.candidate});
 h.events.get('downloadFailed')({version:h.candidate.version});
 await turn();
 assert.equal(h.service.state.phase,'error');
 assert.equal(h.service.state.error,'download');
 assert.equal(h.service.state.nativeWorking,true);
 assert.equal(reads,1);
 t.mock.timers.tick(500);await turn();
 assert.equal(h.service.state.nativeWorking,false);
 assert.equal(h.service.state.error,'download');
 t.mock.timers.tick(30000);await turn();
 assert.equal(reads,2);assert.deepEqual(h.calls,[]);
 h.service.ngOnDestroy();
});
register('a failed download cannot release a later worker or refresh it via an old timer',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const h=harness({nativeAuto:true});
 await h.service.init();
 let reads=0;
 h.native.list=async()=>{reads++;return {bundles:[{...h.candidate,status:'downloading'}]};};
 h.events.get('download')({percent:91,bundle:h.candidate});
 h.events.get('downloadFailed')({version:h.candidate.version});
 await turn();
 h.events.get('download')({percent:8,bundle:{...h.candidate,id:'next-job',version:'3.0'}});
 t.mock.timers.tick(1000);await turn();
 assert.equal(h.service.state.phase,'downloading');
 assert.equal(h.service.state.error,null);
 assert.equal(h.service.state.nativeWorking,true);
 assert.equal(h.service.state.progress,8);
 assert.equal(reads,1);assert.deepEqual(h.calls,[]);
 h.service.ngOnDestroy();
});
register('a failed native download without a progress event retires a concurrent check preflight',async()=>{
 const h=harness({nativeAuto:true}), list=deferred();
 await h.service.init();
 let reads=0;
 h.native.list=async()=>++reads===1?list.promise:{bundles:[{...h.candidate,status:'error'}]};
 h.native.triggerUpdateCheck=async()=>{h.calls.push(['trigger']);return{status:'queued',queued:true};};
 const checking=h.service.checkUpdate(true);await turn();
 assert.equal(reads,1);
 h.events.get('downloadFailed')({version:h.candidate.version,error:'download_fail'});
 list.resolve({bundles:[]});await checking;await turn();
 assert.deepEqual(h.calls,[]);
 assert.equal(h.service.state.error,'download');
 assert.equal(h.service.state.nativeWorking,false);
 h.service.ngOnDestroy();
});
for (const progress of ['newer','earlier','unseen']) {
 register('an earlier failure cannot hide a different native transfer: '+progress,async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const h=harness({nativeAuto:true});
  const newer={...h.candidate,id:'new',version:'3.0',status:'downloading'};
  await h.service.init();
  h.native.list=async()=>({bundles:[{...h.candidate,status:'error'},newer]});
  if(progress==='unseen')await h.service.refreshStatus();
  else h.events.get('download')({percent:8,bundle:progress==='newer'?newer:h.candidate});
  h.events.get('downloadFailed')({version:h.candidate.version,error:'download_fail'});
  await turn();t.mock.timers.tick(600);await turn();
  assert.equal(h.service.state.phase,'downloading');
  assert.equal(h.service.state.progress,progress==='newer'?8:null);
  assert.equal(h.service.state.error,null);
  assert.equal(h.service.state.nativeWorking,true);
  await h.service.checkUpdate(true);
  assert.deepEqual(h.calls,[]);h.service.ngOnDestroy();
 });
}
register('a resume read overtaken by a failure without progress cannot leave a stuck worker',async()=>{
 const h=harness({nativeAuto:true}), list=deferred();
 await h.service.init();
 h.pause();
 let reads=0;
 h.native.list=async()=>++reads===1?list.promise:{bundles:[{...h.candidate,status:'error'}]};
 h.resume();await turn();
 assert.equal(reads,1);
 h.events.get('downloadFailed')({version:h.candidate.version,error:'download_fail'});
 list.resolve({bundles:[{...h.candidate,status:'downloading'}]});await turn();
 assert.equal(reads,2);
 assert.equal(h.service.state.error,'download');
 assert.equal(h.service.state.nativeWorking,false);
 assert.deepEqual(h.calls,[]);h.service.ngOnDestroy();
});
