import { Clipboard } from '@capacitor/clipboard';
import { environment } from 'src/environments/environment';
import { enteredShare, pastedShare, readPastedShare } from './share-paste';
import { DeviceSharePage } from '../../sections/device/device-share/device-share';
import { DeviceV2ShareInvitationService } from './device-v2-share-invitation.service';
import { TabDeviceComponent } from '../../home/components/tab-device/tab-device';
import { installLabScreenGuard } from '../../../compat/lab-screen-guard';
import { Subject } from 'rxjs';

vi.mock('@capacitor/clipboard', () => ({ Clipboard: { read: vi.fn() } }));
const code = 'A'.repeat(43);
const invitation = 'diandeng://share/' + code;
const consoleLink = 'diandeng://console/' + code;
const base = 'https://example.test/view';

function homePaste() {
  return {
    isTrusted: true, preventDefault: vi.fn(), clipboardData: { getData: vi.fn((_type: string) => invitation) },
    composedPath: () => [document.body, document],
  };
}

function fixture() {
  const data = { sessionEpoch: 1, auth: { uuid: 'owner' }, isAuthCommitted: true, authDataChanged: new Subject<void>() };
  const api = { previewInvitation: vi.fn().mockResolvedValue({ state: 'pending' }), acceptInvitation: vi.fn() };
  const flow = new DeviceV2ShareInvitationService(data as never, api as never);
  const forward = vi.fn().mockResolvedValue(true);
  const component = Object.assign(Object.create(TabDeviceComponent.prototype), {
    injector: { get: () => flow }, homeVisible: { value: true }, visibility: { active: { value: true } },
    dataService: data, router: { url: '/home/device' }, cardEditor: { editing: () => false },
    inventoryVisit: 1, destroyRef: { destroyed: false }, navController: { navigateForward: forward },
    alerts: { create: vi.fn().mockResolvedValue({ present: vi.fn(), remove: vi.fn() }) },
  });
  return { data, api, flow, forward, component };
}

