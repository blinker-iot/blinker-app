import { Component, EventEmitter, Output } from '@angular/core';
import { parseOriginalLayoutPaste, type OriginalLayoutPaste } from './original-layout-paste';

@Component({
  selector: 'app-original-layout-paste',
  standalone: true,
  template: `
    <details>
      <summary>粘贴旧版 ZIPSON / JSON 布局</summary>
      <p>先解析并核对，再替换当前组件草稿；最后点编辑器的“保存”。不会更改设备身份、接入信息或背景。</p>
      <label>旧版布局资料
        <textarea #pasteField class="paste-source" [value]="source" (input)="change(pasteField.value)"
          maxlength="262144" rows="4" spellcheck="false" aria-label="粘贴旧版 ZIPSON 或 JSON"></textarea>
      </label>
      <button type="button" class="parse-paste" (click)="parse()">解析并预览</button>
      @if (error) { <p role="alert">{{ error }}</p> }
      @if (json) {
        @if (source !== parsedSource) { <p role="status">输入已变化；下方保留的是上次解析结果，请重新解析后再确认。</p> }
        <label>解析后的 JSON（保留供核对）
          <textarea class="parsed-json" [value]="json" readonly rows="6" spellcheck="false"
            aria-label="解析后的 JSON"></textarea>
        </label>
      }
      @if (candidate; as preview) {
        <p role="status">预览：{{ preview.document.dashboard.length }} 个组件；尚未替换或保存。</p>
        <ul aria-label="布局组件预览">
          @for (widget of preview.document.dashboard; track $index) {
            <li>{{ widget['t0'] || widget.key || widget.type }} · {{ widget.type }} · {{ widget.cols }} × {{ widget.rows }}</li>
          }
        </ul>
        <button type="button" class="confirm-paste" (click)="confirm()">确认替换组件草稿</button>
        <button type="button" class="cancel-paste" (click)="cancel()">取消替换</button>
      }
    </details>
  `,
  styles: [`
    :host { display: block; margin: 12px 0; }
    details { padding: 12px; border: 1px solid var(--blinker-border, #aaa); border-radius: 8px; }
    summary { cursor: pointer; }
    label { display: block; margin: 12px 0; }
    textarea { display: block; box-sizing: border-box; width: 100%; margin-top: 6px; padding: 8px;
      color: inherit; background: transparent; font: 13px/1.5 monospace; }
    button { min-height: 44px; margin: 4px 8px 4px 0; padding: 8px 12px; }
    ul { max-height: 160px; overflow: auto; }
  `],
})
export class OriginalLayoutPasteComponent {
  @Output() readonly confirmed = new EventEmitter<OriginalLayoutPaste>();
  source = '';
  json = '';
  parsedSource = '';
  error = '';
  candidate?: OriginalLayoutPaste;
  pendingInput = false;

  change(value: string): void {
    this.source = value;
    this.pendingInput = !!value.trim();
    if (!this.pendingInput) this.parsedSource = this.json = '';
    this.candidate = undefined;
    this.error = '';
  }

  parse(): void {
    this.candidate = undefined;
    this.error = '';
    try {
      const parsed = parseOriginalLayoutPaste(this.source);
      this.json = parsed.json;
      this.parsedSource = this.source;
      this.candidate = parsed;
    } catch { this.error = '无法解析这份布局，原资料及当前草稿未更改。'; }
  }

  confirm(): void {
    const candidate = this.candidate;
    if (!candidate) return;
    this.candidate = undefined;
    this.pendingInput = false;
    this.confirmed.emit(candidate);
  }

  cancel(): void { this.candidate = undefined; this.error = ''; }
}
