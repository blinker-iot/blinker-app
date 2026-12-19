import {
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  inject,
  NgZone,
  OnDestroy,
  OnInit,
} from '@angular/core';
import { FormsModule } from '@angular/forms';

import {
  IonBackButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonSpinner,
  IonTitle,
  IonToolbar,
  NavController,
} from '@ionic/angular/standalone';
import { TranslatePipe } from '@ngx-translate/core';
import { FeedbackDiagnostics, FeedbackService, FeedbackSubmitResult } from './feedback.service';
import { validateFeedbackDiagnosticSnapshot } from './feedback-diagnostics-contract.js';
import type { FeedbackDiagnosticSnapshot } from './feedback-diagnostics';
import { DataService } from 'src/app/core/services/data.service';
type FeedbackTypeId = 'device' | 'account' | 'feature' | 'other';

interface FeedbackTypeOption {
  value: FeedbackTypeId;
  gatewayLabel: string;
  label: string;
  description: string;
  icon: string;
}

interface FeedbackDraft {
  ownerId?: string;
  feedbackType: FeedbackTypeId;
  title: string;
  content: string;
  email: string;
  includeDiagnostics?: boolean;
  diagnosticsSnapshot?: FeedbackDiagnosticSnapshot | null;
  submissionRecorded?: boolean;
  submissionStatus?: 'complete' | 'partial';
  diagnosticsReceipt?: 'CONFIRMED' | 'UNCONFIRMED' | 'NOT_INCLUDED';
}

// A router transition can destroy the sender before the Gateway replies.
// Keep the one in-flight request alive across pages, never across sessions.
interface FeedbackSubmission {
  sender: FeedbackPage;
  draft: string;
  pages: Set<FeedbackPage>;
}
const pendingSubmissions = new WeakMap<DataService, FeedbackSubmission>();

@Component({
  selector: 'app-feedback',
  templateUrl: './feedback.component.html',
  styleUrls: ['./feedback.component.scss'],
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [
    FormsModule,
    IonBackButton,
    IonButtons,
    IonContent,
    IonHeader,
    IonSpinner,
    IonTitle,
    IonToolbar,
    TranslatePipe,
  ],
})
export class FeedbackPage implements OnInit, OnDestroy {
  private readonly diagnostics = inject(FeedbackDiagnostics);
  private readonly zone = inject(NgZone);
  private readonly changes = inject(ChangeDetectorRef);
  private readonly draftStorageKey = 'blinker_feedback_draft';
  private readonly sessionEpoch: number;
  private readonly ownerId?: string;
  private storedDraft: string | null = null;
  private unrecognizedDraft = false;

  readonly feedbackTypes: readonly FeedbackTypeOption[] = [
    {
      value: 'device',
      gatewayLabel: 'bug',
      label: '设备问题',
      description: '配网、控制或设备异常',
      icon: 'fa-microchip',
    },
    {
      value: 'account',
      gatewayLabel: 'question',
      label: '账户问题',
      description: '登录、资料或设备共享',
      icon: 'fa-user-circle',
    },
    {
      value: 'feature',
      gatewayLabel: 'feature',
      label: '功能建议',
      description: '告诉我们你期待的功能',
      icon: 'fa-lightbulb',
    },
    {
      value: 'other',
      gatewayLabel: 'other',
      label: '其他问题',
      description: '其他意见与使用反馈',
      icon: 'fa-message-dots',
    },
  ];

  feedbackType: FeedbackTypeId = 'device';
  title = '';
  content = '';
  email = '';
  includeDiagnostics = true;
  diagnosticsSnapshot: FeedbackDiagnosticSnapshot | null = null;
  diagnosticsPreview = '';
  diagnosticsLoading = false;
  diagnosticsNotice = '';
  submittedDiagnosticsPreview = '';
  submissionRecorded = false;
  submissionStatus?: 'complete' | 'partial';
  diagnosticsReceipt?: 'CONFIRMED' | 'UNCONFIRMED' | 'NOT_INCLUDED';
  private diagnosticsCollection?: Promise<void>;
  private captureGeneration = 0;
  private destroyed = false;
  isSubmitting = false;
  isDone = false;
  errorMessage = '';

  get selectedTypeLabel(): string {
    return (
      this.feedbackTypes.find((type) => type.value === this.feedbackType)
        ?.label || '反馈'
    );
  }

  constructor(
    private feedbackService: FeedbackService,
    private dataService: DataService,
    private navController: NavController
  ) {
    this.sessionEpoch = dataService.sessionEpoch;
    this.ownerId = dataService.auth?.uuid;
  }

