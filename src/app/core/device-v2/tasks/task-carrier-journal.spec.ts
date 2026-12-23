import {describe,it,expect,vi} from 'vitest';
import {IndexedDbIntentStorage} from '../intent-storage';
import {newTaskCarrierJournal,parseTaskCarrierJournal} from './task-carrier-journal';
import {base64UrlEncode} from '../base64url';

// Controlled asynchronous IDB event port. Production IndexedDbIntentStorage runs
// its real get/readwrite/CAS/strict-oncomplete code; no real database is opened.
export function createControlledIntentDatabase(values=new Map<string,string>()){
 let busy=false,pause=false;const transactions:any[]=[],held:Array<()=>void>=[],events:string[]=[];
 const advance=()=>{if(busy||!transactions.length)return;busy=true;transactions.shift()();};
 const factory={open:vi.fn(()=>{const open:any={};queueMicrotask(()=>{
  open.result={close:vi.fn(),transaction:(_store:string,mode:string,options:any)=>{
   const tx:any={durability:options?.durability??'default'};let active=false,done=false,commitHeld=false,pending=0,snapshot=new Map<string,string>();const queued:Array<()=>void>=[];
   const complete=(abort=false)=>{if(done)return;done=true;if(abort){values.clear();for(const [k,v]of snapshot)values.set(k,v);}
    events.push(abort?'abort':'commit');busy=false;(abort?tx.onabort:tx.oncomplete)?.();advance();};
   const finish=()=>{if(done||commitHeld||pending!==0)return;if(mode==='readwrite'&&pause){pause=false;commitHeld=true;held.push(()=>{commitHeld=false;complete();});return;}complete();};
   const schedule=(op:string,key:string,value?:string)=>{const req:any={};pending++;
    const work=()=>queueMicrotask(()=>{if(done)return;try{events.push(op);if(op==='get')req.result=values.get(key);else if(op==='put')values.set(key,value!);else values.delete(key);
      req.onsuccess?.();pending--;queueMicrotask(finish);}catch{req.onerror?.();complete(true);}});
    if(active)work();else queued.push(work);return req;};
   tx.objectStore=()=>({get:(k:string)=>schedule('get',k),put:(v:string,k:string)=>schedule('put',k,v),delete:(k:string)=>schedule('delete',k)});
   tx.abort=()=>complete(true);
   transactions.push(()=>{active=true;snapshot=new Map(values);for(const work of queued.splice(0))work();if(pending===0)queueMicrotask(finish);});advance();return tx;
  }};open.onsuccess?.();});return open;})};
 return {factory:factory as unknown as IDBFactory,values,events,pauseNextWriteCommit:()=>{pause=true;},get heldCommits(){return held.length;},releaseCommit:()=>{const next=held.shift();if(!next)throw Error('no held transaction');next();}};
}
describe('typed carrier actual IDB CAS and record boundaries',()=>{
 it('does not acknowledge matching CAS before actual strict transaction completion',async()=>{
  const db=createControlledIntentDatabase(),storage=new IndexedDbIntentStorage('synthetic','storage failed',()=>db.factory);db.pauseNextWriteCommit();let settled=false;
  const writing=storage.compareAndSet('key',null,'next').then(v=>{settled=true;return v;});await vi.waitFor(()=>expect(db.heldCommits).toBe(1));expect(settled).toBe(false);
  db.releaseCommit();expect(await writing).toBe(true);expect(await storage.getItem('key')).toBe('next');
 });
 it('two real CAS calls cannot both replace the same expected state',async()=>{
  const db=createControlledIntentDatabase(new Map([['key','old']])),storage=new IndexedDbIntentStorage('synthetic','storage failed',()=>db.factory);
  expect((await Promise.all([storage.compareAndSet('key','old','first'),storage.compareAndSet('key','old','second')])).filter(Boolean)).toHaveLength(1);
  expect(db.values.get('key')).toBe('first');
 });
 it('strict carrier parser rejects raw-result extras and preserves the exact original request',()=>{
  const request={contract:'device-tasks/1' as const,requestId:base64UrlEncode(new Uint8Array(16).fill(1)),operation:'remove' as const,expectedRevision:2,taskId:1};
  const record=newTaskCarrierJournal(request);expect(parseTaskCarrierJournal(JSON.stringify(record)).pending).toEqual(request);
  expect(()=>parseTaskCarrierJournal(JSON.stringify({...record,rawResult:'SECRET_SENTINEL'}))).toThrow();
 });
});
