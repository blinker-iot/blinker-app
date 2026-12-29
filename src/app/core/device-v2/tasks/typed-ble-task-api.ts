import type {TaskApi,TaskTimingObserver} from './client';
import {TaskRequest,TaskResponse,TaskIntent,taskRequest,taskDeviceId,type TaskCatalog} from './contract';
import {verifyTaskCatalogCandidates} from './catalog-candidate';
import {TaskCarrierApi,TaskCarrierChoice,TaskCarrierProfile,TaskCarrierCheckpoint,TaskOperationDeadline,taskCarrierBinding,taskOperationDeadline,assertTaskOperation,snapshotNonceBudget} from './task-carrier-context';
import {TaskCarrierJournalRecord,TaskCarrierReceipt} from './task-carrier-journal';
import {DeviceV2AccountContext} from '../account-scope';
import type {DeviceV2BleService} from '../../services/device-v2-ble.service';
import {DigestIssuer} from '../ble-direct/http-admin-task-digest-issuer';
import {verifyBleTaskWithin} from '../ble-direct/admin-task-verification';
import {ADMIN_TASK_DIGEST_CONTRACT,DigestPeer,DigestRequest,DigestResponse,digestBytes,snapshotDigestPeer} from '../ble-direct/admin-task-digest-contract';
import {AdminTaskPrivateLease} from '../ble-direct/admin-task-private-holder';
import {localTaskPrepare,localListPrepare} from '../ble-direct/admin-task-local-intent';
import {localTaskResponse,localListPage} from '../ble-direct/admin-task-local-projection';
import {decodeUnverifiedAdminTaskResult,decodeAdminTaskChallenge,TaskWireResult} from '../ble-direct/admin-task-result';
import {base64UrlEncode,base64UrlDecode} from '../base64url';
import {encodeCanonicalArray as a,encodeCanonicalByteString as b,encodeCanonicalUnsigned as u} from '../../protocol/device-v2/codec';
import {snapshotRequest,snapshotResponse,type TaskSnapshotRequest} from './snapshot-contract';
import {constantTimeEqual} from '../ble-direct/crypto';
import {type BootstrapStatus,BootstrapStatusPort,BOOTSTRAP_STATUS_CONTRACT} from '../ble-direct/http-admin-task-bootstrap-status';

function need(v:unknown,code='TASK_OUTCOME_UNKNOWN'):asserts v {if(!v)throw Error(code);}
function assertBeginWindow(expiresAt: number): void {
  // Begin has not issued a grant. A server deadline outside its entire
  // lifetime is a timing problem, not evidence of a lost device result.
  const now = Date.now();
  need(expiresAt > now && expiresAt <= now + 15000, 'TASK_BLE_TIME_WINDOW_INVALID');
}
type Evidence=Awaited<ReturnType<AdminTaskPrivateLease['commit']>>;
type BlePorts=Pick<DeviceV2BleService,'captureAdminTaskPrivateLease'|'captureAdminTaskPrivateContext'|'prepareAdminTaskConnection'>;
interface RamEvidence {lease:AdminTaskPrivateLease;pair:Evidence;challenge:Uint8Array;attemptId:string;deadline:TaskOperationDeadline;timer:ReturnType<typeof setTimeout>;}

