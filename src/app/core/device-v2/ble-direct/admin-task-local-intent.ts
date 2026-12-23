import {TaskRequest,taskRequest} from '../tasks/contract';
import {base64UrlDecode} from '../base64url';
import {encodeCanonicalArray as a,encodeCanonicalUnsigned as u,encodeCanonicalByteString as b,encodeCanonicalTextString as t} from '../../protocol/device-v2/codec';
const bool=(v:boolean)=>Uint8Array.of(v?0xf5:0xf4);
function integer(v:number){const out=u(v<0?-1-v:v);if(v<0)out[0]|=0x20;return out;}
function definition(d:Extract<TaskRequest,{operation:'create'}>['definition']){
 const s=d.schedule,types=['boolean','int','uint','float32','float64'];let value:Uint8Array;
 if(d.valueType==='boolean')value=bool(d.value as boolean);else if(d.valueType==='int'||d.valueType==='uint')value=integer(d.value as number);
 else{value=new Uint8Array(d.valueType==='float32'?5:9);value[0]=value.length===5?0xfa:0xfb;const view=new DataView(value.buffer);if(value.length===5)view.setFloat32(1,d.value as number);else view.setFloat64(1,d.value as number);}
 return a([u(s.kind==='countdown'?0:s.kind==='once'?1:2),u(s.kind==='once'?s.utcMillis:0),u(s.kind==='countdown'?s.durationMillis:0),
  u(s.kind==='weekly'?s.minuteOfDay:0),integer(s.kind==='weekly'?s.utcOffsetMinutes:0),u(s.kind==='weekly'?s.weekdays:0),bool(d.enabled),t(d.key),u(types.indexOf(d.valueType)),value]);
}
export function localTaskPrepare(value:TaskRequest):{operation:1|2;prepare:Uint8Array;operationClass:number}{
 const r=taskRequest(value),req=b(base64UrlDecode(r.requestId,16));let prepare:Uint8Array,operation:1|2,operationClass:number;
 if(r.operation==='initialize')throw Error('TASK_AUTHORITY_METADATA_REQUIRED');
 if(r.operation==='read'){operation=2;operationClass=r.index===null?8:9;prepare=a([u(1),req,u(r.expectedRevision),u(r.index===null?0xffffffff:r.index)]);}
 else if(r.operation==='catalog'){operation=2;operationClass=r.index===null?10:11;prepare=a([u(1),req,u(0),u(r.index===null?0xffffffff:r.index),b(r.fingerprint===null?new Uint8Array():base64UrlDecode(r.fingerprint,32))]);}
 else{operation=1;const kind=['create','replace','remove','enable','start'].indexOf(r.operation);operationClass=3+kind;
  prepare=a([u(1),req,u(r.expectedRevision),u(kind),u(r.operation==='create'?0:r.taskId),bool(r.operation==='enable'?r.enabled:false),
   r.operation==='create'||r.operation==='replace'?definition(r.definition):Uint8Array.of(0xf6)]);}
 if(prepare.length>123)throw Error('TASK_PREPARE_TOO_LARGE');return {operation,prepare,operationClass};
}
export function localListPrepare(requestId:string,revision:number,offset:number,snapshotId:Uint8Array){
 if(!Number.isSafeInteger(revision)||revision<0||revision>0xffffffff||!Number.isInteger(offset)||offset<0||offset>=10
  ||(offset===0?(revision!==0||snapshotId.length!==0):(revision===0||snapshotId.length!==16||!snapshotId.some(Boolean))))throw Error('TASK_LIST_INVALID');
 return {operation:2 as const,operationClass:12,prepare:a([u(1),b(base64UrlDecode(requestId,16)),u(revision),u(offset),b(snapshotId),u(1)])};
}
