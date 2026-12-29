import { InjectionToken } from '@angular/core';
import {isLogicalDeviceId} from '../../protocol/device-v2/codec';
import type { DeviceV2AccountContext } from '../account-scope';
import type { TaskApi, TaskTimingObserver } from './client';
import type { TaskRequest, TaskResponse, TaskCatalog, TaskRecord } from './contract';
import type { TaskCarrierJournalRecord } from './task-carrier-journal';
import {environment} from '../../../../environments/environment';
import {cloudTimerTarget} from '../../../../environments/cloud-phone-timer';
import type {DigestPeer} from '../ble-direct/admin-task-digest-contract';
import type {AdminTaskNonceReservation} from '../ble-direct/admin-task-private-holder';

type TaskAuthorityMode = 1 | 2 | 'existing';
export interface TaskCarrierProfile {
  readonly contract: 'admin-ble-tasks/3'; readonly sealed: boolean;
  readonly bindings: ReadonlyArray<Readonly<{authority:string;accountId:string;deviceId:string;authorityOperation:TaskAuthorityMode;offlineAnchor?:'warm';
    att20Pacing?:'esp32-nimble-ack'|'esp32-nimble-paired-ack';
    snapshotBudget?:Readonly<{maxTargets:number;maxRecords:number}>}>>;
}
export const TASK_BLE_CARRIER_PROFILE = new InjectionToken<TaskCarrierProfile>('normal Timer BLE carrier', {
  providedIn:'root',factory:()=>environmentTaskCarrierProfile(environment),
});
export function environmentTaskCarrierProfile(source:object):TaskCarrierProfile {
  const local=Object.getOwnPropertyDescriptor(source,'typedBleTaskCarrier');
  const company=Object.getOwnPropertyDescriptor(source,'cloudPhoneBleTaskCarrier');
  const profile=readTaskCarrierProfile(company??local);
  if (company) {
    const [row] = profile.bindings;
    if (local || !profile.sealed || profile.bindings.length !== 1 || !cloudTimerTarget(row.deviceId, row.authorityOperation)) {
      throw Error('CLOUD_PHONE_TIMER_PROFILE_INVALID');
    }
  } else if (profile.bindings.some(row => row.authorityOperation === 'existing')) {
    // The existing-scope option is reserved for the company phone build.
    throw Error('CLOUD_PHONE_TIMER_PROFILE_INVALID');
  }
  return profile;
}
export function readTaskCarrierProfile(descriptor:PropertyDescriptor|undefined):TaskCarrierProfile {
 const off=()=>Object.freeze({contract:'admin-ble-tasks/3' as const,sealed:false,bindings:Object.freeze([])});
 try{if(!descriptor||!Object.prototype.hasOwnProperty.call(descriptor,'value'))return off();const v=descriptor.value;
  if(!v||Object.getPrototypeOf(v)!==Object.prototype)return off();const d=Object.getOwnPropertyDescriptors(v);
  if(Reflect.ownKeys(d).length!==3||!['contract','sealed','bindings'].every(k=>d[k]?.enumerable&&Object.prototype.hasOwnProperty.call(d[k],'value'))
    ||d['contract'].value!=='admin-ble-tasks/3'||typeof d['sealed'].value!=='boolean'||!Array.isArray(d['bindings'].value)||d['bindings'].value.length>32)return off();
  const bindings:TaskCarrierProfile['bindings'][number][]=[],keys=new Set<string>();const rows=Object.getOwnPropertyDescriptors(d['bindings'].value);
  if(Reflect.ownKeys(rows).length!==d['bindings'].value.length+1)return off();
  for(let i=0;i<d['bindings'].value.length;i++){
   if(!rows[i]||!Object.prototype.hasOwnProperty.call(rows[i],'value'))return off();const row=rows[i].value;
   if(!row||Object.getPrototypeOf(row)!==Object.prototype)return off();const r=Object.getOwnPropertyDescriptors(row);
   const required=['authority','accountId','deviceId','authorityOperation'],hasWarm=Object.prototype.hasOwnProperty.call(r,'offlineAnchor'),hasBudget=Object.prototype.hasOwnProperty.call(r,'snapshotBudget');
   const hasPacing=Object.prototype.hasOwnProperty.call(r,'att20Pacing');
   if(Reflect.ownKeys(r).length!==4+Number(hasWarm)+Number(hasBudget)+Number(hasPacing)||!required.every(k=>r[k]?.enumerable&&Object.prototype.hasOwnProperty.call(r[k],'value'))
    ||hasPacing&&(!r['att20Pacing']?.enumerable||!Object.prototype.hasOwnProperty.call(r['att20Pacing'],'value'))
    ||hasWarm&&(!r['offlineAnchor']?.enumerable||!Object.prototype.hasOwnProperty.call(r['offlineAnchor'],'value')||r['offlineAnchor'].value!=='warm'))return off();
   const x=Object.fromEntries(Object.entries(r).map(([k,d])=>[k,d.value]));
   if(hasBudget){
    if(!r['snapshotBudget'].enumerable||!Object.prototype.hasOwnProperty.call(r['snapshotBudget'],'value'))return off();
    const v=r['snapshotBudget'].value;if(!v||Object.getPrototypeOf(v)!==Object.prototype)return off();
    const b=Object.getOwnPropertyDescriptors(v);
    if(Reflect.ownKeys(b).length!==2||!['maxTargets','maxRecords'].every(k=>b[k]?.enumerable&&Object.prototype.hasOwnProperty.call(b[k],'value')
      &&Number.isSafeInteger(b[k].value)&&b[k].value>=0&&b[k].value<=65535))return off();
    x['snapshotBudget']=Object.freeze({maxTargets:b['maxTargets'].value,maxRecords:b['maxRecords'].value});
   }
   if(typeof x['authority']!=='string'||x['authority'].length>512||!/^https?:\/\//.test(x['authority'])||x['authority'].includes('\0')
    ||typeof x['accountId']!=='string'||!x['accountId']||x['accountId'].length>128||x['accountId'].includes('\0')
    ||typeof x['deviceId']!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(x['deviceId']))return off();
   if(x['authorityOperation']==='existing'){
    if(!d['sealed'].value||d['bindings'].value.length!==1||!hasBudget
     ||!cloudTimerTarget(x['deviceId'],x['authorityOperation'])||!isLogicalDeviceId(x['deviceId']))return off();
   }else if(![1,2].includes(x['authorityOperation']))return off();
   // The faster ATT20 path is a reviewed single-board opt-in. Never infer
   // queue behavior from advertisements, the radio address or the BLE UUID.
   if(hasPacing){
    const local = x['authorityOperation'] === 1 && x['att20Pacing'] === 'esp32-nimble-ack';
    const paired = x['authorityOperation'] === 'existing' && x['att20Pacing'] === 'esp32-nimble-paired-ack';
    if(!local && !paired)return off();
    if(!d['sealed'].value||d['bindings'].value.length!==1
     ||!x['deviceId'].startsWith('ble_')||!isLogicalDeviceId(x['deviceId'])||!hasBudget||x['snapshotBudget'].maxRecords!==4
     ||x['snapshotBudget'].maxTargets<1||x['snapshotBudget'].maxTargets+x['snapshotBudget'].maxRecords+3+Number(hasWarm)>32)return off();
   }
   const key=JSON.stringify([x['authority'],x['accountId'],x['deviceId']]);if(keys.has(key))return off();keys.add(key);bindings.push(Object.freeze(x) as any);
  }
  return Object.freeze({contract:'admin-ble-tasks/3',sealed:d['sealed'].value,bindings:Object.freeze(bindings)});
 }catch{return off();}
}
export function taskCarrierBinding(profile:TaskCarrierProfile,account:DeviceV2AccountContext,id:string){
 return profile.contract==='admin-ble-tasks/3'?profile.bindings.find(b=>b.authority===account.authority&&b.accountId===account.accountId&&b.deviceId===id):undefined;
}
export interface TaskOperationDeadline { readonly wall:number; readonly monotonic:number; }
// A page can shorten, never extend, the carrier's own budget. Keep the exact
// monotonic cutoff even when the corresponding wall clock is millisecond-only.
export function taskOperationDeadline(limitMonotonic?: number): TaskOperationDeadline {
  if (limitMonotonic === undefined) return Object.freeze({wall:Date.now()+15000,monotonic:performance.now()+15000});
  const now = performance.now();
  return Object.freeze({
    wall: Date.now() + Math.min(15000, Math.ceil(limitMonotonic - now)),
    monotonic: Math.min(now + 15000, limitMonotonic),
  });
}
export function assertTaskOperation(deadline:TaskOperationDeadline,signal:AbortSignal) {
  signal.throwIfAborted();
  if(!Number.isSafeInteger(deadline.wall)||!Number.isFinite(deadline.monotonic)||Date.now()>=deadline.wall||performance.now()>=deadline.monotonic)
    throw Error('TASK_DEADLINE_EXPIRED');
}
export interface TaskCarrierChoice {
  readonly carrier:'cloud-v1'|'ble-typed-v3';readonly account:Readonly<DeviceV2AccountContext>;readonly deviceId:string;
  readonly authorityOperation:TaskAuthorityMode;readonly deadline:TaskOperationDeadline;assertCurrent():void;
  readonly offlineAnchor?:'warm';
  readonly peer?:Readonly<DigestPeer>;
  readonly nonceReservation?:AdminTaskNonceReservation;
  readonly snapshotBudget?:Readonly<{maxTargets:number;maxRecords:number}>;
}
export function snapshotNonceBudget(binding:TaskCarrierProfile['bindings'][number]):number {
 const b=binding.snapshotBudget;
 if(!b)return 32;
 if(![b.maxTargets,b.maxRecords].every(v=>Number.isSafeInteger(v)&&v>=0&&v<=65535))throw Error('TASK_NONCE_BUDGET_EXCEEDED');
 // A cold directory needs every Target. An empty table still needs one List,
 // and the final Catalog closes the snapshot without another Metadata read.
 const reads=2+b.maxTargets+Math.max(1,b.maxRecords)+(binding.offlineAnchor==='warm'?1:0);
 // Keep the existing sealed-profile admission bound, including its spare slot.
 if(reads+1>32)throw Error('TASK_NONCE_BUDGET_EXCEEDED');
 return reads;
}
export interface TaskCarrierCheckpoint {
  readonly original:TaskCarrierJournalRecord;
  /** The read-only status call failed before even a warm Metadata Prepare. */
  bootstrapRejected?():void;
  update(next:TaskCarrierJournalRecord):Promise<void>;
}
export interface TaskCarrierApi extends TaskApi {
  selectCarrier(id:string,account:DeviceV2AccountContext):'cloud-v1'|'ble-typed-v3';
  executeCloud:TaskApi['execute'];
  captureCarrier(id:string,account:DeviceV2AccountContext,deadline?:TaskOperationDeadline):TaskCarrierChoice;
  prepareCarrier(id:string,account:DeviceV2AccountContext,deadline:TaskOperationDeadline,kind:'snapshot'|'single',
    signal:AbortSignal,assertRenewable:()=>Promise<void>,original?:TaskCarrierChoice):Promise<TaskCarrierChoice>;
  executeCarrier(choice:TaskCarrierChoice,request:TaskRequest,signal:AbortSignal,onDispatch?:()=>void,onTiming?:TaskTimingObserver,
    checkpoint?:TaskCarrierCheckpoint,authorityRecovery?:boolean):Promise<TaskResponse>;
  snapshotCarrier(choice:TaskCarrierChoice,signal:AbortSignal,onTiming?:TaskTimingObserver):Promise<{catalog:TaskCatalog;table:{revision:number;records:TaskRecord[]}}>;
  recoverCarrier(choice:TaskCarrierChoice,record:TaskCarrierJournalRecord,signal:AbortSignal,authorityRecovery?:boolean):Promise<TaskResponse>;
  expiredAuthorityAttempt?(id:string,account:DeviceV2AccountContext,record:TaskCarrierJournalRecord,
    signal:AbortSignal,deadline:TaskOperationDeadline):Promise<string|null>;
}
export function carrierApi(api:TaskApi):TaskCarrierApi|undefined {
  return typeof (api as TaskCarrierApi).captureCarrier==='function'?api as TaskCarrierApi:undefined;
}
