import { ChangeDetectionStrategy, ChangeDetectorRef, Component, EventEmitter, Input, OnChanges, OnDestroy, Output, ViewChild, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { DEVICE_CONSOLE_HOST } from '../../core/device-v2/console-host';
import type { DeviceUiEndpoint } from '../../core/device-v2/device-ui.port';
import { DataService } from '../../core/services/data.service';
import { GenerationCreditsComponent, generationCreditScope } from '../../sections/device/device-uic/generation-credits.component';
import type { InterfaceTile } from '../../sections/device/device-uic/interface-draft';
import { interfaceGenerationErrorMessage } from '../../sections/device/device-uic/interface-generation-error';
import { componentRequest, InterfaceGenerationService } from '../../sections/device/device-uic/interface-generation.service';
import { originalAiExport, ORIGINAL_COPY_MAX_ROWS } from './original-ai-export';
import { originalAiArrangement, originalAiTiles } from './original-ai-layout';
import type { DraftEntry } from './original-draft';
import { OriginalBoardComponent, cell, type Cell } from './original-board';
import { originalSkin, type OriginalSkin } from './imported-document';

@Component({
  selector: 'app-original-ai-studio',
  standalone: true,
  imports: [FormsModule, OriginalBoardComponent, GenerationCreditsComponent],
  templateUrl: './original-ai-studio.component.html',
  styleUrls: ['./original-ai-studio.component.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class OriginalAiStudioComponent implements OnChanges, OnDestroy {
  @Input({ required: true }) endpoints: readonly DeviceUiEndpoint[] = [];
  @Input({ required: true }) scopeKey = '';
  @Input() active = true;
  @Input() backgrounded = false;
  @Input() offerApply = false;
  @Input() allowAi = true;
  @Input() skin: OriginalSkin = originalSkin();
  @Input() offline = false;
  @Input() deviceName = '';
  @Output() readonly accept = new EventEmitter<DraftEntry[]>();
  @Output() readonly closed = new EventEmitter<void>();

  private readonly data = inject(DataService);
  private readonly service = inject(InterfaceGenerationService);
  private readonly host = inject(DEVICE_CONSOLE_HOST, { optional: true });
  private readonly cd = inject(ChangeDetectorRef);
  private readonly account = this.data.authDataChanged?.subscribe(() => {
    if ((this.paused?.owner ?? this.owner) !== this.identity()) this.clear();
    this.cd.markForCheck();
  });
  @ViewChild(GenerationCreditsComponent) private credits?: GenerationCreditsComponent;
  private request?: AbortController;
  private owner = '';
  private paused?: { owner: string; prompt: string; proposal?: DraftEntry[]; interrupted: boolean };
  private source: InterfaceTile[] = [];
  private basic: DraftEntry[] = [];
  cells: Cell[] = [];
  readonly copyMaxRows = ORIGINAL_COPY_MAX_ROWS;
  layoutRows = 0;
  private arrangement: DraftEntry[] = [];
  get entries(): DraftEntry[] { return this.arrangement; }
  set entries(next: DraftEntry[]) {
    this.arrangement = next;
    this.cells = next.map(cell);
    this.layoutRows = next.reduce((height, { widget }) => Math.max(height, widget.y + widget.rows), 0);
  }
  values = new Map<string, unknown>();
  prompt = '';
  message = '';
  get busy(): boolean { return !!this.request; }
  get generated(): boolean { return this.entries !== this.basic; }
  get creditScope(): string | undefined {
    return this.allowAi && this.active ? generationCreditScope(this.data) : undefined;
  }

  // The local ids assigned to AI are positional. Retire a proposal if a
  // binding, permission, range, order or owner changes, never on a live sample.
  private identity(): string {
    if (!this.scopeKey) return '';
    const scope = this.allowAi ? generationCreditScope(this.data) : undefined;
    if (!this.active && (!this.backgrounded || !scope)) return '';
    return JSON.stringify([this.scopeKey, this.data.sessionEpoch, scope, this.allowAi,
      this.endpoints.map(f => [f.id, f.key, f.role, f.valueType, f.manifestKind, f.manifestType,
        f.readable, f.writable, f.minimum, f.maximum, f.step, f.maxLength, f.unit, f.choices])]);
  }

  ngOnChanges(): void {
    const owner = this.identity();
    if (!this.active) {
      // Only an authenticated, temporary app pause may keep the completed
      // proposal. Retire the request and remove all actionable preview state.
      if (owner && this.owner === owner) {
        const paused = { owner, prompt: this.prompt, proposal: this.generated ? this.entries.slice() : undefined,
          interrupted: this.busy };
        this.clear();
        this.paused = paused;
      } else if (!owner || this.paused?.owner !== owner) {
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
          this.basic = originalAiArrangement(this.endpoints, this.source);
          this.entries = resume?.proposal ?? this.basic;
          this.prompt = resume?.prompt ?? '';
          if (resume?.interrupted) this.message = '已停止等待，保留当前预览。已发出的请求仍可能消耗额度。';
        }
      } catch {
        this.message = '旧版布局一次最多生成 64 个组件，请先隐藏不需要的功能。';
      }
    }
    if (owner) this.values = new Map(this.endpoints.filter(f => f.readable).map(f => [f.key, f.value]));
  }

  private clear(): void {
    this.request?.abort();
    this.request = undefined;
    this.paused = undefined;
    this.owner = this.prompt = this.message = '';
    this.source = [];
    this.entries = this.basic = [];
    this.values.clear();
  }

  ngOnDestroy(): void {
    this.account?.unsubscribe();
    this.clear();
  }

  reset(): void {
    if (this.busy) return;
    this.entries = this.basic;
    this.message = '';
  }

  cancel(): void {
    if (!this.request) return;
    this.request.abort();
    this.request = undefined;
    this.message = '已停止等待，保留当前预览。已发出的请求仍可能消耗额度。';
    if (this.creditScope) this.credits?.refresh(true);
  }

  async generate(): Promise<void> {
    if (this.busy || !this.source.length || !this.creditScope || !this.owner || this.owner !== this.identity()) return;
    const prompt = this.prompt.trim() || '保留所有组件，开关和操作放在前面，相关读数排在一起，使用简短的中文标题。';
    if (prompt.length > 1200 || new TextEncoder().encode(JSON.stringify(componentRequest(prompt, this.source, 'natural'))).length > 4096) {
      this.message = '组件和描述超出上限，请缩短描述或减少可见功能。基础布局仍可使用。';
      return;
    }
    const controller = this.request = new AbortController();
    this.message = '';
    this.credits?.refresh();
    try {
      const result = await this.service.generate(prompt, this.source, 'natural', { signal: controller.signal });
      if (this.request !== controller || this.owner !== this.identity()) return;
      this.entries = originalAiArrangement(this.endpoints, result.tiles);
    } catch (error) {
      if (this.request === controller && this.owner === this.identity()) this.message = interfaceGenerationErrorMessage(error);
    } finally {
      if (this.request === controller) {
        this.request = undefined;
        if (this.owner !== this.identity()) this.clear();
        else this.credits?.refresh(true);
        this.cd.markForCheck();
      }
    }
  }

  adopt(): void {
    if (!this.offerApply || this.busy || !this.entries.length || this.owner !== this.identity()) return;
    this.accept.emit(this.entries.map(({ widget }) => ({ index: -1, widget: { ...widget } })));
  }

  async copy(): Promise<void> {
    if (this.busy || !this.entries.length || this.layoutRows > this.copyMaxRows || this.owner !== this.identity()) return;
    const entries = this.entries;
    let layout: string;
    try {
      layout = originalAiExport(entries, this.skin);
    } catch (error) {
      this.message = error instanceof Error && error.message === 'ORIGINAL_AI_EXPORT_GRID'
        ? '部分组件超出原版画布或互相重叠，未复制。'
        : '部分组件无法完整导入原版编辑器，未复制。';
      return;
    }
    let message = '已复制旧版配置，可粘贴到原版编辑器。';
    try {
      if (this.host?.copyText) await this.host.copyText(layout);
      else await navigator.clipboard.writeText(layout);
    } catch { message = '未能复制，请检查剪贴板权限。'; }
    if (entries === this.entries && this.owner === this.identity() && !this.busy) {
      this.message = message;
      this.cd.markForCheck();
    }
  }
}
