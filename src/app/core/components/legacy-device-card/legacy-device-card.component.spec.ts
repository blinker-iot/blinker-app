import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { LegacyDeviceCard, LegacyDeviceGrid } from './legacy-device-card.component';
import { legacyDeviceImage } from '../../model/legacy-device-image';
import type { LegacyImportRecord } from '../../model/legacy-import.model';

@Component({
  standalone: true,
  imports: [LegacyDeviceCard, LegacyDeviceGrid],
  template: `<app-legacy-device-grid>
    <a href="/detail" [legacyDeviceCard]="record()" [identifier]="identifier()" [note]="note()"></a>
  </app-legacy-device-grid>`,
})
class Gallery {
  readonly record = signal<LegacyImportRecord>({
    sourceCollection: 'devices', sourceId: '1'.repeat(24),
    snapshot: { displayName: '盆栽养护', display: { image: 'plant3.png' }, mode: 'ble' },
  });
  readonly identifier = signal<string | undefined>(undefined);
  readonly note = signal<string | undefined>(undefined);
}

describe('Original device cards', () => {
  it.each(['plant2', 'PLANT2.png', 'assets/img/devices/icon/plant2.png', '/assets/img/devices/icon/plant2.png'])(
    'uses the selected built-in illustration %s ahead of guessed device imagery', image => {
      expect(legacyDeviceImage({ displayName: '台灯', deviceType: 'esp32', display: { image } })).toBe('plant2');
    });
  it.each(['https://invalid.example/fan.png', '//invalid.example/fan', '../fan.png', 'data:image/svg+xml,unsafe',
    'ownlight.png?key=1', '__proto__', null, {}, ['fan']])('never fetches an unrecognized import %j', image => {
      expect(legacyDeviceImage({ displayName: '控制器', display: { image } })).toBe('unknown');
    });
  it.each(['aligenie', 'baiduspeaker'])('keeps the original speaker artwork for %s', image => {
    expect(legacyDeviceImage({ displayName: '控制器', display: { image: '/assets/img/devices/icon/' + image + '.png' } }))
      .toBe(image);
  });

  it('uses old device types or the name if the image was not migrated', () => {
    expect(legacyDeviceImage({ displayName: '原点灯', deviceType: 'DiyArduino' })).toBe('diyarduino');
    expect(legacyDeviceImage({ displayName: '储藏室', deviceType: 'esp32' })).toBe('esp32');
    expect(legacyDeviceImage({ displayName: '盆栽养护' })).toBe('plant1');
    expect(legacyDeviceImage({ displayName: '客厅风扇' })).toBe('fan');
  });
  it('replaces a broken illustration once, keeps the route and restores a new source', () => {
    const fixture = TestBed.createComponent(Gallery);
    fixture.detectChanges();
    const root: HTMLElement = fixture.nativeElement;
    const page = fixture.componentInstance;
    const previous = root.querySelector('img.device-art')!;
    previous.dispatchEvent(new Event('error'));
    fixture.detectChanges();
    const fallback = root.querySelector('svg.device-art');
    expect(fallback).not.toBeNull();
    expect(root.querySelector('img')).toBeNull();
    expect(root.querySelector('a')?.getAttribute('href')).toBe('/detail');
    fallback!.dispatchEvent(new Event('error'));
    page.record.update(r => ({ ...r, snapshot: { ...r.snapshot, displayName: '养护' } }));
    fixture.detectChanges();
    expect(root.querySelector('svg.device-art')).toBe(fallback);
    expect(root.querySelector('img')).toBeNull();
    page.record.update(r => ({ ...r, snapshot: { ...r.snapshot, display: { image: 'fan.png' } } }));
    fixture.detectChanges();
    previous.dispatchEvent(new Event('error'));
    fixture.detectChanges();
    expect(root.querySelector('svg.device-art')).toBeNull();
    expect(root.querySelector('img')?.getAttribute('src')).toBe('img/legacy-import/devices/fan.png');
    expect(root.querySelector('.device-name')?.textContent).toContain('养护');
  });

  it('shows the import state, never legacy power, and resets the previous item on reuse', () => {
    const fixture = TestBed.createComponent(Gallery);
    fixture.detectChanges();
    const page = fixture.componentInstance;
    const root: HTMLElement = fixture.nativeElement;
    const text = (selector: string) => root.querySelector(selector)?.textContent?.trim();
    expect(root.querySelector('img')?.getAttribute('src')).toBe('img/legacy-import/devices/plant3.png');
    expect(root.querySelector('.fa-bluetooth-b')).toBeTruthy();
    expect(text('.device-type')).toBe('蓝牙设备');
    expect(root.querySelector('.device-type')?.classList.contains('sr-only')).toBe(false);
    expect(text('.device-name')).toBe('盆栽养护');
    expect(text('.device-state')).toContain('待接入');
    const original = page.record();
    for (const [patch, expected] of [
      [{ logicalDeviceId: 'cloud' }, '已注册'],
      [{ snapshot: { displayName: '旧台灯', disabled: true } }, '已禁用'],
      [{ snapshot: { displayName: '旧台灯', issues: [{ path: 'config', code: 'INVALID_STRUCTURE' }] } }, '待核对'],
      [{ previewOnly: true, snapshot: { displayName: '旧台灯', disabled: true } }, '本机预览'],
      [{ previewOnly: true, snapshot: { displayName: '旧台灯', disabled: true, layout: { format: 'none' } } }, '仅有卡片'],
    ] as const) {
      page.record.set({ ...original, ...patch } as LegacyImportRecord);
      fixture.detectChanges();
      expect(text('.device-state')).toBe(expected);
      if (expected === '仅有卡片') expect(text('.sr-only')).toBe('联网读取设备资料');
      expect(root.querySelector('button, .switch, [role="switch"]')).toBeNull();
      expect(root.textContent).not.toMatch(/在线|离线|可连接|INVALID_STRUCTURE/);
    }
    expect(root.querySelector('.fa-bluetooth-b, .fa-circle-info')).toBeNull();
    expect(root.querySelector('.device-type')).toBeNull();
    expect(root.querySelector('img')?.getAttribute('src')).toContain('ownlight.png');
    page.identifier.set('fixture-id');
    page.note.set('部分旧版设置未复制');
    fixture.detectChanges();
    expect(text('.device-id')).toBe(page.identifier());
    expect(text('.device-note')).toBe(page.note());
  });
});
