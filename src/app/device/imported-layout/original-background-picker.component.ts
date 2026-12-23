import { Component, EventEmitter, Input, Output } from '@angular/core';
import { originalSkin, originalBackgroundChoice, checkedOriginalSkin, isOriginalBackgroundImage, isOriginalImagePath, type OriginalSkin } from './imported-document';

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
  @Input() set skin(value: OriginalSkin) { this.draft = this.copy(value); this.resetAddress(); }
  private source?: OriginalSkin;
  @Input() set originalPicture(value: OriginalSkin | undefined) {
    this.source = originalBackgroundChoice(value);
    this.originalHost = this.source ? new URL(this.source.background.img).host : '';
    this.resetAddress();
  }
  originalHost = '';
  confirmingOriginal = false;
  get usingOriginal(): boolean {
    return !!this.source && this.draft.background.img === this.source.background.img;
  }
  previewOriginal(): void {
    if (!this.confirmingOriginal || !this.source) return;
    this.draft = this.copy(this.source);
    this.resetAddress();
    this.emitPreview();
  }
  @Output() preview = new EventEmitter<OriginalSkin>();
  @Output() confirmed = new EventEmitter<OriginalSkin>();
  @Output() cancelled = new EventEmitter<void>();
  readonly options = originalImages;
  customUrl = '';
  customError = '';
  private get selectedAddress(): string {
    const img = this.draft.background.img;
    // A saved or imported signed URL must not reappear in the address field.
    return this.usingOriginal || img.includes('?') || isOriginalImagePath(img) ? '' : img;
  }
  private resetAddress(): void {
    this.confirmingOriginal = false;
    this.customUrl = this.selectedAddress;
    this.customError = '';
  }
  custom(value: string): void { this.customUrl = value; this.customError = ''; }
  private useAddress(): boolean {
    const img = this.customUrl.trim();
    if (!isOriginalBackgroundImage(img)) {
      this.customError = '请输入有效的 http 或 https 图片地址';
      return false;
    }
    // layouter2 starts a new custom picture full-screen with white title text.
    // Replacing a picture keeps the position and title style already chosen.
    const replacing = !!this.draft.background.img;
    this.draft = this.copy({
      ...this.draft,
      headerStyle: replacing ? this.draft.headerStyle : 'dark',
      background: { img, isFull: replacing ? this.draft.background.isFull : true },
    });
    this.resetAddress();
    return true;
  }
  applyCustom(): void { if (this.useAddress()) this.emitPreview(); }
  select(img: string): void {
    const option = this.options.find(item => item.img === img);
    if (!option) return;
    this.draft = this.copy({ ...this.draft, headerStyle: img ? 'dark' : 'light',
      background: { img: option.img, isFull: option.full } });
    this.resetAddress();
    this.emitPreview();
  }
  position(full: boolean): void {
    this.draft = this.copy({ ...this.draft, background: { ...this.draft.background, isFull: full } });
    this.emitPreview();
  }
  style(style: 'dark' | 'light'): void { this.draft = this.copy({ ...this.draft, headerStyle: style }); this.emitPreview(); }
  confirm(): void {
    if (this.confirmingOriginal) return;
    // Preview is optional. Never close with the old picture when the address changed.
    if ((this.customUrl !== this.selectedAddress || this.customError) && !this.useAddress()) return;
    this.confirmed.emit(this.copy(this.draft));
  }
  cancel(): void { this.resetAddress(); this.cancelled.emit(); }
  private emitPreview(): void { this.preview.emit(this.copy(this.draft)); }
  private copy(value: OriginalSkin): OriginalSkin { return checkedOriginalSkin(value) ?? originalSkin(); }
}
