import { Capacitor } from '@capacitor/core';
import { installedBetaApp } from '../../core/services/app-version-label';
import { emailSuggestions } from './email-suggestions';
import { wechatAvailability } from './social-login-availability';
import { returnAfterLogin } from '../../core/services/login-return';
import { ActivatedRoute } from '@angular/router';
import { HttpErrorResponse } from '@angular/common/http';
import { Subscription, TimeoutError } from 'rxjs';

import {
  ChangeDetectorRef,
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  OnDestroy,
  ViewChild,
} from '@angular/core';

import {
  IonButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonToolbar,
  ModalController,
  NavController,
  Platform,
} from '@ionic/angular/standalone';

import { UserService } from 'src/app/core/services/user.service';
import { AuthService, LoginGuard } from 'src/app/core/services/auth.service';
import { captureAuthSessionScope, getAuthSessionBinding, isAuthSessionScopeCurrent } from '../../core/services/auth-session-scope';
import { GatewayHttpError } from '../../core/model/response.model';
import { CONFIG } from 'src/app/configs/app.config';
import { getServiceRegion } from 'src/app/configs/service-region.config';
import { DocPage } from 'src/app/core/pages/doc/doc.page';
import { NoticeService } from 'src/app/core/services/notice.service';
import { FormsModule } from '@angular/forms';
import { TranslatePipe } from '@ngx-translate/core';
import { DataService } from 'src/app/core/services/data.service';
import { DeviceV2ShareInvitationService } from 'src/app/core/services/device-v2-share-invitation.service';
import { AppVisibilityService } from 'src/app/core/services/app-visibility.service';

const CODE_COOLDOWN_MS = 60_000;
// The SMS template in docs/blinker-phone-login-plan.md specifies five minutes.
// Older email responses contain no duration. Do not infer it from the cooldown.
const SMS_VALIDITY_SECONDS = 300;
type CodeMethod = 'phone' | 'email';

function isKeyboardInput(target: EventTarget | null): target is HTMLInputElement {
  return target instanceof HTMLInputElement && ['tel', 'email', 'text'].includes(target.type);
}

function codeTime() {
  let monotonic: number | undefined;
  try {
    const sample = globalThis.performance?.now?.();
    if (Number.isFinite(sample)) monotonic = sample;
  } catch { /* Some WebViews expose an unusable performance clock. */ }
  return { wall: Date.now(), monotonic };
}

// A suspended WebView may pause its monotonic clock. A wall-clock correction
// may go backwards. Keep the greatest elapsed time observed for this receipt.
function codeTimer(durationMs: number, start: ReturnType<typeof codeTime>, purpose: 'validity' | 'cooldown') {
  let elapsed = 0;
  let lastWall = start.wall;
  return (now = codeTime()) => {
    const steady = start.monotonic !== undefined && now.monotonic !== undefined
      ? now.monotonic - start.monotonic : undefined;
    // A wall rollback without a usable second clock invalidates the original
    // code. It must not release the UI cooldown; the server enforces limits.
    if (purpose === 'validity' && now.wall < lastWall && (steady === undefined || steady < 0)) {
      elapsed = durationMs;
    }
    lastWall = now.wall;
    elapsed = Math.max(elapsed, now.wall - start.wall, steady ?? 0);
    return Math.max(0, durationMs - elapsed);
  };
}
type CodeTimer = ReturnType<typeof codeTimer>;

type LoginRequest = {
  provider: CodeMethod | 'wechat' | 'github' | 'bindWechat' | 'bindEmail' | 'skipEmail' | 'restore' | 'profile';
  epoch: number;
  resume?: () => void;
};

// Undefined forbids a retry. A zero delay still requires a deliberate tap.
function profileRetryDelayMs(error: unknown): number | undefined {
  if (error instanceof TimeoutError) return 0;
  const transient = [0, 408, 502, 503, 504];
  let seconds: number;
  if (error instanceof GatewayHttpError) {
    if (error.retryAfterSeconds == null) return transient.includes(error.httpStatus) ? 0 : undefined;
    if (error.httpStatus !== 503) return;
    seconds = error.retryAfterSeconds;
  } else if (error instanceof HttpErrorResponse) {
    const values = error.headers.getAll('Retry-After');
    if (!values) return transient.includes(error.status) ? 0 : undefined;
    if (error.status !== 503 || values.length !== 1) return;
    const value = values[0].trim();
    if (!/^\d+$/.test(value)) {
      const date = Date.parse(value);
      if (!Number.isFinite(date) || new Date(date).toUTCString() !== value) return;
      return Math.max(0, date - Date.now());
    }
    seconds = Number(value);
  } else return;
  if (Number.isSafeInteger(seconds) && seconds >= 0 && Number.isSafeInteger(seconds * 1000)) return seconds * 1000;
}

@Component({
  selector: 'app-login',
  templateUrl: 'login.html',
  styleUrls: ['login.scss'],
  standalone: true,
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [
    FormsModule,
    TranslatePipe,
    IonHeader,
    IonToolbar,
    IonButtons,
    IonButton,
    IonContent,
  ],
})

