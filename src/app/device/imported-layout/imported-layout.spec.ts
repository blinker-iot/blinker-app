import { observePictures, loaded } from './original-picture.testing';
import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { AlertController } from '@ionic/angular';
import { By } from '@angular/platform-browser';
import { DEVICE_CONSOLE_HOST } from '../../core/device-v2/console-host';
import { DataService } from '../../core/services/data.service';
import { NativeService } from '../../core/services/native.service';
import { InterfaceGenerationService } from '../../sections/device/device-uic/interface-generation.service';
import { LayouterService } from '../layouter.service';
import { DeviceV2EndpointKind, DeviceV2ValueType } from '../../core/protocol/device-v2';
import type { DeviceUiEndpoint } from '../../core/device-v2/device-ui.port';
import { ImportedLayoutComponent } from './imported-layout';
import { acceptsOriginalCommand, originalField } from './original-binding';
import { entriesOf, originalDraftKey, storeOriginalDraft } from './original-draft';
import { parseOriginalLayoutPaste } from './original-layout-paste';
import { encodeOriginalZipson } from './original-ai-export';
import { originalRange } from './original-range';
import { originalAiArrangement, originalAiTiles } from './original-ai-layout';
import { OriginalAiStudioComponent } from './original-ai-studio.component';

function fixture(exitAlerts?: object) {
  const data = { auth: { uuid: 'layout-owner', accessToken: 'fixture' }, sessionEpoch: 2 };
  TestBed.configureTestingModule({ providers: [{ provide: DataService, useValue: data },
    ...(exitAlerts ? [{ provide: AlertController, useValue: exitAlerts }] : [])] });
  const record = {
    sourceCollection: 'devices' as const, sourceId: 'a'.repeat(24), logicalDeviceId: 'lamp',
    snapshot: { displayName: 'lamp', layout: { format: 'layouter', data: {
      version: '2.0.0', config: { display: 'original', background: { img: 'private-url' } },
      actions: [{ cmd: 'old-command' }], dashboard: [
        { type: 'btn', key: 'power', mode: 1, x: 0, y: 0, cols: 2, rows: 2, t0: '电源' },
        { type: 'tex', key: 'power', x: 2, y: 0, cols: 4, rows: 1, t0: '状态' },
        { type: 'num', key: 'not-in-manifest', x: 2, y: 1, cols: 2, rows: 1, t0: '湿度' },
      ],
    } } },
  };
  const create = () => {
    const page = TestBed.runInInjectionContext(() => new ImportedLayoutComponent());
    page.record = record;
    page.ngOnChanges({ record: {} as any });
    return page;
  };
  return { data, record, create, page: create() };
}

const power: DeviceUiEndpoint = { id: 4, role: 'property', key: 'power', valueType: 'boolean', value: false,
  readable: true, writable: true, notifies: true,
  manifestKind: DeviceV2EndpointKind.Property, manifestType: DeviceV2ValueType.Boolean };

