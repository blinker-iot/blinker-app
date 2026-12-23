import type { Subscription } from 'rxjs';
import type { DeviceV2BleService } from '../../../core/services/device-v2-ble.service';

type Port = Pick<DeviceV2BleService, 'watchProvisioningSwitch' | 'connectProvisioningSwitch'
  | 'requestProvisioningSwitch' | 'queryProvisioningSwitch'>;
type Availability = 'available' | 'connectable' | 'pending' | 'unavailable';
type Target = 'ble' | 'softap';
type Outcome = Awaited<ReturnType<Port['requestProvisioningSwitch']>>;

const feedback: Record<Outcome, string> = {
  accepted: '设备已收到请求，切换结果待确认。请先核对结果。',
  pending: '上次切换尚未完成，请稍后核对结果。',
  ready: '设备已进入配网模式。请保持联网，点“继续配网”核对原设备，再按实际配网方式连接。',
  unknown: '切换结果尚未确认。请检查原设备和蓝牙连接，不要重复发送。',
  rejected: '设备未接受切换。请确认这台手机仍有管理权限。',
  unavailable: '当前无法切换，请检查与原设备的蓝牙连接。',
};

/** A settings view can observe one device. Only an explicit confirmation can send. */
export class ProvisioningSwitch {
  private watcher?: Subscription;
  private operation?: AbortController;
  private connection?: AbortController;
  private connecting = false;
  private unsupported = false;
  private openingVerification = false;
  private closed = false;
  private availability: Availability = 'unavailable';
  private unresolved = false;
  private outcome?: Outcome;
  private acknowledgedTarget?: Target;
  selection?: Target;
  message = '';

  constructor(
    private readonly port: Port,
    private readonly id: string,
    private readonly valid: () => boolean,
    private readonly blocked: () => boolean,
    private readonly changed: () => void,
  ) {
    try {
      this.watcher = port.watchProvisioningSwitch(id).subscribe({
        next: value => this.update(value),
        error: () => this.update('unavailable'),
        complete: () => this.update('unavailable'),
      });
    } catch {
      // A missing session cannot disable the original manual setup path.
      this.update('unavailable');
    }
  }

  get current(): boolean { return !this.closed && this.valid(); }
  get busy(): boolean { return this.connecting || !!this.operation || this.openingVerification; }
  get pending(): boolean { return this.unresolved; }
  get ready(): boolean { return this.outcome === 'ready'; }
  get readyTarget(): Target | undefined { return this.ready && this.current ? this.acknowledgedTarget : undefined; }
  get canSelect(): boolean {
    return this.current && !this.busy && !this.pending && !this.ready && !this.unsupported && this.availability === 'available';
  }
  get canConnect(): boolean {
    return this.current && !this.busy && !this.pending && !this.ready && !this.unsupported && this.availability === 'connectable';
  }
  get showManualLabel(): boolean { return this.canSelect || this.canConnect || this.unsupported; }

  async connect(): Promise<void> {
    if (!this.canConnect || this.blocked() || this.connection) return;
    const controller = this.connection = new AbortController();
    this.connecting = true;
    this.message = '正在连接设备蓝牙…';
    let result: Awaited<ReturnType<Port['connectProvisioningSwitch']>>;
    try {
      result = await this.port.connectProvisioningSwitch(this.id, controller.signal);
    } catch {
      result = 'unavailable';
    }
    this.connecting = false;
    if (!this.current || controller.signal.aborted) {
      this.releaseConnection();
      return;
    }
    // A resolved promise is not a live session. A concurrent disconnect,
    // permission change or pending operation takes precedence over that result.
    this.unsupported = result === 'unsupported' && !this.pending;
    if (this.pending) this.message = feedback.pending;
    else if (this.unsupported) this.message = '当前设备不支持蓝牙切换，请使用手动配网。';
    else if (result === 'available' && this.availability === 'available') this.message = '';
    else this.message = '暂时无法连接，请确认设备在附近，并打开手机蓝牙。';
    if (result !== 'available' || (this.availability !== 'available' && !this.pending)) this.releaseConnection();
    this.changed();
  }

  private releaseConnection(): void {
    const connection = this.connection;
    this.connection = undefined;
    connection?.abort();
  }

  select(target: Target): void {
    if (!this.canSelect || this.blocked() || this.selection || (target !== 'ble' && target !== 'softap')) return;
    this.selection = target;
    this.message = '';
  }

  cancel(): void { this.selection = undefined; }

  async confirm(): Promise<void> {
    const target = this.selection;
    if (!target || !this.canSelect || this.blocked()) return;
    this.selection = undefined;
    await this.run(target);
  }

  async check(): Promise<void> {
    if (!this.current || !this.pending || this.busy || this.blocked()) return;
    await this.run();
  }

  async openVerification(navigate: (target?: Target) => Promise<boolean>): Promise<void> {
    if (!this.current || !this.pending || this.busy || this.blocked()) return;
    this.openingVerification = true;
    let opened = false;
    try {
      // Navigation does not resolve this receipt or initiate another change.
      opened = await navigate(this.acknowledgedTarget);
    } catch {
      // Router errors can contain identifiers. Keep the original check available.
    } finally {
      this.openingVerification = false;
      if (this.current) {
        if (!opened && this.pending) this.message = '暂时无法打开核对页面，切换结果仍待确认。';
        this.changed();
      }
    }
  }

  close(): void {
    this.closed = true;
    this.watcher?.unsubscribe();
    this.operation?.abort();
    this.releaseConnection();
    this.selection = undefined;
    this.message = '';
    this.acknowledgedTarget = undefined;
  }

  private update(value: Availability): void {
    if (!this.current) return;
    this.availability = value;
    if (value === 'available' && !this.connecting) {
      if (this.unsupported) this.message = '';
      this.unsupported = false;
    }
    if (value === 'pending') {
      this.outcome = undefined;
      this.unresolved = true;
      if (!this.busy) this.message = feedback.pending;
    } else if ((value === 'unavailable' || value === 'connectable') && !this.busy) {
      if (this.pending) this.message = feedback.unknown;
      else if (this.selection) this.message = feedback.unavailable;
    }
    if (value !== 'available') this.selection = undefined;
    if (!this.connecting && (value === 'unavailable' || value === 'connectable')) this.releaseConnection();
    this.changed();
  }

  private async run(target?: Target): Promise<void> {
    const controller = this.operation = new AbortController();
    this.message = target ? '正在发送切换请求…' : '正在核对上次结果…';
    let result: Outcome;
    try {
      result = target
        ? await this.port.requestProvisioningSwitch(this.id, target, controller.signal)
        : await this.port.queryProvisioningSwitch(this.id, controller.signal);
    } catch {
      result = 'unknown';
    }
    this.operation = undefined;
    if (!this.current || controller.signal.aborted) return;
    // A lost query never opens a second mutation. Service-owned pending state
    // survives leaving this page and remains authoritative on the next visit.
    if (result === 'unavailable' && (!target || this.pending)) result = 'unknown';
    // Pending may belong to a prior operation. A query alone has no target.
    // Only a verified acknowledgement from a request in this view identifies it.
    if (target) this.acknowledgedTarget = result === 'accepted' || result === 'ready' ? target : undefined;
    if (result === 'rejected') this.acknowledgedTarget = undefined;
    this.outcome = result;
    this.unresolved = result === 'accepted' || result === 'pending' || result === 'unknown';
    this.message = this.readyTarget === 'softap'
      ? '设备已进入配网模式。请保持联网，点“继续配网”核对原设备后，再连接设备热点。'
      : feedback[result];
    this.changed();
  }
}
