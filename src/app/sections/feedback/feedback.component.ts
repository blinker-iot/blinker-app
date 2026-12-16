import {
  ChangeDetectionStrategy,
  Component,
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
import { FeedbackService } from './feedback.service';
import { validateFeedbackDiagnosticSnapshot } from './feedback-diagnostics-contract.js';
import { recordFeedbackAction, collectFeedbackDiagnosticSnapshot, renderFeedbackDiagnosticSnapshot, type FeedbackDiagnosticSnapshot } from './feedback-diagnostics';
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
  private readonly draftStorageKey = 'blinker_feedback_draft';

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
  ) {}

  ngOnInit() {
    this.recordAction('FEEDBACK_OPENED');
    this.loadDraft();
    if (this.includeDiagnostics && !this.diagnosticsSnapshot && !this.submissionRecorded) void this.refreshDiagnostics();
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    if (!this.isDone) {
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
    if (this.isSubmitting || this.submissionRecorded) return;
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

    try {
      const selectedType = this.feedbackTypes.find(
        (type) => type.value === this.feedbackType
      );
      if (this.includeDiagnostics && this.diagnosticsCollection) await this.diagnosticsCollection;
      if (this.destroyed) return;
      const snapshot = this.includeDiagnostics ? this.diagnosticsSnapshot : null;
      this.submittedDiagnosticsPreview = snapshot ? this.diagnosticsPreview : '';
      this.recordAction('FEEDBACK_SUBMIT_STARTED');
      const result = await this.feedbackService.newFeedback({
        title,
        content,
        label: selectedType?.gatewayLabel ?? 'other',
        email: email || undefined,
      }, { diagnosticsSnapshot: snapshot });

      if (this.destroyed) return;
      if (!result) {
        this.errorMessage = '提交失败，请稍后重试';
        return;
      }

      this.recordAction(result.status === 'partial' ? 'FEEDBACK_SUBMIT_PARTIAL' : 'FEEDBACK_SUBMIT_COMPLETE');
      this.submissionRecorded = true;
      this.submissionStatus = result.status;
      this.diagnosticsReceipt = result.diagnosticsStatus ?? (snapshot ? 'UNCONFIRMED' : 'NOT_INCLUDED');
      this.diagnosticsNotice = this.includeDiagnostics
        ? result.diagnosticsStatus === 'CONFIRMED' ? '本次诊断日志已确认接收。' : '本次诊断日志未确认接收，原快照已保留。'
        : '本次未附带诊断日志。';
      const diagnosticsUnconfirmed = this.includeDiagnostics && (!snapshot || result.diagnosticsStatus !== 'CONFIRMED');
      if (result.status === 'partial' || diagnosticsUnconfirmed) {
        this.errorMessage = result.status === 'partial'
          ? result.diagnosticsStatus === 'CONFIRMED'
            ? '反馈和诊断日志已保存，后续处理尚未完成。草稿已保留，请勿重复提交。'
            : '反馈已保存，后续处理尚未完成，诊断日志未确认接收。草稿已保留，请勿重复提交。'
          : '反馈已保存，诊断日志尚未确认接收。草稿与本次日志已保留，请勿重复提交。';
        this.saveDraft();
        return;
      }
      this.isDone = true;
      this.clearDraft();
    } catch (error) {
      this.recordAction('FEEDBACK_SUBMIT_FAILED');
      console.warn('提交反馈失败:', error);
      this.errorMessage = '网络连接异常，请稍后重试';
    } finally {
      this.isSubmitting = false;
    }
  }

  onDiagnosticsChange(): void {
    if (this.isSubmitting || this.submissionRecorded) return;
    this.saveDraft();
    if (this.includeDiagnostics && !this.diagnosticsSnapshot && !this.diagnosticsCollection) void this.refreshDiagnostics();
  }

  refreshDiagnostics(): Promise<void> {
    if (this.destroyed || this.isSubmitting || this.submissionRecorded || this.diagnosticsCollection) return this.diagnosticsCollection ?? Promise.resolve();
    this.recordAction('FEEDBACK_SNAPSHOT_REFRESHED');
    this.diagnosticsLoading = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const operation = (async () => {
      try {
        const snapshot = await Promise.race([
          Promise.resolve().then(() => collectFeedbackDiagnosticSnapshot()),
          new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 500); }),
        ]);
        if (this.destroyed) return;
        if (!snapshot) { this.diagnosticsSnapshot = null; this.diagnosticsPreview = ''; this.diagnosticsNotice = '日志暂不可用，仍可提交文字反馈。'; return; }
        const owned = validateFeedbackDiagnosticSnapshot(snapshot);
        const freeze = (value: unknown): void => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } };
        const preview = renderFeedbackDiagnosticSnapshot(owned);
        freeze(owned);
        this.diagnosticsSnapshot = owned;
        this.diagnosticsPreview = preview;
        this.diagnosticsNotice = '以下为本次将发送的脱敏日志；新错误不会自动加入。';
        this.saveDraft();
      } catch {
        if (!this.destroyed) { this.diagnosticsSnapshot = null; this.diagnosticsPreview = ''; this.diagnosticsNotice = '日志暂不可用，仍可提交文字反馈。'; }
      } finally { clearTimeout(timer); this.diagnosticsCollection = undefined; if (!this.destroyed) this.diagnosticsLoading = false; }
    })();
    this.diagnosticsCollection = operation;
    return operation;
  }

  private recordAction(code: Parameters<typeof recordFeedbackAction>[0]): void {
    try { recordFeedbackAction(code); } catch { /* Logging cannot prevent feedback. */ }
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

  private loadDraft(): void {
    try {
      const savedDraft = localStorage.getItem(this.draftStorageKey);
      if (!savedDraft) return;

      const draft = JSON.parse(savedDraft) as Partial<FeedbackDraft>;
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
        this.errorMessage = this.diagnosticsReceipt === 'CONFIRMED' ? '反馈和诊断日志已保存，后续处理尚未完成。请勿重复提交。' : '反馈已保存，诊断日志未确认接收。请勿重复提交。';
      }
      if (draft.diagnosticsSnapshot) {
        try {
          const validated = validateFeedbackDiagnosticSnapshot(draft.diagnosticsSnapshot);
          this.diagnosticsPreview = renderFeedbackDiagnosticSnapshot(validated);
          const freeze = (value: unknown): void => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } };
          freeze(validated);
          this.diagnosticsSnapshot = validated;
          this.diagnosticsNotice = this.submissionRecorded
            ? this.diagnosticsReceipt === 'CONFIRMED' ? '本次诊断日志已确认接收。' : '本次诊断日志未确认接收，原快照已保留。'
            : '保留的本次脱敏日志；如需更换，请明确刷新。';
        } catch { this.diagnosticsSnapshot = null; this.diagnosticsPreview = ''; }
      }
    } catch (error) {
      console.warn('加载反馈草稿失败:', error);
    }
  }

  private saveDraft(): void {
    try {
      const draft: FeedbackDraft = {
        feedbackType: this.feedbackType,
        title: this.title,
        content: this.content,
        email: this.email,
        includeDiagnostics: this.includeDiagnostics,
        diagnosticsSnapshot: this.diagnosticsSnapshot,
        submissionRecorded: this.submissionRecorded,
        submissionStatus: this.submissionStatus,
        diagnosticsReceipt: this.diagnosticsReceipt,
      };
      localStorage.setItem(this.draftStorageKey, JSON.stringify(draft));
    } catch (error) {
      console.warn('保存反馈草稿失败:', error);
    }
  }

  private clearDraft(): void {
    try {
      localStorage.removeItem(this.draftStorageKey);
    } catch (error) {
      console.warn('清除反馈草稿失败:', error);
    }
  }
}
