import { Component, EventEmitter, Input, OnChanges, Output, SimpleChanges, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { DisplayGrid, Gridster, GridsterItem, GridType, type GridsterConfig, type GridsterItemConfig } from 'angular-gridster2';
import type { DeviceUiEndpoint } from '../../core/device-v2/device-ui.port';
import { hasLegacyLayout, type LegacyImportRecord } from '../../core/model/legacy-import.model';
import { DataService } from '../../core/services/data.service';
import { configList, styleList, widgetList } from '../layouter2/widgets/config';
import { originalBackground, originalSkin, readOriginalDocument, type OriginalDocument, type OriginalWidget } from './imported-document';
import { acceptsOriginalCommand, canUseOriginalControl, originalField, type ImportedCommand } from './original-binding';
import { entriesOf, originalDraftKey, restoreOriginalDraft, storeOriginalDraft, type DraftEntry } from './original-draft';
import { OriginalTileComponent } from './original-tile';
import { OriginalAiStudioComponent } from './original-ai-studio.component';

type Cell = DraftEntry & { grid: GridsterItemConfig };
type StudioSession = { scopeKey: string; endpoints: readonly DeviceUiEndpoint[] };
const positions = ({ x, y, cols, rows }: GridsterItemConfig) => ({ x, y, cols, rows });
function cell(entry: DraftEntry): Cell {
  // Gridster options and callbacks must never come from imported data.
  const layerIndex = entry.widget['layerIndex'] === 2 ? 2 : entry.widget['layerIndex'] === 0 ? 0 : 1;
  return { ...entry, grid: { ...positions(entry.widget), layerIndex } };
}
function options(edit: boolean): GridsterConfig {
  return {
    gridType: GridType.ScrollVertical, setGridSize: true, mobileBreakpoint: 0,
    minCols: 8, maxCols: 8, minRows: edit ? 8 : 1, maxRows: 200,
    maxItemCols: 8, maxItemRows: 200, maxItemArea: 1600, margin: 5, outerMargin: false,
    displayGrid: edit ? DisplayGrid.Always : DisplayGrid.None,
    allowMultiLayer: true, defaultLayerIndex: 1, maxLayerIndex: 2, baseLayerIndex: 2,
    draggable: { enabled: edit, ignoreContent: true, dragHandleClass: 'original-handle' },
    resizable: { enabled: false }, pushItems: edit, swap: edit, swapWhileDragging: edit,
    scrollToNewItems: false, disableScrollHorizontal: true,
  };
}

@Component({
  standalone: true,
  selector: 'app-imported-layout',
  imports: [FormsModule, Gridster, GridsterItem, OriginalTileComponent, OriginalAiStudioComponent],
  templateUrl: './imported-layout.html',
  styleUrls: ['./imported-layout.scss'],
})
export class ImportedLayoutComponent implements OnChanges {
  private readonly data = inject(DataService);
  @Input({ required: true }) record!: LegacyImportRecord;
  @Input() devicePage = false;
  @Input() connected = false;
  skin = originalSkin();
  readonly background = originalBackground;
  menuOpen = false;
  infoOpen = false;
  @Input() endpoints: readonly DeviceUiEndpoint[] = [];
  @Input() generationScope = '';
  @Input() generationActive = false;
  @Input() allowBlank = false;
  @Input() controlScope = '';
  @Input() controlEnabled = false;
  @Input() editable = true;
  @Input() pending: ReadonlySet<string> = new Set();
  @Input() errors: ReadonlyMap<string, string> = new Map();
  @Input() hiddenKeys: readonly string[] = [];
  @Output() readonly control = new EventEmitter<ImportedCommand>();
  @Output() readonly editingChange = new EventEmitter<boolean>();

  readonly palette = widgetList.filter(w => ['tex','btn','num','ran','col','inp'].includes(w.type));
  availableStyles(w: OriginalWidget): { cols: number; rows: number }[] {
    if (w.type === 'tex') return [[2,1],[4,1],[2,2],[4,2],[2,2],[8,1],[8,2]].map(([cols, rows]) => ({ cols, rows }));
    if (w.type === 'deb' || w.type === 'cha') return [{ cols: 8, rows: 3 }, { cols: 8, rows: 4 }];
    if (w.type === 'tim') return [{ cols: 2, rows: 2 }, { cols: 1, rows: 1 }];
    return Object.prototype.hasOwnProperty.call(styleList, w.type) ? styleList[w.type] : [];
  }

  setStyle(w: OriginalWidget, index: number): void {
    const size = this.availableStyles(w)[index];
    if (!size) return;
    w.lstyle = index;
    w.cols = size.cols;
    w.rows = size.rows;
    w.x = Math.min(w.x, 8 - w.cols);
    w.y = Math.min(w.y, 200 - w.rows);
  }
  original?: OriginalDocument;
  cells: Cell[] = [];
  gridOptions = options(false);
  editing = false;
  customized = false;
  selected?: Cell;
  form?: OriginalWidget;
  status = '';
  studio?: StudioSession;
  private generatedScope?: string;
  private storageKey?: string;
  private epoch = -1;
  private saved: DraftEntry[] = [];
  private press?: { x: number; y: number };

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['record'] || changes['allowBlank']) {
      this.menuOpen = this.infoOpen = false;
      this.status = '';
      this.customized = false;
      this.epoch = this.data.sessionEpoch;
      this.storageKey = this.draftKey();
      this.original = readOriginalDocument(this.record.snapshot.layout);
      if (this.allowBlank && this.devicePage && this.record.logicalDeviceId && !hasLegacyLayout(this.record)) {
        this.original = { dashboard: [], config: {} };
      }
      this.skin = originalSkin(this.original);
      this.saved = this.original ? entriesOf(this.original) : [];
      if (this.storageKey && this.original) {
        try {
          const raw = localStorage.getItem(this.storageKey);
          if (raw) {
            const local = restoreOriginalDraft(raw, this.original);
            if (local) { this.saved = local; this.customized = true; }
            else this.status = '原布局有变化，已显示新同步的版本。';
          }
        } catch { this.status = '本机存储暂不可用，已显示原布局。'; }
      }
      this.resetBoard(false);
    }
    if (this.editing && (!this.editable || this.record.previewOnly)) this.cancel();
    if (this.generatedScope && this.generatedScope !== this.currentScope()) {
      this.cancel();
    } else if (this.studio && (!this.generationActive || this.studio.scopeKey !== this.currentScope())) {
      this.studio = undefined;
    } else if (this.studio && changes['endpoints']) {
      this.studio.endpoints = this.visibleEndpoints();
    }
  }

  private resetBoard(editing: boolean): void {
    this.studio = this.generatedScope = undefined;
    this.selected = this.form = undefined;
    this.cells = this.saved.map(entry => cell({ index: entry.index, widget: { ...entry.widget } }));
    this.gridOptions = options(editing);
    this.editing = editing;
  }

  edit(): void {
    this.menuOpen = this.infoOpen = false;
    if (this.record.previewOnly || !this.editable || !this.original || this.editing) return;
    this.resetBoard(true);
    this.status = '';
    this.editingChange.emit(true);
  }

  cancel(): void {
    this.resetBoard(false);
    this.status = '';
    this.editingChange.emit(false);
  }

  private draftKey(): string | undefined {
    const key = originalDraftKey(this.record, this.data.auth);
    // A missing original has no dashboard identity. Keep this board separate
    // from a previous import and from future associations of the source.
    return key && this.allowBlank && this.record.logicalDeviceId
      ? key + ':blank:' + this.record.logicalDeviceId : key;
  }

  private sameOwner(): boolean {
    return this.epoch === this.data.sessionEpoch && !!this.data.auth?.accessToken &&
      !!this.storageKey && this.storageKey === this.draftKey();
  }

  get canGenerate(): boolean {
    return this.generationActive && this.hasGenerationAccess() && !this.form
      && this.endpoints.some(field => !this.hiddenKeys.includes(field.key));
  }

  private hasGenerationAccess(): boolean {
    return !!this.original && this.devicePage && !!this.generationScope && this.editable && this.sameOwner()
      && !!this.record.logicalDeviceId && !this.record.previewOnly && !this.record.snapshot.disabled;
  }

  private currentScope(): string {
    return this.hasGenerationAccess() ? JSON.stringify([this.record.logicalDeviceId, this.generationScope,
      this.epoch, this.visibleEndpoints().map(e => [e.id, e.key, e.role, e.valueType, e.manifestKind, e.manifestType,
        e.readable, e.writable, e.minimum, e.maximum, e.step, e.maxLength, e.unit, e.choices])]) : '';
  }

  private visibleEndpoints(): DeviceUiEndpoint[] {
    return this.endpoints.filter(field => !this.hiddenKeys.includes(field.key));
  }

  openStudio(): void {
    if (!this.canGenerate || this.studio) return;
    if (!this.editing && !this.cells.length) this.edit();
    if (!this.editing) return;
    this.studio = { scopeKey: this.currentScope(), endpoints: this.visibleEndpoints() };
    this.status = '';
  }

  closeStudio(request: StudioSession): void {
    if (this.studio === request) this.studio = undefined;
  }

  applyGenerated(request: StudioSession, entries: DraftEntry[]): void {
    if (!request || this.studio !== request) return;
    this.closeStudio(request);
    if (!this.editing || !this.canGenerate || request.scopeKey !== this.currentScope()) return;
    const keys = new Set<string>();
    if (!entries.length || entries.some(({ index, widget }) => {
      if (index !== -1 || keys.has(widget.key) || !this.field(widget)) return true;
      keys.add(widget.key);
      return false;
    })) {
      this.status = '生成的组件与当前设备不匹配，请重新生成。';
      return;
    }
    this.cells = entries.map(({ widget }) => cell({ index: -1, widget: { ...widget } }));
    this.generatedScope = request.scopeKey;
    this.status = '已应用到草稿，确认后请点保存。';
  }

  save(): void {
    if (!this.original || !this.editable || !this.editing || this.form || this.studio || this.record.previewOnly) return;
    if (!this.sameOwner()) { this.status = '账号尚未就绪，请重新打开旧界面。'; return; }
    if (this.generatedScope && this.generatedScope !== this.currentScope()) { this.cancel(); return; }
    const entries = this.cells.map(({ widget, grid, index }) => ({ index, widget: { ...widget, ...positions(grid) } }));
    try {
      storeOriginalDraft(this.storageKey!, this.original, entries);
    } catch {
      this.status = '未能保存到本机，请检查可用空间后重试。';
      return;
    }
    this.saved = entries;
    this.customized = true;
    this.cancel();
    this.status = '已保存到本机';
  }

  restore(): void {
    if (!this.editable || !this.editing || !this.original || this.studio) return;
    this.generatedScope = undefined;
    this.cells = entriesOf(this.original).map(cell);
    this.form = this.selected = undefined;
    this.status = '已载入原布局，保存后生效。';
  }

  field(w: OriginalWidget): DeviceUiEndpoint | undefined {
    return this.hiddenKeys.includes(w.key) ? undefined : originalField(w, this.endpoints);
  }

  // Old panels sometimes include an empty button as a spacer. Preserve its
  // grid coordinates so it remains recoverable when editing the layout.
  isSpacer(w: OriginalWidget): boolean {
    return w.type === 'btn' && !w.key && !w['t0'] && !w['t1'] && !w['tex'] && !w['text']
      && !w['ico'] && !w['icon'] && !w.lstyle && !Number(w['mode'] ?? 0) && w.bg == null;
  }

  compatible(widget: OriginalWidget, field: DeviceUiEndpoint): boolean {
    return !this.hiddenKeys.includes(field.key) && !!originalField({ ...widget, key: field.key }, [field]);
  }

  hasUnlinked(): boolean {
    return this.cells.some(({ widget }) => ['btn','ran','num','inp','col'].includes(widget.type) && !this.field(widget));
  }

  controlErrors(): string[] {
    return Array.from(new Set(this.cells.map(({widget}) => this.errors.get(widget.key)).filter(Boolean))) as string[];
  }

  enabled(w: OriginalWidget, field?: DeviceUiEndpoint): boolean {
    return !!field && this.controlEnabled && !this.editing && !this.record.previewOnly && !this.record.snapshot.disabled &&
      !!this.record.logicalDeviceId && !!this.controlScope && !this.pending.has(w.key) &&
      canUseOriginalControl(w, field);
  }

  emit(item: Cell, value: unknown): void {
    const field = this.field(item.widget);
    if (!this.cells.includes(item) || !field || !this.enabled(item.widget, field)) return;
    if (!acceptsOriginalCommand(item.widget, field, value)) {
      this.status = '输入值超出当前设备允许的范围，请检查数值或步长。';
      return;
    }
    this.status = '';
    this.control.emit({ field, widget: item.widget, value, scope: this.controlScope });
  }

  beginPress(event: PointerEvent): void {
    this.press = { x: event.clientX, y: event.clientY };
  }

  select(item: Cell, event?: MouseEvent): void {
    const start = this.press;
    this.press = undefined;
    if (!this.editing || (event?.detail && start &&
      Math.hypot(event.clientX - start.x, event.clientY - start.y) > 6)) return;
    this.selected = item;
    this.form = { ...item.widget, ...positions(item.grid) };
    this.status = '';
  }

  add(type: string): void {
    if (!this.editing || !this.palette.some(w => w.type === type)) return;
    if (this.cells.length >= 200) { this.status = '已达到旧布局的组件数量上限。'; return; }
    const defaults = configList[type];
    const { cols, rows } = this.availableStyles(defaults)[0];
    let id = 1;
    while (this.cells.some(c => c.widget.key === type + '-' + id)) id++;
    const form = { ...defaults, cols, rows, lstyle: 0, x: 0, y: 0, key: type + '-' + id };
    for (let y = 0; y + rows <= 200; y++) {
      for (let x = 0; x + cols <= 8; x++) {
        if (!this.free({ ...form, x, y })) continue;
        this.selected = undefined;
        this.form = { ...form, x, y };
        this.status = '';
        return;
      }
    }
    this.status = '可用空间不足，请先移除一些组件。';
  }

  closeForm(): void {
    this.form = this.selected = undefined;
    this.status = '';
  }

  inputMode(w: OriginalWidget, mode: string): void {
    w['inputMode'] = mode;
    if (mode === 'number') {
      w['min'] ??= 0;
      w['max'] ??= 100;
      w['step'] ??= 1;
    }
  }

  private free(w: OriginalWidget, skip?: Cell): boolean {
    return this.cells.every(item => {
      const p = item.grid;
      return item === skip || p.layerIndex !== (w['layerIndex'] ?? 1)
        || w.x + w.cols <= p.x || p.x + p.cols <= w.x || w.y + w.rows <= p.y || p.y + p.rows <= w.y;
    });
  }

  apply(): void {
    if (!this.form || !this.editing) return;
    const w = this.form;
    if (![w.x, w.y, w.cols, w.rows].every(Number.isInteger)
        || w.x < 0 || w.y < 0 || w.cols < 1 || w.rows < 1 || w.x + w.cols > 8 || w.y + w.rows > 200) {
      this.status = '请将组件放在 8 列、200 行的画布内。'; return;
    }
    const old = this.selected?.grid;
    if ((!old || old.x !== w.x || old.y !== w.y || old.cols !== w.cols || old.rows !== w.rows)
        && !this.free(w, this.selected)) { this.status = '这里已有组件，请调整位置或大小。'; return; }
    if ((w.type === 'ran' || w['inputMode'] === 'number')
      && (!(Number(w['min'] ?? 0) < Number(w['max'] ?? 100)) || !(Number(w['step'] ?? 1) > 0))) {
      this.status = '最大值应大于最小值，步长应大于零。'; return;
    }
    const replacement = cell({ index: this.selected?.index ?? -1, widget: { ...w } });
    this.cells = this.selected
      ? this.cells.map(entry => entry === this.selected ? replacement : entry)
      : [...this.cells, replacement];
    this.closeForm();
  }

  remove(): void {
    if (!this.editing || !this.selected) return;
    this.cells = this.cells.filter(item => item !== this.selected);
    this.closeForm();
  }
}
