import {HttpClient,HttpContext,HttpErrorResponse} from '@angular/common/http';
import {firstValueFrom,fromEvent,takeUntil,timeout} from 'rxjs';
import {API} from '../../../configs/api.config';
import {GATEWAY_NO_AUTH_REPLAY,GATEWAY_PRESERVE_CONFLICT} from '../../injectable/server.interceptor';
import {GatewayHttpError} from '../../model/response.model';
import {DigestRequest,DigestResponse,snapshotDigestRequest,checkDigestRequestProof,parseDigestResponse} from './admin-task-digest-contract';
import {TaskOperationDeadline,assertTaskOperation} from '../tasks/task-carrier-context';
import {verifyBleTaskWithin} from './admin-task-verification';
import {adminTaskEndpointUnavailable} from './admin-task-http-error';
export interface DigestIssuer {request(id:string,input:DigestRequest,signal:AbortSignal,deadline:TaskOperationDeadline):Promise<Readonly<DigestResponse>>;}
function ownField(value: object, key: string): unknown {
  const field = Object.getOwnPropertyDescriptor(value, key);
  return field?.enumerable && Object.prototype.hasOwnProperty.call(field, 'value') ? field.value : undefined;
}
function digestErrorCode(error: unknown): string {
  if (adminTaskEndpointUnavailable(error)) return 'TASK_BLE_AUTH_SERVICE_UNAVAILABLE';
  const unavailable = 'TASK_ISSUER_UNAVAILABLE';
  try {
    let code: unknown;
    if (error instanceof GatewayHttpError) {
      if (ownField(error, 'httpStatus') !== 409 || ownField(error, 'data') !== null) return unavailable;
      code = ownField(error, 'code');
    } else {
      if (!(error instanceof HttpErrorResponse) || ownField(error, 'status') !== 409) return unavailable;
      const body = ownField(error, 'error');
      if (!body || typeof body !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(body))
        || Reflect.ownKeys(body).length !== 3 || ownField(body, 'status') !== 409 || ownField(body, 'data') !== null) return unavailable;
      code = ownField(body, 'errorCode');
    }
    // Only the explicit absence of an active scope may offer initialization.
    switch (code) {
      case 'ADMIN_BLE_DIGEST_ACTIVE_SCOPE_REQUIRED': return 'TASK_SCOPE_REQUIRED';
      case 'ADMIN_BLE_DIGEST_REQUEST_CONFLICT': return 'TASK_REQUEST_CONFLICT';
      case 'ADMIN_BLE_DIGEST_AUTHORITY_CHANGED': return 'TASK_BLE_AUTHORITY_CHANGED';
      case 'ADMIN_BLE_DIGEST_IN_FLIGHT': return 'TASK_IN_FLIGHT';
      default: return unavailable;
    }
  } catch { return unavailable; }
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
