import { Component, EventEmitter, Input, OnChanges, Output, SimpleChanges } from '@angular/core';
import { DisplayGrid, Gridster, GridsterItem, GridType, type GridsterConfig, type GridsterItemConfig } from 'angular-gridster2';
import type { DeviceUiEndpoint } from '../../core/device-v2/device-ui.port';
import { originalBackground, type OriginalWidget } from './imported-document';
import { originalField } from './original-binding';
import type { DraftEntry } from './original-draft';
import { renderLayers } from './original-board-layers';
import { OriginalTileComponent } from './original-tile';

export type Cell = DraftEntry & { grid: GridsterItemConfig };
export const positions = ({ x, y, cols, rows }: GridsterItemConfig) => ({ x, y, cols, rows });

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
export class OriginalBoardComponent implements OnChanges {
  @Input({ required: true }) cells: readonly Cell[] = [];
  @Input() endpoints: readonly DeviceUiEndpoint[] = [];
  @Input() hiddenKeys: readonly string[] = [];
  @Input() pending: ReadonlySet<string> = new Set();
  @Input() offline = false;
  @Input() editing = false;
  @Input() showKeys = true;
  // There is no command port in the AI studio. Device pages recheck on dispatch.
  @Input() enabled?: (widget: OriginalWidget, target?: DeviceUiEndpoint) => boolean;
  @Output() readonly press = new EventEmitter<PointerEvent>();
  @Output() readonly inspect = new EventEmitter<{item: Cell; event: MouseEvent}>();
  @Output() readonly command = new EventEmitter<{item: Cell; value: unknown}>();
  readonly background = originalBackground;
  gridOptions = options(false);
  drawing: GridsterItemConfig[] = [];

  ngOnChanges(changes: SimpleChanges): void {
    if (!changes['cells'] && !changes['editing']) return;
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
      itemChangeCallback: item => {
        const grid = originals.get(item);
        if (this.editing && grid) Object.assign(grid, positions(item));
      },
    };
  }

  field(w: OriginalWidget): DeviceUiEndpoint | undefined {
    return this.hiddenKeys.includes(w.key) ? undefined : originalField(w, this.endpoints);
  }

  isSpacer(w: OriginalWidget): boolean {
    return w.type === 'btn' && !w.key && !w['t0'] && !w['t1'] && !w['tex'] && !w['text']
      && !w['ico'] && !w['icon'] && !w.lstyle && !Number(w['mode'] ?? 0) && w.bg == null;
  }
}
