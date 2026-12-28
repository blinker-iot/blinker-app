import { Component, EventEmitter, Input, OnDestroy, Output, signal } from '@angular/core';
import { Clipboard } from '@capacitor/clipboard';
import { IonButton, IonButtons, IonContent, IonHeader, IonTitle, IonToolbar, NavController } from '@ionic/angular/standalone';
import type { BlinkerDevice } from '../../../core/model/device.model';
import { DataService } from '../../../core/services/data.service';
import { UserService } from '../../../core/services/user.service';
import { OriginalLayoutApplyService, type TemplateApplication } from '../../../sections/device/device-uic/original-layout-apply.service';
import { requestTemplateKey, takeTemplateKeyRequest, templateSession } from '../../../sections/guide/key-device/official-template-request';
import { loadOfficialLayout, officialTemplates, type OfficialTemplate } from './official-templates';

@Component({
  selector: 'app-official-template-detail',
  standalone: true,
  templateUrl: 'official-template-detail.html',
  styleUrls: ['official-template-detail.scss'],
  imports: [IonButton, IonButtons, IonContent, IonHeader, IonTitle, IonToolbar],
})
export class OfficialTemplateDetailComponent implements OnDestroy {
  @Input({ required: true }) view!: { item: OfficialTemplate; opened: boolean };
  get item() { return this.view.item; }
  @Output() readonly closeDetail = new EventEmitter<void>();
  @Output() readonly enlarge = new EventEmitter<string>();
  readonly busy = signal(false);
  readonly message = signal('');
  readonly choices = signal<readonly BlinkerDevice[] | undefined>(undefined);
  readonly pending = signal<{ card: BlinkerDevice; name: string; plan: TemplateApplication } | undefined>(undefined);
  readonly applied = signal<BlinkerDevice | undefined>(undefined);
  private readonly session = templateSession(this.data);
  private readonly subscription = this.data.authDataChanged.subscribe(() => {
    if (!this.session()) {
      this.retire();
      this.closeDetail.emit();
    }
  });
  private active = true;
  private request?: AbortController;
  private layout?: string;

  constructor(private data: DataService, private users: UserService,
    private layouts: OriginalLayoutApplyService, private nav: NavController) {}

  private readonly current = () => this.active && this.view.opened && this.session();

  retire(): void {
    this.active = false;
    this.request?.abort();
    this.pending.set(undefined);
    this.choices.set(undefined);
    this.applied.set(undefined);
  }

  ngOnDestroy(): void {
    this.retire();
    this.subscription.unsubscribe();
  }

  private async run(work: () => Promise<void>, error: string, account = true): Promise<void> {
    if (!this.active || !this.view.opened || this.busy()) return;
    if (account && !this.current()) {
      this.message.set('请登录后重新打开此模板。');
      return;
    }
    this.busy.set(true);
    this.message.set('');
    try {
      await work();
    } catch {
      if (this.active) this.message.set(account && !this.session() ? '账号已变化，请重新打开模板。' : error);
    } finally {
      this.busy.set(false);
    }
  }

  private async read(): Promise<string> {
    if (this.layout) return this.layout;
    const request = this.request = new AbortController();
    const timeout = window.setTimeout(() => request.abort(), 8000);
    try {
      const value = await loadOfficialLayout(this.item, request.signal);
      if (!this.active || !this.view.opened || request.signal.aborted) throw new Error('TEMPLATE_CANCELLED');
      return this.layout = value;
    } finally {
      window.clearTimeout(timeout);
      this.request = undefined;
    }
  }

  enlargePicture(picture: OfficialTemplate['screenshot']): void {
    // A second click may arrive before Angular renders the disabled buttons.
    if (!this.active || !this.view.opened || this.busy()) return;
    const item = this.item;
    if (!officialTemplates.includes(item) || (picture !== item.screenshot && !item.projectImages.includes(picture))) return;
    this.enlarge.emit(picture.path);
  }

  copy() {
    return this.run(async () => {
      const string = await this.read();
      if (!this.active || !this.view.opened) return;
      await Clipboard.write({ string });
      if (this.active) this.message.set('已复制 ZIPSON');
    }, '未能复制，请检查模板和剪贴板权限。', false);
  }

  create() {
    return this.run(async () => {
      const zipson = await this.read();
      if (!this.current()) return;
      const info = requestTemplateKey(this.data, this.item.name, zipson);
      try {
        if (!await this.nav.navigateForward('/guide/key', { info })) throw new Error('GUIDE_CANCELLED');
        this.closeDetail.emit();
      } catch (error) {
        takeTemplateKeyRequest(info);
        throw error;
      }
    }, '未能打开授权码页面，请重试。');
  }

  existing() {
    return this.run(async () => {
      this.cancelChoice();
      await this.read();
      if (!this.current()) return;
      const previous = this.data.device;
      const loaded = await this.users.getAllInfo();
      if (!this.current()) return;
      const directory = this.data.device;
      if (!loaded || previous === directory || this.data.deviceLoadError.value !== null) throw new Error('DIRECTORY');
      this.choices.set(directory.list.map(id => directory.dict[id]).filter(card => this.layouts.templateTarget(card)));
    }, '无法读取最新设备列表，请检查连接后重试。');
  }

  choose(card: BlinkerDevice) {
    return this.run(async () => {
      if (!this.choices()?.includes(card) || !this.layout || !this.layouts.templateTarget(card)) {
        throw new Error('DEVICE_CHANGED');
      }
      const plan = await this.layouts.prepareTemplate(card, this.layout, this.current);
      if (!this.current()) return;
      if (!plan) throw new Error('TARGET_UNAVAILABLE');
      this.pending.set({ card, name: card.config.customName || card.deviceName, plan });
    }, '未能确认设备权限或原布局，请重新选择设备。');
  }

  cancelChoice(): void {
    this.message.set('');
    this.choices.set(undefined);
    this.pending.set(undefined);
  }

  apply() {
    return this.run(async () => {
      const choice = this.pending();
      if (!choice) return;
      this.cancelChoice();
      if (choice.name !== (choice.card.config.customName || choice.card.deviceName)
        || !await choice.plan.confirm()) throw new Error('TEMPLATE_CONFLICT');
      if (!this.current()) return;
      this.applied.set(choice.card);
      await this.openSaved();
    }, '未能保存。请核对设备权限、原布局和本机存储后重新选择。');
  }

  reopen() { return this.run(() => this.openSaved(), '已保存，请从设备列表打开。'); }

  private async openSaved(): Promise<void> {
    const card = this.applied();
    if (!card || !this.current()) return;
    try {
      if (this.layouts.templateTarget(card)
        && await this.nav.navigateForward('/device/' + encodeURIComponent(card.deviceName))) {
        this.closeDetail.emit();
        return;
      }
    } catch { /* Keep the successful local save. Only navigation may be retried. */ }
    if (this.current()) this.message.set('模板已保存，可重新打开设备或返回设备列表查看。');
  }
}
