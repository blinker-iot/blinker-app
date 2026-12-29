import { Component, EventEmitter, Input, OnDestroy, Output, signal } from '@angular/core';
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
export class OriginalBackgroundPickerComponent implements OnDestroy {
  readonly checking = signal(false);
  private stopCheck?: () => void;
  ngOnDestroy(): void { this.stopCheck?.(); }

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
    if (this.checking() || !this.confirmingOriginal || !this.source) return;
    this.confirmingOriginal = false;
    this.checkPicture(this.source, false);
  }
  @Output() preview = new EventEmitter<OriginalSkin>();
  @Output() confirmed = new EventEmitter<OriginalSkin>();
  @Output() cancelled = new EventEmitter<void>();
  readonly options = originalImages;
  customUrl = '';
  private addressError = '';
  private originalError = '';
  get customError(): string { return this.addressError || this.originalError; }
  private get selectedAddress(): string {
    const img = this.draft.background.img;
    // A saved or imported signed URL must not reappear in the address field.
    return this.usingOriginal || img.includes('?') || isOriginalImagePath(img) ? '' : img;
  }
  private resetAddress(): void {
    this.stopCheck?.();
    this.confirmingOriginal = false;
    this.customUrl = this.selectedAddress;
    this.addressError = this.originalError = '';
  }
  custom(value: string): void {
    this.stopCheck?.();
    this.customUrl = value;
    this.addressError = this.originalError = '';
  }

  // A well-formed URL may still serve an expired link, an HTML page or corrupt
  // bytes. Only test a newly requested image, never a stored URL on open.
  private checkPicture(candidate: OriginalSkin, confirm: boolean): void {
    if (this.checking()) return;
    const image = new Image();
    image.referrerPolicy = 'no-referrer';
    this.addressError = this.originalError = '';
    this.checking.set(true);
    const finish = (error?: string) => {
      if (this.stopCheck !== stop) return;
      stop();
      if (error) {
        if (candidate === this.source) this.originalError = error + '已保留当前背景。';
        else this.addressError = error;
        return;
      }
      this.draft = this.copy(candidate);
      this.resetAddress();
      if (confirm) this.confirmed.emit(this.copy(this.draft));
      else this.emitPreview();
    };
    const deadline = setTimeout(() => finish('图片加载超时，请检查网络或更换地址。'), 10_000);
    const stop = () => {
      clearTimeout(deadline);
      image.onload = image.onerror = null;
      image.removeAttribute('src');
      this.stopCheck = undefined;
      this.checking.set(false);
    };
    this.stopCheck = stop;
    const failed = () => finish('无法显示这张图片，请检查图片地址或换一张。');
    image.onload = () => image.naturalWidth > 0 && image.naturalHeight > 0 ? finish() : failed();
    image.onerror = failed;
    try { image.src = candidate.background.img; } catch { failed(); }
  }

  private useAddress(confirm: boolean): void {
    if (this.checking()) return;
    const img = this.customUrl.trim();
    if (!isOriginalBackgroundImage(img)) {
      this.addressError = '请输入有效的 http 或 https 图片地址';
      return;
    }
    // layouter2 starts a new custom picture full-screen with white title text.
    // Replacing a picture keeps the position and title style already chosen.
    const replacing = !!this.draft.background.img;
    this.checkPicture({
      ...this.draft,
      headerStyle: replacing ? this.draft.headerStyle : 'dark',
      background: { img, isFull: replacing ? this.draft.background.isFull : true },
    }, confirm);
  }
  applyCustom(): void { this.useAddress(false); }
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
    if (this.confirmingOriginal || this.checking()) return;
    // Preview is optional. Never close with the old picture when the address changed.
    if (this.customUrl !== this.selectedAddress || this.addressError) return this.useAddress(true);
    this.confirmed.emit(this.copy(this.draft));
  }
  cancel(): void { this.resetAddress(); this.cancelled.emit(); }
  private emitPreview(): void { this.preview.emit(this.copy(this.draft)); }
  private copy(value: OriginalSkin): OriginalSkin { return checkedOriginalSkin(value) ?? originalSkin(); }
}
