import { CborReader, encodeCanonicalArray as a, encodeCanonicalUnsigned as u, encodeCanonicalByteString as b } from '../../protocol/device-v2/codec';
import { BleDirectCrypto, constantTimeEqual } from './crypto';
import { AdminTaskIntent, inspectAdminTaskIntent, decodeTypedAdminTaskGrant } from './admin-task-typed-grant';
import { bindAdminTaskIntent, decodeAdminTaskChallenge, decodeUnverifiedAdminTaskResult } from './admin-task-result';
import { correlatedAdminTaskResultDigest } from './admin-task-device-proof';
import {snapshotDigestPeer,DigestPeer} from './admin-task-digest-contract';
import {base64UrlEncode} from '../base64url';

export interface AdminTaskDeadline { readonly wall: number; readonly monotonic: number; }
export interface AdminTaskNonceReservation {
  readonly limit: number;
  used(): number;
  assertCurrent(): void;
  release(): void;
}
export type AdminTaskPrivateSender = (body: Uint8Array, permit: (sequence: number, dispatch: boolean, exactBody: Uint8Array) => void) => Promise<void>;
export interface AdminTaskPrivateLease {
  readonly peer?: Readonly<DigestPeer>;
  assertCurrent(): void;
  retireConnection(deadline?: AdminTaskDeadline): Promise<void>;
  abandonUnused(): void;
  restrictDeadline?(deadline:AdminTaskDeadline):void;
  prepare(intent: AdminTaskIntent, signal: AbortSignal, deadline: AdminTaskDeadline): Promise<Uint8Array>;
  prepareTask?(intent:{operation:1|2;prepare:Uint8Array},signal:AbortSignal,deadline:AdminTaskDeadline):Promise<Readonly<{
    challenge:Uint8Array;authority:AdminTaskIntent['authority'];operationClass:number;operationDigest:string;
  }>>;
  commit(exactGrant: Uint8Array, signal: AbortSignal): Promise<Readonly<{
    state: 'admin-client-verified'; deviceKeyVerified: false; serviceConfirmed: false;
    exactResult: Uint8Array; exactDeviceProof: Uint8Array; resultSha256: Uint8Array;
  }>>;
}
export interface AdminTaskChannelPort {
  bindSender(sender: AdminTaskPrivateSender): void;
  observeResult(body: Uint8Array, sequence: number): void;
  observeDeviceProof(body: Uint8Array, sequence: number): void;
  close(): void;
}
function check(v: unknown): asserts v { if (!v) throw Error('ADMIN_TASK_PRIVATE_RETIRED'); }
function copyIntent(v: AdminTaskIntent): AdminTaskIntent {
  return { operation: v.operation, prepare: v.prepare.slice(), authority: {
    deviceInstanceId: v.authority.deviceInstanceId.slice(), taskScope: v.authority.taskScope.slice(), rootDigest: v.authority.rootDigest.slice(),
  } };
}