export class LoginPage implements OnDestroy {
  LOGO = CONFIG.LOGIN_LOGO;
  githubReturnName = '';
  readonly registrationMethods = ['phone', 'email'] as const;
  registering = false;
  registrationAgreed = false;
  // Each tab holds only the delivery hint for its current recipient. Editing
  // that recipient invalidates the hint; the entered code never follows a tab.
  private codeHints: Partial<Record<CodeMethod, { remainingMs?: CodeTimer; duration: number; label: string }>> = {};
  get codeDuration(): number { return this.codeHints[this.method]?.duration ?? 0; }
  get codeHint(): string { return this.codeHints[this.method]?.label ?? 'ACCOUNT.VERIFY_CODE'; }

  private region = getServiceRegion();
  phoneAvailable = this.region === 'China';
  private selectedMethod: CodeMethod = this.phoneAvailable ? 'phone' : 'email';
  get method(): CodeMethod { return this.choosingEmail ? 'email' : this.selectedMethod; }
  private phoneNumber = '';
  get phone(): string { return this.phoneNumber; }
  set phone(value: string) {
    if (value !== this.phoneNumber) this.resetRecipientCode('phone');
    this.phoneNumber = value;
    this.syncCountdown();
  }
  private loginEmail = '';
  private bindingDraft?: { email: string; epoch: number };

  get email(): string {
    const draft = this.bindingDraft;
    if (!this.choosingEmail || !draft) return this.loginEmail;
    return this.wechatNeedsBinding && draft.epoch === this.dataService.sessionEpoch ? draft.email : '';
  }

  set email(value: string) {
    if (this.choosingEmail) this.bindingDraft = { email: value, epoch: this.dataService.sessionEpoch };
    else this.loginEmail = value;
  }

  changeEmail(value: string): void {
    if (value !== this.email) this.resetRecipientCode('email');
    this.email = value;
    this.syncCountdown();
  }

  emailOptions: string[] = [];
  activeEmailOption = -1;
  private emailComposing = false;
  @ViewChild('emailField') private emailField?: ElementRef<HTMLInputElement>;
  @ViewChild('emailMenu') private emailMenu?: ElementRef<HTMLElement>;

  private get emailEditPending(): boolean {
    // Blur can close the menu before Forms commits the composing address.
    const input = this.emailField?.nativeElement;
    return this.method === 'email' && (this.emailComposing || (!!input && input.value !== this.email));
  }

  beginEmailComposition(): void {
    if (this.method !== 'email') return;
    if (this.preparingCode) this.cancelCodePreparation();
    // Android can emit ngModelChange for each provisional IME syllable.
    this.closeEmailMenu();
    this.emailComposing = true;
  }

  finishEmailComposition(value: string): void {
    if (!this.emailComposing || !this.canPresent || this.method !== 'email') return this.closeEmailMenu();
    this.emailComposing = false;
    if (value !== this.email) this.changeEmail(value);
    this.suggestEmail();
  }

  suggestEmail(): void {
    if (this.emailComposing) return;
    this.activeEmailOption = -1;
    this.emailOptions = this.method === 'email' && !this.codeBusy ? emailSuggestions(this.email) : [];
    if (this.emailMenu) this.emailMenu.nativeElement.scrollTop = 0;
  }

  closeEmailMenu(): void {
    this.emailComposing = false;
    if (!this.emailOptions.length) return;
    this.activeEmailOption = -1;
    this.emailOptions = [];
    this.cd.markForCheck();
  }

  selectEmail(address: string): void {
    if (this.emailComposing || this.codeBusy || !this.emailOptions.includes(address)) return;
    this.changeEmail(address);
    this.closeEmailMenu();
  }

  onEmailKey(event: KeyboardEvent): void {
    const count = this.emailOptions.length;
    if (!count || event.isComposing || this.codeBusy) return;
    if (event.key === 'Escape' || (event.key === 'Enter' && this.activeEmailOption < 0)) {
      // Dismiss without picking a suffix or implicitly submitting the form.
      event.preventDefault();
      this.closeEmailMenu();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      this.selectEmail(this.emailOptions[this.activeEmailOption]);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const next = this.activeEmailOption + (event.key === 'ArrowDown' ? 1 : -1);
      this.activeEmailOption = next < 0 ? count - 1 : next % count;
      this.emailMenu?.nativeElement.children[this.activeEmailOption]?.scrollIntoView?.({ block: 'nearest' });
    }
  }

  private resetRecipientCode(method: CodeMethod): void {
    this.cancelCodePreparation();
    this.code = '';
    delete this.codeHints[method];
    if (this.loginStatus === 'ACCOUNT.EMAIL_LOGIN_FAILED') this.loginStatus = '';
  }

