// @vitest-environment jsdom
import '@angular/compiler';
import { encodeCanonicalArray as a, encodeCanonicalByteString as b, encodeCanonicalUnsigned as u }
  from '../../protocol/device-v2/codec';
import { base64UrlDecode, base64UrlEncode } from '../base64url';
import type { DigestPeer, DigestRequest } from '../ble-direct/admin-task-digest-contract';
import type { BootstrapStatus } from '../ble-direct/http-admin-task-bootstrap-status';
import { taskRequest } from './contract';
import type { TaskCarrierJournalRecord } from './task-carrier-journal';
import { TypedBleTaskApi } from './typed-ble-task-api';

const bytes = (n: number, value = 1) => new Uint8Array(n).fill(value);
const encoded = (n: number, value = 1) => base64UrlEncode(bytes(n, value));
const delay = (ms: number) => new Promise<void>(done => setTimeout(done, ms));
const account = { authority: 'https://fixture.invalid', accountId: 'synthetic', sessionEpoch: 1 };
const id = 'test-device';

// Execute the production carrier through result projection. Only its external
// dependencies are timed doubles. This fixture never acquires a native link.
function fixture(beginMs: number, authorityOperation: 1 | 2 = 1) {
  const peer: DigestPeer = { deviceInstanceId: encoded(16), controllerId: encoded(16, 2),
    domain: 2, accessEpoch: 1, credentialVersion: 1, permissions: 15, transportId: encoded(16, 3),
    sessionId: encoded(16, 4), generation: 1 };
  const events: string[] = [], prepares: number[] = [], received: number[] = [], pace: number[] = [];
  let requestId = '', tag = 0, serial = 0;
  let journal: TaskCarrierJournalRecord;
  const mode = { loseComplete: false, loseBegin: false,
    status: { scopeStatus: 'ACTIVE', proofStatus: 'CURRENT_SESSION' } as BootstrapStatus };
  const calls: DigestRequest[] = [], changes: Uint8Array[] = [];
  const connection = { peer, assertCurrent: () => {} };
  const prepare = async (input?: { prepare: Uint8Array }) => {
    if (input) changes.push(input.prepare.slice());
    prepares.push(performance.now());
    await delay(17);
    received.push(performance.now());
    return a([u(1), b(bytes(16)), b(bytes(16)), b(bytes(32)), b(bytes(16, serial)),
      b(base64UrlDecode(requestId, 16)), b(bytes(32))]);
  };
  const lease = {
    ...connection, prepare,
    prepareTask: async () => ({challenge: await prepare(), operationClass: tag, operationDigest: encoded(32)}),
    commit: async () => {
      events.push('commit');
      const kind = tag <= 2 ? 0 : tag === 5 ? 1 : 2;
      const detail = kind === 1 ? a([u(3), Uint8Array.of(0xf4)]) : Uint8Array.of(0xf6);
      const exactResult = a([u(1), u(2), u(kind), b(base64UrlDecode(requestId, 16)), u(2), u(0), detail, b(bytes(32))]);
      return { exactResult, exactDeviceProof: bytes(32), resultSha256: bytes(32) };
    },
    abandonUnused: () => { events.push('abandon'); },
    retireConnection: async () => { events.push('retire'); },
  };
  const issuer = {
    request: async (_: string, input: DigestRequest) => {
      calls.push(input);
      events.push(input.action);
      if (input.action === 'begin') {
        await delay(beginMs);
        if (mode.loseBegin) throw Error('begin response lost');
      }
      if (input.action === 'complete' && mode.loseComplete) throw Error('complete response lost');
      return { requestId, attemptId: encoded(16, 9), exactGrant: encoded(16), resultDigest: encoded(32),
        expiresAt: Date.now() + 5000, authority: tag <= 2 ? { taskScope: encoded(16), expectedRoot: encoded(32, tag === 1 ? 0 : 4),
          replacementRoot: encoded(32) } : null,
        authorizationStatus: input.action === 'receipt' ? 'UNKNOWN' : tag <= 2 ? 'AUTHORITY_VERIFIED' : 'DIGEST_VERIFIED' };
    },
  };
  const api = new TypedBleTaskApi({} as never, issuer as never, {
    captureAdminTaskPrivateContext: () => connection, captureAdminTaskPrivateLease: () => lease,
  } as never, { contract: 'admin-ble-tasks/3', sealed: true, bindings: [{ ...account, deviceId: id, authorityOperation }] },
  () => account, () => bytes(16), {request: async () => mode.status});
  const choice = () => api.captureCarrier(id, account);
  const run = (operation: 'read' | 'remove' | 'initialize', signal = new AbortController().signal) => {
    requestId = encoded(16, ++serial);
    tag = operation === 'initialize' ? authorityOperation : operation === 'remove' ? 5 : 8;
    const request = taskRequest({contract: 'device-tasks/1', requestId, operation,
      ...(tag <= 2 ? {} : tag === 5 ? {expectedRevision: 1, taskId: 3} : {expectedRevision: 0, index: null})});
    const checkpoint = { original: { pending: request, checkpoints: {} } as TaskCarrierJournalRecord,
      update: async (next: TaskCarrierJournalRecord) => {
        journal = next;
        const receipt = next.checkpoints.pending!;
        if (receipt.phase === 'prepared' || (receipt.phase === 'reserved' && receipt.operationDigest)) await delay(20);
      },
    };
    return api.executeCarrier(choice(), request, signal, undefined, t => {
      if (t.phase === 'pace') pace.push(t.durationMs);
    }, tag === 8 ? undefined : checkpoint);
  };
  return { run, mode, events, calls, changes, prepares, received, pace, peer, api, choice, journal: () => journal };
}

