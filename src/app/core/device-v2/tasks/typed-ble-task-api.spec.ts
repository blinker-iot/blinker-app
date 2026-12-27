import '@angular/compiler';
import {afterEach,describe,it,expect,vi} from 'vitest';
import {Injector,runInInjectionContext,inject} from '@angular/core';
import {HttpBackend,HttpClient,HttpRequest,HttpResponse,HttpErrorResponse,HttpHeaders} from '@angular/common/http';
import {Observable,Subject,BehaviorSubject} from 'rxjs';
import {BleClient,BluetoothLe} from '@capacitor-community/bluetooth-le';
import {WebPlugin} from '@capacitor/core';
import {webcrypto,generateKeyPairSync,verify as verifySignature,createHmac,randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {dirname,relative,isAbsolute,resolve} from 'node:path';
import {createContext,runInContext} from 'node:vm';
import {API} from '../../../configs/api.config';
import {environment} from '../../../../environments/environment';
import {ServerInterceptor,GATEWAY_NO_AUTH_REPLAY} from '../../injectable/server.interceptor';
import {DeviceV2BleService,ADMITTED_ADMIN_BLE_TYPED_TASKS,admittedTypedBleTasksFactory} from '../../services/device-v2-ble.service';
import {DataService} from '../../services/data.service';
import {bindAuthSessionScope,captureAuthSessionScope} from '../../services/auth-session-scope';
import {DeviceV2ManifestCache} from '../../services/device-v2-manifest-cache.service';
import {AppVisibilityService} from '../../services/app-visibility.service';
import {normalTimerTaskClientFactory,TimerService} from '../../../sections/device/device-timer/timer.service';
import {TASK_BLE_CARRIER_PROFILE,readTaskCarrierProfile,TaskCarrierApi} from './task-carrier-context';
import {DeviceTaskClient,TaskApi} from './client';
import {TaskRecord,TaskRequest} from './contract';
import {BleDirectSession} from '../ble-direct/session';
import {BleDirectCrypto,controllerAuthProof,directAuthTranscript,concatBytes} from '../ble-direct/crypto';
import {BleDirectRecordLink,BleDirectTarget} from '../ble-direct/transport';
import {BleApplicationMode,BLINKER_BLE_SERVICE_UUID} from '../ble-direct/wire';
import {deriveBlePresenceLocator} from '../ble-direct/presence';
import {createNormalBleNativePort} from './test-helpers/normal-ble-native-port';
import {DIRECT_ADMIN_TASK_FEATURES} from '../../protocol/device-v2/direct-hello';
import {Bbp2MessageKind as Kind,Bbp2FrameFlag,decodeFrame,encodeFrame,encodeCanonicalArray as a,encodeCanonicalByteString as b,
 encodeCanonicalUnsigned as u,encodeCanonicalTextString as t,encodeCanonicalMap as m,CborReader,hexToBytes} from '../../protocol/device-v2';
import {base64UrlEncode,base64UrlDecode} from '../base64url';
import {encodeTaskCatalogCandidate} from './catalog-candidate';
import {createControlledIntentDatabase} from './task-carrier-journal.spec';
import {deviceV2AccountStoragePrefix} from '../account-scope';
import type {DigestRequest} from '../ble-direct/admin-task-digest-contract';
const nativePortBinding={current:undefined as any};
async function bindControlledNativePort(){
 const method=(group:string,name:string)=>(...args:any[])=>{
  const target=nativePortBinding.current?.[group];
  if(!target||typeof target[name]!=='function')return Promise.reject(Error('CONTROLLED_NATIVE_PORT_ABSENT'));
  return target[name](...args);
 };
 for(const name of ['initialize','isEnabled','startEnabledNotifications','stopEnabledNotifications',
   'requestLEScan','stopLEScan','connect','getServices','discoverServices','startNotifications','stopNotifications',
   'write','writeWithoutResponse','disconnect'])vi.spyOn(BleClient as any,name).mockImplementation(method('BleClient',name));
 // The installed CJS package bundles a private copy of its Web subclass, so
 // spying on a separately imported ESM subclass cannot bind this actual proxy.
 // Its public unavailable() response identifies the leaf implementation before
 // any native owner exists. No App/session/store object is read or replaced.
 let implementation:any;
 const unavailable=(WebPlugin.prototype as any).unavailable;
 const capture=vi.spyOn(WebPlugin.prototype as any,'unavailable').mockImplementation(function(this:any,...args:any[]){
  if(args[0]==='getMtu is not available on web.')implementation=this;
  return unavailable.apply(this,args);
 });
 try{await expect(BluetoothLe.getMtu({deviceId:'unowned-test-plugin'})).rejects.toThrow('getMtu is not available on web.');}
 finally{capture.mockRestore();}
 if(!implementation)throw Error('CONTROLLED_NATIVE_IMPLEMENTATION_ABSENT');
 for(const name of ['getMtu','requestConnectionPriority'])vi.spyOn(implementation,name).mockImplementation(method('BluetoothLe',name));
}

// Use reviewed Node protocol fixtures only. Independent worktrees can point
// at the same source without linking the server into the App checkout.
const I=resolve(process.cwd(), process.env['BLINKER_TASK_SERVER_FIXTURE_ROOT'] || '../aily-blinker-services');
const requireSource=createRequire(import.meta.url);
// Load unchanged public CJS source in one server realm. JSDOM replaces global
// Uint8Array; normal Node Buffer must retain its native constructor relationship.
// JSON.parse below creates server-owned DTOs, as a real HTTP receiver does.
const HostBytes=Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;
const serverRealm=createContext({Buffer,Uint8Array:HostBytes,TextEncoder,TextDecoder});
const serverModules=new Map<string,{exports:any}>();
function loadServerSource(id:string,from=I+'/package.json'):any {
 if(id.startsWith('node:'))return requireSource(id);
 const filename=requireSource.resolve(id==='@aily-iot/device-v2-protocol'?I+'/packages/device-v2-protocol/src/index.js'
  :id.startsWith('.')?resolve(dirname(from),id):id);
 const within=relative(I,filename);if(isAbsolute(within)||within==='..'||within.startsWith('..\\')||within.startsWith('../'))throw Error('SERVER_SOURCE_OUTSIDE_FIXTURE');
 const cached=serverModules.get(filename);if(cached)return cached.exports;
 const module={exports:{}};serverModules.set(filename,module);
 const source=readFileSync(filename,'utf8');
 const factory=runInContext('(function(exports,require,module,__filename,__dirname){\n'+source+'\n})',serverRealm,{filename});
 factory(module.exports,(child:string)=>loadServerSource(child,filename),module,filename,dirname(filename));
 return module.exports;
}
const protocol=loadServerSource(I+'/packages/device-v2-protocol/src/index.js');
const digestContract=loadServerSource(I+'/services/gateway/src/device-v2/admin-ble-digest-http-contract.js');
const {createTypedTaskGrantSigner}=loadServerSource(I+'/services/gateway/src/device-v2/typed-task-grant-signer.js');
const hostJson=runInContext('JSON',serverRealm),HostObject=runInContext('Object',serverRealm);
const bytes=(n:number,v=1)=>new Uint8Array(n).fill(v),text=(s:string)=>new TextEncoder().encode(s),nil=Uint8Array.of(0xf6),bool=(v:boolean)=>Uint8Array.of(v?0xf5:0xf4);
export const SYNTHETIC_BLE_TASK_ID='device_11111111-1111-4111-8111-111111111111';
function nonce(prefix:Uint8Array,seq:number){const out=new Uint8Array(12);out.set(prefix);new DataView(out.buffer).setUint32(8,seq);return out;}
function header(length:number,seq:number){const out=new Uint8Array(8);out.set([0xd3,0x10]);new DataView(out.buffer).setUint16(2,length);new DataView(out.buffer).setUint32(4,seq);return out;}
function defBytes(d:any){return a([u(d.timingKind),u(d.utcMillis),u(d.durationMillis),u(d.minuteOfDay),u(d.utcOffsetMinutes),u(d.weekdays),bool(d.enabled),t(d.key),u(d.valueType),d.encodedValue]);}
function rowBytes(r:any){return a([u(r.taskId),u(r.definitionRevision),u(r.consumedUtcMillis),u(r.startSequence),u(r.progress),defBytes(r.definition)]);}

export interface Stage2IssuerTransportReply {status:number;headers:Record<string,string>;body:unknown;}
export interface Stage2FixtureOptions {
 pairedCard?: boolean;
 beginRemainingMs?: number;
 additionalTarget?:boolean;
 count?:number;sealed?:boolean;selected?:boolean;listEnabled?:boolean;loseComplete?:boolean;wideRecords?:boolean;
 mutateAfterFirstList?:boolean;dropRecordAfterFirstList?:boolean;
 issuerTransport?:(id:string,body:DigestRequest)=>Promise<Stage2IssuerTransportReply>;
 syntheticKeys?:{adminSecret:Uint8Array;deviceKey:Uint8Array;privateKey?:any;publicKey:any};
 syntheticBinding?:{deviceId:string;accountId:string;deviceInstanceId:Uint8Array;controllerId:Uint8Array;
  taskScope:Uint8Array|null;rootDigest:Uint8Array;accessEpoch:number;credentialVersion:number;permissions:15;serverKeyId:number;algorithm:2};
 corruptDeviceKeyProof?:boolean;
 bootstrapTransport?:(id:string,body:unknown)=>Promise<Stage2IssuerTransportReply>;
 offlineAnchor?:'warm';
 physicalState?:'Empty'|'Bound'|'Fault'|'Retired';
 nativeClose?:()=>Promise<void>;
 normalNativeAcquisition?:boolean;genericSnapshotBudget?:boolean;mtu?:23|247;
 att20Pacing?:'esp32-nimble-ack'|'esp32-nimble-paired-ack';
 database?:ReturnType<typeof createControlledIntentDatabase>;
}
// Reusable controlled port harness. The optional issuerTransport can point at a
// future *synthetic* I4 real handler/repository fixture; never a live HTTP URL.
export async function createNormalTimerBleFixture(options:Stage2FixtureOptions={}){
 const originalDeployment=environment.deployment;
 Object.defineProperty(environment,'deployment',{configurable:true,value:{...originalDeployment,directAccess:true,tasks:true}});
 const normalNative=options.normalNativeAcquisition===true,previousNativePort=nativePortBinding.current;
 const binding=options.syntheticBinding,deviceId=binding?.deviceId??(options.att20Pacing||options.pairedCard?'ble_'+base64UrlEncode(bytes(16,2)):SYNTHETIC_BLE_TASK_ID),crypto=new BleDirectCrypto(webcrypto as unknown as Crypto),pair=options.syntheticKeys??{
  adminSecret:bytes(32,6),deviceKey:bytes(32,11),...generateKeyPairSync('ec',{namedCurve:'prime256v1'})};
 const instance=binding?.deviceInstanceId.slice()??bytes(16,2),root=binding?.rootDigest.slice()??bytes(32,4),controllerId=binding?.controllerId.slice()??bytes(16,5),locator=new HostBytes(protocol.deriveDeviceKeyLocator(new HostBytes(pair.deviceKey)));
 let scope=binding?.taskScope?.slice()??bytes(16,3);
 const cold=binding?.taskScope===null,accessEpoch=binding?.accessEpoch??1,credentialVersion=binding?.credentialVersion??1,permissions=binding?.permissions??15;
 // External real issuer owns signing; do not request or construct its private key.
 const signer=options.issuerTransport?undefined:createTypedTaskGrantSigner({keys:[{keyId:1,algorithm:2,privateKey:pair.privateKey}]});
 const wireRows=Array.from({length:options.count??4},(_,i)=>({taskId:(options.wideRecords?65536:1)+i,definitionRevision:options.wideRecords?65536:1,consumedUtcMillis:0,startSequence:0,progress:0,
  definition:{timingKind:0,utcMillis:0,durationMillis:1000+i,minuteOfDay:0,utcOffsetMinutes:0,weekdays:0,enabled:false,key:'power',valueType:0,encodedValue:bool(false)}}));
 const targets=[{key:'power',valueType:'boolean' as const}];
 if(options.additionalTarget)targets.push({key:'fan',valueType:'boolean'});
 let fingerprint=await crypto.sha256(encodeTaskCatalogCandidate(4,targets)),changeOnList:string|undefined;
 async function renameLastTarget(key:string){
  targets[targets.length-1].key=key;
  fingerprint=await crypto.sha256(encodeTaskCatalogCandidate(4,targets));
 }
 let revision=cold?0:options.wideRecords?65536:1,serial=0,authCount=0,available=true,listPages=0,loseComplete=options.loseComplete??false;
 let physicalState=options.physicalState??'Bound',physicalWrites=0;
 let nativeCloseAttempts=0,nativeCloseComplete=0;
 const synchronizations={manifestRequests:0,manifestAccepts:0,stateRequests:0};
 const trace:{http:DigestRequest[];ble:Array<{op:number;tag:number;sequence:number;requestId:string}>;signatures:number}={http:[],ble:[],signatures:0};
 const attempts=new Map<string,any>(),backendErrors:unknown[]=[];let currentChallenge:any,activeLink:BleDirectRecordLink,session:BleDirectSession;
 const db=options.database??createControlledIntentDatabase();const previousIdb=Object.getOwnPropertyDescriptor(globalThis,'indexedDB');
 Object.defineProperty(globalThis,'indexedDB',{configurable:true,value:db.factory});
 const previousStorage=Object.getOwnPropertyDescriptor(globalThis,'localStorage'),storageValues=new Map<string,string>();
 Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{getItem:(k:string)=>storageValues.get(k)??null,setItem:(k:string,v:string)=>storageValues.set(k,v),removeItem:(k:string)=>storageValues.delete(k)}});
 const presenceKey=bytes(16,31);
 const original=deviceId.startsWith('device_');
 const credential={state:'active' as const,logicalDeviceId:deviceId,deviceInstanceId:instance,accessEpoch,controllerId,
  controllerSecret:pair.adminSecret,credentialVersion,permissions,
  ...(original?{source:'wifiprov' as const,cloudContext:{credentialVersion:2,locator:base64UrlEncode(new Uint8Array(locator))},
   intentId:new Uint8Array(),commitId:new Uint8Array(),receipt:new Uint8Array()}:
   {source:'enrollment' as const,intentId:bytes(16,7),commitId:bytes(16,8),receipt:bytes(1,9)}),
  ...(normalNative?{presenceKeys:[{state:'current' as const,accessEpoch,version:1,key:presenceKey}]}:{})};
 const authDataChanged=new Subject<void>(),visibility={active:new BehaviorSubject(true)};
 const data:any={auth:{uuid:binding?.accountId??'synthetic-owner',accessToken:'synthetic-access',refreshToken:'synthetic-refresh'},sessionEpoch:1,authDataChanged,
  deviceDataLoader:new BehaviorSubject(false),device:{dict:{[deviceId]:{deviceType:original?'diy':'ble',cloudEnabled:original,
    config:{mode:'bbp2',customName:'synthetic',disabled:false,isShared:false}}}},getDevice:(id:string)=>data.device.dict[id]};
 const manifests:any={load:vi.fn(()=>undefined),save:vi.fn()};
 const authEpoch=data.sessionEpoch;
 bindAuthSessionScope(data.auth,captureAuthSessionScope(),()=>data.sessionEpoch===authEpoch);
 const profile=readTaskCarrierProfile({value:{contract:'admin-ble-tasks/3',sealed:options.sealed??true,bindings:options.selected===false?[]:
  [{authority:API.BASE_URL,accountId:data.auth.uuid,deviceId,authorityOperation:options.pairedCard?'existing':1,
   ...(options.att20Pacing?{att20Pacing:options.att20Pacing}:{}),
   ...(options.offlineAnchor?{offlineAnchor:options.offlineAnchor}:{}),
   ...(options.genericSnapshotBudget?{}:{snapshotBudget:{maxTargets:targets.length,maxRecords:4}})}]}});
 const backend:HttpBackend={handle:(request:HttpRequest<unknown>)=>new Observable(subscriber=>{
  if(request.url.endsWith('/tasks:admin-ble-bootstrap-status')){
   expect(request.context.get(GATEWAY_NO_AUTH_REPLAY)).toBe(true);expect(request.headers.get('Authorization')).toBe('Bearer synthetic-access');
   // The local protocol-only fixture owns this synthetic status port. External
   // issuer composition must supply its real status handler, never a fallback.
   const status=options.bootstrapTransport?options.bootstrapTransport(deviceId,request.body):options.issuerTransport
    ?Promise.reject(Error('bootstrap status port required'))
    :Promise.resolve({status:200,headers:{'Cache-Control':'no-store'},body:{status:200,data:{...(request.body as object),
      logicalDeviceId:deviceId,scopeStatus:cold?'ABSENT':'ACTIVE',proofStatus:'CURRENT_SESSION'}}});
   void status.then(reply=>{if(reply.status!==200){subscriber.error(new HttpErrorResponse({status:reply.status,error:reply.body}));return;}
    subscriber.next(new HttpResponse({status:reply.status,headers:new HttpHeaders(reply.headers),body:reply.body}));subscriber.complete();},e=>{backendErrors.push(e);subscriber.error(new HttpErrorResponse({status:503,error:{errorCode:'SYNTHETIC_STATUS_UNAVAILABLE'}}));});return;
  }
  if(!request.url.endsWith('/tasks:admin-ble-digest')){subscriber.error(Error('cloud task fallback forbidden'));return;}
  expect(request.context.get(GATEWAY_NO_AUTH_REPLAY)).toBe(true);expect(request.headers.get('Authorization')).toBe('Bearer synthetic-access');
  let input:any;try{input=digestContract.parseDigestHttpRequest(deviceId,hostJson.parse(JSON.stringify(request.body)));}catch(error){backendErrors.push(error);throw error;}trace.http.push(input);
  const process=async()=>{
   if(options.issuerTransport)return options.issuerTransport(deviceId,input);
   const common={contract:input.contract,action:input.action,logicalDeviceId:deviceId,operationClass:input.operationClass,requestId:input.requestId??attempts.get(input.attemptId)?.requestId};
   let result:any;
   if(input.action==='begin'){
    const attemptId=randomUUID(),expiresAt=Date.now()+(options.beginRemainingMs??10000),authority=input.operationClass<=2?{taskScope:base64UrlEncode(scope),expectedRoot:base64UrlEncode(bytes(32,0)),replacementRoot:base64UrlEncode(root)}:null;
    attempts.set(attemptId,{...input,attemptId,expiresAt,requestId:input.requestId,state:'PREPARED',resultDigest:null});result={...common,attemptId,expiresAt,authority};
   }else if(input.action==='lookup'){
    const row=[...attempts.values()].find(r=>r.requestId===input.requestId&&r.operationClass===input.operationClass&&r.operationDigest===input.operationDigest);if(!row)throw Error('not found');
    result={...common,attemptId:row.attemptId,authorizationStatus:row.state,resultDigest:row.resultDigest};
   }else{
    const row=attempts.get(input.attemptId);if(!row)throw Error('not found');
    if(input.action==='issue'){
     const c=protocol.decodeTaskManagementChallenge(new HostBytes(base64UrlDecode(input.exactChallenge)));
     expect(base64UrlEncode(c.requestId)).toBe(row.requestId);expect(base64UrlEncode(c.deviceInstanceId)).toBe(input.peer.deviceInstanceId);
     if(row.operationClass>2)expect(base64UrlEncode(c.operationDigest)).toBe(row.operationDigest);
     row.challenge=c;const signingInput=HostObject.assign(new HostObject(),{deviceInstanceId:c.deviceInstanceId,taskScope:c.taskScope,nonce:c.nonce,requestId:c.requestId,operationDigest:c.operationDigest,operationClass:row.operationClass,replayFloor:0});const signed=signer!.sign(signingInput);row.state='ISSUED';
     result={...common,attemptId:row.attemptId,exactGrant:base64UrlEncode(signed.encodedGrant)};
    }else if(input.action==='complete'){
     const proof=protocol.decodeAdminBleTaskDeviceProof(new HostBytes(base64UrlDecode(input.deviceProof)));
     const transcript=protocol.encodeAdminBleTaskDeviceProofTranscript(row.challenge,proof.resultSha256,locator,new HostBytes(base64UrlDecode(row.peer.sessionId,16)));
     expect(base64UrlEncode(proof.proof)).toBe(createHmac('sha256',pair.deviceKey).update(transcript).digest('base64url'));
     row.state=row.operationClass<=2?'AUTHORITY_VERIFIED':'DIGEST_VERIFIED';row.resultDigest=base64UrlEncode(proof.resultSha256);
     if(loseComplete){loseComplete=false;throw Error('synthetic response delivery lost');}
     result={...common,attemptId:row.attemptId,authorizationStatus:row.state,resultDigest:row.resultDigest};
    }else result={...common,attemptId:row.attemptId,authorizationStatus:row.state,resultDigest:row.resultDigest};
   }
   const presented=digestContract.presentDigestHttpResponse(hostJson.parse(JSON.stringify(result)));return {status:200,headers:presented.headers,body:JSON.parse(JSON.stringify({status:200,data:presented.data}))};
  };
  void process().then(reply=>{if(reply.status<200||reply.status>=300){subscriber.error(new HttpErrorResponse({status:reply.status,headers:new HttpHeaders(reply.headers),error:reply.body}));return;}
   subscriber.next(new HttpResponse({status:reply.status,headers:new HttpHeaders(reply.headers),body:reply.body}));subscriber.complete();},error=>{backendErrors.push(error);subscriber.error(new HttpErrorResponse({status:503,error:{errorCode:'SYNTHETIC_UNAVAILABLE'}}));});
 })};
 const interceptor=new ServerInterceptor(backend,{navigateRoot:vi.fn()} as any,data);
 const http=new HttpClient({handle:(request:HttpRequest<any>)=>interceptor.intercept(request,backend)});
 let nativePort:ReturnType<typeof createNormalBleNativePort>|undefined;
 if(normalNative){
  await bindControlledNativePort();
  const locator=await deriveBlePresenceLocator(presenceKey,{deviceInstanceId:instance,accessEpoch,presenceKeyVersion:1},bytes(4,19),crypto);
  const advertisement=Uint8Array.of(1,BleApplicationMode.Direct,3,0x51,0,...locator);
  const physicalId='normal-native-'+randomUUID();
  nativePort=createNormalBleNativePort({advertisement:{device:{deviceId:physicalId},rssi:-35,
   serviceData:{[BLINKER_BLE_SERVICE_UUID]:new DataView(advertisement.buffer)}} as any,createPeripheral,mtu:options.mtu??23});
  nativePortBinding.current=nativePort;
  // Resolve the test-only lazy JS plugin before the real 250ms native-fact
  // probe. It has no owner yet: no scan, connection, auth or task is prepared.
  await expect(BluetoothLe.getMtu({deviceId:physicalId})).rejects.toThrow('NATIVE_PORT_NOT_READY');
 }
 const injector=Injector.create({providers:[{provide:HttpClient,useValue:http},{provide:DataService,useValue:data},{provide:DeviceV2ManifestCache,useValue:manifests},
  {provide:AppVisibilityService,useValue:visibility},{provide:TASK_BLE_CARRIER_PROFILE,useValue:profile},{provide:ADMITTED_ADMIN_BLE_TYPED_TASKS,useFactory:admittedTypedBleTasksFactory},
  {provide:DeviceV2BleService,useFactory:()=>new DeviceV2BleService(inject(HttpClient),inject(DeviceV2ManifestCache),inject(DataService),inject(AppVisibilityService),inject(ADMITTED_ADMIN_BLE_TYPED_TASKS),inject(TASK_BLE_CARRIER_PROFILE))}]});
 const service=injector.get(DeviceV2BleService);
 const store={load:async()=>({...credential,controllerSecret:pair.adminSecret.slice(),deviceInstanceId:instance.slice(),controllerId:controllerId.slice(),
   presenceKeys:credential.presenceKeys?.map(value=>({...value,key:value.key.slice()}))}),
  captureScope:()=>{const epoch=data.sessionEpoch;return ()=>{if(epoch!==data.sessionEpoch)throw Error('scope changed');};},subscribeChanges:()=>()=>undefined};
 vi.spyOn(service as any,'credentialStore').mockReturnValue(store);
 if(!normalNative)vi.spyOn(BleDirectSession.prototype,'synchronize').mockResolvedValue(undefined);
 function createPeripheral(){
  let step=0,connected=false,deviceSequence=0,material:Uint8Array|undefined,context:any,prepared:any,snapshot:any;
  const queue:Uint8Array[]=[],waiters:Array<{resolve(v:Uint8Array):void;reject(e:Error):void}>=[];
  const push=(raw:Uint8Array)=>{const waiter=waiters.shift();if(waiter)waiter.resolve(raw);else queue.push(raw);};
  const send=async(kind:Kind,sequence:number,body:Uint8Array,flags=Bbp2FrameFlag.IsResponse)=>{const raw=encodeFrame({kind,sequence,body,flags}),seq=deviceSequence++,head=header(raw.length,seq);
   push(concatBytes(head,await crypto.aesGcmEncrypt(material!.slice(32,64),nonce(material!.slice(72,80),seq),concatBytes(text('BLINKER-DIRECT-RECORD/1'),Uint8Array.of(2),material!.slice(80,96),head),raw)));};
  const hello=(features=0)=>m([[0,u(0)],[1,a([u(2)])],[2,u(0x22e3|features)],[3,u(512)],[4,u(512)],[8,a([u(2)])],[9,u(4)],
    ...(features&&options.mtu===247?[[12,u(244)] as [number,Uint8Array]]:[])]);
  const plain=(kind:Kind,sequence:number,body:Uint8Array)=>push(encodeFrame({kind,sequence,body,flags:Bbp2FrameFlag.IsResponse}));
  const link:BleDirectRecordLink&{drainReplies():Uint8Array[]}={connect:async()=>{connected=true;authCount++;},disconnect:async()=>{nativeCloseAttempts++;await options.nativeClose?.();connected=false;prepared=undefined;snapshot=undefined;nativeCloseComplete++;for(const w of waiters.splice(0))w.reject(Error('closed'));},
   captureRetirementOwner:()=>{if(!connected)throw Error('CONTROLLED_NATIVE_NOT_CONNECTED');let closing:Promise<void>|undefined;
    return Object.freeze({assertOwned:()=>{if(!connected||closing)throw Error('CONTROLLED_NATIVE_RETIRED');},close:()=>closing??(closing=link.disconnect())});},
   waitForMode:async()=>{throw Error('not a scan fixture');},maxPacketSize:async()=>20,captureGeneration:()=>{const check=()=>{if(!connected)throw Error('connection retired');};check();return check;},
   receiveRecord:()=>queue.length?Promise.resolve(queue.shift()!):new Promise((resolve,reject)=>waiters.push({resolve,reject})),
   drainReplies:()=>queue.splice(0),
   sendRecord:async raw=>{
    if(++step<=3){const f=decodeFrame(raw);
     if(step===1)plain(Kind.Hello,f.sequence,hello());
     if(step===2){const r=new CborReader(f.body);r.readMapSize(3);r.readUnsigned();r.readUnsigned();r.readUnsigned();const auth=r.readBytes(64);r.finish();
      context={controllerId,domain:2,accessEpoch,credentialVersion,permissions,clientNonce:auth.slice(26),deviceNonce:bytes(16,10)};
      const proof=await controllerAuthProof(crypto,pair.adminSecret,context,'device');plain(Kind.AuthResult,f.sequence,m([[0,u(2)],[1,u(0)],[2,b(concatBytes(Uint8Array.of(0x81),context.deviceNonce,Uint8Array.of(0,0,0,15),proof))]]));}
     if(step===3){material=await crypto.hkdf(await crypto.sha256(text('BLINKER-DIRECT-AUTH/1'),directAuthTranscript(context)),pair.adminSecret,text('BLINKER-DIRECT-SESSION/1'),96);plain(Kind.AuthResult,f.sequence,m([[0,u(2)],[1,u(1)]]));}return;
    }
    const head=raw.slice(0,8),seq=new DataView(raw.buffer,raw.byteOffset).getUint32(4),decoded=decodeFrame(await crypto.aesGcmDecrypt(material!.slice(0,32),nonce(material!.slice(64,72),seq),
     concatBytes(text('BLINKER-DIRECT-RECORD/1'),Uint8Array.of(1),material!.slice(80,96),head),raw.slice(8)));
    if(decoded.kind===Kind.Hello){await send(Kind.Hello,decoded.sequence,hello(DIRECT_ADMIN_TASK_FEATURES));return;}
    if(normalNative&&decoded.kind===Kind.ManifestRequest){
     synchronizations.manifestRequests++;
     await send(Kind.Manifest,decoded.sequence,hexToBytes('a600010158204c765bdde27719d7beac22883b160c8b592b22d94844cd90911d3ec6c66a9dbf0200030204020582a50065706f7765720100020003030401a50065616c61726d0102020003080402'));return;
    }
    if(normalNative&&decoded.kind===Kind.ManifestAccept){
     synchronizations.manifestAccepts++;await send(Kind.Ack,decoded.sequence,m([[0,u(decoded.sequence)]]));return;
    }
    if(normalNative&&decoded.kind===Kind.StateRequest){
     synchronizations.stateRequests++;
     await send(Kind.StatePage,decoded.sequence,hexToBytes('a5000201000202030204a101f4'),Bbp2FrameFlag.IsResponse|Bbp2FrameFlag.IdMode);return;
    }
    expect(decoded.kind).toBe(Kind.TaskManagement);const r=new CborReader(decoded.body);expect(r.readArraySize(3)).toBe(3);expect(r.readUnsigned()).toBe(1);const op=r.readUnsigned(),body=r.readBytes(197);r.finish();
    if(op!==3){let tag:number,digest:Uint8Array,req:any;
     if(op===1){req=protocol.decodeTaskMutationPrepare(new HostBytes(body));tag=3+req.kind;digest=new HostBytes(protocol.taskMutationPrepareDigest(req,new HostBytes(root)));}
     else if(op===2){expect(body.length).toBeLessThanOrEqual(59);req=protocol.decodeTaskReadPrepare(new HostBytes(body));tag=req.snapshotId!==undefined?12:req.catalogFingerprint!==undefined?(req.index===0xffffffff?10:11):req.index===0xffffffff?8:9;digest=new HostBytes(protocol.taskReadPrepareDigest(req,new HostBytes(root)));}
     else{req=protocol.decodeTaskAuthorityChange(new HostBytes(body));tag=req.previousRoot.length?2:1;digest=new HostBytes(protocol.taskAuthorityChangeDigest(req));
      if(tag===1&&physicalState!=='Empty'||tag===2&&physicalState!=='Bound'){
       trace.ble.push({op,tag,sequence:decoded.sequence,requestId:base64UrlEncode(req.requestId)});
       await send(Kind.TaskManagement,decoded.sequence,a([u(1),u(6),b(a([u(op),u(2)]))]));return;
      }
      expect(base64UrlEncode(req.deviceInstanceId)).toBe(base64UrlEncode(instance));
      expect(base64UrlEncode(req.currentRoot)).toBe(base64UrlEncode(root));
      if(tag===1){expect(physicalState).toBe('Empty');expect(req.previousRoot).toHaveLength(0);expect(wireRows).toHaveLength(0);expect(revision).toBe(0);}
      else expect(base64UrlEncode(req.previousRoot)).toBe(base64UrlEncode(root));}
     const proposedScope=op===0?req.taskScope:scope;
     if(op!==0&&physicalState!=='Bound'){
      trace.ble.push({op,tag,sequence:decoded.sequence,requestId:base64UrlEncode(req.requestId)});
      await send(Kind.TaskManagement,decoded.sequence,a([u(1),u(6),b(a([u(op),u(2)]))]));return;
     }
     currentChallenge={deviceInstanceId:new HostBytes(instance),taskScope:new HostBytes(proposedScope),rootDigest:new HostBytes(op===0?req.currentRoot:root),nonce:new HostBytes(bytes(16,++serial)),requestId:req.requestId,operationDigest:digest};prepared={tag,req,challenge:currentChallenge};
     trace.ble.push({op,tag,sequence:decoded.sequence,requestId:base64UrlEncode(req.requestId)});
     await send(Kind.TaskManagement,decoded.sequence,a([u(1),u(4),b(protocol.encodeTaskManagementChallenge(currentChallenge))]));return;
    }
    const grant=protocol.decodeTypedTaskGrant(new HostBytes(body));expect(grant.operationClass).toBe(prepared.tag);
    expect(grant.serverKeyId).toBe(binding?.serverKeyId??1);expect(grant.signatureAlgorithm).toBe(binding?.algorithm??2);
    expect(verifySignature('sha256',protocol.encodeTypedTaskGrantTranscript(grant),{key:pair.publicKey,dsaEncoding:'ieee-p1363'},grant.signature)).toBe(true);trace.signatures++;
    expect(base64UrlEncode(grant.operationDigest)).toBe(base64UrlEncode(prepared.challenge.operationDigest));
    if(prepared.tag>=3&&prepared.tag<=7)expect(prepared.req.expectedRevision).toBeGreaterThanOrEqual(grant.replayFloor);
    const {tag,req,challenge}=prepared;trace.ble.push({op,tag,sequence:decoded.sequence,requestId:base64UrlEncode(req.requestId)});
    let kind=tag<=2?0:tag<=7?1:tag===8?2:tag===9?3:tag===10?5:tag===11?6:8;let detail:Uint8Array=nil;
    if(tag<=2){scope=req.taskScope.slice();physicalState='Bound';physicalWrites++;if(tag===1){expect(wireRows).toHaveLength(0);revision=0;}}
    if(tag>=3&&tag<=7){expect(req.expectedRevision).toBe(revision);revision++;let taskId=req.taskId;
     physicalWrites++;
     if(tag===3){taskId=wireRows.length?Math.max(...wireRows.map(r=>r.taskId))+1:1;wireRows.push({taskId,definitionRevision:revision,consumedUtcMillis:0,startSequence:0,progress:0,definition:req.definition});}
     else{const index=wireRows.findIndex(r=>r.taskId===taskId);expect(index).toBeGreaterThanOrEqual(0);if(tag===5)wireRows.splice(index,1);else if(tag===4)wireRows[index]={...wireRows[index],definitionRevision:revision,definition:req.definition};else if(tag===6)wireRows[index].definition.enabled=req.enabled;}
     detail=a([u(taskId),bool(false)]);
    }else if(tag===9){expect(req.expectedRevision).toBe(revision);detail=a([u(req.index),rowBytes(wireRows[req.index])]);}
    else if(tag===10||tag===11)detail=a([u(4),u(targets.length),b(fingerprint),...(tag===11?[u(req.index),t(targets[req.index].key),u(0)]:[])]);
    else if(tag===12){expect(options.listEnabled!==false).toBe(true);const offset=req.index;
     if(offset===0)snapshot={id:challenge.nonce.slice(),revision,records:wireRows.map(r=>({...r,definition:{...r.definition}}))};
     else{expect(req.expectedRevision).toBe(snapshot.revision);expect(revision).toBe(snapshot.revision);expect(base64UrlEncode(req.snapshotId)).toBe(base64UrlEncode(snapshot.id));}
     const revisionExtra=revision<24?0:revision<=255?1:revision<=65535?2:4,rows:Uint8Array[]=[];
     for(let i=offset;i<snapshot.records.length;i++){const candidate=rowBytes(snapshot.records[i]);if(a([...rows,candidate]).length>121-revisionExtra)break;rows.push(candidate);}
     expect(rows.length>0||snapshot.records.length===0).toBe(true);detail=a([b(snapshot.id),u(offset),a(rows)]);listPages++;
     if(changeOnList){await renameLastTarget(changeOnList);changeOnList=undefined;}
    }
    const fields=a([u(1),u(2),u(kind),b(req.requestId),u(revision),u(wireRows.length),detail]);
    const mac=await crypto.hmac(pair.adminSecret,a([t('blinker.task-result.v1'),protocol.encodeTaskManagementChallenge(challenge),fields]));
    const exact=a([u(1),u(2),u(kind),b(req.requestId),u(revision),u(wireRows.length),detail,b(mac)]),digest=await crypto.sha256(exact);
    const proof=createHmac('sha256',pair.deviceKey).update(protocol.encodeAdminBleTaskDeviceProofTranscript(challenge,new HostBytes(digest),locator,new HostBytes(material!.slice(80,96)))).digest();
    const side=protocol.encodeAdminBleTaskDeviceProof({requestId:req.requestId,nonce:challenge.nonce,resultSha256:new HostBytes(digest),deviceKeyLocator:locator,committedBinding:new HostBytes(material!.slice(80,96)),proof:new HostBytes(proof)});
    // Change the live table only after signing the complete frozen page. Otherwise
    // a bad page MAC would fail before the closing Catalog could detect the race.
    if(tag===12&&listPages===1){
     if(options.mutateAfterFirstList)revision++;
     if(options.dropRecordAfterFirstList)wireRows.pop();
    }
    if(options.corruptDeviceKeyProof)side[side.length-1]^=1; // Fake RF only; Admin Result MAC is unchanged.
    await send(Kind.TaskManagement,decoded.sequence,a([u(1),u(5),b(exact)]));await send(Kind.AdminBleTaskDeviceProof,decoded.sequence,side);
    prepared=undefined;
   }};
  const sendRecord=link.sendRecord;
  link.sendRecord=async(...args:Parameters<BleDirectRecordLink['sendRecord']>)=>{
    try{return await sendRecord(...args);}catch(error){backendErrors.push(error);throw error;}
  };
  return link;
 }
 async function connect(){
  if(normalNative){await service.ensureReady(deviceId);session=(service as any).active.session;return session;}
  const link=createPeripheral();
  const ctx={authority:API.BASE_URL,accountId:data.auth.uuid,sessionEpoch:data.sessionEpoch};
  const client=(service as any).client(link,ctx,(service as any).typedDeviceAllowed(deviceId,ctx));
  const opened=await client.connect(deviceId,{profile:{mode:BleApplicationMode.Direct}} as BleDirectTarget);(service as any).trackSession(opened,link);
  // Same owned-client association as the normal native acquisition boundary;
  // discovery/native GATT itself is the controlled port, not an actual scan.
  if((service as any).typedDeviceAllowed(deviceId,ctx))(service as any).taskClients.set(opened,client);
  (service as any).generation++;(service as any).active={context:ctx,logicalDeviceId:deviceId,session:opened,detachState:()=>undefined,detachEvents:()=>undefined,detachErrors:()=>undefined};
  activeLink=link;session=opened;return opened;
 }
 await connect();
 const realContext=service.captureAdminTaskPrivateContext.bind(service);const contextSpy=vi.spyOn(service,'captureAdminTaskPrivateContext').mockImplementation(id=>available?realContext(id):undefined);
 const client=runInInjectionContext(injector,normalTimerTaskClientFactory),api=(client as any).api as TaskCarrierApi;
 const timer=new TimerService(client,data,manifests,visibility as any);
 return {deviceId,client,api,timer,service,profile,data,db,trace,contextSpy,wireRows,attempts,backendErrors,syntheticKeys:pair,
  renameLastTarget,changeOnList:(key:string)=>{changeOnList=key;},
  get physical(){return {state:physicalState,writes:physicalWrites,scope:base64UrlEncode(scope),root:base64UrlEncode(root),revision};},
  get nativeRetirement(){return {attempts:nativeCloseAttempts,completed:nativeCloseComplete};},
  get authCount(){return authCount;},get listPages(){return listPages;},get session(){return session;},
  get nativePortStats(){return nativePort?{...nativePort.stats}:undefined;},
  get synchronizations(){return {...synchronizations};},
  setAvailable:(v:boolean)=>{available=v;},reconnect:async()=>{if(normalNative)await service.disconnect(deviceId);else await session.close();return connect();},
  close:async()=>{timer.ngOnDestroy();try{if(normalNative)await service.disconnect(deviceId);else await session.close();}finally{try{await nativePort?.dispose();}finally{
    if(nativePortBinding.current===nativePort)nativePortBinding.current=previousNativePort;
    for(const key of [...((api as any).ram as Map<string,unknown>).keys()])(api as any).erase(key);
    Object.defineProperty(environment,'deployment',{configurable:true,value:originalDeployment});
    if(previousIdb)Object.defineProperty(globalThis,'indexedDB',previousIdb);else delete(globalThis as any).indexedDB;
    if(previousStorage)Object.defineProperty(globalThis,'localStorage',previousStorage);else delete(globalThis as any).localStorage;injector.destroy();}}},
 };
}