  private enteredCode = '';
  private timedEntryMethod?: CodeMethod;
  get code(): string { return this.enteredCode; }
  set code(value: string) {
    // Only an untouched complete entry can age out here. A later edit (even
    // retyping the same digits) may be a new code issued on another phone.
    // Email login and binding trim the code before sending. Whitespace alone
    // must not turn the same expired entry into a fresh one.
    if (this.timedEntryMethod === this.method &&
        (value === this.enteredCode || (this.method === 'email' && value.trim() === this.enteredCode.trim()))) {
      this.enteredCode = value;
      this.syncCountdown();
      return;
    }
    const timer = this.codeHints[this.method]?.remainingMs;
    const remaining = timer?.() ?? 0;
    // A new entry may also be the first input after expiry, including on
    // returning to this tab. A missing timer alone can mean an unknown TTL.
    const elapsed = this.codeHint === 'ACCOUNT.CODE_EXPIRED' || (timer && remaining === 0);
    if (elapsed && (value || this.timedEntryMethod === this.method)) delete this.codeHints[this.method];
    this.timedEntryMethod = this.completeCode(value) && remaining > 0 ? this.method : undefined;
    this.enteredCode = value;
  }
  get expiredEntry(): boolean {
    return this.timedEntryMethod === this.method && this.codeHint === 'ACCOUNT.CODE_EXPIRED';
  }
  countdown: number = 0;
  get countdownText(): string {
    const seconds = this.countdown;
    if (seconds <= 60) return seconds + 's';
    const pair = (value: number) => String(value).padStart(2, '0');
    const hours = Math.floor(seconds / 3600);
    return (hours ? hours + ':' : '') + pair(Math.floor(seconds / 60) % 60) + ':' + pair(seconds % 60);
  }
  private countdownTimer?: ReturnType<typeof setInterval>;
  private readonly cooldowns = new Map<string, CodeTimer>();
  private get countdownKey(): string { return this.method === 'phone' ? `phone:${this.phone}` : 'email'; }
  private pageVisible = false;
  private readonly visibilitySubscription: Subscription;
  private viewSubscriptions?: Subscription;
  private codePreparation?: AbortController;
  private pendingCodeFailure?: () => 'sendCodeFailed' | 'smsDailyLimit' | undefined;
  get preparingCode(): boolean { return !!this.codePreparation; }
  sendingCode = false;
  private destroyed = false;

  private loginRequest?: LoginRequest;
  private loadingRequest?: LoginRequest;
  private profileFailure?: { epoch: number; cause: unknown; wait?: CodeTimer };
  choosingEmail = false;
  get socialPending(): boolean { return !!this.loginRequest || this.sendingCode; }
  // Keep code login available during a native WeChat preflight, including a hung plugin.
  get codeBusy(): boolean { return this.socialPending && this.loginRequest?.provider !== 'wechat'; }
  get emailNeedsWechatBinding(): boolean { return this.authService.emailNeedsWechatBinding; }
  get wechatNeedsBinding(): boolean { return this.authService.wechatNeedsBinding; }
  get title(): string {
    if (this.emailNeedsWechatBinding) return 'ACCOUNT.BIND_WECHAT';
    if (this.wechatNeedsBinding) return 'ACCOUNT.BIND_EMAIL';
    return this.registering ? 'ACCOUNT.REGISTER' : 'ACCOUNT.LOGIN';
  }
  socialMessage = '';
  loginStatus: '' | 'ACCOUNT.SESSION_ENDED' | 'ACCOUNT.EMAIL_LOGIN_FAILED'
    | 'ACCOUNT.SESSION_SAVE_FAILED' | 'ACCOUNT.SESSION_RESTORE_FAILED' = '';
  USER_AGREEMENT = CONFIG.USER_AGREEMENT;
  PRIVACY_POLICY = CONFIG.PRIVACY_POLICY;

  constructor(
    private authService: AuthService,
    private userService: UserService,
    private noticeService: NoticeService,
    private navCtrl: NavController,
    private modalCtrl: ModalController,
    private dataService: DataService,
    private shareInvitation: DeviceV2ShareInvitationService,
    private route: ActivatedRoute,
    private readonly cd: ChangeDetectorRef,
    private readonly visibility: AppVisibilityService,
    private readonly platform?: Platform,
  ) {
    void this.loadGithubReturnName();
    this.visibilitySubscription = visibility.active.subscribe(active => {
      this.syncCountdown();
      if (active) {
        this.showExpiryIfNeeded();
        const failed = this.pendingCodeFailure;
        this.pendingCodeFailure = undefined;
        if (this.canPresent && !this.socialPending) {
          const message = failed?.();
          if (message) void this.noticeService.showToast(message);
        }
        this.loginRequest?.resume?.();
      }
    });
  }

  // Two Android test packages can handle the same registered callback. Use
  // the actual launcher label without enumerating other apps or delaying login.
  private async loadGithubReturnName(): Promise<void> {
    const app = await installedBetaApp();
    if (!app || this.destroyed) return;
    this.githubReturnName = app.name;
    this.cd.markForCheck();
  }

  ionViewWillEnter(): void {
    if (this.destroyed) return;
    const region = getServiceRegion();
    if (this.region !== region) {
      this.endEmailBinding();
      this.region = region;
      this.phoneAvailable = region === 'China';
      this.registrationAgreed = false;
      this.selectedMethod = this.phoneAvailable ? 'phone' : 'email';
      this.phone = this.email = '';
      this.cooldowns.clear();
    } else if (this.bindingDraft && (!this.wechatNeedsBinding || this.bindingDraft.epoch !== this.dataService.sessionEpoch)) {
      this.endEmailBinding();
    }
    if (!this.pageVisible) {
      this.pageVisible = true;
      this.loginStatus = '';
      const subscriptions = this.viewSubscriptions = new Subscription();
      this.listenForRegistrationBack(subscriptions);
      // A browser callback can finish on the existing /login route. Navigating
      // to that same route after expiry may never trigger another Ionic entry.
      subscriptions.add(this.dataService.authDataChanged.subscribe(() => this.showExpiryIfNeeded()));
      // The GitHub callback can commit credentials before the first /me read fails.
      // Keep a cached error tied to that login even across Ionic page re-entry.
      subscriptions.add(this.dataService.userLoadError?.subscribe(cause => {
        if (cause !== this.profileFailure?.cause) this.rememberProfileFailure(cause);
      }));
      this.showExpiryIfNeeded();
    }
    this.syncCountdown();
  }

