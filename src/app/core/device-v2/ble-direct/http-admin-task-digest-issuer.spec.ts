import { HttpClient, HttpContext, HttpErrorResponse } from '@angular/common/http';
import { throwError } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import { GATEWAY_NO_AUTH_REPLAY, GATEWAY_PRESERVE_CONFLICT } from '../../injectable/server.interceptor';
import { GatewayHttpError } from '../../model/response.model';
import { base64UrlEncode } from '../base64url';
import { encodeCanonicalArray as a, encodeCanonicalByteString as b, encodeCanonicalUnsigned as u } from '../../protocol/device-v2/codec';
import { BleDirectCrypto } from './crypto';
import { taskOperationDeadline } from '../tasks/task-carrier-context';
import { ADMIN_TASK_DIGEST_CONTRACT, type DigestRequest } from './admin-task-digest-contract';
import { HttpAdminTaskDigestIssuer } from './http-admin-task-digest-issuer';
import { BOOTSTRAP_STATUS_CONTRACT, HttpAdminTaskBootstrapStatus, ownBootstrapStatusRequest, parseBootstrapStatus } from './http-admin-task-bootstrap-status';

const token = (byte: number) => base64UrlEncode(new Uint8Array(16).fill(byte));
const request: DigestRequest = {
  contract: ADMIN_TASK_DIGEST_CONTRACT, action: 'begin', operationClass: 1, requestId: token(5),
  peer: { deviceInstanceId: token(1), controllerId: token(2), transportId: token(3), sessionId: token(4),
    domain: 2, accessEpoch: 1, credentialVersion: 1, permissions: 15, generation: 1 },
};
const gateway = (code: string, httpStatus = 409, data: unknown = null) =>
  new GatewayHttpError({ httpStatus, code, data, message: 'private server detail' });
const raw = (error: unknown, status = 409) => new HttpErrorResponse({ status, error });
const envelope = (errorCode: string) => ({ status: 409, errorCode, data: null });

async function checkFailure(failure: unknown, expected = 'TASK_ISSUER_UNAVAILABLE') {
  const delivery = vi.fn(() => failure);
  const post = vi.fn((_url: string, _body: unknown, _options: { context: HttpContext }) => throwError(delivery));
  const issuer = new HttpAdminTaskDigestIssuer({ post } as unknown as HttpClient);
  await expect(issuer.request('fixture_device', request, new AbortController().signal, taskOperationDeadline()))
    .rejects.toMatchObject({ message: expected });
  expect(post).toHaveBeenCalledOnce();
  expect(delivery).toHaveBeenCalledOnce();
  expect(post.mock.calls[0][2].context.get(GATEWAY_NO_AUTH_REPLAY)).toBe(true);
  expect(post.mock.calls[0][2].context.get(GATEWAY_PRESERVE_CONFLICT)).toBe(true);
}

describe('HTTP Admin BLE bootstrap status', () => {
  it.each([
    ['ABSENT', 'CURRENT_SESSION'], ['NEEDS_REBIND', 'CURRENT_SESSION'], ['ACTIVE', 'CURRENT_SESSION'], ['ACTIVE', 'MATCHED_ANCHOR'],
    ['ACTIVE', 'METADATA_REQUIRED'], ['UNKNOWN', 'UNKNOWN'],
  ])('accepts only literal status strings for %s/%s', (scopeStatus, proofStatus) => {
    const id = 'fixture_device';
    const input = ownBootstrapStatusRequest({ contract: BOOTSTRAP_STATUS_CONTRACT, peer: request.peer, requestId: token(6) });
    const parse = (scope: unknown, proof: unknown) => parseBootstrapStatus({
      status: 200, data: { ...input, logicalDeviceId: id, scopeStatus: scope, proofStatus: proof },
    }, id, input);
    expect(parse(scopeStatus, proofStatus)).toEqual({ scopeStatus, proofStatus });
    expect(() => parse([scopeStatus], proofStatus)).toThrow('TASK_BOOTSTRAP_STATUS_INVALID');
    expect(() => parse(scopeStatus, [proofStatus])).toThrow('TASK_BOOTSTRAP_STATUS_INVALID');
    expect(() => parse([scopeStatus], [proofStatus])).toThrow('TASK_BOOTSTRAP_STATUS_INVALID');
  });
  it.each([
    ['NEEDS_REBIND', 'MATCHED_ANCHOR'], ['NEEDS_REBIND', 'METADATA_REQUIRED'], ['NEEDS_REBIND', 'UNKNOWN'],
    ['UNKNOWN', 'CURRENT_SESSION'], ['REBIND', 'CURRENT_SESSION'],
  ])('rejects unsupported authority prompts %s/%s', (scopeStatus, proofStatus) => {
    const id = 'fixture_device';
    const input = ownBootstrapStatusRequest({ contract: BOOTSTRAP_STATUS_CONTRACT, peer: request.peer, requestId: token(6) });
    expect(() => parseBootstrapStatus({
      status: 200, data: { ...input, logicalDeviceId: id, scopeStatus, proofStatus },
    }, id, input)).toThrow('TASK_BOOTSTRAP_STATUS_INVALID');
  });
});

