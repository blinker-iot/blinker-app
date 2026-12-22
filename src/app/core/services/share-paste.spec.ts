import { Clipboard } from '@capacitor/clipboard';
import { environment } from 'src/environments/environment';
import { enteredShare, pastedShare, readPastedShare } from './share-paste';
import { DeviceSharePage } from '../../sections/device/device-share/device-share';
import { DeviceV2ShareInvitationService } from './device-v2-share-invitation.service';
import { TabDeviceComponent } from '../../home/components/tab-device/tab-device';
import { Subject } from 'rxjs';

vi.mock('@capacitor/clipboard', () => ({ Clipboard: { read: vi.fn() } }));
const code = 'A'.repeat(43);
const invitation = 'diandeng://share/' + code;
const consoleLink = 'diandeng://console/' + code;
const base = 'https://example.test/view';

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

  it('abandons cancelled navigation without clearing a newer invite or carrying it into another login', async () => {
    const { component, forward, flow, data } = fixture();
    forward.mockResolvedValueOnce(false);
    await component.openAddPage('/share-manager', { kind: 'invitation', code });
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