describe('typed BLE challenge pacing', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] }); });
  afterEach(() => { vi.restoreAllMocks(); vi.clearAllTimers(); vi.useRealTimers(); });

  it.each([1, 2] as const)('requires explicit owner action for configured authority class %i', async tag => {
    const f = fixture(10, tag);
    f.mode.status = { scopeStatus: tag === 1 ? 'ABSENT' : 'NEEDS_REBIND', proofStatus: 'CURRENT_SESSION' };
    await expect(f.run('read')).rejects.toThrow(tag === 1 ? 'TASK_SCOPE_REQUIRED' : 'TASK_AUTHORITY_REQUIRED');
    expect(f.events).toEqual([]);
    expect(f.prepares).toEqual([]);
    const done = f.run('initialize');
    await vi.advanceTimersByTimeAsync(500);
    await done;
    expect(f.events).toEqual(['begin', 'issue', 'commit', 'complete']);
    expect(f.calls.map(call => call.operationClass)).toEqual([tag, tag, tag]);
    expect(f.journal().checkpoints.pending?.operationClass).toBe(tag);
    expect(f.changes).toEqual([a([u(1), b(bytes(16, 2)), b(bytes(16)), b(bytes(16)),
      b(tag === 1 ? new Uint8Array() : bytes(32, 4)), b(bytes(32))])]);
  });

  it.each([
    [1, 'NEEDS_REBIND'], [2, 'ABSENT'], [1, 'ACTIVE'], [2, 'ACTIVE'], [2, 'UNKNOWN'],
  ] as const)('does not issue class %i with status %s', async (tag, scopeStatus) => {
    const f = fixture(10, tag);
    f.mode.status = { scopeStatus, proofStatus: scopeStatus === 'UNKNOWN' ? 'UNKNOWN' : 'CURRENT_SESSION' };
    const expected = scopeStatus === 'UNKNOWN' ? 'TASK_BOOTSTRAP_STATUS_UNKNOWN' : 'TASK_BOOTSTRAP_PROFILE_MISMATCH';
    if (scopeStatus !== 'ACTIVE') await expect(f.run('read')).rejects.toThrow(expected);
    await expect(f.run('initialize')).rejects.toThrow(expected);
    expect(f.prepares).toEqual([]);
    expect(f.events).toEqual([]);
    expect(f.journal()).toBeUndefined();
  });

  it.each([[40, 170], [290, 0]])('counts the two saves and %i ms begin toward the same cooldown', async (http, expected) => {
    const f = fixture(http);
    const done = f.run('remove').then(() => f.run('read'));
    await vi.advanceTimersByTimeAsync(1000);
    await done;
    expect(f.prepares).toHaveLength(2);
    expect(f.prepares[1] - f.received[0]).toBe(Math.max(250, http + 40));
    expect(f.pace).toEqual([0, expected]);
    expect(f.events).toEqual(['begin', 'issue', 'commit', 'complete', 'begin', 'issue', 'commit', 'complete']);
  });

  it('checks the monotonic boundary even when the timer clock runs slightly faster', async () => {
    const now = performance.now.bind(performance);
    vi.spyOn(performance, 'now').mockImplementation(() => now() * 0.99);
    const f = fixture(30);
    const done = f.run('read').then(() => f.run('read'));
    await vi.advanceTimersByTimeAsync(1000);
    await done;
    expect(f.prepares[1] - f.received[0]).toBeGreaterThanOrEqual(250);
    expect(f.prepares[1] - f.received[0]).toBeLessThan(251);
  });

  it('never counts the earlier authority begin toward the cooldown', async () => {
    const f = fixture(300);
    f.mode.status = { scopeStatus: 'ABSENT', proofStatus: 'CURRENT_SESSION' };
    const done = f.run('initialize').then(() => {
      f.mode.status = { scopeStatus: 'ACTIVE', proofStatus: 'CURRENT_SESSION' };
      return f.run('read');
    });
    await vi.advanceTimersByTimeAsync(1500);
    await done;
    expect(f.prepares[0]).toBe(320);
    expect(f.prepares[1] - f.received[0]).toBe(250);
    expect(f.pace).toEqual([0, 250]);
  });

  it('retires expired challenge entries after reconnect without removing active cooldowns', async () => {
    const f = fixture(15);
    const one = f.peer.sessionId;
    const work = f.run('remove').then(() => {
      f.peer.sessionId = encoded(16, 7);
      return f.run('read');
    });
    await vi.advanceTimersByTimeAsync(1000);
    await work;
    expect(f.api['nextChallenge'].has(one)).toBe(true);
    expect(f.api['nextChallenge'].size).toBe(2);
    f.peer.sessionId = encoded(16, 8);
    const read = f.run('read');
    await vi.advanceTimersByTimeAsync(1000);
    await read;
    expect([...f.api['nextChallenge'].keys()]).toEqual([f.peer.sessionId]);
    expect(f.pace).toEqual([0, 0, 0]);
  });

  it('does not borrow another session’s wait', async () => {
    const f = fixture(15);
    const done = f.run('remove').then(() => {
      f.peer.sessionId = encoded(16, 7);
      return f.run('read');
    });
    await vi.advanceTimersByTimeAsync(1000);
    await done;
    expect(f.pace).toEqual([0, 0]);
  });

  it('keeps the active lock until completion and honors cancellation before the next Prepare', async () => {
    const f = fixture(20), stop = new AbortController();
    const first = f.run('remove');
    await vi.advanceTimersByTimeAsync(40);
    await expect(f.api.executeCarrier(f.choice(), f.journal().pending!, stop.signal)).rejects.toThrow('TASK_BUSY');
    await vi.advanceTimersByTimeAsync(40);
    await first;
    const second = expect(f.run('read', stop.signal)).rejects.toThrow('TASK_CANCELLED');
    await vi.advanceTimersByTimeAsync(180);
    stop.abort();
    await second;
    expect(f.events).toEqual(['begin', 'issue', 'commit', 'complete', 'abandon']);
    expect(f.prepares).toHaveLength(1);
  });

  it('retires a failed prepare transaction without issuing a grant', async () => {
    const f = fixture(20);
    f.mode.loseBegin = true;
    const lost = expect(f.run('remove')).rejects.toThrow('begin response lost');
    await vi.advanceTimersByTimeAsync(500);
    await lost;
    expect(f.prepares).toHaveLength(1);
    expect(f.events).toEqual(['begin', 'retire']);
    expect(f.journal().checkpoints.pending?.operationDigest).toBe(encoded(32));
  });

  it('does not turn an unknown receipt into a resend or journal clearance', async () => {
    const f = fixture(25);
    f.mode.loseComplete = true;
    const lost = expect(f.run('remove')).rejects.toThrow('complete response lost');
    await vi.advanceTimersByTimeAsync(500);
    await lost;
    const original = f.journal();
    await expect(f.api.recoverCarrier(f.choice(), original, new AbortController().signal)).rejects.toThrow('TASK_OUTCOME_UNKNOWN');
    expect(f.prepares).toHaveLength(1);
    expect(f.events).toEqual(['begin', 'issue', 'commit', 'complete', 'receipt']);
    expect(f.journal()).toBe(original);
    expect(original.checkpoints.pending?.phase).toBe('result-observed');
  });
});
