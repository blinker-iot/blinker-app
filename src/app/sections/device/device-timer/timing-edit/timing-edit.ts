import { Component, Inject, OnDestroy } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute } from '@angular/router';
import { AlertController, IonBackButton, IonButtons, IonContent, IonHeader, IonTitle, IonToolbar, NavController } from '@ionic/angular/standalone';
import { TaskDefinition, TaskRecord, TaskSchedule, taskDefinition } from '../../../../core/device-v2/tasks/contract';
import { TaskTarget, taskErrorText, taskValue } from '../device-timer.models';
import { TaskStatusComponent } from '../task-status.component';
import { TimerService } from '../timer.service';
import { timerBleRouteProvider } from '../timer-ble-route';
import { NoticeService } from '../../../../core/services/notice.service';

function countdownMillis(seconds: number): number {
  const millis = Math.round(seconds * 1000);
  // Round-trip only an exact millisecond input, not a fractional millisecond.
  // Multiplication alone rejects valid decimals such as 1.001 seconds.
  if (typeof seconds !== 'number' || !Number.isInteger(millis) || millis < 1 || millis > 0x7fffffff
    || seconds !== millis / 1000) throw new Error('TASK_CONTRACT_INVALID');
  return millis;
}

function localDateTime(utcMillis: number): string {
  const offset = new Date(utcMillis).getTimezoneOffset();
  return new Date(utcMillis - offset * 60000).toISOString().slice(0, 23);
}

function onceMillis(input: string, loaded?: { local: string; utcMillis: number }): number {
  // datetime-local may omit zero seconds or trim fractional trailing zeros.
  const parts = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/.exec(input);
  if (!parts) throw new Error('TASK_LOCAL_TIME_INVALID');
  const local = `${parts[1]}:${parts[2] ?? '00'}.${(parts[3] ?? '').padEnd(3, '0')}`;
  // A wall time can occur twice at the end of daylight saving time.
  if (loaded?.local === local) return loaded.utcMillis;
  const utcMillis = new Date(local).getTime();
  // Date silently advances skipped hours and some impossible calendar dates.
  if (!Number.isFinite(utcMillis) || localDateTime(utcMillis) !== local) throw new Error('TASK_LOCAL_TIME_INVALID');
  return utcMillis;
}

@Component({
  selector: 'app-timing-edit', templateUrl: 'timing-edit.html', styleUrls: ['timing-edit.scss'],
  imports: [IonBackButton, IonButtons, IonContent, IonHeader, IonTitle, IonToolbar, FormsModule, TaskStatusComponent],
  providers: [TimerService, timerBleRouteProvider],
})
export class TimingEditPage implements OnDestroy {
  id = ''; taskId?: number; invalidRoute = false;
  kind: TaskSchedule['kind'] = 'countdown';
  seconds = 1800; dateTime = ''; time = '08:00'; weekdays = 31;
  utcOffsetMinutes = 0 - new Date().getTimezoneOffset();
  key = ''; value: string | boolean = ''; enabled = true; revision = 0; error = '';
  readonly days = ['一', '二', '三', '四', '五', '六', '日'];
  private generation = 0;
  private deleteConfirmation?: { shown?: HTMLIonAlertElement };
  private record?: TaskRecord;
  private loadedOnce?: { local: string; utcMillis: number };
  private loaded = false;
  private loadedScope?: object;
  constructor(public readonly timer: TimerService, private readonly route: ActivatedRoute,
    private readonly nav: NavController, private readonly alerts: AlertController,
    @Inject(NoticeService) private readonly notices: NoticeService | null = null) {}
  get defaultBackHref(): string { return `/device-manager/${this.id}/timer`; }
  get target(): TaskTarget | undefined { return this.timer.targets.find(t => t.key === this.key); }
  get taskNotFound(): boolean { return this.invalidRoute || (this.timer.ready && this.taskId !== undefined
    && !this.timer.records.some(record => record.taskId === this.taskId)); }
  get formLoaded(): boolean { return this.loaded && this.loadedScope === this.timer.editScope; }
  get canSave(): boolean {
    return this.timer.canWrite && this.formLoaded && !this.taskNotFound && !!this.target
      && (this.taskId !== undefined || this.timer.canCreate);
  }
  async ionViewWillEnter(): Promise<void> {
    const generation = ++this.generation;
    this.cancelDeleteConfirmation();
    this.id = this.route.snapshot.paramMap.get('id') || '';
    const routeId = this.route.snapshot.paramMap.get('taskid') || '';
    const match = /^task-([1-9]\d*)$/.exec(routeId);
    this.taskId = match ? Number(match[1]) : undefined;
    this.invalidRoute = routeId !== 'new' && (!match || !Number.isSafeInteger(this.taskId) || this.taskId! > 0xffffffff);
    this.resetForm();
    if (this.invalidRoute) {
      this.timer.close();
      return;
    }
    if (this.taskId === undefined) await this.timer.open(this.id, 'create');
    else await this.timer.open(this.id);
    if (generation !== this.generation || !this.timer.ready) return;
    this.loadForm();
  }
  ionViewWillLeave(): void {
    ++this.generation;
    this.cancelDeleteConfirmation();
    this.loaded = false;
    this.timer.close();
  }

