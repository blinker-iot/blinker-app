import { Component, Input } from '@angular/core';
import type { Subscription } from 'rxjs';
import { Layouter2Widget } from '../config';
import { CloudStorageService } from 'src/app/core/services/cloudStorage.service';
import { LayouterService } from '../../../layouter.service';
import { BlinkerDevice } from 'src/app/core/model/device.model';
import { NgStyle, NgClass } from '@angular/common';
import { LineChartAreaComponent } from '../../../../core/charts/line-chart-area/line-chart-area.component';
import { FormsModule } from '@angular/forms';
import {
  createWidgetChartDemoData,
  WidgetChartDataPoint,
} from './widget-chart-demo.data';

interface ChartRead {
  device: BlinkerDevice;
  widget: unknown;
  key: string;
  quickCode: string;
  realtime: boolean;
}

@Component({
  selector: 'widget-chart',
  templateUrl: 'widget-chart.html',
  styleUrls: ['widget-chart.scss'],
  imports: [NgStyle, LineChartAreaComponent, NgClass, FormsModule],
})
export class WidgetChartComponent implements Layouter2Widget {
  @Input() device: BlinkerDevice;
  @Input() widget;
  @Input() isDemo = false;
  private destroyed = false;
  private startTimer?: ReturnType<typeof setTimeout>;
  private actions?: Subscription;
  private activeRead?: ChartRead;

  showNoData = false;

  get isHidden() {
    if (this.quickCode == 'rt') return this.data.length == 0;
    else return this.showNoData;
  }

  quickCode = '1h';

  get mask() {
    if (this.quickCode == '1h') return 'HH:mm';
    if (this.quickCode == '1d') return 'HH:mm';
    if (this.quickCode == '1w') return 'M.D';
  }

  data: WidgetChartDataPoint[] = [];

  private get shouldUsePreviewData() {
    return (
      this.isDemo ||
      this.device?.config?.isPreview ||
      this.device?.config?.mode == 'test'
    );
  }

  getRtData(key) {
    const point = this.device?.data?.[key];
    if (point?.date !== undefined) return { value: point.val, date: point.date };
  }

  selected0 = true;
  selected1 = true;
  selected2 = true;
  selectedKey;

  get key() {
    return this.widget.key;
  }

  get keys() {
    return [this.key0, this.key1, this.key2];
  }

  get ts() {
    return [this.t0, this.t1, this.t2];
  }

  get chartStyle() {
    if (this.selectedKey == this.key0) return this.style0;
    if (this.selectedKey == this.key1) return this.style1;
    if (this.selectedKey == this.key2) return this.style2;
  }

  get chartColor() {
    if (this.selectedKey == this.key0) return this.color0;
    if (this.selectedKey == this.key1) return this.color1;
    if (this.selectedKey == this.key2) return this.color2;
  }

  get key0() {
    return this.widget.key0;
  }

  get key1() {
    return this.widget.key1;
  }

  get key2() {
    return this.widget.key2;
  }

  get t0() {
    return this.getValue(['t0']);
  }

  get t1() {
    return this.getValue(['t1']);
  }

  get t2() {
    return this.getValue(['t2']);
  }

  get style0() {
    return this.getValue(['sty']);
  }

  get style1() {
    return this.getValue(['sty1']);
  }

  get style2() {
    return this.getValue(['sty2']);
  }

  get color0() {
    return this.getValue(['clr']);
  }

  get color1() {
    return this.getValue(['clr1']);
  }

  get color2() {
    return this.getValue(['clr2']);
  }

  getValue(valueKeys: string[]): any {
    for (let valueKey of valueKeys) {
      if (typeof this.widget[valueKey] != 'undefined')
        return this.widget[valueKey];
    }
    return;
  }

  _lstyle;
  @Input()
  set lstyle(lstyle) {
    this._lstyle = lstyle;
  }
  get lstyle() {
    if (typeof this._lstyle != 'undefined') return this._lstyle;
    if (typeof this.widget.lstyle != 'undefined') return this.widget.lstyle;
    return 0;
  }

  constructor(
    private cloudStorageService: CloudStorageService,
    private LayouterService: LayouterService
  ) {}

  async ngOnInit() {
    this.selectedKey = this.key0;
    if (this.shouldUsePreviewData) {
      this.quickCode = '1h';
      this.loadPreviewData();
    } else {
      this.quickCode =
        localStorage.getItem(`${this.device.deviceName}:${this.key}`) ?? '1h';
    }
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    this.actions?.unsubscribe();
    this.actions = undefined;
    this.stopRead();
  }

