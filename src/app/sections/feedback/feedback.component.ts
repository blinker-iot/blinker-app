import {
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  ElementRef,
  inject,
  NgZone,
  OnDestroy,
  OnInit,
  ViewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Subscription } from 'rxjs';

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
import {
  FeedbackDiagnostics,
  FeedbackOutcomeUnknown,
  FeedbackService,
  FeedbackSubmitResult,
  feedbackHttpStatus,
} from './feedback.service';
import { validateFeedbackDiagnosticSnapshot } from './feedback-diagnostics-contract.js';
import type { FeedbackDiagnosticSnapshot } from './feedback-diagnostics';
import { SNAPSHOT_BUDGET_MS, previewWithDisplay, readFeedbackSupport, type DisplayReading } from './feedback-display';
import { latestGeneration } from './feedback-generation';
import { DataService } from 'src/app/core/services/data.service';
import { emailSuggestions } from '../login/email-suggestions';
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
  contactCleared?: boolean;
  includeDiagnostics?: boolean;
  diagnosticsSnapshot?: FeedbackDiagnosticSnapshot | null;
  submissionRecorded?: boolean;
  submissionUnknown?: boolean;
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

function contactPhone(value: string): string {
  const number = value.replace(/[\s()-]/g, '');
  return /^(?:(?:86)?1[3-9]\d{9}|\+[1-9]\d{6,14})$/.test(number) ? number : '';
}

