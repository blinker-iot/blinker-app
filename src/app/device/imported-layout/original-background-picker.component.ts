import { Component, EventEmitter, Input, Output } from '@angular/core';
import { originalSkin, checkedOriginalSkin, isOriginalBackgroundImage, type OriginalSkin } from './imported-document';

export const originalImages = [
    { img: '', thumbnail: 'assets/img/bg/thumbnail/99.jpg', label: '无背景', full: false },
    { img: 'assets/img/headerbg.jpg', thumbnail: 'assets/img/bg/thumbnail/0.jpg', label: '默认背景', full: false },
    ...[1, 2, 3, 4, 5].map(n => ({ img: `assets/img/bg/${n}.jpg`, thumbnail: `assets/img/bg/thumbnail/${n}.jpg`, label: `顶部背景 ${n}`, full: false })),
    ...[1, 2, 3, 4, 5].map(n => ({ img: `assets/img/bg/f${n}.jpg`, thumbnail: `assets/img/bg/thumbnail/f${n}.jpg`, label: `全屏背景 ${n}`, full: true })),
  ];

@Component({
  selector: 'app-original-background-picker', standalone: true,
  templateUrl: './original-background-picker.component.html',
  styleUrls: ['./original-background-picker.component.scss'],
})
export class OriginalBackgroundPickerComponent {
  draft = originalSkin();
  @Input() set skin(value: OriginalSkin) { this.draft = this.copy(value); this.customUrl = this.draft.background.img; this.customError = ''; }
  @Output() preview = new EventEmitter<OriginalSkin>();
  @Output() confirmed = new EventEmitter<OriginalSkin>();
  @Output() cancelled = new EventEmitter<void>();
  readonly options = originalImages;
  customUrl = '';
  customError = '';
  custom(value: string): void { this.customUrl = value; this.customError = ''; }
  applyCustom(): void {
    const img = this.customUrl.trim();
    if (!isOriginalBackgroundImage(img)) { this.customError = '请输入有效的 http 或 https 图片地址'; return; }
    this.draft = this.copy({ ...this.draft, background: { ...this.draft.background, img } });
    this.emitPreview();
  }
  select(img: string): void {
    const option = this.options.find(item => item.img === img);
    if (!option) return;
    this.draft = this.copy({ ...this.draft, background: { img: option.img, isFull: option.full } });
    this.emitPreview();
  }
  position(full: boolean): void {
    this.draft = this.copy({ ...this.draft, background: { ...this.draft.background, isFull: full } });
    this.emitPreview();
  }
  style(style: 'dark' | 'light'): void { this.draft = this.copy({ ...this.draft, headerStyle: style }); this.emitPreview(); }
  confirm(): void { this.confirmed.emit(this.copy(this.draft)); }
  cancel(): void { this.cancelled.emit(); }
  private emitPreview(): void { this.preview.emit(this.copy(this.draft)); }
  private copy(value: OriginalSkin): OriginalSkin { return checkedOriginalSkin(value) ?? originalSkin(); }
}
