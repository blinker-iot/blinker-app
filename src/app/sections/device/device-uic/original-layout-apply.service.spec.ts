import { BehaviorSubject, Subject } from 'rxjs';
import type { DeviceUiEndpoint } from '../../../core/device-v2/device-ui.port';
import type { BlinkerDevice } from '../../../core/model/device.model';
import type { LegacyImportRecord } from '../../../core/model/legacy-import.model';
import type { DataService } from '../../../core/services/data.service';
import { LegacyDeviceThemeService } from '../../../core/services/legacy-device-theme.service';
import type { LegacyImportService } from '../../../core/services/legacy-import.service';
import { originalSkin, readOriginalDocument } from '../../../device/imported-layout/imported-document';
import { originalDraftKey, restoreOriginalDraft, restoreOriginalSkin, storeOriginalDraft,
  type DraftEntry, type NativeOriginalContext } from '../../../device/imported-layout/original-draft';
import { OriginalLayoutApplyService } from './original-layout-apply.service';
import { markOriginalEditing } from './original-layout-editing';

describe('OriginalLayoutApplyService', () => {
  const id = 'device-a';
  const native: NativeOriginalContext = { kind: 'native-device', logicalDeviceId: id, snapshot: { displayName: 'Lamp' } };
  const linked: LegacyImportRecord = { sourceCollection: 'devices', sourceId: 'a'.repeat(24),
    logicalDeviceId: id, snapshot: { displayName: 'Lamp' } };
  const entries: DraftEntry[] = [{ index: -1, widget: { type: 'btn', mode: 1, key: 'power', t0: '灯',
    x: 0, y: 0, cols: 2, rows: 2, lstyle: 0 } }];
  const fields: DeviceUiEndpoint[] = [{ id: 1, key: 'power', role: 'property', valueType: 'boolean',
    readable: true, writable: true, notifies: true, value: true }];
  const empty = { dashboard: [], config: {} };
  function setup(rows: LegacyImportRecord[] = []) {
    const device: BlinkerDevice = { id, deviceName: id, config: { mode: 'bbp2', broker: 'test', customName: 'Lamp' },
      data: {}, storage: {}, subject: new Subject() };
    const data = { auth: { uuid: 'owner', accessToken: 'fixture' }, isAuthCommitted: true, sessionEpoch: 2,
      device: { dict: { [id]: device }, list: [id] } };
    const records = new BehaviorSubject(rows);
    const imports = { records, load: vi.fn(async () => records.value), detail: vi.fn(async (record: LegacyImportRecord) => record) };
    const themes = new LegacyDeviceThemeService(data as unknown as DataService);
    const service = new OriginalLayoutApplyService(data as unknown as DataService, imports as unknown as LegacyImportService, themes);
    return { device, data, imports, themes, service };
  }
  afterEach(() => { markOriginalEditing(native); localStorage.clear(); vi.restoreAllMocks(); });

  it('uses the native editor key, writes only after confirmation and does not alter the modern config', async () => {
    const { service, device, data, themes } = setup();
    const key = originalDraftKey(native, data.auth)!;
    const config = JSON.stringify(device.config);
    const apply = await service.prepare(device);
    expect(apply?.replacing).toBe(false);
    expect(localStorage.getItem(key)).toBeNull();
    expect(themes.readNative(id)).toBe('modern');
    expect(apply!.confirm(entries, fields)).toBe(true);
    expect(apply!.confirm(entries, fields)).toBe(false);
    expect(themes.readNative(id)).toBe('legacy');
    expect(restoreOriginalDraft(localStorage.getItem(key)!, empty)?.[0].widget.key).toBe('power');
    expect(localStorage.getItem(key + ':blank:' + id)).toBeNull();
    expect(JSON.stringify(device.config)).toBe(config);
  });

  it('uses a separate blank imported board, and preserves the original and native keys', async () => {
    const { service, device, data, themes } = setup([linked]);
    const key = originalDraftKey(linked, data.auth)!;
    localStorage.setItem(key, 'previous-import');
    themes.save(linked, 'modern');
    expect((await service.prepare(device))!.confirm(entries, fields)).toBe(true);
    expect(localStorage.getItem(key)).toBe('previous-import');
    expect(localStorage.getItem(originalDraftKey(native, data.auth)!)).toBeNull();
    expect(restoreOriginalDraft(localStorage.getItem(key + ':blank:' + id)!, empty)).toHaveLength(1);
    expect(themes.read(linked)).toBe('legacy');
  });

  it('retains the linked background and refuses a changed draft or an active editor', async () => {
    const layout = { format: 'layouter', data: { dashboard: [{ type: 'tex', key: 'text', t0: '原组件' }] } };
    const record = { ...linked, snapshot: { ...linked.snapshot, layout } };
    const { service, device, data } = setup([record]);
    const doc = readOriginalDocument(layout)!;
    const key = originalDraftKey(linked, data.auth)!;
    const skin = { ...originalSkin(doc), background: { img: 'assets/img/bg/2.jpg', isFull: true } };
    storeOriginalDraft(key, doc, [], skin);
    const apply = await service.prepare(device);
    expect(apply?.replacing).toBe(true);
    expect(apply!.confirm(entries, fields)).toBe(true);
    expect(restoreOriginalSkin(localStorage.getItem(key)!, doc)).toEqual(skin);
    const stale = await service.prepare(device);
    localStorage.setItem(key, 'changed-elsewhere');
    expect(stale!.confirm(entries, fields)).toBe(false);
    const pending = await service.prepare(device);
    markOriginalEditing(native, id);
    expect(pending!.confirm(entries, fields)).toBe(false);
    expect(await service.prepare(device)).toBeUndefined();
    expect(localStorage.getItem(key)).toBe('changed-elsewhere');
  });

  it('does not write on a session change, ambiguous link, stale inventory, incompatible capability or shared device', async () => {
    const { service, device, data, imports } = setup();
    const request = await service.prepare(device);
    data.sessionEpoch++;
    expect(request!.confirm(entries, fields)).toBe(false);
    const stale = await service.prepare(device);
    imports.records.next([linked, { ...linked, sourceCollection: 'diy_devices' }]);
    expect(stale!.confirm(entries, fields)).toBe(false);
    expect(await service.prepare(device)).toBeUndefined();
    imports.records.next([]);
    expect((await service.prepare(device))!.confirm(entries, [])).toBe(false);
    device.config.isShared = true;
    expect(await service.prepare(device)).toBeUndefined();
    expect(localStorage.getItem(originalDraftKey(native, data.auth)!)).toBeNull();
  });

  it.each([true, false])('switches only the modern preference without rewriting the old draft (linked %s)', async migrated => {
    const { service, device, data, themes } = setup(migrated ? [linked] : []);
    const key = migrated ? originalDraftKey(linked, data.auth) + ':blank:' + id : originalDraftKey(native, data.auth)!;
    const read = () => migrated ? themes.read(linked) : themes.readNative(id);
    expect((await service.prepare(device))!.confirm(entries, fields)).toBe(true);
    const original = localStorage.getItem(key);
    expect(read()).toBe('legacy');
    expect(await service.selectModern(device, () => false)).toBe(false);
    expect(read()).toBe('legacy');
    expect(await service.selectModern(device, () => true)).toBe(true);
    expect(read()).toBe('modern');
    expect(localStorage.getItem(key)).toBe(original);
  });

  it('does not switch the preference when an account changes while resolving the device', async () => {
    const { service, device, data, themes } = setup();
    themes.saveNative(id, 'legacy');
    const pending = service.selectModern(device, () => true);
    data.sessionEpoch++;
    expect(await pending).toBe(false);
    expect(themes.readNative(id)).toBe('legacy');
  });

  it('restores a prior board when theme persistence fails', async () => {
    const { service, device, data, themes } = setup();
    const key = originalDraftKey(native, data.auth)!;
    storeOriginalDraft(key, empty, [], originalSkin(empty));
    const previous = localStorage.getItem(key);
    vi.spyOn(themes, 'saveNative').mockReturnValue(false);
    expect((await service.prepare(device))!.confirm(entries, fields)).toBe(false);
    expect(localStorage.getItem(key)).toBe(previous);
  });
});