  ngAfterViewInit() {
    if (this.destroyed || this.actions || this.shouldUsePreviewData) return;
    this.startTimer = setTimeout(() => this.changeQuickCode(), 100);
    this.actions = this.LayouterService.action.subscribe((act) => {
      if (act.data !== this.widget) return;
      if (act.name === 'delWidget') this.stopRead();
      else this.changeQuickCode();
    });
  }

  private stopRead() {
    clearTimeout(this.startTimer);
    this.startTimer = undefined;
    clearInterval(this.updateTimer);
    this.updateTimer = undefined;
    this.activeRead = undefined;
  }

  private current(read: ChartRead) {
    return !this.destroyed && this.activeRead === read && !this.shouldUsePreviewData
      && this.device === read.device && this.widget === read.widget
      && this.selectedKey === read.key && this.quickCode === read.quickCode;
  }

  private beginRead(realtime: boolean): ChartRead | undefined {
    if (this.activeRead?.realtime === realtime && this.current(this.activeRead)) return;
    this.stopRead();
    if (this.destroyed || this.shouldUsePreviewData || this.selectedKey === undefined) return;
    return this.activeRead = {
      device: this.device, widget: this.widget, key: this.selectedKey,
      quickCode: this.quickCode, realtime,
    };
  }

  private loadPreviewData() {
    this.stopRead();
    const history =
      this.device?.data?.['history']?.[this.selectedKey]?.[this.quickCode];

    if (Array.isArray(history) && history.length > 0) {
      this.processData(history);
    } else {
      this.data = createWidgetChartDemoData();
    }
    this.showNoData = false;
  }

  private processData(history: { date: number; value: number }[]) {
    this.data = history.map(point => ({ date: new Date(point.date * 1000), value: point.value }));
  }

  switch(item) {
    if (item == 0) this.selected0 = !this.selected0;
    if (item == 1) this.selected1 = !this.selected1;
    if (item == 2) this.selected2 = !this.selected2;
  }

  changeQuickCode() {
    if (this.destroyed) return;
    if (this.shouldUsePreviewData) {
      this.loadPreviewData();
    } else if (this.quickCode == 'rt') {
      this.renderRtChart();
    } else {
      void this.getDataFromCloud();
    }
    if (!this.shouldUsePreviewData)
      localStorage.setItem(
        `${this.device.deviceName}:${this.key}`,
        this.quickCode
      );
  }

  changeKey(key) {
    if (this.destroyed || this.selectedKey == key) return;
    this.selectedKey = key;
    if (this.shouldUsePreviewData) {
      this.loadPreviewData();
    } else if (this.quickCode == 'rt') {
      this.renderRtChart();
    } else {
      void this.getDataFromCloud();
    }
  }

  async getDataFromCloud() {
    const read = this.beginRead(false);
    if (!read) return;
    try {
      const ok = await this.cloudStorageService.getTimeSeriesData(read.device, read.key, read.quickCode);
      if (!this.current(read)) return;
      const history = read.device.data?.history?.[read.key]?.[read.quickCode];
      this.showNoData = !ok || !Array.isArray(history) || !history.length;
      if (!this.showNoData) this.processData(history);
    } catch {
      if (this.current(read)) this.showNoData = true;
    } finally {
      if (this.activeRead === read) this.activeRead = undefined;
    }
  }

  renderRtChart() {
    this.updateData();
  }

  private updateTimer?: ReturnType<typeof setInterval>;

  updateData() {
    const read = this.beginRead(true);
    if (!read) return;
    this.data = [];
    this.updateTimer = setInterval(() => {
      if (!this.current(read)) {
        if (this.activeRead === read) this.stopRead();
        return;
      }
      let newData = this.data.map((el) => {
        return {
          date: el.date,
          value: el.value,
        };
      });
      let newEl = this.getRtData(read.key);
      if (typeof newEl == 'undefined') return;

      const nextPoint = {
        date: new Date(newEl.date * 1000),
        value: newEl.value,
      };
      const lastPoint = newData[newData.length - 1];
      const nextTime = nextPoint.date.getTime();

      if (!Number.isFinite(nextTime)) return;
      if (lastPoint) {
        const lastTime = lastPoint.date.getTime();
        if (nextTime < lastTime) return;
        if (nextTime === lastTime) newData[newData.length - 1] = nextPoint;
        else newData.push(nextPoint);
      } else {
        newData.push(nextPoint);
      }

      if (newData.length > 59) newData.shift();
      this.data = newData;
    }, 1000);
  }

  refresh() {}
}
