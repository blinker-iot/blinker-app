import type { ChartLookup } from './original-history';
import { Component, EventEmitter, Input, OnChanges, OnDestroy, Output, SimpleChanges } from '@angular/core';
import { DisplayGrid, Gridster, GridsterItem, GridType, type GridsterConfig, type GridsterItemConfig } from 'angular-gridster2';
import type { DeviceUiEndpoint } from '../../core/device-v2/device-ui.port';
import { originalBackground, type OriginalWidget } from './imported-document';
import { isPublicDebugText, originalField } from './original-binding';
import type { DraftEntry } from './original-draft';
import { renderLayers } from './original-board-layers';
import { OriginalTileComponent } from './original-tile';

export type Cell = DraftEntry & { grid: GridsterItemConfig };
export type SwitchTargetDisplay = Readonly<{ value: boolean | undefined; label: string }>;
export const positions = ({ x, y, cols, rows }: GridsterItemConfig) => ({ x, y, cols, rows });

// One snapshot of readable, unplaced properties. This is neither a command
// binding nor an event log. Don't print action payloads, hidden or ambiguous keys.
export function monitorText(cells: readonly Cell[], endpoints: readonly DeviceUiEndpoint[],
                            hiddenKeys: readonly string[]): string {
  const skip = new Set(hiddenKeys);
  for (const { widget } of cells) if (widget.type !== 'deb') skip.add(widget.key);
  const seen = new Set<string>();
  for (const { key } of endpoints) {
    if (seen.has(key)) skip.add(key);
    seen.add(key);
  }
  // Give the single eligible debug snapshot priority before applying the display limit.
  const visible: DeviceUiEndpoint[] = [];
  for (const field of endpoints) {
    const { key } = field;
    if (!key || skip.has(key) || !field.readable || field.writable || field.role !== 'property') continue;
    if (key === 'debug') {
      if (field.valueType !== 'text' || typeof field.value !== 'string' || !isPublicDebugText(field.value, hiddenKeys)) continue;
      visible.unshift(field);
    } else visible.push(field);
  }
  const lines: string[] = [];
  let remaining = 4096;
  for (const { key, value } of visible) {
    if (!(typeof value === 'string' || typeof value === 'boolean' || typeof value === 'bigint'
      || (typeof value === 'number' && Number.isFinite(value)))) continue;
    const raw = typeof value === 'string' ? JSON.stringify(value) : String(value);
    const line = key === 'debug' && typeof value === 'string' ? value : '{' + JSON.stringify(key) + ':' + raw + '}';
    if (lines.length) remaining--; // newline inserted by join
    if (line.length > remaining) {
      if (remaining > 0) lines.push('…');
      break;
    }
    lines.push(line);
    remaining -= line.length;
  }
  return lines.join('\n');
}

export function cell(entry: DraftEntry): Cell {
  // Only layout coordinates cross into Gridster. Never copy options from the import.
  const layerIndex = entry.widget['layerIndex'] === 2 ? 2 : entry.widget['layerIndex'] === 0 ? 0 : 1;
  return { ...entry, grid: { ...positions(entry.widget), layerIndex } };
}

function options(edit: boolean): GridsterConfig {
  return {
    gridType: GridType.ScrollVertical, setGridSize: true, mobileBreakpoint: 0,
    minCols: 8, maxCols: 8, minRows: 1, maxRows: 200,
    maxItemCols: 8, maxItemRows: 200, maxItemArea: 1600, margin: 5, outerMargin: false,
    displayGrid: DisplayGrid.None,
    allowMultiLayer: true, defaultLayerIndex: 1, maxLayerIndex: 2, baseLayerIndex: 2,
    draggable: { enabled: edit, ignoreContent: true, dragHandleClass: 'original-handle' },
    resizable: { enabled: false }, pushItems: false, swap: edit, swapWhileDragging: edit,
    scrollToNewItems: false, disableScrollHorizontal: true,
  };
}

