import { Component, ElementRef, EventEmitter, Input, Output, signal, ViewChild } from '@angular/core';
import { cell, type Cell, OriginalBoardComponent } from './original-board';
import { OriginalBackdropDirective } from './original-backdrop.directive';
import { isOriginalImagePath, type OriginalSkin } from './imported-document';
import { pastedDraftEntry } from './original-draft';
import { OriginalLayoutSlotError, parseOriginalLayoutPaste, type OriginalLayoutPaste } from './original-layout-paste';

// Recreate the drawing for each use. Gridster can adjust its working coordinates.
// Both views must drop commands, live values and links that cannot survive saving.
export function pastedCells(paste: OriginalLayoutPaste): Cell[] {
  return paste.document.dashboard.map(widget => cell(pastedDraftEntry(widget)));
}

@Component({
  selector: 'app-original-layout-paste',
  standalone: true,
  imports: [OriginalBoardComponent, OriginalBackdropDirective],
  template: `
    <details #panel>
      <summary>粘贴旧版 ZIPSON / JSON 布局</summary>
      @if (reviewRequired()) {
        <p class="paste-warning" role="alert">尚未保存。请先{{ candidate ? '核对预览并确认替换组件草稿' : '解析粘贴内容并确认替换组件草稿' }}，再点保存。</p>
        <button type="button" class="discard-paste" (click)="change('')">放弃粘贴，保留当前画布</button>
      }
      <p>确认后只替换组件草稿，保留当前背景。点编辑器的“保存”才会生效。</p>
      <label>旧版布局资料
        <textarea #pasteField class="paste-source" [value]="source" (input)="change(pasteField.value)"
          [attr.aria-invalid]="error ? 'true' : null"
          maxlength="262144" rows="4" spellcheck="false" aria-label="粘贴旧版 ZIPSON 或 JSON"></textarea>
      </label>
      @if (error) { <p class="paste-warning" role="alert">{{ error }}</p> }
      <button type="button" class="parse-paste" (click)="parse()">解析并预览</button>
      @if (candidate; as preview) {
        @if (previewCells.length) {
          <p class="preview-caption" role="status">
            <strong>组件预览 · {{ previewCells.length }} 个</strong>只读，尚未替换或保存
          </p>
          <div class="paste-canvas" role="region" aria-label="旧版画布预览" tabindex="0">
            @if (localImage; as image) {
              @for (picture of [{ src: image }]; track picture.src) {
                <img appOriginalBackdrop class="layout-backdrop" [class.full]="skin?.background?.isFull" alt="" [src]="picture.src" />
              }
            }
            <app-original-board inert [style.--plain-caption-ink]="backdrop?.visibleFor(localImage) ? null : '#333'" [cells]="previewCells" [offline]="offline" />
          </div>
        } @else {
          <p class="paste-warning" role="status">这份布局没有组件。确认后将清空组件草稿，原布局尚未更改。</p>
        }
        <div class="paste-actions">
          <button type="button" class="confirm-paste" (click)="confirm()">{{ previewCells.length ? '确认替换组件草稿' : '确认清空组件草稿' }}</button>
          <button type="button" class="cancel-paste" (click)="cancel()">取消替换</button>
        </div>
        @if (previewCells.length) {
          <details class="paste-list">
            <summary>核对组件名称和尺寸</summary>
            <ul aria-label="布局组件预览">
              @for (widget of preview.document.dashboard; track $index) {
                <li>{{ widget['t0'] ?? (widget.key || widget.type) }} · {{ widget.type }} · {{ widget.cols }} × {{ widget.rows }}</li>
              }
            </ul>
          </details>
        }
      }
      @if (json) {
        @if (source !== parsedSource) { <p role="status">输入已变化；下方保留的是上次解析结果，请重新解析后再确认。</p> }
        <label>解析后的 JSON（保留供核对）
          <textarea class="parsed-json" [value]="json" readonly rows="6" spellcheck="false"
            aria-label="解析后的 JSON"></textarea>
        </label>
      }
    </details>
  `,
  styles: [`
    :host { display: block; margin: 12px 0; }
    details { padding: 12px; border: 1px solid var(--blinker-border, #aaa); border-radius: 8px;
      scroll-margin-top: calc(52px + var(--ion-safe-area-top, 0px)); }
    .paste-warning { padding: 10px; border-radius: 5px; color: #96261d; background: #fff2ef; }
    summary { cursor: pointer; }
    label { display: block; margin: 12px 0; }
    textarea { display: block; box-sizing: border-box; width: 100%; margin-top: 6px; padding: 8px;
      color: inherit; background: transparent; font: 13px/1.5 monospace; }
    button { min-height: 44px; margin: 4px 8px 4px 0; padding: 8px 12px; }
    .preview-caption, .paste-actions { display: flex; align-items: center; flex-wrap: wrap; }
    .preview-caption { margin: 12px 0; font-size: 13px; line-height: 1.6; justify-content: space-between; }
    .preview-caption strong { font-size: 15px; margin-right: 8px; }
    /* Undo the outer disclosure inset, so an eight-column row matches the editor. */
    .paste-canvas { position: relative; isolation: isolate; max-height: 55vh; margin: 0 -13px;
      padding: 8px 0; overflow: auto; background: #f5f5f5; font-size: 14px; }
    .layout-backdrop { position: absolute; top: 0; left: 0; width: 100%; height: auto;
      max-height: 140px; object-fit: cover; pointer-events: none; }
    .layout-backdrop.full { height: 100%; max-height: none; }
    app-original-board { pointer-events: none; }
    .paste-actions { margin-top: 8px; }
    .confirm-paste { border-radius: 6px; background: var(--ion-color-primary, #2264cc);
      color: var(--ion-color-primary-contrast, #fff); }
    .paste-list { border: none; padding: 8px 0; }
    ul { max-height: 160px; overflow: auto; overflow-wrap: anywhere; }
  `],
})
export class OriginalLayoutPasteComponent {
  @Input() skin?: OriginalSkin;
  @ViewChild(OriginalBackdropDirective) protected backdrop?: OriginalBackdropDirective;
  @Input() offline = false;
  previewCells: Cell[] = [];

