import {HttpClient,HttpContext,HttpErrorResponse} from '@angular/common/http';
import {firstValueFrom,fromEvent,takeUntil,timeout} from 'rxjs';
import {API} from '../../../configs/api.config';
import {GATEWAY_NO_AUTH_REPLAY} from '../../injectable/server.interceptor';
import {GatewayHttpError} from '../../model/response.model';
import {DigestRequest,DigestResponse,snapshotDigestRequest,checkDigestRequestProof,parseDigestResponse} from './admin-task-digest-contract';
import {TaskOperationDeadline,assertTaskOperation} from '../tasks/task-carrier-context';
export interface DigestIssuer {request(id:string,input:DigestRequest,signal:AbortSignal,deadline:TaskOperationDeadline):Promise<Readonly<DigestResponse>>;}
function requiresTaskScope(error:unknown):boolean {
 try {
  if(error instanceof GatewayHttpError){
   const fields=['httpStatus','code','data'].map(k=>Object.getOwnPropertyDescriptor(error,k));
   return fields.every(d=>d&&'value'in d)&&fields[0]!.value===409
    &&fields[1]!.value==='ADMIN_BLE_DIGEST_ACTIVE_SCOPE_REQUIRED'&&fields[2]!.value===null;
  }
  if(!(error instanceof HttpErrorResponse)||error.status!==409)return false;
  const payload=Object.getOwnPropertyDescriptor(error,'error');
  if(!payload||!('value'in payload)||!payload.value||typeof payload.value!=='object')return false;
  const body=payload.value,keys=Reflect.ownKeys(body);
  if(keys.length!==3||!['status','errorCode','data'].every(k=>keys.includes(k)))return false;
  const values=['status','errorCode','data'].map(k=>Object.getOwnPropertyDescriptor(body,k));
  return values.every(d=>d&&'value'in d)&&values[0]!.value===409
   &&values[1]!.value==='ADMIN_BLE_DIGEST_ACTIVE_SCOPE_REQUIRED'&&values[2]!.value===null;
 }catch{return false;}
}
export class HttpAdminTaskDigestIssuer implements DigestIssuer {
 constructor(private readonly http:HttpClient){}
 async request(id:string,input:DigestRequest,signal:AbortSignal,deadline:TaskOperationDeadline):Promise<Readonly<DigestResponse>> {
  assertTaskOperation(deadline,signal);if(!/^[A-Za-z0-9_-]{1,128}$/.test(id))throw Error('TASK_DIGEST_CONTRACT_INVALID');
  const owned=snapshotDigestRequest(input);await checkDigestRequestProof(owned);assertTaskOperation(deadline,signal);
  try{
   const ms=Math.max(1,Math.min(deadline.wall-Date.now(),deadline.monotonic-performance.now()));
   const reply=await firstValueFrom(this.http.post<unknown>(API.BASE_URL+'/api/v2/devices/'+encodeURIComponent(id)+'/tasks:admin-ble-digest',owned,
    {observe:'response',context:new HttpContext().set(GATEWAY_NO_AUTH_REPLAY,true)}).pipe(timeout(ms),takeUntil(fromEvent(signal,'abort'))));
   assertTaskOperation(deadline,signal);
   if(reply.status!==200||!/(?:^|,)\s*no-store\s*(?:,|$)/i.test(reply.headers.get('Cache-Control')??''))throw Error('TASK_DIGEST_CONTRACT_INVALID');
   return parseDigestResponse(reply.body,owned,id);
  }catch(error){assertTaskOperation(deadline,signal);throw Error(requiresTaskScope(error)?'TASK_SCOPE_REQUIRED':'TASK_ISSUER_UNAVAILABLE');}
 }
}
