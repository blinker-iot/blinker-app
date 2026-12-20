import 'zone.js';
import { provideZoneChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { provideIonicAngular } from '@ionic/angular/standalone';
import { SignedOta, SignedReceipt, SignedTarget } from './signed-ota';
import { WifiOtaPage } from './wifi-ota.page';

const target = {host: '192.168.1.31', mac: '02ffeeddccba', pin: 'cd'.repeat(32)};
const receipt: SignedReceipt = {
  id: 'dbe62b71-0a03-4a69-a38f-7638e36d4252', state: 'STAGED',
  mac: target.mac, marker: 'S3DT4P01', sequence: '24', sha256: 'ab'.repeat(32),
};

function fixture() {
  let row: Partial<SignedReceipt> = {};
  const bridge = {
    pending: vi.fn(async () => row),
    chooseAndStage: vi.fn(async (_target: SignedTarget) => ({status: 'NOT_STAGED'})),
    acknowledge: vi.fn(async (_input: {id: string}) => ({status: 'CANCELLED'})),
  };
  const signed = Object.assign(new SignedOta(bridge), target);
  return { bridge, signed, setRow(value: Partial<SignedReceipt>) { row = value; } };
}

describe('signed Wi-Fi updates', () => {
  it('requires a checked receipt, private IPv4, unicast device and independent signer pin', async () => {
    const {signed, bridge} = fixture();
    await signed.send();
    expect(bridge.chooseAndStage).not.toHaveBeenCalled();
    await signed.refresh();
    for (const host of ['127.0.0.1', '0.0.0.0', '172.32.0.1', '169.254.1.1', '10.01.0.1', 'example.org', '192.168.1.256', '192.168.1.10:3233']) {
      signed.host = host;
      expect(signed.ready).toBe(false);
    }
    signed.host = '172.31.4.9';
    for (const mac of ['', '000000000000', '11:00:00:00:00:22', '0:2:FF:00:00:00:99']) {
      signed.mac = mac;
      expect(signed.ready).toBe(false);
    }
    signed.mac = '02:FF:EE:DD:CC:BA';
    signed.pin = '00';
    expect(signed.ready).toBe(false);
    signed.pin = Array(32).fill('CD').join(':');
    await signed.send();
    expect(bridge.chooseAndStage).toHaveBeenCalledWith({...target, host: signed.host});
    expect(signed.message).toContain('未暂存');
  });

  it('keeps one native picker through dispatch and requires an exact receipt for manual acknowledgement', async () => {
    const {signed, bridge, setRow} = fixture();
    await signed.refresh();
    let release!: (status: {status: string}) => void;
    bridge.chooseAndStage.mockImplementationOnce(() => new Promise(resolve => {release = resolve;}));
    const pending = signed.send();
    await signed.send();
    expect(signed.busy).toBe(true);
    setRow(receipt);
    release({status: 'STAGED'});
    await pending;
    await signed.send();
    expect(bridge.chooseAndStage).toHaveBeenCalledOnce();
    expect(signed.receipt).toEqual(receipt);
    await signed.acknowledge();
    expect(bridge.acknowledge).toHaveBeenCalledWith({id: receipt.id});
    expect(signed.ready).toBe(false);
    bridge.acknowledge.mockImplementationOnce(async () => { setRow({}); return {status: 'CLEARED'}; });
    await signed.acknowledge();
    expect(signed.ready).toBe(true);
  });

  it('never retries when a callback disappears or the receipt is unreadable', async () => {
    const {signed, bridge, setRow} = fixture();
    await signed.refresh();
    bridge.chooseAndStage.mockRejectedValueOnce(new Error('raw failure'));
    await signed.send();
    expect(signed.message).not.toContain('raw failure');
    expect(signed.ready).toBe(false);
    await signed.send();
    setRow({id: 'incomplete'});
    await signed.refresh();
    expect(signed.ready).toBe(false);
    setRow({...receipt, state: 'OUTCOME_UNKNOWN'});
    await signed.refresh();
    expect(signed.receipt?.state).toBe('OUTCOME_UNKNOWN');
    await signed.send();
    expect(bridge.chooseAndStage).toHaveBeenCalledOnce();
  });

  it('does not report staged without durable evidence', async () => {
    const {signed, bridge} = fixture();
    await signed.refresh();
    bridge.chooseAndStage.mockResolvedValueOnce({status:'STAGED'});
    await signed.send();
    expect(signed.message).toContain('无法核对');
    expect(signed.ready).toBe(false);
  });

  it('renders pending state, keeps the HTTP draft separate and never invokes HTTP in signed mode', async () => {
    const {signed, bridge, setRow} = fixture();
    Object.defineProperty(signed, 'android', {value:true});
    setRow({...receipt, state:'OUTCOME_UNKNOWN'});
    TestBed.configureTestingModule({imports:[WifiOtaPage], providers:[
      provideZoneChangeDetection(), provideRouter([]), provideIonicAngular({animated:false})
    ]});
    const f = TestBed.createComponent(WifiOtaPage);
    const page = f.componentInstance;
    Object.defineProperty(page, 'signed', {value:signed});
    const el = f.nativeElement as HTMLElement;
    f.autoDetectChanges();
    await f.whenStable(); f.detectChanges();
    expect(el.textContent).toContain('发送结果未知');
    expect(el.textContent).not.toContain('升级完成');
    expect(el.querySelector('input[type=file]')).toBeNull();
    page.host = '10.0.0.3';
    page.firmwareFile = new File(['old'], 'old.bin');
    expect(page.canUpload).toBe(false);
    await page.upload();
    expect(bridge.chooseAndStage).not.toHaveBeenCalled();
    page.selectMode(false);
    f.detectChanges();
    expect(page.canUpload).toBe(true);
    expect(el.textContent).toContain('old.bin');
    setRow({});
    page.selectMode(true);
    await f.whenStable(); f.detectChanges();
    expect(el.textContent).toContain('signer.spki.der');
    expect(el.querySelector<HTMLInputElement>('input[autocomplete=current-password]')).toBeNull();
    expect(signed.host).toBe(target.host);
    expect(el.querySelector<HTMLButtonElement>('.primary-button')!.disabled).toBe(false);
    setRow(receipt);
    el.querySelector<HTMLButtonElement>('.primary-button')!.click();
    await f.whenStable(); f.detectChanges();
    expect(el.textContent).toContain('设备报告已暂存');
    expect(el.textContent).not.toContain('升级完成');
    TestBed.resetTestingModule();
  });
});
