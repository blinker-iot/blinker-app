import { Subject } from 'rxjs';
import { DataService } from './data.service';
import { DeviceV2ShareInvitationService, openDirectedInvitation } from './device-v2-share-invitation.service';
import { openPastedInvitation } from './share-paste';

const previewFixture = {
  invitationId: 'invitation', logicalDeviceId: 'device-one', deviceName: 'Lamp', deviceType: 'diy',
  state: 'pending', role: 'viewer', commandEndpointKeys: null, expiresAt: 9999999999999, currentShare: null,
};

describe('one share invitation flow', () => {
  function fixture(loggedIn = true) {
    const data: any = { auth: loggedIn ? { uuid: 'reader' } : null, sessionEpoch: 1,
      isAuthCommitted: true, authDataChanged: new Subject<void>(), authCommitCompleted: new Subject<number>() };
    const api = { previewInvitation: vi.fn().mockResolvedValue(previewFixture), acceptInvitation: vi.fn(), declineInvitation: vi.fn() };
    const flow = new DeviceV2ShareInvitationService(data, api as any);
    const changeAccount = (id: string | null) => {
      data.auth = id ? { uuid: id } : null; data.sessionEpoch++; data.authDataChanged.next();
    };
    return { data, api, flow, changeAccount };
  }
  const tick = async () => { await Promise.resolve(); await Promise.resolve(); };
  const replacementCode = 'B'.repeat(42) + 'A';
  const replacementLink = 'diandeng://share/' + replacementCode;

  it('reserves a new native link after the old preview expires without consuming either invitation', async () => {
    const f = fixture(), original = 'diandeng://share/' + 'A'.repeat(43);
    const abandon = f.flow.preparePastedInvitation(original, 'native')!;
    f.api.previewInvitation.mockResolvedValueOnce({ ...previewFixture, expiresAt: Date.now() - 1 });
    await f.flow.refresh();
    expect(f.flow.preparePastedInvitation(replacementLink, 'home')).toBeUndefined();
    expect(f.flow.preparePastedInvitation(replacementLink, 'manual')).toBeUndefined();
    expect(f.flow.preparePastedInvitation(original, 'native')).toBeUndefined();
    expect(f.flow.preparePastedInvitation(replacementLink, 'native')).toBeTypeOf('function');
    abandon();
    expect(f.flow.code).toBe(replacementCode);
    expect(f.flow.state()).toEqual({ phase: 'empty' });
    expect(f.api.previewInvitation).toHaveBeenCalledOnce();
    await f.flow.refresh();
    expect(f.api.previewInvitation).toHaveBeenLastCalledWith(replacementCode);
    expect(f.flow.state().preview).toEqual(previewFixture);
    expect(f.api.acceptInvitation).not.toHaveBeenCalled();
    expect(f.api.declineInvitation).not.toHaveBeenCalled();
  });

  it.each(['EXPIRED', 'NOT_FOUND', 'CONSUMED'])('accepts a different native link after explicit %s', async reason => {
    const f = fixture();
    f.api.previewInvitation.mockRejectedValueOnce({ error: { errorCode: 'DEVICE_V2_SHARE_INVITATION_' + reason } });
    f.flow.stage('A'.repeat(43)); await tick();
    expect(f.flow.state().phase).toBe('error');
    expect(f.flow.preparePastedInvitation(replacementLink)).toBeUndefined();
    expect(f.flow.preparePastedInvitation(replacementLink, 'native')).toBeTypeOf('function');
    await f.flow.refresh();
    expect(f.api.previewInvitation).toHaveBeenLastCalledWith(replacementCode);
    expect(f.flow.state().phase).toBe('preview');
    expect(f.api.acceptInvitation).not.toHaveBeenCalled();
  });

  it.each(['DEVICE_V2_SHARE_OWNER_CANNOT_ACCEPT', 'DEVICE_V2_DEVICE_NOT_FOUND'])(
    'allows a different native link after a terminal preview error %s in the same session', async code => {
      const f = fixture(), original = 'diandeng://share/' + 'A'.repeat(43);
      const abandon = f.flow.preparePastedInvitation(original, 'native')!;
      f.api.previewInvitation.mockRejectedValueOnce({ code });
      await f.flow.refresh();
      expect(f.flow.state().phase).toBe('error');
      expect(f.flow.preparePastedInvitation(original, 'native')).toBeUndefined();
      expect(f.flow.preparePastedInvitation(replacementLink, 'home')).toBeUndefined();
      expect(f.flow.preparePastedInvitation(replacementLink, 'manual')).toBeUndefined();
      expect(f.flow.preparePastedInvitation(replacementLink, 'native')).toBeTypeOf('function');
      abandon();
      await f.flow.refresh();
      expect(f.api.previewInvitation).toHaveBeenCalledTimes(2);
      expect(f.api.previewInvitation).toHaveBeenLastCalledWith(replacementCode);
      expect(f.flow.state().phase).toBe('preview');
      expect(f.api.acceptInvitation).not.toHaveBeenCalled();
      expect(f.api.declineInvitation).not.toHaveBeenCalled();
      f.changeAccount('other');
      expect(f.flow.hasPending).toBe(false);
    },
  );

  it.each(['accept', 'decline'] as const)('keeps the original invitation for recheck when %s fails after preview', async action => {
    const f = fixture(), id = 'A'.repeat(22);
    f.api.previewInvitation.mockResolvedValue({ ...previewFixture, invitationId: id, targeted: true });
    f.flow.stageDirected(id); await tick();
    const decision = action === 'accept' ? f.api.acceptInvitation : f.api.declineInvitation;
    decision.mockRejectedValueOnce({ code: 'DEVICE_V2_DEVICE_NOT_FOUND' });
    await f.flow[action]();
    expect(f.flow.state().phase).toBe('error');
    expect(f.flow.preparePastedInvitation(replacementLink, 'native')).toBeUndefined();
    await f.flow.refresh();
    expect(f.api.previewInvitation).toHaveBeenCalledTimes(2);
    expect(f.api.previewInvitation).toHaveBeenLastCalledWith({ invitationId: id });
    expect(decision).toHaveBeenCalledOnce();
  });

  it('protects an outstanding preview, a retryable error and a valid preview from another native link', async () => {
    const f = fixture(), code = 'A'.repeat(43);
    f.api.previewInvitation.mockRejectedValueOnce(new Error('offline'));
    f.flow.stage(code);
    expect(f.flow.state().phase).toBe('loading');
    expect(f.flow.preparePastedInvitation(replacementLink, 'native')).toBeUndefined();
    await tick();
    expect(f.flow.state().phase).toBe('error');
    expect(f.flow.preparePastedInvitation(replacementLink, 'native')).toBeUndefined();
    await f.flow.refresh();
    expect(f.api.previewInvitation).toHaveBeenCalledTimes(2);
    expect(f.api.previewInvitation).toHaveBeenLastCalledWith(code);
    expect(f.flow.state().phase).toBe('preview');
    expect(f.flow.preparePastedInvitation(replacementLink, 'native')).toBeUndefined();
    expect(f.flow.code).toBe(code);
  });

  it.each(['expired', 'cancelled', 'owner', 'missing-device'])('does not replace a stale %s invitation during a session change', async kind => {
    const f = fixture(), code = 'A'.repeat(43);
    if (kind === 'expired') f.api.previewInvitation.mockResolvedValueOnce({ ...previewFixture, expiresAt: 1 });
    else if (kind === 'owner') f.api.previewInvitation.mockRejectedValueOnce({ code: 'DEVICE_V2_SHARE_OWNER_CANNOT_ACCEPT' });
    else if (kind === 'missing-device') f.api.previewInvitation.mockRejectedValueOnce({ code: 'DEVICE_V2_DEVICE_NOT_FOUND' });
    else f.api.previewInvitation.mockRejectedValueOnce({ code: 'DEVICE_V2_SHARE_INVITATION_EXPIRED' });
    f.flow.stage(code); await tick();
    f.data.isAuthCommitted = false;
    expect(f.flow.preparePastedInvitation(replacementLink, 'native')).toBeUndefined();
    f.data.sessionEpoch++;
    f.data.isAuthCommitted = true;
    expect(f.flow.preparePastedInvitation(replacementLink, 'native')).toBeUndefined();
    expect(f.flow.code).toBe(code);
    f.data.authDataChanged.next();
    expect(f.flow.hasPending).toBe(false);
    expect(f.api.previewInvitation).toHaveBeenCalledOnce();
  });

  it.each(['active', 'revoked'])('never posts another acceptance for a previously accepted %s share', async state => {
    const f = fixture();
    f.api.previewInvitation.mockResolvedValueOnce({ ...previewFixture, state: 'accepted', expiresAt: 1, currentShare: { state } });
    f.flow.stage('A'.repeat(43)); await tick();
    const view = f.flow.state();
    await f.flow.accept();
    expect(f.api.acceptInvitation).not.toHaveBeenCalled();
    expect(f.flow.state()).toBe(view);
    const next = f.flow.preparePastedInvitation(replacementLink, 'native');
    if (state === 'active') expect(next).toBeUndefined();
    else expect(next).toBeTypeOf('function');
  });

  it('drops a pending response after another login by the same account', async () => {
    const f = fixture();
    f.flow.stage('A'.repeat(43)); await tick();
    let finish!: (value: unknown) => void;
    f.api.acceptInvitation.mockReturnValue(new Promise(done => { finish = done; }));
    const first = f.flow.accept();
    f.changeAccount('reader');
    finish({ logicalDeviceId: 'device-one', share: { state: 'active' } });
    await first;
    expect(f.flow.hasPending).toBe(false);
    expect(f.flow.state().phase).toBe('empty');
    expect(f.api.previewInvitation).toHaveBeenCalledOnce();
  });

  async function directedPreview() {
    const data = new DataService();
    const write = vi.spyOn(data as any, 'persistAuthData').mockResolvedValue(undefined);
    const pair = (n: number) => ({ accessToken: 'test-a-' + n, refreshToken: 'test-r-' + n, tokenType: 'Bearer' });
    data.auth = { ...pair(1), uuid: 'reader' };
    const id = 'A'.repeat(22);
    const api = { previewInvitation: vi.fn().mockResolvedValue({ ...previewFixture, invitationId: id, targeted: true }),
      acceptInvitation: vi.fn(), declineInvitation: vi.fn() };
    const flow = new DeviceV2ShareInvitationService(data, api as any);
    flow.stageDirected(id); await tick();
    return { data, write, pair, id, api, flow };
  }

  it.each([
    { action: 'accept', commit: true }, { action: 'accept', commit: false },
    { action: 'decline', commit: true }, { action: 'decline', commit: false },
  ] as const)('requires a new $action click after a pending token write (commit=$commit)', async ({ action, commit }) => {
    const { data, write, pair, id, api, flow } = await directedPreview();
    expect(flow.state().phase).toBe('preview');
    let finish!: () => void;
    write.mockImplementationOnce(() => new Promise<void>((resolve, reject) => {
      finish = () => commit ? resolve() : reject(new Error('storage'));
    }));
    const rotating = data.replaceAuthData(pair(1), pair(2));
    expect(data.isAuthCommitted).toBe(false);
    await flow[action]();
    await flow[action]();
    expect(flow.state().phase).toBe('loading');
    expect(flow.hasPending).toBe(true);
    expect(api.previewInvitation).toHaveBeenCalledOnce();
    expect(api.acceptInvitation).not.toHaveBeenCalled();
    expect(api.declineInvitation).not.toHaveBeenCalled();

    finish();
    if (commit) await expect(rotating).resolves.toBe(true);
    else await expect(rotating).rejects.toThrow('storage');
    await tick();
    expect(data.isAuthCommitted).toBe(true);
    expect(api.previewInvitation).toHaveBeenCalledTimes(2);
    expect(api.previewInvitation).toHaveBeenLastCalledWith({ invitationId: id });
    expect(flow.state().phase).toBe('preview');
    expect(api.acceptInvitation).not.toHaveBeenCalled();
    expect(api.declineInvitation).not.toHaveBeenCalled();

    api.acceptInvitation.mockResolvedValue({ logicalDeviceId: 'device-one', share: { state: 'active' } });
    api.declineInvitation.mockResolvedValue({ state: 'declined' });
    await flow[action]();
    expect(api.acceptInvitation).toHaveBeenCalledTimes(action === 'accept' ? 1 : 0);
    expect(api.declineInvitation).toHaveBeenCalledTimes(action === 'decline' ? 1 : 0);
    expect(flow.state().phase).toBe(action === 'accept' ? 'accepted' : 'declined');
    expect(flow.hasPending).toBe(false);
  });

  it.each(['accept', 'decline'] as const)('retains one in-flight %s and its result through in-session renewals', async action => {
    const { data, pair, api, flow } = await directedPreview();
    let finish!: (value: unknown) => void;
    const call = action === 'accept' ? api.acceptInvitation : api.declineInvitation;
    call.mockReturnValue(new Promise(done => { finish = done; }));
    const task = flow[action]();
    await expect(data.replaceAuthData(pair(1), pair(2))).resolves.toBe(true);
    await tick();
    expect(api.previewInvitation).toHaveBeenCalledOnce();
    expect(flow.state().phase).toBe(action === 'accept' ? 'accepting' : 'declining');
    await flow.accept(); await flow.decline();
    expect(call).toHaveBeenCalledOnce();
    expect(action === 'accept' ? api.declineInvitation : api.acceptInvitation).not.toHaveBeenCalled();
    finish(action === 'accept' ? { logicalDeviceId: 'device-one', share: { state: 'active' } } : { state: 'declined' });
    await task;
    const settled = flow.state();
    expect(settled.phase).toBe(action === 'accept' ? 'accepted' : 'declined');
    expect(flow.hasPending).toBe(false);
    await expect(data.replaceAuthData(pair(2), pair(3))).resolves.toBe(true);
    expect(flow.state()).toBe(settled);
    data.auth = { ...pair(4), uuid: 'reader' };
    expect(flow.state().phase).toBe('empty');
  });

  it('pasting previews only; acceptance requires explicit confirmation and drops the proof', async () => {
    const f = fixture();
    expect(f.flow.stage('diandeng://share/' + 'A'.repeat(43))).toBe(true); await tick();
    expect(f.api.acceptInvitation).not.toHaveBeenCalled(); expect(f.flow.state().phase).toBe('preview');
    f.api.acceptInvitation.mockResolvedValue({ logicalDeviceId: 'device-one', share: { state: 'active' }, realtimeRefreshPending: true });
    await f.flow.accept();
    expect(f.flow.state()).toMatchObject({ phase: 'accepted', result: { realtimeRefreshPending: true } });
    expect(f.flow.hasPending).toBe(false);
    await f.flow.accept(); expect(f.api.acceptInvitation).toHaveBeenCalledOnce();
  });
  it('allows anonymous manual input only, and never previews for an uncommitted replacement account', async () => {
    const f = fixture(false), code = 'A'.repeat(43);
    expect(f.flow.preparePastedInvitation(code)).toBeUndefined();
    expect(f.flow.preparePastedInvitation(code, 'manual')).toBeTypeOf('function');
    await f.flow.refresh();
    expect(f.flow.state().phase).toBe('login');
    expect(f.api.previewInvitation).not.toHaveBeenCalled();
    f.data.isAuthCommitted = false;
    f.changeAccount('reader'); await tick();
    await f.flow.refresh();
    expect(f.flow.hasPending).toBe(true);
    expect(f.api.previewInvitation).not.toHaveBeenCalled();
    f.data.isAuthCommitted = true;
    await f.flow.refresh();
    expect(f.api.previewInvitation).toHaveBeenCalledExactlyOnceWith(code);
    expect(f.flow.state().phase).toBe('preview');
    expect(f.api.acceptInvitation).not.toHaveBeenCalled();
    f.changeAccount('another');
    expect(f.flow.hasPending).toBe(false);
    f.data.isAuthCommitted = false;
    expect(f.flow.preparePastedInvitation(code, 'manual')).toBeUndefined();
    expect(f.api.previewInvitation).toHaveBeenCalledOnce();
  });
  it.each(['commit', 'clear', 'rollback', 'switch'] as const)('defers a returning preview until login settles: %s', async outcome => {
    const f = fixture(false), code = 'A'.repeat(43);
    f.flow.preparePastedInvitation(code, 'manual');
    f.data.isAuthCommitted = false;
    f.changeAccount('reader');
    const epoch = f.data.sessionEpoch;
    await f.flow.refresh();
    await f.flow.refresh();
    expect(f.api.previewInvitation).not.toHaveBeenCalled();
    if (outcome === 'clear') f.flow.clear();
    if (outcome === 'rollback') f.changeAccount(null);
    if (outcome === 'switch') f.changeAccount('other');
    f.data.isAuthCommitted = true;
    f.data.authCommitCompleted.next(epoch - 1);
    expect(f.api.previewInvitation).not.toHaveBeenCalled();
    f.data.authCommitCompleted.next(epoch);
    f.data.authCommitCompleted.next(f.data.sessionEpoch);
    await tick();
    expect(f.api.previewInvitation).toHaveBeenCalledTimes(outcome === 'commit' ? 1 : 0);
    expect(f.flow.state().phase).toBe(outcome === 'commit' ? 'preview' : 'empty');
    expect(f.api.acceptInvitation).not.toHaveBeenCalled();
    expect(f.api.declineInvitation).not.toHaveBeenCalled();
  });

  it('previews a returning invitation only once after DataService saves the login', async () => {
    const data = new DataService();
    let save!: () => void;
    vi.spyOn(data as any, 'persistAuthData').mockReturnValue(new Promise<void>(resolve => { save = resolve; }));
    const api = { previewInvitation: vi.fn().mockResolvedValue(previewFixture) };
    const flow = new DeviceV2ShareInvitationService(data, api as any);
    flow.preparePastedInvitation(replacementLink, 'native');
    await flow.refresh();
    const login = data.setAuthData({
      accessToken: 'test-a', refreshToken: 'test-r', tokenType: 'Bearer', uuid: 'reader'
    });
    await flow.refresh();
    expect(flow.state().phase).toBe('loading');
    expect(api.previewInvitation).not.toHaveBeenCalled();
    save();
    await expect(login).resolves.toBe(true);
    await tick();
    expect(api.previewInvitation).toHaveBeenCalledExactlyOnceWith(replacementCode);
    expect(flow.state().phase).toBe('preview');
  });

  it.each([true, false])('waits for a token write or its rollback before previewing a code route (commit=%s)', async commit => {
    const data = new DataService();
    const pair = (n: number) => ({ accessToken: 'test-a-' + n, refreshToken: 'test-r-' + n, tokenType: 'Bearer' });
    const write = vi.spyOn(data as any, 'persistAuthData').mockResolvedValue(undefined);
    data.auth = { ...pair(1), uuid: 'reader' };
    const api = { previewInvitation: vi.fn().mockResolvedValue(previewFixture) };
    const flow = new DeviceV2ShareInvitationService(data, api as any);
    let finish!: () => void;
    write.mockImplementationOnce(() => new Promise<void>((resolve, reject) => {
      finish = () => commit ? resolve() : reject(new Error('storage'));
    }));
    const rotating = data.replaceAuthData(pair(1), pair(2));
    expect(data.isAuthCommitted).toBe(false);
    flow.stage('A'.repeat(43));
    flow.stage(replacementCode);
    await flow.refresh();
    expect(api.previewInvitation).not.toHaveBeenCalled();
    finish();
    if (commit) await expect(rotating).resolves.toBe(true);
    else await expect(rotating).rejects.toThrow('storage');
    await tick();
    expect(api.previewInvitation).toHaveBeenCalledExactlyOnceWith(replacementCode);
    expect(flow.state().phase).toBe('preview');
  });

  it('preserves anonymous input across login without auto-accept and clears on logout/switch', async () => {
    const f = fixture(false); f.flow.stage('A'.repeat(43));
    expect(f.flow.state().phase).toBe('login'); expect(f.api.previewInvitation).not.toHaveBeenCalled();
    f.changeAccount('reader'); expect(f.flow.hasPending).toBe(true);
    await f.flow.refresh(); expect(f.flow.state().phase).toBe('preview');
    expect(f.api.acceptInvitation).not.toHaveBeenCalled();
    f.changeAccount('other'); expect(f.flow.hasPending).toBe(false); expect(f.flow.state().phase).toBe('empty');
    f.flow.stage('A'.repeat(43)); f.changeAccount(null); await tick();
    expect(f.flow.state().phase).toBe('empty');
  });

  it('releases a cancelled home paste during preview without disturbing a later visit to the same code', async () => {
    const f = fixture(), code = 'A'.repeat(43);
    let finish!: (value: unknown) => void;
    f.api.previewInvitation.mockReturnValueOnce(new Promise(done => { finish = done; }));
    const navigateForward = vi.fn(async () => { void f.flow.refresh(); return false; });
    expect(await openPastedInvitation(f.flow, { navigateForward }, code, 'home')).toBe(false);
    expect(f.flow.hasPending).toBe(false);
    expect(f.flow.preparePastedInvitation(code, 'manual')).toBeTypeOf('function');
    finish(previewFixture);
    await tick();
    expect(f.flow.code).toBe(code);
    expect(f.flow.state().phase).toBe('empty');
    expect(f.api.acceptInvitation).not.toHaveBeenCalled();
  });

  it('releases a manual paste when navigation rejects after preview completion', async () => {
    const f = fixture(), code = 'A'.repeat(43);
    const navigateForward = vi.fn(async () => {
      await f.flow.refresh();
      expect(f.flow.state().phase).toBe('preview');
      throw new Error('navigation rejected');
    });
    await expect(openPastedInvitation(f.flow, { navigateForward }, code, 'manual')).rejects.toThrow('navigation rejected');
    expect(f.flow.hasPending).toBe(false);
    expect(f.flow.state().phase).toBe('empty');
    expect(f.flow.prepareDirectedInvitation('A'.repeat(22))).toBeTypeOf('function');
  });

  it('drops only the failed native visit after refresh, even when the link is reopened', async () => {
    const f = fixture(), link = 'diandeng://share/' + 'A'.repeat(43);
    const cancel = f.flow.preparePastedInvitation(link, 'native')!;
    f.api.previewInvitation.mockRejectedValueOnce(new Error('network'));
    await f.flow.refresh();
    expect(f.flow.state().phase).toBe('error');
    cancel();
    expect(f.flow.hasPending).toBe(false);
    expect(f.flow.preparePastedInvitation(link, 'native')).toBeTypeOf('function');
    await f.flow.refresh();
    cancel();
    expect(f.flow.state().phase).toBe('preview');
    expect(f.api.acceptInvitation).not.toHaveBeenCalled();
  });

  it.each(['accept', 'decline'] as const)('does not cancel an explicit %s when the navigation fails late', async action => {
    const f = fixture();
    f.api.previewInvitation.mockResolvedValue({ ...previewFixture, targeted: true });
    const cancel = action === 'accept' ? f.flow.preparePastedInvitation('A'.repeat(43), 'home')!
      : f.flow.prepareDirectedInvitation('A'.repeat(22))!;
    await f.flow.refresh();
    let finish!: (result: unknown) => void;
    const call = action === 'accept' ? f.api.acceptInvitation : f.api.declineInvitation;
    call.mockReturnValue(new Promise(done => { finish = done; }));
    const task = f.flow[action]();
    cancel();
    expect(f.flow.state().phase).toBe(action === 'accept' ? 'accepting' : 'declining');
    expect(f.flow.preparePastedInvitation('A'.repeat(43))).toBeUndefined();
    expect(f.flow.preparePastedInvitation(replacementLink, 'native')).toBeUndefined();
    finish(action === 'accept' ? { logicalDeviceId: 'device-one', share: { state: 'active' } } : { state: 'declined' });
    await task;
    expect(f.flow.state().phase).toBe(action === 'accept' ? 'accepted' : 'declined');
    expect(call).toHaveBeenCalledOnce();
    expect(f.flow.hasPending).toBe(false);
  });

  it.each(['cancel', 'reject', 'throw'])('releases a directed invitation on navigation %s before preview', async mode => {
    const f = fixture(), id = 'A'.repeat(22);
    const navigate = () => {
      if (mode === 'throw') throw new Error('route unavailable');
      return mode === 'reject' ? Promise.reject(new Error('route unavailable')) : Promise.resolve(false);
    };
    expect(await openDirectedInvitation(f.flow, id, navigate)).toBe('cancelled');
    expect(f.flow.hasPending).toBe(false);
    expect(f.api.previewInvitation).not.toHaveBeenCalled();
    expect(f.flow.preparePastedInvitation('A'.repeat(43), 'manual')).toBeTypeOf('function');
    f.flow.clear();
    expect(f.flow.preparePastedInvitation('diandeng://share/' + 'A'.repeat(43), 'native')).toBeTypeOf('function');
    expect(f.api.acceptInvitation).not.toHaveBeenCalled();
    expect(f.api.declineInvitation).not.toHaveBeenCalled();
  });

  it('reserves once for a committed recipient and waits for the arrival preview', async () => {
    const f = fixture(false), id = 'A'.repeat(22), navigate = vi.fn().mockResolvedValue(true);
    expect(await openDirectedInvitation(f.flow, id, navigate)).toBe('blocked');
    f.data.isAuthCommitted = false;
    f.changeAccount('reader');
    expect(await openDirectedInvitation(f.flow, id, navigate)).toBe('blocked');
    f.data.isAuthCommitted = true;
    expect(await openDirectedInvitation(f.flow, 'invalid', navigate)).toBe('blocked');
    expect(await openDirectedInvitation(f.flow, id, navigate)).toBe('opened');
    expect(await openDirectedInvitation(f.flow, id, navigate)).toBe('blocked');
    expect(await openDirectedInvitation(f.flow, 'B'.repeat(21) + 'A', navigate)).toBe('blocked');
    expect(navigate).toHaveBeenCalledOnce();
    expect(f.api.previewInvitation).not.toHaveBeenCalled();
    await f.flow.refresh();
    expect(f.api.previewInvitation).toHaveBeenCalledExactlyOnceWith({ invitationId: id });
    expect(f.api.acceptInvitation).not.toHaveBeenCalled();
    expect(f.api.declineInvitation).not.toHaveBeenCalled();
  });

  it('does not drop a later visit to the same ID after account replacement and a late cancellation', async () => {
    const f = fixture(), id = 'A'.repeat(22);
    let cancel!: (value: boolean) => void;
    const first = openDirectedInvitation(f.flow, id, () => new Promise<boolean>(done => { cancel = done; }));
    f.changeAccount('another');
    expect(f.flow.hasPending).toBe(false);
    expect(await openDirectedInvitation(f.flow, id, async () => true)).toBe('opened');
    cancel(false);
    expect(await first).toBe('cancelled');
    await f.flow.refresh();
    expect(f.api.previewInvitation).toHaveBeenCalledExactlyOnceWith({ invitationId: id });
    expect(f.flow.state().phase).toBe('preview');
    expect(f.api.acceptInvitation).not.toHaveBeenCalled();
  });

  it('retires a preview started on early page entry if navigation then fails', async () => {
    const f = fixture(), id = 'A'.repeat(22);
    let finish!: (value: unknown) => void;
    f.api.previewInvitation.mockReturnValue(new Promise(done => { finish = done; }));
    const outcome = await openDirectedInvitation(f.flow, id, async () => {
      void f.flow.refresh();
      return false;
    });
    expect(outcome).toBe('cancelled');
    expect(f.flow.hasPending).toBe(false);
    expect(f.flow.preparePastedInvitation('A'.repeat(43))).toBeTypeOf('function');
    finish(previewFixture);
    await tick();
    expect(f.flow.code).toBe('A'.repeat(43));
    expect(f.flow.state().phase).toBe('empty');
  });

  it('inbox and future notification IDs enter the same preview flow, never auto-accept', async () => {
    const f = fixture(false), id = 'A'.repeat(22);
    expect(f.flow.stageDirected('not-an-id')).toBe(false);
    expect(f.flow.stageDirected(id)).toBe(true); expect(f.flow.state().phase).toBe('login');
    f.changeAccount('reader'); await f.flow.refresh();
    expect(f.api.previewInvitation).toHaveBeenCalledWith({ invitationId: id });
    expect(f.api.acceptInvitation).not.toHaveBeenCalled();
    f.api.acceptInvitation.mockResolvedValue({ logicalDeviceId: 'device-one', share: { state: 'active' } });
    await f.flow.accept(); expect(f.api.acceptInvitation).toHaveBeenCalledWith({ invitationId: id });
    expect(f.flow.hasPending).toBe(false);
  });

  it('only a confirmed target preview can be declined; simultaneous accept/decline cannot both send', async () => {
    const f = fixture(), id = 'A'.repeat(22);
    f.flow.stage('A'.repeat(43)); await tick(); await f.flow.decline();
    expect(f.api.declineInvitation).not.toHaveBeenCalled();
    f.api.previewInvitation.mockResolvedValue({ ...previewFixture, invitationId: id, targeted: true });
    f.flow.stageDirected(id); await tick();
    let resolve!: (v: unknown) => void;
    f.api.declineInvitation.mockReturnValue(new Promise(done => { resolve = done; }));
    const task = f.flow.decline(); await f.flow.decline(); await f.flow.accept();
    expect(f.api.acceptInvitation).not.toHaveBeenCalled(); expect(f.api.declineInvitation).toHaveBeenCalledOnce();
    resolve({ state: 'declined' }); await task;
    expect(f.flow.state().phase).toBe('declined'); expect(f.flow.hasPending).toBe(false);
  });

  it.each(['preview', 'accept', 'decline'] as const)('never attributes a consumed account invitation to another account on %s', async action => {
    const f = fixture(), id = 'A'.repeat(22);
    const error = { code: 'DEVICE_V2_SHARE_INVITATION_CONSUMED' };
    f.api.previewInvitation.mockResolvedValue({ ...previewFixture, invitationId: id, targeted: true });
    if (action === 'preview') f.api.previewInvitation.mockRejectedValueOnce(error);
    if (action === 'accept') f.api.acceptInvitation.mockRejectedValueOnce(error);
    if (action === 'decline') f.api.declineInvitation.mockRejectedValueOnce({ error: { errorCode: error.code } });
    f.flow.stageDirected(id); await tick();
    if (action !== 'preview') await f.flow[action]();
    expect(f.flow.state()).toEqual({ phase: 'consumed' });
    expect(f.flow.hasPending).toBe(false);
    await f.flow.refresh();
    await f.flow.accept(); await f.flow.decline();
    expect(f.api.previewInvitation).toHaveBeenCalledOnce();
    expect(f.api.declineInvitation).toHaveBeenCalledTimes(action === 'decline' ? 1 : 0);
    expect(f.api.acceptInvitation).toHaveBeenCalledTimes(action === 'accept' ? 1 : 0);
  });

  it.each([
    ['DEVICE_V2_SHARE_INVITATION_CONSUMED', '邀请已被其他账号领取'],
    ['DEVICE_V2_SHARE_INVITATION_EXPIRED', '邀请已过期或已取消'],
    ['DEVICE_V2_SHARE_INVITATION_NOT_FOUND', '未找到有效邀请'],
    ['DEVICE_V2_SHARE_OWNER_CANNOT_ACCEPT', '自己的设备'],
    ['DEVICE_V2_DEVICE_NOT_FOUND', '设备或所有者当前不可用'],
    ['UNKNOWN', '暂时无法获取邀请'],
  ])('keeps link errors distinct for %s and never auto-accepts', async (code, message) => {
    const f = fixture();
    f.api.previewInvitation.mockRejectedValueOnce({ code });
    f.flow.stage('A'.repeat(43)); await tick();
    expect(f.flow.state().message).toContain(message);
    expect(f.api.acceptInvitation).not.toHaveBeenCalled();
    expect(f.api.declineInvitation).not.toHaveBeenCalled();
  });

  it('ignores late decline after account change and allows an explicit recheck after a failed decline', async () => {
    const f = fixture(), id = 'A'.repeat(22);
    f.api.previewInvitation.mockResolvedValue({ ...previewFixture, invitationId: id, targeted: true });
    f.flow.stageDirected(id); await tick();
    f.api.declineInvitation.mockRejectedValueOnce(new Error('offline'));
    await f.flow.decline(); expect(f.flow.state().phase).toBe('error'); expect(f.flow.hasPending).toBe(true);
    await f.flow.refresh();
    let resolve!: (v: unknown) => void;
    f.api.declineInvitation.mockReturnValue(new Promise(done => { resolve = done; }));
    const task = f.flow.decline(); f.changeAccount('other'); resolve({ state: 'declined' }); await task;
    expect(f.flow.state().phase).toBe('empty');
  });
  it('ignores late preview and accept responses after input/account changes', async () => {
    const f = fixture(); let resolve!: (v: unknown) => void;
    f.api.previewInvitation.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    f.flow.stage('A'.repeat(43)); f.flow.stage('B'.repeat(42) + 'A'); await tick();
    resolve({ ...previewFixture, deviceName: 'obsolete' }); await tick();
    expect(f.flow.state().preview?.deviceName).toBe('Lamp');
    f.api.acceptInvitation.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    const request = f.flow.accept(); f.changeAccount('other');
    resolve({ logicalDeviceId: 'device-one', share: { state: 'active' } }); await request;
    expect(f.flow.state().phase).toBe('empty');
  });
  it('coalesces repeated input and accept clicks while work is outstanding', async () => {
    const f = fixture(); f.flow.stage('A'.repeat(43)); f.flow.stage('A'.repeat(43)); await tick();
    expect(f.api.previewInvitation).toHaveBeenCalledOnce();
    let resolve!: (v: unknown) => void;
    f.api.acceptInvitation.mockReturnValue(new Promise(done => { resolve = done; }));
    const first = f.flow.accept(); await f.flow.accept();
    expect(f.api.acceptInvitation).toHaveBeenCalledOnce();
    resolve({ logicalDeviceId: 'device-one', share: { state: 'revoked' } }); await first;
    expect(f.flow.state().result?.share.state).toBe('revoked');
  });
  it('requires a new preview after acceptance failure, without losing the retry input', async () => {
    const f = fixture(); f.flow.stage('A'.repeat(43)); await tick();
    f.api.acceptInvitation.mockRejectedValue({ code: 'DEVICE_V2_ROUTE_NOT_READY' });
    await f.flow.accept(); expect(f.flow.state().message).toContain('准备中'); expect(f.flow.hasPending).toBe(true);
    await f.flow.accept(); expect(f.api.acceptInvitation).toHaveBeenCalledOnce();
    await f.flow.refresh(); expect(f.flow.state().phase).toBe('preview');
  });
  it('does not restore a revoked accepted share or accept a mismatched device response', async () => {
    const f = fixture(); f.api.previewInvitation.mockResolvedValueOnce({ ...previewFixture,
      state: 'accepted', currentShare: { state: 'revoked' } });
    f.flow.stage('A'.repeat(43)); await tick(); await f.flow.accept();
    expect(f.api.acceptInvitation).not.toHaveBeenCalled();
    f.flow.stage('A'.repeat(43)); await tick();
    f.api.acceptInvitation.mockResolvedValue({ logicalDeviceId: 'wrong', share: { state: 'active' } });
    await f.flow.accept(); expect(f.flow.state().phase).toBe('error');
  });
});
