import '@angular/compiler';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {webcrypto} from 'node:crypto';
import {DirectDeviceSession,DirectDeviceFrameChannel} from '../../protocol/device-v2/direct-session';
import {Bbp2Frame,Bbp2FrameFlag as Flag,Bbp2MessageKind as Kind,Bbp2ErrorCode} from '../../protocol/device-v2/types';
import {hexToBytes,encodeCanonicalArray as a,encodeCanonicalByteString as b,encodeCanonicalTextString as t,
 encodeCanonicalUnsigned as u,CborReader} from '../../protocol/device-v2/codec';
import {BleDirectCrypto} from './crypto';
import {createAdminTaskPrivateHolder} from './admin-task-private-holder';
import {inspectAdminTaskIntent} from './admin-task-typed-grant';
import {snapshotNonceBudget,readTaskCarrierProfile} from '../tasks/task-carrier-context';
import {DeviceTaskClient} from '../tasks/client';
import {taskRequest} from '../tasks/contract';
import {newTaskCarrierJournal} from '../tasks/task-carrier-journal';
import {API} from '../../../configs/api.config';
import {base64UrlEncode} from '../base64url';
import {TypedBleTaskApi} from '../tasks/typed-ble-task-api';
import {decodeAdminTaskChallenge} from './admin-task-result';

const bytes=(n:number,v=1)=>new Uint8Array(n).fill(v);
const deadline=(ms=1000)=>({wall:Date.now()+ms,monotonic:performance.now()+ms});
const turn=async()=>{for(let i=0;i<30;i++)await Promise.resolve();};
const held=()=>{let resolve!:()=>void,reject!:(e:Error)=>void;const promise=new Promise<void>((a,b)=>{resolve=a;reject=b;});return{promise,resolve,reject};};
const manifest=hexToBytes('a600010158204c765bdde27719d7beac22883b160c8b592b22d94844cd90911d3ec6c66a9dbf0200030204020582a50065706f7765720100020003030401a50065616c61726d0102020003080402');
const state=hexToBytes('a5000201000202030204a101f4');
class Channel implements DirectDeviceFrameChannel {
 readonly logicalDeviceId='device_01234567-89ab-cdef-0123-456789abcdef';sent:Bbp2Frame[]=[];closed=0;seq=0;
 before?: (f:Bbp2Frame)=>Promise<void>;conflict=false;dropAck=false;
 private waiting?:{resolve:(f:Bbp2Frame)=>void;reject:(e:Error)=>void};private queued:Bbp2Frame[]=[];
 closePort=async()=>undefined;
 createFrame(kind:Kind,flags:number,body:Uint8Array){return{kind,flags,body,sequence:++this.seq};}
 receive():Promise<Bbp2Frame>{return this.queued.length?Promise.resolve(this.queued.shift()!):new Promise((resolve,reject)=>{this.waiting={resolve,reject};});}
 emit(f:Bbp2Frame){if(this.waiting){const w=this.waiting;this.waiting=undefined;w.resolve(f);}else this.queued.push(f);}
 async send(f:Bbp2Frame){
  this.sent.push(f);await this.before?.(f);
  if(this.closed)return;
  let kind=Kind.Manifest,body=manifest,flags=Flag.IsResponse;
  if(this.conflict&&f.kind===Kind.ManifestRequest){this.conflict=false;kind=Kind.Error;body=Uint8Array.of(0xa2,0, Bbp2ErrorCode.ManifestConflict,1,f.sequence);}
  else if(f.kind===Kind.ManifestAccept){if(this.dropAck)return;kind=Kind.Ack;body=Uint8Array.of(0xa1,0,f.sequence);}
  else if(f.kind===Kind.StateRequest){kind=Kind.StatePage;body=state;flags|=Flag.IdMode;}
  this.emit({kind,body,flags,sequence:f.sequence});
 }
 async close(){this.closed++;this.waiting?.reject(Error('CLOSED'));this.waiting=undefined;await this.closePort();}
}
afterEach(()=>{vi.useRealTimers();vi.restoreAllMocks();});

