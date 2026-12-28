import { SimpleChange } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { monitorText, OriginalBoardComponent, type Cell } from './original-board';

function widget(x: number, layerIndex = 1): Cell {
  const grid = { x, y: 0, cols: 2, rows: 2, layerIndex };
  return { index: x, grid, widget: { ...grid, type: 'btn', key: 'lamp', lstyle: 0 } };
}

function finger(clientX: number, pointerId = 1): PointerEvent {
  return { clientX, clientY: 10, pointerType: 'touch', pointerId, isPrimary: pointerId === 1, button: 0 } as PointerEvent;
}

describe('legacy print monitor', () => {
  const prop = (key: string, value: any) => ({ id: 2, key, readable: true, writable: false,
    role: 'property' as const, notifies: true, valueType: 'text' as const, value });
  const board = [widget(0), { ...widget(1), widget: { ...widget(1).widget, type: 'deb', key: 'debug' } }];

  it('shows only orphan read-only properties in this board, keeping numeric precision and zeroes', () => {
    expect(monitorText(board, [
      prop('abc', 0), prop('debug', 'run=2'), prop('lamp', true), prop('private', 'x'),
      prop('counter', BigInt('9007199254740993')), prop('offline', false), prop('abc2', 'a\nb'),
      prop('repeat', 1), prop('repeat', 2), { ...prop('no', 3), readable: false },
      { ...prop('button', true), writable: true }, { ...prop('action', 'x'), role: 'action' },
    ], ['private'])).toBe('run=2\n{"abc":0}\n{"counter":9007199254740993}\n{"offline":false}\n{"abc2":"a\\nb"}');
    expect(monitorText(board, [], [])).toBe('');
  });

  it('tracks hide and unhide of a printed name without changing the live text', () => {
    const component = new OriginalBoardComponent();
    component.cells = board;
    component.endpoints = [prop('debug', ' temp =23'), prop('n', 0)];
    expect(component.monitor).toBe(' temp =23\n{"n":0}');
    component.hiddenKeys = ['temp'];
    expect(component.monitor).toBe('{"n":0}');
    component.hiddenKeys = [];
    expect(component.monitor).toBe(' temp =23\n{"n":0}');
  });

  it('omits private debug labels while preserving public readings and ordinary print text', () => {
    const render = (value: string) => monitorText(board, [prop('debug', value), prop('n', 0)], []);
    expect(render('deviceKey=fixture')).toBe('{"n":0}');
    expect(render('_internal=fixture')).toBe('{"n":0}');
    expect(render('温度=<b>23</b>\n下一行')).toBe('温度=<b>23</b>\n下一行\n{"n":0}');
    expect(render('光照=0')).toBe('光照=0\n{"n":0}');
    expect(render('就绪')).toBe('就绪\n{"n":0}');
  });

  it('reserves debug before truncating other properties even when it is discovered last', () => {
    const readings = Array.from({ length: 40 }, (_, i) => prop(('a' + i).padEnd(64, 'x'), 'x'.repeat(32)));
    const debug = prop('debug', 'abc=12');
    const expected = ['abc=12', ...readings.slice(0, 39).map(({ key, value }) => JSON.stringify({ [key]: value })),
      '…'].join('\n');
    const component = new OriginalBoardComponent();
    component.cells = board;
    component.endpoints = [...readings, debug];
    expect(component.monitor).toBe(expected);
    expect(monitorText(board, [debug, ...readings], [])).toBe(expected);
  });

  it('counts separators and the overflow marker within 4096 characters without cutting a reading', () => {
    const n = prop('n', 1);
    const render = (size: number) => monitorText(board, [prop('debug', 'x'.repeat(size)), n], []);
    expect(render(4088)).toBe('x'.repeat(4088) + '\n{"n":1}');
    expect(render(4094)).toBe('x'.repeat(4094) + '\n…');
    expect(render(4095)).toBe('x'.repeat(4095));
    expect(render(4096)).toBe('x'.repeat(4096));
    expect(render(4097)).toBe('…');
  });

  it('applies the same visibility, uniqueness and read-only checks to debug', () => {
    const debug = prop('debug', 'blocked');
    const n = prop('n', 1);
    const normal = '{"n":1}';
    expect(monitorText(board, [n, debug], ['debug'])).toBe(normal);
    expect(monitorText(board, [n, debug, { ...debug, readable: false }], [])).toBe(normal);
    expect(monitorText(board, [n, { ...debug, readable: false }], [])).toBe(normal);
    expect(monitorText(board, [n, { ...debug, writable: true }], [])).toBe(normal);
    expect(monitorText(board, [n, { ...debug, role: 'action' }], [])).toBe(normal);
    expect(monitorText(board, [n, { ...debug, role: 'event' }], [])).toBe(normal);
    expect(monitorText(board, [n, { ...debug, valueType: 'bytes' }], [])).toBe(normal);
    expect(monitorText(board, [n, { ...debug, value: 42 }], [])).toBe(normal);
    const placed = { ...widget(2), widget: { ...widget(2).widget, key: 'debug' } };
    expect(monitorText([...board, placed], [n, debug], [])).toBe(normal);
  });
});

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
