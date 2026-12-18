import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { AlertController, provideIonicAngular } from '@ionic/angular/standalone';
import { provideTranslateService } from '@ngx-translate/core';
import { AuthService } from '../../core/services/auth.service';
import { DataService } from '../../core/services/data.service';
import { NoticeService } from '../../core/services/notice.service';
import { UserService } from '../../core/services/user.service';
import { Subject } from 'rxjs';
import { GatewayHttpError } from 'src/app/core/model/response.model';
import { UserPage } from './user.page';

interface AlertButtonConfig {
  text?: string;
  handler?: (data?: Record<string, unknown>) => unknown;
}

interface AlertRecord {
  options: {
    header?: string;
    message?: string;
    inputs?: Array<Record<string, unknown>>;
    buttons?: Array<string | AlertButtonConfig>;
  };
  message: string;
  present: ReturnType<typeof vi.fn>;
  dismiss: ReturnType<typeof vi.fn>;
}

const deletedAccount = {
  account: {
    accountId: 'user-1',
    tenantId: 'tenant-1',
    status: 'deleted' as const,
    deletedAt: 3,
  },
};

describe('UserPage email form', () => {
  afterEach(() => TestBed.resetTestingModule());

  it.each([false, true])('keeps the security menu and only requests applicable codes (virtual %s)', async virtual => {
    const user = { email: 'address@example.invalid', emailIsVirtual: virtual, nickname: 'Example' };
    await TestBed.configureTestingModule({
      imports: [UserPage],
      providers: [
        provideIonicAngular({ animated: false }), provideRouter([]), provideTranslateService(),
        { provide: AuthService, useValue: {} }, { provide: UserService, useValue: {} },
        { provide: AlertController, useValue: {} }, { provide: NoticeService, useValue: {} },
        { provide: DataService, useValue: { user, userDataLoader: new Subject(), sessionEpoch: 3 } },
      ],
    }).compileComponents();
    const fixture = TestBed.createComponent(UserPage);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    expect(root.textContent?.includes(user.email)).toBe(!virtual);
    root.querySelector<HTMLButtonElement>('.edit-email')!.click();
    fixture.detectChanges();
    expect(!!root.querySelector('#current-email-code')).toBe(!virtual);
    expect(root.querySelector('#binding-email-code')).toBeTruthy();
    expect(root.querySelector('.security-section')).toBeTruthy();
    root.querySelector<HTMLButtonElement>('.email-actions button[type="button"]')!.click();
    fixture.detectChanges();
    expect(root.querySelector('.email-editor')).toBeNull();
  });
});

