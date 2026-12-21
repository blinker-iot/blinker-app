import { Component, OnDestroy } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { AlertController, IonBackButton, IonButton, IonButtons, IonContent, IonHeader, IonTitle, IonToolbar } from '@ionic/angular/standalone';
import { TaskRecord } from '../../../core/device-v2/tasks/contract';
import { taskProgressText, taskScheduleText } from './device-timer.models';
import { TaskStatusComponent } from './task-status.component';
import { cancelTaskConfirmation, confirmTask } from './task-confirmation';
import { TimerService } from './timer.service';
import { timerBleRouteProvider } from './timer-ble-route';

@Component({
  selector: 'app-device-timer', templateUrl: './device-timer.page.html', styleUrls: ['./device-timer.page.scss'],
  imports: [IonBackButton, IonButton, IonButtons, IonContent, IonHeader, IonTitle, IonToolbar, TaskStatusComponent],
  providers: [TimerService, timerBleRouteProvider],
})
export class DeviceTimerPage implements OnDestroy {
  id = '';
  readonly scheduleText = taskScheduleText;
  readonly progressText = taskProgressText;
  constructor(public readonly timer: TimerService, private readonly route: ActivatedRoute,
    private readonly router: Router, private readonly alerts: AlertController) {}
  get defaultBackHref(): string { return `/device-manager/${this.id}`; }
  ionViewWillEnter(): void {
    cancelTaskConfirmation(this.timer);
    this.id = this.route.snapshot.paramMap.get('id') || '';
    void this.timer.open(this.id);
  }
  ionViewWillLeave(): void { cancelTaskConfirmation(this.timer); this.timer.close(); }
  ngOnDestroy(): void { this.ionViewWillLeave(); }
  addTask(): void {
    if (this.timer.canCreate)
      void this.router.navigate([`/device-manager/${this.id}/timer/new`]);
  }
  editTask(record: TaskRecord): void {
    if (this.timer.ready && !this.timer.busy) void this.router.navigate([`/device-manager/${this.id}/timer/task-${record.taskId}`]);
  }
  async change(record: TaskRecord, operation: 'start' | 'enable'): Promise<void> {
    if (!this.timer.canWrite) return;
    if (operation === 'start' && (record.definition.schedule.kind !== 'countdown' || !record.definition.enabled
      || record.progress === 1 || record.progress === 2)) return;
    const timer = this.timer, taskId = record.taskId, enabled = !record.definition.enabled;
    const { id, generation, editScope, revision } = timer;
    const current = () => this.timer === timer && timer.generation === generation && timer.id === id
      && timer.editScope === editScope && timer.canWrite && timer.revision === revision;
    const confirmation = await confirmTask(timer, this.alerts, current,
      operation === 'start' ? '开始新的倒计时？' : enabled ? '启用任务？' : '停用任务？',
      operation === 'start' ? '设备接受并持久化开始请求后才起算，点击到确认之间有通信等待。重启后中止，不自动续跑。' : '启用不等于开始或恢复倒计时。停用不撤销已执行的动作。',
      () => { timer.error = '无法完成任务确认，请重试。'; });
    if (!confirmation || !current()) return;
    const intent = operation === 'start' ? { operation, expectedRevision: revision, taskId }
      : { operation, expectedRevision: revision, taskId, enabled };
    // No I/O until dismissal and the original view guards have completed.
    if (confirmation.at === undefined) await timer.write(intent);
    else await timer.write(intent, true, confirmation.at);
  }
}
