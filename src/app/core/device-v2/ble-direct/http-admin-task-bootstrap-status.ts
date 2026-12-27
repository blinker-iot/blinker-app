import {HttpClient,HttpContext} from '@angular/common/http';
import {firstValueFrom,fromEvent,takeUntil,timeout} from 'rxjs';
import {API} from '../../../configs/api.config';
import {GATEWAY_NO_AUTH_REPLAY} from '../../injectable/server.interceptor';
import {DigestPeer,snapshotDigestPeer,digestBytes} from './admin-task-digest-contract';
import {TaskOperationDeadline,assertTaskOperation} from '../tasks/task-carrier-context';
import {adminTaskEndpointUnavailable,adminTaskHttpCode} from './admin-task-http-error';
export const BOOTSTRAP_STATUS_CONTRACT='admin-ble-bootstrap-status/1';
export interface BootstrapStatusRequest {readonly contract:typeof BOOTSTRAP_STATUS_CONTRACT;readonly requestId:string;readonly peer:Readonly<DigestPeer>;}
export interface BootstrapStatus {readonly scopeStatus:'ABSENT'|'ACTIVE'|'NEEDS_REBIND'|'UNKNOWN';readonly proofStatus:'CURRENT_SESSION'|'MATCHED_ANCHOR'|'METADATA_REQUIRED'|'UNKNOWN';}
export interface BootstrapStatusPort {request(id:string,body:BootstrapStatusRequest,signal:AbortSignal,deadline:TaskOperationDeadline):Promise<Readonly<BootstrapStatus>>;}
function need(v:unknown):asserts v{if(!v)throw Error('TASK_BOOTSTRAP_STATUS_INVALID');}
function exact(v:any,keys:string[]):any{need(v&&Object.getPrototypeOf(v)===Object.prototype);const d=Object.getOwnPropertyDescriptors(v);
 need(Reflect.ownKeys(d).length===keys.length&&keys.every(k=>d[k]?.enumerable&&Object.prototype.hasOwnProperty.call(d[k],'value')));return Object.fromEntries(keys.map(k=>[k,d[k].value]));}
export function ownBootstrapStatusRequest(v:BootstrapStatusRequest):BootstrapStatusRequest{const d=exact(v,['contract','requestId','peer']);need(d.contract===BOOTSTRAP_STATUS_CONTRACT);digestBytes(d.requestId,16);
 return Object.freeze({contract:BOOTSTRAP_STATUS_CONTRACT,requestId:d.requestId,peer:snapshotDigestPeer(d.peer)});}
export function parseBootstrapStatus(value:unknown,id:string,input:BootstrapStatusRequest):Readonly<BootstrapStatus>{
 const e=exact(value,['status','data']);need(e.status===200);const v=exact(e.data,['contract','logicalDeviceId','requestId','peer','scopeStatus','proofStatus']);
 need(v.contract===BOOTSTRAP_STATUS_CONTRACT&&v.logicalDeviceId===id&&v.requestId===input.requestId);
 need(JSON.stringify(snapshotDigestPeer(v.peer))===JSON.stringify(input.peer));
 // A single-element array would stringify to a valid tag but bypass strict status checks.
 need(typeof v.scopeStatus==='string'&&typeof v.proofStatus==='string');
 need(['ABSENT/CURRENT_SESSION','NEEDS_REBIND/CURRENT_SESSION','ACTIVE/CURRENT_SESSION','ACTIVE/MATCHED_ANCHOR','ACTIVE/METADATA_REQUIRED','UNKNOWN/UNKNOWN'].includes(v.scopeStatus+'/'+v.proofStatus));
 return Object.freeze({scopeStatus:v.scopeStatus,proofStatus:v.proofStatus});
}
export class HttpAdminTaskBootstrapStatus implements BootstrapStatusPort{
 constructor(private readonly http:HttpClient){}
 async request(id:string,input:BootstrapStatusRequest,signal:AbortSignal,deadline:TaskOperationDeadline){
  assertTaskOperation(deadline,signal);need(/^[A-Za-z0-9_-]{1,128}$/.test(id));const owned=ownBootstrapStatusRequest(input);need(new TextEncoder().encode(JSON.stringify(owned)).length<=2048);
  try{const ms=Math.max(1,Math.min(deadline.wall-Date.now(),deadline.monotonic-performance.now()));
   const reply=await firstValueFrom(this.http.post<unknown>(API.DEVICE_V2.TASK_BOOTSTRAP_STATUS(id),owned,{observe:'response',context:new HttpContext().set(GATEWAY_NO_AUTH_REPLAY,true)})
    .pipe(timeout(ms),takeUntil(fromEvent(signal,'abort'))));assertTaskOperation(deadline,signal);
   need(reply.status===200&&/(?:^|,)\s*no-store\s*(?:,|$)/i.test(reply.headers.get('Cache-Control')??''));return parseBootstrapStatus(reply.body,id,owned);
  }catch(error){
   assertTaskOperation(deadline,signal);
   if(adminTaskEndpointUnavailable(error))throw Error('TASK_BLE_AUTH_SERVICE_UNAVAILABLE');
   if(adminTaskHttpCode(error,429)==='BOOTSTRAP_STATUS_RATE')throw Error('TASK_BOOTSTRAP_RATE_LIMITED');
   throw Error(error instanceof Error&&error.message==='TASK_BOOTSTRAP_STATUS_INVALID'?error.message:'TASK_BOOTSTRAP_STATUS_UNAVAILABLE');
  }
 }
}