describe('UserPage account cancellation', () => {
  let page: UserPage;
  let alerts: AlertRecord[];
  let authService: {
    loginWithEmailCode: ReturnType<typeof vi.fn>;
    logout: ReturnType<typeof vi.fn>;
  };
  let userService: {
    requestEmailChangeCode: ReturnType<typeof vi.fn>;
    bindEmail: ReturnType<typeof vi.fn>;
    cancelBlinkerAccount: ReturnType<typeof vi.fn>;
  };
  let noticeService: {
    showLoading: ReturnType<typeof vi.fn>;
    hideLoading: ReturnType<typeof vi.fn>;
    showToast: ReturnType<typeof vi.fn>;
  };
  let dataService: {
    user: {
      email: string;
      nickname: string;
      avatar: null;
      emailIsVirtual?: boolean;
    };
    sessionEpoch: number;
    device: { list: string[] };
    userDataLoader: Subject<boolean>;
  };

  beforeEach(() => {
    alerts = [];
    authService = {
      loginWithEmailCode: vi.fn(),
      logout: vi.fn().mockResolvedValue(undefined),
    };
    userService = {
      requestEmailChangeCode: vi.fn().mockResolvedValue(undefined),
      bindEmail: vi.fn().mockResolvedValue(undefined),
      cancelBlinkerAccount: vi.fn().mockResolvedValue(deletedAccount),
    };
    noticeService = {
      showLoading: vi.fn().mockResolvedValue(undefined),
      hideLoading: vi.fn().mockResolvedValue(undefined),
      showToast: vi.fn().mockResolvedValue(undefined),
    };
    dataService = {
      sessionEpoch: 3,
      user: {
        email: 'person@example.com',
        nickname: 'Person',
        avatar: null,
      },
      device: { list: [] },
      userDataLoader: new Subject<boolean>(),
    };
    const alertCtrl = {
      create: vi.fn().mockImplementation(async (options) => {
        const alert: AlertRecord = {
          options,
          message: String(options.message ?? ''),
          present: vi.fn().mockResolvedValue(undefined),
          dismiss: vi.fn().mockResolvedValue(undefined),
        };
        alerts.push(alert);
        return alert;
      }),
    };

    page = new UserPage(
      authService as never,
      userService as never,
      alertCtrl as never,
      dataService as never,
      noticeService as never,
    );
    page.ngOnInit();
  });

  afterEach(() => {
    page.ngOnDestroy();
    vi.useRealTimers();
  });

  it('derives the read-only identity from actual account data', () => {
    expect(page.draftName).toBe('Person');
    expect(page.draftEmail).toBe('person@example.com');
    expect(page.avatar).toBe('');
    expect(authService.logout).not.toHaveBeenCalled();
    expect(userService.cancelBlinkerAccount).not.toHaveBeenCalled();
  });

  it('does not fabricate a verified security status or profile editing action', () => {
    expect(page.securityMenuItems).toEqual([{
      id: 'cancel-account',
      title: '注销账号',
      icon: 'fa-user-xmark',
      danger: true,
      showChevron: false,
    }]);
  });

  it('updates read-only identity without writing account data', () => {
    dataService.user.nickname = '  Another person  ';
    dataService.user.email = ' another@example.com ';
    dataService.userDataLoader.next(true);

    expect(page.draftName).toBe('Another person');
    expect(page.draftEmail).toBe('another@example.com');
    expect(dataService.user.nickname).toBe('  Another person  ');
    expect(dataService.user.email).toBe(' another@example.com ');
    expect(userService.cancelBlinkerAccount).not.toHaveBeenCalled();
  });

  it('does not retain the previous account identity when the source is empty', () => {
    dataService.user.nickname = '';
    dataService.user.email = '';
    dataService.userDataLoader.next(true);

    expect(page.draftName).toBe('');
    expect(page.draftEmail).toBe('');
  });

  it('requires both addresses and resets the two codes when the destination changes', async () => {
    vi.useFakeTimers();
    page.openEmailEditor();
    page.changeNewEmail('New@Example.invalid');
    await Promise.all([page.sendEmailCode('current'), page.sendEmailCode('current')]);
    await page.sendEmailCode();
    expect(userService.requestEmailChangeCode.mock.calls).toEqual([
      ['new@example.invalid', 'current'], ['new@example.invalid'],
    ]);
    expect(page.remaining()).toEqual({ current: 60, new: 60 });
    page.emailCode = '123456';
    await page.bindEmail();
    expect(userService.bindEmail).not.toHaveBeenCalled();
    page.currentEmailCode = '654321';
    page.changeNewEmail('other@example.invalid');
    expect(page.emailCode).toBe('');
    expect(page.currentEmailCode).toBe('');
    expect(page.remaining()).toEqual({ current: 0, new: 0 });
    page.emailCode = '234567';
    page.currentEmailCode = '345678';
    await page.bindEmail();
    expect(userService.bindEmail).toHaveBeenCalledExactlyOnceWith('other@example.invalid', '234567', '345678');
    expect(authService.logout).toHaveBeenCalledOnce();
    expect(userService.cancelBlinkerAccount).not.toHaveBeenCalled();
  });

  it('only verifies the new address when replacing a virtual email', async () => {
    dataService.user.emailIsVirtual = true;
    dataService.userDataLoader.next(true);
    page.openEmailEditor();
    page.changeNewEmail('real@example.invalid');
    await page.sendEmailCode('current');
    expect(userService.requestEmailChangeCode).not.toHaveBeenCalled();
    page.emailCode = '000001';
    await page.bindEmail();
    expect(userService.bindEmail).toHaveBeenCalledExactlyOnceWith('real@example.invalid', '000001');
    expect(authService.logout).toHaveBeenCalledOnce();
    expect(page.editingEmail).toBe(false);
  });

  it('does not log out a replacement session after a delayed email change', async () => {
    const changed = deferred<void>();
    userService.bindEmail.mockReturnValueOnce(changed.promise);
    page.openEmailEditor();
    page.changeNewEmail('new@example.invalid');
    page.emailCode = '000001';
    page.currentEmailCode = '000002';
    const binding = page.bindEmail();
    await page.bindEmail();
    expect(userService.bindEmail).toHaveBeenCalledOnce();
    dataService.sessionEpoch++;
    dataService.userDataLoader.next(false);
    changed.resolve(undefined);
    await binding;
    expect(authService.logout).not.toHaveBeenCalled();
    expect(page.newEmail).toBe('');
    expect(page.currentEmailCode).toBe('');
  });

  it('requires the exact confirmation text without email or a stored code', async () => {
    dataService.user.email = '';
    await page.showCancelAlert();
    const alert = alerts[0];
    expect(alert.message).toContain('我确认要注销');
    expect(alert.options.inputs?.[0]).toMatchObject({ name: 'confirmation', type: 'text' });
    expect(alert.options.buttons).toHaveLength(2);
    const confirm = getButton(alert, '确认注销');

    for (const confirmation of ['', 'D-123456', '我确认要注销 ', '我确认注销']) {
      await expect(confirm.handler?.({ confirmation })).resolves.toBe(false);
    }
    expect(userService.cancelBlinkerAccount).not.toHaveBeenCalled();
    expect(authService.logout).not.toHaveBeenCalled();
  });

  it('submits once and logs out only after the service confirms deletion', async () => {
    const deletion = deferred<typeof deletedAccount>();
    userService.cancelBlinkerAccount.mockReturnValue(deletion.promise);
    await page.showCancelAlert();
    const confirm = getButton(alerts[0], '确认注销');
    const data = { confirmation: '我确认要注销' };
    const result = confirm.handler?.(data);
    await expect(confirm.handler?.(data)).resolves.toBe(false);
    expect(userService.cancelBlinkerAccount).toHaveBeenCalledExactlyOnceWith(data.confirmation);
    expect(authService.logout).not.toHaveBeenCalled();
    deletion.resolve(deletedAccount);
    await expect(result).resolves.toBe(true);
    expect(authService.logout).toHaveBeenCalledOnce();
  });

  it('never submits a previous account’s confirmation after a session change', async () => {
    await page.showCancelAlert();
    dataService.sessionEpoch++;
    await getButton(alerts[0], '确认注销').handler?.({ confirmation: '我确认要注销' });
    expect(userService.cancelBlinkerAccount).not.toHaveBeenCalled();
    expect(authService.logout).not.toHaveBeenCalled();
  });

  it('shows safe deletion failures and keeps the session for an explicit retry', async () => {
    await page.showCancelAlert();
    const confirm = getButton(alerts[0], '确认注销');
    for (const [code, expected] of [
      ['AUTH_TOKEN_MISSING', '当前登录状态无法验证，请重新登录后再试'],
      ['AUTH_TOKEN_EXPIRED', '登录已过期，请重新登录后再试'],
      ['ACCOUNT_DELETION_CONFIRMATION_INVALID', '请输入「我确认要注销」'],
      ['ACCOUNT_DELETION_DEVICES_BOUND', '账号中还有绑定设备，请先解绑全部设备。'],
      ['ACCOUNT_DELETION_IN_PROGRESS', '账号正在注销中，请稍后重试。'],
      ['UNKNOWN', '账号注销暂未完成，请稍后重试。'],
    ]) {
      userService.cancelBlinkerAccount.mockRejectedValueOnce(gatewayError(400, code));
      await expect(confirm.handler?.({ confirmation: '我确认要注销' })).resolves.toBe(false);
      expect(noticeService.showToast).toHaveBeenLastCalledWith(expected);
    }

    expect(authService.logout).not.toHaveBeenCalled();
    await expect(confirm.handler?.({ confirmation: '' })).resolves.toBe(false);
    await expect(confirm.handler?.({ confirmation: '我确认要注销' })).resolves.toBe(true);
    expect(authService.logout).toHaveBeenCalledOnce();
  });

  it('blocks cancellation while the account still has devices', async () => {
    dataService.device.list = ['device-1'];
    await page.showCancelAlert();

    expect(alerts[0].options.header).toBe('暂时无法注销');
    expect(userService.cancelBlinkerAccount).not.toHaveBeenCalled();
    expect(authService.loginWithEmailCode).not.toHaveBeenCalled();
  });
});

function getButton(alert: AlertRecord, text: string): AlertButtonConfig {
  const button = alert.options.buttons?.find(
    (candidate): candidate is AlertButtonConfig =>
      typeof candidate !== 'string' && candidate.text === text,
  );
  if (!button) throw new Error(`Missing alert button: ${text}`);
  return button;
}

function gatewayError(status: number, code: string): GatewayHttpError {
  return new GatewayHttpError({
    httpStatus: status,
    code,
    message: 'upstream internal diagnostic',
  });
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((innerResolve) => {
    resolve = innerResolve;
  });
  return { promise, resolve };
}
