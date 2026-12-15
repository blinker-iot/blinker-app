import {
  Component,
  ElementRef,
  Input,
  SimpleChanges,
  ViewChild,
  ChangeDetectionStrategy,
} from '@angular/core';
import {
  createChart,
  ColorType,
  AreaSeries,
  AreaSeriesPartialOptions,
  IChartApi,
  ISeriesApi,
  UTCTimestamp,
} from 'lightweight-charts';
import { color2Rgba } from '../../functions/func';

@Component({
  standalone: true,
  selector: 'line-chart-area',
  templateUrl: './line-chart-area.component.html',
  changeDetection: ChangeDetectionStrategy.Eager,
  styleUrls: ['./line-chart-area.component.scss'],
})
export class LineChartAreaComponent {
  @Input() data;
  @Input() color;
  @Input() quickCode = '1h';

  @ViewChild('chart') chartContainer: ElementRef;
  private chart?: IChartApi;
  private areaSeries?: ISeriesApi<'Area'>;
  private themeObserver?: MutationObserver;
  private destroyed = false;

  ngAfterViewInit(): void {
    if (this.destroyed || this.themeObserver || !this.chartContainer?.nativeElement) return;
    this.darwChart();
    this.themeObserver = new MutationObserver(() => this.applyChartTheme());
    // Theme changes may come from the app, a device preference, or a saved panel.
    let ancestor: Element | null = this.chartContainer.nativeElement;
    while (ancestor) {
      this.themeObserver.observe(ancestor, { attributes: true, attributeFilter: ['class', 'data-ui-theme'] });
      ancestor = ancestor.parentElement;
    }
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    this.themeObserver?.disconnect();
    this.themeObserver = undefined;
    this.releaseChart();
  }

  private releaseChart(): void {
    const chart = this.chart;
    this.areaSeries = undefined;
    this.chart = undefined;
    chart?.remove();
  }

  ngOnChanges(changes: SimpleChanges) {
    if (!this.areaSeries) return;
    if (changes['data'] || changes['color']) this.updateData();
  }

  darwChart() {
    if (this.destroyed) return;
    this.releaseChart();
    const container = this.chartContainer?.nativeElement;
    if (!container) return;
    this.chart = createChart(container, {
      width: container.offsetWidth,
      height: container.offsetHeight,
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: 'transparent' },
        fontSize: 10,
      },
      grid: {
        vertLines: {
          color: 'rgba(0, 0, 0, 0.1)',
        },
        horzLines: {
          color: 'rgba(0, 0, 0, 0.1)',
        },
      },
      timeScale: {
        timeVisible: true,
        secondsVisible: false,
        borderColor: 'rgba(0, 0, 0, 0.3)',
      },
      rightPriceScale: {
        borderColor: 'rgba(0, 0, 0, 0.3)',
      },
    });
    const areaSeriesOptions: AreaSeriesPartialOptions = {};
    this.areaSeries = this.chart.addSeries(AreaSeries, areaSeriesOptions);
    this.applyChartTheme();
    this.updateData();
  }

  private applyChartTheme(): void {
    const container = this.chartContainer?.nativeElement;
    if (!this.chart || !container) return;
    const style = getComputedStyle(container);
    const text = style.getPropertyValue('--blinker-text-secondary').trim() || '#526780';
    const line = style.getPropertyValue('--blinker-divider').trim() || '#e4ebf4';
    const border = style.getPropertyValue('--blinker-border').trim() || '#d8e2ef';
    this.chart.applyOptions({
      layout: { textColor: text },
      grid: { vertLines: { color: line }, horzLines: { color: line } },
      timeScale: { borderColor: border },
      rightPriceScale: { borderColor: border },
    });
  }

  updateData() {
    if (!this.areaSeries || !this.chart) return;
    let dataList = [];
    (this.data ?? []).forEach((item) => {
      let time: UTCTimestamp = Math.floor(
        new Date(item.date).getTime() / 1000
      ) as UTCTimestamp;
      dataList.push({ time, value: item.value });
    });
    const color = this.color || '#389BEE';
    this.areaSeries.applyOptions({
      lineColor: color,
      topColor: color2Rgba(color, 0.6),
      bottomColor: color2Rgba(color, 0),
      lineWidth: 2,
    });
    this.areaSeries.setData(dataList);
    if (dataList.length > 0) this.chart.timeScale().fitContent();
  }
}
