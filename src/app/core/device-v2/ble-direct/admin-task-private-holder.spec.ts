import '@angular/compiler';
import {afterEach,describe,it,expect,vi} from 'vitest';
import {webcrypto} from 'node:crypto';
import {BleDirectClient} from './client';
import {BleDirectSession} from './session';
import {BleDirectCrypto,controllerAuthProof,directAuthTranscript,concatBytes} from './crypto';
import {BleDirectRecordLink,BleDirectTarget} from './transport';
import {BleApplicationMode} from './wire';
import {CborReader,encodeCanonicalArray as a,encodeCanonicalUnsigned as u,encodeCanonicalByteString as b,
 encodeCanonicalTextString as t,encodeCanonicalMap as m,decodeFrame,encodeFrame} from '../../protocol/device-v2';
import {Bbp2MessageKind as Kind,Bbp2FrameFlag} from '../../protocol/device-v2/types';
import {DIRECT_ADMIN_TASK_FEATURES} from '../../protocol/device-v2/direct-hello';
import {decodeAdminTaskChallenge} from './admin-task-result';
import {correlatedAdminTaskResultDigest,decodeUnverifiedAdminTaskDeviceProof,matchUnverifiedAdminTaskDeviceProof} from './admin-task-device-proof';
import type {AdminTaskPrivateLease} from './admin-task-private-holder';
import type {AdminTaskIntent} from './admin-task-typed-grant';
import {CapacitorBleControllerCredentialStore} from './credential-store';
import {Capacitor} from '@capacitor/core';
import {SecureStorage} from '@aparajita/capacitor-secure-storage';
vi.mock('@aparajita/capacitor-secure-storage',()=>({SecureStorage:{getItem:vi.fn(async()=>null),removeItem:vi.fn(async()=>undefined),setItem:vi.fn(async()=>undefined)}}));

const bytes=(n:number,v=1)=>new Uint8Array(n).fill(v),text=(s:string)=>new TextEncoder().encode(s);
const authority={deviceInstanceId:bytes(16,2),taskScope:bytes(16,3),rootDigest:bytes(32,4)};
const frame=(kind:Kind,sequence:number,body:Uint8Array)=>encodeFrame({kind,sequence,body,flags:Bbp2FrameFlag.IsResponse});
const carrier=(op:number,body:Uint8Array)=>a([u(1),u(op),b(body)]);
function header(length:number,seq:number){const out=bytes(8,0);out.set([0xd3,0x10]);const d=new DataView(out.buffer);d.setUint16(2,length);d.setUint32(4,seq);return out;}
function nonce(prefix:Uint8Array,seq:number){const out=bytes(12,0);out.set(prefix);new DataView(out.buffer).setUint32(8,seq);return out;}

