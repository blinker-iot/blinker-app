import {base64UrlDecode,base64UrlEncode} from '../base64url';
import {CborReader} from '../../protocol/device-v2/codec';
import {decodeAdminTaskChallenge,decodeUnverifiedAdminTaskResult} from './admin-task-result';
import {decodeUnverifiedAdminTaskDeviceProof} from './admin-task-device-proof';
import {BleDirectCrypto,constantTimeEqual} from './crypto';
export const ADMIN_TASK_DIGEST_CONTRACT='admin-ble-tasks/3' as const;
export interface DigestPeer {deviceInstanceId:string;controllerId:string;domain:2;accessEpoch:number;credentialVersion:number;permissions:15;transportId:string;sessionId:string;generation:number;}
export type DigestAction='begin'|'issue'|'complete'|'receipt'|'lookup';
export interface DigestRequest {contract:typeof ADMIN_TASK_DIGEST_CONTRACT;action:DigestAction;operationClass:number;peer:DigestPeer;
 requestId?:string;operationDigest?:string;attemptId?:string;exactChallenge?:string;deviceProof?:string;controlReceipt?:string;}
export interface DigestResponse {contract:typeof ADMIN_TASK_DIGEST_CONTRACT;action:DigestAction;logicalDeviceId:string;attemptId:string;operationClass:number;requestId:string;
 expiresAt?:number;authority?:null|{taskScope:string;expectedRoot:string;replacementRoot:string};exactGrant?:string;
 authorizationStatus?:'PREPARED'|'ISSUED'|'UNKNOWN'|'EXPIRED_UNISSUED'|'DIGEST_VERIFIED'|'AUTHORITY_VERIFIED';resultDigest?:string|null;}
