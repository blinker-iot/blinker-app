import {
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  HostListener,
  NgZone,
  OnDestroy,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { OtaExamples } from '../ota/ota-examples';
import { Capacitor } from '@capacitor/core';
import { bleScanner, scanFailure } from '../../core/bluetooth/scan';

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
  BleClient,
  BleDevice,
  ConnectionPriority,
  ScanResult,
} from '@capacitor-community/bluetooth-le';
import {
  BLE_OTA_COMMAND_CHARACTERISTIC_UUID,
  BLE_OTA_FIRMWARE_CHARACTERISTIC_UUID,
  BLE_OTA_SERVICE_UUID,
  OTA_ACK_CRC_ERROR,
  OTA_ACK_INDEX_ERROR,
  OTA_ACK_OK,
  OTA_ACK_SIGNATURE_ERROR,
  OTA_ACK_START_ERROR,
  OTA_COMMAND_ACK,
  OTA_COMMAND_START_FILESYSTEM,
  OTA_COMMAND_START_FLASH,
  OTA_COMMAND_STOP,
  OTA_SECTOR_SIZE,
  buildCommandFrame,
  buildSectorPackets,
  bytesToDataView,
  dataViewToBytes,
  formatBytes,
  isValidCrcFrame,
  readUint16LE,
} from '../ota/ota-protocol';

type BleOtaState =
  | 'idle'
  | 'connecting'
  | 'starting'
  | 'uploading'
  | 'verifying'
  | 'unconfirmed'
  | 'success'
  | 'error'
  | 'cancelled';
type BleOtaUpdateType = 'flash' | 'filesystem';
type BleOtaScanPhase = 'idle' | 'requesting' | 'scanning' | 'stopping' | 'completed' | 'stopped' | 'failed';

interface OtaDevice extends BleDevice {
  localName?: string;
  rssi?: number;
  lastSeen: number;
}

interface CommandAck {
  commandId: number;
  status: number;
}

interface SectorAck {
  sectorIndex: number;
  status: number;
  expectedIndex: number;
}

const MAX_FIRMWARE_SIZE = 32 * 1024 * 1024;
const COMMAND_ACK_TIMEOUT = 15000;
const STOP_ACK_TIMEOUT = 45000;
class StopUnconfirmedError extends Error {}
const SECTOR_ACK_TIMEOUT = 15000;
const PACKET_WRITE_TIMEOUT = 15000;
const MAX_SECTOR_ATTEMPTS = 4;