  @ViewChild(IonContent, { read: ElementRef }) private content?: ElementRef<HTMLIonContentElement>;
  private keyboardOpen = false;
  private beforeKeyboard?: {
    width: number; height: number; shrunk: boolean;
    scroll?: HTMLElement; top?: number; frame?: number;
  };

  // Android adjustResize can leave ion-content scrolled after dismissing
  // the IME even when the input stays focused. Remember the original offset
  // before the resize, never an account value or the suggested address.
  rememberScroll(event: Event): void {
    const input = event.target;
    if (!isKeyboardInput(input) || !this.canPresent ||
        this.beforeKeyboard?.shrunk || !this.content?.nativeElement.getScrollElement) return;
    const saved: NonNullable<typeof this.beforeKeyboard> = {
      width: window.innerWidth, height: window.innerHeight, shrunk: false,
    };
    this.beforeKeyboard = saved;
    void this.content.nativeElement.getScrollElement().then(scroll => {
      if (this.beforeKeyboard !== saved || saved.shrunk) return;
      saved.scroll = scroll;
      saved.top = scroll.scrollTop;
    }).catch(() => { if (this.beforeKeyboard === saved) this.cancelScrollRestore(); });
  }

  keepManualScroll(): void {
    const saved = this.beforeKeyboard;
    if (!saved?.shrunk) return this.cancelScrollRestore();
    // Retain the full viewport height until the keyboard actually closes.
    // Switching fields can resize it again and must not re-arm auto scroll.
    saved.scroll = undefined;
    saved.top = undefined;
  }

  cancelScrollRestore(): void {
    const frame = this.beforeKeyboard?.frame;
    if (frame != null) cancelAnimationFrame(frame);
    this.beforeKeyboard = undefined;
  }

  private readonly onLoginResize = () => {
    const saved = this.beforeKeyboard;
    if (!saved) return;
    if (!this.canPresent || window.innerWidth !== saved.width) return this.cancelScrollRestore();
    const shrink = saved.height - window.innerHeight;
    if (shrink > 100) saved.shrunk = true;
    if (!saved.shrunk || shrink > 2 || saved.frame != null) return;
    saved.frame = requestAnimationFrame(() => {
      if (this.beforeKeyboard !== saved) return;
      saved.frame = undefined;
      if (window.innerHeight + 2 < saved.height) return;
      if (this.canPresent && window.innerWidth === saved.width && saved.scroll &&
          saved.top != null && saved.scroll.scrollTop > saved.top) saved.scroll.scrollTop = saved.top;
      this.cancelScrollRestore();
    });
  };

  private resetModeKeyboard(): void {
    // A shared editor can keep the IME open across inline form switches.
    const saved = this.beforeKeyboard;
    if (saved?.shrunk && window.innerHeight + 2 < saved.height) return this.keepManualScroll();
    if (this.keyboardOpen && !isKeyboardInput(document.activeElement)) this.keyboardOpen = false;
    this.cancelScrollRestore();
  }

  private listenForRegistrationBack(subscriptions: Subscription): void {
    const platform = this.platform;
    if (!platform) return;
    window.addEventListener('resize', this.onLoginResize);
    subscriptions.add(() => {
      window.removeEventListener('resize', this.onLoginResize);
      this.keyboardOpen = false;
      this.cancelScrollRestore();
    });
    subscriptions.add(platform.keyboardDidShow.subscribe(() => { this.keyboardOpen = true; }));
    subscriptions.add(platform.keyboardDidHide.subscribe(() => { this.keyboardOpen = false; }));
    // Registration shares /login. Ionic overlays and menus go first, then
    // this inline view, then ViewService's route pop at priority 1.
    subscriptions.add(platform.backButton.subscribeWithPriority(2, next => {
      if (subscriptions.closed || !this.canPresent || !this.registering ||
          this.emailNeedsWechatBinding || this.wechatNeedsBinding) {
        next();
        return;
      }
      const field = document.activeElement;
      if (this.keyboardOpen && isKeyboardInput(field)) {
        this.keyboardOpen = false;
        field.blur();
        return;
      }
      // The same guard as the header consumes Back while auth is in flight.
      this.setRegistration(false);
    }));
  }

  private showExpiryIfNeeded(): void {
    if (!this.canPresent || !this.dataService.takeSessionExpiryNotice()) return;
    this.cancelCodePreparation();
    this.endEmailBinding();
    this.registering = this.registrationAgreed = false;
    this.loginStatus = 'ACCOUNT.SESSION_ENDED';
    this.cooldowns.clear();
    this.phone = this.email = '';
    this.socialMessage = '';
  }

  ionViewWillLeave(): void {
    this.closeEmailMenu();
    this.pageVisible = false;
    this.viewSubscriptions?.unsubscribe();
    this.cancelCodePreparation();
    this.cancelPendingLogin();
    this.syncCountdown();
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    this.cancelCodePreparation();
    this.cancelPendingLogin();
    this.viewSubscriptions?.unsubscribe();
    this.visibilitySubscription.unsubscribe();
    this.stopCountdownTimer();
  }

  openSettings(): void {
    this.navCtrl.navigateForward('/settings', {
      queryParams: { from: 'login' },
    });
  }

  openSharedDevices(): void {
    void this.navCtrl.navigateForward('/share-manager');
  }

