import {
  ChangeDetectionStrategy, ChangeDetectorRef, Component, ElementRef, HostListener, OnDestroy, ViewChild,
} from '@angular/core';
import {
  IonBackButton, IonButton, IonButtons, IonContent, IonHeader, IonTitle, IonToolbar,
} from '@ionic/angular/standalone';
import { esp8266LabEnabled } from '../esp8266-lab';
import { sendEsp8266Setup, type SetupOutcome } from './esp8266-setup';

const feedback: Record<SetupOutcome, string> = {
  disabled: '当前环境无法进行实验配网，请使用支持此功能的 Android 实验版。',
  invalid: '请检查 43 位配网码、无线网络名称和 8 至 63 位的 WPA2 密码。',
  unverified: '未能验证这块板，尚未发送 Wi-Fi 密码。请核对配网码和热点，重新开窗后再试。',
  unknown: '已尝试发送，未收到有效回执。请先看板上指示灯，避免重复发送。',
  received: '板子已收到配置，正在尝试联网。请检查指示灯，再切回常用网络。设备上线和定时需另行确认。',
};

@Component({
  standalone: true,
  selector: 'app-esp8266-provision',
  imports: [IonBackButton, IonButton, IonButtons, IonContent, IonHeader, IonTitle, IonToolbar],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <ion-header><ion-toolbar>
      <ion-buttons slot="start"><ion-back-button defaultHref="/tools" /></ion-buttons>
      <ion-title>ESP8266 实验配网</ion-title>
    </ion-toolbar></ion-header>
    <ion-content>
      <main>
        @if (enabled) {
          <h2>首次连接 Wi-Fi</h2>
          <p>仅适用于已写入点灯 ESP8266 实验固件、尚未配网的板子。</p>
          <ol>
            <li>开机时按住配网键 3 秒，指示灯慢闪后松开。</li>
            <li>用系统设置连接板卡标签上的 BL8266 热点，选择保持连接。若手机自动切网，请暂时关闭移动数据。</li>
            <li>在开窗后的 2 分钟内，填入板卡配网码和要连接的 2.4 GHz 网络。请勿输入 DeviceKey。</li>
          </ol>
          <div #fields>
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
          <p class="hint">指示灯常亮表示 Wi-Fi 已连接。快闪表示本次未完成，请排查后重新开窗。</p>
        }
        <p role="status" aria-live="polite">{{ status }}</p>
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
  readonly enabled = esp8266LabEnabled();
  status = this.enabled ? '' : feedback.disabled;
  busy = false;
  private generation = 0;
  private visible = true;

  constructor(private readonly cd: ChangeDetectorRef) {}

  async submit(code: HTMLInputElement, name: HTMLInputElement, password: HTMLInputElement): Promise<void> {
    if (!this.enabled || this.busy || !this.visible || document.hidden) return;
    this.busy = true;
    this.status = '';
    const epoch = ++this.generation;
    const request = sendEsp8266Setup(code.value, name.value, password.value,
      () => this.generation === epoch && this.visible && !document.hidden);
    code.value = name.value = password.value = '';
    const outcome = await request;
    this.busy = false;
    if (this.generation === epoch) this.status = feedback[outcome];
    this.cd.markForCheck();
  }

  @HostListener('document:visibilitychange')
  onVisibility(): void {
    if (document.hidden) this.clear();
  }

  ionViewWillEnter(): void { this.visible = true; }
  ionViewWillLeave(): void { this.visible = false; this.clear(); }
  ngOnDestroy(): void { this.visible = false; this.clear(); }

  private clear(): void {
    this.generation++;
    this.fields?.nativeElement.querySelectorAll('input').forEach(input => { input.value = ''; });
    if (this.busy) this.status = '页面已切换，配置结果待确认。请先查看板上指示灯。';
  }
}
