import { TestBed } from '@angular/core/testing';
import { DeviceV2HistoryService } from '../../core/services/device-v2-history.service';
import { OriginalHistoryComponent, type ChartChannel, type ChartLookup } from './original-history';

describe('2.0 chart on a V2 device', () => {
  const fingerprint = 'aa'.repeat(32);
  const read = vi.fn();
  const series = [
    { key: 'temp', label: '温度', color: '#389bee' },
    { key: 'humidity', label: '湿度', color: '#23a07e' },
  ];
  const at = Date.UTC(2026, 11, 21, 3);
  function harness() {
    const channels = new Map<string, ChartChannel>([
      ['temp', { scope: 'A', points: [{ at, value: 0 }], unit: '°C', archive: { id: 'thermo', fingerprint, type: 3 } }],
      ['humidity', { scope: 'B', points: [{ at, value: 66 }], unit: '%', archive: { id: 'thermo', fingerprint, type: 4 } }],
    ]);
    const lookup: ChartLookup = key => channels.get(key);
    read.mockReset();
    TestBed.configureTestingModule({ imports: [OriginalHistoryComponent],
      providers: [{ provide: DeviceV2HistoryService, useValue: { read } }] });
    const fixture = TestBed.createComponent(OriginalHistoryComponent);
    fixture.componentRef.setInput('lookup', lookup);
    fixture.componentRef.setInput('series', series);
    fixture.detectChanges();
    return { fixture, chart: fixture.componentInstance, el: fixture.nativeElement as HTMLElement, channels };
  }

  function row(value: number, ms = 0, key = 'temp', type = 3) {
    return { key, manifestFingerprint: fingerprint, observedAt: at + ms, type, state: { value } };
  }

  it('plots only present finite readings, updates in place and switches keys without network activity', () => {
    const { chart, channels, el, fixture } = harness();
    expect(el.textContent).toContain('0°C');
    expect(el.querySelector('circle')).not.toBeNull();
    expect(el.querySelector('polyline')).toBeNull();
    channels.get('temp')!.points = [{ at, value: -1 }, { at: at + 5, value: 2 },
      { at: at + 20, value: 0 }, { at: at + 30, value: NaN }, { at: at + 40, value: '27' }];
    fixture.changeDetectorRef.markForCheck();
    fixture.detectChanges();
    expect(chart.graph?.count).toBe(3);
    expect(el.querySelector('polyline')?.getAttribute('points')).toContain('77.00,8.00');
    el.querySelectorAll('button')[1].click();
    fixture.detectChanges();
    expect(el.textContent).toContain('66%');
    expect(el.querySelector('polyline')).toBeNull();
    expect(read).not.toHaveBeenCalled();
    channels.clear(); fixture.changeDetectorRef.markForCheck(); fixture.detectChanges();
    expect(el.textContent).not.toContain('66%');
    expect(el.querySelector('select')!.disabled).toBe(true);
  });

  it.each([['hour', 3600000], ['day', 86400000], ['week', 604800000]] as const)(
    'reads only an explicit %s range, isolates field and manifest, and labels partial data', async (period, width) => {
      const { chart, el, fixture } = harness();
      read.mockResolvedValue({ items: [
        row(31, 20), row(30, 20), row(23, 5), row(10),
        row(50, 30, 'humidity'), row(88, 30, 'temp', 4), { ...row(77, 31), manifestFingerprint: 'other' },
      ], nextCursor: 'more' });
      await chart.choose(period);
      fixture.detectChanges();
      expect(read).toHaveBeenCalledOnce();
      const [id, query, signal] = read.mock.calls[0];
      expect(id).toBe('thermo');
      expect(query).toMatchObject({ key: 'temp', limit: 50 });
      expect(query.to - query.from).toBe(width);
      expect(signal.aborted).toBe(false);
      expect(chart.graph?.count).toBe(3);
      expect(el.textContent).toContain('31°C');
      expect(el.textContent).toContain('最近一页');
      await chart.choose('live'); fixture.detectChanges();
      expect(el.textContent).toContain('0°C');
      expect(read).toHaveBeenCalledOnce();
    });

  it('cancels the retired key and ignores late results after leaving the device', async () => {
    const { chart, el, fixture, channels } = harness();
    let finish!: (value: unknown) => void;
    read.mockImplementationOnce(() => new Promise(ok => { finish = ok; }))
      .mockResolvedValueOnce({ items: [row(56, 0, 'humidity', 4)], nextCursor: null });
    const pending = chart.choose('hour');
    chart.selectSeries(1);
    await Promise.resolve();
    expect(read.mock.calls[0][2].aborted).toBe(true);
    finish({ items: [row(41)] });
    await pending; fixture.detectChanges();
    expect(el.textContent).toContain('56%');
    read.mockImplementationOnce(() => new Promise(ok => { finish = ok; }));
    const third = chart.choose('week');
    channels.clear(); fixture.detectChanges();
    expect(read.mock.calls[2][2].aborted).toBe(true);
    finish({ items: [row(98, 0, 'humidity', 4)] });
    await third; fixture.detectChanges();
    expect(chart.graph).toBeUndefined();
    expect(el.querySelector('svg')).toBeNull();
    expect(el.textContent).not.toContain('56%');
  });

  it('never loads on edit, keeps errors distinct from empty results and retries only on request', async () => {
    const { chart, fixture, el } = harness();
    fixture.componentRef.setInput('editing', true); fixture.detectChanges();
    await chart.choose('day');
    expect(read).not.toHaveBeenCalled();
    fixture.componentRef.setInput('editing', false); fixture.detectChanges();
    read.mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce({ items: [] });
    await chart.choose('day'); fixture.detectChanges();
    expect(el.textContent).toContain('暂时无法读取');
    expect(read).toHaveBeenCalledOnce();
    el.querySelector<HTMLButtonElement>('small button')!.click();
    await Promise.resolve(); fixture.detectChanges();
    expect(el.textContent).toContain('暂无匹配记录');
    expect(read).toHaveBeenCalledTimes(2);
  });
});