export class TypedBleTaskApi implements TaskCarrierApi {
 private readonly nextChallenge=new Map<string,number>();private readonly active=new Set<string>();private readonly ram=new Map<string,RamEvidence>();
 // One complete directory only. A new private holder has a distinct frozen peer,
 // even when reconnecting to the same device. No table, grant or status is cached.
 private directory=new WeakMap<Readonly<DigestPeer>,{scope:string;catalog:TaskCatalog}>();
 private readonly budgets=new WeakMap<TaskCarrierChoice,{metadata:number}>();
 constructor(private readonly cloud:TaskApi,private readonly issuer:DigestIssuer,private readonly ble:BlePorts,private readonly profile:TaskCarrierProfile,
  private readonly account:()=>DeviceV2AccountContext,private readonly random:()=>Uint8Array=()=>crypto.getRandomValues(new Uint8Array(16)),private readonly bootstrap?:BootstrapStatusPort,
  private readonly manifestTargets?:(id:string)=>TaskCatalog['targets']|undefined){}
 captureCarrier(id:string,account:DeviceV2AccountContext,originalDeadline?:TaskOperationDeadline):TaskCarrierChoice {
  taskDeviceId(id);const captured=Object.freeze({...account}),binding=taskCarrierBinding(this.profile,captured,id),deadline=originalDeadline??taskOperationDeadline();
  const checkAccount=()=>{const now=this.account();need(now.authority===captured.authority&&now.accountId===captured.accountId&&now.sessionEpoch===captured.sessionEpoch,'TASK_ACCOUNT_CHANGED');};
  checkAccount();let original:ReturnType<BlePorts['captureAdminTaskPrivateContext']>;
  if(binding){try{original=this.ble.captureAdminTaskPrivateContext(id);}catch{original=undefined;}}
  const peer=original?snapshotDigestPeer(original.peer):undefined;
  const assertCurrent=()=>{checkAccount();if(binding){need(original,'TASK_BLE_CONNECTION_REQUIRED');original.assertCurrent();}};
  return Object.freeze({carrier:binding?'ble-typed-v3':'cloud-v1',account:captured,deviceId:id,authorityOperation:binding?.authorityOperation??1,offlineAnchor:binding?.offlineAnchor,deadline,peer,assertCurrent});
 }
 selectCarrier(id:string,account:DeviceV2AccountContext):'cloud-v1'|'ble-typed-v3'{taskDeviceId(id);return taskCarrierBinding(this.profile,account,id)?'ble-typed-v3':'cloud-v1';}
 async prepareCarrier(id:string,account:DeviceV2AccountContext,deadline:TaskOperationDeadline,kind:'snapshot'|'single',
  signal:AbortSignal,assertRenewable:()=>Promise<void>,original?:TaskCarrierChoice):Promise<TaskCarrierChoice>{
  const captured=Object.freeze({...account}),binding=taskCarrierBinding(this.profile,captured,id);
  if(!binding)throw Error('TASK_CARRIER_MISMATCH');
  const checkAccount=()=>{assertTaskOperation(deadline,signal);const a=this.account();need(a.authority===captured.authority&&a.accountId===captured.accountId&&a.sessionEpoch===captured.sessionEpoch,'TASK_ACCOUNT_CHANGED');};
  const key=JSON.stringify([captured.authority,captured.accountId,id,'']);
  checkAccount();need(!this.active.has(key),'TASK_BUSY');
  const initial=original??this.captureCarrier(id,captured,deadline);
  need(initial.deviceId===id&&initial.carrier==='ble-typed-v3'&&initial.account.authority===captured.authority
   &&initial.account.accountId===captured.accountId&&initial.account.sessionEpoch===captured.sessionEpoch
   &&initial.deadline.wall===deadline.wall&&initial.deadline.monotonic===deadline.monotonic,'TASK_CONNECTION_CHANGED');
  initial.assertCurrent();
  const limit=kind==='snapshot'?snapshotNonceBudget(binding):1+(binding.offlineAnchor==='warm'?1:0);
  const context=await this.ble.prepareAdminTaskConnection(id,limit,deadline,signal,async()=>{
   checkAccount();need(!this.active.has(key),'TASK_BUSY');
   need(![...this.ram.keys()].some(k=>k.startsWith(JSON.stringify([captured.authority,captured.accountId,id]).slice(0,-1)+',')),'TASK_RENEWAL_BLOCKED');
   await assertRenewable();checkAccount();
  },initial);
  try{
   checkAccount();context.assertCurrent();
   if(context.renewed!==true){initial.assertCurrent();need(JSON.stringify(initial.peer)===JSON.stringify(context.peer),'TASK_CONNECTION_CHANGED');}
   const choice:TaskCarrierChoice=Object.freeze({carrier:'ble-typed-v3',account:captured,deviceId:id,
    authorityOperation:binding.authorityOperation,offlineAnchor:binding.offlineAnchor,deadline,
    snapshotBudget:binding.snapshotBudget,nonceReservation:context.reservation,peer:snapshotDigestPeer(context.peer),
    assertCurrent:()=>{checkAccount();context.assertCurrent();}});
   this.budgets.set(choice,{metadata:0});return choice;
  }catch(error){context.reservation.release();throw error;}
 }
 execute(id:string,request:TaskRequest,signal:AbortSignal,onDispatch?:()=>void,onTiming?:TaskTimingObserver,limitMonotonic?:number){
  const choice=this.captureCarrier(id,this.account(),taskOperationDeadline(limitMonotonic));
  if(choice.carrier==='cloud-v1')return this.executeCloud(id,request,signal,onDispatch,onTiming,limitMonotonic);
  return this.executeCarrier(choice,request,signal,onDispatch,onTiming);
 }
 executeCloud(id:string,request:TaskRequest,signal:AbortSignal,onDispatch?:()=>void,onTiming?:TaskTimingObserver,limitMonotonic?:number){
  return this.cloud.execute(id,request,signal,onDispatch,onTiming,limitMonotonic);
 }
 supportsSnapshot(id:string){return this.selectCarrier(id,this.account())==='cloud-v1'?this.cloud.supportsSnapshot?.(id)===true:false;}
 snapshot(id:string,request:TaskSnapshotRequest,signal:AbortSignal,onTiming?:TaskTimingObserver,limitMonotonic?:number,current?:()=>void){
  const c=this.captureCarrier(id,this.account(),taskOperationDeadline(limitMonotonic));
  need(c.carrier==='cloud-v1'&&this.cloud.snapshot,'TASK_CARRIER_MISMATCH');
  return this.cloud.snapshot!(id,request,signal,onTiming,limitMonotonic,()=>{c.assertCurrent();current?.();});
 }
 private check(c:TaskCarrierChoice,signal:AbortSignal){c.assertCurrent();assertTaskOperation(c.deadline,signal);need(c.carrier==='ble-typed-v3','TASK_CARRIER_MISMATCH');
  need(this.profile.contract==='admin-ble-tasks/3'&&this.profile.sealed===true,'TASK_ISSUER_UNSEALED');}
 private key(c:Pick<TaskCarrierChoice,'account'|'deviceId'>,requestId=''){return JSON.stringify([c.account.authority,c.account.accountId,c.deviceId,requestId]);}
 private req(intent:TaskIntent,requestId=base64UrlEncode(this.random())){return taskRequest({...intent,contract:'device-tasks/1',requestId});}
 private peerContext(c:TaskCarrierChoice,signal:AbortSignal){this.check(c,signal);const context=this.ble.captureAdminTaskPrivateContext(c.deviceId);need(context&&c.peer,'TASK_BLE_CONNECTION_REQUIRED');context.assertCurrent();
  need(JSON.stringify(snapshotDigestPeer(context.peer))===JSON.stringify(c.peer),'TASK_CONNECTION_CHANGED');return context;}
 private async wait(c:TaskCarrierChoice,signal:AbortSignal,until:number){
  this.check(c,signal);
  // Timers can truncate fractions or wake early. Never admit Prepare until the
  // monotonic boundary has actually passed on this session.
  while(performance.now()<until){
   const ms=Math.max(1,Math.ceil(Math.min(until,c.deadline.monotonic)-performance.now()));
   await new Promise<void>((resolve,reject)=>{const stop=()=>{clearTimeout(timer);signal.removeEventListener('abort',stop);reject(Error('TASK_CANCELLED'));};
    const timer=setTimeout(()=>{signal.removeEventListener('abort',stop);resolve();},ms);signal.addEventListener('abort',stop,{once:true});if(signal.aborted)stop();});
   this.check(c,signal);
  }
 }
 private emit(observer:TaskTimingObserver|undefined,request:TaskRequest,phase:'pace'|'http'|'validate',start:number,status:'ok'|'error'){
  try{observer?.({operation:request.operation,phase,durationMs:Math.max(0,performance.now()-start),status});}catch{}
 }
 private erase(key:string){const item=this.ram.get(key);if(!item)return;clearTimeout(item.timer);item.pair.exactResult.fill(0);item.pair.exactDeviceProof.fill(0);item.challenge.fill(0);this.ram.delete(key);}
 private retain(c:TaskCarrierChoice,request:TaskRequest,lease:AdminTaskPrivateLease,pair:Evidence,challenge:Uint8Array,begin:DigestResponse,deadline:TaskOperationDeadline){
  const key=this.key(c,request.requestId);this.erase(key);need(this.ram.size<16);
  const timer=setTimeout(()=>this.erase(key),Math.max(1,Math.min(c.deadline.wall-Date.now(),c.deadline.monotonic-performance.now())));
  this.ram.set(key,{lease,pair,challenge:challenge.slice(),attemptId:begin.attemptId,deadline,timer});
 }
 private checkRetainedResult(ram:RamEvidence){
  // A WebView can resume before its cleanup timer, and the issuer can set a
  // shorter window. Calling an expired lease's assertion retires the live
  // connection. A receipt query cannot extend that lease or reuse its result.
  need(Date.now()<ram.deadline.wall&&performance.now()<ram.deadline.monotonic,'TASK_DIGEST_CONFIRMED_RESULT_UNAVAILABLE');
  ram.lease.assertCurrent();
 }
 private async run(c:TaskCarrierChoice,request:TaskRequest,signal:AbortSignal,onDispatch?:()=>void,onTiming?:TaskTimingObserver,
  checkpoint?:TaskCarrierCheckpoint,prepared?:ReturnType<typeof localTaskPrepare>,expectedPeer?:Readonly<DigestPeer>,authorityRecovery=false,statusChecked=false):Promise<TaskWireResult>{
  this.check(c,signal);const connection=this.peerContext(c,signal),peer=snapshotDigestPeer(connection.peer);
  if(request.operation==='initialize'){
   need(c.authorityOperation!=='existing','TASK_PAIRED_ORIGINAL_REQUIRED');
   this.directory.delete(connection.peer);
  }
  if(expectedPeer)need(JSON.stringify(peer)===JSON.stringify(expectedPeer),'TASK_CONNECTION_CHANGED');
  if(!statusChecked){
   need(this.bootstrap,'TASK_BOOTSTRAP_STATUS_REQUIRED');
   let status:Readonly<BootstrapStatus>;
   try {
    status=await this.bootstrap.request(c.deviceId,{contract:BOOTSTRAP_STATUS_CONTRACT,requestId:base64UrlEncode(this.random()),peer},signal,c.deadline);
   } catch(error) {
    // This signal applies only to this status call. Never infer non-dispatch
    // from an error code returned by a later grant, device or receipt step.
    checkpoint?.bootstrapRejected?.();
    throw error;
   }
   this.check(c,signal);connection.assertCurrent();need(status.scopeStatus!=='UNKNOWN','TASK_BOOTSTRAP_STATUS_UNKNOWN');
   // Status may prompt the owner, but cannot select a different authority operation.
   if(status.scopeStatus==='ABSENT'||status.scopeStatus==='NEEDS_REBIND'){
    need(c.authorityOperation!=='existing','TASK_PAIRED_ORIGINAL_REQUIRED');
    const required=status.scopeStatus==='ABSENT'?1:2;
    need(status.proofStatus==='CURRENT_SESSION'&&c.authorityOperation===required
     &&taskCarrierBinding(this.profile,c.account,c.deviceId)?.authorityOperation===required,'TASK_BOOTSTRAP_PROFILE_MISMATCH');
    need(request.operation==='initialize',required===1?'TASK_SCOPE_REQUIRED':'TASK_AUTHORITY_REQUIRED');
   }else{
    need(status.scopeStatus==='ACTIVE','TASK_BOOTSTRAP_STATUS_INVALID');
    need(request.operation!=='initialize','TASK_BOOTSTRAP_PROFILE_MISMATCH');
   }
   if(status.proofStatus==='MATCHED_ANCHOR'||status.proofStatus==='METADATA_REQUIRED')need(c.offlineAnchor==='warm','TASK_BOOTSTRAP_PROFILE_MISMATCH');
   if(status.proofStatus==='METADATA_REQUIRED'){
    need(c.offlineAnchor==='warm'&&request.operation!=='initialize','TASK_BOOTSTRAP_PROFILE_MISMATCH');
    const alreadyMetadata=request.operation==='read'&&request.index===null&&request.expectedRevision===0&&(!prepared||prepared.operationClass===8);
    if(!alreadyMetadata){const metadata=this.req({operation:'read',expectedRevision:0,index:null});
     await this.run(c,metadata,signal,undefined,onTiming,undefined,undefined,peer,false,true);
     const budget=this.budgets.get(c);if(budget)budget.metadata++;
     this.erase(this.key(c,metadata.requestId));this.check(c,signal);connection.assertCurrent();}
   }
  }
  let challenge:Uint8Array|undefined,pair:Evidence|undefined,begin:Readonly<DigestResponse>|undefined;
  let publicationDeadline=c.deadline;
  let prepareAttempted=false;
  const tag=request.operation==='initialize'?c.authorityOperation:(prepared??localTaskPrepare(request)).operationClass;
  need(tag!=='existing','TASK_PAIRED_ORIGINAL_REQUIRED');
  const lease=this.ble.captureAdminTaskPrivateLease(c.deviceId,c.nonceReservation);
  need(lease,'TASK_BLE_CONNECTION_REQUIRED');
  const check=()=>{this.check(c,signal);connection.assertCurrent();lease.assertCurrent();};
  let checkpointValue:TaskCarrierReceipt={peer,operationClass:tag,operationDigest:null,attemptId:null,expiresAt:null,phase:'reserved',resultDigest:null};
  const save=async(next:Partial<TaskCarrierReceipt>)=>{checkpointValue={...checkpointValue,...next};if(checkpoint){
    const lane=authorityRecovery?'authority':'pending';await checkpoint.update({...checkpoint.original,checkpoints:{...checkpoint.original.checkpoints,[lane]:checkpointValue}});}
    check();};
  const send=async(input:DigestRequest)=>{check();const start=performance.now();try{if(input.action==='begin'){try{onDispatch?.();}catch{}}
    check();const out=await this.issuer.request(c.deviceId,input,signal,c.deadline);check();this.emit(onTiming,request,'http',start,'ok');return out;}
    catch(error){this.emit(onTiming,request,'http',start,'error');throw error;}};
  try{
   need(lease.peer,'TASK_BLE_CONNECTION_REQUIRED');
   need(JSON.stringify(snapshotDigestPeer(lease.peer))===JSON.stringify(peer),'TASK_CONNECTION_CHANGED');
   if(request.operation!=='read'&&request.operation!=='catalog')need(checkpoint,'TASK_JOURNAL_REQUIRED');
   await save({});const pace=performance.now();await this.wait(c,signal,this.nextChallenge.get(peer.sessionId)??0);this.emit(onTiming,request,'pace',pace,'ok');
   let taskChallengeAt:number|undefined;
   if(request.operation==='initialize'){
    begin=await send({contract:ADMIN_TASK_DIGEST_CONTRACT,action:'begin',operationClass:tag,peer,requestId:request.requestId});
    need(begin.authority);assertBeginWindow(begin.expiresAt!);const auth=begin.authority;
    const authorityWall=Math.min(c.deadline.wall,begin.expiresAt!);
    const authorityDeadline={wall:authorityWall,monotonic:Math.min(c.deadline.monotonic,performance.now()+authorityWall-Date.now())};check();
    publicationDeadline=authorityDeadline;
    const expected=digestBytes(auth.expectedRoot,32,false),replacement=digestBytes(auth.replacementRoot,32),scope=digestBytes(auth.taskScope,16);
    const prepare=a([u(1),b(base64UrlDecode(request.requestId,16)),b(base64UrlDecode(peer.deviceInstanceId,16)),b(scope),b(tag===1?new Uint8Array():expected),b(replacement)]);
    await save({attemptId:begin.attemptId,expiresAt:begin.expiresAt!,phase:'prepared'});
    check();assertTaskOperation(authorityDeadline,signal);
    prepareAttempted=true;challenge=await lease.prepare({operation:0,prepare,authority:{deviceInstanceId:base64UrlDecode(peer.deviceInstanceId,16),taskScope:scope,rootDigest:replacement}},signal,authorityDeadline);prepare.fill(0);
   }else{
    need(lease.prepareTask,'TASK_BLE_CAPABILITY_REQUIRED');const local=prepared??localTaskPrepare(request);
    check();
    prepareAttempted=true;const result=await lease.prepareTask({operation:local.operation,prepare:local.prepare},signal,c.deadline);challenge=result.challenge;
    need(result.operationClass===tag);
    // Device cooldown starts before challenge transmission. Its validated
    // receipt is a conservative anchor; saves and begin already consume time.
    taskChallengeAt=performance.now();
    await save({operationDigest:result.operationDigest});
    begin=await send({contract:ADMIN_TASK_DIGEST_CONTRACT,action:'begin',operationClass:tag,peer,requestId:request.requestId,operationDigest:result.operationDigest});
    await save({attemptId:begin.attemptId,expiresAt:begin.expiresAt!,phase:'prepared'});local.prepare.fill(0);
   }
   // Publish only after the existing checkpoints. Authority begins before its
   // own challenge, so keep its original timestamp here.
    // Session IDs rotate on reconnect. Keep only cooldowns still in force.
    const now = performance.now();
    for (const [session, until] of this.nextChallenge) {
      if (until <= now) this.nextChallenge.delete(session);
    }
    const until = (taskChallengeAt ?? now) + 250;
    if (until > now) this.nextChallenge.set(peer.sessionId, until);
   assertBeginWindow(begin.expiresAt!);const wall=Math.min(publicationDeadline.wall,begin.expiresAt!);
   const resultDeadline=Object.freeze({wall,monotonic:Math.min(publicationDeadline.monotonic,performance.now()+wall-Date.now())});
   lease.restrictDeadline?.(resultDeadline);check();
   const issued=await send({contract:ADMIN_TASK_DIGEST_CONTRACT,action:'issue',operationClass:tag,peer,attemptId:begin.attemptId,exactChallenge:base64UrlEncode(challenge)});
   need(issued.requestId===request.requestId);await save({phase:'issued'});check();
   // Decode the same canonical grant once. The issuer checks its schema
   // and the private lease still checks the full grant against the challenge.
   const grant=base64UrlDecode(issued.exactGrant!);
   need(grant.length<=197,'TASK_DIGEST_CONTRACT_INVALID');
   pair=await lease.commit(grant,signal);check();
   const resultDigest=base64UrlEncode(pair.resultSha256);await save({phase:'result-observed',resultDigest});
   this.retain(c,request,lease,pair,challenge,begin,resultDeadline);
   const complete=await send({contract:ADMIN_TASK_DIGEST_CONTRACT,action:'complete',operationClass:tag,peer,attemptId:begin.attemptId,
    deviceProof:base64UrlEncode(pair.exactDeviceProof),...(tag<=2?{controlReceipt:base64UrlEncode(pair.exactResult)}:{})});
   need(complete.requestId===request.requestId&&complete.resultDigest===resultDigest&&complete.authorizationStatus===(tag<=2?'AUTHORITY_VERIFIED':'DIGEST_VERIFIED'));
   check();const start=performance.now(),decoded=decodeUnverifiedAdminTaskResult(pair.exactResult,challenge);check();this.emit(onTiming,request,'validate',start,'ok');
   return decoded.result;
  }catch(error){
   if(!prepareAttempted){
    // Authority recovery does not own a nonce reservation. If the journal or
    // issuer failed first, retire only this local capture, never the session.
    lease.abandonUnused();
   }else if(!(pair&&this.ram.has(this.key(c,request.requestId)))){
    // No local reset can cancel the device's pending Prepare. Cleanup owns the
    // captured native acquisition even after account/peer publication retires.
    try{need(typeof lease.retireConnection==='function','TASK_RETIREMENT_UNKNOWN');await lease.retireConnection(publicationDeadline);}catch{
     // Unknown close is not release and cannot authorize retry/reconnect. The
     // original error and durable journal remain; the native owner stays fenced.
    }
   }
   throw error;
  }finally{
   // Failed completion retains only bounded, original-deadline RAM evidence for an explicit receipt query.
   const key=this.key(c,request.requestId);if(this.ram.has(key)){
    // Successful completion is cleared by its caller after projection; no task bytes enter the journal.
   }else{pair?.exactResult.fill(0);pair?.exactDeviceProof.fill(0);}
   challenge?.fill(0);
  }
 }
 async executeCarrier(c:TaskCarrierChoice,request:TaskRequest,signal:AbortSignal,onDispatch?:()=>void,onTiming?:TaskTimingObserver,checkpoint?:TaskCarrierCheckpoint,authorityRecovery=false):Promise<TaskResponse>{
  need(c.deviceId&&c.carrier==='ble-typed-v3','TASK_CARRIER_MISMATCH');const key=this.key(c);need(!this.active.has(key),'TASK_BUSY');this.active.add(key);
  try{const result=await this.run(c,taskRequest(request),signal,onDispatch,onTiming,checkpoint,undefined,undefined,authorityRecovery);this.check(c,signal);
   const out=localTaskResponse(result,c.deviceId,request);this.ram.get(this.key(c,request.requestId))?.lease.assertCurrent();this.erase(this.key(c,request.requestId));return out;
  }finally{this.active.delete(key);c.nonceReservation?.release();}
 }
 // Receipt queries always send the persisted peer, never the current radio session.
 // They cannot acquire a lease, start an attempt, or use the phone clock as evidence.
 async expiredAuthorityAttempt(id:string,account:DeviceV2AccountContext,record:TaskCarrierJournalRecord,
  signal:AbortSignal,deadline:TaskOperationDeadline):Promise<string|null>{
  const lane=record.authority?'authority':'pending',request=record[lane],saved=record.checkpoints[lane];
  if(request?.operation!=='initialize'||!saved||(!record.authority&&record.checkpoints.authority)
    ||(saved.operationClass!==1&&saved.operationClass!==2)||saved.resultDigest!==null||saved.operationDigest!==null
    ||!(saved.phase==='reserved'&&saved.attemptId===null&&saved.expiresAt===null
      ||saved.phase==='prepared'&&saved.attemptId!==null&&saved.expiresAt!==null))return null;
  const check=()=>{
   assertTaskOperation(deadline,signal);
   const current=this.account();
   need(current.authority===account.authority&&current.accountId===account.accountId
     &&current.sessionEpoch===account.sessionEpoch,'TASK_ACCOUNT_CHANGED');
   need(this.profile.sealed===true&&taskCarrierBinding(this.profile,account,id)?.authorityOperation===saved.operationClass,
    'TASK_BOOTSTRAP_PROFILE_MISMATCH');
   const scope={account,deviceId:id};
   need(!this.active.has(this.key(scope))&&!this.ram.has(this.key(scope,request.requestId)),'TASK_BUSY');
  };
  check();
  const input:DigestRequest={contract:ADMIN_TASK_DIGEST_CONTRACT,operationClass:saved.operationClass,
   peer:snapshotDigestPeer(saved.peer),...(saved.attemptId?{action:'receipt',attemptId:saved.attemptId}
    :{action:'lookup',requestId:request.requestId})};
  const reply=await this.issuer.request(id,input,signal,deadline);
  check();
  if(reply.contract!==input.contract||reply.action!==input.action||reply.logicalDeviceId!==id
    ||reply.operationClass!==saved.operationClass||reply.requestId!==request.requestId
    ||(saved.attemptId&&reply.attemptId!==saved.attemptId)
    ||reply.authorizationStatus!=='EXPIRED_UNISSUED'||reply.resultDigest!==null)return null;
  return reply.attemptId;
 }
 async recoverCarrier(c:TaskCarrierChoice,record:TaskCarrierJournalRecord,signal:AbortSignal,authorityRecovery=false):Promise<TaskResponse>{
  this.check(c,signal);const saved=record.checkpoints[authorityRecovery?'authority':'pending'],request=authorityRecovery?record.authority:record.pending;
  need(saved&&request,'TASK_RECOVERY_METADATA_REQUIRED');
  const input:DigestRequest=saved.attemptId?{contract:ADMIN_TASK_DIGEST_CONTRACT,action:'receipt',operationClass:saved.operationClass,peer:saved.peer,attemptId:saved.attemptId}:
   {contract:ADMIN_TASK_DIGEST_CONTRACT,action:'lookup',operationClass:saved.operationClass,peer:saved.peer,requestId:request.requestId,...(saved.operationClass>2?{operationDigest:saved.operationDigest!}:{})};
  need(saved.attemptId||saved.operationClass<=2||saved.operationDigest,'TASK_RECOVERY_METADATA_REQUIRED');
  const receipt=await this.issuer.request(c.deviceId,input,signal,c.deadline);this.check(c,signal);need(receipt.requestId===request.requestId,'TASK_JOURNAL_CHANGED');
  const key=this.key(c,request.requestId),ram=this.ram.get(key);
  if(receipt.authorizationStatus!==(saved.operationClass<=2?'AUTHORITY_VERIFIED':'DIGEST_VERIFIED'))throw Error('TASK_OUTCOME_UNKNOWN');
  if(!ram)throw Error('TASK_DIGEST_CONFIRMED_RESULT_UNAVAILABLE');
  need(receipt.attemptId===ram.attemptId&&receipt.resultDigest===base64UrlEncode(ram.pair.resultSha256),'TASK_JOURNAL_CHANGED');
  this.checkRetainedResult(ram);
  const result=decodeUnverifiedAdminTaskResult(ram.pair.exactResult,ram.challenge);
  const out=localTaskResponse(result.result,c.deviceId,request);
  this.checkRetainedResult(ram);this.erase(key);return out;
 }
 async snapshotCarrier(c:TaskCarrierChoice,signal:AbortSignal,onTiming?:TaskTimingObserver){
  this.check(c,signal);const key=this.key(c);need(!this.active.has(key),'TASK_BUSY');this.active.add(key);
  try{
  const connection=this.peerContext(c,signal),peer=snapshotDigestPeer(connection.peer);
  const scope=JSON.stringify([c.account.authority,c.account.accountId,c.account.sessionEpoch,c.deviceId]);
  const previous=this.directory.get(connection.peer);
  this.directory.delete(connection.peer); // Republish only after complete verification, including nonce accounting.
  const snapshot=snapshotRequest({contract:'device-task-snapshot/1',requestId:base64UrlEncode(this.random()),catalogRequestId:base64UrlEncode(this.random()),listRequestId:base64UrlEncode(this.random()),catalogCandidates:[]});
  // Only this one snapshot invocation shares its pre-Prepare observation. No
  // persistent status cache: every later Grant still performs real fresh checks.
  let statusChecked=false,reads=0,pages=0;
  const read=async(request:TaskRequest,prepared?:ReturnType<typeof localTaskPrepare>)=>{
   const result=await this.run(c,request,signal,undefined,onTiming,undefined,prepared,peer,false,statusChecked);
   statusChecked=true;reads++;this.erase(this.key(c,request.requestId));return result;
  };
   const catalogRequest=this.req({operation:'catalog',fingerprint:null,index:null},snapshot.catalogRequestId);
   const catalog=localTaskResponse(await read(catalogRequest),c.deviceId,catalogRequest);need(catalog.result?.kind==='catalog','TASK_CATALOG_INVALID');const header=catalog.result;
   if(c.snapshotBudget)need(header.total<=c.snapshotBudget.maxTargets&&header.count<=c.snapshotBudget.maxRecords,'TASK_NONCE_BUDGET_EXCEEDED');
   // Preserve the sealed profile's conservative admission bound. Actual use is checked against the reads below.
   need(header.total+Math.max(1,header.count)+3+(this.budgets.get(c)?.metadata??0)<=32,'TASK_NONCE_BUDGET_EXCEEDED');
   const candidate=previous?.scope===scope?previous.catalog:undefined;
   // A freshly connected device has already sent its Manifest. Its writable
   // properties are only a guess: the scheduler may expose different targets.
   // Require the complete ordered directory to match this authenticated header.
   let hint:TaskCatalog['targets']|undefined;
   if(candidate&&candidate.capacity===header.capacity&&candidate.targets.length===header.total
    &&candidate.fingerprint===header.fingerprint)hint=candidate.targets;
   else if(header.total){
    try{hint=this.manifestTargets?.(c.deviceId);}catch{ /* use authenticated Target reads */ }
   }
   const verified=hint?await verifyBleTaskWithin(c.deadline,signal,
    ()=>verifyTaskCatalogCandidates([hint],header)):undefined;
   this.check(c,signal);connection.assertCurrent();
   const targets:Array<TaskCatalog['targets'][number]>=verified?[...verified]:[];
   for(let index=0;!verified&&index<header.total;index++){
    const request=this.req({operation:'catalog',fingerprint:header.fingerprint,index});const row=localTaskResponse(await read(request),c.deviceId,request).result;
    need(row?.kind==='target'&&row.tableRevision===header.tableRevision&&row.count===header.count&&row.capacity===header.capacity&&row.total===header.total&&row.fingerprint===header.fingerprint
      &&!targets.some(t=>t.key===row.key),'TASK_CATALOG_CHANGED');targets.push({key:row.key,valueType:row.valueType});
   }
   let records:any[]=[],snapshotId:Uint8Array=new Uint8Array(),revision=0,count=-1,offset=0;
   do{
    const request=this.req({operation:'read',expectedRevision:0,index:null},offset===0?snapshot.listRequestId:base64UrlEncode(this.random()));
    const page=localListPage(await read(request,localListPrepare(request.requestId,revision,offset,snapshotId)));
    pages++;need(pages<=Math.max(1,header.count),'TASK_LIST_INVALID');
    need(page.offset===offset&&page.revision===header.tableRevision&&page.count===header.count&&page.count<=header.capacity,'TASK_TABLE_CHANGED');
    if(offset===0){snapshotId=page.snapshotId;revision=page.revision;count=page.count;}else need(constantTimeEqual(snapshotId,page.snapshotId)&&revision===page.revision&&count===page.count,'TASK_TABLE_CHANGED');
    need(page.records.length>0||count===0,'TASK_LIST_INVALID');
    for(const row of page.records){need(records.length<count&&(!records.length||records[records.length-1].taskId<row.taskId),'TASK_LIST_INVALID');records.push(row);}
    offset=records.length;
   }while(offset<count);
   // The fresh Catalog authenticates both the table and directory after the last List page.
   // Metadata is still required before the first read when the bootstrap status requests it.
   const finalCatalogRequest=this.req({operation:'catalog',fingerprint:null,index:null});const last=localTaskResponse(await read(finalCatalogRequest),c.deviceId,finalCatalogRequest).result;
   need(last?.kind==='catalog','TASK_CATALOG_CHANGED');
   need(last.tableRevision===revision&&last.count===count,'TASK_TABLE_CHANGED');
   need(last.capacity===header.capacity&&last.total===header.total&&last.fingerprint===header.fingerprint,'TASK_CATALOG_CHANGED');
   this.check(c,signal);connection.assertCurrent();
   // Reuse the existing whole snapshot validator, never a reduced List-only DTO.
   const out=await verifyBleTaskWithin(c.deadline,signal,()=>snapshotResponse({
    contract:snapshot.contract,logicalDeviceId:c.deviceId,requestId:snapshot.requestId,catalog:{receipt:catalog,targets},
    table:{contract:'device-tasks/1',logicalDeviceId:c.deviceId,requestId:snapshot.listRequestId,state:'verified',evidence:'fresh',result:{kind:'list',tableRevision:revision,count,records}}},c.deviceId,snapshot));
   this.check(c,signal);connection.assertCurrent();
   if(c.nonceReservation)need(c.nonceReservation.used()===reads+(this.budgets.get(c)?.metadata??0),'TASK_NONCE_BUDGET_MISMATCH');
   this.directory=new WeakMap([[connection.peer,{scope,catalog:out.catalog}]]);
   return out;
  }finally{this.active.delete(key);c.nonceReservation?.release();}
 }
}