function need(v:unknown):asserts v {if(!v)throw Error('TASK_DIGEST_CONTRACT_INVALID');}
function exact(value:any,keys:string[]):any {
 need(value&&[Object.prototype,null].includes(Object.getPrototypeOf(value)));const ds=Object.getOwnPropertyDescriptors(value);
 need(Reflect.ownKeys(ds).length===keys.length&&keys.every(k=>ds[k]?.enumerable&&Object.prototype.hasOwnProperty.call(ds[k],'value')));
 return Object.fromEntries(keys.map(k=>[k,ds[k].value]));
}
function uint(v:unknown,min=1){need(Number.isSafeInteger(v)&&Number(v)>=min&&Number(v)<=0xffffffff);return v as number;}
export function digestBytes(v:unknown,n:number,nonzero=true){need(typeof v==='string');
 if(nonzero){const raw=base64UrlDecode(v,n);need(base64UrlEncode(raw)===v&&raw.some(Boolean));return raw;}
 need(Number.isSafeInteger(n)&&n>0&&n<=197&&v.length===Math.ceil(n*4/3)&&/^[A-Za-z0-9_-]+$/.test(v));
 let binary:string;try{binary=atob(v.replace(/-/g,'+').replace(/_/g,'/')+'='.repeat((4-v.length%4)%4));}catch{throw Error('TASK_DIGEST_CONTRACT_INVALID');}
 need(binary.length===n);const raw=Uint8Array.from(binary,c=>c.charCodeAt(0));need(base64UrlEncode(raw)===v);return raw;
}
export function snapshotDigestPeer(value:unknown):Readonly<DigestPeer> {
 const p=exact(value,['deviceInstanceId','controllerId','domain','accessEpoch','credentialVersion','permissions','transportId','sessionId','generation']);
 for(const k of ['deviceInstanceId','controllerId','transportId','sessionId'])digestBytes(p[k],16);
 for(const k of ['accessEpoch','credentialVersion','generation'])uint(p[k]);need(p.domain===2&&p.permissions===15);return Object.freeze(p) as Readonly<DigestPeer>;
}
function attempt(v:unknown){need(typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v));}
function variable(v:unknown,max:number){need(typeof v==='string');const raw=base64UrlDecode(v);need(raw.length>0&&raw.length<=max&&base64UrlEncode(raw)===v);return raw;}
export function snapshotDigestRequest(value:unknown):Readonly<DigestRequest> {
 const ds=Object.getOwnPropertyDescriptors(value??{});need(Object.prototype.hasOwnProperty.call(ds['action']??{},'value')&&Object.prototype.hasOwnProperty.call(ds['operationClass']??{},'value'));
 const action=ds['action'].value,tag=ds['operationClass'].value;need(['begin','issue','complete','receipt','lookup'].includes(action));uint(tag);need(tag<=14);
 const extras=action==='begin'||action==='lookup'?['requestId',...(tag<=2?[]:['operationDigest'])]:['attemptId',...(action==='issue'?['exactChallenge']:action==='complete'?['deviceProof',...(tag<=2?['controlReceipt']:[])]:[])];
 const v=exact(value,['contract','action','operationClass','peer',...extras]);need(v.contract===ADMIN_TASK_DIGEST_CONTRACT);v.peer=snapshotDigestPeer(v.peer);
 if(action==='lookup')need(tag<=7);
 if(action==='begin'||action==='lookup'){digestBytes(v.requestId,16);if(tag>2)digestBytes(v.operationDigest,32,false);}else attempt(v.attemptId);
 if(action==='issue'){const c=decodeAdminTaskChallenge(digestBytes(v.exactChallenge,138));need(base64UrlEncode(c.deviceInstanceId)===v.peer.deviceInstanceId);}
 if(action==='complete'){
  const p=decodeUnverifiedAdminTaskDeviceProof(digestBytes(v.deviceProof,138));need(base64UrlEncode(p.committedBinding)===v.peer.sessionId);
  if(tag<=2){const raw=variable(v.controlReceipt,197),r=new CborReader(raw);need(r.readArraySize(8)===8&&r.readUnsigned()===1&&r.readUnsigned()===2&&r.readUnsigned()===0);
   const req=r.readBytes(16),revision=r.readUnsigned(0xffffffff),count=r.readUnsigned(10);r.readNull();need(r.readBytes(32).length===32);r.finish();
   need(req.length===16&&constantTimeEqual(req,p.requestId)&&(tag!==1||revision===0&&count===0));}
 }
 need(new TextEncoder().encode(JSON.stringify(v)).length<=2048);return Object.freeze(v) as Readonly<DigestRequest>;
}
export async function checkDigestRequestProof(value:DigestRequest,crypto=new BleDirectCrypto()) {
 if(value.action==='complete'&&value.operationClass<=2){const p=decodeUnverifiedAdminTaskDeviceProof(digestBytes(value.deviceProof,138));
  need(constantTimeEqual(await crypto.sha256(variable(value.controlReceipt,197)),p.resultSha256));}
}
export function parseDigestResponse(value:unknown,request:DigestRequest,id:string):Readonly<DigestResponse> {
 const outer=exact(value,['status','data']);need(outer.status===200);const action=request.action,tag=request.operationClass;
 const v=exact(outer.data,['contract','action','logicalDeviceId','attemptId','operationClass','requestId',...(action==='begin'?['expiresAt','authority']:action==='issue'?['exactGrant']:['authorizationStatus','resultDigest'])]);
 need(v.contract===ADMIN_TASK_DIGEST_CONTRACT&&v.action===action&&v.logicalDeviceId===id&&v.operationClass===tag);attempt(v.attemptId);digestBytes(v.requestId,16);
 if(request.requestId)need(v.requestId===request.requestId);if(request.attemptId)need(v.attemptId===request.attemptId);
 if(action==='begin'){
  need(Number.isSafeInteger(v.expiresAt)&&v.expiresAt>0);
  if(tag<=2){v.authority=exact(v.authority,['taskScope','expectedRoot','replacementRoot']);digestBytes(v.authority.taskScope,16);const old=digestBytes(v.authority.expectedRoot,32,false);digestBytes(v.authority.replacementRoot,32);
   need(tag===1?!old.some(Boolean):old.some(Boolean)&&v.authority.expectedRoot!==v.authority.replacementRoot);Object.freeze(v.authority);}
  else need(v.authority===null);
 }else if(action==='issue'){
  const raw=variable(v.exactGrant,182),r=new CborReader(raw);need(r.readArraySize(11)===11&&r.readUnsigned()===2);
  const fields=[16,16,16,16,32].map(n=>{const x=r.readBytes(n);need(x.length===n);return x;});need(base64UrlEncode(fields[0])===request.peer.deviceInstanceId&&base64UrlEncode(fields[3])===v.requestId);
  need(r.readUnsigned(14)===tag);const floor=r.readUnsigned(0xffffffff);need(tag>=3&&tag<=7||floor===0);need(r.readUnsigned(0xffffffff)>0);need([1,2].includes(r.readUnsigned(2)));need(r.readBytes(64).length===64);r.finish();
  const c=decodeAdminTaskChallenge(digestBytes(request.exactChallenge,138));for(const [i,x] of [c.deviceInstanceId,c.taskScope,c.nonce,c.requestId,c.operationDigest].entries())need(constantTimeEqual(x,fields[i]));
 }else{const terminal=tag<=2?'AUTHORITY_VERIFIED':'DIGEST_VERIFIED';
  const expired=(tag===1||tag===2)&&(action==='receipt'||action==='lookup')&&v.authorizationStatus==='EXPIRED_UNISSUED';
  need(expired||['PREPARED','ISSUED','UNKNOWN',terminal].includes(v.authorizationStatus));
  if(action==='complete')need(v.authorizationStatus===terminal);if(v.authorizationStatus===terminal)digestBytes(v.resultDigest,32,false);else need(v.resultDigest===null);}
 return Object.freeze(v) as Readonly<DigestResponse>;
}
