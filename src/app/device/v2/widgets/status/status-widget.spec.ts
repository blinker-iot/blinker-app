import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { StatusWidgetComponent } from './status-widget';
import type { PanelCard } from '../widget-kit';

describe('event card scope', () => {
  function card(): PanelCard {
    return {
      widget: { widgetId: 'alarm-1', endpointKey: 'alarm', title: '报警', type: 'value', variant: 'status',
        grid: { x: 0, y: 0, width: 8, height: 1 } },
      field: { id: 3, key: 'alarm', manifestKind: 2, manifestType: 5, role: 'event', valueType: 'text',
        writable: false, readable: false, notifies: true },
      display: '', draft: '', value: undefined, error: '', disabled: false, history: [],
    };
  }

  it('links to account-wide alerts without opening any individual message', async () => {
    await TestBed.configureTestingModule({ imports: [StatusWidgetComponent], providers: [provideRouter([])] }).compileComponents();
    const fixture = TestBed.createComponent(StatusWidgetComponent);
    const root = fixture.nativeElement as HTMLElement;
    fixture.componentRef.setInput('card', { ...card(), alarmInbox: true });
    fixture.detectChanges();
    const link = root.querySelector('a')!;
    expect(link.textContent).toContain('全部设备报警');
    expect(link.getAttribute('href')).toBe('/message?category=device_alarm');
    expect(root.textContent).not.toContain('尚未触发');
    fixture.componentRef.setInput('card', card());
    fixture.detectChanges();
    expect(root.querySelector('a')).toBeNull();
    expect(root.textContent).toContain('本页暂无记录');
    fixture.componentRef.setInput('card', { ...card(), alarmInbox: true, history: [{ at: Date.now(), value: '本地告警' }] });
    fixture.detectChanges();
    expect(root.querySelector('a')).toBeNull();
    expect(root.textContent).toContain('本地告警');
    expect(root.textContent).toContain('本页收到');
    expect(root.textContent).not.toContain('今日');
    fixture.destroy();
  });

  it('retains zero and null events without presenting the page buffer as a daily total', () => {
    const widget = new StatusWidgetComponent();
    const at = Date.now() - 2 * 86400000;
    widget.card = { ...card(), history: [{ at, value: 0 }] };
    expect(widget.reading.text).toBe('0');
    expect(widget.note).toContain(new Date(at).toLocaleDateString('zh-CN'));
    widget.card = { ...card(), history: [{ at, value: null }] };
    expect(widget.reading.text).toBe('已触发');
    expect(widget.note).not.toContain('次');
  });
});
