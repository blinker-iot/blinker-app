import { HttpClient, HttpContext, HttpErrorResponse } from '@angular/common/http';
import { throwError } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import { GATEWAY_NO_AUTH_REPLAY, GATEWAY_PRESERVE_CONFLICT } from '../../injectable/server.interceptor';
import { GatewayHttpError } from '../../model/response.model';
import { base64UrlEncode } from '../base64url';
import { taskOperationDeadline } from '../tasks/task-carrier-context';
import { ADMIN_TASK_DIGEST_CONTRACT, type DigestRequest } from './admin-task-digest-contract';
import { HttpAdminTaskDigestIssuer } from './http-admin-task-digest-issuer';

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

describe('HTTP Admin BLE task digest conflicts', () => {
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
