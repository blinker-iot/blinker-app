import { TestBed } from '@angular/core/testing';
import { BTipComponent } from '../components/b-tip/b-tip.component';
import { TipService } from './tip.service';

describe('App tips', () => {
  afterEach(() => vi.useRealTimers());

  it('releases an automatically dismissed tip when the exit animation finishes', () => {
    vi.useFakeTimers();
    const tips = TestBed.inject(TipService);
    tips.show({ message: '已复制', delay: 1000 });
    const fixture = TestBed.createComponent(BTipComponent);
    fixture.componentRef.setInput('tip', tips.list[0]);
    fixture.detectChanges();
    vi.advanceTimersByTime(1000);
    expect(tips.list).toHaveLength(1);
    vi.advanceTimersByTime(350);
    expect(tips.list).toHaveLength(0);
  });

  it('shows the same tip once without swallowing a different warning or a later retry', () => {
    vi.useFakeTimers();
    const tips = TestBed.inject(TipService);
    const tip = { message: '请重试', type: 'error' };
    const warning = { ...tip, type: 'warn' };
    tips.show(tip);
    tips.show(warning);
    tips.show({ ...tip });
    expect(tips.list).toEqual([tip, warning]);

    const fixture = TestBed.createComponent(BTipComponent);
    fixture.componentRef.setInput('tip', tips.list[0]);
    fixture.detectChanges();
    fixture.nativeElement.querySelector('.notice-close').click();
    vi.advanceTimersByTime(250);
    expect(tips.list).toEqual([warning]);
    tips.show(tip);
    expect(tips.list).toEqual([warning, tip]);
  });
});
