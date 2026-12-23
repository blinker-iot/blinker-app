import { SimpleChange } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OriginalBoardComponent, type Cell } from './original-board';

function widget(x: number, layerIndex = 1): Cell {
  const grid = { x, y: 0, cols: 2, rows: 2, layerIndex };
  return { index: x, grid, widget: { ...grid, type: 'btn', key: 'lamp', lstyle: 0 } };
}

function finger(clientX: number, pointerId = 1): PointerEvent {
  return { clientX, clientY: 10, pointerType: 'touch', pointerId, isPrimary: pointerId === 1, button: 0 } as PointerEvent;
}

describe('original layout editor handles', () => {
  const first = widget(0);
  const second = widget(2);
  let board: OriginalBoardComponent;
  const opened = vi.fn();
  const update = (cells: Cell[]) => {
    const previous = board.cells;
    board.cells = cells;
    board.ngOnChanges({ cells: new SimpleChange(previous, cells, !previous.length) });
  };

  beforeEach(() => {
    vi.useFakeTimers();
    opened.mockClear();
    board = new OriginalBoardComponent();
    board.editing = true;
    update([first, second]);
    board.inspect.subscribe(opened);
  });

  afterEach(() => {
    board.ngOnDestroy();
    vi.useRealTimers();
  });

  it('waits for Gridster to finish, opens once without relying on click and accepts keyboard and mouse', () => {
    board.beginHandle(first, finger(10));
    board.releaseHandle(first, finger(12));
    expect(opened).not.toHaveBeenCalled();
    vi.runAllTimers();
    board.clickHandle(first, new MouseEvent('click', { detail: 1 }));
    expect(opened).toHaveBeenCalledExactlyOnceWith({ item: first, event: finger(12) });
    board.clickHandle(second, new MouseEvent('click'));
    board.beginHandle(second, { ...finger(10), pointerType: 'mouse' } as PointerEvent);
    board.clickHandle(second, new MouseEvent('click', { detail: 1 }));
    expect(opened).toHaveBeenCalledTimes(3);
  });

  it('rejects a drag back to the start, a far release, a second finger, cancellation and another tile with the same key', () => {
    board.beginHandle(first, finger(10));
    board.moveHandle(finger(19));
    board.releaseHandle(first, finger(10));
    board.clickHandle(first, new MouseEvent('click', { detail: 1 }));
    vi.runAllTimers();
    board.beginHandle(first, finger(10));
    board.releaseHandle(first, finger(17));
    vi.runAllTimers();
    board.beginHandle(first, finger(10));
    board.beginHandle(second, finger(11, 2));
    board.releaseHandle(first, finger(10));
    vi.runAllTimers();
    board.beginHandle(first, finger(10));
    board.cancelHandle();
    board.releaseHandle(first, finger(10));
    vi.runAllTimers();
    board.beginHandle(first, finger(10));
    board.releaseHandle(second, finger(10));
    vi.runAllTimers();
    expect(opened).not.toHaveBeenCalled();
  });

  it('discards pending taps on replacement or teardown', () => {
    board.beginHandle(first, finger(10));
    board.releaseHandle(first, finger(10));
    update([first]);
    vi.runAllTimers();
    board.beginHandle(first, finger(10));
    board.releaseHandle(first, finger(10));
    board.ngOnDestroy();
    vi.runAllTimers();
    expect(opened).not.toHaveBeenCalled();
  });

  it('preserves immediate swaps on flat boards and uses layer-aware drop for explicit and synthetic layers', () => {
    expect(board.gridOptions.swapWhileDragging).toBe(true);
    for (const other of [widget(2, 2), widget(0)]) {
      update([first, other]);
      expect(board.gridOptions.swap).toBe(true);
      expect(board.gridOptions.swapWhileDragging).toBe(false);
    }
  });
});