describe('operation-only synchronization window actual shared protocol',()=>{
 it('runs real Manifest/accept/State and leaves legacy synchronize usable after the first window',async()=>{
  vi.useFakeTimers();const c=new Channel(),s=new DirectDeviceSession(c);
  await s.synchronizeWithin(deadline(100),new AbortController().signal);
  expect(c.sent.map(f=>f.kind)).toEqual([Kind.ManifestRequest,Kind.ManifestAccept,Kind.StateRequest]);
  await vi.advanceTimersByTimeAsync(200);await s.refresh();await s.synchronize();
  expect(c.sent).toHaveLength(6);expect(s.state).toBe('ready');await s.close();
 });
 it('normal conflict restart still uses the same local window',async()=>{
  const c=new Channel();c.conflict=true;const s=new DirectDeviceSession(c);
  await s.synchronizeWithin(deadline(),new AbortController().signal);
  expect(c.sent.filter(f=>f.kind===Kind.ManifestRequest)).toHaveLength(2);await s.close();
 });
 it('counts queue wait, closes on expiry, and cannot publish or dispatch a late queued synchronization',async()=>{
  vi.useFakeTimers();const c=new Channel(),block=held();c.before=()=>block.promise;const s=new DirectDeviceSession(c);
  const first=s.synchronize().catch(e=>e);
  await turn();const pending=s.synchronizeWithin(deadline(20),new AbortController().signal).catch(e=>e);
  await vi.advanceTimersByTimeAsync(21);expect((await pending).message).toBe('DIRECT_SYNC_EXPIRED');
  expect(c.closed).toBe(1);block.resolve();await first;await turn();expect(c.sent).toHaveLength(1);await s.close();
 });
 it('bounds a held send and retains failed native close rather than notifying settlement',async()=>{
  vi.useFakeTimers();const c=new Channel(),send=held(),close=held();c.before=()=>send.promise;c.closePort=()=>close.promise;
  const s=new DirectDeviceSession(c),released=vi.fn();s.subscribeClosed(released);
  const task=s.synchronizeWithin(deadline(20),new AbortController().signal).catch(e=>e);
  await turn();await vi.advanceTimersByTimeAsync(21);expect((await task).message).toBe('DIRECT_SYNC_EXPIRED');
  expect(released).not.toHaveBeenCalled();close.reject(Error('NATIVE_UNKNOWN'));
  await expect(s.close()).rejects.toThrow('NATIVE_UNKNOWN');send.resolve();await turn();expect(c.sent).toHaveLength(1);
 });
 it('abort closes actual pending request; optional-window-free synchronize is not restricted',async()=>{
  const c=new Channel(),s=new DirectDeviceSession(c),abort=new AbortController(),send=held();c.before=()=>send.promise;
  const task=s.synchronizeWithin(deadline(),abort.signal).catch(e=>e);await turn();abort.abort();
  expect((await task).message).toBe('DIRECT_SYNC_ABORTED');expect(c.closed).toBe(1);send.resolve();await s.close();
  const other=new DirectDeviceSession(new Channel());await other.synchronize();await other.close();
 });
 it('does not renew the window at reliable ACK retry',async()=>{
  vi.useFakeTimers();const c=new Channel();c.dropAck=true;const s=new DirectDeviceSession(c);
  const ack=held();c.before=async f=>{if(f.kind===Kind.ManifestAccept)ack.resolve();};
  const task=s.synchronizeWithin(deadline(1100),new AbortController().signal).catch(e=>e);
  await ack.promise;await turn();await vi.advanceTimersByTimeAsync(1001);
  expect(c.sent.filter(f=>f.kind===Kind.ManifestAccept)).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(100);expect((await task).message).toBe('DIRECT_SYNC_EXPIRED');await s.close();
 });
});

