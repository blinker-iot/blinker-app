import { ChangeDetectionStrategy, ChangeDetectorRef, Component, ElementRef, EventEmitter, Input, OnChanges, OnDestroy, Output, SimpleChanges, ViewChild } from '@angular/core';
import { DomSanitizer, SafeHtml } from '@angular/platform-browser';
import { type HoldGesture, type PanelAction, type PanelCard } from '../v2/widgets/widget-kit';
import { parseCustomPanel, type CustomPanelDocument } from '../../core/device-v2/custom-panel';

let runtime: Promise<{ script: string; styles: string }> | undefined;

async function fetchRuntime(): Promise<{ script: string; styles: string }> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error('Panel load timed out'));
        controller.abort();
      }, 4000);
    });
    const assets = fetch(new URL('custom-panel-runtime/runtime.json', document.baseURI), {
      signal: controller.signal,
    }).then(async response => {
      if (!response.ok) throw new Error('Panel unavailable');
      const data = await response.json();
      if (typeof data?.script !== 'string' || typeof data?.styles !== 'string') throw new Error('Panel incomplete');
      return { script: data.script, styles: data.styles };
    });
    return await Promise.race([assets, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

function loadRuntime() {
  return runtime ??= fetchRuntime().catch(error => { runtime = undefined; throw error; });
}

@Component({
  selector: 'app-custom-panel-frame', standalone: true,
  template: `
    @if (error) {
      <div class="load-error" role="status">
        <p>{{ error }}</p>
        <button type="button" (click)="prepare()">重新加载</button>
      </div>
    }
    @if (sizeError) { <p role="alert">{{ sizeError }}</p> }
    @if (source) {
      <div class="frame-viewport">
        <iframe #frame title="自定义控制面板" sandbox="allow-scripts" referrerpolicy="no-referrer" [attr.inert]="!interactive ? '' : null"
          [srcdoc]="source" (load)="loaded()"></iframe>
        @if (readOnlyScroll) {
          <div class="read-only-scroll" tabindex="0" role="region" aria-label="滚动查看控制台"
            (scroll)="scrollDocument($event)">
            <div [style.height.px]="contentHeight"></div>
          </div>
        }
      </div>
    }
  `,
  styles: [`
    :host {
      display: flex;
      flex: 1 1 0;
      flex-direction: column;
      height: var(--custom-panel-height, 100%);
      min-height: var(--custom-panel-min-height, 0px);
    }

    .frame-viewport { position: relative; display: flex; flex: 1; min-height: 0; }
    .read-only-scroll { position: absolute; inset: 0; overflow-y: auto; touch-action: pan-y; }
    .read-only-scroll > div { min-height: 100%; pointer-events: none; }

    iframe {
      display: block;
      flex: 1 1 0;
      width: 100%;
      height: 100%;
      min-height: 0;
      border: 0;
      background: transparent;
    }
    p { color: var(--ui-alert); padding: 12px; }
    .load-error { text-align: center; padding: 20px 16px; }
    .load-error p { color: var(--ion-text-color, inherit); margin: 0; }
    .load-error button {
      min-height: 44px; padding: 0 18px; border-radius: 12px; font: inherit;
      color: var(--ion-color-primary-contrast, white); background: var(--ion-color-primary, #1766c4);
    }
  `],
  changeDetection: ChangeDetectionStrategy.OnPush,
})

export class CustomPanelFrameComponent implements OnChanges, OnDestroy {
  @Input({ required: true }) document!: CustomPanelDocument;
  @Input() cards: PanelCard[] = [];
  @Input() interactive = false;
  @Input() restricted = false;
  @Input() readOnlyScroll = false;
  @Input() active = true;
  @Input() theme?: string;
  @Output() action = new EventEmitter<PanelAction>();
  @ViewChild('frame') private frame?: ElementRef<HTMLIFrameElement>;

  source?: SafeHtml;

  error = '';
  sizeError = '';
  contentHeight = 0;

  private channel = '';
  private html?: string;
  private ready = false;
  private readonly drafts = new Map<string, string>();
  private readonly holds = new Map<string, HoldGesture['target']>();
  private destroyed = false;
  private timeout?: ReturnType<typeof setTimeout>;
  private readonly message = (event: MessageEvent) => this.receive(event);

  constructor(private readonly sanitizer: DomSanitizer, private readonly cd: ChangeDetectorRef) {
    window.addEventListener('message', this.message);
  }

  ngOnChanges(changes: SimpleChanges): void {
    this.retireHolds();
    if ((changes['document'] && this.document?.html !== this.html) || changes['restricted']) void this.prepare();
    else this.push();
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    this.holds.clear();

    clearTimeout(this.timeout);
    window.removeEventListener('message', this.message);
  }

  loaded(): void {
    // A navigation never inherits the previous document's device access.
    this.ready = false;
    this.holds.clear();
  }

  async prepare(): Promise<void> {
    const channel = crypto.randomUUID();

    // Record the attempt before awaiting assets. State updates must never retry
    // a pending or failed document load; the retry button starts a new attempt.
    this.html = this.document?.html;
    this.channel = channel;
    this.ready = false;
    this.source = undefined;
    this.contentHeight = 0;
    this.sizeError = '';

    this.drafts.clear();
    this.holds.clear();

    this.error = '';

    clearTimeout(this.timeout);

    try {
      const panel = parseCustomPanel(this.document);
      const assets = await loadRuntime();

      if (this.destroyed || channel !== this.channel) return;

      const parsed = new DOMParser().parseFromString(panel.html, 'text/html');
      const csp = parsed.createElement('meta');

      csp.httpEquiv = 'Content-Security-Policy';

      // No app origin, storage, credentials, nested browsing contexts or external scripts.
      // HTTPS media remains available for the video atom and user supplied images.
      csp.content = this.restricted
        ? "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; font-src data:; img-src data: blob:; media-src blob:; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; worker-src 'none'"
        : "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; font-src data:; img-src data: blob: https:; media-src blob: https:; connect-src https:; base-uri 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; worker-src blob:";

      parsed.head.prepend(csp);

      parsed.documentElement.dataset['uiTheme'] = this.effectiveTheme;

      const style = parsed.createElement('style');

      style.textContent = assets.styles;

      csp.after(style);

      const script = parsed.createElement('script');
      script.textContent = `window.__BLINKER_CHANNEL__=${JSON.stringify(channel)};\n${assets.script}`.replace(/<\/script/gi, '<\\/script');

      parsed.body.append(script);

      // Executable HTML is intentionally confined to an opaque-origin sandbox.
      this.source = this.sanitizer.bypassSecurityTrustHtml('<!doctype html>' + parsed.documentElement.outerHTML);

      this.timeout = setTimeout(() => {
        if (channel !== this.channel || this.ready) return;

        this.error = '面板启动时间较长，请重新加载。';

        this.cd.markForCheck();
      }, 8000);
    } catch {
      if (channel !== this.channel || this.destroyed) return;

      this.error = '暂时无法打开面板。可以重新加载，或返回设备列表。';
    }

    this.cd.markForCheck();
  }

  scrollDocument(event: Event): void {
    if (!this.ready || !this.readOnlyScroll) return;

    const top = (event.target as HTMLElement).scrollTop;

    this.frame?.nativeElement.contentWindow?.postMessage({ channel: this.channel, type: 'scroll', top }, '*');
  }

  private get effectiveTheme(): string {
    return this.theme || this.document.theme;
  }

  private push(): void {
    if (!this.ready) return;

    this.frame?.nativeElement.contentWindow?.postMessage({ channel: this.channel, type: 'state', state: {
      cards: this.cards, interactive: this.interactive && this.active, theme: this.effectiveTheme,
      readOnlyScroll: this.readOnlyScroll,
    } }, '*');
  }

  private receive(event: MessageEvent): void {
    if (event.source !== this.frame?.nativeElement.contentWindow || event.origin !== 'null'
      || event.data?.channel !== this.channel) return;

    if (event.data.type === 'ready') {
      this.ready = true;
      this.error = '';

      clearTimeout(this.timeout);
      this.push();
      this.cd.markForCheck();

      return;
    }

    if (event.data.type === 'height' && this.ready && this.readOnlyScroll) {
      const height = event.data.height;

      if (!Number.isSafeInteger(height) || height < 1) return;

      const sizeError = height > 262144 ? '页面内容过长，无法完整显示。' : '';
      const next = Math.min(height, 262144);

      if (next !== this.contentHeight || sizeError !== this.sizeError) {
        this.contentHeight = next;
        this.sizeError = sizeError;

        this.cd.markForCheck();
      }

      return;
    }

    if (!this.ready || !this.active || !this.interactive || event.data.type !== 'action') return;

    // Never accept field metadata or bindings supplied by the frame.
    const card = this.cards.find(item => item.field.key === event.data.key);

    if (Object.hasOwn(event.data, 'hold')) {
      this.receiveHold(card, event.data);

      return;
    }

    if (!card || !card.field.writable || card.disabled) return;

    const action = this.validateAction(card, event.data);

    if (!action) {
      this.frame?.nativeElement.contentWindow?.postMessage({ channel: this.channel, type: 'error',
        key: card.field.key, message: '指令不符合字段类型或取值范围' }, '*');

      return;
    }

    this.action.emit({ field: card.field, widgetId: card.widget.widgetId, ...action });
  }

  private holdAvailable(card: PanelCard): boolean {
    return card.controlScope === undefined ? card.controlAvailable !== false : card.controlAvailable === true;
  }

  private sameHoldTarget(left: HoldGesture['target'], right: HoldGesture['target']): boolean {
    return left.widgetId === right.widgetId && left.scope === right.scope
      && left.field.id === right.field.id && left.field.key === right.field.key
      && left.field.role === right.field.role && left.field.valueType === right.field.valueType;
  }

  private cardTarget(card: PanelCard): HoldGesture['target'] {
    return { field: card.field, widgetId: card.widget.widgetId, scope: card.controlScope };
  }

  private retireHolds(): void {
    if (!this.ready || !this.active || !this.interactive) { this.holds.clear(); return; }

    for (const [id, target] of this.holds) {
      const card = this.cards.find(item => item.field.key === target.field.key);

      if (!card || !card.field.writable || !this.holdAvailable(card)
        || !this.sameHoldTarget(target, this.cardTarget(card))) this.holds.delete(id);
    }
  }

  private receiveHold(card: PanelCard | undefined, input: { key?: unknown; kind?: unknown; value?: unknown; hold?: unknown }): void {
    const hold = input.hold as HoldGesture | undefined;

    if (!hold || typeof hold !== 'object' || typeof hold.id !== 'string' || !hold.id.length || hold.id.length > 128
      || !['press', 'release'].includes(hold.phase) || !hold.target || typeof hold.target !== 'object'
      || !hold.target.field || typeof hold.target.field !== 'object' || typeof hold.target.widgetId !== 'string'
      || hold.target.scope !== undefined && typeof hold.target.scope !== 'string'
      || input.key !== hold.target.field.key || input.kind !== 'toggle' || input.value !== (hold.phase === 'press')) return;

    let target: HoldGesture['target'];

    if (hold.phase === 'press') {
      if (!card || card.disabled || !card.field.writable || card.field.valueType !== 'boolean' || !this.holdAvailable(card)
        || !this.sameHoldTarget(hold.target, this.cardTarget(card)) || this.holds.has(hold.id) || this.holds.size >= 32) return;

      // Only authoritative host metadata survives the untrusted frame boundary.
      target = { ...this.cardTarget(card), field: { ...card.field } };
      this.holds.set(hold.id, target);
    } else {
      const original = this.holds.get(hold.id);

      if (!original || !this.sameHoldTarget(hold.target, original)) return;

      this.holds.delete(hold.id);

      // Busy may suppress new presses, but never an accepted owner's release.
      // Availability, binding, permissions and the outer lifecycle remain fenced.
      if (!card || !card.field.writable || !this.holdAvailable(card)
        || !this.sameHoldTarget(original, this.cardTarget(card))) return;

      target = original;
    }

    this.action.emit({ field: target.field, widgetId: target.widgetId, kind: 'toggle', value: input.value as boolean,
      hold: { id: hold.id, phase: hold.phase, target } });
  }

  private validateAction(card: PanelCard, input: { kind?: unknown; value?: unknown }): Pick<PanelAction, 'kind' | 'value'> | undefined {
    const field = card.field;
    let { kind, value } = input;
    const numeric = field.valueType === 'integer' || field.valueType === 'number';

    if (kind === 'draft') {
      if ((!numeric && field.valueType !== 'text') || typeof value !== 'string' || value.length > 8192) return;

      this.drafts.set(field.key, value);

      return { kind, value };
    }

    if (kind === 'commit') {
      const raw = this.drafts.get(field.key) ?? card.draft;

      value = numeric && raw.trim() ? Number(raw) : raw;
      kind = numeric ? 'range' : 'select';
    }

    if (kind === 'invoke') {
      return field.role === 'action' && ['boolean', 'null'].includes(field.valueType) ? { kind } : undefined;
    }

    if (kind === 'toggle') return field.valueType === 'boolean' && typeof value === 'boolean' ? { kind, value } : undefined;

    if (kind === 'range') {
      if (!numeric || typeof value !== 'number' || !Number.isFinite(value)
        || field.valueType === 'integer' && !Number.isSafeInteger(value)
        || field.minimum !== undefined && value < field.minimum
        || field.maximum !== undefined && value > field.maximum) return;

      if (field.step) {
        const steps = (value - (field.minimum ?? 0)) / field.step;

        if (Math.abs(steps - Math.round(steps)) > 1e-7) return;
      }

      return { kind, value };
    }

    if (kind === 'select' && field.valueType === 'text' && typeof value === 'string'
      && new TextEncoder().encode(value).length <= (field.maxLength ?? 8192)
      && (!field.choices?.length || field.choices.includes(value))) return { kind, value };

    return undefined;
  }
}