@Component({
  standalone: true,
  selector: 'app-original-board',
  imports: [Gridster, GridsterItem, OriginalTileComponent],
  templateUrl: './original-board.html',
  styleUrls: ['./original-board.scss'],
})
export class OriginalBoardComponent implements OnChanges, OnDestroy {
  @Input({ required: true }) cells: readonly Cell[] = [];
  @Input() endpoints: readonly DeviceUiEndpoint[] = [];
  @Input() switchTargets?: ReadonlyMap<DeviceUiEndpoint, SwitchTargetDisplay>;
  @Input() chartLookup?: ChartLookup;
  @Input() hiddenKeys: readonly string[] = [];
  @Input() pending: ReadonlySet<string> = new Set();
  @Input() offline = false;
  @Input() controlScope = '';
  @Input() editing = false;
  @Input() showKeys = true;
  // There is no command port in the AI studio. Device pages recheck on dispatch.
  @Input() enabled?: (widget: OriginalWidget, target?: DeviceUiEndpoint) => boolean;
  @Output() readonly press = new EventEmitter<PointerEvent>();
  @Output() readonly inspect = new EventEmitter<{item: Cell; event: MouseEvent}>();
  @Output() readonly command = new EventEmitter<{item: Cell; value: unknown}>();
  get monitor(): string { return monitorText(this.cells, this.endpoints, this.hiddenKeys); }
  readonly background = originalBackground;
  gridOptions = options(false);
  drawing: GridsterItemConfig[] = [];
  private touch?: { item: Cell; id: number; x: number; y: number };
  private pendingTap?: ReturnType<typeof setTimeout>;
  private touchPress = false;

  ngOnChanges(changes: SimpleChanges): void {
    if (!changes['cells'] && !changes['editing']) return;
    this.cancelHandle();
    // Gridster otherwise relocates overlapping imports before the user even
    // starts editing. Drawing levels never replace saved layer numbers.
    const { layers, max } = renderLayers(this.cells);
    const originals = new Map<GridsterItemConfig, GridsterItemConfig>();
    this.drawing = this.cells.map(({ grid }, index) => {
      if (grid.layerIndex === layers[index]) return grid;
      const copy = { ...grid, layerIndex: layers[index] };
      originals.set(copy, grid);
      return copy;
    });
    this.gridOptions = {
      ...options(this.editing), maxLayerIndex: max,
      // Gridster's live swap ignores layerIndex. Its drop-time swap respects it.
      swapWhileDragging: this.editing && new Set(layers).size <= 1,
      itemChangeCallback: item => {
        const grid = originals.get(item);
        if (this.editing && grid) Object.assign(grid, positions(item));
      },
    };
  }

  // Gridster prevents touchstart/end, so Android may never synthesize click.
  // Keep immediate drag and remember the whole path, including a drag back.
  beginHandle(item: Cell, event: PointerEvent): void {
    this.cancelHandle();
    this.touchPress = event.pointerType === 'touch';
    if (!event.isPrimary || event.button !== 0) return;
    this.press.emit(event);
    if (this.touchPress) {
      this.touch = { item, id: event.pointerId, x: event.clientX, y: event.clientY };
    }
  }

  moveHandle(event: PointerEvent): void {
    const start = this.touch;
    if (start && (start.id !== event.pointerId ||
        Math.hypot(event.clientX - start.x, event.clientY - start.y) > 6)) {
      this.touch = undefined;
    }
  }

  releaseHandle(item: Cell, event: PointerEvent): void {
    this.moveHandle(event);
    if (this.touch?.item !== item) return;
    this.touch = undefined;
    // Let Gridster finish its document touchend before the editor makes the board inert.
    this.pendingTap = setTimeout(() => {
      this.pendingTap = undefined;
      if (this.editing && this.cells.includes(item)) this.inspect.emit({ item, event });
    }, 0);
  }

  cancelHandle(): void {
    this.touch = undefined;
    clearTimeout(this.pendingTap);
    this.pendingTap = undefined;
  }

  clickHandle(item: Cell, event: MouseEvent): void {
    // A browser that does produce a compatibility click must not open twice.
    // Keyboard and accessibility activations have no pointer and detail zero.
    if (this.touchPress && (event.detail || (event as PointerEvent).pointerType === 'touch')) return;
    this.inspect.emit({ item, event });
  }

  ngOnDestroy(): void {
    this.cancelHandle();
  }

  field(w: OriginalWidget): DeviceUiEndpoint | undefined {
    return this.hiddenKeys.includes(w.key) ? undefined : originalField(w, this.endpoints);
  }

  reading(w: OriginalWidget, field?: DeviceUiEndpoint): unknown {
    if (w.type === 'deb') return this.monitor;
    if (!field?.readable) return;
    if (!this.editing && !this.offline && w.type === 'btn' && Number(w['mode']) === 1) {
      const target = this.switchTargets?.get(field);
      if (target) return target.value; // Missing actual on failure is unknown, even if State still says off.
    }
    return field.value;
  }

  isSpacer(w: OriginalWidget): boolean {
    return w.type === 'btn' && !w.key && !w['t0'] && !w['t1'] && !w['tex'] && !w['text']
      && !w['ico'] && !w['icon'] && !w.lstyle && !Number(w['mode'] ?? 0) && w.bg == null;
  }
}