// Real production Client + Method2 HMAC + actual DirectSecureInitiator AES-GCM +
// SecureChannel demux + holder. Only manifest synchronization and native record
// transport are controlled; no native plugin, private storage, HTTP or hardware.
async function fixture(options:{enabled?:boolean;features?:number;badMac?:boolean;badDigest?:boolean;wrongSeq?:boolean;tamper?:boolean;proofFirst?:boolean}={}) {
 const crypto=new BleDirectCrypto(webcrypto as unknown as Crypto);
 const deviceHash=crypto.sha256.bind(crypto);
 let deviceResult:Uint8Array|undefined;
 vi.spyOn(crypto,'random').mockImplementation(n=>bytes(n,1));
 vi.spyOn(BleDirectSession.prototype,'synchronize').mockResolvedValue(undefined);
 const credential={state:'active' as const,source:'enrollment' as const,logicalDeviceId:'device_11111111-1111-4111-8111-111111111111',deviceInstanceId:authority.deviceInstanceId,
  accessEpoch:1,controllerId:bytes(16,5),controllerSecret:bytes(32,6),credentialVersion:1,permissions:15,
  intentId:bytes(16,7),commitId:bytes(16,8),receipt:bytes(1,9)};
 const secret=credential.controllerSecret.slice(), context={controllerId:credential.controllerId,domain:2,accessEpoch:1,
  credentialVersion:1,permissions:15,clientNonce:bytes(16,1),deviceNonce:bytes(16,10)};
 const proof=await controllerAuthProof(crypto,secret,context,'device');
 const material=await crypto.hkdf(await crypto.sha256(text('BLINKER-DIRECT-AUTH/1'),directAuthTranscript(context)),secret,text('BLINKER-DIRECT-SESSION/1'),96);
 const binding=material.slice(80,96);let serverSequence=0,received=0,generation=1,connected=false,scope=true,account=true;
 const records:Uint8Array[]=[],waiters:Array<{resolve(v:Uint8Array):void;reject(e:Error):void}>=[];
 const push=(record:Uint8Array)=>{const w=waiters.shift();if(w)w.resolve(record);else records.push(record);};
 const encryptServer=async(plaintext:Uint8Array)=>{const seq=serverSequence++,h=header(plaintext.length,seq);
  return concatBytes(h,await crypto.aesGcmEncrypt(material.slice(32,64),nonce(material.slice(72,80),seq),
   concatBytes(text('BLINKER-DIRECT-RECORD/1'),Uint8Array.of(2),binding,h),plaintext));};
 const sendServer=async(kind:Kind,seq:number,body:Uint8Array)=>{const raw=await encryptServer(frame(kind,seq,body));if(options.tamper&&kind===Kind.TaskManagement&&taskSends.at(-1)?.op===3)raw[raw.length-1]^=1;push(raw);};
 let challenge:Uint8Array|undefined;const taskSends:Array<{op:number;sequence:number}>=[];
 const hello=(features=0)=>m([[0,u(0)],[1,a([u(2)])],[2,u(0x22e3|features)],[3,u(512)],[4,u(512)],[8,a([u(2)])],[9,u(4)]]);
 const link:BleDirectRecordLink={
  connect:vi.fn(async()=>{connected=true;}),waitForMode:vi.fn(async()=>{throw Error('unused');}),
  maxPacketSize:async()=>20,
  captureGeneration:vi.fn(()=>{const captured=generation;const check=()=>{if(!connected||captured!==generation)throw Error('retired');};check();return check;}),
  disconnect:vi.fn(async()=>{connected=false;generation++;for(const w of waiters.splice(0))w.reject(Error('closed'));}),
  captureRetirementOwner:()=>{const captured=generation;let closing:Promise<void>|undefined;return {
    assertOwned:()=>{if(!connected||captured!==generation||closing)throw Error('retired owner');},
    // This RF port owns one acquisition; logical retirement cannot create a successor.
    close:()=>closing??(closing=link.disconnect()),
  };},
  receiveRecord:()=>records.length?Promise.resolve(records.shift()!):new Promise((resolve,reject)=>waiters.push({resolve,reject})),
  sendRecord:vi.fn(async(record:Uint8Array)=>{
   received++;
   if(received<=3){const f=decodeFrame(record);
    if(received===1)push(frame(Kind.Hello,f.sequence,hello()));
    if(received===2){const payload=concatBytes(Uint8Array.of(0x81),context.deviceNonce,Uint8Array.of(0,0,0,15),proof);push(frame(Kind.AuthResult,f.sequence,m([[0,u(2)],[1,u(0)],[2,b(payload)]])));}
    if(received===3)push(frame(Kind.AuthResult,f.sequence,m([[0,u(2)],[1,u(1)]])));
    return;
   }
   const h=record.slice(0,8),seq=new DataView(record.buffer,record.byteOffset).getUint32(4);
   const raw=await crypto.aesGcmDecrypt(material.slice(0,32),nonce(material.slice(64,72),seq),
    concatBytes(text('BLINKER-DIRECT-RECORD/1'),Uint8Array.of(1),binding,h),record.slice(8));
   const f=decodeFrame(raw);
   if(f.kind===Kind.Hello){await sendServer(Kind.Hello,f.sequence,hello(options.features??DIRECT_ADMIN_TASK_FEATURES));return;}
   expect(f.kind).toBe(Kind.TaskManagement);const r=new CborReader(f.body);expect(r.readArraySize(3)).toBe(3);expect(r.readUnsigned()).toBe(1);
   const op=r.readUnsigned(),body=r.readBytes(197);r.finish();taskSends.push({op,sequence:f.sequence});
   if(op===2){const p=new CborReader(body);p.readArraySize(4);p.readUnsigned();const req=p.readBytes(16);
    const digest=await crypto.sha256(a([t('blinker.task-read.v1'),b(authority.rootDigest),body]));
    challenge=a([u(1),b(authority.deviceInstanceId),b(authority.taskScope),b(authority.rootDigest),b(bytes(16,20+taskSends.length)),b(req),b(digest)]);
    await sendServer(Kind.TaskManagement,f.sequence,carrier(4,challenge));
   } else {
    expect(op).toBe(3);const c=decodeAdminTaskChallenge(challenge!);
    const fields=a([u(1),u(2),u(2),b(c.requestId),u(1),u(0),Uint8Array.of(0xf6)]);
    const mac=await crypto.hmac(secret,a([t('blinker.task-result.v1'),challenge!,fields]));if(options.badMac)mac[0]^=1;
    const result=a([u(1),u(2),u(2),b(c.requestId),u(1),u(0),Uint8Array.of(0xf6),b(mac)]);
    deviceResult=result.slice();
    const digest=await deviceHash(result);if(options.badDigest)digest[0]^=1;
    const side=a([u(1),b(c.requestId),b(c.nonce),b(digest),b(bytes(16,11)),b(binding),b(bytes(32,12))]);
    const responseSequence=options.wrongSeq?f.sequence+1:f.sequence;
    if(options.proofFirst)await sendServer(Kind.AdminBleTaskDeviceProof,responseSequence,side);
    await sendServer(Kind.TaskManagement,responseSequence,carrier(5,result));
    if(!options.proofFirst)await sendServer(Kind.AdminBleTaskDeviceProof,responseSequence,side);
   }
  }),
 };
 const actualStore=new CapacitorBleControllerCredentialStore(()=>({authority:'http://synthetic.invalid',accountId:'synthetic'}));
 const store={load:async()=>structuredClone(credential),captureScope:vi.fn(()=>{const check=actualStore.captureScope('device_11111111-1111-4111-8111-111111111111');return ()=>{if(!scope)throw Error('scope retired');check();};}),
  subscribeChanges:vi.fn((id:string,close:()=>void)=>actualStore.subscribeChanges(id,close))};
 const client=new BleDirectClient(link,{} as any,store as any,crypto,undefined,options.enabled??true,()=>{if(!account)throw Error('account retired');});
 const session=await client.connect(credential.logicalDeviceId,{profile:{mode:BleApplicationMode.Direct}} as BleDirectTarget);
 function localIntent(n:number):AdminTaskIntent{return {operation:2,authority,prepare:a([u(1),b(bytes(16,n)),u(0),u(0xffffffff)])};}
 async function prepare(lease:AdminTaskPrivateLease,n=30){return lease.prepare(localIntent(n),new AbortController().signal,{wall:Date.now()+2000,monotonic:performance.now()+2000});}
 function grant(c:Uint8Array){const v=decodeAdminTaskChallenge(c);return a([u(2),b(v.deviceInstanceId),b(v.taskScope),b(v.nonce),b(v.requestId),b(v.operationDigest),u(8),u(0),u(1),u(1),b(bytes(64,13))]);}
 return {client,session,link,crypto,taskSends,prepare,grant,credential,store,localIntent,
  isResult:(parts:Uint8Array[])=>!!deviceResult&&parts.length===1&&parts[0].length===deviceResult.length&&parts[0].every((v,i)=>v===deviceResult![i]),
  retireGeneration:()=>{generation++;},retireScope:()=>{scope=false;},retireAccount:()=>{account=false;}};
}
afterEach(()=>vi.restoreAllMocks());
describe('private typed BLE task production chain',()=>{
 it('hashes the exact result once on the client and keeps the public correlation API void',async()=>{
  const f=await fixture();try{
   const lease=f.client.captureAdminTaskPrivateLease(f.session)!;
   const challenge=await f.prepare(lease);
   const sha=vi.spyOn(f.crypto,'sha256');
   const pair=await lease.commit(f.grant(challenge),new AbortController().signal);
   expect(sha.mock.calls.filter(f.isResult)).toHaveLength(1);
   expect(f.isResult([pair.exactResult])).toBe(true);
   const proof=decodeUnverifiedAdminTaskDeviceProof(pair.exactDeviceProof);
   expect(pair.resultSha256).toEqual(proof.resultSha256);
   const expected={challenge,role2Result:pair.exactResult,committedSessionBinding:proof.committedBinding};
   const matched:Promise<void>=matchUnverifiedAdminTaskDeviceProof(pair.exactDeviceProof,expected,f.crypto);
   await expect(matched).resolves.toBeUndefined();
   // Input views and crypto output remain caller-owned. Neither can alias the returned digest.
   const input=pair.exactDeviceProof.slice(),role2Result=pair.exactResult.slice(),providerOutput=pair.resultSha256.slice();
   const pending=correlatedAdminTaskResultDigest(input,{...expected,role2Result},{
    sha256:async result=>{await Promise.resolve();expect(result).toEqual(pair.exactResult);return providerOutput;},
   });
   input.fill(0);role2Result.fill(0);
   const correlated=await pending;
   providerOutput.fill(0);
   expect(correlated).toEqual(pair.resultSha256);
   await expect(matchUnverifiedAdminTaskDeviceProof(pair.exactDeviceProof,expected,{
    sha256:async()=>bytes(31),
   })).rejects.toThrow('ADMIN_TASK_DEVICE_PROOF_INVALID');
  }finally{await f.session.close();}
 });
 it('retires if the scope changes before the correlated result digest settles',async()=>{
  const f=await fixture();try{
   const lease=f.client.captureAdminTaskPrivateLease(f.session)!,challenge=await f.prepare(lease);
   const hash=f.crypto.sha256.bind(f.crypto);
   let calls=0;
   vi.spyOn(f.crypto,'sha256').mockImplementation(async(...parts)=>{
    const digest=await hash(...parts);
    if(f.isResult(parts)){calls++;f.retireScope();}
    return digest;
   });
   await expect(lease.commit(f.grant(challenge),new AbortController().signal)).rejects.toThrow('ADMIN_TASK_PRIVATE_RETIRED');
   expect(calls).toBe(1);
   expect(f.taskSends.map(s=>s.op)).toEqual([2,3]);
   await vi.waitFor(()=>expect(f.session.state).toBe('closed'));
  }finally{await f.session.close();}
 });
 it.each([false,true])('serial fresh captures and commits share the same authenticated session (proofFirst=%s)',async proofFirst=>{
  const f=await fixture({proofFirst});try{
   const first=f.client.captureAdminTaskPrivateLease(f.session)!;const c=await f.prepare(first);
   expect(()=>f.client.captureAdminTaskPrivateLease(f.session)).toThrow();
   const out=await first.commit(f.grant(c),new AbortController().signal);
   expect(out.state).toBe('admin-client-verified');expect(out.deviceKeyVerified).toBe(false);expect(out.serviceConfirmed).toBe(false);
   expect(()=>first.assertCurrent()).not.toThrow();
   const second=f.client.captureAdminTaskPrivateLease(f.session)!;expect(second).not.toBe(first);
   expect(()=>first.assertCurrent()).toThrow();
   await expect(first.commit(f.grant(c),new AbortController().signal)).rejects.toThrow();
   const c2=await f.prepare(second,31);await second.commit(f.grant(c2),new AbortController().signal);
   expect(f.taskSends.map(s=>s.op)).toEqual([2,3,2,3]);expect(new Set(f.taskSends.map(s=>s.sequence)).size).toBe(4);
   expect(f.link.connect).toHaveBeenCalledOnce();expect(f.link.disconnect).not.toHaveBeenCalled();
  }finally{await f.session.close();}
 });
 it('default false retains the legacy three record auth path and exposes no private lease',async()=>{
  const f=await fixture({enabled:false});try{expect(f.link.sendRecord).toHaveBeenCalledTimes(3);expect(f.client.captureAdminTaskPrivateLease(f.session)).toBeUndefined();
   expect(f.store.captureScope).not.toHaveBeenCalled();expect(f.store.subscribeChanges).not.toHaveBeenCalled();
   expect(f.link.captureGeneration).not.toHaveBeenCalled();
  }finally{await f.session.close();}
 });
 it('missing28 is an authentication failure, with no v1/cloud fallback',async()=>{
  await expect(fixture({features:(1<<25)|(1<<27)})).rejects.toThrow('ADMIN_TASK_TYPED_NEGOTIATION_REQUIRED');
 });
 for(const cause of ['retireGeneration','retireScope','retireAccount'] as const)it(`${cause} retires a pending lease without a Commit`,async()=>{
  const f=await fixture();try{const lease=f.client.captureAdminTaskPrivateLease(f.session)!;const c=await f.prepare(lease);f[cause]();
   await expect(Promise.resolve().then(()=>lease.commit(f.grant(c),new AbortController().signal))).rejects.toThrow();expect(f.taskSends.map(s=>s.op)).toEqual([2]);
   await vi.waitFor(()=>expect(f.session.state).toBe('closed'));expect(f.client.captureAdminTaskPrivateLease(f.session)).toBeUndefined();
  }finally{await f.session.close();}
 });
 for(const opt of [{badMac:true},{badDigest:true},{wrongSeq:true},{tamper:true}])it(`rejects real chain invalid evidence ${JSON.stringify(opt)}`,async()=>{
  const f=await fixture(opt);try{const lease=f.client.captureAdminTaskPrivateLease(f.session)!;const c=await f.prepare(lease);
   await expect(lease.commit(f.grant(c),new AbortController().signal)).rejects.toThrow();expect(f.taskSends.filter(s=>s.op===3)).toHaveLength(1);
   expect(f.client.captureAdminTaskPrivateLease(f.session)).toBeUndefined();
  }finally{await f.session.close();}
 });
 it('does not replace pending state or send a concurrent second Prepare',async()=>{
  const f=await fixture();try{const lease=f.client.captureAdminTaskPrivateLease(f.session)!;await f.prepare(lease);
   await expect(f.prepare(lease,31)).rejects.toThrow();expect(f.taskSends).toHaveLength(1);
  }finally{await f.session.close();}
 });
 it.each(['save','remove'])('actual credential %s retires this holder before storage settles, without reading real storage',async action=>{
  const f=await fixture();try{
   vi.spyOn(Capacitor,'isNativePlatform').mockReturnValue(true);
   vi.spyOn(SecureStorage,'removeItem').mockResolvedValue(undefined);
   const store=new CapacitorBleControllerCredentialStore(()=>({authority:'http://synthetic.invalid',accountId:'synthetic'}));
   const scope=store.captureScope('device_11111111-1111-4111-8111-111111111111');const lease=f.client.captureAdminTaskPrivateLease(f.session)!;await f.prepare(lease);
   if(action==='save')await store.save(f.credential);else await store.remove('device_11111111-1111-4111-8111-111111111111');expect(()=>scope()).toThrow();
   await vi.waitFor(()=>expect(f.session.state).toBe('closed'));
   expect(f.taskSends.map(s=>s.op)).toEqual([2]);expect(f.client.captureAdminTaskPrivateLease(f.session)).toBeUndefined();
  }finally{await f.session.close();}
 });
 it('an abort after Prepare retires the original attempt and never retries Commit',async()=>{
  const f=await fixture();try{const lease=f.client.captureAdminTaskPrivateLease(f.session)!;const c=await f.prepare(lease);
   const signal=new AbortController();signal.abort();await expect(Promise.resolve().then(()=>lease.commit(f.grant(c),signal.signal))).rejects.toThrow();
   expect(f.taskSends.map(s=>s.op)).toEqual([2]);
  }finally{await f.session.close();}
 });
 it.each([{authority:'http://synthetic.invalid',accountId:'another'},{authority:'http://another.invalid',accountId:'synthetic'}])('same logical ID written by other scope %j does not retire the actual current holder',async otherScope=>{
  const f=await fixture();try{
   vi.spyOn(Capacitor,'isNativePlatform').mockReturnValue(true);
   const other=new CapacitorBleControllerCredentialStore(()=>otherScope);
   const lease=f.client.captureAdminTaskPrivateLease(f.session)!;const c=await f.prepare(lease);await other.remove('device_11111111-1111-4111-8111-111111111111');
   lease.assertCurrent();expect((await lease.commit(f.grant(c),new AbortController().signal)).state).toBe('admin-client-verified');
   expect(f.link.disconnect).not.toHaveBeenCalled();
  }finally{await f.session.close();}
 });
 it('scope retirement during real AES encryption prevents native dispatch and late success',async()=>{
  const f=await fixture();try{
   const lease=f.client.captureAdminTaskPrivateLease(f.session)!;const original=f.crypto.aesGcmEncrypt.bind(f.crypto);
   let release!:()=>void;const held=new Promise<void>(r=>{release=r;});let entered=false;
   vi.spyOn(f.crypto,'aesGcmEncrypt').mockImplementation(async(...args)=>{entered=true;await held;return original(...args);});
   const pending=f.prepare(lease).catch(e=>e);await vi.waitFor(()=>expect(entered).toBe(true));f.retireScope();release();
   expect(await pending).toBeInstanceOf(Error);expect(f.taskSends).toHaveLength(0);
   await vi.waitFor(()=>expect(f.session.state).toBe('closed'));
  }finally{await f.session.close();}
 });
 it('expired original deadline refuses without dispatch, and a new capture cannot renew it',async()=>{
  const f=await fixture();try{const lease=f.client.captureAdminTaskPrivateLease(f.session)!;
   await expect(lease.prepare({operation:2,authority,prepare:a([u(1),b(bytes(16,30)),u(0),u(0xffffffff)])},new AbortController().signal,
    {wall:Date.now()-1,monotonic:performance.now()-1})).rejects.toThrow();
   expect(f.taskSends).toHaveLength(0);await vi.waitFor(()=>expect(f.session.state).toBe('closed'));
  }finally{await f.session.close();}
 });
 it('successful consumed lease retains exactly its original publication deadline, not Commit permission',async()=>{
  const f=await fixture();try{
   const lease=f.client.captureAdminTaskPrivateLease(f.session)!,deadline={wall:Date.now()+2000,monotonic:performance.now()+2000};
   const c=await lease.prepare(f.localIntent(30),new AbortController().signal,deadline);
   await lease.commit(f.grant(c),new AbortController().signal);expect(()=>lease.assertCurrent()).not.toThrow();
   await expect(lease.commit(f.grant(c),new AbortController().signal)).rejects.toThrow();expect(f.taskSends.map(s=>s.op)).toEqual([2,3]);
   vi.spyOn(Date,'now').mockReturnValue(deadline.wall);expect(()=>lease.assertCurrent()).toThrow();
   expect(f.taskSends.map(s=>s.op)).toEqual([2,3]);
  }finally{await f.session.close();}
 });
});