  isCurrentSession(): boolean {
    return this.sessionEpoch === this.dataService.sessionEpoch && this.ownerId === this.dataService.auth?.uuid;
  }

  private activeSubmission(): FeedbackSubmission | undefined {
    const pending = pendingSubmissions.get(this.dataService);
    return pending?.sender.isCurrentSession() ? pending : undefined;
  }

  ngOnInit() {
    this.recordAction('FEEDBACK_OPENED');
    const pending = this.activeSubmission();
    this.loadDraft(pending);
    if (pending && pending.sender.storedDraft === this.storedDraft) {
      pending.pages.add(this);
      this.isSubmitting = true;
      this.submittedDiagnosticsPreview = this.diagnosticsPreview;
      return;
    }
    if (this.includeDiagnostics && !this.diagnosticsSnapshot && !this.submissionRecorded) void this.refreshDiagnostics();
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    if (!this.isDone && !this.isSubmitting) {
      this.saveDraft();
    }
  }

  selectType(type: FeedbackTypeId): void {
    if (this.isSubmitting) return;
    this.feedbackType = type;
    this.errorMessage = '';
    this.saveDraft();
  }

  onFormChange(): void {
    this.errorMessage = '';
    this.saveDraft();
  }

  async submit(): Promise<void> {
    if (this.destroyed || !this.isCurrentSession() || this.isSubmitting || this.submissionRecorded) return;
    // Never queue a form/keyboard submission for a snapshot the user has
    // not seen yet. Opting out still permits immediate text-only feedback.
    if (this.includeDiagnostics && this.diagnosticsLoading) return;
    if (this.activeSubmission()) {
      this.errorMessage = '上一条反馈正在提交，请稍后再试。';
      return;
    }
    const title = this.title.trim();
    const content = this.content.trim();
    const email = this.email.trim();

    if (!title) {
      this.errorMessage = '请填写反馈标题';
      return;
    }
    if (!content) {
      this.errorMessage = '请描述你遇到的问题或建议';
      return;
    }
    if (content.length < 10) {
      this.errorMessage = '问题描述至少需要 10 个字';
      return;
    }
    if (email && !this.isValidEmail(email)) {
      this.errorMessage = '请输入有效的邮箱地址';
      return;
    }

    this.isSubmitting = true;
    this.errorMessage = '';

    let pending: FeedbackSubmission | undefined;
    try {
      const selectedType = this.feedbackTypes.find(
        (type) => type.value === this.feedbackType
      );
      const snapshot = this.includeDiagnostics ? this.diagnosticsSnapshot : null;
      const draft = this.serializeDraft();
      this.writeDraft(draft);
      pending = { sender: this, draft, pages: new Set([this]) };
      pendingSubmissions.set(this.dataService, pending);
      this.submittedDiagnosticsPreview = snapshot ? this.diagnosticsPreview : '';
      this.recordAction('FEEDBACK_SUBMIT_STARTED');
      const result = await this.feedbackService.newFeedback({
        title,
        content,
        label: selectedType?.gatewayLabel ?? 'other',
        email: email || undefined,
      }, snapshot ? { diagnosticsSnapshot: snapshot, isCurrent: () => this.isCurrentSession() }
        : { diagnosticsSnapshot: null });

      if (!this.isCurrentSession()) return;
      if (!result) {
        for (const page of pending.pages) page.errorMessage = '提交失败，请稍后重试';
        return;
      }

      this.recordAction(result.status === 'partial' ? 'FEEDBACK_SUBMIT_PARTIAL' : 'FEEDBACK_SUBMIT_COMPLETE');
      for (const page of pending.pages) page.applyReceipt(result, !!snapshot);
    } catch {
      if (!this.isCurrentSession()) return;
      this.recordAction('FEEDBACK_SUBMIT_FAILED');
      for (const page of pending?.pages ?? [this]) page.errorMessage = '网络连接异常，请稍后重试';
    } finally {
      if (pending && pendingSubmissions.get(this.dataService) === pending) pendingSubmissions.delete(this.dataService);
      for (const page of pending?.pages ?? [this]) {
        page.isSubmitting = false;
        if (!page.destroyed) page.changes.markForCheck();
      }
    }
  }