async function holderFixture(){
 const crypto=new BleDirectCrypto(webcrypto as unknown as Crypto),secret=bytes(32,6),binding=bytes(16,7);
 const authority={deviceInstanceId:bytes(16,2),taskScope:bytes(16,3),rootDigest:bytes(32,4)};
 const peer={deviceInstanceId:base64UrlEncode(authority.deviceInstanceId),controllerId:base64UrlEncode(bytes(16,5)),
  domain:2 as const,accessEpoch:1,credentialVersion:1,permissions:15 as const,transportId:base64UrlEncode(bytes(16,8)),
  sessionId:base64UrlEncode(binding),generation:1};
 let nonce=0,sequence=0;let challenge:Uint8Array=new Uint8Array(),intent:any;
 const operations:number[]=[];
 const retire=vi.fn(async()=>undefined);
 const holder=createAdminTaskPrivateHolder({secret,binding,peer,deviceInstanceId:authority.deviceInstanceId,crypto,
  checkCurrent(){},readBinding:()=>binding.slice(),retire,subscribeCredentialChange:()=>()=>undefined});
 holder.port.bindSender(async(raw,permit)=>{
  const seq=++sequence;permit(seq,false,raw);permit(seq,true,raw);
  const r=new CborReader(raw);r.readArraySize(3);r.readUnsigned();const op=r.readUnsigned(),payload=r.readBytes(197);r.finish();operations.push(op);
  if(op===2){
   intent={operation:2 as const,prepare:payload,authority};
   const local=inspectAdminTaskIntent(intent),digest=await crypto.sha256(local.digestTranscript);
   challenge=a([u(1),b(authority.deviceInstanceId),b(authority.taskScope),b(authority.rootDigest),b(bytes(16,++nonce)),b(local.requestId),b(digest)]);
   holder.port.observeResult(a([u(1),u(4),b(challenge)]),seq);
  }else{
   const request=inspectAdminTaskIntent(intent).requestId;
   const fields=a([u(1),u(2),u(2),b(request),u(1),u(0),Uint8Array.of(0xf6)]);
   const mac=await crypto.hmac(secret,a([t('blinker.task-result.v1'),challenge,fields]));
   const result=a([u(1),u(2),u(2),b(request),u(1),u(0),Uint8Array.of(0xf6),b(mac)]);
   const proof=a([u(1),b(request),b(bytes(16,nonce)),b(await crypto.sha256(result)),b(bytes(16,11)),b(binding),b(bytes(32,12))]);
   holder.port.observeResult(a([u(1),u(5),b(result)]),seq);holder.port.observeDeviceProof(proof,seq);
  }
 });
 return{holder,retire,peer,operations,get challenge(){return challenge.slice();},async read(token:ReturnType<typeof holder.reserveNonceBudget>,i:number){
  intent={operation:2 as const,prepare:a([u(1),b(bytes(16,i)),u(0),u(0xffffffff)]),authority};
  const lease=holder.capture(token),signal=new AbortController().signal;
  await lease.prepare(intent,signal,deadline());
  const request=inspectAdminTaskIntent(intent).requestId,digest=await crypto.sha256(inspectAdminTaskIntent(intent).digestTranscript);
  const grant=a([u(2),b(authority.deviceInstanceId),b(authority.taskScope),b(bytes(16,nonce)),b(request),b(digest),u(8),u(0),u(1),u(2),b(bytes(64))]);
  await lease.commit(grant,signal);
 }};
}
describe('actual private holder nonce reservation',()=>{
 it('counts 32 real Prepare/Commit pairs across captures, preserves history and refuses budget 33 before another Prepare',async()=>{
  const f=await holderFixture();
  for(let i=1;i<=32;i++){const token=f.holder.reserveNonceBudget(1);await f.read(token,i);expect(token.used()).toBe(1);token.release();}
  expect(f.holder.readBudget()).toEqual({remainingNonces:0,idle:true});
  expect(()=>f.holder.reserveNonceBudget(1)).toThrow();expect(f.retire).not.toHaveBeenCalled();f.holder.close();
 });
 it('cannot bypass or duplicate an exclusive token; releasing one does not reset nonces',async()=>{
  const f=await holderFixture(),token=f.holder.reserveNonceBudget(2);
  expect(()=>f.holder.capture()).toThrow();expect(()=>f.holder.reserveNonceBudget(1)).toThrow();
  await f.read(token,1);token.release();token.release();
  expect(f.holder.readBudget()).toEqual({remainingNonces:31,idle:true});
  expect(()=>f.holder.capture(token)).toThrow();f.holder.close();
 });
 it('supports generic budgets, defaults to full32, rejects impossible/invalid declared bounds',()=>{
  const binding={authority:'https://fixed',accountId:'a',deviceId:'d',authorityOperation:1 as const};
  expect(snapshotNonceBudget(binding)).toBe(32);
  expect(snapshotNonceBudget({...binding,snapshotBudget:{maxTargets:7,maxRecords:9}})).toBe(18);
  expect(snapshotNonceBudget({...binding,snapshotBudget:{maxTargets:0,maxRecords:0}})).toBe(3);
  expect(snapshotNonceBudget({...binding,snapshotBudget:{maxTargets:1,maxRecords:4}})).toBe(7);
  expect(snapshotNonceBudget({...binding,offlineAnchor:'warm',snapshotBudget:{maxTargets:1,maxRecords:4}})).toBe(8);
  expect(snapshotNonceBudget({...binding,offlineAnchor:'warm',snapshotBudget:{maxTargets:24,maxRecords:4}})).toBe(31);
  expect(()=>snapshotNonceBudget({...binding,offlineAnchor:'warm',snapshotBudget:{maxTargets:25,maxRecords:4}})).toThrow();
  expect(()=>snapshotNonceBudget({...binding,snapshotBudget:{maxTargets:29,maxRecords:0}})).toThrow();
  expect(()=>snapshotNonceBudget({...binding,snapshotBudget:{maxTargets:-1,maxRecords:4}})).toThrow();
  const profile={contract:'admin-ble-tasks/3',sealed:true,bindings:[{...binding,snapshotBudget:{maxTargets:7,maxRecords:9}}]};
  expect(readTaskCarrierProfile({value:profile}).bindings[0].snapshotBudget).toEqual({maxTargets:7,maxRecords:9});
 });
 it('restricts ATT20 pacing to a sealed, single four-slot BLE binding and rejects ambiguous opt-ins',()=>{
  const row={authority:'https://test',accountId:'owner',deviceId:'ble_AgICAgICAgICAgICAgICAg',
   authorityOperation:1,att20Pacing:'esp32-nimble-ack',snapshotBudget:{maxTargets:1,maxRecords:4}};
  const read=(bindings:unknown[],sealed=true)=>readTaskCarrierProfile({value:{contract:'admin-ble-tasks/3',sealed,bindings}});
  expect(read([row]).bindings[0].att20Pacing).toBe('esp32-nimble-ack');
  expect(read([row],false).bindings).toHaveLength(0);
  expect(read([row,{...row,deviceId:'ble_AQEBAQEBAQEBAQEBAQEBAQ'}]).bindings).toHaveLength(0);
  for(const change of [{att20Pacing:true},{att20Pacing:'auto'},{authorityOperation:2},{deviceId:'device_plain'},
    {deviceId:'ble_AAAAAAAAAAAAAAAAAAAAAA'},{deviceId:'ble_BBBBBBBBBBBBBBBBBBBBBB'},
    {snapshotBudget:{maxTargets:1,maxRecords:5}},{snapshotBudget:{maxTargets:0,maxRecords:4}}]){
   expect(read([{...row,...change}]).bindings).toHaveLength(0);
  }
  const getter=vi.fn(()=>row.att20Pacing);
  expect(read([Object.defineProperty({...row},'att20Pacing',{get:getter})]).bindings).toHaveLength(0);
  expect(getter).not.toHaveBeenCalled();
 });
 it('does not abandon another owner or release its nonce reservation', async () => {
  const f = await holderFixture();
  try {
   const first = f.holder.capture(), next = f.holder.capture();
   first.abandonUnused();
   next.assertCurrent();
   expect(f.holder.readBudget().idle).toBe(false);
   next.abandonUnused();
   next.abandonUnused();
   expect(() => next.assertCurrent()).toThrow();
   expect(f.holder.readBudget().idle).toBe(true);
   const token = f.holder.reserveNonceBudget(1), held = f.holder.capture(token);
   held.abandonUnused();
   token.assertCurrent();
   expect(token.used()).toBe(0);
   expect(f.holder.readBudget().idle).toBe(false);
   await f.read(token, 31);
   held.abandonUnused();
   expect(token.used()).toBe(1);
   token.release();
   expect(f.holder.readBudget()).toEqual({ remainingNonces: 31, idle: true });
   expect(f.retire).not.toHaveBeenCalled();
  } finally { f.holder.close(); }
 });
 it('an unprepared live capture cannot be treated as idle for renewal',async()=>{
  const f=await holderFixture();f.holder.capture();
  expect(f.holder.readBudget().idle).toBe(false);expect(()=>f.holder.reserveNonceBudget(1)).toThrow();
  f.holder.close();
 });
 it('releases an unused reserved capture irreversibly without closing or resetting nonce history',async()=>{
  const f=await holderFixture(),token=f.holder.reserveNonceBudget(1),lease=f.holder.capture(token);
  token.release();expect(()=>lease.assertCurrent()).toThrow();
  expect(f.holder.readBudget()).toEqual({remainingNonces:32,idle:true});expect(f.retire).not.toHaveBeenCalled();f.holder.close();
 });
});

