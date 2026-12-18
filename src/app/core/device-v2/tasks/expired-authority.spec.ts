// @vitest-environment jsdom
import '@angular/compiler';
import { describe, expect, it, vi } from 'vitest';
import { API } from '../../../configs/api.config';
import { base64UrlEncode } from '../base64url';
import {
  ADMIN_TASK_DIGEST_CONTRACT, DigestPeer, DigestRequest, parseDigestResponse, snapshotDigestPeer, snapshotDigestRequest,
} from '../ble-direct/admin-task-digest-contract';
import { DeviceTaskClient } from './client';
import { taskRequest } from './contract';
import { newTaskCarrierJournal, TaskCarrierJournalRecord, TaskCarrierReceipt } from './task-carrier-journal';
import { TypedBleTaskApi } from './typed-ble-task-api';

const id = 'device_01234567-89ab-cdef-0123-456789abcdef';
const token = (value: number, n = 16) => base64UrlEncode(new Uint8Array(n).fill(value));
const attempt = 'abc00000-01ab-4000-babc-0123456789ab';
const peer: DigestPeer = {
  deviceInstanceId: token(1), controllerId: token(2), sessionId: token(3), transportId: token(4),
  domain: 2, permissions: 15, accessEpoch: 1, credentialVersion: 1, generation: 6,
};
const init = taskRequest({ contract: 'device-tasks/1', operation: 'initialize', requestId: token(5) });
const remove = taskRequest({ contract: 'device-tasks/1', operation: 'remove', requestId: token(6), expectedRevision: 1, taskId: 1 });

function journal(tag: 1 | 2, nested = false, reserved = false) {
  const record = newTaskCarrierJournal(nested ? remove : init);
  if (nested) record.authority = init;
  record.checkpoints[nested ? 'authority' : 'pending'] = {
    peer, operationClass: tag, operationDigest: null, resultDigest: null,
    phase: reserved ? 'reserved' : 'prepared', expiresAt: reserved ? null : 1, attemptId: reserved ? null : attempt,
  };
  return record;
}

function fixture(tag: 1 | 2, record: TaskCarrierJournalRecord | null) {
  const account = { authority: API.BASE_URL, accountId: 'owner', sessionEpoch: 3 };
  const state = {
    raw: record ? JSON.stringify(record) : null, reply: 'EXPIRED_UNISSUED', attempt,
    request: init.requestId, failCas: false, onQuery: () => {},
  };
  const storage = {
    getItem: () => state.raw, setItem: vi.fn(), removeItem: vi.fn(),
    compareAndSet: vi.fn(async (_: string, previous: string | null, next: string | null) => {
      if (state.failCas || previous !== state.raw) return false;
      state.raw = next;
      return true;
    }),
  };
  const query = vi.fn(async (device: string, input: DigestRequest) => {
    const owned = snapshotDigestRequest(input);
    state.onQuery();
    return parseDigestResponse({ status: 200, data: {
      contract: owned.contract, action: owned.action, logicalDeviceId: device, operationClass: owned.operationClass,
      requestId: state.request, attemptId: state.attempt, authorizationStatus: state.reply, resultDigest: null,
    } }, owned, device);
  });
  const connection = { peer: snapshotDigestPeer({ ...peer, sessionId: token(7), generation: 7 }), assertCurrent() {} };
  const context = vi.fn(() => connection), lease = vi.fn();
  const api = new TypedBleTaskApi({} as never, { request: query }, {
    captureAdminTaskPrivateContext: context, captureAdminTaskPrivateLease: lease,
    prepareAdminTaskConnection: async () => ({ ...connection, reservation: { release() {} } }),
  } as never, { contract: ADMIN_TASK_DIGEST_CONTRACT, sealed: true, bindings: [
    { authority: account.authority, accountId: account.accountId, deviceId: id, authorityOperation: tag },
  ] }, () => account, () => new Uint8Array(16).fill(8), {
    request: async () => ({ scopeStatus: 'ACTIVE', proofStatus: 'CURRENT_SESSION' }),
  });
  const client = new DeviceTaskClient(api, storage, () => account, () => new Uint8Array(16).fill(9));
  return { client, state, account, storage, query, context, lease };
}