  private returnAfterLogin(): void {
    void returnAfterLogin(this.navCtrl, this.route.snapshot.queryParamMap, this.shareInvitation.hasPending);
  }

  setRegistration(active: boolean): void {
    if (this.socialPending || this.wechatNeedsBinding || this.emailNeedsWechatBinding || this.registering === active) return;
    this.cancelCodePreparation();
    this.closeEmailMenu();
    this.resetModeKeyboard();
    this.registering = active;
    this.registrationAgreed = false;
    this.socialMessage = '';
    this.loginStatus = '';
    this.code = '';
    this.syncCountdown();
  }

  selectMethod(method: CodeMethod): void {
    if (this.codeBusy || !this.phoneAvailable || this.wechatNeedsBinding || this.method === method) return;
    this.cancelCodePreparation();
    this.closeEmailMenu();
    this.resetModeKeyboard();
    this.selectedMethod = method;
    this.socialMessage = '';
    if (this.loginStatus === 'ACCOUNT.EMAIL_LOGIN_FAILED') this.loginStatus = '';
    this.code = '';
    this.syncCountdown();
  }

  private validRecipient(): boolean {
    if (this.emailEditPending) return false;
    const sms = this.method === 'phone';
    if (sms ? /^1[3-9]\d{9}$/.test(this.phone) : /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(this.email)) return true;
    void this.noticeService.showToast(sms ? 'needValidPhone' : 'needValidEmail');
    return false;
  }

  private completeCode(value: string): boolean {
    if (this.method === 'phone') return /^\d{6}$/.test(value);
    const length = value.trim().length;
    return length >= 4 && length <= 6;
  }

  pasteEmailCode(event: ClipboardEvent): void {
    if (this.method !== 'email' || this.codeBusy || event.defaultPrevented || !event.cancelable) return;
    const input = event.currentTarget;
    if (!(input instanceof HTMLInputElement) || input.readOnly || input.disabled) return;
    if (input.value && (input.selectionStart !== 0 || input.selectionEnd !== input.value.length)) return;
    // Trim before maxlength can drop the final digit. Forms owns expiry and validation.
    const raw = event.clipboardData?.getData('text/plain');
    if (!raw) return;
    const code = raw.trim();
    if (code === raw || !this.completeCode(code)) return;
    event.preventDefault();
    input.value = code;
    input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste', data: code }));
  }

  private validCodeEntry(): boolean {
    if (this.emailEditPending) return false;
    // A tap or a keyboard submit may precede the next timer tick.
    this.syncCountdown();
    if (this.expiredEntry) return false;
    if (this.completeCode(this.code)) return true;
    void this.noticeService.showToast(this.method === 'phone' ? 'needSmsCode' : 'needVerifyCode');
    return false;
  }

  // 发送验证码
  async sendCode(event: Event) {
    event.preventDefault();
    if (!this.canPresent || this.preparingCode || this.socialPending || this.emailNeedsWechatBinding
      || (this.wechatNeedsBinding && !this.choosingEmail)) return;
    this.syncCountdown();
    if (this.countdown > 0) return;

    if (!this.validRecipient()) return;

    const method = this.method;
    const recipient = method === 'phone' ? this.phone : this.email;
    let validity = method === 'phone' ? SMS_VALIDITY_SECONDS : 0;
    let retryAfterSeconds = 0;
    let installationLimit = false;
    const visit = this.viewSubscriptions;
    const epoch = this.dataService.sessionEpoch;
    const scope = captureAuthSessionScope();
    const task = this.codePreparation = new AbortController();
    const current = () => !task.signal.aborted && !this.destroyed && this.method === method
      && recipient === (method === 'phone' ? this.phone : this.email)
      && this.dataService.sessionEpoch === epoch && isAuthSessionScopeCurrent(scope);
    this.cd.markForCheck();
    try {
      // Give a same-turn leave/destroy time to retire this request before HTTP.
      await Promise.resolve();
      if (!this.canPresent || !current()) return;
      const guard = {
        signal: task.signal,
        canSend: () => current() && this.canPresent && !this.socialPending && !this.emailEditPending,
        onCodeLifetime: (seconds: number) => { validity = seconds; },
        onCodeRateLimited: (seconds: number, daily: boolean) => {
          retryAfterSeconds = seconds;
          installationLimit = daily;
        },
        onSending: () => {
          this.codePreparation = undefined;
          this.sendingCode = true;
          this.cd.markForCheck();
        },
      };
      const result = method === 'phone' ? await this.authService.sendPhoneCode(recipient, guard)
        : await this.authService.sendEmailCode(recipient, guard);
      // A hidden page retains the deadline for an accepted POST, without a timer.
      if (!current()) return;
      if (result === true) {
        const received = codeTime();
        this.resetRecipientCode(method);
        const minutes = validity % 60 === 0;
        this.codeHints[method] = validity ? {
          remainingMs: codeTimer(validity * 1000, received, 'validity'),
          duration: minutes ? validity / 60 : validity,
          label: minutes ? 'ACCOUNT.CODE_MINUTES' : 'ACCOUNT.CODE_SECONDS',
        } : { duration: 0, label: 'ACCOUNT.CODE_EMAIL_HINT' };
        this.startCountdown(CODE_COOLDOWN_MS, false, received);
      } else if (retryAfterSeconds) {
        // No new code was issued. Keep any previous code and its original expiry.
        this.startCountdown(retryAfterSeconds * 1000, installationLimit);
      }
      if (this.canPresent && !this.loginRequest) {
        const sent = method === 'phone' ? 'smsCodeSent' : 'codeSent';
        const limited = installationLimit ? 'smsDailyLimit' : 'codeRateLimited';
        void this.noticeService.showToast(result === true ? sent : retryAfterSeconds ? limited : 'sendCodeFailed');
      } else if (this.sendingCode && result !== true && !this.loginRequest
        && this.pageVisible && this.viewSubscriptions === visit && !this.visibility.active.value) {
        // Only the original form may explain a failed POST after resume. Never replay it.
        if (!retryAfterSeconds) {
          this.pendingCodeFailure = () => current() ? 'sendCodeFailed' : undefined;
        } else if (installationLimit) {
          const daily = this.cooldowns.get('sms-installation');
          this.pendingCodeFailure = () => current() && daily && this.cooldowns.get('sms-installation') === daily
            && daily() > 0 ? 'smsDailyLimit' : undefined;
        }
      }
    } finally {
      if (this.codePreparation === task) this.codePreparation = undefined;
      if (!task.signal.aborted) this.sendingCode = false;
      if (!this.destroyed) this.cd.markForCheck();
    }
  }