describe('original Blinker document editing and safe endpoint binding', () => {
  it.each(['native', 'linked'] as const)('confirms an unsaved %s edit, retains it on cancel and never auto-saves', async kind => {
    let dismiss!: (value: { role: string }) => void;
    const alerts = { create: vi.fn(async () => ({ present: vi.fn(async () => undefined),
      onDidDismiss: () => new Promise<{ role: string }>(resolve => { dismiss = resolve; }) })) };
    const { page } = fixture(alerts);
    if (kind === 'native') {
      page.record = { kind: 'native-device' as const, logicalDeviceId: 'native-lamp', snapshot: page.record.snapshot };
      page.ngOnChanges({ record: {} as any });
    }
    page.edit();
    expect(page.canDeactivate()).toBe(true);
    page.cells[0].grid.x = 4;
    const before = localStorage.length;
    const cancelled = page.canDeactivate();
    expect(page.canDeactivate()).toBe(cancelled);
    await vi.waitFor(() => expect(dismiss).toBeDefined());
    dismiss({ role: 'cancel' }); expect(await cancelled).toBe(false);
    expect(page.editing).toBe(true); expect(page.cells[0].grid.x).toBe(4);
    expect(localStorage.length).toBe(before);
    dismiss = undefined as any;
    const discarded = page.canDeactivate();
    await vi.waitFor(() => expect(dismiss).toBeDefined());
    dismiss({ role: 'discard' }); expect(await discarded).toBe(true);
    expect(page.editing).toBe(false); expect(page.cells[0].grid.x).toBe(0);
    expect(localStorage.length).toBe(before);
    page.edit(); page.cells[0].grid.x = 3; page.save();
    expect(page.canDeactivate()).toBe(true); expect(alerts.create).toHaveBeenCalledTimes(2);
    page.ngOnDestroy();
  });
  afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); TestBed.resetTestingModule(); });

  it.each([{ min: null, max: null }, { min: undefined, max: null }, { min: null, max: undefined }])(
    'saves the previewed read-only gauge scale when clearing inherited bounds %o', bounds => {
      const { page, create } = fixture();
      page.endpoints = [{ ...power, key: 'temperature', valueType: 'number', writable: false,
        manifestType: DeviceV2ValueType.Float64, minimum: -50, maximum: -10, value: -20 }];
      page.edit();
      page.add('num');
      Object.assign(page.form!, { key: 'temperature', lstyle: 4, ...bounds });
      page.apply();
      expect(page.cells.at(-1)!.widget).toMatchObject({ min: -50, max: -10 });
      page.save();
      expect(create().cells.at(-1)!.widget).toMatchObject({ min: -50, max: -10 });
    });

  it('keeps a backwards dial scale in the editor instead of applying a fabricated default', () => {
    const { page } = fixture();
    page.edit();
    page.add('num');
    const before = page.cells;
    Object.assign(page.form!, { lstyle: 2, min: 20, max: 0 });
    page.apply();
    expect(page.cells).toBe(before);
    expect(page.form).toMatchObject({ min: 20, max: 0 });
    expect(page.status).toContain('表盘最大值应大于最小值');
  });

  for (const type of ['ran', 'inp']) {
    const endpoint: DeviceUiEndpoint = { ...power, key: 'offset', valueType: 'number',
      manifestType: DeviceV2ValueType.Float64, minimum: -50, maximum: 50, step: 0.25, value: -15 };

    it.each([50, -10])(type + ' retains the preview range after clearing bounds and reopening (max %i)', maximum => {
      const { page, create } = fixture();
      const field = { ...endpoint, maximum };
      page.endpoints = [field];
      page.edit();
      page.add(type);
      Object.assign(page.form!, { inputMode: 'number', key: field.key, min: null, max: maximum, step: null });
      const preview = originalRange(page.form!, field);
      expect(preview).toEqual({ min: -50, max: maximum, step: 0.25 });
      page.apply();
      expect(page.form).toBeUndefined();
      expect(page.cells.at(-1)!.widget).toMatchObject(preview!);
      page.save();
      const reopened = create();
      const widget = reopened.cells.at(-1)!.widget;
      expect(widget).toMatchObject({ key: field.key, ...preview });
      expect(originalRange(widget, field)).toEqual(preview);
    });

    it(type + ' rejects an empty range intersection but permits valid custom limits and standalone edits', () => {
      const { page } = fixture();
      page.endpoints = [endpoint];
      page.edit();
      page.add(type);
      Object.assign(page.form!, { inputMode: 'number', key: endpoint.key, min: 51, max: 100, step: null });
      page.apply();
      expect(page.status).toContain('设备量程');
      expect(page.cells).toHaveLength(3);
      expect(page.form!['step']).toBeNull();
      Object.assign(page.form!, { min: -20, max: -12, step: 0.5 });
      page.apply();
      expect(page.cells.at(-1)!.widget).toMatchObject({ min: -20, max: -12, step: 0.5 });
      page.select(page.cells.at(-1)!);
      page.hiddenKeys = [endpoint.key];
      Object.assign(page.form!, { min: null, max: null, step: null });
      page.apply();
      expect(page.cells.at(-1)!.widget).toMatchObject({ min: 0, max: 100, step: 1 });
    });
  }

  it('offers a free slot for an enlarged button without moving neighbours or silently saving', () => {
    const { page, create } = fixture();
    page.edit();
    const neighbours = page.cells.slice(1).map(item => ({ ...item.grid }));
    page.select(page.cells[0]);
    page.setStyle(page.form!, 2);
    page.apply();
    expect(page.form).toBeDefined();
    expect(page.relocationFor).toBe(page.form);
    expect(page.cells[0].grid).toMatchObject({ x: 0, y: 0, cols: 2, rows: 2 });
    page.apply(true);
    expect(page.form).toBeUndefined();
    expect(page.cells[0].grid).toMatchObject({ x: 4, y: 1, cols: 4, rows: 4 });
    expect(page.cells.slice(1).map(item => item.grid)).toEqual(neighbours);
    expect(create().customized).toBe(false);
    page.save();
    expect(create().cells[0].grid).toMatchObject({ x: 4, y: 1, cols: 4, rows: 4 });
  });

  it('rechecks the current dimensions before moving and refuses to overwrite a full layer', () => {
    const { page } = fixture();
    page.edit();
    page.select(page.cells[0]);
    Object.assign(page.form!, { cols: 8, rows: 2 });
    page.apply();
    expect(page.relocationFor).toBe(page.form);
    page.form!.rows = 200;
    page.apply(true);
    expect(page.status).toContain('没有足够的空位');
    expect(page.form!.rows).toBe(200);
    expect(page.cells[0].widget).toMatchObject({ cols: 2, rows: 2 });
    page.form!['layerIndex'] = 2;
    page.apply();
    expect(page.cells[0].grid).toMatchObject({ layerIndex: 2, cols: 8, rows: 200 });
  });

  it('retains explicit defaults, background and layer after reopening an edited document', () => {
    const { page, create } = fixture();
    page.edit();
    page.openBackground();
    const chosen = { ...page.skin, background: { img: 'https://example.com/custom-background.jpg', isFull: true } };
    page.finishBackground(chosen);
    page.select(page.cells[2]);
    Object.assign(page.form!, { min: null, max: null, step: null, layerIndex: 2 });
    page.apply();
    page.save();
    const reopened = create();
    expect(reopened.skin).toEqual(chosen);
    expect(reopened.cells[2].widget).toMatchObject({ min: 0, max: 100, step: 1, layerIndex: 2 });
    expect(reopened.cells[2].grid.layerIndex).toBe(2);
    reopened.edit();
    reopened.openBackground();
    reopened.skin = { ...chosen, background: { img: '', isFull: false } };
    reopened.finishBackground();
    expect(reopened.skin).toEqual(chosen);
    expect(reopened.showKeys).toBe(false);
  });

  it('retires a pressed switch when the route changes even if both routes are ready', async () => {
    const record = { sourceCollection: 'devices', sourceId: 'd'.repeat(24), logicalDeviceId: 'lamp',
      snapshot: { displayName: 'lamp', layout: { format: 'layouter', data: { dashboard: [
        { type: 'btn', key: 'power', mode: 1, x: 0, y: 0, cols: 2, rows: 2, t0: '灯' },
      ] } } } };
    const send = vi.fn();
    await TestBed.configureTestingModule({
      imports: [ImportedLayoutComponent],
      providers: [
        { provide: DataService, useValue: { auth: { uuid: 'owner' }, sessionEpoch: 1 } },
        { provide: DEVICE_CONSOLE_HOST, useValue: null },
        { provide: LayouterService, useValue: { send: vi.fn() } },
        { provide: NativeService, useValue: { vibrate: vi.fn() } },
      ],
    }).compileComponents();
    const view = TestBed.createComponent(ImportedLayoutComponent);
    view.componentInstance.control.subscribe(send);
    for (const [name, value] of Object.entries({
      record, devicePage: true, connected: true, controlEnabled: true, controlScope: 'cloud', endpoints: [power],
    })) view.componentRef.setInput(name, value);
    view.detectChanges();
    const face = () => view.nativeElement.querySelector('button.face') as HTMLButtonElement;
    const old = face();
    expect(old.disabled).toBe(false);
    view.componentRef.setInput('endpoints', [{ ...power, value: true }]);
    view.detectChanges();
    expect(face()).toBe(old);
    view.componentRef.setInput('controlScope', 'ble');
    view.detectChanges();
    old.click();
    expect(send).not.toHaveBeenCalled();
    expect(face()).not.toBe(old);
    face().click();
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ scope: 'ble', value: false }));
    view.destroy();
  });

  async function mountPasteEditor(exitAlerts?: object) {
    const data = { auth: { uuid: 'layout-owner', accessToken: 'fixture' }, sessionEpoch: 2, authDataChanged: new Subject<void>() };
    const generate = vi.fn();
    const record = { sourceCollection: 'devices' as const, sourceId: 'b'.repeat(24),
      snapshot: { displayName: '温室', layout: { format: 'layouter', data: {
        dashboard: [{ type: 'tex', key: 'old', t0: '旧版温度', x: 0, y: 0, cols: 4, rows: 1 }],
      } } } };
    await TestBed.configureTestingModule({
      imports: [ImportedLayoutComponent],
      providers: [
        { provide: DataService, useValue: data },
        { provide: DEVICE_CONSOLE_HOST, useValue: null },
        { provide: InterfaceGenerationService, useValue: { generate } },
        { provide: LayouterService, useValue: { send: vi.fn() } },
        { provide: NativeService, useValue: { vibrate: vi.fn() } },
        ...(exitAlerts ? [{ provide: AlertController, useValue: exitAlerts }] : []),
      ],
    }).compileComponents();
    const view = TestBed.createComponent(ImportedLayoutComponent);
    const root = view.nativeElement as HTMLElement;
    const board = view.componentInstance;
    const send = vi.fn();
    board.control.subscribe(send);
    const key = originalDraftKey(record, data.auth)!;
    view.componentRef.setInput('devicePage', true);
    view.componentRef.setInput('record', record);
    view.detectChanges();
    const click = (selector: string) => {
      root.querySelector<HTMLButtonElement>(selector)!.click();
      view.detectChanges();
    };
    const enterEditor = () => {
      click('.more');
      click('.original-menu .edit-layout');
      expect(board.editing).toBe(true);
    };
    return { data, record, view, root, board, send, generate, key, click, enterEditor };
  }

  it('clears only draft components after confirmation, supports undo and preserves the chosen background on reopen', async () => {
    let role = 'cancel';
    const alerts = { create: vi.fn(async () => ({ present: async () => {}, onDidDismiss: async () => ({ role }) })) };
    const { root, view, board, record, key, send, click, enterEditor } = await mountPasteEditor(alerts);
    const original = JSON.stringify(record);
    try {
      enterEditor();
      click('.edit-background');
      click('.popup [aria-label="全屏背景 3"]');
      click('.popup .actions button:last-child');
      const picture = { img: 'assets/img/bg/f3.jpg', isFull: true };
      expect(board.skin.background).toEqual(picture);
      board.cells[0].grid.x = 2;
      expect(root.querySelector('.clear-components')).not.toBeNull();
      expect(root.querySelector('nav .restore')?.textContent).toContain('恢复原版');
      click('.clear-components');
      await view.whenStable();
      expect(alerts.create).toHaveBeenCalledOnce();
      expect(board.cells[0].grid.x).toBe(2);
      role = 'clear';
      click('.clear-components');
      await vi.waitFor(() => expect(board.cells).toEqual([]));
      view.detectChanges();
      expect(board.skin.background).toEqual(picture);
      expect(board.hasUnsavedChanges).toBe(true);
      expect(localStorage.getItem(key)).toBeNull();
      role = 'cancel';
      expect(await board.canDeactivate()).toBe(false);
      click('.undo-clear');
      expect(board.cells[0].grid.x).toBe(2);
      expect(board.cells[0].widget.key).toBe('old');
      expect(board.skin.background).toEqual(picture);
      role = 'clear';
      click('.clear-components');
      await vi.waitFor(() => expect(board.cells).toEqual([]));
      click('.save-layout');
      expect(JSON.parse(localStorage.getItem(key)!).items).toEqual([]);
      view.componentRef.setInput('record', { ...record });
      view.detectChanges();
      expect(board.cells).toEqual([]);
      expect(board.skin.background).toEqual(picture);
      enterEditor();
      expect(root.querySelector('.clear-components, .undo-clear')).toBeNull();
      click('nav .restore');
      expect(board.cells[0].widget.key).toBe('old');
      click('.cancel-layout');
      expect(board.cells).toEqual([]);
      expect(board.skin.background).toEqual(picture);
      expect(JSON.stringify(record)).toBe(original);
      expect(send).not.toHaveBeenCalled();
    } finally { view.destroy(); }
  });

  it('preserves a pending paste on clear and retires undo when that paste replaces the empty draft', async () => {
    const alerts = { create: async () => ({ present: async () => {}, onDidDismiss: async () => ({ role: 'clear' }) }) };
    const { root, view, board, key, click, enterEditor } = await mountPasteEditor(alerts);
    try {
      enterEditor();
      const input = root.querySelector<HTMLTextAreaElement>('.paste-source')!;
      input.value = '[]';
      input.dispatchEvent(new Event('input'));
      click('.parse-paste');
      click('.clear-components');
      await vi.waitFor(() => expect(board.cells).toEqual([]));
      click('.save-layout');
      expect(input.value).toBe('[]');
      expect(root.querySelector('.draft-paste .paste-warning[role="alert"]')).not.toBeNull();
      expect(root.querySelector('.undo-clear')).not.toBeNull();
      click('.confirm-paste');
      expect(root.querySelector('.undo-clear')).toBeNull();
      board.undoClear();
      expect(board.cells).toEqual([]);
      click('.cancel-layout');
      expect(board.cells[0].widget.key).toBe('old');
      expect(localStorage.getItem(key)).toBeNull();
    } finally { view.destroy(); }
  });

  it.each(['cancel', 'session', 'conflict', 'move', 'destroy'])(
    'ignores a late clear-components confirmation after %s', async reason => {
      let dismiss!: (role: { role: string }) => void;
      const alerts = { create: vi.fn(async () => ({ present: async () => {},
        onDidDismiss: () => new Promise<{ role: string }>(resolve => { dismiss = resolve; }) })) };
      const { page, data } = fixture(alerts);
      page.devicePage = true;
      page.edit();
      const pending = page.clearComponents();
      await vi.waitFor(() => expect(dismiss).toBeDefined());
      if (reason === 'cancel') { page.cancel(); page.edit(); }
      if (reason === 'session') data.sessionEpoch++;
      if (reason === 'conflict') page.layoutConflict = true;
      if (reason === 'move') page.cells[0].grid.x = 4;
      if (reason === 'destroy') page.ngOnDestroy();
      dismiss({ role: 'clear' });
      await pending;
      expect(page.cells).toHaveLength(3);
      expect(page.cells[0].grid.x).toBe(reason === 'move' ? 4 : 0);
      expect(localStorage.length).toBe(0);
      if (reason !== 'destroy') page.ngOnDestroy();
    });

  it('keeps an edited caption mounted but isolates duplicate keys, replacements and cancelled drafts', async () => {
    const { root, view, board, enterEditor, click, send } = await mountPasteEditor();
    const tiles = () => Array.from(root.querySelectorAll('gridster-item'));
    try {
      enterEditor();
      const original = tiles()[0];
      const handle = original.querySelector<HTMLButtonElement>('.original-handle')!;
      const old = board.cells[0];
      click('.original-handle');
      const title = root.querySelector<HTMLInputElement>('.properties input[name=title]')!;
      title.value = '新的温度';
      title.dispatchEvent(new Event('input'));
      view.detectChanges();
      click('.properties .apply-widget');
      expect(board.cells[0]).not.toBe(old);
      expect(board.cells[0].widget['t0']).toBe('新的温度');
      expect(tiles()[0]).toBe(original);
      expect(original.textContent).toContain('新的温度');
      click('.original-handle');
      expect(board.selected).toBe(board.cells[0]);
      click('.properties .back');

      const source = root.querySelector<HTMLTextAreaElement>('.draft-paste .paste-source')!;
      source.value = JSON.stringify([0, 4].map(x => ({
        type: 'tex', key: 'old', t0: '位置' + x, x, y: 0, cols: 4, rows: 1,
      })));
      source.dispatchEvent(new Event('input'));
      view.detectChanges();
      click('.parse-paste');
      click('.confirm-paste');
      const [first, second] = tiles();
      expect(first).not.toBe(original);
      expect(first.textContent).toContain('位置0');
      expect(second.textContent).toContain('位置4');
      click('.original-handle');
      click('.properties .delete');
      expect(tiles()[0]).toBe(second);
      click('.cancel-layout');
      expect(tiles()[0]).not.toBe(second);
      expect(tiles()[0].textContent).toContain('旧版温度');
      handle.click();
      expect(board.selected).toBeUndefined();
      expect(send).not.toHaveBeenCalled();
    } finally { view.destroy(); }
  });

  it('opens the original settings and prefilled ZIPSON, saves once, and returns without committing later input', async () => {
    const { click, board, root, view, key, record, send, generate } = await mountPasteEditor();
    const sample = '{¨config¨{¨background¨{¨img¨¨assets/img/headerbg.jpg¨¨isFull¨»}}¨dashboard¨|{¨type¨¨tex¨¨key¨¨temp¨¨t0¨¨当前温度¨¨cols¨Í¨rows¨Ê´x´É´y´É}÷}';
    const open = () => {
      click('.open-config');
      expect(root.querySelector('.legacy-settings h2')!.textContent).toBe('温室配置导出');
      expect(root.querySelectorAll('.ieconfig textarea, .ieconfig button')).toHaveLength(2);
      return root.querySelector<HTMLTextAreaElement>('.configzone')!;
    };
    const type = (el: HTMLTextAreaElement, value: string) => {
      el.value = value;
      el.dispatchEvent(new Event('input'));
      view.detectChanges();
    };
    try {
      click('.more');
      const summary = root.querySelector('.legacy-settings .original-summary')!;
      expect(summary.textContent).toContain('温室');
      expect(summary.querySelector('img')?.getAttribute('src')).toMatch(/^img\/legacy-import\/devices\/[\w-]+\.png$/);
      expect(summary.textContent).not.toContain(record.sourceId);
      const box = open();
      expect(root.querySelector('.original-summary')).toBeNull();
      expect(root.querySelector('.device-box app-original-board')).toBeNull();
      expect(parseOriginalLayoutPaste(box.value).document.dashboard[0].key).toBe('old');
      click('.btn40');
      expect(localStorage.getItem(key)).toBeNull();
      type(box, '{bad');
      click('.btn40');
      expect(root.querySelector('.ieconfig [role=alert]')).toBeTruthy();
      expect(box.value).toBe('{bad');
      expect(localStorage.getItem(key)).toBeNull();
      // The repeated dashboard key is a Zipson reference to the first one.
      type(box, '{¨dashboard¨|{¨type¨¨tex¨¨key¨´a´}÷ß0|÷}');
      click('.btn40');
      expect(root.querySelector('.ieconfig [role=alert]')).toBeTruthy();
      expect(localStorage.getItem(key)).toBeNull();
      expect(board.cells[0].widget.key).toBe('old');
      type(box, sample);
      click('.btn40');
      expect(root.querySelector('.ieconfig [role=status]')?.textContent).toContain('已更新');
      const saved = localStorage.getItem(key)!;
      expect(saved).toContain('当前温度');
      expect(board.skin.background).toEqual({ img: 'assets/img/headerbg.jpg', isFull: true });
      expect(board.editing).toBe(false);
      expect(record.snapshot.layout.data.dashboard[0].key).toBe('old');
      type(box, '[]');
      click('.menu-dismiss');
      expect(parseOriginalLayoutPaste(open().value).document.dashboard[0].key).toBe('temp');
      expect(localStorage.getItem(key)).toBe(saved);
      click('.menu-dismiss');
      click('.menu-dismiss');
      expect(board.cells[0].widget.key).toBe('temp');
      expect(root.querySelector('.device-box app-original-board')).toBeTruthy();
      click('.quick-edit');
      expect(board.editing).toBe(true);
      click('.cancel-layout');
      expect(send).not.toHaveBeenCalled();
      expect(generate).not.toHaveBeenCalled();
    } finally { view.destroy(); localStorage.removeItem(key); }
  });

  it('offers a direct ZIPSON settings import picture only on request, without publishing its URL', async () => {
    const { click, board, root, view, key, enterEditor, data, send } = await mountPasteEditor();
    const images = observePictures();
    const img = 'https://garden.example.invalid/p.jpg?private=direct';
    try {
      click('.more');
      click('.open-config');
      board.configPage!.source = encodeOriginalZipson({
        config: { background: { img, isFull: true } },
        dashboard: [{ type: 'tex', key: 'temp', t0: '温度' }],
      });
      click('.btn40');
      expect(board.configPage!.message).toContain('使用原背景');
      expect(localStorage.getItem(key)).not.toContain('private');
      click('.menu-dismiss');
      click('.menu-dismiss');
      expect(root.querySelector('.device-bg img')).toBeNull();
      enterEditor();
      click('.edit-background');
      expect(root.querySelector('.original-picture bdi')?.textContent).toBe('garden.example.invalid');
      expect(root.querySelector('.popup')?.textContent).not.toContain('private=direct');
      click('.use-original');
      expect(images).toHaveLength(0);
      click('.preview-original');
      expect(images[0].src).toBe(img);
      loaded(images[0]);
      view.detectChanges();
      click('.popup .actions button:last-child');
      expect(localStorage.getItem(key)).not.toContain('private');
      click('.save-layout');
      expect(board.skin.background.img).toBe(img);
      click('.more');
      click('.open-config');
      const source = board.configPage!.source;
      expect(source).not.toContain('garden.example');
      board.configPage!.source = source.replace('温度', '气温');
      click('.btn40');
      expect(board.cells[0].widget['t0']).toBe('气温');
      expect(board.skin.background.img).toBe(img);
      expect(localStorage.getItem(key)).toContain('private=direct');
      expect(board.configPage!.source).not.toContain('private=direct');
      data.sessionEpoch++;
      data.authDataChanged.next();
      view.detectChanges();
      expect(board.configPage).toBeUndefined();
      expect(send).not.toHaveBeenCalled();
    } finally { view.destroy(); localStorage.removeItem(key); }
  });

  it('keeps a custom picture when editing the exported text, but still accepts a bundled replacement', async () => {
    const { click, board, record, key, view, enterEditor } = await mountPasteEditor();
    const img = 'https://garden.example.invalid/own.jpg?private=local';
    try {
      enterEditor();
      board.skin = { headerColor: 'transparent', headerStyle: 'dark', background: { img, isFull: true } };
      click('.save-layout');
      click('.more');
      click('.open-config');
      expect(board.configPage!.source).not.toContain('private');
      board.configPage!.source = board.configPage!.source.replace('old', 'temperature');
      click('.btn40');
      expect(board.cells[0].widget.key).toBe('temperature');
      expect(board.skin.background.img).toBe(img);
      view.componentRef.setInput('record', { ...record });
      view.detectChanges();
      expect(board.skin.background.img).toBe(img);
      click('.more');
      click('.open-config');
      board.configPage!.source = '{"config":{"background":{"img":"assets/img/bg/3.jpg"}},"dashboard":[]}';
      click('.btn40');
      expect(board.skin.background.img).toBe('assets/img/bg/3.jpg');
      expect(localStorage.getItem(key)).not.toContain('private');
    } finally { view.destroy(); localStorage.removeItem(key); }
  });

  it('retires a direct picture offer on replacement, record change or lost ownership', async () => {
    const { click, board, record, root, key, view, enterEditor } = await mountPasteEditor();
    const images = observePictures();
    const apply = () => {
      click('.more');
      click('.open-config');
      board.configPage!.source = '{"config":{"background":{"img":"https://old.example.invalid/p.jpg"}},"dashboard":[]}';
      click('.btn40');
      click('.menu-dismiss');
      click('.menu-dismiss');
    };
    try {
      for (const transition of ['updated', 'record', 'permission']) {
        apply();
        if (transition === 'updated') {
          click('.more');
          click('.open-config');
          board.configPage!.source = '[]';
          click('.btn40');
          click('.menu-dismiss');
          click('.menu-dismiss');
        } else if (transition === 'record') {
          view.componentRef.setInput('record', { ...record });
          view.detectChanges();
        } else {
          view.componentRef.setInput('shared', true);
          view.detectChanges();
          view.componentRef.setInput('shared', false);
          view.detectChanges();
        }
        enterEditor();
        click('.edit-background');
        expect(root.querySelector('.original-picture')).toBeNull();
        click('.popup .actions button:first-child');
        click('.cancel-layout');
      }
      expect(images).toHaveLength(0);
    } finally { view.destroy(); localStorage.removeItem(key); }
  });

  it('keeps a failed settings update on Back and route exit, then lets the same input be saved once', async () => {
    const alerts = { create: vi.fn(async () => ({ present: async () => {}, onDidDismiss: async () => ({ role: 'cancel' }) })) };
    const { click, board, root, view, key, send } = await mountPasteEditor(alerts);
    try {
      click('.more');
      click('.open-config');
      const box = root.querySelector<HTMLTextAreaElement>('.configzone')!;
      const source = '[{"type":"tex","key":"temp","t0":"当前温度","x":0,"y":0,"cols":4,"rows":1}]';
      box.value = source;
      box.dispatchEvent(new Event('input'));
      const write = vi.spyOn(localStorage, 'setItem').mockImplementationOnce(() => { throw Error('quota'); });
      try { click('.btn40'); } finally { write.mockRestore(); }
      expect(board.configPage?.error).toContain('未能保存到本机');
      expect(board.cells[0].widget.key).toBe('old');
      expect(localStorage.getItem(key)).toBeNull();
      click('.menu-dismiss');
      expect(await board.canDeactivate()).toBe(false);
      view.detectChanges();
      expect(alerts.create).toHaveBeenCalledTimes(1);
      expect(root.querySelector<HTMLTextAreaElement>('.configzone')?.value).toBe(source);
      click('.btn40');
      expect(board.canDeactivate()).toBe(true);
      click('.menu-dismiss');
      click('.open-config');
      expect(parseOriginalLayoutPaste(board.configPage!.source).document.dashboard[0].key).toBe('temp');
      expect(localStorage.getItem(key)).toContain('当前温度');
      expect(send).not.toHaveBeenCalled();
    } finally { view.destroy(); localStorage.removeItem(key); }
  });

  it('discards only the failed configuration that was actually confirmed, never a later edit', async () => {
    const alerts = { create: vi.fn(async () => ({ present: async () => {}, onDidDismiss: async () => ({ role: 'discard' }) })) };
    const { click, board, view, key } = await mountPasteEditor(alerts);
    try {
      click('.more');
      click('.open-config');
      localStorage.setItem(key, 'another tab');
      const page = board.configPage!;
      page.source = '[]';
      click('.btn40');
      expect(page.error).toContain('请先复制配置');
      const exit = board.canDeactivate();
      page.source = '{"dashboard":[]}';
      expect(await exit).toBe(false);
      expect(board.configPage).toBe(page);
      click('.menu-dismiss');
      expect(await board.canDeactivate()).toBe(true);
      expect(board.configPage).toBeUndefined();
      expect(board.menuOpen).toBe(true);
      expect(localStorage.getItem(key)).toBe('another tab');
    } finally { view.destroy(); localStorage.removeItem(key); }
  });

  it('does not overwrite a concurrent layout, or expose config on shared, disabled or stale accounts', async () => {
    const { click, board, root, view, key, data } = await mountPasteEditor();
    try {
      click('.more');
      click('.open-config');
      const stale = board.configPage!;
      localStorage.setItem(key, 'another tab');
      stale.source = '[]';
      click('.btn40');
      expect(stale.error).toContain('未覆盖');
      expect(board.cells[0].widget.key).toBe('old');
      expect(localStorage.getItem(key)).toBe('another tab');
      view.componentRef.setInput('shared', true);
      view.detectChanges();
      expect(board.configPage).toBeUndefined();
      expect(board.hasUnsavedChanges).toBe(false);
      click('.more');
      expect(root.querySelector('.open-config, .configzone, .quick-edit')).toBeNull();
      view.componentRef.setInput('shared', false);
      view.detectChanges();
      click('.open-config');
      data.sessionEpoch++;
      data.authDataChanged.next();
      view.detectChanges();
      expect(root.querySelector('.configzone, .quick-edit')).toBeNull();
      board.updateConfig();
      expect(localStorage.getItem(key)).toBe('another tab');
    } finally { view.destroy(); localStorage.removeItem(key); }
  });

  it('keeps a saved picture intact if the screen cannot display it and isolates late events on replacement and cancel', async () => {
    const { view, root, board, record, enterEditor, click, key, send } = await mountPasteEditor();
    const img = 'https://images.example.invalid/garden.jpg?expires=fixture';
    const picture = () => root.querySelector<HTMLImageElement>('.device-bg img')!;
    const expectPicture = (shown: boolean) => {
      expect(root.querySelector('.device-page')!.classList.contains('image-ready')).toBe(shown);
      expect(picture().style.visibility).toBe(shown ? '' : 'hidden');
      const canvas = root.querySelector<HTMLElement>('app-original-board')!;
      expect(canvas.style.getPropertyValue('--plain-caption-ink')).toBe(shown ? '' : '#333');
    };
    enterEditor();
    board.openBackground();
    board.finishBackground({ ...board.skin, headerStyle: 'dark', background: { img, isFull: true } });
    view.detectChanges();
    click('.save-layout');
    const saved = localStorage.getItem(key);
    expect(saved).toContain(img);
    view.componentRef.setInput('record', { ...record });
    view.detectChanges();
    const old = picture();
    expect(old.getAttribute('referrerpolicy')).toBe('no-referrer');
    expectPicture(false);
    old.dispatchEvent(new Event('error'));
    view.detectChanges();
    expectPicture(false);
    expect(board.skin.background.img).toBe(img);

    enterEditor();
    click('.edit-background');
    click('.popup [aria-label="顶部背景 1"]');
    const preview = picture();
    expect(preview).not.toBe(old);
    loaded(old);
    view.detectChanges();
    expectPicture(false);
    loaded(preview);
    view.detectChanges();
    expectPicture(true);
    old.dispatchEvent(new Event('error'));
    view.detectChanges();
    expectPicture(true);

    click('.popup .actions button:first-child');
    const restored = picture();
    expect(restored).not.toBe(preview);
    expect(restored.getAttribute('src')).toBe(img);
    expectPicture(false);
    loaded(restored);
    preview.dispatchEvent(new Event('error'));
    view.detectChanges();
    expectPicture(true);
    click('.cancel-layout');
    expect(picture()).toBe(restored);
    expect(localStorage.getItem(key)).toBe(saved);
    expect(send).not.toHaveBeenCalled();
    view.destroy();
  });

  it('retains an existing map placeholder on save but does not offer new maps', async () => {
    const { view, root, board, record, enterEditor, click, key } = await mountPasteEditor();
    const map = { type: 'map', key: 'site', t0: '旧位置', x: 0, y: 0, cols: 8, rows: 4, lstyle: 0 };
    const original = { ...record, snapshot: { ...record.snapshot, layout: {
      format: 'layouter', data: { dashboard: [map] },
    } } };
    view.componentRef.setInput('record', original);
    view.detectChanges();
    expect(root.querySelector('.placeholder')?.textContent).toContain('地图 · 暂不支持预览');
    expect(root.querySelector('widget-map, app-location-map')).toBeNull();
    enterEditor();
    expect(board.palette.some(item => item.type === 'map')).toBe(false);
    expect(board.palette.some(item => item.type === 'btn')).toBe(true);
    board.add('map');
    expect(board.form).toBeFalsy();
    click('.save-layout');
    expect(localStorage.getItem(key)).not.toBeNull();
    view.componentRef.setInput('record', { ...original });
    view.detectChanges();
    expect(board.cells.map(item => item.widget)).toEqual([map]);
    view.destroy();
  });

  it.each([false, true])('reviews a reopened ZIPSON preview before saving, even without retyping (empty=%s)', async empty => {
    const { view, root, board, key, click, enterEditor, send } = await mountPasteEditor();
    try {
      enterEditor();
      const details = root.querySelector<HTMLDetailsElement>('.draft-paste details')!;
      details.open = true;
      const source = details.querySelector<HTMLTextAreaElement>('.paste-source')!;
      source.value = encodeOriginalZipson({ dashboard: empty ? [] : [
        { type: 'tex', key: 'temp', t0: '原温度', x: 0, y: 0, cols: 4, rows: 1 },
      ] });
      source.dispatchEvent(new Event('input'));
      view.detectChanges();
      click('.parse-paste');
      click('.confirm-paste');
      expect(board.cells).toHaveLength(empty ? 0 : 1);
      if (!empty) board.cells[0].widget['t0'] = '修改后';
      click('.parse-paste');
      expect(details.querySelector('.confirm-paste')).not.toBeNull();
      details.open = false;
      click('.save-layout');
      expect(board.editing).toBe(true);
      expect(localStorage.getItem(key)).toBeNull();
      expect(details.open).toBe(true);
      expect(details.querySelector('.discard-paste')).not.toBeNull();
      click('.cancel-paste');
      expect(details.querySelector('.discard-paste')).toBeNull();
      click('.save-layout');
      expect(board.editing).toBe(false);
      expect(localStorage.getItem(key)).not.toBeNull();
      if (!empty) expect(board.cells[0].widget['t0']).toBe('修改后');
      expect(send).not.toHaveBeenCalled();
    } finally { view.destroy(); localStorage.removeItem(key); }
  });

  it.each(['confirm', 'discard'])('keeps unsaved paste input on Save until the user chooses to %s', async choice => {
    const { record, view, root, board, send, key, click, enterEditor } = await mountPasteEditor();
    enterEditor();
    const details = root.querySelector<HTMLDetailsElement>('.draft-paste details')!;
    const reveal = vi.fn();
    details.scrollIntoView = reveal;
    details.open = true;
    const source = details.querySelector<HTMLTextAreaElement>('.paste-source')!;
    const raw = choice === 'confirm'
      ? '{¨dashboard¨|{¨type¨¨tex¨¨key¨¨temp¨¨t0¨¨当前温度¨¨cols¨Í¨rows¨Ê´x´É´y´É}÷}'
      : '[{"type":"tex"';
    source.value = raw;
    source.dispatchEvent(new Event('input'));
    view.detectChanges();
    click('.parse-paste');
    details.open = false;
    click('.save-layout');
    expect(board.editing).toBe(true);
    expect(board.cells[0].widget.key).toBe('old');
    expect(localStorage.getItem(key)).toBeNull();
    expect(root.querySelector('.draft-paste details[open]')).toBe(details);
    expect(reveal).toHaveBeenCalledOnce();
    expect(source.value).toBe(raw);
    expect(details.querySelector('.paste-warning[role="alert"]')?.textContent).toContain('尚未保存');
    if (choice === 'confirm') {
      expect(details.querySelector<HTMLTextAreaElement>('.parsed-json')?.value).toContain('当前温度');
      click('.confirm-paste');
      expect(board.cells[0].widget.key).toBe('temp');
    } else {
      expect(details.querySelector('.confirm-paste')).toBeNull();
      click('.discard-paste');
      expect(source.value).toBe('');
      expect(board.cells[0].widget.key).toBe('old');
    }
    expect(details.querySelector('.paste-warning, .discard-paste')).toBeNull();
    expect(localStorage.getItem(key)).toBeNull();
    click('.save-layout');
    expect(board.editing).toBe(false);
    expect(localStorage.getItem(key)).not.toBeNull();
    view.componentRef.setInput('record', { ...record });
    view.detectChanges();
    expect(board.cells[0].widget.key).toBe(choice === 'confirm' ? 'temp' : 'old');
    expect(send).not.toHaveBeenCalled();
    view.destroy();
  });

  it.each(['synced', 'pasted'])('loads the %s original HTTPS image only after explicit preview and saves separately', async mode => {
    const { view, root, board, record, key, click, enterEditor, send } = await mountPasteEditor();
    const images = observePictures();
    const img = 'https://images.example.invalid/old-photo.jpg?private=sample';
    const config = { headerStyle: 'light', background: { img, isFull: true } };
    const layout = { format: 'layouter', data: { ...record.snapshot.layout.data, config } };
    const original = mode === 'synced' ? { ...record, snapshot: { ...record.snapshot, layout } } : record;
    view.componentRef.setInput('record', original);
    view.detectChanges();
    const picture = () => root.querySelector<HTMLImageElement>('.device-bg img');
    const address = () => root.querySelector<HTMLInputElement>('.image-address input')!;
    expect(picture()).toBeNull();
    enterEditor();
    if (mode === 'pasted') board.applyPastedLayout(parseOriginalLayoutPaste(JSON.stringify(layout.data)));
    click('.edit-background');
    expect(root.querySelector('.original-picture bdi')?.textContent).toBe('images.example.invalid');
    expect(root.querySelector('.popup')?.textContent).not.toContain('private=sample');
    expect(address().value).toBe('');
    const typed = 'https://images.example.invalid/my-own.jpg';
    address().value = typed;
    address().dispatchEvent(new Event('input'));
    click('.use-original');
    expect(picture()).toBeNull();
    expect(root.querySelector('.image-address')).toBeNull();
    expect(root.querySelector<HTMLButtonElement>('.popup .actions button:last-child')?.disabled).toBe(true);
    click('.skip-original');
    expect(address().value).toBe(typed);
    expect(picture()).toBeNull();
    click('.use-original');
    expect(images).toHaveLength(0);
    click('.preview-original');
    expect(picture()).toBeNull();
    expect(images[0].src).toBe(img);
    loaded(images[0]);
    view.detectChanges();
    expect(picture()?.getAttribute('src')).toBe(img);
    expect(picture()?.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(address().value).toBe('');
    expect(board.skin).toMatchObject(config);
    click('.popup .actions button:first-child');
    expect(picture()).toBeNull();
    expect(localStorage.getItem(key)).toBeNull();
    click('.edit-background');
    click('.use-original');
    click('.preview-original');
    loaded(images[1]);
    view.detectChanges();
    click('.popup .actions button:last-child');
    expect(localStorage.getItem(key)).toBeNull();
    click('.save-layout');
    view.componentRef.setInput('record', { ...original });
    view.detectChanges();
    expect(board.skin).toMatchObject(config);
    enterEditor();
    click('.edit-background');
    expect(address().value).toBe('');
    expect(root.querySelector('.popup')?.textContent).not.toContain('private=sample');
    expect(send).not.toHaveBeenCalled();
    view.destroy();
  });

  it('withdraws the original picture offer on account change without loading the image', async () => {
    const { data, board, root, key, enterEditor, view, click } = await mountPasteEditor();
    enterEditor();
    board.applyPastedLayout(parseOriginalLayoutPaste('{"dashboard":[],"config":{"background":{"img":"https://images.example.invalid/p.jpg"}}}'));
    click('.edit-background');
    click('.use-original');
    data.sessionEpoch++;
    data.authDataChanged.next();
    view.detectChanges();
    expect(root.querySelector('.original-picture')).toBeNull();
    expect(root.querySelector('.device-bg img')).toBeNull();
    expect(localStorage.getItem(key)).toBeNull();
    view.destroy();
  });

  it('suspends a parsed ZIPSON draft while previewing a background and keeps both choices through a failed save', async () => {
    const { record, view, root, board, send, key, click, enterEditor } = await mountPasteEditor();
    enterEditor();
    const details = root.querySelector<HTMLDetailsElement>('.draft-paste details')!;
    details.open = true;
    const source = root.querySelector<HTMLTextAreaElement>('.draft-paste textarea.paste-source')!;
    const input = '{¨dashboard¨|{¨type¨¨tex¨¨key¨¨temp¨¨t0¨¨当前温度¨¨cols¨Í¨rows¨Ê´x´É´y´É}÷}';
    source.value = input;
    source.dispatchEvent(new Event('input'));
    view.detectChanges();
    click('.draft-paste .parse-paste');
    const json = root.querySelector<HTMLTextAreaElement>('.draft-paste .parsed-json')!.value;
    const images = observePictures();
    const custom = 'https://example.invalid/garden.jpg';
    const openBackground = () => {
      click('.edit-background');
      const field = root.querySelector<HTMLInputElement>('.custom-picture input')!;
      field.value = custom;
      field.dispatchEvent(new Event('input'));
      view.detectChanges();
    };
    openBackground();
    expect(root.querySelector('.draft-paste[hidden][disabled]')).not.toBeNull();
    click('.draft-paste .confirm-paste');
    expect(board.cells[0].widget.key).toBe('old');
    click('.custom-picture button');
    expect(board.skin.background.img).toBe('');
    loaded(images[0]);
    view.detectChanges();
    expect(board.skin.background.img).toBe(custom);
    click('.popup .actions button:first-child');
    expect(board.skin.background.img).toBe('');
    expect(root.querySelector('.draft-paste details[open]')).toBe(details);
    expect(root.querySelector<HTMLTextAreaElement>('.draft-paste .paste-source')!.value).toBe(input);
    expect(root.querySelector<HTMLTextAreaElement>('.draft-paste .parsed-json')!.value).toBe(json);
    click('.draft-paste .confirm-paste');
    expect(board.cells[0].widget.key).toBe('temp');
    openBackground();
    click('.popup .actions button:last-child');
    expect(root.querySelector('.popup')).not.toBeNull();
    loaded(images[1]);
    view.detectChanges();
    expect(root.querySelector('.popup')).toBeNull();
    const write = vi.spyOn(localStorage, 'setItem').mockImplementationOnce(() => { throw Error('quota'); });
    try { click('.save-layout'); } finally { write.mockRestore(); }
    expect(board.editing).toBe(true);
    expect(board.skin.background.img).toBe(custom);
    expect(board.cells[0].widget.key).toBe('temp');
    expect(localStorage.getItem(key)).toBeNull();
    const alert = root.querySelector('.save-error[role="alert"]')!;
    expect(alert.textContent).toContain('未能保存到本机');
    expect(alert.nextElementSibling?.matches('app-original-board')).toBe(true);
    expect(root.textContent?.match(/未能保存到本机/g)).toHaveLength(1);
    click('.save-layout');
    expect(root.querySelector('.save-error')).toBeNull();
    view.componentRef.setInput('record', { ...record });
    view.detectChanges();
    expect(board.skin.background.img).toBe(custom);
    expect(board.cells[0].widget.key).toBe('temp');
    expect(send).not.toHaveBeenCalled();
    view.destroy();
  });

  it('suspends the paste preview in the studio and retires it only after adopting a new layout', async () => {
    const { record, view, root, board, click, key, enterEditor, send, generate } = await mountPasteEditor();
    view.componentRef.setInput('record', { ...record, logicalDeviceId: 'lamp' });
    view.componentRef.setInput('generationActive', true);
    view.componentRef.setInput('generationScope', 'lamp-v1');
    view.componentRef.setInput('endpoints', [power]);
    view.detectChanges();
    enterEditor();
    const session = board.editSession;
    const details = root.querySelector<HTMLDetailsElement>('.draft-paste details')!;
    details.open = true;
    const source = root.querySelector<HTMLTextAreaElement>('.draft-paste .paste-source')!;
    const input = '[{"type":"tex","key":"next","t0":"待确认"}]';
    source.value = input;
    source.dispatchEvent(new Event('input'));
    view.detectChanges();
    click('.draft-paste .parse-paste');
    const json = root.querySelector<HTMLTextAreaElement>('.draft-paste .parsed-json')!.value;
    expect(json).toContain('待确认');
    click('.edit-header .generate-layout');
    expect(root.querySelector('.draft-paste[hidden][disabled]')).not.toBeNull();
    click('.draft-paste .confirm-paste');
    expect(board.cells[0].widget.key).toBe('old');
    click('app-original-ai-studio .actions button:first-child');
    expect(root.querySelector('.draft-paste:not([hidden]):not([disabled]) details[open]')).toBe(details);
    expect(root.querySelector<HTMLTextAreaElement>('.draft-paste .paste-source')!.value).toBe(input);
    expect(root.querySelector<HTMLTextAreaElement>('.draft-paste .parsed-json')!.value).toBe(json);
    expect(root.querySelector('.draft-paste .confirm-paste')).not.toBeNull();
    expect(board.editSession).toBe(session);

    click('.edit-header .generate-layout');
    click('app-original-ai-studio .actions button.primary');
    expect(root.querySelector('app-original-ai-studio [role="alert"]')?.textContent).toContain('粘贴内容');
    expect(board.cells[0].widget.key).toBe('old');
    expect(board.editSession).toBe(session);
    click('app-original-ai-studio .cancel-replace');
    expect(root.querySelector('app-original-ai-studio .confirm-replace')).toBeNull();
    click('.edit-header .cancel-layout[aria-label="返回编辑"]');
    expect(board.editing).toBe(true);
    expect(root.querySelector('.draft-paste details[open]')).toBe(details);
    expect(root.querySelector<HTMLTextAreaElement>('.draft-paste .paste-source')!.value).toBe(input);
    expect(root.querySelector<HTMLTextAreaElement>('.draft-paste .parsed-json')!.value).toBe(json);

    click('.edit-header .generate-layout');
    click('app-original-ai-studio .actions button.primary');
    click('app-original-ai-studio .confirm-replace');
    expect(board.cells[0].widget.key).toBe('power');
    expect(root.querySelector<HTMLTextAreaElement>('.draft-paste .paste-source')!.value).toBe('');
    expect(root.querySelector('.draft-paste .parsed-json, .draft-paste .confirm-paste')).toBeNull();
    board.applyPastedLayout(parseOriginalLayoutPaste(input), session);
    expect(board.cells[0].widget.key).toBe('power');
    expect(localStorage.getItem(key)).toBeNull();
    expect(generate).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    view.destroy();
  });

  it('protects a manual draft on studio back and saves only the confirmed preview after retry', async () => {
    const { record, view, root, board, click, key, enterEditor, send, generate } = await mountPasteEditor();
    const linked = { ...record, logicalDeviceId: 'lamp' };
    view.componentRef.setInput('record', linked);
    view.componentRef.setInput('generationActive', true);
    view.componentRef.setInput('generationScope', 'lamp-v1');
    view.componentRef.setInput('endpoints', [power]);
    view.detectChanges();
    enterEditor();
    board.cells[0].grid.x = 2;
    click('.edit-header .generate-layout');
    click('app-original-ai-studio .actions button.primary');
    expect(root.querySelector('app-original-ai-studio [role="alert"]')?.textContent).toContain('组件修改');
    click('.edit-header .cancel-layout');
    expect(board.editing).toBe(true);
    expect(board.cells[0].grid.x).toBe(2);
    expect(localStorage.getItem(key)).toBeNull();
    click('.edit-header .generate-layout');
    expect(root.querySelector('.confirm-replace')).toBeNull();
    click('app-original-ai-studio .actions button.primary');
    view.componentRef.setInput('endpoints', [{ ...power, value: true }]);
    view.detectChanges();
    click('.confirm-replace');
    expect(board.cells[0].widget.key).toBe('power');
    expect(localStorage.getItem(key)).toBeNull();
    const write = vi.spyOn(localStorage, 'setItem').mockImplementationOnce(() => { throw Error('quota'); });
    try { click('.save-layout'); } finally { write.mockRestore(); }
    expect(board.editing).toBe(true);
    expect(board.cells[0].widget.key).toBe('power');
    expect(localStorage.getItem(key)).toBeNull();
    click('.save-layout');
    view.componentRef.setInput('record', { ...linked });
    view.detectChanges();
    expect(board.customized).toBe(true);
    expect(board.cells[0].widget.key).toBe('power');
    expect(record.snapshot.layout.data.dashboard[0].key).toBe('old');
    expect(generate).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    view.destroy();
  });

  it('retires unconfirmed JSON and its old confirmation when editing restarts or the device changes', async () => {
    const { record, view, root, board, click, key, enterEditor } = await mountPasteEditor();
    const input = '[{"type":"tex","key":"next","t0":"待确认"}]';
    enterEditor();
    for (const reason of ['restart', 'device']) {
      root.querySelector<HTMLDetailsElement>('.draft-paste details')!.open = true;
      const source = root.querySelector<HTMLTextAreaElement>('.draft-paste .paste-source')!;
      source.value = input;
      source.dispatchEvent(new Event('input'));
      view.detectChanges();
      click('.draft-paste .parse-paste');
      expect(root.querySelector('.draft-paste .confirm-paste')).not.toBeNull();
      const session = board.editSession;
      if (reason === 'restart') click('.cancel-layout');
      else {
        view.componentRef.setInput('record', { ...record, sourceId: 'c'.repeat(24) });
        view.detectChanges();
      }
      enterEditor();
      expect(root.querySelector<HTMLTextAreaElement>('.draft-paste .paste-source')!.value).toBe('');
      expect(root.querySelector('.draft-paste .parsed-json, .draft-paste .confirm-paste')).toBeNull();
      board.applyPastedLayout(parseOriginalLayoutPaste(input), session);
      expect(board.cells[0].widget.key).toBe('old');
    }
    expect(localStorage.getItem(key)).toBeNull();
    view.destroy();
  });

  it('prevents nested settings and guards info Back, Escape and route exit until discard', async () => {
    let role = 'cancel';
    const alerts = { create: vi.fn(async () => ({ present: async () => {}, onDidDismiss: async () => ({ role }) })) };
    const { view, root, board, click, send, key } = await mountPasteEditor(alerts);
    const show = () => { click('.more'); click('.original-menu button:last-child'); };
    show();
    expect(board.canDeactivate()).toBe(true);
    click('.close-info');
    expect(board.infoOpen).toBe(false);
    expect(alerts.create).not.toHaveBeenCalled();
    show();
    const details = root.querySelector<HTMLDetailsElement>('.device-info details')!;
    details.open = true;
    const source = root.querySelector<HTMLTextAreaElement>('.device-info .paste-source')!;
    const raw = '{¨dashboard¨|{¨type¨¨tex¨¨key¨¨temp¨¨t0¨¨当前温度¨¨cols¨Í¨rows¨Ê´x´É´y´É}÷}';
    source.value = raw;
    source.dispatchEvent(new Event('input'));
    view.detectChanges();
    click('.device-info .parse-paste');
    const decoded = root.querySelector<HTMLTextAreaElement>('.device-info .parsed-json')!.value;
    expect(decoded).toContain('当前温度');
    // A nested settings → edit action would destroy the pending paste without confirmation.
    expect(root.querySelector('.original-header .more')).toBeNull();
    click('.close-info');
    // A simultaneous route request must share the same confirmation.
    expect(await board.canDeactivate()).toBe(false);
    view.detectChanges();
    expect(alerts.create).toHaveBeenCalledTimes(1);
    expect(root.querySelector('.device-info:not([hidden]) details[open]')).toBe(details);
    expect(root.querySelector<HTMLTextAreaElement>('.device-info .paste-source')!.value).toBe(raw);
    expect(root.querySelector<HTMLTextAreaElement>('.device-info .parsed-json')!.value).toBe(decoded);
    expect(root.querySelector('.device-info .confirm-paste')).not.toBeNull();
    role = 'discard';
    source.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(alerts.create).toHaveBeenCalledTimes(2);
    expect(await board.canDeactivate()).toBe(true);
    view.detectChanges();
    expect(board.infoOpen).toBe(false);
    expect(board.editing).toBe(false);
    expect(root.querySelector('.original-header .more')).not.toBeNull();
    show();
    expect(root.querySelector<HTMLTextAreaElement>('.device-info .paste-source')!.value).toBe('');
    expect(root.querySelector('.device-info .parsed-json')).toBeNull();
    expect(board.canDeactivate()).toBe(true);
    expect(localStorage.getItem(key)).toBeNull();
    expect(send).not.toHaveBeenCalled();
    view.destroy();
  });

  it.each(['info', 'editor'])('guards only live nonblank paste input in %s and ignores a stale discard', async where => {
    let dismiss!: (result: { role: string }) => void;
    const alerts = { create: vi.fn(async () => ({ present: async () => {},
      onDidDismiss: () => new Promise<{ role: string }>(resolve => { dismiss = resolve; }) })) };
    const { data, record, view, root, board, click, key, enterEditor } = await mountPasteEditor(alerts);
    const open = () => {
      if (where === 'editor') enterEditor();
      else { click('.more'); click('.original-menu button:last-child'); }
    };
    const input = (text: string) => {
      const source = root.querySelector<HTMLTextAreaElement>('.paste-source')!;
      source.value = text;
      source.dispatchEvent(new Event('input'));
      view.detectChanges();
    };
    open();
    input('  ');
    expect(board.canDeactivate()).toBe(true);
    input('[{"type":"tex","key":"next"}]');
    click('.parse-paste');
    input('');
    expect(root.querySelector('.parsed-json, .confirm-paste')).toBeNull();
    expect(board.canDeactivate()).toBe(true);
    expect(alerts.create).not.toHaveBeenCalled();
    input('unfinished');
    const leaving = board.canDeactivate();
    await vi.waitFor(() => expect(dismiss).toBeDefined());
    view.componentRef.setInput('record', { ...record, sourceId: 'c'.repeat(24) });
    view.detectChanges();
    open();
    expect(root.querySelector<HTMLTextAreaElement>('.paste-source')!.value).toBe('');
    input('second device');
    dismiss({ role: 'discard' });
    expect(await leaving).toBe(false);
    view.detectChanges();
    expect(root.querySelector<HTMLTextAreaElement>('.paste-source')!.value).toBe('second device');
    data.auth.accessToken = 'renewed';
    data.authDataChanged.next();
    view.detectChanges();
    expect(root.querySelector<HTMLTextAreaElement>('.paste-source')!.value).toBe('second device');
    data.auth.uuid = 'other';
    data.sessionEpoch++;
    data.authDataChanged.next();
    view.detectChanges();
    expect(root.querySelector('.paste-source')).toBeNull();
    expect(board.canDeactivate()).toBe(true);
    expect(localStorage.getItem(key)).toBeNull();
    view.destroy();
    expect(data.authDataChanged.observed).toBe(false);
  });

  it('lets an owner paste ZIPSON in device info, discard the draft or explicitly save it for reopening', async () => {
    const { data, record, view, root, board, send, key, click } = await mountPasteEditor();
    const showInfo = () => { click('.more'); click('.original-menu button:last-child'); };
    const preview = () => {
      const text = root.querySelector<HTMLTextAreaElement>('.device-info textarea.paste-source')!;
      text.value = '{¨dashboard¨|{¨type¨¨tex¨¨key¨¨temp¨¨t0¨¨当前温度¨¨cols¨Í¨rows¨Ê´x´É´y´É}÷}';
      text.dispatchEvent(new Event('input'));
      view.detectChanges();
      click('.device-info .parse-paste');
      expect(root.querySelector('.device-info ul')?.textContent).toContain('当前温度');
    };
    showInfo();
    preview();
    click('.device-info .cancel-paste');
    expect(board.editing).toBe(false);
    expect(board.cells[0].widget['t0']).toBe('旧版温度');
    preview();
    click('.device-info .confirm-paste');
    expect(board.infoOpen).toBe(false);
    expect(board.editing).toBe(true);
    expect(board.cells[0].widget['t0']).toBe('当前温度');
    expect(localStorage.getItem(key)).toBeNull();
    click('.cancel-layout');
    expect(board.cells[0].widget['t0']).toBe('旧版温度');
    showInfo();
    preview();
    click('.device-info .confirm-paste');
    click('.save-layout');
    expect(localStorage.getItem(key)).toBeTruthy();
    view.componentRef.setInput('record', { ...record });
    view.detectChanges();
    expect(board.cells[0].widget['t0']).toBe('当前温度');
    expect(record.snapshot.layout.data.dashboard[0].t0).toBe('旧版温度');
    showInfo();
    preview();
    data.sessionEpoch++;
    click('.device-info .confirm-paste');
    expect(board.editing).toBe(false);
    expect(root.querySelector('.device-info .paste-source')).toBeNull();
    for (const restricted of [{ ...record, previewOnly: true },
      { ...record, snapshot: { ...record.snapshot, disabled: true } }]) {
      view.componentRef.setInput('record', restricted);
      view.detectChanges();
      showInfo();
      expect(root.querySelector('.device-info .paste-source')).toBeNull();
    }
    expect(send).not.toHaveBeenCalled();
    view.destroy();
  });

  it('keeps a pasted pending canvas local and carries it once to the matching owner and linked device', () => {
    const { page, data, record } = fixture();
    const pending = { sourceCollection: record.sourceCollection, sourceId: 'c'.repeat(24), logicalDeviceId: null,
      snapshot: { displayName: '测试花园', layout: { format: 'none' } } };
    const open = (logicalDeviceId: string | null, editable = true) => {
      Object.assign(page, { record: { ...pending, logicalDeviceId }, editable, devicePage: true, allowBlank: true });
      page.ngOnChanges({ record: {} as any });
      page.infoOpen = true;
    };
    const base = originalDraftKey(pending, data.auth)!;
    const paste = parseOriginalLayoutPaste('{"dashboard":[{"type":"tex","key":"temp","t0":"当前温度","cols":4,"rows":1,"x":0,"y":0}]}');
    open(null);
    expect(page.canPasteFromInfo).toBe(true);
    page.pasteFromInfo(paste);
    page.cancel();
    expect(page.cells).toEqual([]);
    expect(localStorage.getItem(base + ':pending-blank')).toBeNull();
    page.infoOpen = true;
    page.pasteFromInfo(paste);
    page.save();
    open(null);
    expect(page.cells[0]?.widget.key).toBe('temp');
    expect(localStorage.getItem(base)).toBeNull();
    data.auth.uuid = 'different-owner';
    open('lamp');
    expect(page.cells).toEqual([]);
    data.auth.uuid = 'layout-owner';
    open('lamp', false);
    expect(page.cells).toEqual([]);
    expect(localStorage.getItem(base + ':pending-blank')).toBeTruthy();
    open('lamp');
    expect(page.cells[0]?.widget.key).toBe('temp');
    expect(localStorage.getItem(base + ':pending-blank')).toBeNull();
    expect(localStorage.getItem(base + ':blank:lamp')).toBeTruthy();
    page.edit();
    page.cells[0].widget['t0'] = '已接入的温度计';
    page.save();
    expect(page.editing).toBe(false);
    open('replacement');
    expect(page.cells).toEqual([]);
    open('lamp');
    expect(page.cells[0]?.widget.key).toBe('temp');
    expect(page.cells[0]?.widget['t0']).toBe('已接入的温度计');
    expect(pending.snapshot.layout).toEqual({ format: 'none' });
  });

  it('never overlays an older source draft onto a read-only pending canvas with matching widget keys', () => {
    const { page, data, record } = fixture();
    const preview = { ...record, logicalDeviceId: null, previewOnly: true as const, pendingCanvasPreview: true as const,
      snapshot: { ...record.snapshot, disabled: true } };
    const entries = entriesOf(page.original!);
    entries[0].widget['t0'] = '上次原布局';
    storeOriginalDraft(originalDraftKey(preview, data.auth)!, page.original!, entries);
    Object.assign(page, { record: preview, devicePage: true, editable: false });
    page.ngOnChanges({ record: {} as any });
    expect(page.cells[0].widget['t0']).toBe('电源');
    page.edit();
    expect(page.editing).toBe(false);
  });

  it('keeps the pending copy when another page fills the linked canvas during migration', () => {
    const { page, data, record } = fixture();
    const linked = { ...record, snapshot: { displayName: '测试花园', layout: { format: 'none' } } };
    const base = originalDraftKey(linked, data.auth)!;
    const pending = base + ':pending-blank', target = base + ':blank:lamp';
    const blank = { dashboard: [], config: {} };
    const row = (key: string) => [{ index: -1, widget: { type: 'tex', key, x: 0, y: 0, cols: 4, rows: 1, lstyle: 0 } }];
    const source = storeOriginalDraft(pending, blank, row('temp'));
    const other = storeOriginalDraft(target, blank, row('humidity'));
    // Only the initial read sees an empty target. The other tab wins the first write.
    const get = localStorage.getItem.bind(localStorage);
    let first = true;
    const read = vi.spyOn(localStorage, 'getItem').mockImplementation(key => {
      if (key === target && first) { first = false; return null; }
      return get(key);
    });
    try {
      Object.assign(page, { record: linked, devicePage: true, allowBlank: true });
      page.ngOnChanges({ record: {} as any });
    } finally { read.mockRestore(); }
    expect(first).toBe(false);
    expect(localStorage.getItem(target)).toBe(other);
    expect(localStorage.getItem(pending)).toBe(source);
    expect(page.cells[0].widget.key).toBe('humidity');
    page.edit();
    page.cells[0].grid.x = 2;
    page.save();
    expect(page.editing).toBe(false);
    expect(localStorage.getItem(pending)).toBe(source);
  });

  it('does not offer a new canvas on preview, disabled, damaged or incomplete pending imports', () => {
    const { page, record } = fixture();
    const source = { sourceCollection: record.sourceCollection, sourceId: record.sourceId };
    for (const snapshot of [
      { disabled: true }, { issues: [{ code: 'missing', path: 'config.dashboard' }] },
      { issues: [{ code: 'source_unavailable' }] }, { layout: { format: 'none', data: 'invalid' } },
      { layout: { format: 'layouter', data: 'invalid' } },
    ]) {
      Object.assign(page, { record: { ...source, snapshot: { displayName: '温室', ...snapshot } },
        devicePage: true, allowBlank: true });
      page.ngOnChanges({ record: {} as any });
      page.infoOpen = true;
      expect(page.canPasteFromInfo).toBe(false);
    }
    page.record = { ...source, previewOnly: true, snapshot: { displayName: '温室' } };
    page.ngOnChanges({ record: {} as any });
    page.infoOpen = true;
    expect(page.canPasteFromInfo).toBe(false);
  });

  async function mountNativeExample() {
    const mounted = await mountPasteEditor();
    const record = { kind: 'native-device' as const, logicalDeviceId: 'native-lamp',
      snapshot: { displayName: '温室', layout: { format: 'none' as const } } };
    const fields: DeviceUiEndpoint[] = [power, { ...power, id: 5, key: 'private' },
      { ...power, id: 6, key: 'temperature', writable: false, valueType: 'number',
        manifestType: DeviceV2ValueType.Float32, value: 21, unit: '°C' }];
    const update = (changes: Record<string, unknown>) => {
      for (const [name, value] of Object.entries(changes)) mounted.view.componentRef.setInput(name, value);
      mounted.view.detectChanges();
    };
    update({ record, allowBlank: true, generationActive: true, generationScope: 'lamp-v1', liveManifest: true,
      endpoints: fields, hiddenKeys: ['private'], controlEnabled: true, controlScope: 'active' });
    return { ...mounted, record, update, key: originalDraftKey(record, mounted.data.auth)! };
  }

  it('loads real visible controls into a cancellable native example, saving only an explicit edit', async () => {
    const { root, board, send, generate, click, key, record, update, enterEditor } = await mountNativeExample();
    expect(root.querySelector('.use-example')?.textContent).toContain('使用示例');
    click('.use-example');
    expect(board.editing).toBe(true);
    expect(board.hasUnsavedChanges).toBe(true);
    expect(board.cells.map(c => c.widget)).toMatchObject([
      { type: 'btn', mode: 1, key: 'power' }, { type: 'num', key: 'temperature' },
    ]);
    expect(board.cells[1].widget['uni']).toBeUndefined();
    expect(root.querySelector('app-original-ai-studio')).toBeNull();
    board.emit(board.cells[0], true);
    expect(localStorage.getItem(key)).toBeNull();
    click('.cancel-layout');
    expect(board.cells).toEqual([]);
    expect(localStorage.getItem(key)).toBeNull();
    enterEditor();
    click('.use-example');
    board.select(board.cells[0]);
    board.form!['t0'] = '补光';
    board.apply();
    click('.save-layout');
    update({ record: { ...record } });
    expect(board.cells[0].widget).toMatchObject({ key: 'power', t0: '补光' });
    expect(board.customized).toBe(true);
    expect(root.querySelector('.use-example')).toBeNull();
    expect(send).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  });

  it('leaves pending paste, cleared drafts and deliberately saved empty layouts alone', async () => {
    const { root, board, click, key, record, update, enterEditor } = await mountNativeExample();
    enterEditor();
    const input = root.querySelector<HTMLTextAreaElement>('.paste-source')!;
    input.value = '[{"type":"tex","key":"next"}]';
    input.dispatchEvent(new Event('input'));
    update({});
    expect(root.querySelector('.use-example')).toBeNull();
    board.useExample();
    expect(board.cells).toEqual([]);
    expect(input.value).toContain('next');
    click('.cancel-layout');
    click('.use-example');
    click('nav .restore');
    expect(board.cells).toEqual([]);
    expect(root.querySelector('.use-example')).toBeNull();
    click('.save-layout');
    expect(localStorage.getItem(key)).not.toBeNull();
    update({ record: { ...record } });
    board.useExample();
    expect(board.editing).toBe(false);
    expect(board.cells).toEqual([]);
    expect(root.querySelector('.use-example')).toBeNull();
  });

  it('rechecks the active owner, manifest and unambiguous visible bindings before applying a local example', async () => {
    const { board, root, data, update } = await mountNativeExample();
    for (const change of [{ liveManifest: false }, { generationActive: false }, { generationScope: '' },
      { editable: false }, { hiddenKeys: ['power'] }, { endpoints: [power, { ...power }] },
      { endpoints: [{ ...power, role: 'event' }] }]) {
      update({ liveManifest: true, generationActive: true, generationScope: 'lamp-v1', editable: true,
        hiddenKeys: [], endpoints: [power], ...change });
      expect(root.querySelector('.use-example')).toBeNull();
      board.useExample();
      expect(board.editing).toBe(false);
    }
    update({ endpoints: [power] });
    expect(root.querySelector('.use-example')).not.toBeNull();
    data.sessionEpoch++;
    board.useExample();
    expect(board.editing).toBe(false);
  });

  it('opens the actual studio on a linked empty layout and adopts visible capabilities without sending or saving', async () => {
    const data = { auth: { uuid: 'layout-owner', accessToken: 'fixture' }, sessionEpoch: 2 };
    const record = { sourceCollection: 'devices' as const, sourceId: 'b'.repeat(24), logicalDeviceId: 'lamp',
      snapshot: { displayName: 'lamp', layout: { format: 'none' } } };
    const send = vi.fn(), generate = vi.fn();
    await TestBed.configureTestingModule({
      imports: [ImportedLayoutComponent],
      providers: [
        { provide: DataService, useValue: data },
        { provide: DEVICE_CONSOLE_HOST, useValue: null },
        { provide: InterfaceGenerationService, useValue: { generate } },
        { provide: LayouterService, useValue: { send } },
        { provide: NativeService, useValue: { vibrate: vi.fn() } },
      ],
    }).compileComponents();
    const view = TestBed.createComponent(ImportedLayoutComponent);
    const page = view.componentInstance;
    page.control.subscribe(send);
    for (const [name, value] of Object.entries({
      record, devicePage: true, generationActive: true, generationScope: 'lamp-v1', allowBlank: true, liveManifest: true,
      endpoints: [power, { ...power, id: 8, key: 'private' }], hiddenKeys: ['private'],
    })) view.componentRef.setInput(name, value);
    view.detectChanges();
    expect(view.nativeElement.querySelector('.use-example')).toBeNull();
    view.nativeElement.querySelector('.generate-layout').click();
    view.detectChanges();
    const studio: OriginalAiStudioComponent = view.debugElement.query(By.directive(OriginalAiStudioComponent)).componentInstance;
    expect(studio.endpoints).toEqual([power]);
    expect(view.nativeElement.querySelector('.save-layout').disabled).toBe(true);
    const before = studio.entries;
    view.componentRef.setInput('endpoints', [{ ...power, value: true }, { ...power, id: 8, key: 'private' }]);
    view.detectChanges();
    expect(studio.entries).toBe(before);
    expect(studio.values.get('power')).toBe(true);
    expect(studio.values.has('private')).toBe(false);
    studio.adopt();
    expect(page.studio).toBeUndefined();
    expect(page.editing).toBe(true);
    expect(page.cells.map(c => c.widget.key)).toEqual(['power']);
    const baseKey = originalDraftKey(record, data.auth)!;
    expect(localStorage.getItem(baseKey + ':blank:lamp')).toBeNull();
    expect(generate).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    page.save();
    expect(page.customized).toBe(true);
    expect(localStorage.getItem(baseKey)).toBeNull();
    expect(record.snapshot.layout).toEqual({ format: 'none' });
    const reopened = TestBed.runInInjectionContext(() => new ImportedLayoutComponent());
    Object.assign(reopened, { record, devicePage: true, allowBlank: true });
    reopened.ngOnChanges({ record: {} as any });
    expect(reopened.cells[0].widget).toMatchObject({ key: 'power', type: 'btn', mode: 1 });
    expect(reopened.canGenerate).toBe(false);
    reopened.record = { ...record, logicalDeviceId: 'replacement' };
    reopened.ngOnChanges({ record: {} as any });
    expect(reopened.cells).toEqual([]);
    page.record = { ...record, snapshot: { displayName: 'broken', layout: { format: 'layouter', data: 'bad' } } };
    page.ngOnChanges({ record: {} as any });
    expect(page.original).toBeUndefined();
    expect(page.canGenerate).toBe(false);
  });

  it('adopts AI readouts with inherited units but saves subsequent editor overrides literally', () => {
    const { page, create } = fixture();
    const sensor: DeviceUiEndpoint = { ...power, key: 'temperature', valueType: 'number', writable: false,
      manifestType: DeviceV2ValueType.Float32, value: 12, unit: '°C' };
    const proposal = originalAiArrangement([sensor], originalAiTiles([sensor]));
    Object.assign(page, { devicePage: true, generationActive: true, generationScope: 'lamp-v1', endpoints: [sensor] });
    page.edit(); page.openStudio(); page.applyGenerated(page.studio!, proposal);
    expect(proposal[0].widget['uni']).toBe('°C');
    expect(page.cells[0].widget['uni']).toBeUndefined();
    page.save();
    const again = create();
    expect(again.cells[0].widget['uni']).toBeUndefined();
    again.edit();
    again.cells[0].widget['uni'] = '°C';
    again.save();
    expect(create().cells[0].widget['uni']).toBe('°C');
  });

  it('keeps manual edits on studio close, ignores late adoption and restores the saved layout on editor cancel', () => {
    const { page, record, data, create } = fixture();
    const raw = JSON.stringify(record);
    const entries = originalAiArrangement([power], originalAiTiles([power]));
    Object.assign(page, { devicePage: true, generationActive: true, generationScope: 'lamp-v1', endpoints: [power] });
    page.edit();
    page.cells[0].widget['t0'] = '手动修改';
    page.openStudio();
    const previous = page.studio!;
    page.save();
    expect(localStorage.getItem(originalDraftKey(record, data.auth)!)).toBeNull();
    page.closeStudio(previous);
    expect(page.cells[0].widget['t0']).toBe('手动修改');
    page.openStudio();
    page.applyGenerated(previous, entries);
    expect(page.cells.length).toBe(3);
    expect(page.studio).toBeDefined();
    page.endpoints = [{ ...power, value: true }];
    page.ngOnChanges({ endpoints: {} as any });
    expect(page.studio?.endpoints[0].value).toBe(true);
    page.applyGenerated(page.studio!, entries);
    expect(page.cells.length).toBe(1);
    page.cancel();
    expect(page.cells.length).toBe(3);
    expect(page.cells[0].widget['t0']).toBe('电源');
    page.edit();
    page.openStudio();
    page.applyGenerated(page.studio!, entries);
    page.save();
    expect(create().cells.map(c => [c.index, c.widget.key])).toEqual([[-1, 'power']]);
    expect(JSON.stringify(record)).toBe(raw);
  });

  it.each(['manual', 'adopted'])('keeps the %s draft when a new linked layout arrives during AI preview', kind => {
    const { page, record, data } = fixture();
    const entries = originalAiArrangement([power], originalAiTiles([power]));
    Object.assign(page, { devicePage: true, generationActive: true, generationScope: 'lamp-v1', endpoints: [power] });
    page.edit();
    if (kind === 'adopted') {
      page.openStudio();
      page.applyGenerated(page.studio!, entries);
    }
    page.cells[0].widget['t0'] = '保留此修改';
    const draft = page.cells;
    page.openStudio();
    const pending = page.studio!;
    expect(pending).toBeDefined();

    page.layoutConflict = true;
    page.applyGenerated(pending, entries);
    expect(page.cells).toBe(draft);
    page.ngOnChanges({ layoutConflict: {} as any });
    expect(page.studio).toBeUndefined();
    expect(page.canGenerate).toBe(false);
    page.openStudio();
    expect(page.studio).toBeUndefined();
    page.applyGenerated(pending, entries);
    page.save();
    expect(page.editing).toBe(true);
    expect(page.cells).toBe(draft);
    expect(page.cells[0].widget['t0']).toBe('保留此修改');
    expect(localStorage.getItem(originalDraftKey(record, data.auth)!)).toBeNull();

    page.layoutConflict = false;
    page.ngOnChanges({ layoutConflict: {} as any });
    page.openStudio();
    const fresh = page.studio!;
    expect(fresh).toBeDefined();
    page.applyGenerated(pending, entries);
    expect(page.studio).toBe(fresh);
    expect(page.cells).toBe(draft);
    page.applyGenerated(fresh, entries);
    expect(page.cells).not.toBe(draft);
    expect(page.cells.map(c => c.widget.key)).toEqual(['power']);
  });

  it('retires requests on backgrounding, permission, account and device changes, including already adopted edits', () => {
    const { page, data, record } = fixture();
    const entries = originalAiArrangement([power], originalAiTiles([power]));
    Object.assign(page, { devicePage: true, generationActive: true, generationScope: 'lamp-v1', endpoints: [power] });
    page.edit();
    for (const change of [{ generationActive: false }, { generationScope: 'lamp-v2' }, { hiddenKeys: ['power'] },
      { endpoints: [{ ...power, writable: false }] }]) {
      page.openStudio();
      const request = page.studio!;
      expect(request).toBeDefined();
      Object.assign(page, change);
      page.ngOnChanges({ [Object.keys(change)[0]]: {} as any });
      expect(page.studio).toBeUndefined();
      Object.assign(page, { generationActive: true, generationScope: 'lamp-v1', endpoints: [power], hiddenKeys: [] });
      page.applyGenerated(request, entries);
      expect(page.cells.length).toBe(3);
    }
    page.openStudio();
    page.applyGenerated(page.studio!, entries);
    page.editable = false;
    page.ngOnChanges({ editable: {} as any });
    expect(page.editing).toBe(false);
    expect(page.cells.length).toBe(3);
    page.editable = true;
    page.edit();
    page.openStudio();
    const request = page.studio!;
    data.sessionEpoch++;
    page.applyGenerated(request, entries);
    page.save();
    expect(page.cells.length).toBe(3);
    expect(localStorage.getItem(originalDraftKey(record, data.auth)!)).toBeNull();
  });

  it('edits duplicate keys and missing fields without overwriting the source or retaining parameters', () => {
    const { page, record, create, data } = fixture();
    const raw = JSON.stringify(record);
    expect(page.cells.map(c => c.widget.key)).toEqual(['power','power','not-in-manifest']);
    page.edit();
    page.cells[1].grid.x = 4;
    page.select(page.cells[2]);
    page.form!['t0'] = '温度';
    page.apply();
    page.save();
    const reopened = create();
    expect(reopened.cells[2].widget['t0']).toBe('温度');
    expect(reopened.cells[1].grid.x).toBe(4);
    expect(JSON.stringify(record)).toBe(raw);
    const saved = localStorage.getItem(originalDraftKey(record, data.auth)!)!;
    expect(saved).not.toMatch(/private-url|old-command/);
    data.auth.uuid = 'other-owner';
    expect(create().cells[2].widget['t0']).toBe('湿度');
    data.auth.uuid = 'layout-owner';
    record.snapshot.layout.data.dashboard[2].key = 'changed';
    expect(create().cells[2].widget.key).toBe('changed');
  });

  it('keeps a moved caption without masking a newly synced switch, title or background on later saves', () => {
    const { record, create } = fixture();
    const source = record.snapshot.layout.data;
    Object.assign(source.dashboard[0], { mode: 0, t0: '旧按钮' });
    const page = create();
    page.edit();
    page.cells[1].grid.x = 4;
    page.save();

    Object.assign(source.dashboard[0], { mode: 1, t0: '电源' });
    source.config.background.img = 'assets/img/bg/f3.jpg';
    const synced = create();
    synced.endpoints = [power];
    expect(synced.cells[1].grid.x).toBe(4);
    expect(synced.cells[0].widget).toMatchObject({ mode: 1, t0: '电源' });
    expect(synced.field(synced.cells[0].widget)).toBe(power);
    expect(synced.skin.background.img).toBe(source.config.background.img);

    synced.edit();
    synced.select(synced.cells[2]);
    synced.form!['t0'] = '本机湿度';
    synced.apply();
    synced.save();
    source.dashboard[0].t0 = '新电源';
    source.dashboard[2].t0 = '新湿度';
    const reopened = create();
    expect(reopened.cells[0].widget['t0']).toBe('新电源');
    expect(reopened.cells[1].grid.x).toBe(4);
    expect(reopened.cells[2].widget['t0']).toBe('本机湿度');
  });

  it('shows a conflict without dropping a moved widget when another tab first saves a background', async () => {
    const { view, record, root, board, key, click, enterEditor } = await mountPasteEditor();
    enterEditor();
    board.cells[0].grid.x = 2;
    const skin = { ...board.skin, background: { img: 'assets/img/bg/f3.jpg', isFull: true } };
    const other = storeOriginalDraft(key, board.original!, entriesOf(board.original!), skin);
    for (let attempt = 0; attempt < 2; attempt++) {
      click('.save-layout');
      expect(root.querySelector('.save-error[role="alert"]')?.textContent).toContain('其他页面');
      expect(board.editing).toBe(true);
      expect(board.cells[0].grid.x).toBe(2);
      expect(board.skin.background.img).toBe('');
      expect(localStorage.getItem(key)).toBe(other);
    }
    view.componentRef.setInput('record', { ...record });
    view.detectChanges();
    expect(board.skin).toEqual(skin);
    expect(board.cells[0].grid.x).toBe(0);
    view.destroy();
  });

  it.each(['change', 'delete'])('blocks a stale background edit after a second tab performs a %s', action => {
    const { page, create, record, data } = fixture();
    const key = originalDraftKey(record, data.auth)!;
    page.edit(); page.cells[0].widget['t0'] = '第一版'; page.save();
    const stale = create();
    stale.edit();
    stale.skin = { ...stale.skin, background: { img: 'assets/img/bg/2.jpg', isFull: false } };
    if (action === 'delete') localStorage.removeItem(key);
    else {
      page.edit(); page.cells[0].widget['t0'] = '第二版'; page.save();
      expect(page.editing).toBe(false);
    }
    const latest = localStorage.getItem(key);
    stale.save();
    expect(stale.saveError).toContain('其他页面');
    expect(stale.editing).toBe(true);
    expect(stale.skin.background.img).toBe('assets/img/bg/2.jpg');
    expect(stale.cells[0].widget['t0']).toBe('第一版');
    expect(localStorage.getItem(key)).toBe(latest);
    expect(create().cells[0].widget['t0']).toBe(action === 'delete' ? '电源' : '第二版');
  });

  it('protects an unmatched local paste and picture until the owner restores and saves in the same edit', () => {
    const { page, record, data, create } = fixture();
    const key = originalDraftKey(record, data.auth)!;
    const paste = parseOriginalLayoutPaste(encodeOriginalZipson({
      dashboard: [{ type: 'tex', key: 'local', t0: '本机标题' }],
    }));
    const skin = { headerColor: 'transparent', headerStyle: 'light',
      background: { img: 'assets/img/bg/f1.jpg', isFull: true } } as const;
    page.edit();
    page.applyPastedLayout(paste);
    page.openBackground();
    page.finishBackground(skin);
    page.save();
    const saved = localStorage.getItem(key)!;
    expect(create().skin).toEqual(skin);
    record.snapshot.layout.data.dashboard[0].key = 'changed';
    const next = create();
    next.devicePage = true;
    next.openSettings();
    next.openConfig();
    next.configPage!.source = '[]';
    next.updateConfig();
    expect(next.configPage!.error).toContain('恢复原版');
    expect(localStorage.getItem(key)).toBe(saved);
    next.edit();
    next.restore();
    next.cancel();
    next.edit();
    next.save();
    expect(next.saveError).toContain('恢复原版');
    expect(next.editing).toBe(true);
    expect(localStorage.getItem(key)).toBe(saved);
    record.snapshot.layout.data.dashboard[0].key = 'power';
    const recovered = create();
    expect(recovered.cells[0].widget['t0']).toBe('本机标题');
    expect(recovered.skin).toEqual(skin);
    record.snapshot.layout.data.dashboard[0].key = 'changed';
    next.restore();
    expect(localStorage.getItem(key)).toBe(saved);
    next.save();
    expect(next.editing).toBe(false);
    expect(create().cells[0].widget.key).toBe('changed');
    expect(create().customized).toBe(true);
  });

  it('does not reuse a previous baseline after a failed load or write under a different owner', () => {
    const { page, record, data } = fixture();
    const key = originalDraftKey(record, data.auth)!;
    page.edit(); page.cells[0].widget['t0'] = '已保存'; page.save();
    const raw = localStorage.getItem(key);
    const get = localStorage.getItem.bind(localStorage);
    const read = vi.spyOn(localStorage, 'getItem').mockImplementation(name => {
      if (name === key) throw new Error('denied');
      return get(name);
    });
    try { page.ngOnChanges({ record: {} as any }); } finally { read.mockRestore(); }
    page.edit();
    page.cells[0].widget['t0'] = '未保存';
    page.save();
    expect(page.saveError).toContain('未能读取');
    expect(page.editing).toBe(true);
    expect(page.cells[0].widget['t0']).toBe('未保存');
    expect(localStorage.getItem(key)).toBe(raw);
    page.ngOnChanges({ record: {} as any });
    page.edit();
    data.auth.uuid = 'other-owner';
    const otherKey = originalDraftKey(record, data.auth)!;
    page.save();
    expect(page.saveError).toContain('账号');
    expect(localStorage.getItem(otherKey)).toBeNull();
    page.ngOnChanges({ record: {} as any });
    page.edit(); page.cells[0].widget['t0'] = '另一位用户'; page.save();
    expect(page.editing).toBe(false);
    expect(localStorage.getItem(otherKey)).toBeTruthy();
    expect(localStorage.getItem(key)).toBe(raw);
  });

  it('keeps the draft open on storage errors and rejects a stale owner', () => {
    const { page, data } = fixture();
    page.edit();
    const save = vi.fn(() => { throw new Error('quota'); });
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: save });
    try {
      page.save();
      expect(page.status).toContain('未能保存');
      expect(page.editing).toBe(true);
      data.sessionEpoch++;
      page.save();
      expect(save).toHaveBeenCalledTimes(1);
      expect(page.status).toContain('账号');
    } finally { vi.unstubAllGlobals(); }
  });

  it('adds, styles, cancels, removes and restores with no device manifest', () => {
    const { page, create } = fixture();
    page.edit();
    page.add('btn');
    page.setStyle(page.form!, 3);
    expect(page.form).toMatchObject({ cols: 2, rows: 1 });
    page.apply();
    expect(page.cells.length).toBe(4);
    page.cancel();
    expect(page.cells.length).toBe(3);
    page.edit();
    page.select(page.cells[0]); page.remove(); page.save();
    expect(create().cells.length).toBe(2);
    page.edit(); page.restore(); page.save();
    expect(create().cells.length).toBe(3);
  });

  it('ignores the synthetic click following drag, while a fresh tap opens the editor', () => {
    const { page } = fixture();
    page.edit();
    page.beginPress({clientX: 8, clientY: 10} as PointerEvent);
    page.select(page.cells[0], new MouseEvent('click', { detail: 1, clientX: 108, clientY: 10 }));
    expect(page.form).toBeUndefined();
    page.beginPress({clientX: 108, clientY: 10} as PointerEvent);
    page.select(page.cells[0], new MouseEvent('click', { detail: 1, clientX: 109, clientY: 10 }));
    expect(page.form!.key).toBe('power');
  });

  it('allows only exact current compatible endpoints and never emits while editing or offline', () => {
    const { page } = fixture();
    page.controlScope = 'session';
    const send = vi.fn();
    page.control.subscribe(send);
    page.endpoints = [power];
    const old = page.cells[0];
    page.emit(old, true);
    page.controlEnabled = true;
    page.emit(page.cells[1], true);
    page.emit(old, 'on');
    page.pending = new Set(['power']);
    page.emit(old, true);
    page.pending = new Set();
    page.hiddenKeys = ['power'];
    page.emit(old, true);
    page.hiddenKeys = [];
    expect(send).not.toHaveBeenCalled();
    page.emit(old, true);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ field: power, value: true, scope: 'session' }));
    page.edit(); page.emit(page.cells[0], true);
    page.cancel(); page.emit(old, true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(originalField(old.widget, [power, power])).toBeUndefined();
    expect(originalField(old.widget, [{ ...power, key: 'Power' }])).toBeUndefined();
  });

  it('checks numerical legacy input against current integer type, bounds and step', () => {
    const { page } = fixture();
    const numeric = { ...page.cells[0].widget, type: 'inp', inputMode: 'number' };
    const field: DeviceUiEndpoint = { ...power, valueType: 'integer', manifestType: DeviceV2ValueType.SignedInteger,
      minimum: 0, maximum: 40, step: 2, value: 2 };
    expect(acceptsOriginalCommand(numeric, field, 4)).toBe(true);
    for (const value of [3, -1, 42, '4', NaN]) expect(acceptsOriginalCommand(numeric, field, value)).toBe(false);
    expect(acceptsOriginalCommand(numeric, { ...field, writable: false }, 4)).toBe(false);
  });
});
