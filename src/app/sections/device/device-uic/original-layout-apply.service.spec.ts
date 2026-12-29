import { BehaviorSubject, Subject } from 'rxjs';
import type { DeviceUiEndpoint } from '../../../core/device-v2/device-ui.port';
import type { BlinkerDevice } from '../../../core/model/device.model';
import type { LegacyImportRecord } from '../../../core/model/legacy-import.model';
import type { DataService } from '../../../core/services/data.service';
import { LegacyDeviceThemeService } from '../../../core/services/legacy-device-theme.service';
import { ThemeLinkService } from '../../../core/services/theme-link';
import { homeCardStyle, saveHomeCardStyle } from '../../../core/services/home-card-style';
import type { LegacyImportService } from '../../../core/services/legacy-import.service';
import { originalSkin, readOriginalDocument } from '../../../device/imported-layout/imported-document';
import { originalAiArrangement, originalAiTiles } from '../../../device/imported-layout/original-ai-layout';
import { originalDraftKey, restoreOriginalDraft, restoreOriginalSkin, storeOriginalDraft,
  type DraftEntry, type NativeOriginalContext } from '../../../device/imported-layout/original-draft';
import { OriginalLayoutApplyService, OriginalLayoutDraftError, readTemplateLayout } from './original-layout-apply.service';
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

  const template = '{¨config¨{¨background¨{¨img¨¨assets/img/bg/1.jpg¨}}¨dashboard¨|{¨type¨¨tex¨¨t0¨¨温度¨}{¨type¨¨num¨¨key¨¨temp¨¨val¨Ê}÷}';
  function templateTarget() {
    const f = setup();
    const data = Object.assign(f.data, { deviceLoadError: { value: null as unknown } });
    Object.assign(f.device, { cloudEnabled: true, tenantId: 'owner-tenant' });
    Object.assign(f.device.config, { disabled: false, isShared: false, canEditConsole: true });
    const record = { logicalDeviceId: id, revision: 0, layout: null, defaultMode: 'normal', availableModes: ['normal'],
      capabilities: { canEditConsole: true, canRead: true }, uiConfig: {} };
    const consoles = { get: vi.fn(async () => record) };
    const service = new OriginalLayoutApplyService(data as any, f.imports as any, f.themes, consoles as any);
    return { ...f, data, record, consoles, service, key: originalDraftKey(native, data.auth)! };
  }

  it('loads the public template on an empty board, checks permission twice and keeps no old readings', async () => {
    const { service, device, consoles, themes, key } = templateTarget();
    const plan = await service.prepareTemplate(device, template, () => true);
    expect(plan?.replacing).toBe(false);
    expect(localStorage.getItem(key)).toBeNull();
    expect(themes.readNative(id)).toBe('modern');
    const [first, second] = await Promise.all([plan!.confirm(), plan!.confirm()]);
    expect([first, second]).toEqual([true, false]);
    expect(consoles.get.mock.calls).toEqual([[id], [id]]);
    const saved = localStorage.getItem(key)!;
    const layout = restoreOriginalDraft(saved, empty)!;
    expect(layout.map(row => row.widget.type)).toEqual(['tex', 'num']);
    expect(layout[0].widget['t0']).toBe('温度');
    expect(layout[1].widget['val']).toBeUndefined();
    expect(restoreOriginalSkin(saved, empty)?.background.img).toBe('assets/img/bg/1.jpg');
    expect(themes.readNative(id)).toBe('legacy');
  });

  it.each(['epoch', 'lost-role', 'lost-edit', 'expired', 'preview', 'stale', 'custom', 'shared', 'revision',
    'editing', 'draft', 'cancel', 'mode-save', 'wrong-id', 'debug'] as const)('protects existing 2.0 board on %s', async change => {
    const f = templateTarget();
    const previous = storeOriginalDraft(f.key, empty, entries, originalSkin(empty))!;
    let active = true;
    const plan = await f.service.prepareTemplate(f.device, template, () => active);
    expect(plan?.replacing).toBe(true);
    if (change === 'epoch') f.data.sessionEpoch++;
    if (change === 'lost-role') f.record.capabilities.canEditConsole = false;
    if (change === 'lost-edit') f.device.config.canEditConsole = false;
    if (change === 'expired') f.device.config.disabled = true;
    if (change === 'preview') f.device.config.isPreview = true;
    if (change === 'stale') f.data.deviceLoadError.value = new Error();
    if (change === 'custom') f.record.defaultMode = 'custom';
    if (change === 'debug') f.device.config.component = 'TestDashboard';
    if (change === 'shared') f.device.config.isShared = true;
    if (change === 'revision') f.record.revision++;
    if (change === 'wrong-id') f.record.logicalDeviceId = 'another';
    if (change === 'editing') markOriginalEditing(native, id);
    if (change === 'draft') localStorage.setItem(f.key, 'changed-elsewhere');
    if (change === 'cancel') active = false;
    if (change === 'mode-save') vi.spyOn(f.themes, 'saveNative').mockReturnValue(false);
    expect(await plan!.confirm()).toBe(false);
    expect(localStorage.getItem(f.key)).toBe(change === 'draft' ? 'changed-elsewhere' : previous);
    expect(f.themes.readNative(id)).toBe('modern');
  });

  it.each(['absent', 'modern', 'linked', 'replaced', 'deleted'] as const)(
    'rolls back only its own template theme after a failed read-back (%s)', async scenario => {
      const f = templateTarget();
      const board = storeOriginalDraft(f.key, empty, entries, originalSkin(empty))!;
      const linkedMode = scenario === 'linked' || scenario === 'replaced';
      const home = homeCardStyle();
      try {
        if (linkedMode) {
          const link = new ThemeLinkService(f.data as unknown as DataService, { get: () => ({ theme: 'light' }) } as never);
          expect(link.selectDevice('natural')).toBe(true);
          expect(f.themes.saveNative('other', 'legacy')).toBe(true);
        } else if (scenario !== 'absent') {
          expect(f.themes.saveNative(id, 'modern')).toBe(true);
        }
        const plan = await f.service.prepareTemplate(f.device, template, () => true);
        const prefix = linkedMode ? 'blinker:theme-link:1:' : 'blinker:native-device-theme:1:';
        const read = localStorage.getItem.bind(localStorage);
        const write = localStorage.setItem.bind(localStorage);
        let themeKey = '', failed = false;
        let previous: string | null = null;
        vi.spyOn(localStorage, 'setItem').mockImplementation((name, value) => {
          if (!themeKey && name.startsWith(prefix)) {
            themeKey = name;
            previous = read(name);
          }
          write(name, value);
        });
        vi.spyOn(localStorage, 'getItem').mockImplementation(name => {
          if (!failed && name === themeKey) {
            failed = true;
            if (scenario === 'replaced') write(name, 'dark');
            if (scenario === 'deleted') localStorage.removeItem(name);
            throw new DOMException('Theme read unavailable', 'SecurityError');
          }
          return read(name);
        });
        expect(await plan!.confirm()).toBe(false);
        expect(failed).toBe(true);
        expect(read(f.key)).toBe(board);
        expect(read(themeKey)).toBe(scenario === 'replaced' ? 'dark' : scenario === 'deleted' ? null : previous);
        expect(f.themes.readNative(id)).toBe('modern');
        if (scenario === 'linked') expect(f.themes.readNative('other')).toBe('legacy');
      } finally { saveHomeCardStyle(home); }
    });

  it.each(['once', 'persistent', 'replace', 'delete', 'mismatch', 'theme-change', 'closed',
    'imported', 'import-unreadable', 'linked'] as const)(
    'verifies a template after a final board read fault without replaying a write (%s)', async scenario => {
      const f = templateTarget();
      const imported = scenario === 'imported' || scenario === 'import-unreadable';
      if (imported) f.imports.records.next([linked]);
      const base = originalDraftKey(linked, f.data.auth)!;
      const key = imported ? base + ':blank:' + id : f.key;
      const pending = imported ? storeOriginalDraft(base + ':pending-blank', empty, entries, originalSkin(empty)) : null;
      const home = homeCardStyle();
      try {
        if (scenario === 'linked') {
          const link = new ThemeLinkService(f.data as unknown as DataService, { get: () => ({ theme: 'light' }) } as never);
          expect(link.selectDevice('natural')).toBe(true);
        }
        let active = true;
        const plan = await f.service.prepareTemplate(f.device, template, () => active);
        const read = localStorage.getItem.bind(localStorage);
        const write = localStorage.setItem.bind(localStorage);
        const themePrefix = scenario === 'linked' ? 'blinker:theme-link:1:'
          : imported ? 'blinker:legacy-theme:1:' : 'blinker:native-device-theme:1:';
        let written = '', themeKey = '', finalReads = 0, boardWrites = 0, themeWrites = 0;
        vi.spyOn(localStorage, 'setItem').mockImplementation((name, value) => {
          write(name, value);
          if (name === key) { written = value; boardWrites++; }
          if (name.startsWith(themePrefix)) { themeKey = name; themeWrites++; }
        });
        vi.spyOn(localStorage, 'getItem').mockImplementation(name => {
          if (themeKey && name === key) {
            finalReads++;
            if (finalReads === 1) {
              if (scenario === 'replace' || scenario === 'mismatch') write(key, 'another-board');
              if (scenario === 'delete') localStorage.removeItem(key);
              if (scenario === 'theme-change') write(themeKey, 'modern');
              if (scenario === 'closed') active = false;
              if (scenario === 'mismatch') return read(key);
              throw new DOMException('Final read failed', 'SecurityError');
            }
            if (scenario === 'persistent') throw new DOMException('Still unavailable', 'SecurityError');
          }
          if (scenario === 'import-unreadable' && finalReads && name === themeKey) {
            throw new DOMException('Theme unavailable', 'SecurityError');
          }
          return read(name);
        });
        const saved = scenario === 'once' || scenario === 'linked' || scenario === 'imported';
        expect(await plan!.confirm()).toBe(saved);
        expect(finalReads).toBe(scenario === 'mismatch' ? 1 : 2);
        expect(await plan!.confirm()).toBe(false);
        expect([boardWrites, themeWrites]).toEqual([1, 1]);
        expect(read(key)).toBe(scenario === 'replace' || scenario === 'mismatch' ? 'another-board'
          : scenario === 'delete' ? null : written);
        if (scenario === 'theme-change') expect(read(themeKey)).toBe('modern');
        if (imported) expect(read(base + ':pending-blank')).toBe(saved ? null : pending);
        if (saved) {
          expect(imported ? f.themes.read(linked) : f.themes.readNative(id)).toBe('legacy');
          expect(restoreOriginalDraft(read(key)!, empty)?.map(item => item.widget.type)).toEqual(['tex', 'num']);
        }
      } finally { saveHomeCardStyle(home); }
    });

  it('rejects embedded credentials even in unused metadata before handing the layout to the guide or clipboard', () => {
    expect(() => readTemplateLayout('{"dashboard":[{"type":"tex","meta":{"authKey":"fixture"}}]}')).toThrow();
    expect(() => readTemplateLayout('{"dashboard":[]}')).toThrow();
  });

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

  it('lets the settings-page AI readout inherit the current unit without changing its portable preview', async () => {
    const { service, device, data } = setup();
    const sensor: DeviceUiEndpoint = { ...fields[0], key: 'temperature', writable: false, valueType: 'number',
      value: 23.5, unit: '°C' };
    const proposal = originalAiArrangement([sensor], originalAiTiles([sensor]));
    expect((await service.prepare(device))!.confirm(proposal, [sensor])).toBe(true);
    const saved = localStorage.getItem(originalDraftKey(native, data.auth)!)!;
    const widget = restoreOriginalDraft(saved, empty)![0].widget;
    expect(widget).toMatchObject({ key: sensor.key, type: 'num' });
    expect(widget['uni']).toBeUndefined();
    expect(proposal[0].widget['uni']).toBe('°C');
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

  function pendingBoard() {
    const record: LegacyImportRecord = { ...linked, snapshot: { displayName: 'Lamp', layout: { format: 'none' } } };
    const f = setup([record]);
    const base = originalDraftKey({ ...record, logicalDeviceId: null }, f.data.auth)!;
    const pending = base + ':pending-blank', target = base + ':blank:' + id;
    const skin = { ...originalSkin(empty), background: { img: 'assets/img/bg/2.jpg', isFull: true } };
    storeOriginalDraft(pending, empty, [{ index: -1, widget: { ...entries[0].widget, key: 'old' } }], skin);
    f.themes.save(record, 'modern');
    return { ...f, record, pending, target, skin, before: localStorage.getItem(pending)! };
  }

  it('finds a pasted board before the old editor opens, keeps its background and consumes it only on confirmation', async () => {
    const f = pendingBoard();
    const preview = await f.service.prepare(f.device);
    expect(preview?.replacing).toBe(true);
    expect(preview?.skin).toEqual(f.skin);
    expect(localStorage.getItem(f.pending)).toBe(f.before);
    expect(localStorage.getItem(f.target)).toBeNull();
    expect(f.themes.read(f.record)).toBe('modern');
    const apply = await f.service.prepare(f.device);
    expect(apply!.confirm(entries, fields)).toBe(true);
    expect(preview!.confirm(entries, fields)).toBe(false);
    expect(localStorage.getItem(f.pending)).toBeNull();
    const saved = localStorage.getItem(f.target)!;
    expect(restoreOriginalDraft(saved, empty)?.[0].widget.key).toBe('power');
    expect(restoreOriginalSkin(saved, empty)).toEqual(f.skin);
    expect(f.themes.read(f.record)).toBe('legacy');
  });

  it('prefers an existing linked board without consuming a pending copy', async () => {
    const f = pendingBoard();
    const linkedSkin = { ...originalSkin(empty), background: { img: 'assets/img/bg/1.jpg', isFull: false } };
    storeOriginalDraft(f.target, empty, [], linkedSkin);
    const apply = await f.service.prepare(f.device);
    expect(apply?.replacing).toBe(true);
    expect(apply!.confirm(entries, fields)).toBe(true);
    expect(restoreOriginalSkin(localStorage.getItem(f.target)!, empty)).toEqual(linkedSkin);
    expect(localStorage.getItem(f.pending)).toBe(f.before);
  });

  it.each(['account', 'source', 'association', 'preview', 'disabled', 'pending', 'target', 'appeared'] as const)(
    'does not replace a board after a change to %s during confirmation', async change => {
      const f = pendingBoard();
      if (change === 'appeared') localStorage.removeItem(f.pending);
      const apply = await f.service.prepare(f.device);
      expect(apply?.replacing).toBe(change !== 'appeared');
      if (change === 'account') f.data.auth.uuid = 'other-owner';
      if (change === 'source') f.record.sourceCollection = 'diy_devices';
      if (change === 'association') f.record.logicalDeviceId = 'another';
      if (change === 'preview') f.record.previewOnly = true;
      if (change === 'disabled') f.record.snapshot.disabled = true;
      if (change === 'pending' || change === 'appeared') storeOriginalDraft(f.pending, empty, [], f.skin);
      if (change === 'target') storeOriginalDraft(f.target, empty, [], f.skin);
      const expectedPending = localStorage.getItem(f.pending), expectedTarget = localStorage.getItem(f.target);
      expect(apply!.confirm(entries, fields)).toBe(false);
      expect(localStorage.getItem(f.pending)).toBe(expectedPending);
      expect(localStorage.getItem(f.target)).toBe(expectedTarget);
    },
  );

  it('does not borrow a pending board from a different collection, owner or source', async () => {
    const f = pendingBoard();
    f.record.sourceCollection = 'diy_devices';
    expect((await f.service.prepare(f.device))?.replacing).toBe(false);
    f.record.sourceCollection = 'devices';
    f.record.sourceId = 'b'.repeat(24);
    expect((await f.service.prepare(f.device))?.replacing).toBe(false);
    f.record.sourceId = linked.sourceId;
    f.data.auth.uuid = 'other-owner';
    expect((await f.service.prepare(f.device))?.replacing).toBe(false);
    expect(localStorage.getItem(f.pending)).toBe(f.before);
  });

  it('keeps a damaged draft, a read-only preview and a failed theme change untouched', async () => {
    const f = pendingBoard();
    localStorage.setItem(f.pending, 'malformed');
    await expect(f.service.prepare(f.device)).rejects.toBeInstanceOf(OriginalLayoutDraftError);
    expect(localStorage.getItem(f.pending)).toBe('malformed');
    localStorage.setItem(f.pending, f.before);
    f.record.previewOnly = true;
    expect(await f.service.prepare(f.device)).toBeUndefined();
    delete f.record.previewOnly;
    vi.spyOn(f.themes, 'save').mockReturnValue(false);
    expect((await f.service.prepare(f.device))!.confirm(entries, fields)).toBe(false);
    expect(localStorage.getItem(f.target)).toBeNull();
    expect(localStorage.getItem(f.pending)).toBe(f.before);
    expect(f.themes.read(f.record)).toBe('modern');
  });

  it('does not silently reset a local background when the synced source moved a component', async () => {
    const tile = { type: 'tex', key: 'caption', x: 0, y: 0, cols: 2, rows: 1 };
    const layout = { format: 'layouter', data: { dashboard: [tile] } };
    const record = { ...linked, snapshot: { ...linked.snapshot, layout } };
    const { service, device, data, themes } = setup([record]);
    const doc = readOriginalDocument(layout)!;
    const key = originalDraftKey(record, data.auth)!;
    const skin = { ...originalSkin(doc), background: { img: 'assets/img/bg/3.jpg', isFull: true } };
    const before = storeOriginalDraft(key, doc, entries, skin)!;
    const save = vi.spyOn(themes, 'save');
    tile.x = 1;
    await expect(service.prepare(device)).rejects.toBeInstanceOf(OriginalLayoutDraftError);
    expect(localStorage.getItem(key)).toBe(before);
    expect(save).not.toHaveBeenCalled();
    tile.x = 0;
    const current = await service.prepare(device);
    expect(current?.skin).toEqual(skin);
    expect(current!.confirm(entries, fields)).toBe(true);
    expect(restoreOriginalSkin(localStorage.getItem(key)!, doc)).toEqual(skin);
  });

  it.each(['malformed', 'empty', 'bad skin'])('protects the current native draft (%s)', async mode => {
    const { service, device, data, themes } = setup();
    const key = originalDraftKey(native, data.auth)!;
    const draft = storeOriginalDraft(key, empty, entries)!;
    const raw = mode === 'bad skin' ? JSON.stringify({ ...JSON.parse(draft), skin: { headerStyle: 'dark' } })
      : mode === 'empty' ? '' : 'malformed';
    localStorage.setItem(key, raw);
    const save = vi.spyOn(themes, 'saveNative');
    await expect(service.prepare(device)).rejects.toBeInstanceOf(OriginalLayoutDraftError);
    expect(localStorage.getItem(key)).toBe(raw);
    expect(save).not.toHaveBeenCalled();
  });

  it('still inherits a valid background from the source for drafts saved before skin support', async () => {
    const layout = { format: 'layouter', data: { dashboard: [], config: {
      background: { img: 'assets/img/bg/4.jpg', isFull: true }, headerStyle: 'dark' } } };
    const record = { ...linked, snapshot: { ...linked.snapshot, layout } };
    const { service, device, data } = setup([record]);
    const doc = readOriginalDocument(layout)!;
    const key = originalDraftKey(record, data.auth)!;
    const before = storeOriginalDraft(key, doc, entries)!;
    expect(JSON.parse(before)).not.toHaveProperty('skin');
    const current = await service.prepare(device);
    expect(current?.skin.background.img).toBe('assets/img/bg/4.jpg');
    expect(localStorage.getItem(key)).toBe(before);
    expect(current!.confirm(entries, fields)).toBe(true);
    expect(restoreOriginalSkin(localStorage.getItem(key)!, doc)).toEqual(originalSkin(doc));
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
    const saved = storeOriginalDraft(key, doc, [], skin)!;
    expect(stale!.confirm(entries, fields)).toBe(false);
    expect(localStorage.getItem(key)).toBe(saved);
    const pending = await service.prepare(device);
    markOriginalEditing(native, id);
    expect(pending!.confirm(entries, fields)).toBe(false);
    expect(await service.prepare(device)).toBeUndefined();
    expect(localStorage.getItem(key)).toBe(saved);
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

  it.each([true, false])('opens the confirmed AI layout over an opposite linked palette without changing other devices (migrated %s)', async migrated => {
    const { service, device, data } = setup(migrated ? [linked] : []);
    const owner = data as unknown as DataService;
    const link = new ThemeLinkService(owner, { get: () => ({ theme: 'light' }) } as never);
    const read = () => {
      const reopened = new LegacyDeviceThemeService(owner);
      return migrated ? reopened.read(linked) : reopened.readNative(id);
    };
    const previous = homeCardStyle();
    try {
      expect(link.selectDevice('natural')).toBe(true);
      const preview = await service.prepare(device);
      expect(read()).toBe('modern');
      expect(preview!.confirm(entries, fields)).toBe(true);
      expect(read()).toBe('legacy');
      expect(link.deviceDefault()).toBe('natural');
      expect(homeCardStyle()).toBe('modern');
      expect(new LegacyDeviceThemeService(owner).readNative('other')).toBe('modern');
      expect(link.selectDevice('legacy')).toBe(true);
      expect(await service.selectModern(device, () => true)).toBe(true);
      expect(read()).toBe('modern');
      expect(link.deviceDefault()).toBe('legacy');
      expect(homeCardStyle()).toBe('classic');
      expect(new LegacyDeviceThemeService(owner).readNative('other')).toBe('legacy');
      expect(link.selectDevice('legacy')).toBe(true);
      expect(read()).toBe('legacy');
    } finally { saveHomeCardStyle(previous); }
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

  it.each(['before', 'after'])('rejects another page’s layout with the same keys just %s the write', async when => {
    const f = pendingBoard();
    const other = storeOriginalDraft(f.target, empty,
      [{ index: -1, widget: { ...entries[0].widget, t0: '另一页面' } }], f.skin)!;
    localStorage.removeItem(f.target);
    const apply = await f.service.prepare(f.device);
    const save = vi.spyOn(f.themes, 'save');
    const read = localStorage.getItem.bind(localStorage);
    const write = localStorage.setItem.bind(localStorage);
    if (when === 'before') {
      // The first check succeeds, but the other editor saves while encoding.
      vi.spyOn(localStorage, 'getItem').mockImplementation(name => {
        const value = read(name);
        if (name === f.target && value === null) write(name, other);
        return value;
      });
    } else {
      vi.spyOn(localStorage, 'setItem').mockImplementation((name, value) => {
        write(name, value);
        if (name === f.target) write(name, other);
      });
    }
    expect(apply!.confirm(entries, fields)).toBe(false);
    expect(save).not.toHaveBeenCalled();
    expect(read(f.target)).toBe(other);
    expect(read(f.pending)).toBe(f.before);
  });

  it.each(['create', 'replace', 'delete'])('respects a concurrent %s when the theme write fails', async action => {
    const { service, device, data, themes } = setup();
    const key = originalDraftKey(native, data.auth)!;
    if (action !== 'create') storeOriginalDraft(key, empty, []);
    const apply = await service.prepare(device);
    let expected: string | null = null;
    const save = vi.spyOn(themes, 'saveNative').mockImplementation(() => {
      if (action === 'delete') localStorage.removeItem(key);
      else expected = storeOriginalDraft(key, empty, [{ index: -1, widget: { ...entries[0].widget, x: 3 } }])!;
      return false;
    });
    expect(apply!.confirm(entries, fields)).toBe(false);
    expect(save).toHaveBeenCalledOnce();
    expect(localStorage.getItem(key)).toBe(expected);
  });

  it('keeps the pending copy if another page replaces the linked layout during a successful theme switch', async () => {
    const f = pendingBoard();
    const apply = await f.service.prepare(f.device);
    const save = f.themes.save.bind(f.themes);
    vi.spyOn(f.themes, 'save').mockImplementation((record, theme) => {
      const saved = save(record, theme);
      storeOriginalDraft(f.target, empty, [], f.skin);
      return saved;
    });
    expect(apply!.confirm(entries, fields)).toBe(false);
    expect(restoreOriginalDraft(localStorage.getItem(f.target)!, empty)).toEqual([]);
    expect(localStorage.getItem(f.pending)).toBe(f.before);
  });
});
