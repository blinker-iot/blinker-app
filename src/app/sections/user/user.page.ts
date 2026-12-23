import { Component, OnDestroy, OnInit, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { TranslatePipe } from '@ngx-translate/core';

import {
  AlertController,
  IonBackButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonTitle,
  IonToolbar,
} from '@ionic/angular/standalone';
import { Subscription } from 'rxjs';
import {
  MenuListComponent,
  MenuListItem,
} from 'src/app/core/components/menu-list/menu-list';
import { AuthService } from 'src/app/core/services/auth.service';
import { DataService } from 'src/app/core/services/data.service';
import { NoticeService } from 'src/app/core/services/notice.service';
import { ACCOUNT_DELETION_CONFIRMATION, UserService } from 'src/app/core/services/user.service';
import { GatewayHttpError } from 'src/app/core/model/response.model';

const CONFIRMATION_MESSAGE = `请输入「${ACCOUNT_DELETION_CONFIRMATION}」`;
const ACCOUNT_DELETION_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  AUTH_TOKEN_MISSING: '当前登录状态无法验证，请重新登录后再试',
  AUTH_TOKEN_EXPIRED: '登录已过期，请重新登录后再试',
  INVALID_REQUEST: '注销请求无法处理，请更新应用后重试',
  ACCOUNT_DELETION_DEVICES_BOUND: '账号中还有绑定设备，请先解绑全部设备。',
  ACCOUNT_DELETION_CONFIRMATION_INVALID: CONFIRMATION_MESSAGE,
  ACCOUNT_DELETION_IN_PROGRESS: '账号正在注销中，请稍后重试。',
  BODY_TOO_LARGE: '注销请求无法处理，请更新应用后重试',
};

@Component({
  selector: 'app-user',
  templateUrl: './user.page.html',
  styleUrls: ['./user.page.scss'],
  standalone: true,
  imports: [
    FormsModule,
    TranslatePipe,
    IonBackButton,
    IonButtons,
    IonContent,
    IonHeader,
    IonTitle,
    IonToolbar,
    MenuListComponent,
  ],
})
export class UserPage implements OnInit, OnDestroy {
  private subscription?: Subscription;
  private alert?: HTMLIonAlertElement;
  private cancellingAccount = false;

  draftName = '';
  draftEmail = '';
  editingEmail = false;
  newEmail = '';
  emailCode = '';
  currentEmailCode = '';
  readonly emailAction = signal<'current' | 'new' | 'submit' | null>(null);
  readonly remaining = signal({ current: 0, new: 0 });
  private emailTimer?: number;
  private readonly deadlines = { current: 0, new: 0 };
  private editorEpoch?: number;

  get emailIsVirtual(): boolean { return this.user?.emailIsVirtual === true; }
  get requiresCurrentEmailVerification(): boolean { return !!this.draftEmail && !this.emailIsVirtual; }

  get user() {
    return this.dataService.user;
  }

  get avatar() {
    return this.user?.avatar || '';
  }

  get securityMenuItems(): readonly MenuListItem[] {
    return [
      {
        id: 'cancel-account',
        title: '注销账号',
        icon: 'fa-user-xmark',
        danger: true,
        showChevron: false,
      },
    ];
  }

  constructor(
    private authService: AuthService,
    private userService: UserService,
    private alertCtrl: AlertController,
    private dataService: DataService,
    private noticeService: NoticeService,
  ) {}

  ngOnInit() {
    this.syncDraft();
    this.subscription = this.dataService.userDataLoader.subscribe((loaded) => {
      if (loaded) this.syncDraft();
      else this.closeEmailEditor();
    });
  }

  ngOnDestroy() {
    this.subscription?.unsubscribe();
    this.closeEmailEditor();
    void this.alert?.dismiss();
  }

  private syncDraft() {
    const email = this.user?.email?.trim() || '';
    if (this.editingEmail && (this.editorEpoch !== this.dataService.sessionEpoch || this.draftEmail !== email)) {
      this.closeEmailEditor();
    }
    this.draftEmail = email;
    const name = this.user?.nickname?.trim() || this.user?.username?.trim() || email;
    this.draftName = this.emailIsVirtual && name === email ? '' : name;
  }

  ionViewWillLeave(): void {
    this.closeEmailEditor();
  }

  openEmailEditor(): void {
    if (this.emailAction() || this.cancellingAccount) return;
    this.editorEpoch = this.dataService.sessionEpoch;
    this.editingEmail = true;
  }

  closeEmailEditor(): void {
    this.editingEmail = false;
    this.editorEpoch = undefined;
    this.newEmail = '';
    this.clearEmailCodes();
  }

  changeNewEmail(value: string): void {
    if (value.trim().toLowerCase() !== this.newEmail.trim().toLowerCase()) this.clearEmailCodes();
    this.newEmail = value;
  }

  private clearEmailCodes(): void {
    this.emailCode = this.currentEmailCode = '';
    this.deadlines.new = this.deadlines.current = 0;
    this.tickEmailCodes();
  }

  private tickEmailCodes(): void {
    const current = this.remainingSeconds(this.deadlines.current);
    const next = this.remainingSeconds(this.deadlines.new);
    this.remaining.set({ current, new: next });
    if (current === 0 && next === 0) {
      if (this.emailTimer !== undefined) window.clearInterval(this.emailTimer);
      this.emailTimer = undefined;
    } else {
      this.emailTimer ??= window.setInterval(() => this.tickEmailCodes(), 1000);
    }
  }

