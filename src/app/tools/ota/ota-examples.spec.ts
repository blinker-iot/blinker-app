import 'zone.js';
import { provideZoneChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { networkSketch, wifiBoards } from './network-sketch';
import { OtaExamples } from './ota-examples';

const { write } = vi.hoisted(() => ({ write: vi.fn() }));
vi.mock('@capacitor/clipboard', () => ({ Clipboard: { write } }));

describe('OTA application test sketches', () => {
  beforeEach(() => {
    write.mockReset();
    TestBed.configureTestingModule({ imports: [OtaExamples], providers: [provideZoneChangeDetection()] });
  });
  afterEach(() => { TestBed.resetTestingModule(); });

  function render(kind: 'wifi' | 'ble') {
    const fixture = TestBed.createComponent(OtaExamples);
    fixture.componentRef.setInput('transport', kind);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    expect(root.querySelector('pre')).toBeNull();
    root.querySelector('button')!.click();
    fixture.detectChanges();
    return { root, fixture, page: fixture.componentInstance };
  }

  it('selects each Wi-Fi board, keeps its target guard, and copies only the displayed source', async () => {
    const { root, fixture, page } = render('wifi');
    const buttons = root.querySelectorAll<HTMLButtonElement>('.chips button');
    expect(buttons).toHaveLength(7);
    for (const [i, button] of buttons.entries()) {
      button.click();
      fixture.detectChanges();
      const code = root.querySelector('code')!.textContent!;
      const board = wifiBoards[i];
      expect(code).toBe(networkSketch(board));
      expect(code).toContain(board.board);
      expect(code).toContain(board.chip === 'ESP8266' ? '<ESP8266WiFi.h>' : '<WiFi.h>');
      expect(code).toContain(board.chip === 'ESP8266' ? '#ifndef ESP8266' : '#ifndef CONFIG_IDF_TARGET_' + board.chip.replace('-', ''));
      expect(code).toContain('WiFi.begin(ssid, password)');
      expect(code).toContain('Serial.begin(115200)');
      expect(code).not.toMatch(/digitalWrite|pinMode|GPIO|LED_BUILTIN|analogWrite|Serial\.print\w*\(password/);
      await page.copy();
      expect(write).toHaveBeenLastCalledWith({ string: code });
    }
  });

  it('limits BLE hardware, identifies the correct partition and offers manual copy', async () => {
    const { root, fixture, page } = render('ble');
    expect(root.querySelectorAll('.chips button')).toHaveLength(5);
    expect(root.textContent).not.toMatch(/ESP8266|ESP32-S2/);
    expect(root.textContent).toContain('应用固件');
    expect(root.textContent).toContain('不含 OTA 接收功能');
    write.mockRejectedValueOnce(new Error('unavailable'));
    await page.copy();
    fixture.detectChanges();
    expect(root.querySelector('[role="status"]')?.textContent).toContain('长按');
    fixture.componentRef.setInput('busy', true);
    fixture.detectChanges();
    expect([...root.querySelectorAll('button')].every(btn => btn.disabled)).toBe(true);
    await page.copy();
    expect(write).toHaveBeenCalledTimes(1);
  });
});
