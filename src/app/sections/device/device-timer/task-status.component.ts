import { Component, Inject, Input } from '@angular/core';
import { AlertController, IonButton, IonSpinner } from '@ionic/angular/standalone';
import { TimerService } from './timer.service';
import { taskOperationText } from './device-timer.models';

@Component({
  selector: 'app-task-status', imports: [IonButton, IonSpinner],
  template: `
    <section class="task-summary surface-card" aria-label="任务容量与来源">
      <strong class="capacity-text">{{ timer.capacityText }}</strong>
      <p class="source-text">{{ timer.sourceText }}</p>
    </section>
    @if (timer.busy) { <p class="workflow-feedback task-busy" role="status"><ion-spinner name="crescent" aria-hidden="true" />{{ timer.statusText }}</p> }
    @if (timer.readbackBusy) { <p class="workflow-feedback" role="status">{{ timer.statusText }}</p> }
    @if (timer.error) { <p class="workflow-feedback error" role="alert">{{ timer.error }}</p> }
    @if (error) { <p class="workflow-feedback error" role="alert">{{ error }}</p> }
    @if (timer.notice) { <p class="workflow-feedback" role="status">{{ timer.notice }}</p> }
      <section class="task-diagnostics surface-card" aria-label="查询与耗时说明"
        data-client-timing-page="timer" [attr.data-client-timings]="timer.timingJson">
      @if (timer.clientTimingText) { <p class="client-timing">{{ timer.clientTimingText }}</p> }
      @if (timer.timingText) { <p class="client-timing">{{ timer.timingText }}</p> }
      @if (timer.timingText) {
      <details class="task-timing-details"><summary>客户端操作耗时</summary>
        <p>提交准备包含本地请求记录和发送节拍。@if (timer.bleDispatch) {蓝牙准备可能先于授权请求。}确认段包含响应校验和请求记录整理。{{ timer.dispatchLabel }}不是设备收到指令的时刻，确认也不代表到期动作已执行。</p>
      </details>
      }
      @if (timer.ready) {
      <details class="task-query-details"><summary>查询与操作说明</summary>
        <p>当前查询修订 {{ timer.revision }}。设备有写入配额和开始冷却；被限流时稍后手动核对，不连续点击或自动重试。</p>
      </details>
      }
      </section>
    @if ((timer.canRefresh && (!timer.ready || timer.reconnectRequired) && !timer.pending) || timer.canInitialize) {
      <div class="workflow-actions task-recovery-actions">
        @if (timer.canRefresh && (!timer.ready || timer.reconnectRequired) && !timer.pending) {
          <ion-button fill="outline" (click)="timer.refresh()">{{ timer.reconnectRequired ? '重新连接并查询' : '重新查询' }}</ion-button>
        }
        @if (timer.canInitialize) { <ion-button (click)="initialize()">{{ timer.journal.authority ? '恢复原授权同步' : '启用/同步本机任务授权' }}</ion-button> }
      </div>
    }
    @if (timer.pending) {
      <section class="task-pending surface-card" aria-label="未确认请求">
        <strong>尚未确认：{{ operationText(timer.pending.operation) }}</strong>
        @if (!timer.canDiscardAuthorityDraft || timer.journal.authority) {
          <p>断线后设备可能已经执行操作。请查询当前任务核对，应用不会自动重发。</p>
        }
        @if (timer.journal.carrierRecord) {
          <p>查询当前任务只读取设备上的任务列表，不会重新下发原蓝牙请求。停止本地追踪不会取消设备任务。</p>
        } @else {
          <p>原请求来自云端。恢复请求或同步这项授权仍通过云端。</p>
          @if (timer.journal.held) { <p>原操作已暂停重提。同步授权无法确认原操作是否已执行。请先查询核对，再决定是否停止本地追踪。</p> }
          <p>查询只读取当前任务。恢复原请求可能执行原操作。停止本地追踪不会取消设备任务。</p>
        }
        @if (timer.canDiscardAuthorityDraft) {
          <p>上次授权在提交前中断。清除本机草稿后，可以重新确认授权。</p>
        } @else if (timer.journal.authority) {
          <p>任务授权同步尚未确认。恢复同步只使用原请求，不重提原操作。</p>
        }
        <details class="task-request-details"><summary>技术详情</summary>
          <p>原操作请求号：<code>{{ timer.pending.requestId }}</code></p>
          @if (timer.journal.authority) { <p>授权同步请求号：<code>{{ timer.journal.authority.requestId }}</code></p> }
        </details>
        <div class="workflow-actions">
          @if (timer.canDiscardAuthorityDraft) {
            <ion-button fill="outline" (click)="discardAuthorityDraft()">清除本机授权草稿</ion-button>
          }
          @if (timer.canCheckAuthority) {
          <ion-button fill="outline" (click)="checkAuthority()">核对授权申请</ion-button>
        }
        @if (!timer.journal.carrierRecord) {
          <ion-button fill="outline" [disabled]="!timer.canRetry" (click)="retry()">恢复原请求</ion-button>
        }
        <ion-button fill="outline" [disabled]="!timer.canRefresh" (click)="timer.refresh()">{{ timer.reconnectRequired ? '重新连接并查询' : '查询当前任务' }}</ion-button>
        <ion-button fill="clear" [disabled]="!timer.canReviewPending" (click)="forget()">已核对，停止追踪原请求</ion-button>
        </div>
      </section>
    }
  `,
  styleUrls: ['./task-status.component.scss'],
})
export class TaskStatusComponent {
  @Input({ required: true }) timer!: TimerService;
  private feedback?: { current: () => boolean; text: string };
  get error(): string { return this.feedback?.current() ? this.feedback.text : ''; }
  readonly operationText = taskOperationText;
  constructor(@Inject(AlertController) private readonly alerts: AlertController) {}
  async initialize(): Promise<void> {
    const timer = this.timer;
    if (!timer.canInitialize) return;
    const { id, editScope } = timer;
    const expected = JSON.stringify(timer.journal);
    const sync = timer.journal.carrierRecord
      ? '需通过蓝牙同步当前所有者的任务授权，手机需联网。'
      : '将通过云端同步当前所有者的任务授权。';
    const message = timer.pending
      ? sync + '原未确认操作将保留并暂停重提。同步无法确认它是否执行，请查询核对。任务不会自动重新开始。'
      : '将初始化或同步当前所有者的任务授权。任务由设备本地执行，退出 App 不会取消。';
    const confirmation = await this.confirm('启用/同步本机任务？', message);
    if (!confirmation) return;
    // A replacement timer or BLE grant can have the same generation and empty journal.
    if (this.timer !== timer || timer.id !== id || timer.editScope !== editScope
        || !timer.canInitialize || expected !== JSON.stringify(timer.journal)) return;
    if (confirmation.at === undefined) await timer.write({ operation: 'initialize' });
    else await timer.write({ operation: 'initialize' }, true, confirmation.at);
  }
  async discardAuthorityDraft(): Promise<void> {
    const timer = this.timer;
    if (!timer.canDiscardAuthorityDraft) return;
    const { id, editScope, generation, journal } = timer;
    const reviewed = JSON.stringify(journal);
    const current = () => this.timer === timer && timer.id === id && timer.generation === generation
      && timer.editScope === editScope && timer.journal === journal && JSON.stringify(journal) === reviewed;
    try {
      const message = journal.authority
        ? '只清除这次授权草稿，保留原任务请求。不会取消或重新发送任务。'
        : '只清除这次授权草稿。不会修改设备上的任务，也不会自动重新申请授权。';
      if (!await this.confirm('清除本机授权草稿？', message) || !current() || !timer.canDiscardAuthorityDraft) return;
      await timer.discardAuthorityDraft(journal, true);
    } catch {
      if (current()) this.feedback = { current, text: '暂时无法确认草稿状态，请重新查询后再试。' };
    }
  }

