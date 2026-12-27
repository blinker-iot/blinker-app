import {HttpClient,HttpContext} from '@angular/common/http';
import {firstValueFrom,fromEvent,takeUntil,timeout} from 'rxjs';
import {API} from '../../../configs/api.config';
import {GATEWAY_NO_AUTH_REPLAY,GATEWAY_PRESERVE_CONFLICT} from '../../injectable/server.interceptor';
import {DigestRequest,DigestResponse,snapshotDigestRequest,checkDigestRequestProof,parseDigestResponse} from './admin-task-digest-contract';
import {TaskOperationDeadline,assertTaskOperation} from '../tasks/task-carrier-context';
import {verifyBleTaskWithin} from './admin-task-verification';
import {adminTaskEndpointUnavailable,adminTaskHttpCode} from './admin-task-http-error';
export interface DigestIssuer {request(id:string,input:DigestRequest,signal:AbortSignal,deadline:TaskOperationDeadline):Promise<Readonly<DigestResponse>>;}
function digestErrorCode(error: unknown): string {
  if (adminTaskEndpointUnavailable(error)) return 'TASK_BLE_AUTH_SERVICE_UNAVAILABLE';
  if (adminTaskHttpCode(error, 429) === 'ADMIN_BLE_DIGEST_RATE_LIMITED') return 'TASK_BLE_RATE_LIMITED';
  // Only the explicit absence of an active scope may offer initialization.
  switch (adminTaskHttpCode(error, 409)) {
    case 'ADMIN_BLE_DIGEST_ACTIVE_SCOPE_REQUIRED': return 'TASK_SCOPE_REQUIRED';
    case 'ADMIN_BLE_DIGEST_REQUEST_CONFLICT': return 'TASK_REQUEST_CONFLICT';
    case 'ADMIN_BLE_DIGEST_AUTHORITY_CHANGED': return 'TASK_BLE_AUTHORITY_CHANGED';
    case 'ADMIN_BLE_DIGEST_IN_FLIGHT': return 'TASK_IN_FLIGHT';
    default: return 'TASK_ISSUER_UNAVAILABLE';
  }
}
export class HttpAdminTaskDigestIssuer implements DigestIssuer {
 constructor(private readonly http:HttpClient){}
 async request(id:string,input:DigestRequest,signal:AbortSignal,deadline:TaskOperationDeadline):Promise<Readonly<DigestResponse>> {
  assertTaskOperation(deadline,signal);if(!/^[A-Za-z0-9_-]{1,128}$/.test(id))throw Error('TASK_DIGEST_CONTRACT_INVALID');
  const owned=snapshotDigestRequest(input);
  // Only authority completion hashes a control receipt. Keep the original
  // dispatch turn for Begin, Issue, lookup and ordinary task receipts.
  if(owned.action==='complete'&&owned.operationClass<=2){
   await verifyBleTaskWithin(deadline,signal,()=>checkDigestRequestProof(owned));
  }else await checkDigestRequestProof(owned);
  assertTaskOperation(deadline,signal);
  try{
   const ms=Math.max(1,Math.min(deadline.wall-Date.now(),deadline.monotonic-performance.now()));
   const reply=await firstValueFrom(this.http.post<unknown>(API.BASE_URL+'/api/v2/devices/'+encodeURIComponent(id)+'/tasks:admin-ble-digest',owned,
    {observe:'response',context:new HttpContext().set(GATEWAY_NO_AUTH_REPLAY,true).set(GATEWAY_PRESERVE_CONFLICT,true)}).pipe(timeout(ms),takeUntil(fromEvent(signal,'abort'))));
   assertTaskOperation(deadline,signal);
   if(reply.status!==200||!/(?:^|,)\s*no-store\s*(?:,|$)/i.test(reply.headers.get('Cache-Control')??''))throw Error('TASK_DIGEST_CONTRACT_INVALID');
   return parseDigestResponse(reply.body,owned,id);
  }catch(error){assertTaskOperation(deadline,signal);throw Error(digestErrorCode(error));}
 }
}
