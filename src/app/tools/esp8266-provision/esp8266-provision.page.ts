import {
  ChangeDetectionStrategy, ChangeDetectorRef, Component, ElementRef, HostListener, inject, InjectionToken,
  OnDestroy, ViewChild,
} from '@angular/core';
import {
  IonBackButton, IonButton, IonButtons, IonContent, IonHeader, IonTitle, IonToolbar,
} from '@ionic/angular/standalone';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { AppVisibilityService } from '../../core/services/app-visibility.service';
import { esp8266LabEnabled } from '../esp8266-lab';
import { sendEsp8266Setup, type SetupOutcome } from './esp8266-setup';

export const ESP8266_SETUP = new InjectionToken('ESP8266 setup', {
  providedIn: 'root',
  factory: () => ({ enabled: esp8266LabEnabled, send: sendEsp8266Setup }),
});

const feedback: Record<SetupOutcome, string> = {
  disabled: '当前环境无法进行实验配网，请使用支持此功能的 Android 实验版。',
  invalid: '请核对 43 位配网码、Wi-Fi 名称（最多 32 字节）和密码（8 至 63 个半角字母、数字、符号或空格）。',
  unverified: '尚未发送 Wi-Fi 密码。请确认手机仍连着这块板的热点，核对配网码和剩余时间。',
  unknown: '已尝试发送，未收到有效回执。请先确认板子是否已连上目标网络，切勿重复发送。',
  received: '板子已收到配置，正在尝试连接 Wi-Fi。请切回常用网络。设备上线和定时需另行确认。',
};

@Component({
  standalone: true,
  selector: 'app-esp8266-provision',
  imports: [IonBackButton, IonButton, IonButtons, IonContent, IonHeader, IonTitle, IonToolbar],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <ion-header><ion-toolbar>
      <ion-buttons slot="start"><ion-back-button defaultHref="/home/tools" /></ion-buttons>
      <ion-title>ESP8266 实验配网</ion-title>
    </ion-toolbar></ion-header>
    <ion-content>
      <main>
        @if (enabled) {
          @if (review) {
            <h2>上次配网结果</h2>
          } @else {
            <h2>首次连接 Wi-Fi</h2>
            <p>仅适用于已写入点灯 ESP8266 实验固件、尚未配网的板子。</p>
            <ol>
              <li>免按键版首次上电会自动开启热点，持续 2 分钟。按键版请在开机时按住配网键 3 秒，指示灯慢闪后松开。</li>
              <li>在系统设置中连接本板的 BL8266- 热点，提示无互联网时仍保持连接。热点密码和下方的配网码不同。</li>
              <li>在热点关闭前，输入本板配网码和要连接的 2.4 GHz Wi-Fi 信息。请勿输入 DeviceKey。</li>
            </ol>
            <div #fields (input)="status = ''">
              <label>板卡配网码<input #code type="password" autocomplete="off" maxlength="64"
                spellcheck="false" placeholder="标签上独立的 43 位配网码" [disabled]="busy" /></label>
              <label>Wi-Fi 名称<input #name type="text" autocapitalize="off" autocomplete="off"
                spellcheck="false" maxlength="64" placeholder="最多 32 字节" [disabled]="busy" /></label>
              <label>Wi-Fi 密码<input #password type="password" autocomplete="new-password"
                maxlength="64" placeholder="WPA2 网络密码" [disabled]="busy" /></label>
            </div>
            <ion-button expand="block" [disabled]="busy" (click)="submit(code, name, password)">
              {{ busy ? '正在验证并发送…' : '验证板卡并发送' }}
            </ion-button>
          }
        }
        <p role="status" aria-live="polite">{{ status }}</p>
        @if (enabled) {
          <p class="hint">发送后请先等 25 秒。免按键版不使用指示灯，请在路由器的在线设备中核对。按键版指示灯常亮表示已连上 Wi-Fi。</p>
          @if (review) {
            <ion-button expand="block" fill="outline" (click)="review = false; status = ''">已核对，返回配网表单</ion-button>
          }
        }
      </main>
    </ion-content>
  `,
  styles: `
    main { max-width: 34rem; margin: auto; padding: 1rem 1.25rem; line-height: 1.55; }
    h2 { margin: .25rem 0 .5rem; font-size: 1.3rem; font-weight: 600; }
    ol { padding-inline-start: 1.35rem; }
    li + li { margin-top: .3rem; }
    label, input { display: block; width: 100%; }
    label { margin-top: .9rem; font-size: .95rem; }
    input { margin-top: .35rem; padding: .8rem; border-radius: .7rem; font-size: 1rem;
      border: 1px solid var(--ion-color-medium); background: var(--ion-background-color); color: inherit; }
    ion-button { margin: 1.4rem 0 .8rem; }
    .hint { font-size: .9rem; color: var(--ion-color-step-650, currentColor); }
  `,
})
export class Esp8266ProvisionPage implements OnDestroy {
  @ViewChild('fields') private fields?: ElementRef<HTMLElement>;
  private readonly setup = inject(ESP8266_SETUP);
  private readonly app = inject(AppVisibilityService);
  readonly enabled = this.setup.enabled();
  status = this.enabled ? '' : feedback.disabled;
  busy = false;
  review = false;
  private current?: AbortController;
  private visible = true;
  private destroyed = false;

  constructor(private readonly cd: ChangeDetectorRef) {
    this.app.active.pipe(takeUntilDestroyed()).subscribe(active => {
      if (!active) this.clear();
    });
  }

  async submit(code: HTMLInputElement, name: HTMLInputElement, password: HTMLInputElement): Promise<void> {
    const present = () => this.visible && !document.hidden && this.app.active.value;
    if (!this.enabled || this.busy || this.review || !present()) return;
    this.busy = true;
    this.status = '';
    const controller = this.current = new AbortController();
    const request = this.setup.send(code.value, name.value, password.value, present, controller.signal);
    code.value = name.value = password.value = '';
    const outcome = await request;
    if (this.destroyed) return;
    this.current = undefined;
    this.busy = false;
    // An authenticated SET can still be in flight after the phone leaves the AP.
    this.review = outcome === 'unknown' || outcome === 'received';
    this.status = feedback[outcome];
    this.cd.markForCheck();
  }

  @HostListener('document:visibilitychange')
  onVisibility(): void {
    if (document.hidden) this.clear();
  }

  ionViewWillEnter(): void { this.visible = true; }
  ionViewWillLeave(): void { this.visible = false; this.clear(); }
  ngOnDestroy(): void { this.destroyed = true; this.visible = false; this.clear(); }

  private clear(): void {
    this.current?.abort();
    this.fields?.nativeElement.querySelectorAll('input').forEach(input => {
      if (input.value) this.status = '为保护配网信息，离开页面后已清空输入。请核对热点后重新填写。';
      input.value = '';
    });
    if (!this.destroyed) this.cd.markForCheck();
  }
}