describe('normal TaskClient durable renewal admission (no RF port)',()=>{
 const id='device_01234567-89ab-cdef-0123-456789abcdef';
 function clientFixture(pending:boolean,insufficient:boolean){
  const account={authority:API.BASE_URL,accountId:'synthetic-owner',sessionEpoch:1};
  const request={contract:'device-tasks/1',requestId:base64UrlEncode(bytes(16,3)),operation:'initialize'};
  const storage={getItem:vi.fn(async()=>pending?JSON.stringify(request):null),
    setItem:vi.fn(async()=>undefined),removeItem:vi.fn(async()=>undefined),compareAndSet:vi.fn(async()=>true)};
  const api={selectCarrier:()=> 'ble-typed-v3',captureCarrier:vi.fn((_id:string,_a:any,d:any)=>({
    carrier:'ble-typed-v3',account,deviceId:id,deadline:d,authorityOperation:1,assertCurrent(){},
  })),
    prepareCarrier:vi.fn(async(_id:string,_a:any,d:any,_kind:any,_s:any,gate:()=>Promise<void>)=>{
      if(insufficient)await gate();
      return{carrier:'ble-typed-v3',account,deviceId:id,deadline:d,authorityOperation:1,assertCurrent(){}};
    }),executeCarrier:vi.fn(async()=>{throw Error('CONTROLLED_RF_NOT_EXECUTED');})};
  const client=new DeviceTaskClient(api as any,storage,()=>account,()=>bytes(16,4));
  return{client,api,storage};
 }
 it('insufficient budget checks the real durable pending row and cannot renew or dispatch',async()=>{
  const f=clientFixture(true,true);
  await expect(f.client.read(id)).rejects.toThrow('TASK_RENEWAL_BLOCKED');
  expect(f.api.executeCarrier).not.toHaveBeenCalled();expect(f.api.captureCarrier).toHaveBeenCalledOnce();
  expect(f.storage.compareAndSet).not.toHaveBeenCalled();
 });
 it('sufficient budget preserves the pre-existing ability to query while a write is pending',async()=>{
  const f=clientFixture(true,false);
  await expect(f.client.read(id)).rejects.toThrow('CONTROLLED_RF_NOT_EXECUTED');
  expect(f.api.executeCarrier).toHaveBeenCalledOnce();expect(f.storage.getItem).not.toHaveBeenCalled();
 });
 it('counts held IDB time before renewal or new journal and fences the key until real settlement',async()=>{
  vi.useFakeTimers();const f=clientFixture(false,false);let finish!:(v:null)=>void;
  f.storage.getItem.mockImplementation(()=>new Promise(resolve=>{finish=resolve;}));
  const task=f.client.submit(id,{operation:'initialize'}).catch(e=>e);await turn();
  await vi.advanceTimersByTimeAsync(15001);expect((await task).message).toBe('TASK_DEADLINE_EXPIRED');
  await expect(f.client.read(id)).rejects.toThrow('TASK_BUSY');
  finish(null);await turn();
  expect(f.api.prepareCarrier).not.toHaveBeenCalled();expect(f.storage.compareAndSet).not.toHaveBeenCalled();
 });
});

