import { describe, expect, it } from 'vitest';
import type { Cell } from './original-board';
import { renderLayers } from './original-board-layers';

function box(x: number, y: number, layerIndex?: number, cols = 2, rows = 2): Cell {
  const grid = { x, y, cols, rows, layerIndex };
  return { index: -1, grid, widget: { ...grid, type: 'tex', key: 'same', lstyle: 0 } };
}

describe('drawing layers for imported boards', () => {
  it('preserves ordinary levels and lets adjacent cells share a layer', () => {
    expect(renderLayers([])).toEqual({ layers: [], max: 2 });
    const cells = [box(0, 0, 2), box(0, 0), box(2, 0, 1), box(0, 2), box(0, 0, 0)];
    expect(renderLayers(cells)).toEqual({ layers: [2, 1, 1, 1, 0], max: 2 });
  });

  it('keeps each later overlap above earlier ones, including chains with disjoint ends', () => {
    const cells = [box(0, 0), box(1, 1), box(2, 2), box(6, 0), box(0, 0)];
    // The last cell overlaps the first two only, so can share the third level.
    expect(renderLayers(cells)).toEqual({ layers: [1, 2, 3, 1, 3], max: 4 });
  });

  it('keeps every saved top widget above the middle and bottom groups across mixed input order', () => {
    const cells = [box(0, 0, 2), box(0, 0), box(0, 0, 0), box(0, 0, 2), box(0, 0, 0), box(0, 0, 1)];
    expect(renderLayers(cells)).toEqual({ layers: [4, 2, 0, 5, 1, 3], max: 5 });
  });

  it('reads current coordinates after dragging without writing display layers back to the draft', () => {
    const cells = [box(0, 0, 1), box(0, 0, 1)];
    expect(renderLayers(cells).layers).toEqual([1, 2]);
    cells[1].grid.x = 2;
    const before = JSON.stringify(cells);
    expect(renderLayers(cells).layers).toEqual([1, 1]);
    expect(JSON.stringify(cells)).toBe(before);
    expect(cells[1].widget.x).toBe(0);
  });

  it('retains the complete stack even when all 200 widgets use identical coordinates and keys', () => {
    const cells = Array.from({ length: 200 }, () => box(0, 0, 1, 8, 200));
    const before = JSON.stringify(cells);
    const expected = { layers: cells.map((_, i) => i + 1), max: 201 };
    expect(renderLayers(cells)).toEqual(expected);
    expect(renderLayers(cells)).toEqual(expected);
    expect(JSON.stringify(cells)).toBe(before);
  });
});
