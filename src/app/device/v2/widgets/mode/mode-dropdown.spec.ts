import { TestBed } from '@angular/core/testing';
import { ModeWidgetComponent } from './mode-widget';
import type { PanelCard } from '../widget-kit';
import { parsePageLayout, parsePageWidgets } from '../../../../core/device-v2/page-layout';
import { WIDGET_PRESETS, presetMatchesField } from '../../../../core/device-v2/widget-presets';
import { DeviceUiPort } from '../../../../core/device-v2/device-ui.port';
import { bytesToHex, decodeManifestPageBody, decodeStatePageBody, encodeCommandBody, hexToBytes } from '../../../../core/protocol/device-v2/codec';
import { BehaviorSubject } from 'rxjs';
import { WidgetInspectorComponent } from '../../../../sections/device/widget-inspector/widget-inspector';

describe('native dropdown mode presentation', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({ imports: [ModeWidgetComponent, WidgetInspectorComponent] }).compileComponents();
  });
  const card = (rows = 1): PanelCard => ({
    widget: { widgetId: 'saved-select', endpointKey: 'mode', type: 'select', variant: 'mode', title: '模式选择',
      grid: { x: 0, y: 0, width: 4, height: rows }, options: { style: 'dropdown' } },
    field: { id: 1, key: 'mode', role: 'property', valueType: 'text', readable: true, writable: true, notifies: true,
      choices: ['自动', '省电', '性能', '调试'] },
    value: '自动', display: '自动', draft: '', error: '', disabled: false,
  });
  function create(model = card()) {
    const fixture = TestBed.createComponent(ModeWidgetComponent), act = vi.fn();
    fixture.componentRef.setInput('card', model); fixture.detectChanges(); fixture.componentInstance.act.subscribe(act);
    const select: HTMLSelectElement = fixture.nativeElement.querySelector('select');
    return { fixture, select, act, choose(value: string) { select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })); fixture.detectChanges(); } };
  }
  it('isolates instances and removes a destroyed picker before rebuilding', () => {
    const a = create(), b = create();
    a.choose('省电'); expect(a.act).toHaveBeenCalledTimes(1); expect(b.act).not.toHaveBeenCalled();
    expect(b.select.value).toBe(b.fixture.componentInstance.current);
    a.fixture.destroy(); a.select.dispatchEvent(new Event('change'));
    expect(a.act).toHaveBeenCalledTimes(1);
    const model = card(); model.field.choices = ['fresh', 'other']; model.value = 'fresh';
    const rebuilt = create(model);
    expect(Array.from(rebuilt.select.options, option => option.value)).toEqual(['fresh', 'other']);
    expect(rebuilt.select.value).toBe('fresh'); expect(rebuilt.act).not.toHaveBeenCalled();
  });

  it('round trips the gateway dropdown-layout fixture from wire Manifest to preset, selection and wire Command', async () => {
    const fp = '22ad131304703f3bcfc836e8557fba418aa05c0fda5e9d78881535be854fbbce';
    const encoded = 'a600696d6f64652e7465787401000205030704010a84646175746f66e79c81e794b56132623130';
    const manifest = decodeManifestPageBody(hexToBytes('a60001015820' + fp + '0200030104010581' + encoded));
    const initial = decodeStatePageBody(hexToBytes('a5000101000201030104a101646175746f'), manifest.fields);
    const port = new DeviceUiPort({ readStoredManifest: async () => ({
      revision: manifest.revision, fingerprint: bytesToHex(manifest.fingerprint), fields: manifest.fields,
    }) } as any, {} as any, {} as any, { active: new BehaviorSubject(true) } as any, {} as any);
    const snapshot = (await port.readStoredSnapshot('fixture'))!;
    const field = snapshot.endpoints[0];
    const { width, height, type, variant, options } = WIDGET_PRESETS['mode-dropdown'];
    expect(presetMatchesField(WIDGET_PRESETS['mode-dropdown'], field)).toBe(true);
    const layout = parsePageLayout({ schemaVersion: 1, revision: 1, columns: 8, manifestFingerprint: fp, widgets: [{
      widgetId: 'mode-1', type, variant, options, title: '模式', endpointKey: field.key,
      grid: { x: 0, y: 0, width, height },
    }] }, snapshot.endpoints);
    const restored = parsePageLayout(JSON.parse(JSON.stringify(layout)), snapshot.endpoints);
    const model = { ...card(), field, widget: restored.widgets[0], value: initial.values[field.key].value };
    const t = create(model);
    expect(Array.from(t.select.options, option => option.value)).toEqual(['auto', '省电', '2', '10']);
    expect(t.select.value).toBe('auto');
    t.choose('省电');
    t.choose('2');
    expect(t.act.mock.calls.map(([result]) => bytesToHex(encodeCommandBody(manifest.fields[0], result.value))))
      .toEqual(['a10166e79c81e794b5', 'a1016132']);
    expect(() => encodeCommandBody(manifest.fields[0], 2)).toThrow();
    expect(() => encodeCommandBody(manifest.fields[0], 'eco')).toThrow();
    expect(t.select.value).toBe('auto');
  });
  it.each([1, 2])('uses a native select with the actual choices in %i rows', rows => {
    const t = create(card(rows));
    expect(t.select.getAttribute('aria-label')).toBe('模式选择');
    expect([...t.select.options].map(option => option.value)).toEqual(card().field.choices);
    expect(t.select.value).toBe('自动'); expect(t.fixture.nativeElement.querySelector('[role="radiogroup"]')).toBeNull();
  });
  it('emits a changed selection once and waits for an actual report to confirm it', () => {
    const model = card(), t = create(model); t.choose('省电');
    expect(t.act).toHaveBeenCalledExactlyOnceWith({ kind: 'select', value: '省电' }); expect(t.select.value).toBe('自动');
    t.fixture.componentRef.setInput('card', { ...model, value: '省电' }); t.fixture.detectChanges();
    expect(t.select.value).toBe('省电'); t.choose('省电'); expect(t.act).toHaveBeenCalledTimes(1);
  });
  it.each(['scope', 'control', 'endpoint'])('ignores a late native selection after changing %s', change => {
    const t = create(), next = card();
    if (change === 'scope') next.controlScope = 'second';
    if (change === 'endpoint') next.field.id = 2;
    if (change === 'control') {
      t.fixture.componentRef.setInput('card', { ...next, controlAvailable: false }); t.fixture.detectChanges();
      t.choose('省电'); expect(t.act).not.toHaveBeenCalled();
    }
    t.fixture.componentRef.setInput('card', next); t.fixture.detectChanges();
    t.choose('性能'); expect(t.act).not.toHaveBeenCalled();
    const fresh = t.fixture.nativeElement.querySelector('select');
    expect(fresh).not.toBe(t.select); expect(fresh.value).toBe('自动');
    fresh.value = '调试'; fresh.dispatchEvent(new Event('change'));
    expect(t.act).toHaveBeenCalledExactlyOnceWith({ kind: 'select', value: '调试' });
  });

  it('keeps numeric-looking enum choices as text and in device order', () => {
    const model = { ...card(), value: '2' };
    model.field.choices = ['0', '2', '10'];
    const t = create(model);
    expect([...t.select.options].map(option => option.value)).toEqual(['0', '2', '10']);
    expect(t.select.value).toBe('2');
    t.choose('10');
    expect(t.act).toHaveBeenCalledExactlyOnceWith({ kind: 'select', value: '10' });
    expect(t.select.value).toBe('2');
    t.fixture.componentRef.setInput('card', { ...model, value: '10' });
    t.fixture.detectChanges();
    expect(t.select.value).toBe('10');
  });
  it.each(['', '设备未知状态'])('does not misrepresent unknown current value %s as the first valid choice', value => {
    const t = create({ ...card(), value }); expect(t.select.value).toBe('');
    expect(t.select.options[0].disabled).toBe(true); expect(t.act).not.toHaveBeenCalled();
    t.choose('性能'); expect(t.act).toHaveBeenCalledExactlyOnceWith({ kind: 'select', value: '性能' });
  });
  it('does not ask for an unavailable selection while offline and keeps an actual cached report', () => {
    const model = { ...card(), value: undefined, controlAvailable: false };
    const t = create(model);
    expect(t.select.disabled).toBe(true);
    expect(t.select.selectedOptions[0].textContent).toBe('暂无读数');
    const select = (): HTMLSelectElement => t.fixture.nativeElement.querySelector('select');
    t.fixture.componentRef.setInput('card', { ...model, value: '省电' }); t.fixture.detectChanges();
    expect(select().value).toBe('省电');
    t.fixture.componentRef.setInput('card', { ...model, controlAvailable: true }); t.fixture.detectChanges();
    expect(select().selectedOptions[0].textContent).toBe('请选择');
    expect(select().disabled).toBe(false);
    expect(t.act).not.toHaveBeenCalled();
  });
  it.each(['disabled', 'readOnly', 'empty'] as const)('does not open or send for %s previews', kind => {
    const model = card(); if (kind === 'disabled') model.disabled = true; if (kind === 'empty') model.field.choices = [];
    const t = create(model); if (kind === 'readOnly') { t.fixture.componentRef.setInput('readOnly', true); t.fixture.detectChanges(); }
    expect(t.select.disabled).toBe(true); t.choose('省电'); expect(t.act).not.toHaveBeenCalled();
  });
  it.each(['offline', 'permission', 'event', 'action'] as const)('blocks user and synthetic selections for %s', reason => {
    const model = card();
    if (reason === 'offline') model.controlAvailable = false;
    else if (reason === 'permission') model.field.writable = false;
    else model.field.role = reason;
    const t = create(model);
    expect(t.select.disabled).toBe(true);
    t.choose('调试');
    t.fixture.componentInstance.pick('省电');
    expect(t.act).not.toHaveBeenCalled();
  });
  it('rejects stale/removed choices at the action boundary', () => {
    const t = create(); t.fixture.componentInstance.pick('removed'); expect(t.act).not.toHaveBeenCalled();
    t.fixture.componentRef.setInput('card', { ...card(), field: { ...card().field, choices: ['调试'] } }); t.fixture.detectChanges();
    expect(t.fixture.nativeElement.querySelector('select').value).toBe('');
    t.fixture.componentInstance.pick('省电'); expect(t.act).not.toHaveBeenCalled();
  });
  it.each([
    { before: undefined, after: '自动', expected: '省电' },
    { before: '性能', after: undefined, expected: '自动' },
  ])('retires a picker when a report shifts the placeholder index: $before → $after', ({ before, after, expected }) => {
    const t = create({ ...card(), value: before });
    const original = t.select.options[1].value;
    t.fixture.componentRef.setInput('card', { ...card(), value: after });
    t.fixture.detectChanges();
    const fresh: HTMLSelectElement = t.fixture.nativeElement.querySelector('select');
    expect(fresh).not.toBe(t.select);
    expect(fresh.options[1].value).toBe(expected);
    expect(expected).not.toBe(original);
    t.select.selectedIndex = 1;
    t.select.dispatchEvent(new Event('change'));
    expect(t.act).not.toHaveBeenCalled();
    fresh.selectedIndex = 1;
    fresh.dispatchEvent(new Event('change'));
    fresh.dispatchEvent(new Event('change'));
    expect(t.act).toHaveBeenCalledExactlyOnceWith({ kind: 'select', value: expected });
    expect(fresh.value).toBe(after ?? '');
  });
  it('retires a pending picker on panel changes even when another card binds the same enum', () => {
    const t = create(), next = card();
    next.widget = { ...next.widget, widgetId: 'other-panel-select' };
    t.fixture.componentRef.setInput('card', next); t.fixture.detectChanges();
    t.choose('性能');
    expect(t.act).not.toHaveBeenCalled();
    expect(t.fixture.nativeElement.querySelector('select')).not.toBe(t.select);
  });
  it('retires an open native picker on reorder but preserves it on equivalent reports', () => {
    const t = create();
    t.select.focus();
    t.fixture.componentRef.setInput('card', { ...card(), value: '性能' }); t.fixture.detectChanges();
    expect(t.fixture.nativeElement.querySelector('select')).toBe(t.select);
    expect(t.select.ownerDocument.activeElement).toBe(t.select);
    expect(t.select.value).toBe('性能');
    t.fixture.componentRef.setInput('card', { ...card(), field: { ...card().field, choices: ['自动', '调试', '性能', '省电'] } });
    t.fixture.detectChanges();
    const fresh: HTMLSelectElement = t.fixture.nativeElement.querySelector('select');
    expect(fresh).not.toBe(t.select);
    t.choose('省电'); expect(t.act).not.toHaveBeenCalled();
    fresh.selectedIndex = 1; fresh.dispatchEvent(new Event('change'));
    expect(t.act).toHaveBeenCalledExactlyOnceWith({ kind: 'select', value: '调试' });
    expect(fresh.value).toBe('自动');
  });
  it('round-trips layout options and makes the inspector style discoverable', () => {
    const model = card(); expect(parsePageWidgets([model.widget])).toEqual([model.widget]);
    const fixture = TestBed.createComponent(WidgetInspectorComponent);
    fixture.componentRef.setInput('widget', model.widget); fixture.componentRef.setInput('field', model.field); fixture.detectChanges();
    expect(fixture.componentInstance.enumValues('style')).toContain('dropdown');
    expect(fixture.componentInstance.valueLabel('dropdown')).toBe('下拉菜单');
    expect(fixture.nativeElement.querySelector('h2').textContent).toContain('下拉菜单');
    expect(fixture.componentInstance.specific).toEqual(['style']);
  });

  it.each(['tiles', 'chips', 'segmented'] as const)('discards a pressed %s choice when the card changes', style => {
    const model = card(2);
    model.widget.options = { style };
    const t = create(model);
    const choice = (): HTMLButtonElement => t.fixture.nativeElement.querySelectorAll('button.mode')[1];
    const first = choice();
    first.dispatchEvent(new Event('pointerdown'));
    t.fixture.componentRef.setInput('card', { ...model, controlScope: 'other-device' });
    t.fixture.detectChanges();
    first.dispatchEvent(new MouseEvent('click'));
    expect(t.act).not.toHaveBeenCalled();
    const fresh = choice();
    t.fixture.componentRef.setInput('card', { ...model, controlScope: 'other-device', value: '性能' });
    t.fixture.detectChanges();
    expect(choice()).toBe(fresh);
    fresh.click();
    expect(t.act).toHaveBeenCalledExactlyOnceWith({ kind: 'select', value: '省电' });
  });
});