describe('real Typed API RAM pair prevents renewal after lost complete',()=>{
 it('keeps the actual verified holder pair; no renewal gate, second Grant or Commit until original RAM retirement',async()=>{
  vi.useFakeTimers();const f=await holderFixture(),id='device_01234567-89ab-cdef-0123-456789abcdef';
  const account={authority:API.BASE_URL,accountId:'synthetic-owner',sessionEpoch:1},signal=new AbortController().signal;
  const renewed=vi.fn(async()=>undefined),actions:string[]=[];
  const issuer={request:async(_id:string,v:any)=>{
   actions.push(v.action);
   if(v.action==='begin')return{...v,attemptId:'12345678-1234-4234-8234-123456789abc',expiresAt:Date.now()+1000,authority:null};
   if(v.action==='issue'){
    const c=decodeAdminTaskChallenge(f.challenge),grant=a([u(2),b(c.deviceInstanceId),b(c.taskScope),b(c.nonce),b(c.requestId),
     b(c.operationDigest),u(8),u(0),u(1),u(2),b(bytes(64))]);
    return{...v,requestId:base64UrlEncode(c.requestId),exactGrant:base64UrlEncode(grant)};
   }
   throw Error('CONTROLLED_COMPLETE_RESPONSE_LOST');
  }};
  const ports={
   captureAdminTaskPrivateContext:()=>f.holder.context(),
   captureAdminTaskPrivateLease:(_id:string,token:any)=>f.holder.capture(token),
   prepareAdminTaskConnection:async(_id:string,limit:number,_d:any,_s:any,gate:()=>Promise<void>)=>{
    if(f.holder.readBudget().remainingNonces<limit){await gate();throw Error('CONTROLLED_NORMAL_RENEWAL_NOT_EXECUTED');}
    return{...f.holder.context(),reservation:f.holder.reserveNonceBudget(limit)};
   }};
  const profile={contract:'admin-ble-tasks/3' as const,sealed:true,bindings:[{...account,deviceId:id,authorityOperation:1 as const}]};
  const bootstrap={request:async()=>({scopeStatus:'ACTIVE',proofStatus:'CURRENT_SESSION'})};
  const api=new TypedBleTaskApi({} as any,issuer as any,ports as any,profile,()=>account,()=>bytes(16,9),bootstrap as any);
  const first=await api.prepareCarrier(id,account,deadline(15000),'single',signal,renewed);
  await expect(api.executeCarrier(first,{contract:'device-tasks/1',requestId:base64UrlEncode(bytes(16,10)),
   operation:'read',expectedRevision:0,index:null},signal)).rejects.toThrow('CONTROLLED_COMPLETE_RESPONSE_LOST');
  expect(f.operations).toEqual([2,3]);expect(actions).toEqual(['begin','issue','complete']);
  await expect(api.prepareCarrier(id,account,deadline(15000),'snapshot',signal,renewed)).rejects.toThrow('TASK_RENEWAL_BLOCKED');
  expect(renewed).not.toHaveBeenCalled();expect(f.retire).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(15001);
  await expect(api.prepareCarrier(id,account,deadline(15000),'snapshot',signal,renewed)).rejects.toThrow('CONTROLLED_NORMAL_RENEWAL_NOT_EXECUTED');
  expect(renewed).toHaveBeenCalledOnce();expect(f.operations).toEqual([2,3]);expect(actions).toEqual(['begin','issue','complete']);
  // This port deliberately does not create a second native owner or any server archive.
  f.holder.close();
 });
});