  cancelCodePreparation(): void {
    this.pendingCodeFailure = undefined;
    const task = this.codePreparation;
    if (!task) return;
    this.codePreparation = undefined;
    task.abort();
    if (!this.destroyed) this.cd.markForCheck();
  }

  private get canPresent(): boolean {
    return !this.destroyed && this.pageVisible && this.visibility.active.value;
  }

  // UI only: authoritative send limits remain on the existing Auth service.
  startCountdown(durationMs = CODE_COOLDOWN_MS, installationLimit = false, received = codeTime()) {
    if (this.destroyed) return;
    this.cooldowns.set(installationLimit ? 'sms-installation' : this.countdownKey, codeTimer(durationMs, received, 'cooldown'));
    this.syncCountdown();
  }

  private clearCodeHint(): void {
    this.codeHints = {};
  }

  private syncCountdown(): void {
    const now = codeTime();
    let wait = 0;
    // Expire inactive recipients too, even if the clock jumps back before
    // the user switches back. Only the SMS installation limit spans numbers.
    const recipient = this.countdownKey;
    for (const [key, timer] of this.cooldowns) {
      const remaining = timer(now);
      if (!remaining) this.cooldowns.delete(key);
      else if (key === recipient || (key === 'sms-installation' && this.method === 'phone')) {
        wait = Math.max(wait, remaining);
      }
    }
    for (const hint of Object.values(this.codeHints)) {
      if (hint?.remainingMs && !hint.remainingMs(now)) {
        delete hint.remainingMs;
        hint.duration = 0;
        hint.label = 'ACCOUNT.CODE_EXPIRED';
      }
    }
    if (!this.canPresent) {
      this.stopCountdownTimer();
      return;
    }
    this.countdown = Math.ceil(wait / 1000);
    // Wake the existing UI clock for /me without delaying code delivery or starting a read.
    const waitingForProfile = this.hasFailedProfile && this.profileFailure?.wait?.(now);
    if (this.countdown === 0 && !this.codeHints[this.method]?.remainingMs && !waitingForProfile) {
      this.stopCountdownTimer();
    } else if (this.countdownTimer === undefined) {
      this.countdownTimer = setInterval(() => this.syncCountdown(), 1000);
    }
    this.cd.markForCheck();
  }

  private stopCountdownTimer(): void {
    if (this.countdownTimer === undefined) return;
    clearInterval(this.countdownTimer);
    this.countdownTimer = undefined;
  }

  async login() {
    if (!this.canPresent || this.codeBusy || this.emailNeedsWechatBinding
      || (this.wechatNeedsBinding && !this.choosingEmail)) return;
    if (!this.validRecipient()) return;

    if (this.registering && !this.registrationAgreed) return;
    if (this.choosingEmail) {
      await this.completeWechatLogin(false);
      return;
    }
    if (!this.validCodeEntry()) return;
    // A deliberate code login supersedes a pending provider preflight.
    await this.submitLogin(this.method);
  }

  async openUrl(url, title) {
    const modal = await this.modalCtrl.create({
      component: DocPage,
      backdropDismiss: false,
      componentProps: {
        docTitle: title,
        docUrl: url,
      },
    });

    modal.present();
  }

  async loginWithGithub(): Promise<void> {
    if (!this.canPresent || this.socialPending || this.emailNeedsWechatBinding || this.wechatNeedsBinding) return;
    if (this.registering) return;
    if (this.hasFailedProfile) return this.restoreSession();
    if (!this.authService.githubLoginSupported) {
      this.socialMessage = 'ACCOUNT.GITHUB_NATIVE_ONLY';
      this.cd.markForCheck();
      return;
    }
    await this.submitLogin('github');
  }

  async loginWithWechat(): Promise<void> {
    if (!this.canPresent || this.socialPending || this.emailNeedsWechatBinding || this.wechatNeedsBinding) return;
    if (this.registering) return;
    await this.submitLogin('wechat');
  }

  async bindWechatForLogin(): Promise<void> {
    if (!this.canPresent || this.socialPending || !this.emailNeedsWechatBinding) return;
    await this.submitLogin('bindWechat');
  }

  chooseEmailBinding(choosing: boolean): void {
    if (this.socialPending || !this.wechatNeedsBinding) return;
    this.cancelCodePreparation();
    this.closeEmailMenu();
    this.choosingEmail = choosing;
    this.clearCodeHint();
    this.code = '';
    this.syncCountdown();
  }