describe('HTTP Admin BLE task digest conflicts', () => {
  it.each([404, 405, 501])('does not offer to initialize when the authorization endpoint returns %i', async status => {
    const code = 'ADMIN_BLE_DIGEST_ACTIVE_SCOPE_REQUIRED';
    for (const failure of [gateway(code, status), raw(envelope(code), status)]) {
      await checkFailure(failure, 'TASK_BLE_AUTH_SERVICE_UNAVAILABLE');
      const post = vi.fn(() => throwError(() => failure));
      const service = new HttpAdminTaskBootstrapStatus({ post } as unknown as HttpClient);
      await expect(service.request('fixture_device', {
        contract: BOOTSTRAP_STATUS_CONTRACT, peer: request.peer, requestId: token(6),
      }, new AbortController().signal, taskOperationDeadline()))
        .rejects.toMatchObject({ message: 'TASK_BLE_AUTH_SERVICE_UNAVAILABLE' });
      expect(post).toHaveBeenCalledOnce();
    }
  });

  it('recognizes only the correct endpoint rate code on a 429 and never replays the request', async () => {
    const statusCode = 'BOOTSTRAP_STATUS_RATE', digestCode = 'ADMIN_BLE_DIGEST_RATE_LIMITED';
    const limited = (errorCode: string) => ({ status: 429, errorCode, data: null });
    const checkStatus = async (failure: unknown, expected = 'TASK_BOOTSTRAP_STATUS_UNAVAILABLE') => {
      const delivery = vi.fn(() => failure);
      const post = vi.fn((_url: string, _body: unknown, _options: { context: HttpContext }) => throwError(delivery));
      const service = new HttpAdminTaskBootstrapStatus({ post } as unknown as HttpClient);
      await expect(service.request('fixture_device', {
        contract: BOOTSTRAP_STATUS_CONTRACT, peer: request.peer, requestId: token(6),
      }, new AbortController().signal, taskOperationDeadline())).rejects.toMatchObject({ message: expected });
      expect(post).toHaveBeenCalledOnce();
      expect(delivery).toHaveBeenCalledOnce();
      expect(post.mock.calls[0][2].context.get(GATEWAY_NO_AUTH_REPLAY)).toBe(true);
    };
    for (const failure of [gateway(statusCode, 429), raw(limited(statusCode), 429)]) {
      await checkStatus(failure, 'TASK_BOOTSTRAP_RATE_LIMITED');
      await checkFailure(failure);
    }
    for (const failure of [gateway(digestCode, 429), raw(limited(digestCode), 429)]) {
      await checkFailure(failure, 'TASK_BLE_RATE_LIMITED');
      await checkStatus(failure);
    }
    for (const code of [statusCode, digestCode, 'ADMIN_BLE_DIGEST_JOURNAL_CAPACITY']) {
      for (const failure of [gateway(code, 409), gateway(code, 429, {}), raw(envelope(code), 429),
        raw(limited(code), 503), raw({ ...limited(code), extra: 'private' }, 429)]) {
        await checkFailure(failure);
        await checkStatus(failure);
      }
    }
    await checkFailure(gateway('ADMIN_BLE_DIGEST_JOURNAL_CAPACITY', 429));
    await checkFailure(raw(limited('ADMIN_BLE_DIGEST_JOURNAL_CAPACITY'), 429));
  });

  it('keeps network failures, unauthorized requests and status lookalikes distinct from an unsupported endpoint', async () => {
    for (const failure of [raw({}, 0), gateway('FORBIDDEN', 403), { httpStatus: 404 }, raw({}, 500)]) {
      await checkFailure(failure);
      const post = vi.fn(() => throwError(() => failure));
      const service = new HttpAdminTaskBootstrapStatus({ post } as unknown as HttpClient);
      await expect(service.request('fixture_device', {
        contract: BOOTSTRAP_STATUS_CONTRACT, peer: request.peer, requestId: token(6),
      }, new AbortController().signal, taskOperationDeadline()))
        .rejects.toMatchObject({ message: 'TASK_BOOTSTRAP_STATUS_UNAVAILABLE' });
      expect(post).toHaveBeenCalledOnce();
    }
  });

  it('expires a pending control receipt verification without posting after the digest returns', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] });
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const bytes = (n: number, value: number) => new Uint8Array(n).fill(value);
    const digest = vi.spyOn(BleDirectCrypto.prototype, 'sha256').mockImplementation(async () => {
      await hold;
      return bytes(32, 7);
    });
    try {
      const deviceProof = a([u(1), b(bytes(16, 5)), b(bytes(16, 6)), b(bytes(32, 7)), b(bytes(16, 8)),
        b(bytes(16, 4)), b(bytes(32, 9))]);
      const controlReceipt = a([u(1), u(2), u(0), b(bytes(16, 5)), u(0), u(0), Uint8Array.of(0xf6), b(bytes(32, 1))]);
      const complete: DigestRequest = { contract: ADMIN_TASK_DIGEST_CONTRACT, action: 'complete', operationClass: 1,
        attemptId: '11111111-1111-4111-8111-111111111111', peer: request.peer, deviceProof: base64UrlEncode(deviceProof),
        controlReceipt: base64UrlEncode(controlReceipt) };
      const post = vi.fn(), issuer = new HttpAdminTaskDigestIssuer({ post } as unknown as HttpClient);
      const failed = vi.fn();
      const task = issuer.request('fixture_device', complete, new AbortController().signal,
        taskOperationDeadline(performance.now() + 90)).catch(failed);
      await vi.advanceTimersByTimeAsync(89);
      expect(digest).toHaveBeenCalledOnce();
      expect(failed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(failed).toHaveBeenCalledWith(expect.objectContaining({ message: 'TASK_DEADLINE_EXPIRED' }));
      release();
      await task;
      await vi.advanceTimersByTimeAsync(50);
      expect(post).not.toHaveBeenCalled();
      expect(failed).toHaveBeenCalledOnce();
    } finally {
      release();
      digest.mockRestore();
      vi.useRealTimers();
    }
  });

  const codes = [
    ['ADMIN_BLE_DIGEST_ACTIVE_SCOPE_REQUIRED', 'TASK_SCOPE_REQUIRED'],
    ['ADMIN_BLE_DIGEST_REQUEST_CONFLICT', 'TASK_REQUEST_CONFLICT'],
    ['ADMIN_BLE_DIGEST_AUTHORITY_CHANGED', 'TASK_BLE_AUTHORITY_CHANGED'],
    ['ADMIN_BLE_DIGEST_IN_FLIGHT', 'TASK_IN_FLIGHT'],
  ] as const;

  it.each(codes)('recognizes exact 409 %s without retrying', async (code, expected) => {
    await checkFailure(gateway(code), expected);
    await checkFailure(raw(envelope(code)), expected);
  });

  it.each(codes)('keeps wrong statuses, non-null data and lookalikes of %s private', async code => {
    const body = envelope(code);
    for (const failure of [
      gateway(code, 503), gateway(code, 409, {}), { code, httpStatus: 409, data: null },
      raw(body, 403), raw({ ...body, status: 503 }), raw({ ...body, data: {} }),
      raw({ ...body, message: 'private server detail' }), raw({ status: 409, errorCode: code }),
      { status: 409, error: body }, raw(Object.assign(Object.create({ extra: true }), body)),
    ]) await checkFailure(failure);
  });

  it('never inspects accessor values or exposes unrecognized server failures', async () => {
    const code = 'ADMIN_BLE_DIGEST_ACTIVE_SCOPE_REQUIRED';
    const getter = vi.fn(() => code);
    await checkFailure(Object.defineProperty(gateway(code), 'code', { get: getter }));
    await checkFailure(raw(Object.defineProperty(envelope(code), 'errorCode', { get: getter })));
    const status = vi.fn(() => 409);
    await checkFailure(Object.defineProperty(raw(envelope(code)), 'status', { get: status }));
    expect(getter).not.toHaveBeenCalled(); expect(status).not.toHaveBeenCalled();
    for (const unknown of ['REGISTRATION_TASK_SCOPE_CONFLICT', 'ADMIN_BLE_DIGEST_UNKNOWN', 'TASK_SCOPE_REQUIRED']) {
      await checkFailure(gateway(unknown));
      await checkFailure(raw(envelope(unknown)));
    }
  });
});