const DRAFT_CHANGED = '反馈未发送，本机已有更新的草稿。请先复制当前文字，再重新打开反馈页核对。';
const DRAFT_UNAVAILABLE = '反馈未发送，无法确认草稿已保存。请先复制当前文字，检查本机存储权限或释放空间后重试。';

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
  // The existing Gateway and draft field is named email for either contact type.
  // Undefined follows the profile. An explicit empty string opts out.
  private enteredContact?: string;
  private accountContact = '';
  private readonly profileChanges = new Subscription();
  get email(): string { return this.enteredContact ?? this.accountContact; }
  set email(value: string) { this.enteredContact = value; }
  emailOptions: string[] = [];
  activeEmailOption = -1;
  private composingContact = false;
  private contactFocused = false;
  @ViewChild('contact') private contactInput?: ElementRef<HTMLInputElement>;
  @ViewChild('emailMenu') private emailMenu?: ElementRef<HTMLElement>;
  includeDiagnostics = true;
  diagnosticsSnapshot: FeedbackDiagnosticSnapshot | null = null;
  // Keep fallback measurements out of saved drafts and the feedback body.
  private localScreen?: DisplayReading;
  private localGeneration?: ReturnType<typeof latestGeneration>;
  get generationPreview() { return this.localGeneration ?? latestGeneration(this.diagnosticsSnapshot); }
  get generationLocalOnly() { return !!this.localGeneration; }
  get screenPreview() { return this.diagnosticsSnapshot?.viewport.screen ?? this.localScreen?.screen; }
  get screenLimitation() { return this.localScreen?.limitation; }
  diagnosticsPreview = '';
  diagnosticsLoading = false;
  diagnosticsNotice = '';
  submittedDiagnosticsPreview = '';
  submissionRecorded = false;
  submissionUnknown = false;
  submissionStatus?: 'complete' | 'partial';
  diagnosticsReceipt?: 'CONFIRMED' | 'UNCONFIRMED' | 'NOT_INCLUDED';
  private diagnosticsCollection?: Promise<void>;
  holdPreviewHeight = false;
  private captureGeneration = 0;
  private capabilityCheck?: AbortController;
  private destroyed = false;
  isSubmitting = false;
  isDone = false;
  errorMessage = '';

  get formLocked(): boolean {
    return this.isSubmitting || this.submissionRecorded || this.submissionUnknown;
  }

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
    if (this.ownerId) {
      this.profileChanges.add(this.dataService.userDataLoader?.subscribe(() => this.fillContact()));
      this.profileChanges.add(this.dataService.authCommitCompleted?.subscribe(() => this.fillContact()));
    }
    if (pending && pending.draft === this.storedDraft) {
      pending.pages.add(this);
      this.isSubmitting = true;
      this.submittedDiagnosticsPreview = this.diagnosticsPreview;
      return;
    }
    if (this.includeDiagnostics && !this.diagnosticsSnapshot && !this.formLocked) void this.refreshDiagnostics();
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    this.profileChanges.unsubscribe();
    this.capabilityCheck?.abort();
    if (!this.isDone && !this.isSubmitting) {
      this.saveDraft();
    }
  }

  selectType(type: FeedbackTypeId): void {
    if (this.formLocked) return;
    this.feedbackType = type;
    this.errorMessage = '';
    this.saveDraft();
  }

  onFormChange(): void {
    if (this.formLocked) return;
    this.errorMessage = '';
    this.saveDraft();
  }

  private fillContact(): void {
    if (this.destroyed || this.formLocked || this.isDone || this.composingContact ||
        this.enteredContact !== undefined || !this.ownerId || !this.isCurrentSession()) return;
    const user = this.dataService.user;
    let value = '';
    if (this.dataService.isAuthCommitted && user?.id === this.ownerId) {
      const email = typeof user.email === 'string' ? user.email.trim() : '';
      value = !user.emailIsVirtual && !/[*•…]/.test(email) && this.isValidEmail(email)
        ? email : contactPhone(typeof user.phone === 'string' ? user.phone : '');
    }
    if (value !== this.accountContact) {
      this.accountContact = value;
      this.changes.markForCheck();
    }
  }

  changeContact(value: string): void {
    if (this.destroyed || this.formLocked || !this.isCurrentSession()) return;
    this.email = value.trim();
    this.onFormChange();
    this.suggestEmail();
  }

  focusContact(): void {
    this.contactFocused = true;
    this.suggestEmail();
  }

  blurContact(): void {
    this.contactFocused = false;
    this.closeEmailMenu();
  }

  private suggestEmail(): void {
    this.activeEmailOption = -1;
    this.emailOptions = !this.contactFocused || this.composingContact || this.formLocked || !this.isCurrentSession() ||
      !this.enteredContact || /^[+\d\s().-]+$/.test(this.email) ? []
      : emailSuggestions(this.email).filter(option => option.length <= 320);
    if (this.emailMenu) this.emailMenu.nativeElement.scrollTop = 0;
  }

  private closeEmailMenu(): void {
    this.activeEmailOption = -1;
    this.emailOptions = [];
  }

  startContactComposition(): void {
    this.closeEmailMenu();
    this.composingContact = true;
  }

  endContactComposition(value: string): void {
    if (!this.composingContact) return;
    this.composingContact = false;
    if (value.trim() !== this.email) this.changeContact(value);
    else this.suggestEmail();
  }

  selectEmail(option: string): void {
    if (!this.emailOptions.includes(option)) return;
    this.changeContact(option);
    this.closeEmailMenu();
  }

  onContactKey(event: KeyboardEvent): void {
    const count = this.emailOptions.length;
    if (!count || event.isComposing || this.formLocked) return;
    if (event.key === 'Enter' || event.key === 'Escape') {
      event.preventDefault();
      if (event.key === 'Enter' && this.activeEmailOption >= 0) this.selectEmail(this.emailOptions[this.activeEmailOption]);
      else this.closeEmailMenu();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const next = this.activeEmailOption + (event.key === 'ArrowDown' ? 1 : -1);
      this.activeEmailOption = next < 0 ? count - 1 : next % count;
      this.emailMenu?.nativeElement.children[this.activeEmailOption]?.scrollIntoView?.({ block: 'nearest' });
    }
  }

  async submit(): Promise<void> {
    if (this.destroyed || !this.isCurrentSession() || this.formLocked) return;
    // A WebView can blur before Forms commits the IME edit. Never send the
    // previous contact, or queue a submit for the eventual compositionend.
    const field = this.contactInput?.nativeElement;
    if (this.composingContact || (field && field.value.trim() !== this.email.trim())) {
      this.errorMessage = '请先完成邮箱或手机号输入，再提交反馈';
      return;
    }
    // Never queue a form/keyboard submission for a snapshot the user has
    // not seen yet. Opting out still permits immediate text-only feedback.
    if (this.includeDiagnostics && this.diagnosticsLoading) return;
    if (this.activeSubmission()) {
      this.errorMessage = '上一条反馈正在提交，请稍后再试。';
      return;
    }
    const title = this.title.trim();
    const content = this.content.trim();
    const contact = this.email.trim();
    const email = this.isValidEmail(contact) ? contact : contactPhone(contact);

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
    if (contact && !email) {
      this.errorMessage = '请输入有效的邮箱或手机号';
      return;
    }

    this.closeEmailMenu();
    this.isSubmitting = true;
    this.errorMessage = '';

    let pending: FeedbackSubmission | undefined;
    let draftError: string | undefined;
    try {
      const selectedType = this.feedbackTypes.find(
        (type) => type.value === this.feedbackType
      );
      const snapshot = this.includeDiagnostics ? this.diagnosticsSnapshot : null;
      // A full WebView restart loses the in-memory request. In that case the
      // saved draft must remain unavailable for submission until reviewed.
      const draft = this.serializeDraft(true);
      draftError = this.writeDraft(draft, true);
      if (draftError) {
        this.errorMessage = draftError;
        return;
      }
      pending = { sender: this, draft, pages: new Set([this]) };
      pendingSubmissions.set(this.dataService, pending);
      this.submittedDiagnosticsPreview = snapshot ? this.diagnosticsPreview : '';
      this.recordAction('FEEDBACK_SUBMIT_STARTED');
      const result = await this.feedbackService.newFeedback({
        title,
        content,
        label: selectedType?.gatewayLabel ?? 'other',
        email: email || undefined,
      }, snapshot ? {
        diagnosticsSnapshot: snapshot,
        // The service checks this after the asynchronous digest, just before POST.
        isCurrent: () => {
          if (!this.isCurrentSession()) return false;
          draftError = this.checkDraftMarker(draft);
          return !draftError;
        },
      } : { diagnosticsSnapshot: null });

      if (!this.isCurrentSession()) return;
      if (!result) {
        for (const page of pending.pages) page.showFailure('提交失败，请稍后重试');
        return;
      }

      this.recordAction(result.status === 'partial' ? 'FEEDBACK_SUBMIT_PARTIAL' : 'FEEDBACK_SUBMIT_COMPLETE');
      for (const page of pending.pages) page.applyReceipt(result, !!snapshot);
    } catch (error) {
      if (!this.isCurrentSession()) return;
      this.recordAction('FEEDBACK_SUBMIT_FAILED');
      for (const page of pending?.pages ?? [this]) {
        // The final draft check stopped the POST. If storage recovered, retire
        // the marker even when all pages have already been destroyed.
        if (draftError) page.showFailure(draftError);
        else if (error instanceof FeedbackOutcomeUnknown) page.showUncertainSubmission();
        else page.showFailure(page.failureMessage(feedbackHttpStatus(error)));
      }
    } finally {
      if (pending && pendingSubmissions.get(this.dataService) === pending) pendingSubmissions.delete(this.dataService);
      for (const page of pending?.pages ?? [this]) {
        page.isSubmitting = false;
        if (!page.destroyed) page.changes.markForCheck();
      }
    }
  }

  private failureMessage(status?: number): string {
    if (status === 401 || status === 403) return '无法提交反馈，请检查登录状态和账号权限。';
    if (status === 429) return '反馈提交过于频繁，请稍后再试。';
    if (status === 400 || status === 413 || status === 422) {
      return this.includeDiagnostics && this.diagnosticsSnapshot
        ? '反馈未通过校验，请检查填写内容，或取消附带诊断日志后再提交。'
        : '反馈未通过校验，请检查填写内容后再提交。';
    }
    if (status !== undefined && status >= 400 && status < 500) return '服务器拒绝了本次反馈，请检查后再提交。';
    return '网络连接异常，请稍后重试';
  }

  private showFailure(message: string): void {
    this.errorMessage = message;
    this.saveDraft();
  }

  private showUncertainSubmission(): void {
    this.submissionUnknown = true;
    this.errorMessage = '提交结果尚未确认，反馈可能已送达。请先核对收件情况，避免重复提交。';
    this.diagnosticsNotice = this.diagnosticsSnapshot ? '上次提交的诊断预览已保留，接收情况未知。' : '';
  }

  resumeDraft(): void {
    if (!this.submissionUnknown || this.isSubmitting || this.destroyed || !this.isCurrentSession()) return;
    this.submissionUnknown = false;
    this.errorMessage = '';
    this.diagnosticsNotice = this.diagnosticsSnapshot ? '已保留上次的诊断日志，可刷新后再提交。'
      : this.includeDiagnostics ? '未附带日志，可刷新后再提交。' : '';
    this.saveDraft();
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
    if (this.formLocked) return;
    if (!this.includeDiagnostics) {
      this.holdPreviewHeight = false;
      this.localScreen = undefined;
      this.localGeneration = undefined;
      ++this.captureGeneration;
      this.capabilityCheck?.abort();
      this.capabilityCheck = undefined;
      this.diagnosticsCollection = undefined;
      this.diagnosticsLoading = false;
      this.diagnosticsSnapshot = null;
      this.diagnosticsPreview = '';
      this.diagnosticsNotice = '';
    }
    this.saveDraft();
    if (this.includeDiagnostics && !this.diagnosticsSnapshot && !this.diagnosticsCollection) void this.refreshDiagnostics();
  }

  refreshDiagnostics(mode: 'initial' | 'manual' = 'initial', section?: HTMLElement): Promise<void> {
    if (this.destroyed || !this.isCurrentSession() || !this.includeDiagnostics || this.formLocked || this.diagnosticsCollection) return this.diagnosticsCollection ?? Promise.resolve();
    const generation = ++this.captureGeneration;
    const check = this.capabilityCheck = typeof AbortController === 'function' ? new AbortController() : undefined;
    // Keep the scroll range stable while removing the previous attachment immediately.
    if (mode === 'manual' && section && this.diagnosticsSnapshot) {
      section.style.setProperty('--preview-height', `${section.offsetHeight}px`);
      this.holdPreviewHeight = true;
    }
    this.recordAction('FEEDBACK_SNAPSHOT_REFRESHED');
    this.diagnosticsLoading = true;
    this.localScreen = undefined;
    this.localGeneration = undefined;
    if (this.diagnosticsSnapshot) {
      this.diagnosticsSnapshot = null;
      this.diagnosticsPreview = '';
      this.saveDraft();
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const current = () => generation === this.captureGeneration && !this.destroyed &&
      this.isCurrentSession() && this.includeDiagnostics;
    const operation = (async () => {
      try {
        // The native metadata timer is independent of UI stability. Retire it in
        // the same outer zone, then publish the preview on the Angular side.
        const [snapshot, support] = await this.zone.runOutsideAngular(() => Promise.all([
          Promise.race([
            Promise.resolve().then(() => this.diagnostics.collect()).catch(() => null),
            new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), SNAPSHOT_BUDGET_MS); }),
          ]).finally(() => clearTimeout(timer)),
          readFeedbackSupport(mode, screen => {
            if (!current()) return;
            this.zone.run(() => {
              this.localScreen = { screen, include: false };
              this.changes.markForCheck();
            });
          }, check?.signal),
        ]));
        if (!current()) return;
        this.localScreen = support.display && { ...support.display, include: false };
        if (!snapshot) { this.diagnosticsNotice = '日志暂不可用，仍可提交文字反馈。'; return; }
        const validated = validateFeedbackDiagnosticSnapshot(snapshot);
        const owned = previewWithDisplay(validated, support.display, support.aiGeneration);
        const freeze = (value: unknown): void => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } };
        const preview = this.diagnostics.render(owned);
        freeze(owned);
        if (!latestGeneration(owned)) this.localGeneration = latestGeneration(validated);
        this.diagnosticsSnapshot = owned;
        if (owned.viewport.screen) this.localScreen = undefined;
        this.diagnosticsPreview = preview;
        this.diagnosticsNotice = '本次反馈将附带下方的脱敏日志。新错误不会自动加入。';
        this.saveDraft();
      } catch {
        if (current()) {
          this.diagnosticsNotice = '日志暂不可用，仍可提交文字反馈。';
        }
      } finally {
        if (generation === this.captureGeneration) {
          this.capabilityCheck = undefined;
          this.holdPreviewHeight = false;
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
    if (this.isSubmitting || (!this.submissionRecorded && !this.submissionUnknown) || !this.isCurrentSession() || this.destroyed) return;
    this.clearDraft();
    this.title = ''; this.content = ''; this.enteredContact = undefined; this.feedbackType = 'device';
    this.submissionRecorded = false; this.submissionStatus = undefined; this.diagnosticsReceipt = undefined;
    this.submissionUnknown = false;
    this.errorMessage = ''; this.isDone = false; this.includeDiagnostics = true;
    this.fillContact();
    this.diagnosticsSnapshot = null; this.diagnosticsPreview = ''; this.submittedDiagnosticsPreview = ''; this.diagnosticsNotice = '';
    this.saveDraft();
    void this.refreshDiagnostics();
  }

  returnToProfile(): void {
    void this.navController.navigateBack('/home/profile');
  }

  private isValidEmail(email: string): boolean {
    return email.length <= 320 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
  }

  private loadDraft(pending?: FeedbackSubmission): void {
    try {
      this.storedDraft = localStorage.getItem(this.draftStorageKey);
    } catch {
      // Reattach only the same session's in-flight form. The marker must
      // still match storage before the eventual receipt can change the draft.
      if (!pending) return;
      this.storedDraft = pending.draft;
    }
    try {
      const savedDraft = this.storedDraft;
      if (!savedDraft) return;
      const attached = pending?.draft === savedDraft;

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
      const contact = typeof draft.email === 'string' ? draft.email : '';
      if (contact || draft.contactCleared === true || draft.submissionRecorded === true || draft.submissionUnknown === true) {
        this.enteredContact = contact;
      }
      this.includeDiagnostics = draft.includeDiagnostics !== false;
      this.submissionRecorded = draft.submissionRecorded === true;
      if (this.submissionRecorded) {
        this.submissionStatus = draft.submissionStatus === 'partial' ? 'partial' : 'complete';
        this.diagnosticsReceipt = ['CONFIRMED','UNCONFIRMED','NOT_INCLUDED'].includes(draft.diagnosticsReceipt ?? '') ? draft.diagnosticsReceipt : 'UNCONFIRMED';
      }
      if (draft.diagnosticsSnapshot && this.keepDraftSnapshot(draft.submissionUnknown === true)) {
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
      else if (!attached && draft.submissionUnknown === true) this.showUncertainSubmission();
    } catch {
      console.warn('加载反馈草稿失败');
    }
  }

  // Opening an empty form also collects a preview. Don't carry that visit's
  // events into a future report, including empty drafts saved by older builds.
  private keepDraftSnapshot(submissionUnknown: boolean): boolean {
    return this.includeDiagnostics && (this.submissionRecorded || submissionUnknown
      || !!(this.title.trim() || this.content.trim() || this.enteredContact?.trim()));
  }

  private serializeDraft(submissionUnknown = this.submissionUnknown): string {
    const draft: FeedbackDraft = {
      ownerId: this.ownerId,
      feedbackType: this.feedbackType,
      title: this.title,
      content: this.content,
      // Opening a blank form must not persist profile data or retain an old preview.
      email: submissionUnknown || this.submissionRecorded ? this.email : this.enteredContact ?? '',
      contactCleared: this.ownerId && this.enteredContact === '' ? true : undefined,
      includeDiagnostics: this.includeDiagnostics,
      diagnosticsSnapshot: this.keepDraftSnapshot(submissionUnknown) ? this.diagnosticsSnapshot : null,
      submissionRecorded: this.submissionRecorded,
      submissionUnknown: submissionUnknown || undefined,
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

  private checkDraftMarker(marker: string | null, previous?: string | null): string | undefined {
    try {
      const saved = localStorage.getItem(this.draftStorageKey);
      if (saved === marker) return;
      if (saved === previous) {
        // Some WebViews silently ignore writes. Retain the previous version for retry.
        this.storedDraft = previous;
        return DRAFT_UNAVAILABLE;
      }
      return DRAFT_CHANGED;
    } catch {
      return DRAFT_UNAVAILABLE;
    }
  }

  private writeDraft(next: string | null, submitting = false): string | undefined {
    if (!this.isCurrentSession()) return DRAFT_CHANGED;
    // Merely opening, refreshing diagnostics or closing must not erase an
    // unscoped pre-upgrade draft or a different account's remaining draft.
    if (this.unrecognizedDraft && (submitting || (!this.title.trim() && !this.content.trim() && !this.enteredContact?.trim()))) {
      return DRAFT_CHANGED;
    }
    try {
      // Do not let a delayed acknowledgment or destroy overwrite a newer draft.
      // Even a matching submission marker may belong to a different open page.
      const current = localStorage.getItem(this.draftStorageKey);
      if (current !== this.storedDraft && (submitting || current !== next)) return DRAFT_CHANGED;
      if (next === null) localStorage.removeItem(this.draftStorageKey);
      else localStorage.setItem(this.draftStorageKey, next);
      this.storedDraft = next;
      // An ignored autosave would otherwise make our own last durable version
      // look like a competing draft on the next edit or submission.
      const error = this.checkDraftMarker(next, current);
      if (error) return error;
      this.unrecognizedDraft = false;
    } catch {
      console.warn('更新反馈草稿失败');
      return DRAFT_UNAVAILABLE;
    }
  }
}