  async checkAuthority(): Promise<void> {
    const timer = this.timer;
    if (!timer.canCheckAuthority) return;
    const { id, editScope, generation, journal } = timer;
    const current = () => this.timer === timer && timer.id === id && timer.generation === generation
      && timer.editScope === editScope && timer.journal === journal;
    this.feedback = undefined;
    try {
      const expired = await timer.checkAuthority(journal);
      if (!current()) return;
      if (!expired) {
        this.feedback = { current, text: '暂时无法确认这次申请未签发，已保留原记录。请稍后再核对。' };
        return;
      }
      if (!timer.canCheckAuthority || !await this.confirm('结束这次授权申请？',
        '服务端已确认申请过期且从未签发。只结束这次申请的追踪，其他任务和请求不变。需要时请重新确认授权。')) return;
      if (current() && timer.canCheckAuthority) await timer.releaseAuthority(journal, true);
    } catch {
      if (current()) this.feedback = { current, text: '未能核对授权记录，请刷新后再查看。' };
    }
  }
  async retry(): Promise<void> {
    const timer = this.timer;
    if (!timer.canRetry) return;
    const { id, editScope } = timer;
    // The service compares this snapshot with both the view and durable intent.
    // Never substitute a different device or retry a payload edited in place.
    const expected = JSON.parse(JSON.stringify(timer.journal)) as typeof timer.journal;
    const confirmation = await this.confirm('恢复原请求？', '将使用原请求号和参数通过云端重新提交。如果原操作尚未执行，这次可能执行。仅查看现状请先查询当前任务。');
    if (!confirmation) return;
    if (this.timer !== timer || timer.id !== id || timer.editScope !== editScope || !timer.canRetry) return;
    if (confirmation.at === undefined) await timer.retry(expected);
    else await timer.retry(expected, confirmation.at);
  }
  async forget(): Promise<void> {
    const timer = this.timer;
    const { id, editScope, generation, revision, journal } = timer;
    if (!journal.pending || !timer.canReviewPending) return;
    // The review covers this table and both request IDs, even when a new
    // device or BLE grant has the same revision and page generation.
    const request = journal.pending.requestId, authority = journal.authority?.requestId;
    const reviewed = JSON.stringify(journal);
    const current = () => this.timer === timer && timer.id === id && timer.generation === generation
      && timer.editScope === editScope && timer.revision === revision && timer.journal === journal
      && journal.pending?.requestId === request && journal.authority?.requestId === authority;
    if (!await this.confirm('仅停止追踪，不取消任务',
      '你已核对本次查询的任务表。原操作或授权同步可能已执行或仍在处理。只停止这两项的本地追踪，不撤销设备任务，也不自动重发。')) return;
    if (!current() || !timer.canReviewPending || JSON.stringify(journal) !== reviewed) return;
    try { await timer.forget(journal); }
    catch {
      if (current()) this.feedback = { current, text: '停止追踪的结果尚未确认，请刷新核对。' };
    }
  }
  private async confirm(header: string, message: string): Promise<{ at?: number } | undefined> {
    this.feedback = undefined;
    const timer = this.timer;
    const { id, editScope, generation } = timer;
    const current = () => this.timer === timer && timer.id === id && timer.editScope === editScope && timer.generation === generation;
    // Keep the timestamp local to this alert. A second tap during animation
    // cannot extend the first confirmation or submit a second operation.
    const confirmation: { at?: number } = {};
    const alert = await this.alerts.create({ header, message,
      buttons: [{ text: '取消', role: 'cancel' }, { text: '确认', role: 'confirm',
        handler: () => { confirmation.at ??= performance.now(); } }] });
    if (!current()) { alert.remove(); return; }
    await alert.present();
    if ((await alert.onDidDismiss()).role === 'confirm' && current()) return confirmation;
  }
}
