import { Subject } from 'rxjs';
import type { BlinkerDevice } from 'src/app/core/model/device.model';
import type { CloudStorageService } from 'src/app/core/services/cloudStorage.service';
import type { LayouterService } from '../../../layouter.service';
import { WidgetChartComponent } from './widget-chart';

vi.mock('src/app/core/services/cloudStorage.service', () => ({
  CloudStorageService: class {},
}));

describe('WidgetChartComponent', () => {
  function createComponent() {
    const getTimeSeriesData = vi.fn();
    const action = new Subject<unknown>();
    const component = new WidgetChartComponent(
      { getTimeSeriesData } as unknown as CloudStorageService,
      { action } as unknown as LayouterService
    );
    component.device = {
      deviceName: 'chart-test-device',
      config: { mode: 'mqtt' },
      data: {},
    } as BlinkerDevice;
    component.widget = {
      type: 'cha',
      key: 'environmentHistory',
      key0: 'temperature',
      clr: '#389BEE',
    };

    return { component, getTimeSeriesData, action };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('cancels a pending initial load and detaches the action listener on exit', () => {
    const { component, getTimeSeriesData, action } = createComponent();
    component.ngOnInit();
    component.ngAfterViewInit();
    component.ngAfterViewInit();
    expect(action.observers).toHaveLength(1);
    component.ngOnDestroy();
    component.ngOnDestroy();
    expect(action.observers).toHaveLength(0);
    action.next({ name: 'refreshWidget', data: component.widget });
    vi.advanceTimersByTime(200);
    expect(getTimeSeriesData).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('coalesces early refreshes and ignores stale key and period results', async () => {
    const { component, getTimeSeriesData, action } = createComponent();
    const settle: ((ok: boolean) => void)[] = [];
    getTimeSeriesData.mockImplementation(() => new Promise<boolean>(resolve => settle.push(resolve)));
    component.device.data.history = {
      temperature: { '1h': [{ date: 1, value: 13 }] },
      humidity: { '1h': [{ date: 2, value: 31 }], '1d': [{ date: 3, value: 50 }] },
    };
    component.ngOnInit();
    component.ngAfterViewInit();
    const refresh = () => action.next({ name: 'refreshWidget', data: component.widget });
    refresh();
    refresh();
    vi.advanceTimersByTime(200);
    expect(getTimeSeriesData).toHaveBeenCalledTimes(1);
    component.changeKey('humidity');
    component.quickCode = '1d';
    component.changeQuickCode();
    settle[0](true);
    await Promise.resolve();
    expect(component.data).toEqual([]);
    refresh();
    expect(getTimeSeriesData).toHaveBeenCalledTimes(3);
    expect(getTimeSeriesData).toHaveBeenLastCalledWith(component.device, 'humidity', '1d');
    settle[2](true);
    await Promise.resolve();
    expect(component.data).toEqual([{ date: new Date(3000), value: 50 }]);
    component.device.data.history.humidity['1d'] = [];
    settle[1](true);
    await Promise.resolve();
    expect(component.showNoData).toBe(false);
    expect(component.data[0].value).toBe(50);
    component.ngOnDestroy();
  });

  it('does not repaint a newer request for the same key or mutate a destroyed view', async () => {
    const { component, getTimeSeriesData } = createComponent();
    const settle: ((ok: boolean) => void)[] = [];
    getTimeSeriesData.mockImplementation(() => new Promise<boolean>(resolve => settle.push(resolve)));
    component.ngOnInit();
    component.changeQuickCode();
    component.changeKey('humidity');
    component.changeKey('temperature');
    component.device.data.history = { temperature: { '1h': [{ date: 1, value: 22 }] } };
    settle[2](true);
    await Promise.resolve();
    component.device.data.history.temperature['1h'] = [{ date: 2, value: 98 }];
    settle[0](true);
    await Promise.resolve();
    expect(component.data[0].value).toBe(22);
    component.changeQuickCode();
    component.ngOnDestroy();
    settle[1](false);
    settle[3](true);
    await Promise.resolve();
    expect(component.data[0].value).toBe(22);
    expect(component.showNoData).toBe(false);
  });

  it('handles rejected or empty history and allows the next refresh', async () => {
    const { component, getTimeSeriesData } = createComponent();
    getTimeSeriesData.mockRejectedValueOnce(new Error('offline')).mockResolvedValue(true);
    component.ngOnInit();
    await component.getDataFromCloud();
    expect(component.showNoData).toBe(true);
    await component.getDataFromCloud();
    expect(component.showNoData).toBe(true);
    component.device.data.history = { temperature: { '1h': [{ date: 2, value: 0 }] } };
    await component.getDataFromCloud();
    expect(component.data[0].value).toBe(0);
    expect(component.showNoData).toBe(false);
    component.ngOnDestroy();
  });

  it('keeps one live 59-point window during refresh and cannot restart after exit', () => {
    const { component, getTimeSeriesData, action } = createComponent();
    component.ngOnInit();
    component.ngAfterViewInit();
    component.quickCode = 'rt';
    component.changeQuickCode();
    const refresh = () => action.next({ name: 'refreshWidget', data: component.widget });
    for (let index = 1; index <= 60; ++index) {
      component.device.data.temperature = { val: index, date: index };
      vi.advanceTimersByTime(1000);
      if (index % 5 === 0) refresh();
    }
    expect(component.data).toHaveLength(59);
    expect(component.data[0].value).toBe(2);
    expect(component.data[58].value).toBe(60);
    expect(vi.getTimerCount()).toBe(1);
    component.ngOnDestroy();
    refresh();
    component.renderRtChart();
    expect(vi.getTimerCount()).toBe(0);
    expect(getTimeSeriesData).not.toHaveBeenCalled();
  });

  it('loads ascending virtual data without requesting the cloud in demo mode', () => {
    const { component, getTimeSeriesData } = createComponent();
    component.isDemo = true;

    component.ngOnInit();
    component.ngAfterViewInit();
    vi.advanceTimersByTime(1000);

    expect(component.quickCode).toBe('1h');
    expect(component.data).toHaveLength(12);
    expect(component.data.every((point) => point.date instanceof Date)).toBe(
      true
    );
    expect(
      component.data.every(
        (point, index, data) =>
          index === 0 || point.date.getTime() > data[index - 1].date.getTime()
      )
    ).toBe(true);
    expect(component.data.every((point) => Number.isFinite(point.value))).toBe(
      true
    );

    component.quickCode = 'rt';
    component.changeQuickCode();
    component.changeKey('humidity');

    expect(component.data).toHaveLength(12);
    expect(getTimeSeriesData).not.toHaveBeenCalled();
    component.ngOnDestroy();
  });

  it('also uses virtual data for test devices', () => {
    const { component, getTimeSeriesData } = createComponent();
    component.device.config.mode = 'test';

    component.ngOnInit();
    component.ngAfterViewInit();
    vi.advanceTimersByTime(1000);

    expect(component.data).toHaveLength(12);
    expect(getTimeSeriesData).not.toHaveBeenCalled();
    component.ngOnDestroy();
  });

  it('uses the bundled history of preview devices without requesting the cloud', () => {
    const { component, getTimeSeriesData } = createComponent();
    const now = Math.floor(Date.now() / 1000);
    component.device.config.isPreview = true;
    component.device.data.history = {
      temperature: {
        '1h': [
          { date: now - 300, value: 24.8 },
          { date: now, value: 26.4 },
        ],
        '1d': [{ date: now, value: 27.2 }],
      },
    };

    component.ngOnInit();
    component.ngAfterViewInit();
    vi.advanceTimersByTime(1000);

    expect(component.data.map((point) => point.value)).toEqual([24.8, 26.4]);
    expect(component.data[0].date).toEqual(new Date((now - 300) * 1000));

    component.quickCode = '1d';
    component.changeQuickCode();

    expect(component.data.map((point) => point.value)).toEqual([27.2]);
    expect(getTimeSeriesData).not.toHaveBeenCalled();
    component.ngOnDestroy();
  });

  it('keeps production data empty until its normal data load runs', () => {
    const { component } = createComponent();

    component.ngOnInit();

    expect(component.data).toEqual([]);
    component.ngOnDestroy();
  });

  it('starts realtime updates without an account-level restriction', () => {
    const { component } = createComponent();
    component.selectedKey = 'temperature';
    const timestamp = Math.floor(Date.now() / 1000);
    component.device.data.temperature = {
      val: 26.4,
      date: timestamp,
    };

    component.renderRtChart();
    vi.advanceTimersByTime(1000);

    expect(component.data).toHaveLength(1);
    expect(component.data[0].value).toBe(26.4);

    component.device.data.temperature.val = 27.1;
    vi.advanceTimersByTime(1000);

    expect(component.data).toHaveLength(1);
    expect(component.data[0]).toEqual({
      date: new Date(timestamp * 1000),
      value: 27.1,
    });

    component.device.data.temperature = {
      val: 27.6,
      date: timestamp + 1,
    };
    vi.advanceTimersByTime(1000);

    expect(component.data).toHaveLength(2);
    expect(component.data[1].date.getTime()).toBeGreaterThan(
      component.data[0].date.getTime()
    );
    component.ngOnDestroy();
  });
});