describe('home share paste', () => {
  beforeEach(() => { vi.mocked(Clipboard.read).mockReset(); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('recognizes an invitation, a read-only console, and only the configured web location', () => {
    expect(pastedShare(' ' + invitation + '\n', base)).toEqual({ kind: 'invitation', code });
    expect(pastedShare(consoleLink, '')).toEqual({ kind: 'console', token: code });
    expect(pastedShare(base + '/s/' + code, base)).toEqual({ kind: 'console', token: code });
    for (const value of [null, code, invitation + '?foo', 'text ' + invitation, consoleLink + '#user',
      base + '/s/' + code + '?x', 'https://example.test.invalid/view/s/' + code, 'A'.repeat(600), 'diandeng://console/']) {
      expect(pastedShare(value, base)).toBeNull();
    }
    expect(pastedShare(base + '/s/' + code, '')).toBeNull();
  });

  it('round-trips the actual owner copy formats without widening the home parser to bare codes', () => {
    const owner: DeviceSharePage = Object.assign(Object.create(DeviceSharePage.prototype), {
      host: { consoleWebBaseUrl: base }, viewLink: { state: 'active', expiresAt: null, token: code },
      displayedInvitation: { invitationCode: code, invitationId: 'test', expiresAt: Date.now() + 60000 },
      retiredInvitationIds: new Set(),
    });
    for (const parse of [pastedShare, enteredShare]) {
      expect(parse(owner.invitationLink, base)).toEqual({ kind: 'invitation', code });
      expect(parse(owner.publicLink, base)).toEqual({ kind: 'console', token: code });
      expect(parse(owner.publicBrowserLink, base)).toEqual({ kind: 'console', token: code });
    }
    expect(enteredShare('  ' + code, base)).toEqual({ kind: 'invitation', code });
    expect(pastedShare(code, base)).toBeNull();
    expect(enteredShare(owner.publicBrowserLink, '')).toBeNull();
    expect(enteredShare(owner.publicBrowserLink + '?x=1', base)).toBeNull();
    expect(enteredShare(owner.invitationLink + '#wrong', base)).toBeNull();
  });

  it('keeps forwarded messages out of automatic paste but can open one separated link on confirmation', () => {
    for (const [message, expected] of [
      ['请查收：\n' + invitation + '。', { kind: 'invitation', code }],
      ['给你分享一个设备：' + consoleLink, { kind: 'console', token: code }],
      ['查看设备 ' + base + '/s/' + code + '！', { kind: 'console', token: code }],
    ] as const) {
      expect(pastedShare(message, base)).toBeNull();
      expect(enteredShare(message, base)).toEqual(expected);
    }
    for (const message of [
      '请查收：' + code, '设备' + invitation, '请查收：' + invitation + '?extra',
      '请查收：' + invitation + '#fragment', invitation + ' ' + consoleLink, 'http://outside.test ' + invitation,
      '分享：' + invitation + ' 再打开其他页面', '分享：<a>' + invitation + '</a>',
      '分享：' + base + '.outside.test/s/' + code, '查看：' + consoleLink + '/', '分享：' + invitation + '\u202e',
    ]) expect(enteredShare(message, base)).toBeNull();
    expect(enteredShare('分享：' + base + '/s/' + code, '')).toBeNull();
  });

  it('requests only the text flavor in the browser and does not prompt again after denial', async () => {
    const readText = vi.fn().mockResolvedValueOnce(invitation).mockRejectedValueOnce(Error('denied'));
    const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { readText } });
    try {
      expect(await readPastedShare(base)).toEqual({ kind: 'invitation', code });
      expect(await readPastedShare(base)).toBeNull();
      expect(readText).toHaveBeenCalledTimes(2);
      expect(Clipboard.read).not.toHaveBeenCalled();
    } finally {
      if (original) Object.defineProperty(navigator, 'clipboard', original);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('defers preview until arrival and never accepts, stores or puts the invitation in the route', async () => {
    const { component, flow, api, forward } = fixture();
    vi.mocked(Clipboard.read).mockResolvedValue({ value: invitation, type: 'text/plain' });
    await Promise.all([component.openAddPage('/share-manager'), component.openAddPage('/share-manager')]);
    expect(Clipboard.read).toHaveBeenCalledOnce();
    expect(forward).toHaveBeenCalledExactlyOnceWith('/share-invitation');
    expect(api.previewInvitation).not.toHaveBeenCalled();
    await flow.refresh();
    expect(api.previewInvitation).toHaveBeenCalledExactlyOnceWith(code);
    expect(flow.state().phase).toBe('preview');
    expect(api.acceptInvitation).not.toHaveBeenCalled();
  });

  it('reads only on a user gesture and falls back to the manual page for denial or plain text', async () => {
    const { component, forward, flow } = fixture();
    await component.openAddPage('/guide');
    expect(Clipboard.read).not.toHaveBeenCalled();
    vi.mocked(Clipboard.read).mockRejectedValueOnce(new Error('denied'))
      .mockResolvedValueOnce({ value: code, type: 'text/plain' });
    await component.openAddPage('/share-manager');
    await component.openAddPage('/share-manager');
    expect(forward.mock.calls.map(c => c[0])).toEqual(['/guide', '/share-manager', '/share-manager']);
    expect(flow.hasPending).toBe(false);
  });

  it('bounds a stalled native read', async () => {
    vi.useFakeTimers();
    vi.mocked(Clipboard.read).mockReturnValue(new Promise(() => {}));
    const result = readPastedShare('');
    await vi.advanceTimersByTimeAsync(2501);
    expect(await result).toBeNull();
  });

  it.each(['account', 'background', 'visit', 'editing'])('drops a late clipboard result after %s changes', async reason => {
    const { component, forward, data, flow } = fixture();
    vi.mocked(Clipboard.read).mockResolvedValue({ value: invitation, type: 'text/plain' });
    const open = component.openAddPage('/share-manager');
    if (reason === 'account') data.sessionEpoch++;
    if (reason === 'background') component.visibility.active.value = false;
    if (reason === 'visit') component.inventoryVisit++;
    if (reason === 'editing') component.cardEditor.editing = () => true;
    await open;
    expect(forward).not.toHaveBeenCalled();
    expect(flow.hasPending).toBe(false);
  });

  it('does not confuse a console with a member grant', async () => {
    const { component, forward, flow } = fixture();
    vi.mocked(Clipboard.read).mockResolvedValue({ value: consoleLink, type: 'text/plain' });
    await component.openAddPage('/share-manager');
    if (environment.deployment.consoleLinks) expect(forward).toHaveBeenCalledExactlyOnceWith(['/s', code]);
    else expect(component.alerts.create).toHaveBeenCalledOnce();
    expect(flow.hasPending).toBe(false);
  });

  it('respects editable fields and accepts only a real non-editable paste without polling', async () => {
    const { component, forward } = fixture();
    const event = { isTrusted: true, preventDefault: vi.fn(), clipboardData: { getData: () => invitation },
      composedPath: () => [document.createElement('input')] };
    component.onSharePaste(event);
    expect(event.preventDefault).not.toHaveBeenCalled();
    component.onSharePaste({ ...event, isTrusted: false, composedPath: () => [] });
    expect(event.preventDefault).not.toHaveBeenCalled();
    component.onSharePaste({ ...event, composedPath: () => [] });
    await vi.waitFor(() => expect(forward).toHaveBeenCalledExactlyOnceWith('/share-invitation'));
    expect(Clipboard.read).not.toHaveBeenCalled();
  });

  it.each(['hidden', 'paused', 'leaving', 'navigation', 'pending', 'uncommitted', 'loading', 'popover', 'dialog'])(
    'neither inspects a paste nor initiates a menu read while %s', async reason => {
      const { component, flow, forward, data } = fixture();
      const event = homePaste();
      const overlay = document.createElement(reason === 'dialog' ? 'dialog' : 'ion-' + reason);
      try {
        if (reason === 'hidden') vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
        if (reason === 'paused') component.visibility.active.value = false;
        if (reason === 'leaving') component.homeVisible.value = false;
        if (reason === 'navigation') component.router.currentNavigation = () => ({ id: 2 });
        if (reason === 'pending') flow.preparePastedInvitation(code);
        if (reason === 'uncommitted') data.isAuthCommitted = false;
        if (['loading', 'popover', 'dialog'].includes(reason)) {
          overlay.setAttribute('open', '');
          document.body.append(overlay);
        }
        component.onSharePaste(event);
        await component.openAddPage('/share-manager');
        expect(event.clipboardData.getData).not.toHaveBeenCalled();
        expect(event.preventDefault).not.toHaveBeenCalled();
        expect(Clipboard.read).not.toHaveBeenCalled();
        expect(forward).not.toHaveBeenCalled();
      } finally { overlay.remove(); }
    });

  it('keeps a focused editor and a denied paste untouched; supports legacy Text on the next gesture', async () => {
    const { component, forward, api } = fixture();
    const field = document.createElement('textarea');
    const event = { ...homePaste(), composedPath: undefined };
    document.body.append(field);
    try {
      field.focus();
      component.onSharePaste(event);
      expect(event.clipboardData.getData).not.toHaveBeenCalled();
    } finally { field.remove(); }
    event.clipboardData.getData.mockImplementationOnce(() => { throw Error('denied'); });
    component.onSharePaste(event);
    expect(event.preventDefault).not.toHaveBeenCalled();
    event.clipboardData.getData.mockImplementation(type => type === 'Text' ? invitation : '');
    component.onSharePaste(event);
    await vi.waitFor(() => expect(forward).toHaveBeenCalledExactlyOnceWith('/share-invitation'));
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(Clipboard.read).not.toHaveBeenCalled();
    expect(api.acceptInvitation).not.toHaveBeenCalled();
  });

  it('ignores a paste behind the idle screen and waits for a new gesture after wake', async () => {
    vi.useFakeTimers();
    const { component, forward } = fixture();
    const guard = installLabScreenGuard(document, window, { idleMs: 1000, showTestBadge: false });
    try {
      await vi.advanceTimersByTimeAsync(1000);
      expect(guard!.state().active).toBe(true);
      const event = homePaste();
      component.onSharePaste(event);
      await component.openAddPage('/share-manager');
      document.getElementById('blinker-lab-screen-guard')!.click();
      expect(guard!.state().active).toBe(false);
      expect(event.clipboardData.getData).not.toHaveBeenCalled();
      expect(Clipboard.read).not.toHaveBeenCalled();
      expect(forward).not.toHaveBeenCalled();
      vi.mocked(Clipboard.read).mockResolvedValueOnce({ value: invitation, type: 'text/plain' });
      await component.openAddPage('/share-manager');
      expect(forward).toHaveBeenCalledExactlyOnceWith('/share-invitation');
    } finally { guard?.dispose(); }
  });

  it('allows the explicit receive action in its own open popover, never a document paste through it', async () => {
    const { component, forward } = fixture();
    const menu = document.createElement('ion-popover');
    const event = homePaste();
    document.body.append(menu);
    try {
      component.deviceAddMenu = { nativeElement: Object.assign(menu, {
        dismiss: vi.fn(async () => menu.classList.add('overlay-hidden')),
      }) };
      component.onSharePaste(event);
      expect(event.clipboardData.getData).not.toHaveBeenCalled();
      vi.mocked(Clipboard.read).mockResolvedValueOnce({ value: invitation, type: 'text/plain' });
      await component.openAddPage('/share-manager');
      expect(Clipboard.read).toHaveBeenCalledOnce();
      expect(forward).toHaveBeenCalledExactlyOnceWith('/share-invitation');
    } finally { menu.remove(); }
  });

  it.each(['away and back', 'navigation', 'second invitation'])(
    'drops the read without reopening the manual dialog after %s', async reason => {
      const { component, flow, forward } = fixture();
      vi.mocked(Clipboard.read).mockResolvedValueOnce({ value: invitation, type: 'text/plain' });
      const opening = component.openAddPage('/share-manager');
      if (reason === 'away and back') component.inventoryVisit += 2;
      if (reason === 'navigation') component.router.currentNavigation = () => ({ id: 2 });
      if (reason === 'second invitation') flow.preparePastedInvitation('E'.repeat(43));
      await opening;
      expect(Clipboard.read).toHaveBeenCalledOnce();
      expect(forward).not.toHaveBeenCalled();
      expect(flow.code).toBe(reason === 'second invitation' ? 'E'.repeat(43) : null);
    });

  it('stops after a rejected preview navigation and lets a new gesture retry', async () => {
    const { component, forward, flow } = fixture();
    vi.mocked(Clipboard.read).mockResolvedValue({ value: invitation, type: 'text/plain' });
    forward.mockRejectedValueOnce(new Error('interrupted'));
    await component.openAddPage('/share-manager');
    expect(forward).toHaveBeenCalledExactlyOnceWith('/share-invitation');
    expect(flow.hasPending).toBe(false);
    await component.openAddPage('/share-manager');
    expect(forward.mock.calls).toEqual([['/share-invitation'], ['/share-invitation']]);
    expect(flow.hasPending).toBe(true);
  });

  it('abandons cancelled navigation without clearing a newer invite or carrying it into another login', async () => {
    const { component, forward, flow, data } = fixture();
    forward.mockResolvedValueOnce(false);
    await component.openAddPage('/share-manager', { kind: 'invitation', code });
    expect(forward).toHaveBeenCalledExactlyOnceWith('/share-invitation');
    expect(flow.hasPending).toBe(false);
    const drop = flow.preparePastedInvitation(code)!;
    expect(flow.preparePastedInvitation(code)).toBeUndefined();
    flow.clear();
    flow.preparePastedInvitation(code);
    drop();
    expect(flow.hasPending).toBe(true);
    data.auth.uuid = 'other'; data.sessionEpoch++; data.authDataChanged.next();
    expect(flow.hasPending).toBe(false);
  });
});