  cancelBinding(): void {
    if (this.socialPending) return;
    this.resetBinding();
  }

  private resetBinding(): void {
    this.cancelCodePreparation();
    this.authService.cancelEmailWechatBinding();
    this.endEmailBinding();
    this.syncCountdown();
    this.socialMessage = '';
  }

  // Back to the same choice keeps the draft. A new authorization starts from
  // the original login address, with the existing resend cooldown intact.
  private endEmailBinding(): void {
    this.closeEmailMenu();
    this.bindingDraft = undefined;
    this.choosingEmail = false;
    this.clearCodeHint();
    this.code = '';
  }

  async completeWechatLogin(skipEmail: boolean): Promise<void> {
    if (!this.canPresent || this.socialPending) return;
    if (!this.wechatNeedsBinding) {
      this.cancelBinding();
      await this.noticeService.showToast('wechatAuthorizationExpired');
      return;
    }
    if (!skipEmail && (!this.choosingEmail || !this.validCodeEntry())) return;
    await this.submitLogin(skipEmail ? 'skipEmail' : 'bindEmail');
  }

  get canRestoreSession(): boolean {
    return this.dataService.canRetryAuthRestore;
  }

  private currentProfileSession(): boolean {
    const auth = this.dataService.auth;
    const binding = auth && getAuthSessionBinding(auth);
    return !!binding && this.dataService.isAuthCommitted && this.authService.isLogin()
      && binding.isCurrent() && isAuthSessionScopeCurrent(binding.scope);
  }

  private rememberProfileFailure(cause: unknown): void {
    const delay = profileRetryDelayMs(cause);
    this.profileFailure = delay !== undefined && this.currentProfileSession() && !this.dataService.auth?.uuid
      ? { epoch: this.dataService.sessionEpoch, cause, wait: delay ? codeTimer(delay, codeTime(), 'cooldown') : undefined }
      : undefined;
    this.syncCountdown();
  }

  private get hasFailedProfile(): boolean {
    return !!this.profileFailure && this.profileFailure.epoch === this.dataService.sessionEpoch
      && !this.dataService.auth?.uuid && this.currentProfileSession();
  }

  get canRetryProfile(): boolean {
    return this.hasFailedProfile && !this.profileFailure?.wait?.();
  }

  async restoreSession(): Promise<void> {
    if (!this.canPresent || this.socialPending || this.registering
      || this.emailNeedsWechatBinding || this.wechatNeedsBinding) return;
    if (this.canRetryProfile) await this.submitLogin('profile');
    else if (this.canRestoreSession) await this.submitLogin('restore');
  }

  private cancelPendingLogin(): void {
    const previous = this.loginRequest;
    this.loginRequest = undefined;
    previous?.resume?.();
  }

  // Native auth and profile reads may finish while the WebView is paused.
  // Resume only the original continuation. Never resubmit a code or OAuth request.
  private async waitForForeground(request: LoginRequest): Promise<void> {
    while (this.loginRequest === request && !this.visibility.active.value) {
      await new Promise<void>(resolve => { request.resume = resolve; });
      request.resume = undefined;
    }
  }

