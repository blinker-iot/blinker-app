import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import type { DeviceUiEndpoint } from '../../core/device-v2/device-ui.port';
import type { OriginalWidget } from './imported-document';
import { originalStyles } from './original-editor-styles';
import { OriginalTileComponent } from './original-tile';
import { OriginalWidgetEditorComponent } from './original-widget-editor.component';

describe('layouter2 component settings', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({ imports: [OriginalWidgetEditorComponent] }).compileComponents();
  });
  afterEach(() => TestBed.resetTestingModule());

  function render(type: string, fields = {}, endpoints: readonly DeviceUiEndpoint[] = []) {
    const fixture = TestBed.createComponent(OriginalWidgetEditorComponent);
    const page = fixture.componentInstance;
    const widget: OriginalWidget = { type, key: 'lamp', t0: '灯', x: 0, y: 0, cols: 2, rows: 2, lstyle: 0, ...fields };
    fixture.componentRef.setInput('widget', widget);
    fixture.componentRef.setInput('editing', true);
    fixture.componentRef.setInput('endpoints', endpoints);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const click = (selector: string) => {
      root.querySelector<HTMLButtonElement>(selector)!.click();
      fixture.detectChanges();
    };
    const input = (selector: string, value: string) => {
      const item = root.querySelector<HTMLInputElement>(selector)!;
      item.value = value;
      item.dispatchEvent(new Event('input', { bubbles: true }));
      fixture.detectChanges();
    };
    const tiles = () => fixture.debugElement.queryAll(By.directive(OriginalTileComponent))
      .map(el => el.componentInstance as OriginalTileComponent);
    return { page, root, widget, click, input, tiles };
  }

  it.each([
    ['tex', 7, '文本1字号'], ['num', 6, '数据单位'], ['btn', 5, '按键类型'], ['ran', 6, '滑动条颜色'],
    ['col', 4, '显示文本1'], ['joy', 2, '背景设置'], ['deb', 2, '显示收发数据'], ['cha', 2, '存储键名2'],
    ['tim', 2, '该组件没有提供可设置的参数'], ['vid', 1, '视频流'], ['img', 19, '图片'],
    ['inp', 1, '输入方式'], ['map', 2, '组件键名'], ['tab', 1, '显示图标4'],
  ] as const)('renders all %s variants using the real display component', (type, count, title) => {
    const { root, tiles } = render(type);
    expect(root.querySelector('.setting-box')?.textContent).toContain(title);
    expect(tiles()).toHaveLength(count);
    tiles().forEach((tile, i) => {
      expect(tile.widget).toMatchObject({ ...originalStyles(type)[i], lstyle: i });
      expect(tile.interactive).toBe(false);
    });
  });

  it.each([['tex', 7], ['btn', 5], ['col', 4], ['map', 2], ['img', 19]] as const)(
    'uses the width of a 320px device board and keeps all %s samples within the strip',
    (type, count) => {
      const { page, root } = render(type);
      const box = document.createElement('div');
      box.style.paddingInline = '16px';
      box.style.paddingLeft = '16px';
      box.style.paddingRight = '16px';
      Object.defineProperty(box, 'clientWidth', { value: 320 });
      Object.defineProperty(root, 'clientWidth', { value: 320 });
      Object.defineProperty(root.querySelector('.scrollHeight'), 'clientHeight', { value: 112 });
      page.boardBox = box;
      page.measure();
      expect(page.pitch * 8 - 5).toBe(288);
      expect(page.previews).toHaveLength(count);
      for (const sample of page.previews) {
        expect((sample.rows * page.pitch - 5) * page.scale).toBeLessThanOrEqual(102.01);
      }
    },
  );

  it('edits text, color and size in place and bounds the chosen style to the grid', () => {
    const { root, input, click, widget, tiles } = render('tex', { x: 6, y: 199, rows: 1 });
    input('[name=title]', '室内');
    input('[name=size]', '20');
    input('[name=t1]', '温度');
    click('[aria-label="#EA0909"]');
    click('[data-field=layerIndex] button:nth-child(3)');
    expect(widget['layerIndex']).toBe(2);
    click('.sample:nth-child(7) button');
    expect(widget).toMatchObject({ t0: '室内', t1: '温度', size: 20, lstyle: 6, cols: 8, rows: 2, x: 0, y: 198 });
    expect(tiles()[6].widget).toMatchObject({ t0: '室内', clr: '#EA0909' });
    expect(root.querySelector('.sample:nth-child(7) .widgetitem')?.textContent).toContain('温度');
  });

  it('refreshes the allowed bindings as the button type changes and excludes ambiguous keys', () => {
    const lamp = { key: 'lamp', role: 'property', valueType: 'boolean', value: true, readable: true };
    const fields = [lamp, { ...lamp, key: 'a' }, { ...lamp, key: 'a' },
      { key: 'go', role: 'action', valueType: 'null' }] as DeviceUiEndpoint[];
    const { page, click, tiles } = render('btn', { mode: 0 }, fields);
    expect(page.options.map(x => x.key)).toEqual(['go']);
    click('[data-field=mode] button:nth-child(2)');
    expect(page.options.map(x => x.key)).toEqual(['lamp']);
    expect(tiles().every(tile => tile.value === true)).toBe(true);
    click('[data-field=mode] button:nth-child(3)');
    expect(page.options).toEqual([]);
    expect(page.previewValue).toBeUndefined();
  });

  it('uses the selected icon family and edits only the draft until the checkmark is tapped', () => {
    const { page, click, widget } = render('btn');
    const confirmed = vi.fn(), removed = vi.fn(), cancelled = vi.fn();
    page.confirmed.subscribe(confirmed);
    page.removed.subscribe(removed);
    page.cancelled.subscribe(cancelled);
    click('.icon-box button');
    click('.tab-box button:last-child');
    click('[aria-label="fal fa-lightbulb"]');
    expect(widget['ico']).toBe('fal fa-lightbulb');
    expect(confirmed).not.toHaveBeenCalled();
    click('.apply-widget');
    expect(confirmed).toHaveBeenCalledOnce();
    click('.icon-box button');
    click('.back');
    expect(cancelled).not.toHaveBeenCalled();
    click('.back');
    click('.delete');
    expect(cancelled).toHaveBeenCalledOnce();
    expect(removed).toHaveBeenCalledOnce();
  });

  it('keeps realtime settings local and does not treat a stored false value as checked', () => {
    const { widget, click } = render('ran', { rt: 'false' });
    click('[data-field=rt] button');
    expect(widget['rt']).toBe(true);
    click('[data-field=rt] button');
    expect(widget['rt']).toBe(false);
  });

  it('copies only the selected local image slot and leaves the imported list untouched', () => {
    const list = Object.freeze([Object.freeze({ url: 'https://example.invalid/private/value' })]);
    const { page, widget } = render('img', { list });
    expect(page.imageAt(0)).toBe('retained');
    page.chooseImage(4, 'https://example.invalid/image');
    expect(widget['list']).toBe(list);
    page.chooseImage(4, 'assets/img/bg/4.jpg');
    expect(page.imageAt(4)).toBe('assets/img/bg/4.jpg');
    expect(widget['img']).toBe(4);
    expect(list).toHaveLength(1);
    expect(page.imageAt(0)).toBe('retained');
    page.chooseImage(0, '');
    expect(page.imageAt(0)).toBe('');
    expect(list[0].url).toContain('private/value');
  });

  it.each(['btn', 'vid', 'img'])('never exposes inherited commands or media URLs in %s', type => {
    const privateText = 'https://example.invalid/private/value';
    const { root } = render(type, { mode: 2, url: privateText, cus: privateText, list: [{ url: privateText }] });
    expect(root.innerHTML).not.toContain(privateText);
    expect(Array.from(root.querySelectorAll('input'), field => field.value)).not.toContain(privateText);
  });
});