@Component({
  selector: 'app-ble-ota',
  templateUrl: './ble-ota.page.html',
  styleUrls: ['./ble-ota.page.scss'],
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
export class BleOtaPage implements OnDestroy {
  devices: OtaDevice[] = [];
  selectedDevice?: OtaDevice;
  firmwareFile?: File;
  updateType: BleOtaUpdateType = 'flash';

  state: BleOtaState = 'idle';
  progress = 0;
  statusMessage = '请选择固件和 OTA 设备';
  statusDetail = '';
  bytesSent = 0;
  speed = 0;
  currentSector = 0;
  sectorCount = 0;
  isScanning = false;
  scanPhase: BleOtaScanPhase = 'idle';
  private scanError = '';
  connectingId = '';

  readonly isWeb = Capacitor.getPlatform() === 'web';
  readonly isAndroid = Capacitor.getPlatform() === 'android';
  readonly formatBytes = formatBytes;

  private initialized = false;
  private connectedId = '';
  private connectionEpoch = 0;
  private closing?: Promise<void>;
  private notificationsActive = false;
  private cancelRequested = false;
  private scanAbort?: AbortController;
  private scanSettled?: Promise<void>;
  private scanView = 0;
  private scanViewActive = true;
  private destroyed = false;
  private pendingCommand?: { commandId: number; resolve: (ack: CommandAck) => void };
  private pendingSector?: { sectorIndex: number; finalPacket: boolean; resolve: (ack: SectorAck) => void };
  private pendingWait?: { deadline: number; expire: () => void; reject: (error: Error) => void };

  constructor(
    private zone: NgZone,
    private cdr: ChangeDetectorRef,
    private toastController: ToastController
  ) {}

  get isBusy(): boolean {
    return ['connecting', 'starting', 'uploading', 'verifying'].includes(
      this.state
    );
  }

  get canUpload(): boolean {
    return !!this.firmwareFile && !!this.selectedDevice && !this.isBusy
      && !this.destroyed && this.scanViewActive && this.scanPhase !== 'failed'
      && this.scanPhase !== 'stopping' && this.scanPhase !== 'requesting';
  }

  get scanButtonLabel(): string {
    if (this.scanPhase === 'requesting') return this.isWeb ? '取消选择' : '取消扫描请求';
    if (this.scanPhase === 'stopping') return '正在停止扫描…';
    if (this.isScanning) return '停止扫描';
    // On short screens the result list can start below the fold.
    if (!this.isWeb) {
      if (this.scanPhase === 'completed') {
        return this.devices.length ? `发现 ${this.devices.length} 台 · 重新扫描` : '未发现设备 · 重新扫描';
      }
      if (this.scanPhase === 'stopped') return '已停止 · 重新扫描';
      if (this.scanPhase === 'failed') return '扫描失败 · 重试';
    }
    return this.isWeb ? '选择 OTA 设备' : '扫描 OTA 设备';
  }

  get scanSummary(): string {
    switch (this.scanPhase) {
      case 'requesting': return '正在准备扫描…';
      case 'scanning': return '正在发现设备…';
      case 'stopping': return '正在停止扫描…';
      case 'completed': return this.devices.length ? `扫描完成，发现 ${this.devices.length} 台 OTA 设备` : '扫描已完成，未发现 OTA 设备';
      case 'stopped': return '扫描已停止';
      case 'failed': return '扫描失败';
      default: return '等待扫描';
    }
  }

  get scanDetail(): string {
    switch (this.scanPhase) {
      case 'requesting': return '正在确认蓝牙可用状态';
      case 'stopping': return '正在等待扫描关闭确认';
      case 'completed': return this.devices.length ? '请选择设备后开始升级' : '请确认设备已进入 BLE OTA 模式后重新扫描';
      case 'stopped': return this.devices.length ? '已保留本次发现的设备' : '本次扫描已取消，可以重新扫描';
      case 'failed': return this.scanError;
      default: return '设备需运行兼容的 BLE OTA 固件';
    }
  }

  get speedText(): string {
    return this.speed ? `${formatBytes(this.speed)}/s` : '—';
  }

  async chooseFirmware(event: Event): Promise<void> {
    if (this.isBusy) return;
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;

    if (!file.name.toLowerCase().endsWith('.bin')) {
      await this.showToast('请选择 .bin 固件文件');
      return;
    }
    if (!file.size) {
      await this.showToast('固件文件为空');
      return;
    }
    if (file.size > MAX_FIRMWARE_SIZE) {
      await this.showToast('固件文件不能超过 32 MB');
      return;
    }

    this.firmwareFile = file;
    this.resetStatus('固件已就绪，请选择 OTA 设备');
  }

  clearFirmware(): void {
    if (this.isBusy) return;
    this.firmwareFile = undefined;
    this.resetStatus('请选择固件和 OTA 设备');
  }

  async toggleScan(): Promise<void> {
    if (this.scanAbort) await this.stopScan();
    else await this.startScan();
  }

  async startScan(): Promise<void> {
    if (this.isBusy || this.scanAbort || this.destroyed || !this.scanViewActive) return;
    const abort = new AbortController(); this.scanAbort = abort;
    const view = this.scanView;
    const visible = () => !this.destroyed && this.scanViewActive && view === this.scanView;
    const current = () => this.scanAbort === abort && visible() && !abort.signal.aborted;
    let settled!: () => void;
    this.scanSettled = new Promise<void>(resolve => { settled = resolve; });
    this.scanPhase = 'requesting';
    this.scanError = '';
    this.cdr.markForCheck();

    try {
      await this.ensureInitialized(current);
      if (!current()) return;
      this.devices = [];
      if (this.selectedDevice && this.state === 'idle') {
        this.resetStatus(this.firmwareFile ? '固件已就绪，请选择 OTA 设备' : '请选择固件和 OTA 设备');
      }
      this.selectedDevice = undefined;

      if (this.isWeb) {
        const device = await BleClient.requestDevice({
          services: [BLE_OTA_SERVICE_UUID],
        });
        if (!current()) return;
        const otaDevice: OtaDevice = { ...device, lastSeen: Date.now() };
        this.devices = [otaDevice];
        this.selectedDevice = otaDevice;
        this.resetStatus(`已选择 ${this.deviceName(otaDevice)}`);
        this.scanPhase = 'completed';
        return;
      }

      this.isScanning = true;
      this.scanPhase = 'scanning';
      this.cdr.markForCheck();
      await bleScanner.run([BLE_OTA_SERVICE_UUID], 12000, abort.signal, result => this.zone.run(() => {
        if (current()) this.upsertDevice(result);
      }));
      if (current()) this.scanPhase = 'completed';
    } catch (error) {
      if (this.scanAbort !== abort) return;
      this.isScanning = false;
      const code = error instanceof Error ? error.message : '';
      // Cancellation is acknowledged only after the coordinator closes its scan.
      // A close failure remains a failure even when cancellation was requested.
      if (abort.signal.aborted && code === 'BLE_SCAN_CANCELLED') return;
      if (!visible() && code !== 'BLE_SCAN_CLOSE_FAILED') return;
      const failure = scanFailure(error);
      const message = failure?.message ?? this.errorMessage(error);
      this.scanPhase = 'failed';
      this.scanError = failure?.detail ?? message;
      if (visible()) await this.showToast(message);
    } finally {
      if (this.scanAbort === abort) {
        if (abort.signal.aborted && this.scanPhase !== 'failed') this.scanPhase = 'stopped';
        this.scanAbort = undefined;
        this.scanSettled = undefined;
        this.isScanning = false;
        if (!this.destroyed) this.cdr.markForCheck();
      }
      settled();
    }
  }

  async stopScan(): Promise<void> {
    const abort = this.scanAbort;
    if (!abort) return;
    if (this.scanPhase !== 'failed') this.scanPhase = 'stopping';
    abort.abort();
    if (!this.destroyed) this.cdr.markForCheck();
    await this.scanSettled;
  }

  selectDevice(device: OtaDevice): void {
    if (this.isBusy) return;
    this.selectedDevice = device;
    this.resetStatus(`已选择 ${this.deviceName(device)}`);
  }

  async upload(): Promise<void> {
    if (!this.canUpload || !this.firmwareFile || !this.selectedDevice) return;

    // Never continue a pending tap on another view, target or file.
    const view = this.scanView, deviceId = this.selectedDevice.deviceId, file = this.firmwareFile;
    await this.stopScan();
    if (!this.canUpload || view !== this.scanView || this.scanAbort
        || this.selectedDevice?.deviceId !== deviceId || file !== this.firmwareFile) return;
    this.cancelRequested = false;
    this.bytesSent = 0;
    this.speed = 0;
    this.progress = 0;
    const startedAt = Date.now();

    try {
      this.setState(
        'connecting',
        0,
        '正在连接 OTA 设备',
        this.deviceName(this.selectedDevice)
      );
      await this.connect(this.selectedDevice);
      this.throwIfCancelled();

      const firmware = new Uint8Array(await this.firmwareFile.arrayBuffer());
      this.throwIfCancelled();
      const packetSize = await this.getPacketSize();
      this.throwIfCancelled();
      this.sectorCount = Math.ceil(firmware.byteLength / OTA_SECTOR_SIZE);
      this.setState(
        'starting',
        2,
        '正在启动 OTA 会话',
        `BLE 包大小 ${packetSize} 字节`
      );

      await this.sendCommand(
        this.updateType === 'filesystem'
          ? OTA_COMMAND_START_FILESYSTEM
          : OTA_COMMAND_START_FLASH,
        firmware.byteLength
      );
      await this.sendFirmware(firmware, packetSize, startedAt);

      this.throwIfCancelled();
      this.setState('verifying', 99, '设备正在校验固件', '请保持设备供电稳定');
      await this.sendCommand(OTA_COMMAND_STOP, undefined, STOP_ACK_TIMEOUT);

      const elapsedMs = Math.max(Date.now() - startedAt, 1);
      this.bytesSent = firmware.byteLength;
      this.speed = Math.round(firmware.byteLength / (elapsedMs / 1000));
      this.setState(
        'success',
        100,
        'OTA 升级完成',
        `已发送 ${formatBytes(firmware.byteLength)}，设备将自动重启`
      );
    } catch (error) {
      if (error instanceof StopUnconfirmedError) {
        this.setState(
          'unconfirmed',
          this.progress,
          '升级结果未确认',
          this.cancelRequested
            ? '已停止等待。请先核对设备当前版本，避免重复升级。'
            : '未收到最终确认。请先核对设备当前版本，避免重复升级。'
        );
      } else if (this.cancelRequested && this.state !== 'verifying') {
        this.setState(
          'cancelled',
          this.progress,
          '已取消传输',
          '本次升级未发送结束指令'
        );
      } else {
        this.setState(
          'error',
          this.progress,
          'OTA 升级失败',
          this.errorMessage(error)
        );
      }
    } finally {
      if (this.state !== 'success') await this.disconnect();
    }
  }

  async cancelUpload(): Promise<void> {
    if (!this.isBusy) return;
    this.cancelRequested = true;
    this.pendingWait?.reject(new Error('升级已取消'));
    await this.disconnect();
  }

  deviceName(device: OtaDevice): string {
    return device.localName || device.name || '未命名 OTA 设备';
  }

  signalIcon(rssi?: number): string {
    if (rssi === undefined || rssi < -88)
      return 'fa-light fa-signal-bars-slash';
    if (rssi < -74) return 'fa-light fa-signal-bars-weak';
    if (rssi < -60) return 'fa-light fa-signal-bars-fair';
    return 'fa-light fa-signal-bars-good';
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    this.scanViewActive = false;
    this.scanView++;
    this.cancelRequested = true;
    this.pendingWait?.reject(new Error('页面已关闭'));
    void this.stopScan();
    void this.disconnect();
  }

  ionViewDidEnter(): void { this.scanViewActive = true; }

  @HostListener('document:visibilitychange')
  checkTransferDeadline(): void {
    // Android may suspend WebView timers. A resume never starts another write.
    const wait = this.pendingWait;
    if (!document.hidden && wait && Date.now() >= wait.deadline) wait.expire();
  }

  ionViewWillLeave(): void {
    this.scanViewActive = false;
    this.scanView++;
    if (this.isBusy) void this.cancelUpload();
    void this.stopScan();
  }

  private async ensureInitialized(current: () => boolean = () => true): Promise<void> {
    if (!this.initialized) {
      await BleClient.initialize({ androidNeverForLocation: true });
      this.initialized = true;
    }

    if (!current()) return;
    const enabled = await BleClient.isEnabled();
    if (!current()) return;
    if (!enabled && this.isAndroid) await BleClient.requestEnable();
    else if (!enabled) throw new Error('请先打开蓝牙');
  }

  private upsertDevice(result: ScanResult): void {
    const id = result.device.deviceId;
    const current = this.devices.find((device) => device.deviceId === id);
    const next: OtaDevice = {
      ...(current || result.device),
      ...result.device,
      localName: result.localName || current?.localName,
      rssi: result.rssi ?? current?.rssi,
      lastSeen: Date.now(),
    };

    this.devices = [
      next,
      ...this.devices.filter((device) => device.deviceId !== id),
    ].sort((left, right) => (right.rssi ?? -999) - (left.rssi ?? -999));
    if (this.selectedDevice?.deviceId === id) this.selectedDevice = next;
    this.cdr.detectChanges();
  }

  private async connect(device: OtaDevice): Promise<void> {
    await this.ensureInitialized();
    this.throwIfCancelled();
    if (this.connectedId === device.deviceId && this.notificationsActive)
      return;
    await this.disconnect();
    this.throwIfCancelled();

    const epoch = ++this.connectionEpoch;
    this.connectingId = device.deviceId;
    try {
      await BleClient.connect(
        device.deviceId,
        (disconnectedId) =>
          this.zone.run(() => {
            if (epoch === this.connectionEpoch) this.handleDisconnect(disconnectedId);
          }),
        { timeout: 15000 }
      );
      this.connectedId = device.deviceId;
      this.throwIfCancelled();

      if (this.isAndroid) {
        await BleClient.requestConnectionPriority(
          device.deviceId,
          ConnectionPriority.CONNECTION_PRIORITY_HIGH
        ).catch(() => undefined);
      }

      this.throwIfCancelled();
      await BleClient.startNotifications(
        device.deviceId,
        BLE_OTA_SERVICE_UUID,
        BLE_OTA_COMMAND_CHARACTERISTIC_UUID,
        (value) => this.zone.run(() => {
          if (epoch === this.connectionEpoch) this.handleCommandNotification(value);
        })
      );
      this.throwIfCancelled();
      await BleClient.startNotifications(
        device.deviceId,
        BLE_OTA_SERVICE_UUID,
        BLE_OTA_FIRMWARE_CHARACTERISTIC_UUID,
        (value) => this.zone.run(() => {
          if (epoch === this.connectionEpoch) this.handleFirmwareNotification(value);
        })
      );
      this.throwIfCancelled();
      if (epoch !== this.connectionEpoch) throw new Error('OTA 设备连接已断开');
      this.notificationsActive = true;
    } finally {
      this.connectingId = '';
    }
  }

  private async disconnect(): Promise<void> {
    if (this.closing) return this.closing;
    const deviceId = this.connectedId;
    if (!deviceId) return;
    this.connectedId = '';
    this.connectionEpoch++;
    this.closing = this.closeDevice(deviceId).finally(() => { this.closing = undefined; });
    return this.closing;
  }

  private async closeDevice(deviceId: string): Promise<void> {
    if (this.notificationsActive) {
      await BleClient.stopNotifications(
        deviceId,
        BLE_OTA_SERVICE_UUID,
        BLE_OTA_COMMAND_CHARACTERISTIC_UUID
      ).catch(() => undefined);
      await BleClient.stopNotifications(
        deviceId,
        BLE_OTA_SERVICE_UUID,
        BLE_OTA_FIRMWARE_CHARACTERISTIC_UUID
      ).catch(() => undefined);
    }
    this.notificationsActive = false;
    await BleClient.disconnect(deviceId).catch(() => undefined);
  }

  private handleDisconnect(deviceId: string): void {
    if (deviceId !== this.connectedId) return;
    this.connectionEpoch++;
    this.connectedId = '';
    this.notificationsActive = false;
    this.pendingWait?.reject(new Error('OTA 设备连接已断开'));
    this.cdr.detectChanges();
  }

  private handleCommandNotification(value: DataView): void {
    const data = dataViewToBytes(value);
    if (
      data.byteLength < 20 ||
      !isValidCrcFrame(data) ||
      readUint16LE(data, 0) !== OTA_COMMAND_ACK
    )
      return;

    const ack: CommandAck = {
      commandId: readUint16LE(data, 2),
      status: readUint16LE(data, 4),
    };
    if (!this.pendingCommand || this.pendingCommand.commandId !== ack.commandId)
      return;

    const pending = this.pendingCommand;
    this.pendingCommand = undefined;
    pending.resolve(ack);
  }

  private handleFirmwareNotification(value: DataView): void {
    const data = dataViewToBytes(value);
    if (data.byteLength < 20 || !isValidCrcFrame(data)) return;

    const ack: SectorAck = {
      sectorIndex: readUint16LE(data, 0),
      status: readUint16LE(data, 2),
      expectedIndex: readUint16LE(data, 4),
    };
    if (
      !this.pendingSector ||
      this.pendingSector.sectorIndex !== ack.sectorIndex ||
      (ack.status === OTA_ACK_OK && !this.pendingSector.finalPacket)
    )
      return;

    const pending = this.pendingSector;
    this.pendingSector = undefined;
    pending.resolve(ack);
  }

  private async getPacketSize(): Promise<number> {
    if (!this.connectedId) return 20;
    const mtu = await BleClient.getMtu(this.connectedId).catch(() => 23);
    return Math.max(20, Math.min(510, mtu - 3));
  }

  private async sendFirmware(
    firmware: Uint8Array,
    packetSize: number,
    startedAt: number
  ): Promise<void> {
    // Count actual sends per sector, including visits after an index correction.
    // A device asking for the same index or alternating indices cannot reset the limit.
    const attempts = new Uint8Array(this.sectorCount);
    let sectorIndex = 0;
    while (sectorIndex < this.sectorCount) {
      this.throwIfCancelled();
      if (++attempts[sectorIndex] > MAX_SECTOR_ATTEMPTS) {
        throw new Error(`分片 ${sectorIndex + 1} 多次发送失败，请核对设备状态。`);
      }
      const start = sectorIndex * OTA_SECTOR_SIZE;
      const sector = firmware.subarray(start, start + OTA_SECTOR_SIZE);
      // Only an explicit CRC/index reply authorizes another send. A rejected
      // write, lost connection or missing ACK leaves the outcome uncertain.
      const ack = await this.sendSector(sectorIndex, sector, packetSize, firmware.byteLength, startedAt);
      if (ack.status === OTA_ACK_OK) {
        sectorIndex++;
      } else if (ack.status === OTA_ACK_INDEX_ERROR && ack.expectedIndex < this.sectorCount) {
        sectorIndex = ack.expectedIndex;
      } else if (ack.status !== OTA_ACK_CRC_ERROR || attempts[sectorIndex] === MAX_SECTOR_ATTEMPTS) {
        throw new Error(this.ackError(ack.status));
      }
    }
  }

  private async sendSector(
    sectorIndex: number,
    sector: Uint8Array,
    packetSize: number,
    totalBytes: number,
    startedAt: number
  ): Promise<SectorAck> {
    const packets = buildSectorPackets(sectorIndex, sector, packetSize);
    // Subscribe before writing so an immediate device response is not lost.
    // Only the final packet may produce a successful sector acknowledgement.
    const ack = new Promise<SectorAck>(resolve => {
      this.pendingSector = { sectorIndex, finalPacket: false, resolve };
    });
    let offset = 0;
    let lastRender = 0;
    try {
      for (let index = 0; index < packets.length; index++) {
        this.throwIfCancelled();
        if (!this.connectedId) throw new Error('OTA 设备连接已断开');
        if (!this.pendingSector) return ack; // Early CRC or index rejection.
        const packet = packets[index];
        const last = index === packets.length - 1;
        this.pendingSector.finalPacket = last;
        await this.waitForBle(() => BleClient.writeWithoutResponse(
          this.connectedId, BLE_OTA_SERVICE_UUID, BLE_OTA_FIRMWARE_CHARACTERISTIC_UUID,
          bytesToDataView(packet)
        ), PACKET_WRITE_TIMEOUT, '蓝牙写入超时，请先核对设备状态。');
        this.throwIfCancelled();
        if (!this.connectedId) throw new Error('OTA 设备连接已断开');
        offset += packet.byteLength - 3 - (last ? 2 : 0);
        const sent = Math.min(sectorIndex * OTA_SECTOR_SIZE + offset, totalBytes);
        const progress = Math.max(2, Math.floor((sent / totalBytes) * 98));
        const now = Date.now();
        // Publish all template values together before yielding or waiting for
        // an ACK. Coalesce byte/speed-only changes on fast, small packets.
        if (index === 0 || last || progress !== this.progress || now - lastRender >= 100) {
          lastRender = now;
          this.bytesSent = sent;
          this.currentSector = sectorIndex + 1;
          this.speed = Math.round(sent / (Math.max(now - startedAt, 1) / 1000));
          this.setState('uploading', progress, `正在发送固件 ${progress}%`,
            `分片 ${this.currentSector} / ${this.sectorCount}`);
        }
        if (!last && (index + 1) % 8 === 0) await this.delay(0);
      }
      // A slow but healthy sequence of writes must not consume the ACK window.
      return await this.waitForBle(() => ack, SECTOR_ACK_TIMEOUT,
        `等待分片 ${sectorIndex + 1} 响应超时，请先核对设备状态。`);
    } finally {
      this.pendingSector = undefined;
    }
  }

  private async sendCommand(
    commandId: number,
    totalSize?: number,
    timeout = COMMAND_ACK_TIMEOUT
  ): Promise<void> {
    this.throwIfCancelled();
    if (!this.connectedId) throw new Error('OTA 设备未连接');
    let ack: CommandAck;
    try {
      ack = await this.waitForBle(() => new Promise<CommandAck>((resolve, reject) => {
        this.pendingCommand = { commandId, resolve };
        // The device reply settles this command even if Android has not
        // returned the local write callback. A late rejection belongs only here.
        void BleClient.writeWithoutResponse(
          this.connectedId, BLE_OTA_SERVICE_UUID, BLE_OTA_COMMAND_CHARACTERISTIC_UUID,
          bytesToDataView(buildCommandFrame(commandId, totalSize))
        ).catch(reject);
      }), timeout, `等待 OTA 命令 0x${commandId.toString(16)} 响应超时`);
    } catch (error) {
      if (commandId === OTA_COMMAND_STOP) throw new StopUnconfirmedError();
      throw error;
    } finally {
      this.pendingCommand = undefined;
    }
    if (ack.status !== OTA_ACK_OK) throw new Error(this.ackError(ack.status));
  }

  // Only one bridge operation or ACK is observed at a time. Retiring the
  // wait cannot cancel a native write, so no continuation lives on that write.
  private async waitForBle<T>(run: () => Promise<T>, timeout: number, message: string): Promise<T> {
    const deadline = Date.now() + timeout;
    let timer: ReturnType<typeof setTimeout>;
    const interrupted = new Promise<never>((_, reject) => {
      const expire = () => reject(new Error(message));
      this.pendingWait = { deadline, expire, reject };
      timer = setTimeout(expire, timeout);
    });
    try {
      const result = await Promise.race([run(), interrupted]);
      // A suspended WebView may deliver a stale bridge callback before its timer.
      if (Date.now() >= deadline) throw new Error(message);
      return result;
    } finally {
      clearTimeout(timer!);
      this.pendingWait = undefined;
    }
  }

  private ackError(status: number): string {
    switch (status) {
      case OTA_ACK_CRC_ERROR:
        return '设备报告 CRC 校验失败';
      case OTA_ACK_INDEX_ERROR:
        return '设备报告固件分片序号错误';
      case OTA_ACK_SIGNATURE_ERROR:
        return '设备报告固件签名校验失败';
      case OTA_ACK_START_ERROR:
        return '设备无法启动 OTA 会话';
      default:
        return `设备返回未知错误 0x${status.toString(16)}`;
    }
  }

  private setState(
    state: BleOtaState,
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

  private resetStatus(message: string): void {
    this.state = 'idle';
    this.progress = 0;
    this.statusMessage = message;
    this.statusDetail = '';
  }

  private throwIfCancelled(): void {
    if (this.cancelRequested) throw new Error('升级已取消');
  }


  private errorMessage(error: unknown): string {
    const message =
      error instanceof Error ? error.message : String(error || '未知错误');
    if (/cancel|cancelled|canceled/i.test(message)) return '操作已取消';
    if (/permission|denied|not allowed/i.test(message))
      return '缺少蓝牙权限，请在系统设置中允许“附近的设备”权限';
    if (/not found|service|characteristic/i.test(message))
      return '设备未提供兼容的 BLE OTA 服务';
    return message;
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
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