  private cancelDeleteConfirmation(): void {
    const alert = this.deleteConfirmation?.shown;
    this.deleteConfirmation = undefined;
    if (alert) void this.dismissDeleteAlert(alert);
  }

  private async dismissDeleteAlert(alert: HTMLIonAlertElement): Promise<void> {
    try {
      if (await alert.dismiss(undefined, 'cancel')) return;
    } catch { /* Still remove the old view's overlay. */ }
    alert.remove();
  }
  ngOnDestroy(): void { this.ionViewWillLeave(); }
  private resetForm(): void {
    this.loadedOnce = undefined;
    this.record = undefined; this.loaded = false; this.loadedScope = undefined;
    this.error = ''; this.key = ''; this.kind = 'countdown';
    this.seconds = 1800; this.value = ''; this.enabled = true;
    this.dateTime = ''; this.time = '08:00'; this.weekdays = 31;
    this.utcOffsetMinutes = 0 - new Date().getTimezoneOffset();
  }
  loadForm(): void {
    if (!this.timer.ready || this.taskNotFound) return;
    // Reload replaces the entire draft, including fields hidden by the selected schedule.
    this.resetForm();
    this.loadedScope = this.timer.editScope;
    this.revision = this.timer.revision;
    this.record = this.timer.records.find(record => record.taskId === this.taskId);
    this.loaded = true;
    if (this.taskId === undefined) { this.selectTarget(this.timer.targets[0]?.key || ''); return; }
    if (!this.record) return;
    const d = this.record.definition;
    this.kind = d.schedule.kind; this.key = d.key; this.enabled = d.enabled;
    this.value = typeof d.value === 'boolean' ? d.value : String(d.value);
    if (d.schedule.kind === 'countdown') this.seconds = d.schedule.durationMillis / 1000;
    if (d.schedule.kind === 'once') {
      this.dateTime = localDateTime(d.schedule.utcMillis);
      this.loadedOnce = { local: this.dateTime, utcMillis: d.schedule.utcMillis };
    }
    if (d.schedule.kind === 'weekly') {
      this.time = `${String(Math.floor(d.schedule.minuteOfDay / 60)).padStart(2, '0')}:${String(d.schedule.minuteOfDay % 60).padStart(2, '0')}`;
      this.weekdays = d.schedule.weekdays; this.utcOffsetMinutes = d.schedule.utcOffsetMinutes;
    }
  }
  selectTarget(key: string): void { this.key = key; this.value = this.target?.valueType === 'boolean' ? false : ''; }
  daySelected(index: number): boolean { return (this.weekdays & (1 << index)) !== 0; }
  toggleDay(index: number, checked: boolean): void {
    this.weekdays = checked ? this.weekdays | (1 << index) : this.weekdays & ~(1 << index);
  }
  definition(): TaskDefinition {
    const target = this.target; if (!target) throw new Error('TASK_TARGET_UNAVAILABLE');
    let schedule: TaskSchedule;
    if (this.kind === 'countdown') schedule = { kind: 'countdown', durationMillis: countdownMillis(this.seconds) };
    else if (this.kind === 'once') {
      const utcMillis = onceMillis(this.dateTime, this.loadedOnce);
      if (utcMillis <= Date.now()) throw new Error('TASK_CONTRACT_INVALID');
      schedule = { kind: 'once', utcMillis };
    } else {
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(this.time)
        || typeof this.utcOffsetMinutes !== 'number' || !Number.isInteger(this.utcOffsetMinutes))
        throw new Error('TASK_CONTRACT_INVALID');
      const [hour, minute] = this.time.split(':').map(Number);
      schedule = { kind: 'weekly', minuteOfDay: hour * 60 + minute, utcOffsetMinutes: this.utcOffsetMinutes, weekdays: this.weekdays };
    }
    return taskDefinition({ schedule, key: target.key, valueType: target.valueType, value: taskValue(target, this.value), enabled: this.enabled });
  }
  private captureView(): () => boolean {
    const { generation, id, taskId, timer } = this;
    const { generation: view, id: device, editScope } = timer;
    // A confirmed write may clear or advance the table. Only the original
    // editor and its grant can present the result, regardless of revision.
    return () => generation === this.generation && id === this.id && taskId === this.taskId
      && timer === this.timer && view === timer.generation && device === timer.id && editScope === timer.editScope;
  }
  async save(): Promise<void> {
    if (!this.canSave) return;
    const current = this.captureView();
    try {
      const definition = this.definition();
      this.error = '';
      const confirmed = await this.timer.write(this.taskId === undefined
        ? { operation: 'create', expectedRevision: this.revision, definition }
        : { operation: 'replace', expectedRevision: this.revision, taskId: this.taskId, definition }, false);
      if (confirmed) await this.returnConfirmed(current);
    } catch (error) { if (current()) this.error = taskErrorText(error); }
  }
  async deleteTask(): Promise<void> {
    if (!this.timer.canWrite || !this.formLoaded || this.taskNotFound || !this.record) return;
    const changed = '任务表已变化，请从当前查询重新载入后再操作。';
    if (this.revision !== this.timer.revision) { this.error = changed; return; }
    const current = this.captureView();
    const taskId = this.record.taskId, revision = this.revision;
    let confirmedAt: number | undefined;
    if (this.deleteConfirmation) return;
    const request: { shown?: HTMLIonAlertElement } = {};
    this.deleteConfirmation = request;
    let alert: HTMLIonAlertElement | undefined;
    try {
      alert = await this.alerts.create({ header: '删除任务？', message: '删除定义不会撤销已经执行的属性赋值。',
        buttons: [{ text: '取消', role: 'cancel' }, { text: '删除', role: 'confirm',
          handler: () => { confirmedAt ??= performance.now(); } }] });
      if (!current()) { alert.remove(); return; }
      await alert.present();
      if (!current()) { await this.dismissDeleteAlert(alert); return; }
      request.shown = alert;
      if ((await alert.onDidDismiss()).role !== 'confirm' || !current() || !this.timer.canWrite || !this.formLoaded
        || this.taskNotFound || taskId !== this.record?.taskId) return;
    } catch {
      alert?.remove();
      if (current()) this.error = '无法完成删除确认，请重试。';
      return;
    } finally {
      if (this.deleteConfirmation === request) this.deleteConfirmation = undefined;
    }
    if (revision !== this.timer.revision) { this.error = changed; return; }
    try {
      this.error = '';
      const intent = { operation: 'remove' as const, expectedRevision: revision, taskId };
      const confirmed = confirmedAt === undefined ? await this.timer.write(intent, false)
        : await this.timer.write(intent, false, confirmedAt);
      if (confirmed) await this.returnConfirmed(current);
    } catch (error) { if (current()) this.error = taskErrorText(error); }
  }
  private async returnConfirmed(current: () => boolean): Promise<void> {
    if (!current()) return;
    // The editor leaves immediately after a verified response. Keep its exact
    // fresh/historical feedback visible while the list performs its own read.
    if (this.timer.notice) {
      try { void this.notices?.showToast(this.timer.notice, 3000).catch(() => undefined); }
      catch { /* Presentation failure cannot turn a confirmed write into unknown. */ }
    }
    if (!current()) return;
    try {
      if (await this.nav.navigateBack(this.defaultBackHref)) return;
    } catch { /* The write is already confirmed, even if navigation fails. */ }
    if (current() && !this.error) {
      this.error = '定时操作已确认，请手动返回任务列表核对。';
    }
  }
}