  private applyReceipt(result: FeedbackSubmitResult, sentSnapshot: boolean): void {
    this.submissionRecorded = true;
    this.submissionStatus = result.status;
    this.diagnosticsReceipt = !sentSnapshot ? 'NOT_INCLUDED'
      : result.diagnosticsStatus === 'CONFIRMED' ? 'CONFIRMED' : 'UNCONFIRMED';
    this.describeReceipt();
    if (result.status === 'partial' || (this.includeDiagnostics && this.diagnosticsReceipt !== 'CONFIRMED')) {
      this.saveDraft();
      return;
    }
    this.isDone = true;
    this.clearDraft();
  }

  onDiagnosticsChange(): void {
    if (this.isSubmitting || this.submissionRecorded) return;
    if (!this.includeDiagnostics) {
      ++this.captureGeneration;
      this.diagnosticsCollection = undefined;
      this.diagnosticsLoading = false;
      this.diagnosticsSnapshot = null;
      this.diagnosticsPreview = '';
      this.diagnosticsNotice = '';
    }
    this.saveDraft();
    if (this.includeDiagnostics && !this.diagnosticsSnapshot && !this.diagnosticsCollection) void this.refreshDiagnostics();
  }

  refreshDiagnostics(): Promise<void> {
    if (this.destroyed || !this.isCurrentSession() || !this.includeDiagnostics || this.isSubmitting || this.submissionRecorded || this.diagnosticsCollection) return this.diagnosticsCollection ?? Promise.resolve();
    const generation = ++this.captureGeneration;
    this.recordAction('FEEDBACK_SNAPSHOT_REFRESHED');
    this.diagnosticsLoading = true;
    if (this.diagnosticsSnapshot) {
      this.diagnosticsSnapshot = null;
      this.diagnosticsPreview = '';
      this.saveDraft();
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const operation = (async () => {
      try {
        // The native metadata timer is independent of UI stability. Retire it in
        // the same outer zone, then publish the preview on the Angular side.
        const snapshot = await this.zone.runOutsideAngular(() => Promise.race([
          Promise.resolve().then(() => this.diagnostics.collect()),
          new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 500); }),
        ]).finally(() => clearTimeout(timer)));
        if (generation !== this.captureGeneration || this.destroyed || !this.isCurrentSession() || !this.includeDiagnostics) return;
        if (!snapshot) { this.diagnosticsNotice = '日志暂不可用，仍可提交文字反馈。'; return; }
        const owned = validateFeedbackDiagnosticSnapshot(snapshot);
        const freeze = (value: unknown): void => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } };
        const preview = this.diagnostics.render(owned);
        freeze(owned);
        this.diagnosticsSnapshot = owned;
        this.diagnosticsPreview = preview;
        this.diagnosticsNotice = '本次反馈将附带下方的脱敏日志。新错误不会自动加入。';
        this.saveDraft();
      } catch {
        if (generation === this.captureGeneration && !this.destroyed && this.isCurrentSession() && this.includeDiagnostics) {
          this.diagnosticsNotice = '日志暂不可用，仍可提交文字反馈。';
        }
      } finally {
        if (generation === this.captureGeneration) {
          this.diagnosticsCollection = undefined;
          this.diagnosticsLoading = false;
          if (!this.destroyed) this.changes.markForCheck();
        }
      }
    })();
    this.diagnosticsCollection = operation;
    return operation;
  }

  private recordAction(code: Parameters<FeedbackDiagnostics['record']>[0]): void {
    try { this.diagnostics.record(code); } catch { /* Logging cannot prevent feedback. */ }
  }

  private describeReceipt(): void {
    const confirmed = this.diagnosticsReceipt === 'CONFIRMED';
    const missing = this.diagnosticsReceipt === 'NOT_INCLUDED';
    this.diagnosticsNotice = confirmed ? '本次诊断日志已确认接收。'
      : missing ? (this.includeDiagnostics ? '未能获取诊断日志，本次只提交了文字。' : '本次未附带诊断日志。')
      : this.diagnosticsSnapshot ? '本次诊断日志未确认接收，原快照已保留。' : '本次诊断日志未确认接收。';
    const partial = this.submissionStatus === 'partial';
    if (partial || (this.includeDiagnostics && !confirmed)) {
      const saved = confirmed ? '反馈和诊断日志已保存' : '反馈已保存';
      const pending = partial ? '，后续处理尚未完成' : '';
      this.errorMessage = saved + pending + '。草稿已保留，请勿重复提交。';
    }
  }

  writeNewFeedback(): void {
    if (this.isSubmitting || !this.submissionRecorded) return;
    this.clearDraft();
    this.title = ''; this.content = ''; this.email = ''; this.feedbackType = 'device';
    this.submissionRecorded = false; this.submissionStatus = undefined; this.diagnosticsReceipt = undefined;
    this.errorMessage = ''; this.isDone = false; this.includeDiagnostics = true;
    this.diagnosticsSnapshot = null; this.diagnosticsPreview = ''; this.submittedDiagnosticsPreview = ''; this.diagnosticsNotice = '';
    this.saveDraft();
    void this.refreshDiagnostics();
  }

  returnToProfile(): void {
    void this.navController.navigateBack('/home/profile');
  }

  private isValidEmail(email: string): boolean {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
  }

  private loadDraft(pending?: FeedbackSubmission): void {
    try {
      this.storedDraft = localStorage.getItem(this.draftStorageKey);
    } catch {
      // The mounted request can still reattach without persistent storage.
      if (!pending) return;
    }
    try {
      const savedDraft = pending && pending.sender.storedDraft === this.storedDraft ? pending.draft : this.storedDraft;
      if (!savedDraft) return;

      this.unrecognizedDraft = true;
      const draft = JSON.parse(savedDraft) as Partial<FeedbackDraft>;
      if (draft.ownerId !== this.ownerId) return;
      this.unrecognizedDraft = false;
      if (
        typeof draft.feedbackType === 'string' &&
        this.feedbackTypes.some((type) => type.value === draft.feedbackType)
      ) {
        this.feedbackType = draft.feedbackType;
      }
      this.title = typeof draft.title === 'string' ? draft.title : '';
      this.content = typeof draft.content === 'string' ? draft.content : '';
      this.email = typeof draft.email === 'string' ? draft.email : '';
      this.includeDiagnostics = draft.includeDiagnostics !== false;
      this.submissionRecorded = draft.submissionRecorded === true;
      if (this.submissionRecorded) {
        this.submissionStatus = draft.submissionStatus === 'partial' ? 'partial' : 'complete';
        this.diagnosticsReceipt = ['CONFIRMED','UNCONFIRMED','NOT_INCLUDED'].includes(draft.diagnosticsReceipt ?? '') ? draft.diagnosticsReceipt : 'UNCONFIRMED';
      }
      if (this.includeDiagnostics && draft.diagnosticsSnapshot) {
        try {
          const validated = validateFeedbackDiagnosticSnapshot(draft.diagnosticsSnapshot);
          this.diagnosticsPreview = this.diagnostics.render(validated);
          const freeze = (value: unknown): void => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } };
          freeze(validated);
          this.diagnosticsSnapshot = validated;
          this.diagnosticsNotice = '保留的本次脱敏日志；如需更换，请明确刷新。';
        } catch { this.diagnosticsSnapshot = null; this.diagnosticsPreview = ''; }
      }
      if (this.submissionRecorded) this.describeReceipt();
    } catch {
      console.warn('加载反馈草稿失败');
    }
  }

  private serializeDraft(): string {
    const draft: FeedbackDraft = {
      ownerId: this.ownerId,
      feedbackType: this.feedbackType,
      title: this.title,
      content: this.content,
      email: this.email,
      includeDiagnostics: this.includeDiagnostics,
      diagnosticsSnapshot: this.includeDiagnostics ? this.diagnosticsSnapshot : null,
      submissionRecorded: this.submissionRecorded,
      submissionStatus: this.submissionStatus,
      diagnosticsReceipt: this.diagnosticsReceipt,
    };
    return JSON.stringify(draft);
  }

  private saveDraft(): void {
    this.writeDraft(this.serializeDraft());
  }

  private clearDraft(): void {
    this.writeDraft(null);
  }

  private writeDraft(next: string | null): void {
    if (!this.isCurrentSession()) return;
    // Merely opening, refreshing diagnostics or closing must not erase an
    // unscoped pre-upgrade draft or a different account's remaining draft.
    if (this.unrecognizedDraft && !this.title.trim() && !this.content.trim() && !this.email.trim()) return;
    try {
      // Do not let a delayed acknowledgment or destroy overwrite a newer draft.
      const current = localStorage.getItem(this.draftStorageKey);
      if (current !== this.storedDraft && current !== next) return;
      if (next === null) localStorage.removeItem(this.draftStorageKey);
      else localStorage.setItem(this.draftStorageKey, next);
      this.storedDraft = next;
      this.unrecognizedDraft = false;
    } catch {
      console.warn('更新反馈草稿失败');
    }
  }
}
