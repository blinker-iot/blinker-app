import { Capacitor, registerPlugin } from '@capacitor/core';

export interface SignedTarget {
  host: string;
  mac: string;
  pin: string;
}

export interface SignedReceipt {
  id: string;
  state: 'STAGED' | 'OUTCOME_UNKNOWN';
  marker: string;
  sequence: string;
  mac: string;
  sha256: string;
}

export interface SignedNative {
  pending(): Promise<Partial<SignedReceipt>>;
  chooseAndStage(input: SignedTarget): Promise<{status: string}>;
  acknowledge(input: {id: string}): Promise<{status: string}>;
}

const messages: Record<string, string> = {
  NOT_SENT: '未发出固件。请检查地址和设备的升级窗口。',
  NO_WIFI: '请连接设备所在的 Wi-Fi，确认手机和设备在同一子网。',
  NOT_STAGED: '设备报告未暂存。请核对版本序号、分区和升级窗口。',
  INVALID_TARGET: '请核对设备地址、Wi-Fi MAC 和签名公钥指纹。',
  INVALID_FILES: '请长按多选同一次签发的三个文件，检查文件是否齐全。',
  INVALID_IMAGE: '固件不完整，或与目标芯片不匹配。',
  INVALID_SIGNER: '公钥与可信指纹不符，或缺少签名公钥文件。',
  INVALID_POLICY: '固件中的设备型号、版本或公钥与签名配置不符。',
  INVALID_SIGNATURE: '签名无效。请重新获取可信的固件包。',
  INVALID_MANIFEST: '签名清单损坏，或与固件内容不一致。',
  WRONG_DEVICE: '签名清单中的 MAC 与目标设备不同，请核对设备。',
  PICKER_UNAVAILABLE: '无法打开系统文件选择器，请检查手机的文件管理功能。',
  RECEIPT_UNAVAILABLE: '暂时无法核对发送记录。请先检查设备上的固件和启动分区。',
  CANCELLED: '已取消，未更改设备。',
  CLEARED: '已清除手机记录。',
  STALE: '记录已变化或正在发送，请稍后核对。',
};

function validHost(value: string): boolean {
  const parts = value.split('.');
  if (parts.length !== 4 || parts.some(part => !/^(0|[1-9][0-9]{0,2})$/.test(part) || Number(part) > 255)) return false;
  const [first, second] = parts.map(Number);
  return first === 10 || (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168);
}

function hex(value: string, bytes: number): string {
  const plain = value.trim().toLowerCase();
  if (/^[a-f0-9]+$/.test(plain) && plain.length === bytes * 2) return plain;
  if (!/^[a-f0-9]{2}([:-][a-f0-9]{2})+$/.test(plain)) return '';
  const pairs = plain.split(/[:-]/);
  return pairs.length === bytes ? pairs.join('') : '';
}

export class SignedOta {
  host = '';
  mac = '';
  pin = '';
  message = '';
  busy = false;
  checked = false;
  receipt?: SignedReceipt;
  readonly android = Capacitor.getPlatform() === 'android';

  constructor(private readonly native: SignedNative | undefined =
    Capacitor.isPluginAvailable('BlinkerSignedOta') ? registerPlugin<SignedNative>('BlinkerSignedOta') : undefined) {}

  get supported(): boolean { return !!this.native; }

  get target(): SignedTarget | undefined {
    const host = this.host.trim();
    const mac = hex(this.mac, 6);
    const pin = hex(this.pin, 32);
    if (!validHost(host) || !mac || !pin || mac === '000000000000' || (parseInt(mac.slice(0, 2), 16) & 1)) return;
    return {host, mac, pin};
  }

  get ready(): boolean {
    return this.supported && this.checked && !this.receipt && !this.busy && !!this.target;
  }

  get guidance(): string {
    if (!this.host.trim()) return '填写设备当前使用的局域网 IP 地址。';
    if (!validHost(this.host.trim())) return '请输入局域网 IPv4 地址，无需填写端口。';
    if (!this.mac.trim()) return '请填写设备的 Wi-Fi MAC 地址。';
    const mac = hex(this.mac, 6);
    if (!mac || mac === '000000000000' || (parseInt(mac.slice(0, 2), 16) & 1)) return 'MAC 地址应为 6 组十六进制数。';
    if (!hex(this.pin, 32)) return '请填写完整的 64 位公钥指纹。';
    return '';
  }

  private async load(): Promise<void> {
    if (!this.native) return;
    const row = await this.native.pending();
    if (Object.keys(row).length === 0) {
      this.receipt = undefined;
    } else {
      if (!row.id || !row.marker || !row.sequence || !row.mac || !row.sha256 ||
          (row.state !== 'STAGED' && row.state !== 'OUTCOME_UNKNOWN')) throw new Error();
      this.receipt = row as SignedReceipt;
    }
    this.checked = true;
  }

  async refresh(): Promise<void> {
    if (!this.native || this.busy) return;
    this.busy = true;
    this.message = '';
    this.checked = false;
    try { await this.load(); }
    catch { this.message = messages['RECEIPT_UNAVAILABLE']; }
    finally { this.busy = false; }
  }

  async send(): Promise<void> {
    const target = this.target;
    if (!this.ready || !target || !this.native) return;
    await this.run(() => this.native!.chooseAndStage(target));
  }

  async acknowledge(): Promise<void> {
    const id = this.receipt?.id;
    if (!id || !this.checked || !this.native || this.busy) return;
    await this.run(() => this.native!.acknowledge({ id }));
  }

  private async run(operation: () => Promise<{status: string}>): Promise<void> {
    this.busy = true;
    this.checked = false;
    this.message = '';
    try {
      const {status} = await operation();
      await this.load();
      if (!this.receipt && !Object.prototype.hasOwnProperty.call(messages, status)) {
        throw new Error();
      }
      this.message = this.receipt ? '' : messages[status];
    } catch {
      this.checked = false;
      this.message = messages['RECEIPT_UNAVAILABLE'];
    } finally {
      this.busy = false;
    }
  }
}
