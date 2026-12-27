import { ChangeDetectionStrategy, ChangeDetectorRef, Component, EventEmitter, Input, OnChanges, OnDestroy, Output, ViewChild, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { DEVICE_CONSOLE_HOST } from '../../core/device-v2/console-host';
import type { DeviceUiEndpoint } from '../../core/device-v2/device-ui.port';
import type { CapabilityDisplayMetadata } from '../../core/device-v2/display-metadata';
import { getAuthSessionBinding, isAuthSessionScopeCurrent } from '../../core/services/auth-session-scope';
import { DataService } from '../../core/services/data.service';
import { GenerationCreditsComponent, generationCreditScope } from '../../sections/device/device-uic/generation-credits.component';
import type { InterfaceTile } from '../../sections/device/device-uic/interface-draft';
import { interfaceGenerationErrorMessage } from '../../sections/device/device-uic/interface-generation-error';
import { componentRequest, InterfaceGenerationService } from '../../sections/device/device-uic/interface-generation.service';
import { originalAiExport, ORIGINAL_COPY_MAX_ROWS } from './original-ai-export';
import { originalAiArrangement, originalAiTiles } from './original-ai-layout';
import type { DraftEntry } from './original-draft';
import { OriginalBoardComponent, cell, type Cell } from './original-board';
import { OriginalBackdropDirective } from './original-backdrop.directive';
import { checkedOriginalSkin, isOriginalImagePath, originalSkin, type OriginalSkin } from './imported-document';

// Keep the anonymous component request aligned with the gateway's default.
// Deployments can impose a lower limit, so a local match never implies acceptance.
const maxComponentRequestBytes = 32 * 1024;

const interrupted = '已停止等待，保留当前预览。已发出的请求仍可能消耗额度。';

function originalGenerationMessage(error: unknown): string {
  const failure = error as { httpStatus?: number; status?: number; code?: string; retryAfterSeconds?: number } | undefined;
  const status = failure?.httpStatus ?? failure?.status;
  // Only admission throttles carry HTTP 429. A rate limit in the stream
  // can follow a partial result and must retain the usage warning.
  if (status === 429 && failure?.code === 'INTERFACE_AI_RATE_LIMIT') {
    const seconds = failure.retryAfterSeconds;
    return seconds !== undefined && Number.isInteger(seconds) && seconds >= 1 && seconds <= 60
      ? `生成请求过于频繁，请在 ${seconds} 秒后再试。` : '生成请求过于频繁，请稍后再试。';
  }
  if (status === 413) return '生成请求过大，请缩短描述或减少可见功能。';
  // INVALID_REQUEST can mean a configured body limit or invalid fields.
  if (status === 400 && failure?.code === 'INVALID_REQUEST') return '生成请求未通过校验，请检查组件或缩短描述。';
  return interfaceGenerationErrorMessage(error);
}

@Component({
  selector: 'app-original-ai-studio',
  standalone: true,
  imports: [FormsModule, OriginalBoardComponent, OriginalBackdropDirective, GenerationCreditsComponent],
  templateUrl: './original-ai-studio.component.html',
  styleUrls: ['./original-ai-studio.component.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class OriginalAiStudioComponent implements OnChanges, OnDestroy {
  @Input({ required: true }) endpoints: readonly DeviceUiEndpoint[] = [];
  @Input() capabilityNames?: readonly CapabilityDisplayMetadata[];
  @Input({ required: true }) scopeKey = '';
  @Input() active = true;
  // Switching formats keeps the proposal mounted, but only the visible
  // studio should own a balance request.
  @Input() previewVisible = true;
  @Input() backgrounded = false;
  @Input() offerApply = false;
  @Input() replacementWarning = '';
  @Input() allowAi = true;
  @Input() skin: OriginalSkin = originalSkin();
  @Input() parentImageReady = false;
  @ViewChild(OriginalBackdropDirective) private backdrop?: OriginalBackdropDirective;
  protected get imageReady(): boolean {
    return this.offerApply ? this.parentImageReady : !!this.backdrop?.visibleFor(this.skin.background.img);
  }
  @Input() offline = false;
  @Input() deviceName = '';
  @Output() readonly accept = new EventEmitter<DraftEntry[]>();
  @Output() readonly closed = new EventEmitter<void>();
  @Output() readonly previewChanged = new EventEmitter<void>();

  private readonly data = inject(DataService);
  private readonly service = inject(InterfaceGenerationService);
  private readonly host = inject(DEVICE_CONSOLE_HOST, { optional: true });
  private readonly cd = inject(ChangeDetectorRef);
  private readonly account = this.data.authDataChanged?.subscribe(() => this.authChanged());
  private readonly renewed = this.data.authTokensRenewed?.subscribe(() => this.authChanged());
  @ViewChild(GenerationCreditsComponent) private credits?: GenerationCreditsComponent;
  private request?: AbortController;
  private owner = '';
  private paused?: { owner: string; prompt: string; proposal?: DraftEntry[]; message: string };
  private copyVersion = 0;
  copyMessage = '';
  private source: InterfaceTile[] = [];
  private basic: DraftEntry[] = [];
  private basicNames?: readonly CapabilityDisplayMetadata[];
  cells: Cell[] = [];
  readonly copyMaxRows = ORIGINAL_COPY_MAX_ROWS;
  layoutRows = 0;
  private arrangement: DraftEntry[] = [];
  confirmingReplacement?: DraftEntry[];
  get entries(): DraftEntry[] { return this.arrangement; }
  set entries(next: DraftEntry[]) {
    const previous = this.arrangement;
    this.confirmingReplacement = undefined;
    this.arrangement = next;
    this.cells = next.map(cell);
    this.layoutRows = next.reduce((height, { widget }) => Math.max(height, widget.y + widget.rows), 0);
    if (previous.length && previous !== next) this.previewChanged.emit();
  }
  values = new Map<string, unknown>();
  prompt = '';
  message = '';
  get busy(): boolean { return !!this.request; }
  get renewing(): boolean { return this.active && !!this.paused; }
  get generated(): boolean { return this.entries !== this.basic; }
  get creditScope(): string | undefined {
    return this.previewVisible && this.allowAi && this.active ? generationCreditScope(this.data) : undefined;
  }

  // The local ids assigned to AI are positional. Retire a proposal if a
  // binding, permission, range, order or owner changes, never on a live sample.
  private identity(holding = false, endpoints = this.endpoints): string {
    if (!this.scopeKey) return '';
    // A rotation publishes the replacement before storage commits. The
    // provisional subject can only hold a draft, never enable generation.
    const auth = this.allowAi ? this.data.auth : undefined;
    const binding = auth && getAuthSessionBinding(auth);
    const scope = (this.data.isAuthCommitted || holding) && auth?.accessToken
      && auth.uuid && auth.uuid === this.data.user?.id && binding?.isCurrent() && isAuthSessionScopeCurrent(binding.scope)
      ? [auth.uuid, binding.scope.region, binding.scope.authority] : undefined;
    if (!this.active && (!this.backgrounded || !scope)) return '';
    return JSON.stringify([this.scopeKey, this.data.sessionEpoch, scope, this.allowAi,
      endpoints.map(f => [f.id, f.key, f.role, f.valueType, f.manifestKind, f.manifestType,
        f.readable, f.writable, f.minimum, f.maximum, f.step, f.maxLength, f.unit, f.choices])]);
  }

  // The parent can observe a new State before Angular refreshes our inputs.
  // Compare with the captured owner, not with a mutable endpoint reference.
  matchesPreview(scopeKey: string, endpoints: readonly DeviceUiEndpoint[]): boolean {
    return this.active && !!this.owner && scopeKey === this.scopeKey && this.owner === this.identity(false, endpoints);
  }

  private authChanged(): void {
    this.syncPreview(true);
    this.cd.markForCheck();
  }

  ngOnChanges(): void { this.syncPreview(false); }

  private syncPreview(authChange: boolean): void {
    const previous = this.paused?.owner ?? this.owner;
    const owner = this.identity();
    const renewing = !!previous && previous !== owner && !this.data.isAuthCommitted && previous === this.identity(true);
    // A different account needs new device inputs from the parent.
    if (authChange && previous !== owner && !renewing) {
      this.clear();
      return;
    }
    if (!this.active || renewing) {
      if (this.owner && (renewing || this.owner === owner)) {
        const paused = { owner: this.owner, prompt: this.prompt, proposal: this.generated ? this.entries.slice() : undefined,
          message: this.busy ? interrupted : this.message };
        this.clear();
        this.paused = paused;
      } else if (!renewing && (!owner || this.paused?.owner !== owner)) {
        this.clear();
      }
      return;
    }
    if (owner !== this.owner) {
      const resume = this.paused?.owner === owner ? this.paused : undefined;
      this.clear();
      if (!owner) return;
      this.owner = owner;
      try {
        this.source = originalAiTiles(this.endpoints);
        if (this.source.length) {
          this.basicNames = this.capabilityNames;
          this.basic = originalAiArrangement(this.endpoints, this.source, this.basicNames);
          this.entries = resume?.proposal ?? this.basic;
          this.prompt = resume?.prompt ?? '';
          this.message = resume?.message ?? '';
        }
      } catch {
        this.message = '旧版布局一次最多生成 64 个组件，请先隐藏不需要的功能。';
      }
    }
    // Display metadata can arrive after the manifest. Keep an existing
    // generation intact; Reset should still use the current device names.
    if (owner && this.basic.length && this.basicNames !== this.capabilityNames) {
      const generated = this.generated;
      this.basicNames = this.capabilityNames;
      const updated = originalAiArrangement(this.endpoints, this.source, this.basicNames);
      const renamed = updated.some(({ widget }, index) => widget['t0'] !== this.basic[index]?.widget['t0']);
      if (renamed) this.basic = updated;
      if (renamed && !generated) {
        this.clearCopy();
        this.entries = this.basic;
      }
    }
    if (owner) this.values = new Map(this.endpoints.filter(f => f.readable).map(f => [f.key, f.value]));
  }

  private clear(): void {
    this.request?.abort();
    this.request = undefined;
    this.paused = undefined;
    this.clearCopy();
    this.owner = this.prompt = this.message = '';
    this.source = [];
    this.basicNames = undefined;
    this.entries = this.basic = [];
    this.values.clear();
  }

  ngOnDestroy(): void {
    this.account?.unsubscribe();
    this.renewed?.unsubscribe();
    this.clear();
  }

  reset(): void {
    if (this.busy) return;
    this.clearCopy();
    this.entries = this.basic;
    this.message = '';
  }

  cancel(): void {
    if (!this.request) return;
    this.interruptGeneration();
    if (this.creditScope) this.credits?.refresh(true);
  }

  // A visibility event can arrive before Angular updates the active input.
  // Retire the request immediately without starting a background credit read.
  interruptGeneration(): void {
    const request = this.request;
    if (!request) return;
    this.request = undefined;
    this.message = interrupted;
    request.abort();
    this.cd.markForCheck();
  }

  async generate(): Promise<void> {
    if (this.busy || !this.source.length || !this.creditScope || !this.owner || this.owner !== this.identity()) return;
    this.confirmingReplacement = undefined;
    this.clearCopy();
    const prompt = this.prompt.trim() || '保留所有组件，开关和操作放在前面，相关读数排在一起，使用简短的中文标题。';
    if (prompt.length > 1200 ||
      new TextEncoder().encode(JSON.stringify(componentRequest(prompt, this.source, 'natural'))).length > maxComponentRequestBytes) {
      this.message = '组件和描述超出上限，请缩短描述或减少可见功能。当前预览已保留。';
      return;
    }
    const controller = this.request = new AbortController();
    this.message = '';
    this.credits?.refresh();
    try {
      const result = await this.service.generate(prompt, this.source, 'natural', { signal: controller.signal });
      if (this.request !== controller || this.owner !== this.identity()) return;
      this.entries = originalAiArrangement(this.endpoints, result.tiles, this.capabilityNames);
    } catch (error) {
      if (this.request === controller && this.owner === this.identity()) {
        this.message = originalGenerationMessage(error) + (this.generated ? '当前显示上一次生成的布局。' : '');
      }
    } finally {
      if (this.request === controller) {
        this.request = undefined;
        if (this.owner !== this.identity()) this.clear();
        else this.credits?.refresh(true);
        this.cd.markForCheck();
      }
    }
  }

  adopt(confirmed = false): void {
    if (!this.offerApply || this.busy || !this.entries.length || this.owner !== this.identity()) return;
    if (confirmed && this.confirmingReplacement !== this.entries) return;
    if (!confirmed && this.replacementWarning) {
      this.confirmingReplacement = this.entries;
      return;
    }
    this.confirmingReplacement = undefined;
    this.accept.emit(this.entries.map(({ widget }) => ({ index: -1, widget: { ...widget } })));
  }

  private clearCopy(): void {
    this.copyVersion++;
    this.copyMessage = '';
  }

  get copyWithoutPhoto(): boolean {
    const image = checkedOriginalSkin(this.skin)?.background.img;
    return !!image && !isOriginalImagePath(image);
  }

  async copy(): Promise<void> {
    if (this.busy || !this.entries.length || this.layoutRows > this.copyMaxRows || this.owner !== this.identity()) return;
    this.clearCopy();
    const version = this.copyVersion;
    const skin = this.skin;
    const entries = this.entries;
    const withoutPhoto = this.copyWithoutPhoto;
    let layout: string;
    try {
      layout = originalAiExport(entries, withoutPhoto ? originalSkin() : skin);
    } catch (error) {
      this.copyMessage = error instanceof Error && error.message === 'ORIGINAL_AI_EXPORT_GRID'
        ? '部分组件超出原版画布或互相重叠，未复制。'
        : '部分组件无法完整导入原版编辑器，未复制。';
      return;
    }
    let message = withoutPhoto ? '已复制组件，不含自定义背景网址。' : '已复制旧版配置，可粘贴到原版编辑器。';
    try {
      if (this.host?.copyText) await this.host.copyText(layout);
      else await navigator.clipboard.writeText(layout);
    } catch { message = '未能复制，请检查剪贴板权限。'; }
    if (version === this.copyVersion && entries === this.entries && skin === this.skin
      && this.owner === this.identity() && !this.busy) {
      this.copyMessage = message;
      this.cd.markForCheck();
    }
  }
}