afterEach(()=>vi.restoreAllMocks());
describe('normal Timer typed BLE stage2 actual composed source',()=>{
 it.each(['table','create'] as const)('rejects a %s read when the authenticated BLE session changes during final journal inspection',async view=>{
  const f=await createNormalTimerBleFixture({normalNativeAcquisition:true,mtu:247,count:1});
  try{
   const inspect=f.client.inspect.bind(f.client);
   const journal=vi.spyOn(f.client,'inspect').mockImplementationOnce(inspect).mockImplementationOnce(async id=>{
    expect(f.listPages).toBe(1);
    await f.reconnect();
    return inspect(id);
   });
   await f.timer.open(f.deviceId,view);
   expect(journal).toHaveBeenCalledTimes(2);
   expect(f.authCount).toBe(2);
   expect(f.timer.ready).toBe(false);
   expect(f.timer.error).toContain('蓝牙连接或授权状态已变化');
   expect(f.timer.canCreate).toBe(false);
   expect(f.timer.records).toHaveLength(0);
   expect(f.listPages).toBe(1);
   expect(f.physical.writes).toBe(0);
   await f.timer.refresh();
   expect(f.timer.ready).toBe(true);
   expect(f.timer.canCreate).toBe(true);
   expect(f.listPages).toBe(2);
   expect(f.physical.writes).toBe(0);
  }finally{await f.close();}
 },20000);
 it.each([false,true])('reads a full two-page snapshot over ATT20 with acknowledged writes inside the original page deadline (paired=%s)',async pairedCard=>{
  const f=await createNormalTimerBleFixture({normalNativeAcquisition:true,mtu:23,count:4,wideRecords:true,pairedCard,
   att20Pacing:pairedCard?'esp32-nimble-paired-ack':'esp32-nimble-ack'});
  try{
   await f.timer.open(f.deviceId);
   expect(f.timer.ready,JSON.stringify({error:f.timer.error,timings:f.timer.timings,pages:f.listPages,signatures:f.trace.signatures,fragments:f.nativePortStats})).toBe(true);
   expect(f.timer.records).toHaveLength(4);expect(f.listPages).toBe(2);
   console.info('ATT20 cold read',JSON.stringify({refreshMs:f.timer.timings.refreshMs,signatures:f.trace.signatures,
    issuerRequests:f.trace.http.length,writes:f.nativePortStats?.writes,notifications:f.nativePortStats?.notifications}));
   expect(f.trace.ble.filter(r=>r.op!==3).map(r=>r.tag)).toEqual([10,12,12,10]);
   expect(f.trace.signatures).toBe(4);
   expect(f.trace.http).toHaveLength(12);
   expect(f.timer.timings.refreshMs).toBeLessThan(3000);
   const removed=f.timer.records[0].taskId;
   expect(await f.timer.write({operation:'remove',expectedRevision:f.timer.revision,taskId:removed})).toBe(true);
   expect(f.timer.timings.submissionMs).toBeLessThan(3000);
   await vi.waitFor(()=>expect(f.timer.ready).toBe(true),{timeout:6000});
   expect(f.timer.records).toHaveLength(3);
   expect(f.timer.records.some(row=>row.taskId===removed)).toBe(false);
   expect(f.timer.timings.refreshMs).toBeLessThan(3000);
   console.info('ATT20 mutation and full readback',JSON.stringify({submissionMs:f.timer.timings.submissionMs,
    readbackMs:f.timer.timings.refreshMs,remaining:f.timer.records.length}));
   expect(f.trace.ble.filter(r=>r.op===1)).toHaveLength(1);
   expect((await f.client.inspect(f.deviceId)).pending).toBeUndefined();
   expect(f.authCount).toBe(1);
  }finally{await f.close();}
  expect(f.nativePortStats).toMatchObject({nativeOwnerCount:0,releases:1});
 },20000);
 it('reuses the eight remaining nonces for a seventh warm four-slot snapshot',async()=>{
  const f=await createNormalTimerBleFixture({normalNativeAcquisition:true,mtu:247,count:4,wideRecords:true,
   pairedCard:true,offlineAnchor:'warm',att20Pacing:'esp32-nimble-paired-ack'});
  try{
   const prepare=vi.spyOn(f.service,'prepareAdminTaskConnection');
   for(let i=0;i<7;i++){
    if(i===0)await f.timer.open(f.deviceId);else await f.timer.refresh();
    expect(f.timer.ready,f.timer.error).toBe(true);
    expect(f.timer.records).toHaveLength(4);
    expect(f.listPages).toBe(2*(i+1));
    expect(f.trace.signatures).toBe(4*(i+1));
   }
   // Six complete snapshots consume 24. Reserve the full cold directory,
   // four possible pages, both Catalog reads and a possible warm Metadata.
   expect(prepare.mock.calls.map(call=>call[1])).toEqual(Array(7).fill(8));
   expect(f.authCount).toBe(1);
   expect(f.synchronizations).toEqual({manifestRequests:1,manifestAccepts:1,stateRequests:1});
   expect(f.nativePortStats).toMatchObject({connects:1,releases:0,nativeOwnerCount:1});
  }finally{await f.close();}
 },30000);
 it('normal ensureReady uses actual discovery/RecordLink/Method2/Manifest/State and negotiated fragments',async()=>{
  const f=await createNormalTimerBleFixture({normalNativeAcquisition:true,mtu:247,count:4,wideRecords:true});
  try{
   await f.timer.open(f.deviceId);
   expect(f.timer.ready,JSON.stringify({error:f.timer.error,backend:f.backendErrors.map(e=>String(e))})).toBe(true);
   expect(f.timer.records).toHaveLength(4);expect(f.listPages).toBeGreaterThanOrEqual(2);
   expect(f.authCount).toBe(1);expect(f.synchronizations).toEqual({manifestRequests:1,manifestAccepts:1,stateRequests:1});
   expect(f.nativePortStats).toMatchObject({connects:1,nativeOwnerCount:1,occupiedRejections:0});
   expect(f.session.store.snapshot(f.deviceId)).toMatchObject({manifestAccepted:true,stateFresh:true});
   expect(f.timer.timings.refreshMs).toBeLessThan(3000);
   expect(await f.timer.write({operation:'remove',expectedRevision:f.timer.revision,taskId:f.timer.records[0].taskId})).toBe(true);
   await vi.waitFor(()=>expect(f.timer.ready).toBe(true),{timeout:6000});
   expect(f.timer.records).toHaveLength(3);expect(f.authCount).toBe(1);
   expect(f.trace.ble.filter(r=>r.op!==3&&r.tag===11)).toHaveLength(0);
   expect(f.timer.timings.refreshMs).toBeLessThan(3000);
   expect((await f.client.inspect(f.deviceId)).pending).toBeUndefined();
  }finally{await f.close();}
  expect(f.nativePortStats).toMatchObject({nativeOwnerCount:0,releases:1});
 },20000);
 it.each([-1000,16000])('reports an invalid authorization window (%i ms) before issue, without cloud fallback',async beginRemainingMs=>{
  const f=await createNormalTimerBleFixture({beginRemainingMs});
  try{
   await f.timer.open(f.deviceId);
   expect(f.timer.ready).toBe(false);
   expect(f.timer.error).toContain('自动设置时间');
   expect(f.trace.http.map(entry=>entry.action)).toEqual(['begin']);
   expect(f.trace.signatures).toBe(0);
  }finally{await f.close();}
 });
 it('stops a clock-skewed authority initialization before sending any BLE preparation',async()=>{
  const f=await createNormalTimerBleFixture({beginRemainingMs:16000,syntheticBinding:{
   accountId:'synthetic-owner',deviceId:SYNTHETIC_BLE_TASK_ID,deviceInstanceId:bytes(16,2),
   controllerId:bytes(16,5),taskScope:null,rootDigest:bytes(32,4),accessEpoch:1,
   credentialVersion:1,permissions:15,serverKeyId:1,algorithm:2,
  }});
  try{
   await expect(f.client.submit(f.deviceId,{operation:'initialize'})).rejects.toThrow('TASK_BLE_TIME_WINDOW_INVALID');
   expect(f.trace.http.map(entry=>entry.action)).toEqual(['begin']);
   expect(f.trace.ble).toHaveLength(0);
   expect(f.trace.signatures).toBe(0);
  }finally{await f.close();}
 });
 it('normal factory uses actual DI profile gate, completes fresh directory/List/all records/final closure on one connection',async()=>{
  const f=await createNormalTimerBleFixture();try{await f.timer.open(f.deviceId);expect(f.timer.ready,JSON.stringify({code:f.timer.error,http:f.trace.http.map(x=>x.action),errors:f.backendErrors.map(e=>(e as Error).stack)})).toBe(true);expect(f.timer.records).toHaveLength(4);expect(f.timer.capacity).toBe(4);
   expect(f.listPages).toBeGreaterThanOrEqual(1);
   expect(f.trace.ble.filter(r=>r.op!==3).map(r=>r.tag)).toEqual([10,11,...Array(f.listPages).fill(12),10]);
   expect(f.trace.http.length).toBe(f.trace.signatures*3);expect(f.authCount).toBe(1);
   for(const request of f.trace.http){expect(request).not.toHaveProperty('intent');expect(request).not.toHaveProperty('exactPrepare');expect(request).not.toHaveProperty('exactResult');expect(JSON.stringify(request)).not.toContain('power');}
  }finally{await f.close();}
 },15000);
 it.each(['MATCHED_ANCHOR','METADATA_REQUIRED'] as const)('reads Metadata only when requested before the first Catalog (%s)',async proofStatus=>{
  const f=await createNormalTimerBleFixture({offlineAnchor:'warm',count:0,
   bootstrapTransport:async(logicalDeviceId,body)=>({status:200,headers:{'Cache-Control':'no-store'},
    body:{status:200,data:{...(body as object),logicalDeviceId,scopeStatus:'ACTIVE',proofStatus}}})});
  try{
   expect((await f.client.snapshot(f.deviceId)).table.records).toHaveLength(0);
   const tags=proofStatus==='METADATA_REQUIRED'?[8,10,11,12,10]:[10,11,12,10];
   expect(f.trace.ble.filter(r=>r.op!==3).map(r=>r.tag)).toEqual(tags);
   expect(f.trace.http.filter(r=>r.action==='complete').map(r=>r.operationClass)).toEqual(tags);
   expect(f.trace.http).toHaveLength(3*tags.length);
  }finally{await f.close();}
 },15000);
 it.each(['ABSENT','NEEDS_REBIND'])('never bootstraps a paired BLE card with scope %s',async scopeStatus=>{
  const f=await createNormalTimerBleFixture({pairedCard:true,count:0,
    bootstrapTransport:async(logicalDeviceId,body)=>({status:200,headers:{'Cache-Control':'no-store'},
      body:{status:200,data:{...(body as object),logicalDeviceId,scopeStatus,proofStatus:'CURRENT_SESSION'}}})});
  try{
   await expect(f.client.snapshot(f.deviceId)).rejects.toThrow('TASK_PAIRED_ORIGINAL_REQUIRED');
   expect(f.trace.http).toHaveLength(0);
   expect(f.trace.ble).toHaveLength(0);
   expect((await f.client.inspect(f.deviceId)).pending).toBeUndefined();
  }finally{await f.close();}
 });

 it.each(['cancel','deadline'] as const)('bounds the paired BLE create form final journal read on %s',async mode=>{
  const f=await createNormalTimerBleFixture({pairedCard:true,count:0,normalNativeAcquisition:true,mtu:247});
  let resume!:()=>void;
  const hold=new Promise<void>(resolve=>{resume=resolve;});
  try{
   const control=new AbortController(),inspect=f.client.inspect.bind(f.client);
   const journal=vi.spyOn(f.client,'inspect').mockImplementationOnce(async id=>{
    await hold;
    return inspect(id);
   });
   const deadline=performance.now()+3000;
   let failure:unknown;
   const pending=f.client.creationSnapshot(f.deviceId,control.signal,undefined,deadline)
    .catch(error=>{failure=error;});
   await vi.waitFor(()=>expect(journal).toHaveBeenCalledOnce(),{timeout:3100});
   expect(f.listPages).toBe(1);
   const frames=f.trace.ble.length,requests=f.trace.http.length;
   if(mode==='cancel')control.abort();
   await vi.waitFor(()=>expect(failure).toMatchObject({message:mode==='cancel'?'TASK_CANCELLED':'TASK_DEADLINE_EXPIRED'}),
    {timeout:mode==='cancel'?500:Math.max(500,deadline-performance.now()+500)});
   await pending;
   if(mode==='deadline')expect(performance.now()).toBeGreaterThanOrEqual(deadline-1);
   resume();
   await new Promise(resolve=>setTimeout(resolve,0));
   expect(f.trace.ble).toHaveLength(frames);
   expect(f.trace.http).toHaveLength(requests);
   expect(f.physical.writes).toBe(0);
   expect((await f.client.inspect(f.deviceId)).pending).toBeUndefined();
  }finally{resume();await f.close();}
 },10000);
 it('manages an already activated paired BLE card without creating authority requests or new pending entries',async()=>{
  const f=await createNormalTimerBleFixture({pairedCard:true,count:0,normalNativeAcquisition:true,mtu:247});
  try{
   await f.timer.open(f.deviceId);
   expect(f.timer.ready,f.timer.error).toBe(true);
   const http=f.trace.http.length,ble=f.trace.ble.length;
   await expect(f.client.submit(f.deviceId,{operation:'initialize'})).rejects.toThrow('TASK_PAIRED_ORIGINAL_REQUIRED');
   expect(f.trace.http).toHaveLength(http);expect(f.trace.ble).toHaveLength(ble);
   expect((await f.client.inspect(f.deviceId)).pending).toBeUndefined();
   expect(await f.timer.write({operation:'create',expectedRevision:f.timer.revision,definition:{
    schedule:{kind:'countdown',durationMillis:1000},enabled:false,key:'power',valueType:'boolean',value:false}})).toBe(true);
   await vi.waitFor(()=>expect(f.timer.ready).toBe(true),{timeout:12000});
   expect(f.timer.records).toHaveLength(1);
   expect(await f.timer.write({operation:'remove',expectedRevision:f.timer.revision,taskId:f.timer.records[0].taskId})).toBe(true);
   await vi.waitFor(()=>expect(f.timer.ready).toBe(true),{timeout:12000});
   expect(f.timer.records).toHaveLength(0);
   const pages=f.listPages,frames=f.trace.ble.length;
   await f.timer.refresh();
   expect(f.timer.ready,f.timer.error).toBe(true);
   expect(f.timer.records).toHaveLength(0);
   expect(f.listPages).toBe(pages+1);
   expect(f.trace.ble.slice(frames).filter(r=>r.op!==3).map(r=>r.tag)).toEqual([10,12,10]);
   expect(f.trace.http.length).toBeGreaterThan(0);
   expect(f.trace.http.every(r=>r.operationClass>2)).toBe(true);
   expect((await f.client.inspect(f.deviceId)).pending).toBeUndefined();
  }finally{await f.close();}
 },20000);

 it('normal Timer creates and deletes only through BLE while retaining fifth timing and full refresh',async()=>{
  const f=await createNormalTimerBleFixture({count:0});try{await f.timer.open(f.deviceId);expect(f.timer.ready).toBe(true);
   expect(await f.timer.write({operation:'create',expectedRevision:f.timer.revision,definition:{schedule:{kind:'countdown',durationMillis:1000},enabled:false,key:'power',valueType:'boolean',value:false}})).toBe(true);
   await vi.waitFor(()=>expect(f.timer.ready).toBe(true),{timeout:12000});
   expect(f.timer.records,JSON.stringify({code:f.timer.error,rows:f.wireRows,http:f.trace.http.map(x=>x.action),errors:f.backendErrors.map(e=>(e as Error).stack)})).toHaveLength(1);
   expect(await f.timer.write({operation:'remove',expectedRevision:f.timer.revision,taskId:f.timer.records[0].taskId})).toBe(true);
   await vi.waitFor(()=>expect(f.timer.ready).toBe(true),{timeout:12000});
   expect(f.timer.records).toHaveLength(0);expect((await f.client.inspect(f.deviceId)).pending).toBeUndefined();expect(f.authCount).toBe(1);
   expect(f.trace.ble.filter(r=>r.op!==3&&r.tag===11)).toHaveLength(1);
   expect(f.trace.ble.filter(r=>r.op!==3&&r.tag===12)).toHaveLength(3);
  }finally{await f.close();}
 },20000);
 it('keeps authenticated Target reads for a different same-size device catalog and rejects changed closing evidence',async()=>{
  const f=await createNormalTimerBleFixture({normalNativeAcquisition:true,mtu:247,count:0});
  try{
   const read=()=>f.client.snapshot(f.deviceId);
   const tags=()=>f.trace.ble.filter(r=>r.op!==3).map(r=>r.tag);
   await f.renameLastTarget('fan');
   expect((await read()).catalog.targets).toEqual([{key:'fan',valueType:'boolean'}]);
   expect(tags()).toEqual([10,11,12,10]);
   const beforeChange=tags().length;
   await f.reconnect();
   await f.renameLastTarget('power');
   f.changeOnList('light');
   await expect(read()).rejects.toThrow('TASK_CATALOG_CHANGED');
   expect(tags().slice(beforeChange)).toEqual([10,12,10]);
   const beforeReload=tags().length;
   expect((await read()).catalog.targets).toEqual([{key:'light',valueType:'boolean'}]);
   expect(tags().slice(beforeReload)).toEqual([10,11,12,10]);
  }finally{await f.close();}
 },20000);
 it('never skips the Target page for a Manifest that has not been accepted',async()=>{
  const f=await createNormalTimerBleFixture({normalNativeAcquisition:true,mtu:247,count:0});
  try{
   const live=f.service.snapshot(f.deviceId);
   expect(live.manifestAccepted).toBe(true);
   expect(live.manifest?.fields.some(field=>field.key==='power')).toBe(true);
   vi.spyOn(f.service,'snapshot').mockReturnValue({...live,manifestAccepted:false});
   expect((await f.client.snapshot(f.deviceId)).catalog.targets).toEqual([{key:'power',valueType:'boolean'}]);
   expect(f.trace.ble.filter(r=>r.op!==3).map(r=>r.tag)).toEqual([10,11,12,10]);
  }finally{await f.close();}
 },15000);
 it('snapshot rejection before/after active acquisition never latches TASK_BUSY',async()=>{
  const f=await createNormalTimerBleFixture({count:0});try{f.setAvailable(false);await expect(f.client.snapshot(f.deviceId)).rejects.toThrow('TASK_BLE_CONNECTION_REQUIRED');
   f.setAvailable(true);expect((await f.client.snapshot(f.deviceId)).table.records).toHaveLength(0);
  }finally{await f.close();}
 },15000);
 it('durable initial CAS holds dispatch; replacement same-ID connection cannot borrow the old button click',async()=>{
  const f=await createNormalTimerBleFixture({count:0});try{f.db.pauseNextWriteCommit();
   const work=f.client.submit(f.deviceId,{operation:'create',expectedRevision:1,definition:{schedule:{kind:'countdown',durationMillis:1000},enabled:false,key:'power',valueType:'boolean',value:false}}).catch(e=>e);
   await vi.waitFor(()=>expect(f.db.heldCommits).toBe(1));expect(f.trace.ble).toHaveLength(0);expect(f.trace.http).toHaveLength(0);
   await f.reconnect();f.db.releaseCommit();expect(await work).toBeInstanceOf(Error);expect(f.trace.ble).toHaveLength(0);expect(f.trace.http).toHaveLength(0);
   expect((await f.client.inspect(f.deviceId)).pending?.operation).toBe('create');
  }finally{await f.close();}
 });
 it('explicit UNKNOWN recovery queries the original digest receipt without resending Task data',async()=>{
  const f=await createNormalTimerBleFixture({count:0,loseComplete:true});try{const request={operation:'create' as const,expectedRevision:1,definition:{schedule:{kind:'countdown' as const,durationMillis:1000},enabled:false,key:'power',valueType:'boolean' as const,value:false}};
   await expect(f.client.submit(f.deviceId,request)).rejects.toThrow();const count=f.trace.ble.length;expect((await f.client.inspect(f.deviceId)).pending).toBeDefined();
   const response=await f.client.retry(f.deviceId);expect(response.result?.kind).toBe('mutation');expect(f.trace.http.at(-1)?.action).toBe('receipt');expect(f.trace.ble).toHaveLength(count);
  }finally{await f.close();}
 });
 it.each([['wall',10000],['monotonic',10000],['wall',1500],['monotonic',1500]] as const)(
 'does not retire a valid session when the %s clock passes the original deadline (issuer window %i ms)',async (clock,beginRemainingMs)=>{
  const f=await createNormalTimerBleFixture({count:0,loseComplete:true,beginRemainingMs});
  try{
   const deadline=performance.now()+3000;
   await expect(f.client.submit(f.deviceId,{operation:'create',expectedRevision:1,
    definition:{schedule:{kind:'countdown',durationMillis:1000},enabled:false,key:'power',valueType:'boolean',value:false}},
    undefined,undefined,undefined,deadline)).rejects.toThrow();
   const before=await f.client.inspect(f.deviceId), writes=f.trace.ble.length;
   expect(before.carrierRecord?.checkpoints.pending?.phase).toBe('result-observed');
   expect(f.nativeRetirement.attempts).toBe(0);
   // A suspended WebView can resume on a receipt query before an overdue
   // cleanup timer. The old lease must not be asked to publish expired data.
   const now=clock==='wall'?Date.now.bind(Date):performance.now.bind(performance);
   const jump=clock==='wall'?vi.spyOn(Date,'now'):vi.spyOn(performance,'now');
   jump.mockImplementation(()=>now()+Math.min(beginRemainingMs,3000)+100);
   const outcome=await f.client.retry(f.deviceId).catch(error=>error);
   expect(f.trace.http.at(-1)?.action).toBe('receipt');
   expect(f.trace.ble).toHaveLength(writes);
   expect(f.nativeRetirement.attempts).toBe(0);
   expect(outcome).toMatchObject({message:'TASK_DIGEST_CONFIRMED_RESULT_UNAVAILABLE'});
   expect(await f.client.inspect(f.deviceId)).toEqual(before);
   expect(f.service.captureAdminTaskPrivateContext(f.deviceId)).toBeDefined();
  }finally{await f.close();}
 });
 it('restart without RAM Result never promotes DIGEST_VERIFIED to a TaskResponse',async()=>{
  const f=await createNormalTimerBleFixture({count:0,loseComplete:true});try{await expect(f.client.submit(f.deviceId,{operation:'create',expectedRevision:1,
    definition:{schedule:{kind:'countdown',durationMillis:1000},enabled:false,key:'power',valueType:'boolean',value:false}})).rejects.toThrow();
   const before=f.trace.ble.length;for(const key of [...((f.api as any).ram as Map<string,unknown>).keys()])(f.api as any).erase(key);
   await expect(f.client.retry(f.deviceId)).rejects.toThrow('TASK_DIGEST_CONFIRMED_RESULT_UNAVAILABLE');expect(f.trace.ble).toHaveLength(before);expect((await f.client.inspect(f.deviceId)).pending).toBeDefined();
  }finally{await f.close();}
 });
 it('empty/unsealed profile leaves UI carrier selection pure and selected BLE safely held',async()=>{
  const f=await createNormalTimerBleFixture({sealed:false,count:0});try{f.contextSpy.mockClear();expect(f.client.carrierFor(f.deviceId)).toBe('ble-typed-v3');expect(f.contextSpy).not.toHaveBeenCalled();
   await expect(f.client.submit(f.deviceId,{operation:'remove',expectedRevision:1,taskId:1})).rejects.toThrow();expect(f.trace.ble).toHaveLength(0);expect(f.trace.http).toHaveLength(0);
   expect((await f.client.inspect(f.deviceId)).pending).toBeUndefined();
  }finally{await f.close();}
 });
 it.each(['revision','count'] as const)('rejects a table %s change between the frozen List and closing Catalog',async field=>{
  const f=await createNormalTimerBleFixture({count:1,mutateAfterFirstList:field==='revision',dropRecordAfterFirstList:field==='count'});try{
   await expect(f.client.snapshot(f.deviceId)).rejects.toThrow('TASK_TABLE_CHANGED');
   expect(f.listPages).toBe(1);
   expect(f.trace.http.every(x=>x.contract==='admin-ble-tasks/3')).toBe(true);
   expect(f.trace.http.filter(r=>r.action==='complete').map(r=>r.operationClass)).toEqual([10,11,12,10]);
  }finally{await f.close();}
 });
 it('revalidates the same connection directory and reads every live List page including new values',async()=>{
  const f=await createNormalTimerBleFixture({count:4,wideRecords:true});
  try{
   const read=async()=>{
    const start=f.trace.ble.length,http=f.trace.http.length,pages=f.listPages;
    const result=await f.client.snapshot(f.deviceId);
    const tags=f.trace.ble.slice(start).filter(r=>r.op!==3).map(r=>r.tag);
    expect(f.trace.http.length-http).toBe(3*tags.length);
    expect(tags.filter(tag=>tag===12)).toHaveLength(f.listPages-pages);
    return {result,tags};
   };
   const cold=await read();
   const pages=cold.tags.filter(tag=>tag===12);
   expect(pages.length).toBeGreaterThanOrEqual(2);
   expect(cold.tags).toEqual([10,11,...pages,10]);
   expect(cold.result.table.records[0].definition.value).toBe(false);
   f.wireRows[0].definition.encodedValue=bool(true);
   const warm=await read();
   expect(warm.result.table.records[0].definition.value).toBe(true);
   expect(warm.tags).toEqual([10,...pages,10]);
   expect(warm.result.catalog).toEqual(cold.result.catalog);
   expect(Object.isFrozen(warm.result.catalog.targets[0])).toBe(true);
   await f.reconnect();
   const renewed=await read();
   expect(renewed.tags).toEqual(cold.tags);
   expect(f.authCount).toBe(2);
  }finally{await f.close();}
 },20000);
 it('reloads all targets on a new fingerprint and rejects changed closing evidence without keeping a candidate',async()=>{
  const f=await createNormalTimerBleFixture({count:0,additionalTarget:true});
  try{
   const read=()=>f.client.snapshot(f.deviceId);
   const targets=()=>f.trace.ble.filter(r=>r.op!==3&&r.tag===11).length;
   await read();expect(targets()).toBe(2);
   await f.renameLastTarget('light');
   const changed=await read();
   expect(changed.catalog.targets.map(t=>t.key)).toEqual(['power','light']);
   expect(targets()).toBe(4);
   f.changeOnList('volume');
   await expect(read()).rejects.toThrow('TASK_CATALOG_CHANGED');
   expect(targets()).toBe(4);
   await f.renameLastTarget('light');
   await read();expect(targets()).toBe(6);
  }finally{await f.close();}
 },20000);
 it('falls back to authenticated Target pages on a transient rehash failure and stops on cancellation',async()=>{
  const f=await createNormalTimerBleFixture({count:0,additionalTarget:true});
  try{
   const cold=await f.client.snapshot(f.deviceId);
   const bytes=encodeTaskCatalogCandidate(cold.catalog.capacity,cold.catalog.targets);
   const subtle=globalThis.crypto.subtle,digest=subtle.digest.bind(subtle),control=new AbortController();
   const cancelled=Error('cancelled while hashing');let hits=0;
   vi.spyOn(subtle,'digest').mockImplementation(async(algorithm,input)=>{
    if(input instanceof Uint8Array&&input.length===bytes.length&&input.every((v,i)=>v===bytes[i])){
     hits++;
     if(hits===1)throw Error('temporary digest failure');
     if(hits===3)control.abort(cancelled);
    }
    return digest(algorithm,input);
   });
   const start=f.trace.ble.length;
   const read=await f.client.snapshot(f.deviceId);
   expect(read.catalog).toEqual(cold.catalog);
   expect(f.trace.ble.slice(start).filter(r=>r.op!==3).map(r=>r.tag)).toEqual([10,11,11,12,10]);
   expect(hits).toBe(2);
   const mark=f.trace.ble.length;
   await expect(f.client.snapshot(f.deviceId,control.signal)).rejects.toBe(cancelled);
   expect(f.trace.ble.slice(mark).filter(r=>r.op!==3).map(r=>r.tag)).toEqual([10]);
   expect(hits).toBe(3);
  }finally{await f.close();}
 },15000);
 it.each(['cancel warm lookup','expire final verification'])('releases the device while a directory digest is still pending: %s',async mode=>{
  const f=await createNormalTimerBleFixture({count:0});
  let resume!:()=>void;
  const hold=new Promise<void>(resolve=>{resume=resolve;});
  try{
   const warm=mode==='cancel warm lookup',control=new AbortController(),capacity=vi.fn();
   if(warm)await f.client.snapshot(f.deviceId);
   const inputBytes=encodeTaskCatalogCandidate(4,[{key:'power',valueType:'boolean'}]);
   const subtle=globalThis.crypto.subtle,digest=subtle.digest.bind(subtle);
   const cancelled=Error('left the timer page');
   let blocked=false;
   vi.spyOn(subtle,'digest').mockImplementation(async(algorithm,input)=>{
    if(!blocked&&input instanceof Uint8Array&&input.length===inputBytes.length&&input.every((v,i)=>v===inputBytes[i])){
     blocked=true;
     if(warm)queueMicrotask(()=>control.abort(cancelled));
     await hold;
    }
    return digest(algorithm,input);
   });
   const start=f.trace.ble.length;
   let failure:unknown;
   const pending=f.client.snapshot(f.deviceId,control.signal,capacity,undefined,performance.now()+3000)
    .catch(error=>{failure=error;});
   await vi.waitFor(()=>expect(blocked).toBe(true),{timeout:3100});
   await vi.waitFor(()=>expect(failure).toBeInstanceOf(Error),{timeout:warm?500:3200});
   await pending;
   if(warm)expect(failure).toBe(cancelled);
   else expect(failure).toMatchObject({message:'TASK_DEADLINE_EXPIRED'});
   const tags=(from:number)=>f.trace.ble.slice(from).filter(r=>r.op!==3).map(r=>r.tag);
   expect(tags(start)).toEqual(warm?[10]:[10,11,12,10]);
   const next=f.trace.ble.length;
   const result=await f.client.snapshot(f.deviceId);
   expect(result.catalog.targets).toEqual([{key:'power',valueType:'boolean'}]);
   expect(tags(next)).toEqual([10,11,12,10]);
   resume();
   await new Promise(resolve=>setTimeout(resolve,0));
   expect(capacity).not.toHaveBeenCalled();
   expect(tags(next)).toEqual([10,11,12,10]);
   expect(f.authCount).toBe(1);
  }finally{resume();await f.close();}
 },15000);
 it('Cloud selection and empty allowlist never capture a BLE context',async()=>{
  const f=await createNormalTimerBleFixture({selected:false});try{
   f.contextSpy.mockClear();expect(f.client.carrierFor(f.deviceId)).toBe('cloud-v1');
   expect(f.api.captureCarrier(f.deviceId,{authority:API.BASE_URL,accountId:f.data.auth.uuid,sessionEpoch:f.data.sessionEpoch}).carrier).toBe('cloud-v1');expect(f.contextSpy).not.toHaveBeenCalled();
  }finally{await f.close();}
 });
});
