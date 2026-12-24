import { TestBed } from '@angular/core/testing';
import type { ComponentFixture } from '@angular/core/testing';
import type { DeviceUiEndpoint } from '../../core/device-v2/device-ui.port';
import { NativeService } from '../../core/services/native.service';
import { LayouterService } from '../layouter.service';
import { OriginalBoardComponent, cell } from './original-board';

describe('real original board with eight strip switches', () => {
  let fixture: ComponentFixture<OriginalBoardComponent>;
  const globalSend = vi.fn(), vibrate = vi.fn();
  beforeEach(async () => {
    globalSend.mockClear(); vibrate.mockClear();
    await TestBed.configureTestingModule({ imports: [OriginalBoardComponent], providers: [
      { provide: LayouterService, useValue: { send: globalSend } },
      { provide: NativeService, useValue: { vibrate } },
    ] }).compileComponents();
    fixture = TestBed.createComponent(OriginalBoardComponent);
  });
  afterEach(() => {
    fixture?.destroy(); TestBed.resetTestingModule();
    expect(globalSend).not.toHaveBeenCalled(); expect(vibrate).not.toHaveBeenCalled();
  });

  it('renders live unmatched print values as escaped text and clears the monitor on a device change', () => {
    const debug = cell({ index: 0, widget: { type: 'deb', key: 'debug', x: 0, y: 0, cols: 8, rows: 3, lstyle: 0 } });
    fixture.componentRef.setInput('cells', [debug]);
    const prop = { id: 10, key: 'debug', valueType: 'text', role: 'property', readable: true, writable: false,
      notifies: true, value: 'abc=<button>hello</button>' };
    fixture.componentRef.setInput('endpoints', [prop, { ...prop, id: 11, key: 'temp', value: 26.5 }]);
    fixture.detectChanges();
    const display = () => (fixture.nativeElement as HTMLElement).querySelector('.monitor .display')!;
    expect(display().textContent).toBe('abc=<button>hello</button>\n{"temp":26.5}');
    expect(display().querySelector('button')).toBeNull();
    fixture.componentRef.setInput('endpoints', []);
    fixture.detectChanges();
    expect(display().textContent).toBe('暂无调试数据');
  });

  it.each([1, 2])('keeps confirmed strip captions and retires pending interaction (fresh board %i)', () => {
    const cells = Array.from({ length: 8 }, (_, i) => cell({ index: i, widget: {
      type: 'btn', key: `b${i + 1}`, t0: String(i + 1), mode: 1, lstyle: 1,
      t1: i % 2 ? ' 文本2 ' : '文本2', tex1: i % 2 ? '文本2' : ' 文本2 ',
      x: 2 * (i % 4), y: i < 4 ? 0 : 2, cols: 2, rows: 2,
    } }));
    const fields: DeviceUiEndpoint[] = cells.map((c, i) => ({ id: i + 1, key: c.widget.key,
      role: 'property', valueType: 'boolean', readable: true, writable: true, notifies: true,
      value: i === 3 || i === 7 }));
    const commands = vi.fn(); fixture.componentInstance.command.subscribe(commands);
    const set = (name: string, value: unknown) => { fixture.componentRef.setInput(name, value); fixture.detectChanges(); };
    set('cells', cells); set('endpoints', fields); set('enabled', () => true);
    set('pending', new Set(['b3']));
    const root = fixture.nativeElement as HTMLElement;
    const item = (key: string) => root.querySelector<HTMLElement>(`gridster-item[data-key="${key}"]`)!;
    const button = (key: string) => item(key).querySelector<HTMLButtonElement>('button.face')!;
    expect(root.querySelectorAll('gridster-item')).toHaveLength(8);
    expect(root.textContent).not.toMatch(/发送中|文本2/);
    for (let i = 1; i <= 8; i++) expect(item(`b${i}`).textContent?.trim()).toBe(String(i));
    expect(button('b4').getAttribute('aria-pressed')).toBe('true');
    expect(button('b8').getAttribute('aria-pressed')).toBe('true');
    expect(item('b3').getAttribute('aria-busy')).toBe('true');
    expect(button('b3').disabled).toBe(true);
    button('b3').click(); expect(commands).not.toHaveBeenCalled();
    set('pending', new Set());
    button('b3').click(); fixture.detectChanges();
    expect(commands).toHaveBeenCalledExactlyOnceWith({ item: cells[2], value: true });
    expect(button('b3').getAttribute('aria-pressed')).toBe('false');
    set('endpoints', fields.map(f => f.key === 'b3' ? { ...f, value: true } : f));
    expect(button('b3').getAttribute('aria-pressed')).toBe('true');
    expect(item('b3').textContent?.trim()).toBe('3');
    set('pending', new Set(['b3'])); set('editing', true);
    expect(item('b3').hasAttribute('aria-busy')).toBe(false);
    expect(item('b3').querySelector('.pending')).toBeNull();
    expect(button('b3').disabled).toBe(true);
    expect(root.textContent).not.toMatch(/发送中|文本2/);
    expect(commands).toHaveBeenCalledTimes(1);
  });
});