describe('expired, never issued BLE task authority', () => {
  it.each([1, 2] as const)('checks the saved peer twice, releasing only the selected class %i lane', async tag => {
    const nested = tag === 2;
    const f = fixture(tag, journal(tag, nested, nested));
    const expected = await f.client.inspect(id);
    expect(await f.client.checkExpiredAuthority(id, expected)).toBe(true);
    expect(f.storage.compareAndSet).not.toHaveBeenCalled();
    const next = await f.client.releaseExpiredAuthority(id, expected, true);
    expect(next).toEqual(await f.client.inspect(id));
    expect(next.held).toBe(nested);
    expect(next.pending).toEqual(nested ? remove : undefined);
    expect(next.authority).toBeUndefined();
    expect(f.query).toHaveBeenCalledTimes(2);
    for (const [device, request] of f.query.mock.calls) {
      expect(device).toBe(id);
      expect(request).toEqual({
        contract: ADMIN_TASK_DIGEST_CONTRACT, operationClass: tag, peer,
        ...(nested ? { action: 'lookup', requestId: init.requestId } : { action: 'receipt', attemptId: attempt }),
      });
    }
    expect(f.storage.compareAndSet).toHaveBeenCalledOnce();
    expect(f.lease).not.toHaveBeenCalled();
    expect(f.context).not.toHaveBeenCalled();
  });

  it.each(['UNKNOWN', 'PREPARED', 'ISSUED', 'AUTHORITY_VERIFIED', 'other'])('keeps the journal for %s', async status => {
    const f = fixture(1, journal(1));
    const expected = await f.client.inspect(id);
    f.state.reply = status;
    expect(await f.client.checkExpiredAuthority(id, expected)).toBe(false);
    await expect(f.client.releaseExpiredAuthority(id, expected, true)).rejects.toThrow();
    expect(f.storage.compareAndSet).not.toHaveBeenCalled();
  });

  it('refuses missing, contradictory or wrong-profile checkpoints without contacting the issuer', async () => {
    for (const change of [null, { phase: 'issued' }, { phase: 'reserved' }, { resultDigest: token(4, 32) },
      { operationDigest: token(5, 32) }, { operationClass: 2 } ] as Array<Partial<TaskCarrierReceipt> | null>) {
      const record = journal(1);
      record.checkpoints.pending = change ? { ...record.checkpoints.pending!, ...change } : null;
      const f = fixture(1, record);
      expect(await f.client.checkExpiredAuthority(id, await f.client.inspect(id))).toBe(false);
      expect(f.query).not.toHaveBeenCalled();
      expect(f.storage.compareAndSet).not.toHaveBeenCalled();
    }
  });

  it.each(['account', 'request', 'attempt', 'status', 'cas', 'storage', 'epoch-during-query', 'copy'])
    ('cannot release when %s changes after the prompt', async change => {
      const f = fixture(2, journal(2, false, true));
      const expected = await f.client.inspect(id);
      expect(await f.client.checkExpiredAuthority(id, expected)).toBe(true);
      if (change === 'account') f.account.sessionEpoch++;
      if (change === 'request') f.state.request = token(10);
      if (change === 'attempt') f.state.attempt = 'def00000-01ab-4000-babc-0123456789ab';
      if (change === 'status') f.state.reply = 'UNKNOWN';
      if (change === 'cas') f.state.failCas = true;
      if (change === 'storage') f.state.raw += ' ';
      if (change === 'epoch-during-query') f.state.onQuery = () => { f.account.sessionEpoch++; };
      const before = f.state.raw;
      await expect(f.client.releaseExpiredAuthority(id, change === 'copy' ? { ...expected } : expected, true)).rejects.toThrow();
      expect(f.state.raw).toBe(before);
    });

  it('rejects an expired answer for a mutation, for completion, or with an alleged digest', () => {
    const parse = (operationClass: number, action: DigestRequest['action'], resultDigest: string | null) => {
      const request = { contract: ADMIN_TASK_DIGEST_CONTRACT, operationClass, action, attemptId: attempt, peer };
      return parseDigestResponse({ status: 200, data: {
        contract: request.contract, operationClass, action, logicalDeviceId: id, attemptId: attempt,
        requestId: init.requestId, authorizationStatus: 'EXPIRED_UNISSUED', resultDigest,
      } }, request, id);
    };
    expect(() => parse(3, 'receipt', null)).toThrow();
    expect(() => parse(1, 'complete', null)).toThrow();
    expect(() => parse(2, 'receipt', token(4, 32))).toThrow();
  });

  it.each([1, 2] as const)('rolls back only the fresh, pre-dispatch class %i slot when already ACTIVE', async tag => {
    const f = fixture(tag, tag === 1 ? null : newTaskCarrierJournal(remove));
    const original = f.state.raw;
    const task = tag === 1 ? f.client.submit(id, { operation: 'initialize' })
      : f.client.synchronizeAuthority(id, await f.client.inspect(id));
    await expect(task).rejects.toThrow('TASK_BOOTSTRAP_PROFILE_MISMATCH');
    expect(f.state.raw).toBe(original);
    expect(f.storage.compareAndSet).toHaveBeenCalledTimes(2);
    expect(f.lease).not.toHaveBeenCalled();
    expect(f.query).not.toHaveBeenCalled();
  });
});