  get localImage(): string | undefined {
    const url = this.skin?.background.img;
    return isOriginalImagePath(url) ? url : undefined;
  }

  @Output() readonly confirmed = new EventEmitter<OriginalLayoutPaste>();
  @ViewChild('panel') private panel!: ElementRef<HTMLDetailsElement>;
  readonly reviewRequired = signal(false);
  source = '';
  json = '';
  parsedSource = '';
  error = '';
  candidate?: OriginalLayoutPaste;
  private inputChanged = false;

  // A confirmed source remains available for preview even without a new input event.
  get pendingInput(): boolean { return this.inputChanged || !!this.candidate; }

  private resetPreview(): void {
    this.candidate = undefined;
    this.previewCells = [];
    this.error = '';
  }

  reviewBeforeSave(): void {
    this.reviewRequired.set(true);
    const panel = this.panel.nativeElement;
    panel.open = true;
    panel.scrollIntoView?.({ block: 'start', inline: 'nearest' });
  }

  change(value: string): void {
    this.source = value;
    this.inputChanged = !!value.trim();
    if (!this.inputChanged) {
      this.reviewRequired.set(false);
      this.parsedSource = this.json = '';
    }
    this.resetPreview();
  }

  parse(): void {
    this.resetPreview();
    try {
      const parsed = parseOriginalLayoutPaste(this.source);
      this.json = parsed.json;
      this.parsedSource = this.source;
      this.previewCells = pastedCells(parsed);
      this.candidate = parsed;
    } catch (error) {
      this.error = error instanceof OriginalLayoutSlotError ? error.message : '无法解析这份布局，原资料及当前草稿未更改。';
    }
  }

  confirm(): void {
    const candidate = this.candidate;
    if (!candidate) return;
    this.resetPreview();
    this.inputChanged = false;
    this.reviewRequired.set(false);
    this.confirmed.emit(candidate);
  }

  cancel(): void {
    this.resetPreview();
    if (!this.inputChanged) this.reviewRequired.set(false);
  }
}