describe('recovery of pending BLE authority before a device operation', () => {
  it.each(['reserved', 'begin', 'prepared', 'cancel'])('allows a later read when %s fails before Prepare', async failure => {
    const f = await holderFixture();
    const id = 'device_01234567-89ab-cdef-0123-456789abcdef';
    const account = { authority: API.BASE_URL, accountId: 'owner', sessionEpoch: 1 };
    const encoded = (n: number, seed: number) => base64UrlEncode(bytes(n, seed));
    const pending = taskRequest({ contract: 'device-tasks/1', operation: 'remove',
      requestId: encoded(16, 11), expectedRevision: 1, taskId: 3 });
    const abort = new AbortController();
    let raw: string | null = JSON.stringify(newTaskCarrierJournal(pending));
    const storage = {
      getItem: async () => raw,
      setItem: vi.fn(), removeItem: vi.fn(),
      compareAndSet: async (_key: string, expected: string | null, next: string | null) => {
        if (raw !== expected) return false;
        const phase = next && JSON.parse(next).checkpoints.authority?.phase;
        if (phase === failure) return false;
        raw = next;
        if (phase === 'reserved' && failure === 'cancel') abort.abort();
        return true;
      },
    };
    const actions: string[] = [];
    const issuer = { request: async (_id: string, input: { action: string }) => {
      actions.push(input.action);
      if (input.action === 'lookup') throw Error('ORIGINAL_LOOKUP');
      if (failure === 'begin') throw Error('ISSUER_OFFLINE');
      return { requestId: encoded(16, 21), attemptId: 'abc00000-01ab-4000-babc-0123456789ab', expiresAt: Date.now() + 5000,
        authority: { expectedRoot: encoded(32, 0), replacementRoot: encoded(32, 4), taskScope: encoded(16, 3) } };
    } };
    const cloud = vi.fn(), capture = vi.fn(() => f.holder.capture());
    const api = new TypedBleTaskApi({ execute: cloud }, issuer as never, {
      captureAdminTaskPrivateContext: () => f.holder.context(), captureAdminTaskPrivateLease: capture,
      prepareAdminTaskConnection: vi.fn(),
    }, { contract: 'admin-ble-tasks/3', sealed: true, bindings: [
      { authority: account.authority, accountId: account.accountId, deviceId: id, authorityOperation: 1 },
    ] }, () => account, () => bytes(16, 20), {
      request: async () => ({ scopeStatus: 'ABSENT' as const, proofStatus: 'CURRENT_SESSION' as const }),
    });
    const client = new DeviceTaskClient(api, storage, () => account, () => bytes(16, 21));
    try {
      const result = client.synchronizeAuthority(id, await client.inspect(id), abort.signal);
      if (failure === 'cancel') await expect(result).rejects.toThrow();
      else await expect(result).rejects.toThrow(failure === 'begin' ? 'ISSUER_OFFLINE' : 'TASK_JOURNAL_CHANGED');
      expect(capture).toHaveBeenCalledTimes(1);
      const saved = await client.inspect(id);
      expect(saved.pending).toEqual(pending);
      expect(saved.authority?.requestId).toBe(encoded(16, 21));
      const beforeLookup = raw;
      await expect(client.synchronizeAuthority(id, saved)).rejects.toThrow(
        failure === 'reserved' ? 'TASK_RECOVERY_METADATA_REQUIRED' : 'ORIGINAL_LOOKUP');
      expect(raw).toBe(beforeLookup);
      expect(actions).toEqual(failure === 'reserved' ? [] : failure === 'cancel' ? ['lookup'] : ['begin', 'lookup']);
      expect(cloud).not.toHaveBeenCalled();
      expect(capture).toHaveBeenCalledTimes(1);
      expect(f.retire).not.toHaveBeenCalled();
      expect(f.operations).toEqual([]);
      expect(f.holder.readBudget()).toEqual({ remainingNonces: 32, idle: true });
      expect(() => capture.mock.results[0].value.assertCurrent()).toThrow();
      const token = f.holder.reserveNonceBudget(1);
      await f.read(token, 23);
      token.release();
      expect(f.operations).toEqual([2, 3]);
      expect(f.holder.readBudget()).toEqual({ remainingNonces: 31, idle: true });
    } finally { f.holder.close(); }
  });
});

