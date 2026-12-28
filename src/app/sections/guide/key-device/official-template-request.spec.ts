import { API } from '../../../configs/api.config';
import { setServiceRegion } from '../../../configs/service-region.config';
import type { DataService } from '../../../core/services/data.service';
import { requestTemplateKey, takeTemplateKeyRequest, templateSession } from './official-template-request';

describe('official template key handoff', () => {
  const zipson = '{¨dashboard¨|{¨type¨¨tex¨¨t0¨¨温度¨}÷}';
  const authority = API.BASE_URL;
  const mutableApi = API as { BASE_URL: string };
  let savedRegion: string | null;

  function setup() {
    const state = {
      auth: { uuid: 'owner', accessToken: 'fixture' } as { uuid: string; accessToken: string } | null,
      sessionEpoch: 4,
      isAuthCommitted: true,
    };
    return { state, data: state as unknown as DataService };
  }

  beforeEach(() => {
    savedRegion = localStorage.getItem('service-region');
    setServiceRegion('China');
  });

  afterEach(() => {
    mutableApi.BASE_URL = authority;
    if (savedRegion === null) localStorage.removeItem('service-region');
    else localStorage.setItem('service-region', savedRegion);
  });

  it('carries the exact public layout only behind the original opaque object and consumes it once', () => {
    const { data } = setup();
    const info = requestTemplateKey(data, '温度站', zipson);
    expect(Object.isFrozen(info)).toBe(true);
    expect(Object.keys(info)).toEqual([]);
    expect(JSON.stringify(info)).toBe('{}');

    const request = takeTemplateKeyRequest(info)!;
    expect(request.name).toBe('温度站');
    expect(request.zipson).toBe(zipson);
    expect(request.current(data)).toBe(true);
    expect(takeTemplateKeyRequest(info)).toBeUndefined();
  });

  it('rejects a cloned navigation state without consuming the original request', () => {
    const { data } = setup();
    const info = requestTemplateKey(data, '温度站', zipson);
    expect(takeTemplateKeyRequest({ ...info })).toBeUndefined();
    expect(takeTemplateKeyRequest(JSON.parse(JSON.stringify(info)))).toBeUndefined();
    expect(takeTemplateKeyRequest(info)?.current(data)).toBe(true);
    expect(takeTemplateKeyRequest(info)).toBeUndefined();
  });

  it.each([undefined, null, true, 1, 'template', {}, []].map(info => [info] as const))('rejects forged navigation info %j', info => {
    expect(takeTemplateKeyRequest(info)).toBeUndefined();
  });

  it('does not authorize another DataService instance with identical visible fields', () => {
    const { data } = setup();
    const other = setup();
    const request = takeTemplateKeyRequest(requestTemplateKey(data, '温度站', zipson))!;
    expect(request.current(other.data)).toBe(false);
    expect(request.current(data)).toBe(true);
  });

  it.each(['missing-account', 'missing-id', 'missing-token', 'uncommitted'] as const)(
    'does not issue a handoff for %s', reason => {
      const { state, data } = setup();
      if (reason === 'missing-account') state.auth = null;
      if (reason === 'missing-id') state.auth!.uuid = '';
      if (reason === 'missing-token') state.auth!.accessToken = '';
      if (reason === 'uncommitted') state.isAuthCommitted = false;
      expect(() => requestTemplateKey(data, '温度站', zipson)).toThrow('TEMPLATE_SESSION');
    },
  );

  it('invalidates a same-UUID login at the new epoch and keeps a new handoff independent', () => {
    const { state, data } = setup();
    const old = takeTemplateKeyRequest(requestTemplateKey(data, '温度站', zipson))!;
    state.sessionEpoch++;
    state.auth = { uuid: 'owner', accessToken: 'next-fixture' };
    expect(old.current(data)).toBe(false);
    const fresh = takeTemplateKeyRequest(requestTemplateKey(data, '温度站', zipson))!;
    expect(fresh.current(data)).toBe(true);
    expect(old.current(data)).toBe(false);
  });

  it('keeps the old request invalid after leaving and returning to the same account', () => {
    const { state, data } = setup();
    const request = takeTemplateKeyRequest(requestTemplateKey(data, '温度站', zipson))!;
    state.auth = null;
    state.sessionEpoch++;
    expect(request.current(data)).toBe(false);
    state.auth = { uuid: 'owner', accessToken: 'returned-fixture' };
    state.sessionEpoch++;
    expect(request.current(data)).toBe(false);
  });

  it.each(['region', 'authority', 'commit'] as const)(
    'does not revive an observed invalid %s handoff when the old value returns', reason => {
      const { state, data } = setup();
      const request = takeTemplateKeyRequest(requestTemplateKey(data, '温度站', zipson))!;
      if (reason === 'region') setServiceRegion('Global');
      if (reason === 'authority') mutableApi.BASE_URL = 'https://other.invalid';
      if (reason === 'commit') state.isAuthCommitted = false;
      expect(request.current(data)).toBe(false);

      setServiceRegion('China');
      mutableApi.BASE_URL = authority;
      state.isAuthCommitted = true;
      expect(request.current(data)).toBe(false);
      expect(takeTemplateKeyRequest(requestTemplateKey(data, '温度站', zipson))?.current(data)).toBe(true);
    },
  );

  it('uses the same non-revivable fence for a detail view without issuing a key', () => {
    const { state, data } = setup();
    const current = templateSession(data);
    expect(current()).toBe(true);
    state.isAuthCommitted = false;
    expect(current()).toBe(false);
    state.isAuthCommitted = true;
    expect(current()).toBe(false);
  });
});