  private get editorCurrent(): boolean {
    return this.editingEmail && this.editorEpoch === this.dataService.sessionEpoch;
  }

  async sendEmailCode(target: 'current' | 'new' = 'new'): Promise<void> {
    if (!this.editorCurrent || this.emailAction() || (target === 'current' && !this.requiresCurrentEmailVerification)) return;
    if (this.remainingSeconds(this.deadlines[target])) return;
    const email = this.newEmail.trim().toLowerCase();
    if (!this.validEmail(email)) return;
    this.emailAction.set(target);
    try {
      if (target === 'current') await this.userService.requestEmailChangeCode(email, 'current');
      else await this.userService.requestEmailChangeCode(email);
      if (!this.editorCurrent || email !== this.newEmail.trim().toLowerCase()) return;
      this.deadlines[target] = Date.now() + 60_000;
      this.tickEmailCodes();
      await this.noticeService.showToast('codeSent');
    } catch {
      if (this.editorCurrent) await this.noticeService.showToast('sendCodeFailed');
    } finally {
      this.emailAction.set(null);
    }
  }

  private validEmail(email: string): boolean {
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return true;
    void this.noticeService.showToast('needValidEmail');
    return false;
  }

  async bindEmail(): Promise<void> {
    if (!this.editorCurrent || this.emailAction()) return;
    const email = this.newEmail.trim().toLowerCase();
    const code = this.emailCode.trim();
    const original = this.currentEmailCode.trim();
    if (!this.validEmail(email)) return;
    if (!/^\d{6}$/.test(code) || (this.requiresCurrentEmailVerification && !/^\d{6}$/.test(original))) {
      await this.noticeService.showToast('needVerifyCode');
      return;
    }
    const epoch = this.editorEpoch;
    this.emailAction.set('submit');
    try {
      if (this.requiresCurrentEmailVerification) await this.userService.bindEmail(email, code, original);
      else await this.userService.bindEmail(email, code);
    } catch {
      if (this.editorCurrent) await this.noticeService.showToast('emailChangeFailed');
      return;
    } finally {
      this.emailAction.set(null);
    }
    if (epoch !== this.dataService.sessionEpoch) return;
    this.closeEmailEditor();
    await this.authService.logout();
    await this.noticeService.showToast('emailChanged');
  }

  selectMenuItem(item: MenuListItem): void {
    switch (item.id) {
      case 'cancel-account':
        void this.showCancelAlert();
        break;
    }
  }

  async showCancelAlert() {
    if (this.emailAction() || this.cancellingAccount) return;
    this.closeEmailEditor();
    const epoch = this.dataService.sessionEpoch;
    const deviceCount = this.dataService.device?.list?.length || 0;
    if (deviceCount > 0) {
      this.alert = await this.alertCtrl.create({
        header: '暂时无法注销',
        message: `账号中还有 ${deviceCount} 个绑定设备，请先解绑全部设备。`,
        buttons: ['知道了'],
      });
    } else {
      this.alert = await this.alertCtrl.create({
        header: '注销 Blinker 服务账号',
        message: `注销后，Blinker 服务数据将永久删除，无法恢复。你的 Aily 账号会保留。${CONFIRMATION_MESSAGE}继续。`,
        inputs: [{
          name: 'confirmation',
          placeholder: ACCOUNT_DELETION_CONFIRMATION,
          type: 'text',
          attributes: {
            autocomplete: 'off',
            onInput: (event: Event) => {
              const input = event.target as HTMLInputElement;
              const button = input.closest('ion-alert')?.querySelector<HTMLButtonElement>('#confirm-account-deletion');
              if (button) button.disabled = input.value !== ACCOUNT_DELETION_CONFIRMATION;
            },
          },
        }],
        buttons: [
          { text: '取消', role: 'cancel' },
          {
            id: 'confirm-account-deletion',
            text: '确认注销',
            role: 'destructive',
            htmlAttributes: { disabled: true },
            handler: (data) => this.confirmDeletion(data?.confirmation, epoch),
          },
        ],
      });
    }
    await this.alert.present();
  }

  private async confirmDeletion(confirmation: unknown, epoch: number): Promise<boolean> {
    if (this.cancellingAccount || epoch !== this.dataService.sessionEpoch) return false;
    if (confirmation !== ACCOUNT_DELETION_CONFIRMATION) {
      await this.noticeService.showToast(CONFIRMATION_MESSAGE);
      return false;
    }
    this.cancellingAccount = true;
    try {
      await this.noticeService.showLoading('cancelAccount');
      if (epoch !== this.dataService.sessionEpoch) return false;
      try {
        await this.userService.cancelBlinkerAccount(confirmation);
      } catch (error) {
        if (epoch !== this.dataService.sessionEpoch) return false;
        const message = error instanceof GatewayHttpError ? ACCOUNT_DELETION_ERROR_MESSAGES[error.code] : undefined;
        await this.noticeService.showToast(message ?? '账号注销暂未完成，请稍后重试。');
        return false;
      }
      if (epoch !== this.dataService.sessionEpoch) return false;
      await this.logout();
      return true;
    } finally {
      await this.noticeService.hideLoading();
      this.cancellingAccount = false;
    }
  }

  async logout(): Promise<void> {
    await this.authService.logout();
  }

  private remainingSeconds(expiresAt: number): number {
    return Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
  }
}
