import { observePictures, loaded } from './original-picture.testing';
import { TestBed } from '@angular/core/testing';
import { DataService } from '../../core/services/data.service';
import { ImportedLayoutComponent } from './imported-layout';
import { originalDraftKey } from './original-draft';
import { OriginalBackgroundPickerComponent } from './original-background-picker.component';
import { OriginalLayoutPasteComponent, pastedCells } from './original-layout-paste.component';
import { parseOriginalLayoutPaste } from './original-layout-paste';
import { OriginalTileComponent } from './original-tile';

const pasted = { dashboard: [
  { type: 'btn', key: 'new-button', t0: '<img src=x onerror=alert(1)>', x: 0, y: 0, cols: 2, rows: 2, lstyle: 0, mode: 0 },
] };

describe('original layout paste preview and confirmation', () => {
  afterEach(() => { localStorage.clear(); TestBed.resetTestingModule(); });

  async function mount() {
    await TestBed.configureTestingModule({ imports: [OriginalLayoutPasteComponent] }).compileComponents();
    const fixture = TestBed.createComponent(OriginalLayoutPasteComponent);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const confirmed = vi.fn();
    fixture.componentInstance.confirmed.subscribe(confirmed);
    const input = (text: string) => {
      const area = root.querySelector<HTMLTextAreaElement>('.paste-source')!;
      area.value = text; area.dispatchEvent(new Event('input', { bubbles: true })); fixture.detectChanges();
    };
    const click = (selector: string) => { root.querySelector<HTMLButtonElement>(selector)!.click(); fixture.detectChanges(); };
    return { fixture, root, confirmed, input, click };
  }

  it('uses dark captions on a pasted canvas until its bundled backdrop loads, and never fetches a custom URL', async () => {
    const t = await mount();
    const setImage = (img: string) => {
      t.fixture.componentRef.setInput('skin', { background: { img, isFull: true } });
      t.fixture.detectChanges();
    };
    setImage('assets/img/bg/f1.jpg');
    t.input(JSON.stringify(pasted));
    t.click('.parse-paste');
    const ink = () => t.root.querySelector<HTMLElement>('app-original-board')!.style.getPropertyValue('--plain-caption-ink');
    const first = t.root.querySelector<HTMLImageElement>('.layout-backdrop')!;
    expect(ink()).toBe('#333');
    loaded(first);
    t.fixture.detectChanges();
    expect(ink()).toBe('');
    setImage('assets/img/bg/f2.jpg');
    const second = t.root.querySelector<HTMLImageElement>('.layout-backdrop')!;
    expect(second).not.toBe(first);
    second.dispatchEvent(new Event('error'));
    t.fixture.detectChanges();
    expect(ink()).toBe('#333');
    expect(second.style.visibility).toBe('hidden');
    setImage('https://images.example.invalid/ignored.jpg');
    expect(t.root.querySelector('.layout-backdrop')).toBeNull();
    expect(ink()).toBe('#333');
    expect(t.confirmed).not.toHaveBeenCalled();
  });

  it('parses and previews escaped data without saving, then confirms at most once and retains JSON', async () => {
    const t = await mount();
    t.input(JSON.stringify(pasted)); t.click('.parse-paste');
    expect(t.confirmed).not.toHaveBeenCalled();
    expect(t.fixture.componentInstance.pendingInput).toBe(true);
    expect(localStorage.length).toBe(0);
    expect(t.root.querySelector('img')).toBeNull();
    expect(t.root.querySelector('ul')!.textContent).toContain(pasted.dashboard[0].t0);
    const json = t.root.querySelector<HTMLTextAreaElement>('.parsed-json')!;
    expect(json.readOnly).toBe(true); expect(JSON.parse(json.value)).toEqual(pasted);
    t.click('.confirm-paste');
    expect(t.confirmed).toHaveBeenCalledOnce();
    expect(t.fixture.componentInstance.pendingInput).toBe(false);
    expect(t.root.querySelector('.confirm-paste')).toBeNull();
    expect(t.root.querySelector<HTMLTextAreaElement>('.parsed-json')!.value).toBe(json.value);
    expect(localStorage.length).toBe(0);
  });

  it('keeps zero and cleared 2.0 titles in the ZIPSON checklist instead of substituting binding keys', async () => {
    const t = await mount();
    t.input('|{´type´´tex´´key´´counter´´t0´¤0}{´type´´btn´´key´´relay´´tex´´´´t0´´旧标题´}{´type´´num´´key´´level´}÷');
    t.click('.parse-paste');
    const names = Array.from(t.root.querySelectorAll('.paste-list li'), row => row.textContent!.split('·')[0].trim());
    expect(names).toEqual(['0', '', 'level']);
    expect(t.confirmed).not.toHaveBeenCalled();
    expect(localStorage.length).toBe(0);
  });

  it('draws a read-only ZIPSON board using the exact editor projection and discards it on cancel', async () => {
    const t = await mount();
    const layout = '{¨dashboard¨|{¨type¨¨tex¨¨key¨¨temp¨¨t0¨¨当前温度¨¨cols¨Í¨rows¨Ê´x´É´y´É}÷}';
    t.input(layout); t.click('.parse-paste');
    const board = t.root.querySelector('.paste-canvas app-original-board')!;
    expect(board.hasAttribute('inert')).toBe(true);
    expect(board.querySelector('gridster-item')).not.toBeNull();
    expect(board.querySelector('.original-handle')).toBeNull();
    const preview = t.fixture.componentInstance.previewCells;
    expect(preview).toEqual(pastedCells(parseOriginalLayoutPaste(layout)));
    expect(preview[0].grid).toMatchObject({ x: 0, y: 0, cols: 4, rows: 1 });
    preview[0].grid.x = 3;
    expect(t.fixture.componentInstance.candidate?.document.dashboard[0].x).toBe(0);
    t.click('.cancel-paste');
    expect(t.root.querySelector('.paste-canvas')).toBeNull();
    expect(t.fixture.componentInstance.previewCells).toEqual([]);
    expect(t.confirmed).not.toHaveBeenCalled();
    expect(t.fixture.componentInstance.source).toBe(layout);
    expect(localStorage.length).toBe(0);
  });

  it('excludes old data, external artwork and command payloads before drawing, and clears on the first edit', async () => {
    const t = await mount();
    const image = 'https://example.invalid/picture.jpg';
    t.fixture.componentRef.setInput('skin', { background: { img: image, isFull: true } });
    t.input(JSON.stringify({ config: { background: { img: image } }, dashboard: [
      { type: 'img', key: 'photo', list: [{ url: image }], cols: 4, rows: 2, x: 0, y: 0 },
      { ...pasted.dashboard[0], x: 4, state: true, val: 127, cmd: 'old-command' },
    ] }));
    t.click('.parse-paste');
    const preview = t.root.querySelector<HTMLElement>('.paste-canvas')!;
    expect(preview.querySelector('img[src^="http"]')).toBeNull();
    expect(JSON.stringify(t.fixture.componentInstance.previewCells)).not.toContain(image);
    expect(t.fixture.componentInstance.previewCells[1].widget).not.toHaveProperty('val');
    expect(t.fixture.componentInstance.previewCells[1].widget).not.toHaveProperty('cmd');
    expect(t.fixture.componentInstance.previewCells[1].widget).not.toHaveProperty('state');
    t.input('changed');
    expect(t.root.querySelector('.paste-canvas')).toBeNull();
    expect(t.root.querySelector('.confirm-paste')).toBeNull();
    expect(t.confirmed).not.toHaveBeenCalled();
  });

  it('warns before clearing a board and retains the draft until explicit confirmation', async () => {
    const t = await mount();
    t.input('[]'); t.click('.parse-paste');
    expect(t.root.querySelector('.paste-canvas')).toBeNull();
    expect(t.root.querySelector('.paste-warning')?.textContent).toContain('清空组件草稿');
    expect(t.root.querySelector('.confirm-paste')?.textContent).toContain('确认清空');
    expect(t.confirmed).not.toHaveBeenCalled();
    t.click('.confirm-paste');
    expect(t.confirmed).toHaveBeenCalledOnce();
    expect(t.confirmed.mock.calls[0][0].document.dashboard).toEqual([]);
  });

  it('keeps the decoded JSON when cancelling, without emitting a replacement', async () => {
    const t = await mount(); t.input(JSON.stringify(pasted)); t.click('.parse-paste'); t.click('.cancel-paste');
    expect(t.confirmed).not.toHaveBeenCalled();
    expect(t.root.querySelector('.confirm-paste')).toBeNull();
    expect(t.root.querySelector<HTMLTextAreaElement>('.parsed-json')!.value).toContain('new-button');
  });

  it('retires a previous preview on new input and rejects corruption without replacing it', async () => {
    const t = await mount(); t.input(JSON.stringify(pasted)); t.click('.parse-paste');
    t.input('{broken');
    expect(t.root.querySelector('.confirm-paste')).toBeNull();
    t.click('.parse-paste');
    expect(t.root.querySelector('[role="alert"]')!.textContent).toBe('无法解析这份布局，原资料及当前草稿未更改。');
    expect(t.root.textContent).toContain('上次解析结果');
    expect(t.confirmed).not.toHaveBeenCalled();
  });

  it.each([
    [{ type: 'cha', series: Array(4).fill({ key: 'temp' }) }, '最多支持 3 条曲线'],
    [{ type: 'img', list: Array(6).fill({ url: '' }) }, '最多支持 5 张图片'],
    [{ type: 'img', img: 'private-value' }, '默认图片编号应为 0 到 4 的整数'],
  ] as const)('explains slot limits next to the untouched input and allows correction: %s', async (widget, hint) => {
    const t = await mount();
    t.input(JSON.stringify(pasted)); t.click('.parse-paste');
    const source = JSON.stringify([...pasted.dashboard, widget]);
    t.input(source); t.click('.parse-paste');
    const input = t.root.querySelector<HTMLTextAreaElement>('.paste-source')!;
    const warning = input.closest('label')!.nextElementSibling!;
    expect(warning.getAttribute('role')).toBe('alert');
    expect(warning.textContent).toContain('第 2 个组件');
    expect(warning.textContent).toContain(hint);
    expect(warning.textContent).toContain('已保留粘贴原文，当前草稿未更改');
    expect(warning.textContent).not.toContain('private-value');
    expect(input.value).toBe(source);
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(t.root.querySelector('.confirm-paste')).toBeNull();
    expect(t.confirmed).not.toHaveBeenCalled();
    t.input(JSON.stringify(pasted));
    expect(t.root.querySelector('[role="alert"]')).toBeNull();
    expect(input.hasAttribute('aria-invalid')).toBe(false);
    t.click('.parse-paste'); t.click('.confirm-paste');
    expect(t.confirmed).toHaveBeenCalledOnce();
  });
});

