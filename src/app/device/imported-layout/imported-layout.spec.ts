import { TestBed } from '@angular/core/testing';
import { DataService } from '../../core/services/data.service';
import { DeviceV2EndpointKind, DeviceV2ValueType } from '../../core/protocol/device-v2';
import type { DeviceUiEndpoint } from '../../core/device-v2/device-ui.port';
import { ImportedLayoutComponent } from './imported-layout';
import { acceptsOriginalCommand, originalField } from './original-binding';
import { originalDraftKey } from './original-draft';

function fixture() {
  const data = { auth: { uuid: 'layout-owner', accessToken: 'fixture' }, sessionEpoch: 2 };
  TestBed.configureTestingModule({ providers: [{ provide: DataService, useValue: data }] });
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
  afterEach(() => { localStorage.clear(); TestBed.resetTestingModule(); });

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

  it('keeps the draft open on storage errors and rejects a stale owner', () => {
    const { page, data } = fixture();
    page.edit();
    const save = vi.fn(() => { throw new Error('quota'); });
    vi.stubGlobal('localStorage', { setItem: save });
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
