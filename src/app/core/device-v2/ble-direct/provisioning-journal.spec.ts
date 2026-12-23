import { describe, expect, it, vi } from 'vitest';
import { ProvisioningJournal, provisioningKey } from './provisioning-journal';
import { eligibleAdmin, ProvisioningOperation } from './network-maintenance';

const key = provisioningKey({authority: 'server', accountId: 'admin'}, 'dev');
const control = new AbortController();
const noop = () => {};
const op: ProvisioningOperation = {target:'softap', id:new Uint8Array(16).fill(1), origin:new Uint8Array(32).fill(2)};

describe('network maintenance journal', () => {
  it('isolates the same id across users, servers and targets', () => {
    for (const [authority,accountId,id] of [['server','other','dev'], ['alt','admin','dev'], ['server','admin','dev2']]) {
      expect(provisioningKey({authority, accountId}, id)).not.toBe(key);
    }
    expect(key).not.toContain('admin');
  });
  it('cannot take a pending, rotating, read-only or locator-less recovered credential', () => {
    const valid = {state:'active' as const, logicalDeviceId:'dev', accessEpoch:1, credentialVersion:1,
      permissions:15, controllerId:op.id, controllerSecret:op.origin,deviceInstanceId:op.id};
    expect(eligibleAdmin(valid)).toBe(true);
    expect(eligibleAdmin({...valid,state:'pending'})).toBe(false);
    expect(eligibleAdmin({...valid,permissions:1})).toBe(false);
    expect(eligibleAdmin({...valid,source:'access-registration'})).toBe(false);
    expect(eligibleAdmin({...valid,source:'wifiprov'})).toBe(false);
    expect(eligibleAdmin({...valid,keyRotation:{} as never})).toBe(false);
  });
  it.each(['ready','rejected'] as const)('reconciles after restart only via a signed %s query', async outcome => {
    const journal = new ProvisioningJournal(noop);
    localStorage.removeItem(key);
    expect(await journal.execute(key,op.target,control.signal,noop,noop,async (_,prior,remember)=>{
      expect(prior).toBeUndefined();
      remember(op);
      throw Error('lost');
    })).toBe('unknown');
    const resumed = new ProvisioningJournal(noop);
    const different = vi.fn();
    expect(await resumed.execute(key,'ble',control.signal,noop,noop,different)).toBe('pending');
    expect(different).not.toHaveBeenCalled();
    for (const answer of ['unknown','pending',outcome] as const) {
      let observed: ProvisioningOperation | undefined;
      expect(await resumed.execute(key,undefined,control.signal,noop,noop,async (_,prior)=>{
        observed=prior; return answer;
      })).toBe(answer);
      expect(observed).toEqual(op);
      expect(resumed.pending(key)).toBe(answer!==outcome);
    }
  });
  it('keeps a damaged journal and blocks a new command', async () => {
    const journal = new ProvisioningJournal(noop);
    const send = vi.fn();
    localStorage.setItem(key,'invalid');
    try {
      expect(await journal.execute(key,undefined,control.signal,noop,noop,send)).toBe('unknown');
      expect(await journal.execute(key,'ble',control.signal,noop,noop,send)).toBe('pending');
      expect(send).not.toHaveBeenCalled();
    } finally { localStorage.removeItem(key); }
  });
  it.each(['abort','timeout'])('retires only the owning session and fences delayed work on %s', async reason => {
    const abort = new AbortController(), retire = vi.fn(), journal = new ProvisioningJournal(noop);
    let delayed!: () => void;
    vi.useFakeTimers();
    try {
      const stalled = journal.execute(key,'softap',abort.signal,noop,retire,async (window,_,remember)=>{
        delayed = () => { window.check(); remember(op); };
        return new Promise<never>(()=>{});
      });
      expect(await journal.execute(key,'ble',control.signal,noop,noop,vi.fn())).toBe('unavailable');
      if (reason==='abort') abort.abort(); else await vi.advanceTimersByTimeAsync(5001);
      expect(await stalled).toBe('unavailable');
      expect(retire).toHaveBeenCalledOnce();
      expect(delayed).toThrow();
      expect(journal.pending(key)).toBe(false);
    } finally { vi.useRealTimers(); }
  });
});
