import { ChangeDetectionStrategy, Component, Input } from '@angular/core';
import { canUseLegacySource, type LegacyImportRecord } from '../../model/legacy-import.model';
import { legacyDeviceImage } from '../../model/legacy-device-image';

@Component({
  selector: 'app-legacy-device-grid',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: '<ng-content />',
  styles: [`
    :host { display: grid; gap: 10px; grid-template-columns: repeat(2, minmax(0, 1fr)); }
    :host(:empty) { display: none; }
    @media (min-width: 600px) {
      :host { grid-template-columns: repeat(auto-fill, minmax(min(172px, 45%), 1fr)); }
    }
  `],
})
export class LegacyDeviceGrid {}

@Component({
  selector: 'app-legacy-device-face',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="card-face">
      <div class="art-row">
        @if (image) {
          <img class="device-art" [src]="image" alt="" loading="lazy" decoding="async" />
        } @else {
          <div class="device-art" aria-hidden="true"><ng-content select="[customArt]" /></div>
        }
        <span class="device-state" [class.registered]="active">
          @if (status === '待接入') { <span class="sr-only">已同步，</span> }{{ status }}
          <ng-content select="[cardReading]" />
        </span>
      </div>
      <div class="name-row">
        <strong class="device-name" [title]="name">{{ name }}</strong>
        <ng-content />
        @if (bluetooth) {
          <i class="fa-brands fa-bluetooth-b" aria-hidden="true"></i>
          <span class="sr-only">蓝牙设备</span>
        }
        @if (hasNote) {
          <i class="fa-regular fa-circle-info" aria-hidden="true"></i>
        }
      </div>
    </div>
  `,
  styleUrl: './legacy-device-face.scss',
})
export class LegacyDeviceFace {
  @Input({ required: true }) name!: string;
  @Input({ required: true }) image!: string;
  @Input({ required: true }) status!: string;
  @Input() active = false;
  @Input() bluetooth = false;
  @Input() hasNote = false;
}

// Keep navigation on the anchor. A legacy snapshot carries no live power or presence data.
@Component({
  selector: 'a[legacyDeviceCard]',
  standalone: true,
  imports: [LegacyDeviceFace],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-legacy-device-face [name]="name" [image]="image" [status]="status" [active]="status === '已注册'"
      [bluetooth]="bluetooth" [hasNote]="hasNote" />
    @if (identifier) { <span class="device-id" [title]="identifier">{{ identifier }}</span> }
    @if (note) { <span class="device-note">{{ note }}</span> }
    <span class="sr-only">{{ action }}</span>
  `,
  styleUrl: './legacy-device-card.component.scss',
})
export class LegacyDeviceCard {
  @Input() identifier?: string;
  @Input() note?: string;
  name = '';
  image = '';
  status = '';
  action = '';
  bluetooth = false;
  hasNote = false;

  @Input({ required: true }) set legacyDeviceCard(record: LegacyImportRecord) {
    const s = record.snapshot;
    this.name = s.displayName?.trim() || s.deviceName || '旧设备';
    this.image = 'img/legacy-import/devices/' + legacyDeviceImage(s) + '.png';
    this.bluetooth = s.mode === 'ble';
    this.hasNote = !record.previewOnly && !!s.issues?.length;
    const summaryOnly = record.previewOnly && s.layout?.format === 'none';
    this.status = summaryOnly ? '仅有卡片'
      : record.previewOnly ? '本机预览'
      : s.disabled ? '已禁用'
      : record.logicalDeviceId ? '已注册'
      : canUseLegacySource(record, 'key') ? '待接入' : '待核对';
    this.action = summaryOnly ? '联网读取设备资料'
      : record.previewOnly ? '打开本机预览'
      : this.hasNote ? '打开设备资料和同步说明' : '打开设备资料';
  }
}
