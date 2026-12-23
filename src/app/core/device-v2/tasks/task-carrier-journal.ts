import { taskRequest,TaskRequest } from './contract';
import type { DigestPeer } from '../ble-direct/admin-task-digest-contract';
import {digestBytes} from '../ble-direct/admin-task-digest-contract';
export interface TaskCarrierJournalRecord {
  format:'task-carrier/3';carrier:'ble-typed-v3';pending:TaskRequest;authority:TaskRequest|null;
  checkpoints:{pending:TaskCarrierReceipt|null;authority:TaskCarrierReceipt|null};
}
export interface TaskCarrierReceipt {
  peer:DigestPeer;operationClass:number;operationDigest:string|null;attemptId:string|null;expiresAt:number|null;
  phase:'reserved'|'prepared'|'issued'|'result-observed';resultDigest:string|null;
}
function need(v:unknown):asserts v {if(!v)throw Error('TASK_JOURNAL_CORRUPT');}
function exact(v:any,keys:string[]) {need(v&&[Object.prototype,null].includes(Object.getPrototypeOf(v)));const ds=Object.getOwnPropertyDescriptors(v);
 need(Reflect.ownKeys(ds).length===keys.length&&keys.every(k=>ds[k]?.enumerable&&Object.prototype.hasOwnProperty.call(ds[k],'value')));}
const b64=(v:unknown,n:number)=>{try{digestBytes(v,n);return true;}catch{return false;}};
export function taskCarrierReceipt(v:any):TaskCarrierReceipt {
 exact(v,['peer','operationClass','operationDigest','attemptId','expiresAt','phase','resultDigest']);
 exact(v.peer,['deviceInstanceId','controllerId','domain','accessEpoch','credentialVersion','permissions','transportId','sessionId','generation']);
 for(const k of ['deviceInstanceId','controllerId','transportId','sessionId'])need(b64(v.peer[k],16));
 need(v.peer.domain===2&&v.peer.permissions===15);
 for(const k of ['accessEpoch','credentialVersion','generation'])need(Number.isSafeInteger(v.peer[k])&&v.peer[k]>0&&v.peer[k]<=0xffffffff);
 need(Number.isInteger(v.operationClass)&&v.operationClass>=1&&v.operationClass<=14);
 need(['reserved','prepared','issued','result-observed'].includes(v.phase));
 need(v.operationDigest===null||b64(v.operationDigest,32));need(v.resultDigest===null||b64(v.resultDigest,32));
 need(v.attemptId===null||typeof v.attemptId==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v.attemptId));
 need(v.expiresAt===null||Number.isSafeInteger(v.expiresAt)&&v.expiresAt>0);
 need((v.attemptId===null)===(v.expiresAt===null));
 if(v.phase!=='reserved')need(v.attemptId!==null);
 if(v.operationClass>2&&v.phase!=='reserved')need(v.operationDigest!==null);
 if(v.phase==='result-observed')need(v.resultDigest!==null);
 return JSON.parse(JSON.stringify(v));
}
export function parseTaskCarrierJournal(text:string):TaskCarrierJournalRecord {
 need(text.length<=8192);const v=JSON.parse(text);exact(v,['format','carrier','pending','authority','checkpoints']);
 need(v.format==='task-carrier/3'&&v.carrier==='ble-typed-v3');
 const pending=taskRequest(v.pending);need(pending.operation!=='read'&&pending.operation!=='catalog');
 const authority=v.authority===null?null:taskRequest(v.authority);need(authority===null||authority.operation==='initialize'&&authority.requestId!==pending.requestId);
 exact(v.checkpoints,['pending','authority']);
 return {format:'task-carrier/3',carrier:'ble-typed-v3',pending,authority,checkpoints:{pending:v.checkpoints.pending===null?null:taskCarrierReceipt(v.checkpoints.pending),authority:v.checkpoints.authority===null?null:taskCarrierReceipt(v.checkpoints.authority)}};
}
export function newTaskCarrierJournal(request:TaskRequest):TaskCarrierJournalRecord {
 return parseTaskCarrierJournal(JSON.stringify({format:'task-carrier/3',carrier:'ble-typed-v3',pending:request,authority:null,checkpoints:{pending:null,authority:null}}));
}