describe('original click context across durable wait actual TaskClient and Typed API',()=>{
 it('pins original holder before held IDB; an external same-ID successor receives zero Prepare or HTTP',async()=>{
  const old=await holderFixture(),successor=await holderFixture();
  let current=old,raw:string|null=null,finish!:(v:null)=>void,reads=0;
  const storage={getItem:vi.fn(async()=>++reads===1?await new Promise<null>(resolve=>{finish=resolve;}):raw),
   setItem:vi.fn(async()=>undefined),removeItem:vi.fn(async()=>{raw=null;}),
   compareAndSet:vi.fn(async(_key:string,expected:string|null,next:string|null)=>{if(raw!==expected)return false;raw=next;return true;})};
  const id='device_01234567-89ab-cdef-0123-456789abcdef',account={authority:API.BASE_URL,accountId:'synthetic-owner',sessionEpoch:1};
  const prepare=vi.fn(async(_id:string,limit:number)=>({...current.holder.context(),reservation:current.holder.reserveNonceBudget(limit)}));
  const issuer={request:vi.fn(async()=>{throw Error('CONTROLLED_HTTP_MUST_NOT_BE_REACHED');})};
  const bootstrap={request:vi.fn(async()=>({scopeStatus:'ACTIVE',proofStatus:'CURRENT_SESSION'}))};
  const api=new TypedBleTaskApi({} as any,issuer as any,{
   prepareAdminTaskConnection:prepare,captureAdminTaskPrivateContext:()=>current.holder.context(),
   captureAdminTaskPrivateLease:(_id:string,token:any)=>current.holder.capture(token),
  } as any,{contract:'admin-ble-tasks/3',sealed:true,bindings:[{authority:account.authority,accountId:account.accountId,deviceId:id,authorityOperation:1}]},
  ()=>account,()=>bytes(16,20),bootstrap as any);
  const client=new DeviceTaskClient(api,storage,()=>account,()=>bytes(16,21));
  const task=client.submit(id,{operation:'initialize'}).catch(e=>e);await turn();
  old.holder.close();current=successor;finish(null);await task;
  expect(prepare).not.toHaveBeenCalled();expect(bootstrap.request).not.toHaveBeenCalled();expect(issuer.request).not.toHaveBeenCalled();
  expect(old.operations).toEqual([]);expect(successor.operations).toEqual([]);expect(storage.compareAndSet).not.toHaveBeenCalled();
  successor.holder.close();
 });
});