describe('paste into the real original layout draft', () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  afterEach(() => { localStorage.clear(); TestBed.resetTestingModule(); });

  function fixture() {
    const data = { auth: { uuid: 'paste-owner', accessToken: 'controlled' }, sessionEpoch: 2 };
    TestBed.configureTestingModule({ providers: [{ provide: DataService, useValue: data }] });
    const record = { sourceCollection: 'devices' as const, sourceId: 'b'.repeat(24), snapshot: {
      displayName: 'original', layout: { format: 'layouter', data: { config: {}, dashboard: [
        { type: 'tex', key: 'old', t0: '原资料', x: 0, y: 0, cols: 2, rows: 1, lstyle: 0 },
      ] } },
    } };
    const create = () => {
      const page = TestBed.runInInjectionContext(() => new ImportedLayoutComponent());
      page.record = record; page.ngOnChanges({ record: {} as never }); return page;
    };
    return { data, record, create, page: create(), key: originalDraftKey(record, data.auth)! };
  }

  it('does not save during confirmation, restores cancelled edits, and saves only on the existing Save action', () => {
    const f = fixture(), original = JSON.stringify(f.record);
    const preview = parseOriginalLayoutPaste(JSON.stringify(pasted));
    f.page.edit(); f.page.applyPastedLayout(preview);
    expect(f.page.cells[0].widget.key).toBe('new-button');
    expect(localStorage.getItem(f.key)).toBeNull(); expect(JSON.stringify(f.record)).toBe(original);
    f.page.cancel(); expect(f.page.cells[0].widget.key).toBe('old');
    expect(localStorage.getItem(f.key)).toBeNull();
    f.page.edit(); f.page.applyPastedLayout(preview); f.page.save();
    expect(f.create().cells[0].widget).toMatchObject({ key: 'new-button', t0: pasted.dashboard[0].t0 });
    expect(JSON.stringify(f.record)).toBe(original);
  });

  it('leaves a ZIPSON switch reading in the source only and shows the live switch when available', () => {
    const f = fixture();
    const paste = parseOriginalLayoutPaste('|{¨type¨¨btn¨¨key¨¨pump¨¨mode¨Ê¨t0¨¨关¨¨t1¨¨开¨¨swi¨¨on¨}÷');
    const assertSwitch = (page: ImportedLayoutComponent) => {
      const tile = new OriginalTileComponent();
      tile.widget = page.cells[0].widget;
      tile.ngDoCheck();
      expect(tile.display).toMatchObject({ t0: '关', swi: 'off', mode: 1 });
      tile.value = true;
      tile.ngDoCheck();
      expect(tile.display).toMatchObject({ t0: '开', swi: 'on' });
    };
    f.page.edit();
    f.page.applyPastedLayout(paste);
    assertSwitch(f.page);
    f.page.save();
    assertSwitch(f.page);
    assertSwitch(f.create());
    expect(JSON.parse(paste.json)[0].swi).toBe('on');
    expect(paste.document.dashboard[0]['swi']).toBe('on');
  });

  it('projects JSON display settings consistently without old readings, preserving chart and image slots', () => {
    const f = fixture();
    const paste = parseOriginalLayoutPaste(JSON.stringify([
      { type: 'ran', key: 'fan', val: 23, min: 5, max: 70, step: 2, rt: '1' },
      { type: 'num', key: 'temp', value: 27, unit: '°C', rt: false },
      { type: 'col', key: 'lamp', brightness: 60, val: '#123456', clr: '#abcdef' },
      { type: 'cha', series: [null, { key: 'temp', label: '温度', color: '#aa3344' }] },
      { type: 'img', img: '1', list: [{ url: '' }, { url: 'assets/img/bg/2.jpg' }] },
    ]));
    f.page.edit();
    f.page.applyPastedLayout(paste);
    const widgets = f.page.cells.map(c => c.widget);
    expect(widgets[0]).not.toHaveProperty('val');
    expect(widgets[1]).not.toHaveProperty('value');
    expect(widgets[2]).not.toHaveProperty('brightness');
    expect(widgets[2]).not.toHaveProperty('val');
    expect(widgets).toMatchObject([
      { key: 'fan', min: 5, max: 70, step: 2, rt: true },
      { key: 'temp', uni: '°C', rt: false },
      { key: 'lamp', clr: '#abcdef' },
      { key1: 'temp', t1: '温度', clr1: '#aa3344' },
      { img: 1, list: [{ url: '' }, { url: 'assets/img/bg/2.jpg' }] },
    ]);
    f.page.save();
    expect(f.page.cells.map(c => c.widget)).toEqual(widgets);
    expect(f.create().cells.map(c => c.widget)).toEqual(widgets);
  });

  it('keeps Zipson captions, icons, colours and a chosen background after confirming, saving and reopening', () => {
    const f = fixture();
    const paste = new OriginalLayoutPasteComponent();
    paste.confirmed.subscribe(candidate => f.page.applyPastedLayout(candidate));
    const source = '|{¨type¨¨tex¨¨key¨¨mode¨¨tex¨¨工作模式¨¨tex1¨¨手动¨¨icon¨¨fal fa-leaf¨¨color¨¨#338855¨¨cmd¨¨do-not-copy¨}÷';
    paste.change(source);
    paste.parse();
    const expected = { t0: '工作模式', t1: '手动', ico: 'fal fa-leaf', clr: '#338855' };
    expect(paste.candidate?.document.dashboard[0]).toMatchObject(expected);
    expect(JSON.parse(paste.json)[0]).not.toHaveProperty('t0');
    f.page.edit();
    f.page.openBackground();
    const skin = { ...f.page.skin, background: { img: 'https://example.com/custom-background.jpg', isFull: true } };
    f.page.finishBackground(skin);
    paste.confirm();
    expect(f.page.cells[0].widget).toMatchObject(expected);
    expect(localStorage.getItem(f.key)).toBeNull();
    f.page.save();
    expect(localStorage.getItem(f.key)).not.toContain('do-not-copy');
    const reopened = f.create();
    expect(reopened.skin).toEqual(skin);
    expect(reopened.cells[0].widget).toMatchObject(expected);
    expect(reopened.cells[0].widget).not.toHaveProperty('cmd');
  });

  it('cancels independent ZIPSON and picture previews, then persists only the confirmed choices on reopen', () => {
    const f = fixture();
    const paste = new OriginalLayoutPasteComponent();
    paste.confirmed.subscribe(candidate => f.page.applyPastedLayout(candidate));
    const images = observePictures();
    const openPicture = () => {
      f.page.openBackground();
      const picker = new OriginalBackgroundPickerComponent();
      picker.skin = f.page.skin;
      picker.preview.subscribe(value => f.page.skin = value);
      picker.cancelled.subscribe(() => f.page.finishBackground());
      picker.confirmed.subscribe(value => f.page.finishBackground(value));
      return picker;
    };
    f.page.edit();
    const first = openPicture();
    first.custom('https://example.com/garden.jpg');
    first.confirm();
    loaded(images[0]);
    const chosen = f.page.skin;
    expect(chosen.background.img).toBe('https://example.com/garden.jpg');
    paste.change('{¨config¨{¨background¨{¨img¨¨https://example.com/from-file.jpg¨}}¨dashboard¨|{¨type¨¨tex¨¨key¨¨mode¨¨tex¨¨工作模式¨}÷}');
    paste.parse();
    expect(paste.candidate?.document.dashboard[0].key).toBe('mode');
    paste.cancel();
    expect(f.page.cells[0].widget.key).toBe('old');
    expect(f.page.skin).toEqual(chosen);
    paste.parse();
    paste.confirm();
    expect(f.page.skin).toEqual(chosen);
    const second = openPicture();
    second.custom('https://example.com/preview.jpg');
    second.applyCustom();
    loaded(images[1]);
    expect(f.page.skin.background.img).toBe('https://example.com/preview.jpg');
    second.cancel();
    expect(f.page.skin).toEqual(chosen);
    expect(localStorage.getItem(f.key)).toBeNull();
    f.page.save();
    const reopened = f.create();
    expect(reopened.skin).toEqual(chosen);
    expect(reopened.cells[0].widget).toMatchObject({ key: 'mode', t0: '工作模式' });
    expect(localStorage.getItem(f.key)).not.toMatch(/from-file|preview\.jpg/);
  });

  it('respects display precedence, explicit blanks and zero without promoting chart aliases', () => {
    const f = fixture();
    const preview = parseOriginalLayoutPaste(JSON.stringify([
      { type: 'tex', t0: '', tex: 'old', t1: '', tex1: 'old', ico: '', icon: 'fal fa-leaf', clr: 0, col: '#fff' },
      { type: 'num', text: '温度', unit: '°C', col: '#abc', color: '#fff' },
      { type: 'tab', tex: '状态', text: 'old', tex2: '开', icon2: 'fal fa-power-off', t3: '', tex3: 'old' },
      { type: 'cha', tex: 'old', color: '#fff' },
    ]));
    f.page.edit();
    f.page.applyPastedLayout(preview);
    f.page.save();
    const [label, number, tabs, chart] = f.create().cells.map(c => c.widget);
    expect(label).toMatchObject({ t0: '', t1: '', ico: '', clr: 0 });
    expect(number).toMatchObject({ t0: '温度', uni: '°C', clr: '#abc' });
    expect(tabs).toMatchObject({ t0: '状态', t2: '开', ico2: 'fal fa-power-off', t3: '' });
    expect(chart).not.toHaveProperty('t0');
    expect(chart).not.toHaveProperty('clr');
  });

  it('preserves the previous saved draft when a replacement is cancelled or storage rejects it', () => {
    const f = fixture(); f.page.edit(); f.page.cells[0].widget['t0'] = '已保存的修改'; f.page.save();
    const stored = localStorage.getItem(f.key);
    f.page.edit(); f.page.applyPastedLayout(parseOriginalLayoutPaste(JSON.stringify(pasted))); f.page.cancel();
    expect(localStorage.getItem(f.key)).toBe(stored);
    f.page.edit(); f.page.applyPastedLayout(parseOriginalLayoutPaste(JSON.stringify(pasted)));
    // test-setup installs MemoryStorage rather than the DOM Storage instance.
    // Intercept the actual persistence port and prove this save reached it.
    const save = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw Error('quota'); });
    try {
      f.page.save();
      expect(save).toHaveBeenCalledExactlyOnceWith(f.key, expect.any(String));
    } finally { save.mockRestore(); }
    expect(f.page.editing).toBe(true); expect(localStorage.getItem(f.key)).toBe(stored);
    expect(f.page.status).toContain('未能保存到本机');
    expect(f.create().cells[0].widget['t0']).toBe('已保存的修改');
  });

  it.each(['account', 'readonly', 'preview', 'disabled', 'closed'])('rejects stale confirmation after %s', reason => {
    const f = fixture(); f.page.edit(); const before = f.page.cells;
    if (reason === 'account') f.data.sessionEpoch++;
    if (reason === 'readonly') f.page.editable = false;
    if (reason === 'preview') Object.assign(f.record, { previewOnly: true });
    if (reason === 'disabled') Object.assign(f.record.snapshot, { disabled: true });
    if (reason === 'closed') f.page.cancel();
    const current = reason === 'closed' ? f.page.cells : before;
    f.page.applyPastedLayout(parseOriginalLayoutPaste(JSON.stringify(pasted)));
    expect(f.page.cells).toBe(current); expect(localStorage.getItem(f.key)).toBeNull();
  });
});