  private async submitLogin(provider: LoginRequest['provider']): Promise<void> {
    this.cancelCodePreparation();
    this.cancelPendingLogin();
    this.loginStatus = '';
    const request: LoginRequest = this.loginRequest = { provider, epoch: this.dataService.sessionEpoch };
    // Backgrounding leaves this attempt in charge of its storage work. Leaving
    // the route, changing region or starting a new attempt revokes that right.
    const scope = captureAuthSessionScope();
    const owns = () => this.loginRequest === request && this.pageVisible && !this.destroyed
      && isAuthSessionScopeCurrent(scope);
    let saveFailed = false;
    const guard: LoginGuard = { isCurrent: owns, onPersistenceError: () => { saveFailed = true; } };
    const current = (committed = false) => owns() && this.visibility.active.value
      && this.dataService.sessionEpoch === (committed ? request.epoch + 1 : request.epoch)
      && (!committed || this.authService.isLogin());
    this.socialMessage = '';
    this.cd.markForCheck();
    try {
      if (provider === 'wechat') {
        const unavailable = await wechatAvailability({
          native: Capacitor.isNativePlatform(),
          platform: Capacitor.getPlatform(),
          pluginAvailable: Capacitor.isPluginAvailable('Wechat'),
          guard,
        });
        if (!current()) return;
        if (unavailable) {
          this.socialMessage = unavailable;
          return;
        }
      }
      this.loadingRequest = request;
      await this.noticeService.showLoading(provider === 'bindWechat' ? 'wechatBinding' : 'login');
      if (!current()) return;
      // Presenting the overlay can cross the original verification deadline.
      if ((provider === 'email' || provider === 'phone' || provider === 'bindEmail') && !this.validCodeEntry()) return;
      if (provider === 'profile') {
        if (!this.canRetryProfile) return;
        // This is a read on the original epoch, with no new login or authorization.
        const loaded = await this.userService.getAllInfo();
        await this.dismissLogin(request);
        if (!this.visibility.active.value) await this.waitForForeground(request);
        if (loaded && current() && this.currentProfileSession() && this.dataService.auth?.uuid?.trim()) {
          this.returnAfterLogin();
        }
        return;
      }
      if (provider === 'github') {
        // The browser callback completes authentication in ViewService.
        if (!await this.authService.loginWithGithub()) {
          if (!this.visibility.active.value) await this.waitForForeground(request);
          if (current()) await this.noticeService.showToast('githubLoginFailed');
        }
        return;
      }
      const reportSaveFailure = () => {
        if (!owns() || this.dataService.sessionEpoch !== request.epoch + 1 || !saveFailed) return false;
        // Binding completed on the server. A rejected local write consumed its
        // epoch, so return to the login form instead of offering the stale ticket.
        if (provider === 'bindWechat' || provider === 'bindEmail' || provider === 'skipEmail') {
          this.resetBinding();
        }
        this.loginStatus = 'ACCOUNT.SESSION_SAVE_FAILED';
        return true;
      };
      if (provider === 'bindWechat') {
        const result = await this.authService.bindWechatForLogin(guard);
        if (!this.visibility.active.value) await this.waitForForeground(request);
        if (result !== 'success') {
          if (reportSaveFailure() || !current()) return;
          if (result === 'expired') this.authService.cancelEmailWechatBinding();
          await this.noticeService.showToast({
            expired: 'emailBindingExpired', cancelled: 'wechatBindingCancelled',
            not_installed: 'wechatNotInstalled', unsupported: 'wechatNativeOnly',
            conflict: 'wechatBindingConflict', failed: 'wechatBindingFailed',
          }[result]);
          return;
        }
      } else if (provider === 'bindEmail' || provider === 'skipEmail') {
        const result = provider === 'skipEmail' ? await this.authService.completeWechatLogin(undefined, undefined, guard)
          : await this.authService.completeWechatLogin(this.email.trim(), this.code.trim(), guard);
        if (!this.visibility.active.value) await this.waitForForeground(request);
        if (result !== 'success') {
          if (reportSaveFailure() || !current()) return;
          if (result === 'expired') {
            this.endEmailBinding();
            this.syncCountdown();
          }
          await this.noticeService.showToast({
            expired: 'wechatAuthorizationExpired', conflict: 'emailBindingConflict',
            failed: provider === 'skipEmail' ? 'wechatLoginFailed' : 'emailBindingFailed',
          }[result]);
          return;
        }
      } else {
        const result = provider === 'restore' ? await this.dataService.retryAuthRestore(owns)
          : provider === 'wechat' ? await this.authService.loginWithWechat(guard)
          : provider === 'phone' ? await this.authService.loginWithPhoneCode(this.phone, this.code, guard)
          : await this.authService.loginWithEmailCode(this.email.trim(), this.code.trim(), guard);
        if (!this.visibility.active.value) await this.waitForForeground(request);
        if (result !== true) {
          if (reportSaveFailure()) return;
          if (provider === 'restore') {
            if (owns() && this.canRestoreSession) this.loginStatus = 'ACCOUNT.SESSION_RESTORE_FAILED';
            return;
          }
          if (!current()) return;
          if (result === 'review_required') {
            await this.noticeService.showToast('phoneAccountReviewRequired');
          } else if (this.emailNeedsWechatBinding || this.wechatNeedsBinding) {
            this.registering = this.registrationAgreed = false;
            this.endEmailBinding();
          } else if (provider === 'wechat') {
            this.socialMessage = 'ACCOUNT.NOTICE.wechatLoginFailed';
          } else if (provider === 'phone') {
            await this.noticeService.showToast('phoneLoginFailed');
          } else {
            this.loginStatus = 'ACCOUNT.EMAIL_LOGIN_FAILED';
          }
          return;
        }
      }

      if (current(true)) {
        this.registering = this.registrationAgreed = false;
        this.endEmailBinding();
        await this.userService.getAllInfo();
        await this.dismissLogin(request);
        if (!this.visibility.active.value) await this.waitForForeground(request);
        if (current(true)) this.returnAfterLogin();
      }
    } catch (error) {
      if (current()) {
        if (provider === 'wechat') {
          this.socialMessage = 'ACCOUNT.NOTICE.wechatLoginFailed';
        } else if (provider === 'email') {
          this.loginStatus = 'ACCOUNT.EMAIL_LOGIN_FAILED';
        } else if (provider === 'restore') {
          this.loginStatus = 'ACCOUNT.SESSION_RESTORE_FAILED';
        } else if (provider === 'profile') {
          this.rememberProfileFailure(error);
        } else {
          await this.noticeService.showToast({
            phone: 'phoneLoginFailed', github: 'githubLoginFailed', bindWechat: 'wechatBindingFailed',
            bindEmail: 'emailBindingFailed', skipEmail: 'wechatLoginFailed',
          }[provider]);
        }
      }
    } finally {
      await this.dismissLogin(request);
      // A rejected restored session may stay on /login without a new Ionic entry.
      if (owns() && this.dataService.sessionEpoch === request.epoch + 2 && !this.authService.isLogin()) {
        this.showExpiryIfNeeded();
      }
      if (this.loginRequest === request) {
        this.loginRequest = undefined;
        if (!this.destroyed) this.cd.markForCheck();
      }
    }
  }

  private async dismissLogin(request: LoginRequest): Promise<void> {
    if (this.loadingRequest !== request) return;
    this.loadingRequest = undefined;
    // A dismissed overlay should never lock the page or consume a new attempt.
    try { await this.noticeService.hideLoading(); } catch { /* already dismissed */ }
  }
}