// Only BleDirectClient connects this RAM holder to its actual authenticated channel.
// No issuer, HTTP adapter, task journal, storage access or automatic operation exists here.
export function createAdminTaskPrivateHolder(input: {
  secret: Uint8Array; binding: Uint8Array; deviceInstanceId: Uint8Array; peer?:DigestPeer; crypto: BleDirectCrypto; checkCurrent(): void;
  readBinding(): Uint8Array; retire(): Promise<void>; subscribeCredentialChange(close: () => void): () => void;
}) {
  const secret = input.secret.slice(), binding = input.binding.slice(), instance = input.deviceInstanceId.slice();
  check(secret.length === 32 && secret.some(Boolean) && binding.length === 16 && binding.some(Boolean)
    && instance.length === 16 && instance.some(Boolean));
  const peer=input.peer?snapshotDigestPeer(input.peer):undefined;
  if(peer)check(peer.deviceInstanceId===base64UrlEncode(instance)&&peer.sessionId===base64UrlEncode(binding));
  let closed = false, busy = false, used = false, sender: AdminTaskPrivateSender | undefined;
  let current: { intent: AdminTaskIntent; challenge?: Uint8Array; deadline: AdminTaskDeadline } | undefined;
  let waiting: { sequence?: number; result?: Uint8Array; proof?: Uint8Array; operation: number;
    resolve(v: {result: Uint8Array; proof?: Uint8Array}): void; reject(e: Error): void } | undefined;
  const nonces: Uint8Array[] = [];
  let reservation: AdminTaskNonceReservation | undefined, remainingReserved = 0;
  let liveCapture = false;
  let captureGeneration = 0;
  let detach: () => void = () => undefined;
  let retirement: Promise<void> | undefined;
  function startRetirement(): Promise<void> {
    close();
    if (!retirement) {
      // Dispatch synchronously, but retain synchronous errors as real failures.
      try { retirement = Promise.resolve(input.retire()); }
      catch (error) { retirement = Promise.reject(error); }
      void retirement.catch(() => undefined);
    }
    return retirement;
  }
  function clearWaiting() { waiting?.result?.fill(0); waiting?.proof?.fill(0); waiting = undefined; }
  function close() {
    if (closed) return; closed = true;
    secret.fill(0); binding.fill(0); instance.fill(0); detach();
    current?.intent.prepare.fill(0); current?.challenge?.fill(0); current = undefined;
    for (const n of nonces) n.fill(0); nonces.length = 0;
    reservation = undefined; remainingReserved = 0;
    liveCapture = false;
    waiting?.result?.fill(0); waiting?.proof?.fill(0); waiting?.reject(Error('ADMIN_TASK_PRIVATE_RETIRED')); waiting = undefined;
    sender = undefined;
  }
  function retire(): never { void startRetirement(); throw Error('ADMIN_TASK_PRIVATE_RETIRED'); }
  function live(deadline = current?.deadline) {
    try {
      check(!closed); input.checkCurrent();
      const actual = input.readBinding();
      try { check(constantTimeEqual(actual, binding)); } finally { actual.fill(0); }
      if (deadline) check(Date.now() < deadline.wall && performance.now() < deadline.monotonic);
    } catch { retire(); }
  }
  detach = input.subscribeCredentialChange(() => { void startRetirement(); });
  async function bounded<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    live(); signal.throwIfAborted();
    const d = current!.deadline; let timer: ReturnType<typeof setTimeout> | undefined, onAbort: (() => void) | undefined;
    const stop = () => { void startRetirement(); };
    try {
      const cancelled = new Promise<never>((_, reject) => {
        const fail = () => { stop(); reject(Error('ADMIN_TASK_PRIVATE_RETIRED')); };
        onAbort = fail;
        signal.addEventListener('abort', fail, { once: true });
        timer = setTimeout(fail, Math.max(1, Math.min(d.wall - Date.now(), d.monotonic - performance.now())));
      });
      const out = await Promise.race([Promise.resolve().then(() => { live(); signal.throwIfAborted(); return work(); }), cancelled]);
      live(); signal.throwIfAborted(); return out;
    } finally { clearTimeout(timer); if (onAbort) signal.removeEventListener('abort', onAbort); }
  }
  async function exchange(operation: number, raw: Uint8Array, signal: AbortSignal) {
    live(); check(sender && !waiting && raw.length > 0 && raw.length <= 197);
    const body = a([u(1), u(operation), b(raw)]);
    let response!: Promise<{result: Uint8Array; proof?: Uint8Array}>;
    try {
      response = new Promise((resolve, reject) => { waiting = { operation, resolve, reject }; });
      // Attach rejection handling before native send can synchronously retire us.
      void response.catch(() => undefined);
      await bounded(signal, () => sender!(body, (sequence, _dispatch, exactBody) => {
        live(); signal.throwIfAborted(); check(waiting && sequence > 0 && constantTimeEqual(body, exactBody));
        check(waiting.sequence === undefined || waiting.sequence === sequence); waiting.sequence = sequence;
      }));
      return await bounded(signal, () => response);
    } finally { clearWaiting(); body.fill(0); }
  }
  const port: AdminTaskChannelPort = {
    bindSender(value) { check(!closed && !sender); sender = value; },
    observeResult(body, sequence) {
      live(); const w = waiting; check(w && w.sequence === sequence && !w.result);
      const r = new CborReader(body); check(r.readArraySize(3) === 3 && r.readUnsigned() === 1);
      check(r.readUnsigned(9) === (w.operation === 3 ? 5 : 4)); const raw = r.readBytes(197); r.finish();
      // Own the bytes even when a native adapter supplies a view whose slice aliases its input.
      check(raw.length > 0); w.result = new Uint8Array(raw);
      if (w.operation !== 3 || w.proof) w.resolve({result: w.result.slice(), ...(w.proof ? {proof: w.proof.slice()} : {})});
    },
    observeDeviceProof(body, sequence) {
      live(); const w = waiting; check(w && w.operation === 3 && w.sequence === sequence && !w.proof && body.length === 138);
      w.proof = new Uint8Array(body); if (w.result) w.resolve({result: w.result.slice(), proof: w.proof.slice()});
    }, close,
  };
  const lease = Object.freeze({
    assertCurrent: () => live(),
    async prepare(value: AdminTaskIntent, signal: AbortSignal, deadline: AdminTaskDeadline, discover=false) {
      live(); check(!busy && !current && !used && sender); signal.throwIfAborted();
      check(nonces.length < 32);
      check(Number.isSafeInteger(deadline.wall) && Number.isFinite(deadline.monotonic)
        && deadline.wall - Date.now() <= 15000 && deadline.monotonic - performance.now() <= 15000);
      const intent = copyIntent(value);
      if(!discover)inspectAdminTaskIntent(intent);
      else check((intent.operation===1||intent.operation===2)&&intent.prepare.length>0&&intent.prepare.length<=123);
      check(constantTimeEqual(intent.authority.deviceInstanceId, instance));
      current = {intent, deadline: Object.freeze({...deadline})}; busy = true;
      try {
        const out = await exchange(intent.operation, intent.prepare, signal); live();
        const c = decodeAdminTaskChallenge(out.result);
        if(discover)intent.authority={deviceInstanceId:c.deviceInstanceId.slice(),taskScope:c.taskScope.slice(),rootDigest:c.rootDigest.slice()};
        const local=inspectAdminTaskIntent(intent);
        check(constantTimeEqual(c.deviceInstanceId, intent.authority.deviceInstanceId)
          && constantTimeEqual(c.taskScope, intent.authority.taskScope) && constantTimeEqual(c.rootDigest, intent.authority.rootDigest)
          && constantTimeEqual(c.requestId, local.requestId));
        const digest = await bounded(signal, () => input.crypto.sha256(local.digestTranscript));
        check(constantTimeEqual(digest, c.operationDigest) && nonces.length < 32
          && !nonces.some(n => constantTimeEqual(n, c.nonce)));
        nonces.push(c.nonce.slice()); current!.challenge = out.result.slice(); live(); return out.result;
      } catch { retire(); } finally { busy = false; }
    },
    async commit(raw: Uint8Array, signal: AbortSignal) {
      live(); check(!busy && !used && current?.challenge); if (signal.aborted) retire(); busy = true; used = true;
      const exactGrant = raw.slice();
      try {
        const context = current!;
        decodeTypedAdminTaskGrant(exactGrant, context.intent, context.challenge!);
        const pair = await exchange(3, exactGrant, signal); live(); check(pair.proof);
        const decoded = decodeUnverifiedAdminTaskResult(pair.result, context.challenge!);
        const bound = bindAdminTaskIntent({...context.intent.authority, operation:context.intent.operation,
          prepare:context.intent.prepare, challenge:context.challenge!, deadline:context.deadline.wall}, decoded.result);
        const digest = await bounded(signal, () => input.crypto.sha256(bound.digestTranscript));
        check(constantTimeEqual(digest, bound.operationDigest));
        const mac = await bounded(signal, () => input.crypto.hmac(secret, decoded.transcript));
        check(constantTimeEqual(mac, decoded.proof));
        const resultSha256 = await bounded(signal, () => correlatedAdminTaskResultDigest(pair.proof!, {
          challenge:context.challenge!, role2Result:pair.result, committedSessionBinding:binding,
        }, input.crypto));
        live();
        // RAM evidence only. A future issuer confirmation must match this digest;
        // this result explicitly does not claim independent DeviceKey verification.
        const output = Object.freeze({state:'admin-client-verified' as const, deviceKeyVerified:false as const,
          serviceConfirmed:false as const, exactResult:pair.result, exactDeviceProof:pair.proof!, resultSha256});
        context.intent.prepare.fill(0); context.challenge?.fill(0); current = undefined;
        return output;
      } catch { retire(); } finally { exactGrant.fill(0); busy = false; }
    },
  });
  return {port, context:()=>{live();check(peer);return Object.freeze({peer,assertCurrent:()=>live()});},
    readBudget:()=>{live();return Object.freeze({remainingNonces:32-nonces.length,idle:!busy&&!current&&!reservation&&!liveCapture});},
    reserveNonceBudget:(limit:number):AdminTaskNonceReservation=>{
      live();check(Number.isInteger(limit)&&limit>0&&limit<=32&&!busy&&!current&&!reservation&&!liveCapture&&limit<=32-nonces.length);
      let released=false;
      const token:AdminTaskNonceReservation=Object.freeze({limit,
        used:()=>{live();check(!released&&reservation===token);return limit-remainingReserved;},
        assertCurrent:()=>{live();check(!released&&reservation===token);},
        release:()=>{if(released)return;if(closed){released=true;return;}check(reservation===token&&!busy&&!current);
          if(liveCapture){liveCapture=false;captureGeneration++;}
          released=true;reservation=undefined;remainingReserved=0;},
      });reservation=token;remainingReserved=limit;return token;
    },
    capture: (token?:AdminTaskNonceReservation): AdminTaskPrivateLease => {
    live(); check(sender && !busy && !current && captureGeneration < 0xffffffff);
    check(reservation===token);
    token?.assertCurrent();
    liveCapture = true;
    const generation = ++captureGeneration; used = false;
    let publicationDeadline: AdminTaskDeadline | undefined;
    let retirementWait: Promise<void> | undefined;
    const publication = () => {
      // An older capture must never close a replacement lease's connection.
      check(generation === captureGeneration); live(publicationDeadline);
    };
    const selected = () => { publication(); check(!used); };
    return Object.freeze({peer,assertCurrent:publication,
      abandonUnused: () => {
        // This only drops an unused capture. A newer owner, any attempted
        // Prepare, and the caller's nonce reservation belong to other paths.
        if (closed || generation !== captureGeneration || !liveCapture
          || busy || current || used || publicationDeadline) return;
        liveCapture = false;
        ++captureGeneration;
      },
      retireConnection:(deadline?:AdminTaskDeadline):Promise<void>=>{
        // Neither live() nor account/admission checks belong to cleanup ownership.
        // A stale capture must not retire a newer capture, even locally.
        if(generation!==captureGeneration)return Promise.reject(Error('ADMIN_TASK_PRIVATE_RETIRED'));
        if(retirementWait)return retirementWait;
        const valid=(d:AdminTaskDeadline)=>Number.isSafeInteger(d.wall)&&Number.isFinite(d.monotonic);
        if(deadline&&!valid(deadline))return Promise.reject(Error('ADMIN_TASK_RETIREMENT_UNKNOWN'));
        const limit=publicationDeadline ? {wall:Math.min(publicationDeadline.wall,deadline?.wall??Infinity),
          monotonic:Math.min(publicationDeadline.monotonic,deadline?.monotonic??Infinity)} : deadline;
        const actual=startRetirement();
        retirementWait=new Promise<void>((resolve,reject)=>{
          let timer:ReturnType<typeof setTimeout>|undefined,done=false;
          const unknown=()=>{if(done)return;done=true;clearTimeout(timer);reject(Error('ADMIN_TASK_RETIREMENT_UNKNOWN'));};
          const remaining=()=>limit?Math.min(limit.wall-Date.now(),limit.monotonic-performance.now()):0;
          // An already expired publication still dispatched the owned close above.
          if(remaining()<=0){unknown();return;}
          timer=setTimeout(unknown,Math.max(1,remaining()));
          void actual.then(()=>{
            if(done)return;
            if(remaining()<=0){unknown();return;}
            done=true;clearTimeout(timer);resolve();
          },unknown);
        });
        void retirementWait.catch(()=>undefined);
        return retirementWait;
      },
      restrictDeadline:(deadline:AdminTaskDeadline)=>{publication();check(publicationDeadline&&Number.isSafeInteger(deadline.wall)&&Number.isFinite(deadline.monotonic)
        &&deadline.wall<=publicationDeadline.wall&&deadline.monotonic<=publicationDeadline.monotonic);
        publicationDeadline=Object.freeze({...deadline});if(current)current.deadline=publicationDeadline;publication();},
      prepare: (intent: AdminTaskIntent, signal: AbortSignal, deadline: AdminTaskDeadline) => {
        selected();
        if(token){token.assertCurrent();check(remainingReserved>0);remainingReserved--;}
        if (!publicationDeadline) publicationDeadline = Object.freeze({...deadline});
        return lease.prepare(intent, signal, publicationDeadline);
      },
      prepareTask:async(value:{operation:1|2;prepare:Uint8Array},signal:AbortSignal,deadline:AdminTaskDeadline)=>{
        selected();check(peer);if(!publicationDeadline)publicationDeadline=Object.freeze({...deadline});
        if(token){token.assertCurrent();check(remainingReserved>0);remainingReserved--;}
        const challenge=await lease.prepare({operation:value.operation,prepare:value.prepare,
          authority:{deviceInstanceId:instance,taskScope:new Uint8Array(16),rootDigest:new Uint8Array(32)}},signal,publicationDeadline,true);
        publication();const c=decodeAdminTaskChallenge(challenge),authority={deviceInstanceId:c.deviceInstanceId,taskScope:c.taskScope,rootDigest:c.rootDigest};
        const operationClass=inspectAdminTaskIntent({operation:value.operation,prepare:value.prepare,authority}).tag;
        return Object.freeze({challenge,authority,operationClass,operationDigest:base64UrlEncode(c.operationDigest)});
      },
      commit: async (grant: Uint8Array, signal: AbortSignal) => {
        selected();const out=await lease.commit(grant, signal);
        if(generation===captureGeneration)liveCapture=false;return out;
      },
    });
  }, close};
}
