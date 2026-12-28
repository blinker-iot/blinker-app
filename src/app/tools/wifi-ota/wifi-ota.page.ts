import {
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  NgZone,
  OnDestroy,
  OnInit,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { OtaExamples } from '../ota/ota-examples';
import {
  Capacitor,
  CapacitorHttp,
  type HttpResponse,
  type PluginListenerHandle,
} from '@capacitor/core';

import {
  IonBackButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonTitle,
  IonToolbar,
  ToastController,
} from '@ionic/angular/standalone';
import {
  Mdns,
  type MdnsErrorEvent,
  type MdnsService,
  type MdnsWatchEvent,
} from 'capacitor-mdns';
import { formatBytes } from '../ota/ota-protocol';
import { SignedOta } from './signed-ota';

type WifiOtaState =
  | 'idle'
  | 'preparing'
  | 'uploading'
  | 'verifying'
  | 'success'
  | 'error'
  | 'cancelled';

interface WifiOtaTarget {
  id: string;
  name: string;
  hostname?: string;
  host: string;
  port: number;
  uploadPath: string;
  username: string;
  password: string;
  txt: Record<string, string>;
}

interface DiscoveryScan {
  listeners: PluginListenerHandle[];
  watchStarted: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

interface HttpUpload {
  request?: XMLHttpRequest;
  awaitingResponse: boolean;
}

interface UploadResponse {
  status: number;
  body: string;
}

const MDNS_REQUEST = {
  type: '_arduino._tcp.',
  domain: 'local.',
  addressFamily: 'any' as const,
};
const MAX_FIRMWARE_SIZE = 64 * 1024 * 1024;
const TARGET_STORAGE_KEY = 'wifiOtaTarget';

@Component({
  selector: 'app-wifi-ota',
  templateUrl: './wifi-ota.page.html',
  styleUrls: ['./wifi-ota.page.scss'],
  standalone: true,
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [
    OtaExamples,
    FormsModule,
    IonBackButton,
    IonButtons,
    IonContent,
    IonHeader,
    IonTitle,
    IonToolbar,
  ],
})
export class WifiOtaPage implements OnInit, OnDestroy {
  firmwareFile?: File;
  targets: WifiOtaTarget[] = [];
  selectedTargetId = '';

  host = '';
  port = 65280;
  uploadPath = '/sketch';
  username = 'arduino';
  password = 'password';
  useHttps = false;
  timeoutSeconds = 60;
  passwordVisible = false;

  state: WifiOtaState = 'idle';
  progress = 0;
  protected unconfirmedUpload = false;
  statusMessage = '请选择固件并填写目标地址';
  statusDetail = '';

  readonly isNative = Capacitor.isNativePlatform();
  readonly formatBytes = formatBytes;
  readonly signed = new SignedOta();
  signedMode = false;

  // Every page uses the same native type/domain. Keep the owner visible
  // through teardown so a replacement can await its final unwatch.
  private static scanOwner?: WifiOtaPage;
  private scan?: DiscoveryScan;
  private scanTransition = Promise.resolve();
  private discoveredTarget?: WifiOtaTarget;
  private activeUpload?: HttpUpload;
  private destroyed = false;

  constructor(
    private zone: NgZone,
    private cdr: ChangeDetectorRef,
    private toastController: ToastController
  ) {}

  ngOnInit(): void {
    this.restoreTarget();
    if (this.signed.android && this.signed.supported) {
      this.signedMode = !this.host;
      void this.signed.refresh().then(() => {
        if (this.destroyed) return;
        if (this.signed.receipt || !this.signed.checked) this.signedMode = true;
        this.cdr.markForCheck();
      });
    }
  }

  selectMode(signed: boolean): void {
    if (this.isBusy || this.isScanning || signed === this.signedMode) return;
    this.signedMode = signed;
    if (signed) void this.signed.refresh();
  }

  get isBusy(): boolean {
    return this.signed.busy || ['preparing', 'uploading', 'verifying'].includes(this.state);
  }

  get isScanning(): boolean {
    return !!this.scan;
  }

  get canUpload(): boolean {
    return (
      !this.destroyed &&
      !!this.firmwareFile &&
      !this.signedMode &&
      !!this.host.trim() &&
      this.validPort &&
      !this.isBusy
    );
  }

  get canCancelUpload(): boolean {
    return !!this.activeUpload?.request && this.isBusy && !this.destroyed;
  }

  get validPort(): boolean {
    return (
      Number.isInteger(Number(this.port)) &&
      Number(this.port) >= 1 &&
      Number(this.port) <= 65535
    );
  }

  get targetPreview(): string {
    try {
      return this.buildTargetUrl();
    } catch {
      return '目标地址待完善';
    }
  }

  async chooseFirmware(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file || this.destroyed || this.isBusy) return;

    if (!file.name.toLowerCase().endsWith('.bin')) {
      await this.showToast('请选择 .bin 固件文件');
      return;
    }
    if (!file.size) {
      await this.showToast('固件文件为空');
      return;
    }
    if (file.size > MAX_FIRMWARE_SIZE) {
      await this.showToast('固件文件不能超过 64 MB');
      return;
    }

    this.firmwareFile = file;
    this.resetStatus('固件已就绪，请确认 OTA 目标');
  }

  clearFirmware(): void {
    if (this.isBusy) return;
    this.firmwareFile = undefined;
    this.resetStatus('请选择固件并填写目标地址');
  }

  async toggleDiscovery(): Promise<void> {
    if (this.isScanning) await this.stopDiscovery();
    else await this.startDiscovery();
  }

  async startDiscovery(): Promise<void> {
    if (this.destroyed || this.isBusy || this.signedMode) return;
    if (!this.isNative) {
      this.resetStatus('自动发现不可用', '浏览器不支持 mDNS 扫描，请手动填写设备地址', 'error');
      return;
    }

    // Retire the old selection before awaiting native listener cleanup.
    this.replaceTargets([]);
    const previous = WifiOtaPage.scanOwner;
    if (previous && previous !== this && previous.isScanning) {
      previous.replaceTargets([]);
      if (previous.state === 'idle') previous.resetStatus('已停止搜索局域网 OTA 设备');
    }
    const stopping = (previous ?? this).stopDiscovery(false);
    const scan: DiscoveryScan = { listeners: [], watchStarted: false };
    WifiOtaPage.scanOwner = this;
    this.scan = scan;
    this.resetStatus('正在搜索局域网 OTA 设备…', '通过 _arduino._tcp mDNS 服务发现');

    // Native watch/unwatch share a service key. Register only after the old
    // watch and both handles have settled, including any late registration.
    const opening = stopping.then(() => this.openDiscovery(scan));
    this.scanTransition = opening.catch(() => undefined); // cleanup also runs after partial setup
    try {
      await opening;
    } catch (error) {
      if (this.scan !== scan) return;
      this.replaceTargets([]);
      const detail = this.errorMessage(error);
      this.resetStatus('自动发现不可用', detail, 'error');
      const closing = this.stopDiscovery(false);
      const cleanup = this.scanTransition;
      await closing;
      if (cleanup === this.scanTransition && !WifiOtaPage.scanOwner && !this.destroyed && !this.isBusy && !this.signedMode) {
        await this.showToast(detail);
      }
    }
  }

  private async openDiscovery(scan: DiscoveryScan): Promise<void> {
    if (this.scan !== scan) return;
    scan.listeners.push(await Mdns.addListener('discover', event => {
      if (this.scan !== scan || !this.isArduinoService(event.service)) return;
      this.zone.run(() => this.handleDiscovery(event));
    }));
    if (this.scan !== scan) return;
    scan.listeners.push(await Mdns.addListener('error', event => {
      if (this.scan !== scan || !this.isArduinoError(event)) return;
      this.zone.run(() => this.handleDiscoveryError(event));
    }));
    if (this.scan !== scan) return;

    await Mdns.watch(MDNS_REQUEST);
    scan.watchStarted = true;
    if (this.scan !== scan) return;
    scan.timer = setTimeout(() => {
      if (this.scan === scan) void this.stopDiscovery();
    }, 8000);
  }

  async stopDiscovery(updateStatus = true): Promise<void> {
    const scan = this.scan;
    if (!scan || WifiOtaPage.scanOwner !== this) return this.scanTransition;
    this.scan = undefined;
    if (scan.timer !== undefined) clearTimeout(scan.timer);

    const closing = this.scanTransition.then(async () => {
      if (scan.watchStarted) await Mdns.unwatch(MDNS_REQUEST).catch(() => undefined);
      await Promise.all(scan.listeners.map(handle => handle.remove().catch(() => undefined)));
    });
    this.scanTransition = closing;
    await closing;

    if (closing !== this.scanTransition || WifiOtaPage.scanOwner !== this) return;
    WifiOtaPage.scanOwner = undefined;
    if (updateStatus && !this.destroyed && !this.isBusy && this.state === 'idle') {
      this.resetStatus(
        this.targets.length ? `发现 ${this.targets.length} 台 OTA 设备` : '未发现 OTA 设备',
        this.targets.length ? '选择设备可自动填入连接参数' : '可在下方手动填写 IP 地址'
      );
    }
  }

  selectTarget(target: WifiOtaTarget): void {
    if (this.destroyed || this.isBusy || this.signedMode || !this.targets.includes(target)) return;
    this.discoveredTarget = target;
    this.selectedTargetId = target.id;
    this.host = target.host;
    this.port = target.port;
    this.uploadPath = target.uploadPath;
    this.username = target.username;
    this.password = target.password;
    this.resetStatus(`已选择 ${target.name}`);
  }

  connectionEdited(targetChanged = false): void {
    if (this.destroyed || this.isBusy || this.signedMode) return;
    if (targetChanged) {
      this.selectedTargetId = '';
      if (this.discoveredTarget) {
        // A different destination must not inherit Basic auth. When only
        // the port, path or scheme changed, we still rely on the mDNS host.
        this.clearTargetCredentials();
        if (this.host.trim() !== this.discoveredTarget.host) this.discoveredTarget = undefined;
      }
    }
    if (this.isScanning && !targetChanged) return;
    // Keep actionable errors while editing settings for the same endpoint.
    if (!targetChanged && this.state === 'error' && !this.unconfirmedUpload) {
      this.progress = 0;
      return;
    }
    this.resetStatus(this.firmwareFile ? '固件已就绪，请确认 OTA 目标' : '请选择固件并填写目标地址');
  }

  toggleHttps(): void {
    if (this.destroyed || this.isBusy || this.signedMode) return;
    this.useHttps = !this.useHttps;
    this.connectionEdited(true);
  }

  async upload(): Promise<void> {
    if (!this.canUpload || !this.firmwareFile || this.activeUpload) return;

    let targetUrl: string;
    try {
      targetUrl = this.buildTargetUrl();
    } catch (error) {
      await this.showToast(this.errorMessage(error));
      return;
    }

    try {
      this.saveTarget();
    } catch {
      // No request has started. Keep any warning from an earlier transfer.
      this.resetStatus('本次固件未发送', '无法保存 OTA 目标，请检查本机存储后重试。', 'error');
      return;
    }
    const attempt: HttpUpload = { awaitingResponse: false };
    this.activeUpload = attempt;
    this.unconfirmedUpload = false;
    const file = this.firmwareFile;
    this.setState(
      'preparing',
      3,
      '正在准备固件',
      `${this.firmwareFile.name} · ${formatBytes(this.firmwareFile.size)}`
    );

    try {
      if (this.isScanning) await this.stopDiscovery(false);
      if (attempt !== this.activeUpload) return;
      this.setState('uploading', 8, '正在连接 OTA 设备', targetUrl);
      const response = this.isNative
        ? await this.uploadNative(targetUrl, file, attempt)
        : await this.uploadBrowser(targetUrl, file, attempt);
      if (attempt !== this.activeUpload) return;
      // A response confirms the HTTP exchange, not the image that booted.
      attempt.awaitingResponse = false;
      if (response.status !== 200) {
        throw new Error(
          `HTTP ${response.status}：${response.body || '设备拒绝升级'}`
        );
      }

      this.setState(
        'success',
        100,
        '固件已上传',
        '请在设备重启后核对运行版本，确认升级是否生效。'
      );
    } catch (error) {
      if (attempt !== this.activeUpload) return;
      this.unconfirmedUpload = attempt.awaitingResponse;
      this.setState(
        'error',
        this.progress,
        attempt.awaitingResponse ? '无法确认设备是否已收到固件' : '固件上传失败',
        attempt.awaitingResponse ? '请先核对设备状态和运行版本，再决定是否重新上传。' : this.errorMessage(error)
      );
    } finally {
      if (attempt === this.activeUpload) this.activeUpload = undefined;
    }
  }

  cancelUpload(): void {
    const request = this.activeUpload?.request;
    if (!request || !this.isBusy) return;
    this.activeUpload = undefined;
    request.abort();
    this.unconfirmedUpload = true;
    this.setState('cancelled', this.progress, '已停止本机上传',
      '无法确认设备是否已收到固件。请先核对设备运行版本，再决定是否重新上传。');
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    const request = this.activeUpload?.request;
    this.activeUpload = undefined;
    request?.abort();
    void this.stopDiscovery(false);
  }

  private clearTargetCredentials(): void {
    this.username = '';
    this.password = '';
    this.passwordVisible = false;
  }

  private replaceTargets(targets: WifiOtaTarget[]): void {
    this.targets = targets;
    if (!this.discoveredTarget || targets.includes(this.discoveredTarget)) return;

    this.discoveredTarget = undefined;
    this.selectedTargetId = '';
    this.host = '';
    this.port = 65280;
    this.uploadPath = '/sketch';
    this.clearTargetCredentials();
    this.resetStatus('原 OTA 设备已移除或变更，请重新选择设备或手动填写地址', '', 'error');
  }

  private handleDiscovery(result: MdnsWatchEvent): void {
    if (this.destroyed || !this.isScanning) return;
    // The watch already scopes type/domain. A removal may only carry the
    // instance name. Only ignore a duplicate of a still-listed resolution.
    const id = result.service.name?.toLowerCase();
    const target = this.serviceToTarget(result.service);
    if (result.action === 'resolved' && target && this.targets.some(item => this.sameResolution(item, target))) return;
    const next = this.targets.filter(item => {
      if (item.id === id) return false;
      if (result.action === 'removed' && id) return true;
      return !target || item.host !== target.host || item.port !== target.port;
    });
    if (result.action === 'resolved' && target && id) next.push(target);
    this.replaceTargets(next.sort((left, right) => left.name.localeCompare(right.name, 'zh-CN')));
    this.cdr.detectChanges();
  }

  private sameResolution(a: WifiOtaTarget, b: WifiOtaTarget): boolean {
    // A new fallback address can trigger another resolution. Compare the
    // preferred endpoint and announcement, never the user's edited fields.
    return a.id === b.id && a.name === b.name && a.hostname === b.hostname &&
      a.host === b.host && a.port === b.port && a.uploadPath === b.uploadPath &&
      a.username === b.username && a.password === b.password &&
      Object.keys(a.txt).length === Object.keys(b.txt).length &&
      Object.keys(a.txt).every(key => Object.prototype.hasOwnProperty.call(b.txt, key) && a.txt[key] === b.txt[key]);
  }

  private handleDiscoveryError(event: MdnsErrorEvent): void {
    if (event.code !== 'MDNS_WATCH_FAILED') {
      this.resetStatus(this.statusMessage, this.errorMessage(event));
      this.cdr.detectChanges();
      return;
    }

    this.replaceTargets([]);
    this.resetStatus('自动发现不可用', this.errorMessage(event), 'error');
    void this.stopDiscovery(false);
  }

  private serviceToTarget(service: MdnsService): WifiOtaTarget | undefined {
    const host =
      service.ipv4Addresses?.[0] ||
      service.ipv6Addresses?.[0] ||
      (service.hostname || '').replace(/\.$/, '');
    const port = Number(service.port || 65280);
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535)
      return undefined;

    const txt = service.txtRecord || {};
    const uploadPath = this.txtValue(
      txt,
      ['upload_path', 'uploadPath', 'path'],
      '/sketch'
    );
    return {
      id: service.name?.toLowerCase(),
      name: service.name || service.hostname || `${host}:${port}`,
      hostname: service.hostname,
      host,
      port,
      uploadPath: this.normalizePath(uploadPath),
      username: this.txtValue(txt, ['username', 'user'], 'arduino'),
      password: this.txtValue(txt, ['password', 'pass'], 'password'),
      txt,
    };
  }

  private async uploadNative(url: string, file: File, attempt: HttpUpload): Promise<UploadResponse> {
    const base64 = await this.readFileAsBase64(file);
    if (attempt !== this.activeUpload) throw new Error('上传已取消');
    this.setState(
      'uploading',
      10,
      '正在发送固件',
      '原生网络传输进行中，请保持在当前页面'
    );

    if (attempt !== this.activeUpload) throw new Error('上传已取消');
    attempt.awaitingResponse = true;
    const response: HttpResponse = await CapacitorHttp.request({
      url,
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(file.size),
        ...this.authorizationHeaders(),
      },
      data: base64,
      dataType: 'file',
      responseType: 'text',
      connectTimeout: 15000,
      readTimeout: Math.max(10, Number(this.timeoutSeconds) || 60) * 1000,
      disableRedirects: true,
    });

    return { status: response.status, body: this.responseText(response.data) };
  }

  private uploadBrowser(url: string, file: File, attempt: HttpUpload): Promise<UploadResponse> {
    return new Promise((resolve, reject) => {
      const request = new XMLHttpRequest();
      attempt.request = request;
      request.open('POST', url, true);
      request.timeout = Math.max(10, Number(this.timeoutSeconds) || 60) * 1000;
      request.responseType = 'text';
      request.setRequestHeader('Content-Type', 'application/octet-stream');
      for (const [key, value] of Object.entries(this.authorizationHeaders())) {
        request.setRequestHeader(key, value);
      }

      request.upload.onprogress = (event) => {
        if (attempt !== this.activeUpload || !event.lengthComputable || !event.total) return;
        this.zone.run(() => {
          const sentPercent = Math.floor((event.loaded / event.total) * 100);
          this.progress = 10 + Math.floor(sentPercent * 0.75);
          this.statusMessage = `正在发送固件 ${sentPercent}%`;
          this.statusDetail = `${formatBytes(event.loaded)} / ${formatBytes(
            event.total
          )}`;
          this.cdr.detectChanges();
        });
      };
      request.onload = () =>
        resolve({ status: request.status, body: request.responseText.trim() });
      request.onerror = () =>
        reject(new Error('无法连接 OTA 设备；浏览器模式还需设备允许跨域请求'));
      request.ontimeout = () =>
        reject(new Error(`上传超时（${this.timeoutSeconds} 秒）`));
      request.onabort = () => reject(new Error('上传已取消'));
      if (attempt !== this.activeUpload) throw new Error('上传已取消');
      request.send(file);
      attempt.awaitingResponse = true;
    });
  }

  private buildTargetUrl(): string {
    const host = this.host.trim();
    if (!host) throw new Error('请输入 OTA 设备地址');
    if (!this.validPort) throw new Error('端口必须在 1–65535 之间');

    const urlHost =
      host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
    const path = this.normalizePath(this.uploadPath)
      .split('/')
      .map((part, index) => (index === 0 ? '' : encodeURIComponent(part)))
      .join('/');
    const url = new URL(
      `${this.useHttps ? 'https' : 'http'}://${urlHost}:${Number(
        this.port
      )}${path}`
    );
    return url.toString();
  }

  private normalizePath(path: string): string {
    const value = String(path || '/sketch').trim() || '/sketch';
    return value.startsWith('/') ? value : `/${value}`;
  }

  private authorizationHeaders(): Record<string, string> {
    if (!this.username || !this.password) return {};
    const bytes = new TextEncoder().encode(`${this.username}:${this.password}`);
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return { Authorization: `Basic ${btoa(binary)}` };
  }

  private readFileAsBase64(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const value = String(reader.result || '');
        resolve(
          value.includes(',') ? value.slice(value.indexOf(',') + 1) : value
        );
      };
      reader.onerror = () => reject(reader.error || new Error('读取固件失败'));
      reader.readAsDataURL(file);
    });
  }

  private txtValue(
    record: Record<string, string>,
    keys: string[],
    fallback: string
  ): string {
    for (const key of keys) {
      const value = record[key];
      if (value !== undefined && value !== null && String(value).trim())
        return String(value).trim();
    }
    return fallback;
  }

  private saveTarget(): void {
    localStorage.setItem(
      TARGET_STORAGE_KEY,
      JSON.stringify({
        host: this.host.trim(),
        port: Number(this.port),
        uploadPath: this.normalizePath(this.uploadPath),
        username: this.username,
        useHttps: this.useHttps,
        timeoutSeconds: Number(this.timeoutSeconds),
      })
    );
  }

  private restoreTarget(): void {
    try {
      const saved = JSON.parse(
        localStorage.getItem(TARGET_STORAGE_KEY) || '{}'
      );
      this.host = typeof saved.host === 'string' ? saved.host : '';
      this.port = Number(saved.port) || 65280;
      this.uploadPath =
        typeof saved.uploadPath === 'string' ? saved.uploadPath : '/sketch';
      this.username =
        typeof saved.username === 'string' ? saved.username : 'arduino';
      this.useHttps = !!saved.useHttps;
      this.timeoutSeconds = Number(saved.timeoutSeconds) || 60;
    } catch {
      // Invalid legacy settings are ignored.
    }
  }

  private responseText(value: unknown): string {
    if (typeof value === 'string') return value.trim();
    if (value === undefined || value === null) return '';
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }

  private setState(
    state: WifiOtaState,
    progress: number,
    message: string,
    detail = ''
  ): void {
    if (this.destroyed) return;
    this.state = state;
    this.progress = progress;
    this.statusMessage = message;
    this.statusDetail = detail;
    this.cdr.detectChanges();
  }

  private resetStatus(message: string, detail = '', state: 'idle' | 'error' = 'idle'): void {
    this.state = state;
    this.progress = 0;
    this.statusMessage = message;
    this.statusDetail = this.unconfirmedUpload
      ? [detail, '上次上传结果未确认，请先核对上次目标设备的运行版本，再决定是否重新上传。'].filter(Boolean).join(' ')
      : detail;
  }

  private isArduinoService(service: MdnsService): boolean {
    return (
      service.type.toLowerCase() === MDNS_REQUEST.type &&
      (service.domain || 'local.').toLowerCase() === MDNS_REQUEST.domain
    );
  }

  private isArduinoError(event: MdnsErrorEvent): boolean {
    if (event.type && event.type.toLowerCase() !== MDNS_REQUEST.type)
      return false;
    if (event.domain && event.domain.toLowerCase() !== MDNS_REQUEST.domain)
      return false;
    return true;
  }

  private errorMessage(error: unknown): string {
    const message =
      error instanceof Error
        ? error.message
        : typeof error === 'object' && error && 'message' in error
        ? String(error.message || '未知错误')
        : String(error || '未知错误');
    if (/permission|denied|ACCESS_LOCAL_NETWORK/i.test(message))
      return '缺少局域网访问权限，请在系统设置中授权后重试';
    if (/cleartext.*not permitted/i.test(message))
      return '系统阻止了 HTTP 明文连接，请改用 HTTPS 或检查网络权限';
    if (
      /failed to connect|connection refused|network is unreachable/i.test(
        message
      )
    )
      return '无法连接 OTA 设备，请确认手机与设备在同一网络';
    if (/timeout|timed out/i.test(message))
      return `上传超时（${this.timeoutSeconds} 秒）`;
    return message;
  }

  private async showToast(message: string): Promise<void> {
    const toast = await this.toastController.create({
      message,
      duration: 2200,
      position: 'bottom',
    });
    await toast.present();
  }
}
