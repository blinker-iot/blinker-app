import type { ActivatedRoute } from '@angular/router';
import { Subject } from 'rxjs';
import type { DeviceUiSnapshot } from '../../../core/device-v2/device-ui.port';
import { gridsOverlap } from '../../../core/device-v2/panel-document';
import type { PageLayout } from '../../../core/device-v2/page-layout';
import type { BlinkerDevice } from '../../../core/model/device.model';
import { DeviceComponentsPage } from './device-components.page';

describe('UI4 existing component settings persistence boundary', () => {
  function setup() {
    const layout: PageLayout = { schemaVersion: 1, columns: 8, revision: 7,
      manifestFingerprint: 'ab'.repeat(32), style: 'dark', widgets: [
        { widgetId: 'second', type: 'value', variant: 'number', endpointKey: 'voltage', title: '电压',
          grid: { x: 4, y: 4, width: 2, height: 2 }, options: { decimals: 0, showDelta: false } },
        { widgetId: 'first', type: 'value', variant: 'number', endpointKey: 'temperature', title: '温度',
          grid: { x: 2, y: 4, width: 2, height: 2 }, options: { scale: 0.1 } },
      ] };
    const data = { auth: { uuid: 'test-account' }, sessionEpoch: 1 };
    const saveCandidate = vi.fn().mockImplementation(async (_id, candidate) => ({ layout: candidate, revision: 8 }));
    const page = new DeviceComponentsPage(
      { snapshot: { paramMap: { get: () => 'test-device' } } } as unknown as ActivatedRoute,
      data as never, {} as never, { saveCandidate } as never, {} as never,
      { markForCheck: vi.fn() } as never, {} as never,
    );
    page.device = { config: { mode: 'bbp2' }, subject: new Subject() } as BlinkerDevice;
    page.layout = layout;
    page.snapshot = { manifestAccepted: true, endpoints: [] } as unknown as DeviceUiSnapshot;
    page.editing = { widget: structuredClone(layout.widgets[1]), layout, revision: 7 };
    return { page, layout, saveCandidate };
  }

  it('shows the matching saved name beside the component without making it a panel title', () => {
    const { page, layout, saveCandidate } = setup();
    const metadata = { logicalDeviceId: 'test-device', revision: 4, name: '设备', capabilities: [
      { key: 'temperature', kind: 0, type: 2, displayName: '卧室温度' },
      { key: 'voltage', kind: 0, type: 0, displayName: '失效的开关' },
      { key: 'unlisted', kind: 1, type: 0, displayName: '未显示功能' },
    ] };
    page.snapshot = { manifestAccepted: true, manifestFingerprint: layout.manifestFingerprint,
      endpoints: ['temperature', 'voltage'].map((key, i) => ({ id: i + 1, key, role: 'property',
        valueType: 'number', manifestKind: 0, manifestType: 2, readable: true, writable: false })) } as unknown as DeviceUiSnapshot;
    Object.assign(page.device!, { displayMetadata: metadata });
    page.aliases = structuredClone(metadata);
    delete layout.widgets[1].title;
    delete page.editing!.widget.title;
    const row = page.rows.find(entry => entry.key === 'temperature')!;
    expect(row.title).toBe('卧室温度');
    expect(row.alias).toBe(page.aliases.capabilities[0]);
    expect(page.rows.find(entry => entry.key === 'voltage')?.alias).toBeUndefined();
    expect(page.otherAliases(page.rows).map(item => item.key)).toEqual(['voltage', 'unlisted']);
    row.alias!.displayName = '未保存';
    expect(page.previewCards[0].widget.title).toBe('卧室温度');
    expect(page.editing!.widget.title).toBeUndefined();
    expect(layout.widgets[1].title).toBeUndefined();
    page.editing!.widget.title = '专用标题';
    expect(page.previewCards[0].widget.title).toBe('专用标题');
    expect(metadata.capabilities[0].displayName).toBe('卧室温度');
    expect(saveCandidate).not.toHaveBeenCalled();
  });

  it('distinguishes power and switch only in the settings list, keeping unique titles unchanged', () => {
    const { page, layout } = setup();
    page.snapshot = { manifestAccepted: true, manifestFingerprint: layout.manifestFingerprint,
      endpoints: ['power', 'switch', 'temperature'].map((key, i) => ({ id: i + 1, key, role: 'property',
        valueType: i < 2 ? 'boolean' : 'number', manifestKind: 0, manifestType: i < 2 ? 0 : 2,
        readable: true, writable: i < 2 })) } as unknown as DeviceUiSnapshot;
    expect(page.rows.map(row => row.title)).toEqual(['电源开关（power）', '电源开关（switch）', '温度']);
    expect(page.extraCandidates.map(row => row.label)).toEqual(['电源开关', '电源开关', '温度']);
  });

  it('resolves duplicate saved names again after a panel title changes without editing the preview or aliases', () => {
    const { page, layout, saveCandidate } = setup();
    const metadata = { logicalDeviceId: 'test-device', revision: 4, name: '设备',
      capabilities: ['voltage', 'temperature'].map(key => ({ key, kind: 0, type: 2, displayName: '传感器' })) };
    page.snapshot = { manifestAccepted: true, manifestFingerprint: layout.manifestFingerprint,
      endpoints: metadata.capabilities.map(({ key }, i) => ({ id: i + 1, key, role: 'property',
        valueType: 'number', manifestKind: 0, manifestType: 2, readable: true, writable: false })) } as unknown as DeviceUiSnapshot;
    Object.assign(page.device!, { displayMetadata: metadata });
    page.aliases = structuredClone(metadata);
    for (const widget of layout.widgets) delete widget.title;
    delete page.editing!.widget.title;
    const before = structuredClone(layout);
    const rows = page.rows;
    expect(rows.map(row => row.title)).toEqual(['传感器（voltage）', '传感器（temperature）']);
    expect(rows[0].alias).toBe(page.aliases.capabilities[0]);
    expect(page.previewCards[0].widget.title).toBe('传感器');
    expect(layout).toEqual(before);
    expect(page.aliases).toEqual(metadata);
    layout.widgets[0].title = '配电箱电压';
    expect(page.rows.map(row => row.title)).toEqual(['配电箱电压', '传感器']);
    expect(saveCandidate).not.toHaveBeenCalled();
  });

  it('preserves the name draft and rejects writes after owner access is lost', async () => {
    const { page } = setup();
    const save = vi.fn();
    Object.assign(page, { management: { saveDisplayMetadataV2: save } });
    page.aliases = { logicalDeviceId: 'test-device', revision: 3, name: '设备',
      capabilities: [{ key: 'temperature', kind: 0, type: 2, displayName: '保留草稿' }] };
    page.device!.config.isShared = true;
    await page.saveAliases();
    expect(save).not.toHaveBeenCalled();
    expect(page.aliases.capabilities[0].displayName).toBe('保留草稿');
  });

  it('publishes aliases only after versioned server save and retains draft on rejection', async () => {
    const { page } = setup();
    const candidate = { logicalDeviceId: 'test-device', revision: 3, name: '设备', capabilities: [{ key: 'temperature', kind: 0, type: 2, displayName: '室温' }] };
    const save = vi.fn().mockRejectedValue(new Error('conflict'));
    const update = vi.fn();
    Object.assign(page, {
      management: { getDisplayMetadataV2: async () => structuredClone(candidate), saveDisplayMetadataV2: save },
      data: { auth: { uuid: 'test-account' }, sessionEpoch: 1, getDevice: () => page.device, updateDeviceV2DisplayMetadata: update },
    });
    page.loading = false;
    page.snapshot!.manifestFingerprint = 'ab'.repeat(32);
    await page.loadAliases();
    update.mockClear();
    await page.saveAliases();
    expect(save).toHaveBeenCalledWith(candidate);
    expect(update).not.toHaveBeenCalled();
    expect(page.aliases?.revision).toBe(3);
    save.mockResolvedValue({ ...candidate, revision: 4 });
    // A lost receipt must not turn the same draft into a second PUT.
    await page.saveAliases();
    expect(save).toHaveBeenCalledTimes(1);
    expect(page.aliasNeedsReload).toBe(true);
    await page.loadAliases();
    expect(page.aliasNeedsReload).toBe(false);
    update.mockClear();
    await page.saveAliases();
    expect(save).toHaveBeenCalledTimes(2);
    expect(update).toHaveBeenCalledWith({ ...candidate, revision: 4 });
    expect(page.aliases?.revision).toBe(4);
  });

  it('rejects cached or invalidated capability snapshots before saving', async () => {
    for (const state of [{ fromCache: true }, { accessInvalidated: true }]) {
      const { page, saveCandidate } = setup();
      page.snapshot = { ...page.snapshot!, ...state };
      await page.saveStyle();
      expect(saveCandidate).not.toHaveBeenCalled();
      expect(page.writable).toBe(false);
    }
  });

  it('rejects invalid raw input before any save of the previous valid widget', async () => {
    const { page, saveCandidate } = setup();
    const editing = page.editing;
    page.setStyleInvalid(true);
    await page.saveStyle();
    expect(saveCandidate).not.toHaveBeenCalled();
    expect(page.editing).toBe(editing);
    expect(page.saving).toBe(false);
    page.setStyleInvalid(false);
    await page.saveStyle();
    expect(saveCandidate).toHaveBeenCalledOnce();
  });

  it('saves a title change without repacking saved positions, order, options or bindings', async () => {
    const { page, layout, saveCandidate } = setup();
    const original = structuredClone(layout);
    page.updateStyleWidget({ ...page.editing!.widget, title: '新的设备标题' });
    await page.saveStyle();
    expect(saveCandidate).toHaveBeenCalledWith('test-device', {
      ...original, widgets: [original.widgets[0], { ...original.widgets[1], title: '新的设备标题' }],
    }, [], 7);
    expect(layout).toEqual(original);
    expect(page.editing).toBeUndefined();
  });

  it('places only an explicitly enlarged widget and leaves every other item unchanged', async () => {
    const { page, layout, saveCandidate } = setup();
    const original = structuredClone(layout);
    page.updateStyleWidget({ ...page.editing!.widget,
      grid: { ...page.editing!.widget.grid, width: 4 } });
    await page.saveStyle();
    const candidate: PageLayout = saveCandidate.mock.calls[0][1];
    expect(candidate.widgets.map(item => item.widgetId)).toEqual(['second', 'first']);
    expect(candidate.widgets[0]).toEqual(original.widgets[0]);
    expect(candidate.widgets[1].endpointKey).toBe(original.widgets[1].endpointKey);
    expect(candidate.widgets[1].grid.width).toBe(4);
    expect(gridsOverlap(candidate.widgets[0].grid, candidate.widgets[1].grid)).toBe(false);
    expect(layout).toEqual(original);
  });

  it('keeps the property draft and stored layout after failure, then clears the error on retry', async () => {
    const { page, layout, saveCandidate } = setup();
    page.updateStyleWidget({ ...page.editing!.widget, title: '失败仍保留' });
    const draft = structuredClone(page.editing);
    saveCandidate.mockRejectedValueOnce(new Error('private failure'));
    await page.saveStyle();
    expect(page.editing).toEqual(draft);
    expect(page.layout).toBe(layout);
    expect(page.error).toBe('样式保存失败，请重试。');
    await page.saveStyle();
    expect(page.error).toBe('');
    expect(page.editing).toBeUndefined();
  });

  it('blocks repeated saves and property changes while the original save is pending', async () => {
    const { page, saveCandidate } = setup();
    let finish!: (value: unknown) => void;
    saveCandidate.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const draft = page.editing!.widget;
    const pending = page.saveStyle();
    page.updateStyleWidget({ ...draft, title: '不能替换提交中的草稿' });
    page.setStyleInvalid(true);
    await page.saveStyle();
    expect(page.editing!.widget).toBe(draft);
    expect(page.editing!.invalid).toBeUndefined();
    expect(saveCandidate).toHaveBeenCalledOnce();
    finish({ layout: page.editing!.layout, revision: 8 });
    await pending;
    expect(page.saving).toBe(false);
  });
});
