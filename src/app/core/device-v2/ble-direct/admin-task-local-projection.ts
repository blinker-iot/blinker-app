import {TaskWireResult} from './admin-task-result';
import {TaskRecord,TaskResponse,taskResponse,TaskRequest} from '../tasks/contract';
import {base64UrlEncode} from '../base64url';
import {CborReader} from '../../protocol/device-v2/codec';
export function localTaskRecord(row:any):TaskRecord {
 const d=row.definition,r=new CborReader(d.encodedValue);
 const value=d.valueType===0?r.readBool():d.valueType===1?r.readInteger(true):d.valueType===2?r.readUnsigned(Number.MAX_SAFE_INTEGER):r.readFloat(d.valueType);r.finish();
 const schedule=d.timingKind===0?{kind:'countdown' as const,durationMillis:d.durationMillis}:d.timingKind===1?{kind:'once' as const,utcMillis:d.utcMillis}:
  {kind:'weekly' as const,minuteOfDay:d.minuteOfDay,utcOffsetMinutes:d.utcOffsetMinutes,weekdays:d.weekdays};
 return {taskId:row.taskId,definitionRevision:row.definitionRevision,consumedUtcMillis:row.consumedUtcMillis,startSequence:row.startSequence,progress:row.progress,
  definition:{schedule,enabled:d.enabled,key:d.key,valueType:['boolean','int','uint','float32','float64'][d.valueType] as any,value:value as number|boolean}};
}
// Caller may use this only after the exact RAM Result digest is independently confirmed.
export function localTaskResponse(r:TaskWireResult,id:string,request:TaskRequest):TaskResponse {
 const d=r.detail;
 if(r.kind===7)throw Error(d?.['reason']===1?'TASK_WRITE_BUDGET':'TASK_START_COOLDOWN');
 const result:any={kind:['authority','mutation','metadata','record','','catalog','target'][r.kind],tableRevision:r.tableRevision,count:r.count};
 if(!result.kind)throw Error('TASK_RESULT_INVALID');
 if(r.kind===1)Object.assign(result,{taskId:d!['taskId'],replayed:d!['replayed']});
 if(r.kind===3)Object.assign(result,{index:d!['index'],record:localTaskRecord(d!['record'])});
 if(r.kind===5||r.kind===6){Object.assign(result,{capacity:d!['capacity'],total:d!['total'],fingerprint:base64UrlEncode(d!['fingerprint'])});
  if(r.kind===6)Object.assign(result,{index:d!['index'],key:d!['key'],valueType:['boolean','int','uint','float32','float64'][d!['valueType']]});}
 return taskResponse({contract:'device-tasks/1',logicalDeviceId:id,requestId:request.requestId,state:'verified',evidence:'fresh',result},id,request);
}
export function localListPage(r:TaskWireResult){
 if(r.kind!==8||!r.detail)throw Error('TASK_LIST_INVALID');
 return {revision:r.tableRevision,count:r.count,snapshotId:(r.detail['snapshotId'] as Uint8Array).slice(),offset:r.detail['offset'] as number,
  records:(r.detail['records'] as any[]).map(localTaskRecord)};
}
