import {
  HttpClient,
  HttpContext,
  HttpErrorResponse,
  type HttpResponse,
} from '@angular/common/http';
import { Injectable, signal } from '@angular/core';
import { SecureStorage } from '@aparajita/capacitor-secure-storage';
import { Capacitor, type PluginListenerHandle } from '@capacitor/core';
import { Ntfy, type NtfyMessage, type NtfyStartOptions, type NtfyStatus } from 'capacitor-ntfy';
import { Subject, Subscription, firstValueFrom, from, skip, timeout } from 'rxjs';

import { API } from '../../configs/api.config';
import { GATEWAY_NO_AUTH_REPLAY } from '../injectable/server.interceptor';
import { NTFY_CONFIG } from '../../configs/ntfy.config';
import { GatewayHttpError } from '../model/response.model';
import { AppVisibilityService } from './app-visibility.service';
import { AuthSessionScope, captureAuthSessionScope, getAuthSessionBinding, isAuthSessionScopeCurrent } from './auth-session-scope';
import { DataService } from './data.service';
import { normalizeMessageId } from './message-deep-link';
import { recoverAndroidAlarm } from './android-alarm-recovery';
import {
  ALARM_PREVIEW_BUDGET_MS, listenForAlarmPreviews, previewAndroidAlarm, previewCard, validPreviewInstallation,
} from './android-alarm-preview';
import { bindAlarmPreviewGrant, clearAlarmPreviewGrant } from './android-alarm-preview-grant';
import { androidMessageAlerts } from './android-message-alerts';

type InstallationState =
  | 'provisioning'
  | 'active'
  | 'revoke_pending'
  | 'revoked';

interface NtfyCredentials {
  baseUrl: string;
  username: string;
  topic: string;
  token: string;
}

interface InstallationData {
  installation: {
    id: string;
    installationId: string;
    platform: 'android';
    state: InstallationState;
  };
  ntfy?: NtfyCredentials;
}

interface InstallationEnvelope {
  status: number;
  data: InstallationData;
}

interface StoredInstallation {
  scope?: AuthSessionScope;
  ownerAccountId: string;
  installationId: string;
  idempotencyKey: string;
  serverInstallationId?: string;
  state: InstallationState;
  ntfy?: NtfyCredentials;
  manualReviewRequired?: true;
}

interface LegacyStoredInstallation extends StoredInstallation {
  version: 1;
}

interface PendingCleanup {
  manualReviewRequired?: true;
  scope?: AuthSessionScope;
  ownerAccountId: string;
  installationId: string;
  idempotencyKey: string;
  serverInstallationId?: string;
}

interface StoredInstallationState {
  version: 2;
  current: StoredInstallation | null;
  pendingCleanup: PendingCleanup[];
}

interface ErrorInfo {
  status: number;
  code: string;
  retryAfterMs: number | null;
}

const NOTIFICATION_IO_TIMEOUT_MS = 10_000;
const REVIEW_WAIT_MS = 1_000;
const NOTIFICATION_RECOVERY_TIMEOUT_MS = 20_000;

interface StreamBinding {
  credentials: NtfyCredentials;
  epoch: number;
}

interface VerifiedStream extends StreamBinding {
  previewsAllowed: boolean;
  startReview?: { record: StoredInstallation; revision: number; done: Promise<boolean> };
}

interface StreamOpening extends StreamBinding {
  reviewing: boolean;
  revision: number;
  record: StoredInstallation;
  ids: Set<string>;
  recheck: boolean;
  wasLive: boolean;
  previewReady: Subject<VerifiedStream>;
}

interface RecoverableSubscription {
  rejection?: 'ntfy HTTP 401' | 'ntfy HTTP 403';
  origin: string;
  topic: string;
  cursor?: string;
}

interface PausedTap {
  messageId?: string;
  returnRevision?: number;
  onReturn?: (messageId: string) => void;
  sequence: number;
  sameInstallation: () => boolean;
}

interface TapRead {
  revision: number;
  sequence: number;
  sameInstallation: () => boolean;
  paused?: PausedTap;
  afterRead?: () => void;
}

@Injectable({ providedIn: 'root' })
export class NtfyService {
  private static readonly LOGOUT_REVOKE_WAIT_MS = 2000;
  private initialized = false;
  private initializing: Promise<void> | null = null;
  private visibilityWatch?: Subscription;
  private grantOwnerWatch?: Subscription;
  private knownGrantOwner: string | null = null;
  private statusRevision = 0;
  // A native read has a shorter lifetime than the user's opportunity to
  // retry a cancelled route. Only an uninterrupted recheck keeps this visit.
  private tapVisit = 0;
  private readonly pending = signal(false);
  readonly confirmationPending = this.pending.asReadonly();
  private permissionInFlight: Promise<void> | null = null;
  private nativeStartInFlight: Promise<void> | null = null;
  private disabledStop?: Promise<void>;
  private storageReady: Promise<void> | null = null;
  private storageLoaded = false;
  private removeLegacyAfterWrite = false;
  private verifiedStream: VerifiedStream | null = null;
  // The native worker announces reconnecting before it knows the HTTP result.
  // Keep one opportunity to recheck a previously verified stream across that gap.
  private readonly rejectionChecks = new WeakMap<NtfyCredentials, number>();
  private checkingRejection?: { revision: number; error: string; cursor?: string };
  // A paused stream can lose its live proof before the foreground status
  // read. Keep a hint for reconciliation only, never for accepting a tap.
  private pausedStream: { credentials: NtfyCredentials; epoch: number } | null = null;
  private interruptedStream: { credentials: NtfyCredentials; epoch: number } | null = null;
  private opening: StreamOpening | null = null;
  private readonly tapReads = new Set<TapRead>();
  private readonly previewTickets = new Set<string>();
  private readonly submittedPreviews = new Set<string>();
  private alarmCheckRevision?: number;
  private tapReadSequence = 0;
  private lastDeliveredTap = 0;
  private pausedTap?: PausedTap;
  private storedInstallation: StoredInstallation | null = null;
  private pendingCleanup: PendingCleanup[] = [];
  private storageMutation: Promise<void> = Promise.resolve();
  private readonly unsubmitted = new WeakSet<StoredInstallation>();
  private provisionInFlight: Promise<boolean> | null = null;
  private provisionAccountId: string | null = null;
  private provisionSessionEpoch: number | null = null;
  private revokeInFlight: Promise<boolean> | null = null;
  private logoutInFlight: Promise<boolean> | null = null;
  private logoutEpoch: number | null = null;
  private sessionCleanupInFlight: Promise<void> | null = null;
  private listeners: PluginListenerHandle[] = [];
  private subscriptions: Subscription[] = [];
  private observedSessionEpoch: number;
  private awaitingAuthCommit: number | null = null;
  private userDataReadyEpoch: number | null;
  private userDataResetEpoch: number | null;
  private readonly seenMessageIds = new Set<string>();
  private readonly messageIdSubject = new Subject<string>();
  private readonly inboxRecoverySubject = new Subject<() => boolean>();
  private readonly notificationActionSubject = new Subject<string>();

  readonly messageIds$ = this.messageIdSubject.asObservable();
  // A recovered stream may have no new IDs. Recheck ownership at the queued GET.
  readonly inboxRecovered$ = this.inboxRecoverySubject.asObservable();
  readonly notificationActions$ = this.notificationActionSubject.asObservable();

  constructor(
    private readonly http: HttpClient,
    private readonly dataService: DataService,
    private readonly visibility: AppVisibilityService,
  ) {
    this.observedSessionEpoch = dataService.sessionEpoch;
    this.userDataReadyEpoch = null;
    this.userDataResetEpoch = dataService.userDataLoader.value
      ? null
      : dataService.sessionEpoch;
  }

  async init(): Promise<void> {
    if (this.initializing) return this.initializing;
    if (this.initialized || Capacitor.getPlatform() !== 'android') return;
    if (!NTFY_CONFIG.enabled) {
      // An update may inherit a native subscription. Stop locally without
      // touching credentials, cleanup intent, permissions, or closed HTTP APIs.
      await (this.disabledStop ??= Ntfy.stop().then(() => undefined, () => undefined));
      return;
    }

    // A failed installation read must not disable the logout/switch fence.
    // Keep this small observer across startup retries, like the visibility watch.
    if (!this.grantOwnerWatch) {
      const duringStartup = () => { if (!this.initialized) this.checkGrantOwner(); };
      this.grantOwnerWatch = this.dataService.authDataChanged.subscribe(duringStartup);
      this.grantOwnerWatch.add(this.dataService.authRestoreCompleted.subscribe(duringStartup));
    }

    // Install this observer before the first native read. A temporary bridge
    // failure must not also remove the only opportunity to try on return.
    this.visibilityWatch ??= this.visibility.active.pipe(skip(1)).subscribe(active => {
      // Android removes the click before the WebView receives its reply.
      // Hand off just the latest in-flight read to this one pause/resume pair.
      const pausedTap = active ? this.pausedTap : undefined;
      this.invalidateStatus();
      if (!active) {
        this.pausedStream = this.verifiedStream;
        this.interruptedStream = null; // Foreground already refreshes the inbox.
        const latest = Array.from(this.tapReads).find(tap =>
          tap.revision + 1 === this.statusRevision && tap.sequence === this.tapReadSequence);
        if (latest && this.pausedStream && this.dataService.isAuthCommitted && latest.sameInstallation()) {
          latest.paused = { sequence: latest.sequence, sameInstallation: latest.sameInstallation };
          this.pausedTap = latest.paused;
        }
      } else if (this.initialized) {
        this.handleAuthStateChanged(pausedTap);
      } else if (this.isAndroid()) {
        void this.retryStartupOnReturn().catch(() => this.pending.set(true));
      }
    });
    this.initializing = this.initializeAndroid();
    try { await this.initializing; }
    finally { this.initializing = null; }
  }

  private async retryStartupOnReturn(): Promise<void> {
    // A failed registration may still be removing its partial listeners.
    // Join that cleanup before deciding whether this visit needs a retry.
    if (this.initializing) await this.initializing;
    if (!this.initialized && this.visibility.active.value && this.isAndroid()) await this.init();
  }

  private async initializeAndroid(): Promise<void> {
    this.pending.set(true);
    let listening = true;
    try {
      await this.loadStoredInstallation();
      this.listeners.push(
        await Ntfy.addListener('messageReceived', (message) => {
          if (listening) this.handleMessage(message);
        }),
      );
      this.listeners.push(await Ntfy.addListener('notificationAction', () => {
        if (!listening) return;
        if (this.verifiedStream) void this.consumeNotificationAction();
        else this.nativeStateChanged('tap');
      }));
      try {
        this.listeners.push(await Ntfy.addListener('statusChanged', status => {
          if (listening) this.nativeStateChanged(status);
        }));
      } catch { /* Older shells can still recheck the subscription on foreground. */ }
      // Restoration can complete between service construction and native init.
      // Do not treat that first restored epoch as a logout.
      this.observedSessionEpoch = this.dataService.sessionEpoch;
      this.userDataResetEpoch = this.observedSessionEpoch;
      this.subscriptions.push(
        this.dataService.authDataChanged.subscribe(() => this.handleAuthDataChanged()),
        this.dataService.authCommitCompleted.subscribe(epoch => {
          if (this.awaitingAuthCommit !== epoch || this.dataService.sessionEpoch !== epoch
            || !this.dataService.isAuthCommitted) return;
          this.awaitingAuthCommit = null;
          this.handleAuthStateChanged();
        }),
        this.dataService.authRestoreCompleted.pipe(skip(1)).subscribe(ready => {
          if (ready) {
            this.observedSessionEpoch = this.dataService.sessionEpoch;
            this.handleAuthStateChanged();
          }
        }),
        this.dataService.userDataLoader.pipe(skip(1)).subscribe(loaded => this.handleUserDataStateChanged(loaded)),
      );
      this.initialized = true;
      this.checkGrantOwner();
      // The plugin can drain a pending offer on registration. Let that event
      // join the current opening without awaiting a bridge response first.
      const resuming = this.resumeSubscription();
      void listenForAlarmPreviews((value, claimRequired) => {
        if (listening) void this.handleAlarmPreview(value, claimRequired).catch(() => undefined);
      }).then(async handle => {
        if (!handle) return;
        if (listening) this.listeners.push(handle);
        else await handle.remove();
      }).catch(() => undefined);
      await resuming;
    } catch {
      // Callbacks can outlive a rejected remove() or already be in flight.
      listening = false;
      this.initialized = false;
      this.invalidateStatus();
      this.clearVerifiedStream();
      this.pausedStream = null;
      this.interruptedStream = null;
      this.subscriptions.splice(0).forEach((subscription) => subscription.unsubscribe());
      await this.removeListeners();
    }
  }

  // An inherited Android stream belongs to the native shell. start() writes
  // configuration and disconnects a running stream. Inspect before acting.
  private async resumeSubscription(pausedTap?: PausedTap): Promise<void> {
    const accountId = this.currentAccountId();
    const epoch = this.dataService.sessionEpoch;
    // Token renewal and user-data refresh can both fire during the same
    // native open. Keep its buffered IDs and one-shot tap in that case.
    // A consumed recovery window cannot be reacquired on a same-account
    // refresh. Coalesce that read without blocking the foreground on HTTP.
    const verifying = this.alarmCheckRevision === this.statusRevision || this.hasTapRead(this.statusRevision);
    const reading = this.opening?.revision === this.statusRevision ? this.opening :
      verifying ? this.verifiedStream : null;
    if (reading && reading.epoch === epoch && this.storedInstallation?.ntfy === reading.credentials
      && this.storedInstallation.ownerAccountId === accountId && this.matchesScope(this.storedInstallation)) return;
    if (!accountId) { this.invalidateStatus(); this.pending.set(true); return; }
    const revision = ++this.statusRevision;
    // Login publishes the in-memory identity before secure storage commits.
    if (!this.dataService.isAuthCommitted) {
      // Even a temporary change of account or region retires an existing retry.
      const installation = this.storedInstallation;
      if (installation?.ownerAccountId !== accountId || !this.matchesScope(installation)) this.tapVisit++;
      this.awaitingAuthCommit = epoch;
      return;
    }
    this.awaitingAuthCommit = null;
    const current = () => revision === this.statusRevision && this.visibility.active.value
      && this.isCurrentSession(accountId, epoch) && !this.revokeInFlight
      && !this.sessionCleanupInFlight && !this.nativeStartInFlight;
    if (!current()) return;
    if (this.provisionInFlight) {
      await this.provisionInFlight;
      if (!current()) return;
    }
    const record = this.storedInstallation;
    const previous = this.verifiedStream;
    this.clearVerifiedStream();
    this.pending.set(true);
    if (record && (record.ownerAccountId !== accountId || !this.matchesScope(record))) return;
    if (record?.state === 'revoked' || record?.state === 'revoke_pending') return;
    if (record?.state === 'active' && record.ntfy) {
      // Android exposes neither the secret nor an explicit disabled bit.
      // Never replay an inherited token or restart a possibly disabled stream.
      if (record.scope) {
        // A profile refresh temporarily clears the verified destination. Keep
        // only a handoff hint, scoped to this read and this foreground visit.
        const wasLive = !this.pausedStream && previous?.epoch === epoch && previous.credentials === record.ntfy;
        await this.verifyNativeStream(record, record.ntfy, epoch, false, wasLive, undefined, pausedTap);
      }
      return;
    }
    try {
      const pending = this.pendingCleanup.filter(item => item.ownerAccountId === accountId && this.matchesScope(item));
      const previous = pending[0];
      // Only finish an interrupted logout for a known installation in this account and region.
      if (previous && (record || pending.length !== 1 || !previous.scope || previous.manualReviewRequired
        || !previous.serverInstallationId || !/^[A-Za-z0-9_-]{1,128}$/.test(previous.serverInstallationId))) return;
      const readStopped = async () => {
        const status = await firstValueFrom(from(Ntfy.getStatus()).pipe(timeout(NOTIFICATION_IO_TIMEOUT_MS)));
        return current() && record === this.storedInstallation && status.state === 'stopped'
          && status.running === false && status.connected === false ? status : null;
      };
      let status = await readStopped();
      if (status?.notificationPermission === 'prompt') {
        if (!await this.preparePermission(accountId, epoch) || !current()) return;
        status = await readStopped();
      }
      if (status?.notificationPermission !== 'granted' || await androidMessageAlerts.blocked()
        || !current() || record !== this.storedInstallation) return;
      if (previous) {
        const cleanup = this.cleanupPendingRecord(previous, accountId, epoch);
        // A completed revocation is not a successful registration. Check the native state again.
        await this.trackProvision(accountId, epoch, cleanup.then(() => false));
        if (await cleanup && current()) await this.resumeSubscription();
        return;
      }
      // Logout stops the native stream but can leave its destination and cursor.
      if (status.baseUrl !== undefined || status.topics !== undefined || status.lastMessageId !== undefined
        || record?.manualReviewRequired) {
        await this.recoverSubscription(status, accountId, epoch, revision);
      } else {
        await this.ensureInstallation();
      }
    } catch { /* A status timeout or an older bridge leaves native state intact. */ }
  }

  private connectedTo(status: NtfyStatus, credentials: NtfyCredentials): boolean {
    return status?.running === true && status.connected === true && status.state === 'connected'
      && this.matchesDestination(status, credentials);
  }

  private matchesDestination(status: NtfyStatus, credentials: NtfyCredentials): boolean {
    if (typeof status.baseUrl !== 'string' || !Array.isArray(status.topics)
      || status.topics.length !== 1 || status.topics[0] !== credentials.topic) return false;
    try {
      const url = new URL(status.baseUrl);
      return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash
        && url.pathname === '/' && url.origin === new URL(credentials.baseUrl).origin;
    } catch { return false; }
  }

  private invalidateStatus(): void {
    this.opening?.previewReady.complete();
    this.pausedTap = undefined;
    this.statusRevision++;
    this.tapVisit++;
  }

  // Native status only identifies a destination. Pin the authenticated record and
  // credential values as well, including rotations that reuse the same object.
  private captureInstallation(record: StoredInstallation, credentials: NtfyCredentials) {
    const { ownerAccountId, installationId, idempotencyKey, serverInstallationId } = record;
    const expected = { ownerAccountId, installationId, idempotencyKey, scope: record.scope && { ...record.scope } };
    const { username, token, baseUrl, topic } = credentials;
    return () => this.storedInstallation === record && record.state === 'active'
      && !!record.scope && this.matchesScope(record) && this.sameInstallation(record, expected)
      && record.serverInstallationId === serverInstallationId && record.ntfy === credentials
      && credentials.username === username && credentials.token === token
      && credentials.baseUrl === baseUrl && credentials.topic === topic;
  }

  // A recovery intent can survive the authenticated active reply. Only a fresh
  // native confirmation for that exact active installation can retire its flag.
  private pendingReview(
    record: StoredInstallation | null, credentials: NtfyCredentials, epoch: number, revision: number,
    live: () => boolean = () => true,
  ) {
    if (!record?.manualReviewRequired || !record.scope || !this.validCredentials(credentials)
      || !validPreviewInstallation(record.installationId, record.serverInstallationId)
      || !/^blinker_[0-9a-f]{32}$/.test(credentials.topic)) return;
    const matches = this.captureInstallation(record, credentials);
    const current = () => live() && this.statusRevision === revision && this.initialized && this.isAndroid()
      && this.visibility.active.value && this.dataService.isAuthCommitted && this.isCurrentSession(record.ownerAccountId, epoch)
      && matches() && record.manualReviewRequired === true && !this.unsubmitted.has(record)
      && !this.sessionCleanupInFlight && !this.revokeInFlight && !this.removeLegacyAfterWrite
      && !this.pendingCleanup.some(item => item.ownerAccountId === record.ownerAccountId && this.matchesScope(item));
    if (!current()) return;
    return async (status: NtfyStatus) => {
      let expired = false;
      const deadline = performance.now() + REVIEW_WAIT_MS;
      const confirmed = () => current() && status.notificationPermission === 'granted'
        && this.connectedTo(status, credentials) && !expired && performance.now() < deadline;
      try {
        if (!confirmed()) return false;
        const write = this.mutateStorage(async () => {
          if (!confirmed()) return false;
          const clean = { ...record, ntfy: { ...credentials } };
          delete clean.manualReviewRequired;
          await this.writeStorage(clean);
          // A slow write still owns the storage slot. Restore the restriction if
          // its authorization expired, without overwriting another installation.
          if (confirmed()) {
            delete record.manualReviewRequired;
            return true;
          }
          if (this.storedInstallation === record && record.manualReviewRequired) await this.writeStorage(record);
          return false;
        });
        // Limit only the optional review wait, never the serialized native write.
        return await firstValueFrom(from(write).pipe(timeout(REVIEW_WAIT_MS)));
      } catch {
        expired = true;
        return false;
      }
    };
  }

  private confirmStream(credentials: NtfyCredentials, epoch: number, status: NtfyStatus, continued = false): VerifiedStream {
    if (!continued) this.tapVisit++;
    this.verifiedStream = { credentials, epoch, previewsAllowed: status.notificationPermission === 'granted' };
    this.rejectionChecks.set(credentials, epoch);
    this.pausedStream = null;
    this.pending.set(false);
    return this.verifiedStream;
  }

  private clearVerifiedStream(): void {
    this.verifiedStream = null;
    this.submittedPreviews.clear();
  }

  private noteInterruption(status: NtfyStatus | null, credentials: NtfyCredentials, epoch: number, fromRead = false): void {
    if (!this.visibility.active.value || status?.running !== true || status.connected !== false
      || !this.matchesDestination(status, credentials)) return;
    // Android may go straight from connected to connecting on a network handoff.
    // Only an owned getStatus reply may join a background interruption to
    // the last verified subscription. An event alone cannot revive a visit.
    const previous = this.verifiedStream ?? (fromRead ? this.pausedStream : null);
    const activeRead = this.opening;
    const handoff = status.state === 'connecting' && (
      (previous?.epoch === epoch && previous.credentials === credentials)
      || (activeRead?.wasLive && activeRead.revision === this.statusRevision
        && activeRead.epoch === epoch && activeRead.credentials === credentials));
    if (handoff || status.state === 'waitingForNetwork' || status.state === 'reconnecting') {
      this.interruptedStream = { credentials, epoch };
    }
  }

  // An Android stream can reconnect without a new foreground or login event.
  // Never use an event as proof of ownership or as permission to provision.
  private nativeStateChanged(status: NtfyStatus | 'tap' | null, message?: NtfyMessage): void {
    const record = this.storedInstallation;
    const epoch = this.dataService.sessionEpoch;
    if (!this.initialized || !this.isAndroid() || this.sessionCleanupInFlight || this.revokeInFlight
      || record?.state !== 'active' || !record.scope || !record.ntfy
      || !this.isCurrentSession(record.ownerAccountId, epoch) || !this.matchesScope(record)) return;
    const credentials = record.ntfy;
    if (message) {
      if (!this.currentMessageId(message, { credentials, epoch })) return;
    } else if (status !== 'tap' && (!status || !this.connectedTo(status, credentials))) {
      const reconnecting = status?.state === 'reconnecting' && status.running === true && status.connected === false
        && status.notificationPermission === 'granted' && this.matchesDestination(status, credentials);
      // Another native retry can arrive during the installation's 202 wait.
      // Coalesce only the same transition. Each poll still rereads the native
      // status, cursor and permission before sending anything.
      const checking = this.checkingRejection;
      if (reconnecting && checking?.revision === this.statusRevision && checking.cursor === status.lastMessageId
        && (status.lastError === undefined || checking.error === status.lastError)) return;
      this.noteInterruption(status, credentials, epoch);
      this.invalidateStatus();
      this.opening = null;
      this.clearVerifiedStream();
      this.pending.set(true);
      if (reconnecting && (status.lastError === 'ntfy HTTP 401' || status.lastError === 'ntfy HTTP 403')
        && this.visibility.active.value && this.dataService.isAuthCommitted && !this.provisionInFlight
        && !this.nativeStartInFlight && !this.permissionInFlight && this.rejectionChecks.get(credentials) === epoch) {
        this.rejectionChecks.delete(credentials);
        void this.verifyNativeStream(record, credentials, epoch, false, false,
          { error: status.lastError, cursor: status.lastMessageId });
      }
      return;
    }
    if (!this.visibility.active.value
      || (this.verifiedStream?.epoch === epoch && this.verifiedStream.credentials === credentials)) return;
    const opening = this.opening;
    if (opening?.revision === this.statusRevision && opening.credentials === credentials && opening.epoch === epoch) {
      // The native read may already have captured a disconnected state before
      // delivering this event. Coalesce overlapping hints into one follow-up.
      opening.recheck = true;
      return;
    }
    void this.verifyNativeStream(record, credentials, epoch, !!message || status === 'tap');
  }

  private async verifyNativeStream(
    record: StoredInstallation, credentials: NtfyCredentials, epoch: number, deliveryHint = false, wasLive = false,
    rejection?: { error: string; cursor?: string }, pausedTap?: PausedTap,
  ): Promise<void> {
    this.opening?.previewReady.complete();
    const revision = ++this.statusRevision;
    const review = this.pendingReview(record, credentials, epoch, revision);
    const opening: StreamOpening = {
      revision, record, credentials, epoch, ids: new Set<string>(), recheck: false, wasLive,
      reviewing: !!review, previewReady: new Subject<VerifiedStream>(),
    };
    this.opening = opening;
    if (rejection) this.checkingRejection = { revision: opening.revision, ...rejection };
    const current = () => this.statusRevision === opening.revision && this.storedInstallation === record
      && this.visibility.active.value && this.isCurrentSession(record.ownerAccountId, epoch)
      && !this.sessionCleanupInFlight && !this.revokeInFlight && record.state === 'active'
      && !!record.scope && this.matchesScope(record) && record.ntfy === credentials;
    try {
      // An open, message or tap can arrive before the bridge rejects a read.
      // Keep that hint for one fresh check. A timeout still ends this opening
      // because the original native read may not have completed.
      const read = () => firstValueFrom(from(Ntfy.getStatus().then(
        status => ({ status, rejected: false }),
        () => ({ status: null, rejected: true }),
      )).pipe(timeout(NOTIFICATION_IO_TIMEOUT_MS)));
      const first = await read();
      let snapshot = first.status;
      if (!current()) return;
      this.noteInterruption(snapshot, credentials, epoch, true);
      const wasOffline = snapshot?.running === true && snapshot.connected === false
        && this.matchesDestination(snapshot, credentials);
      // A scoped message or tap signal may be the only hint after a reconnect.
      // Only a rejected read gets this allowance. A lone open or an actual
      // offline snapshot still requires another hint, and no tap is consumed
      // until the native destination has been verified.
      const recheck = first.rejected ? deliveryHint || opening.recheck : wasOffline && opening.recheck;
      if (recheck) {
        // An earlier failed read cannot lend its tickets to a subsequent check.
        opening.previewReady.complete();
        opening.previewReady = new Subject<VerifiedStream>();
        snapshot = (await read()).status;
        if (!current()) return;
        this.noteInterruption(snapshot, credentials, epoch, true);
      }
      if (!snapshot || !this.connectedTo(snapshot, credentials)) {
        opening.previewReady.complete();
        if (snapshot?.state === 'reconnecting') {
          if (rejection && (rejection.error !== snapshot.lastError || rejection.cursor !== snapshot.lastMessageId)) return;
          this.opening = null;
          if (snapshot.lastError === 'ntfy HTTP 401' || snapshot.lastError === 'ntfy HTTP 403') {
            this.rejectionChecks.delete(credentials);
            this.checkingRejection = { revision: opening.revision, error: snapshot.lastError, cursor: snapshot.lastMessageId };
          }
          await this.recoverSubscription(snapshot, record.ownerAccountId, epoch, opening.revision);
        }
        return;
      }
      // A second read may have recovered after a disconnect or bridge error.
      // It can authorize new taps, never resurrect an earlier retry.
      if (review) {
        await review(snapshot);
        if (!current()) return;
      }
      const verified = this.confirmStream(credentials, epoch, snapshot, wasLive && !recheck);
      this.prepareNativePreview(verified, record);
      opening.previewReady.next(verified);
      opening.previewReady.complete();
      const interrupted = this.interruptedStream;
      this.interruptedStream = null;
      if (interrupted?.epoch === epoch && interrupted.credentials === credentials) {
        this.inboxRecoverySubject.next(current);
      }
      // An open and its first message can arrive in the same native dispatch.
      for (const id of opening.ids) {
        if (!current()) return;
        this.emitMessageId(id);
      }
      const lastTap = this.lastDeliveredTap;
      if (current()) await this.consumeNotificationAction(
        recheck || snapshot.notificationPermission !== 'granted' ? undefined : pausedTap,
      );
      // A gap can start and end while the WebView is paused. Only the
      // subscription worker has proof of that interval. Consult it on a
      // verified resume too, but never synthesize a gap on initial login.
      const serverInstallationId = record.serverInstallationId;
      const installationId = record.installationId;
      if (serverInstallationId && snapshot?.notificationPermission === 'granted'
        && NTFY_CONFIG.showNotifications && !record.manualReviewRequired && this.isAndroid()) {
        const authorized = () => current() && this.dataService.isAuthCommitted
          && this.verifiedStream?.credentials === credentials && this.verifiedStream.epoch === epoch
          && this.lastDeliveredTap === lastTap && !record.manualReviewRequired
          && !this.hasTapRead(opening.revision)
          && record.serverInstallationId === serverInstallationId && record.installationId === installationId;
        const checkGap = () => {
          if (!authorized()) return;
          this.alarmCheckRevision = opening.revision;
          void recoverAndroidAlarm(this.http, {
            baseUrl: credentials.baseUrl, topic: credentials.topic, installationId, serverInstallationId,
          }, authorized, id => this.seenMessageIds.has(id)).finally(() => {
            if (this.alarmCheckRevision === opening.revision) this.alarmCheckRevision = undefined;
          });
        };
        // A delayed click has priority, but an empty or failed read should
        // leave this verified return eligible for its original gap check.
        const returningTap = Array.from(this.tapReads).find(tap => tap.paused?.returnRevision === opening.revision);
        if (returningTap) returningTap.afterRead = checkGap;
        else checkGap();
      }
    } catch { /* Keep pending until another native event or foreground. */ }
    finally {
      opening.previewReady.complete();
      if (this.opening === opening) this.opening = null;
      if (this.checkingRejection?.revision === opening.revision) this.checkingRejection = undefined;
    }
  }

  // A stopped destination may outlive logout. A running stream is eligible
  // only for renewal of the exact installation after an explicit rejection.
  private recoverableSubscription(status: NtfyStatus): RecoverableSubscription | null {
    if (status.notificationPermission !== 'granted') return null;
    const rejection = status.state === 'reconnecting' && status.running === true && status.connected === false
      && (status.lastError === 'ntfy HTTP 401' || status.lastError === 'ntfy HTTP 403') ? status.lastError : undefined;
    if (!rejection && (status.state !== 'stopped' || status.running !== false || status.connected !== false)) return null;
    if (!rejection && status.baseUrl === undefined && status.topics === undefined && status.lastMessageId === undefined) {
      return { origin: '', topic: '' };
    }
    if (typeof status.baseUrl !== 'string' || !Array.isArray(status.topics) || status.topics.length !== 1
      || typeof status.topics[0] !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(status.topics[0])) return null;
    const url = new URL(status.baseUrl);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') return null;
    if (rejection && status.lastMessageId !== undefined
      && (typeof status.lastMessageId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(status.lastMessageId))) return null;
    return { origin: url.origin, topic: status.topics[0], cursor: status.lastMessageId, rejection };
  }

  private async recoverSubscription(status: NtfyStatus, account: string, epoch: number, revision: number): Promise<void> {
    const previous = this.recoverableSubscription(status);
    if (!previous || this.provisionInFlight || !this.dataService.isAuthCommitted) return;
    let record = this.storedInstallation;
    const renew = !!previous.rejection;
    if (record && (!record.scope || !this.matchesScope(record) || record.ownerAccountId !== account)) return;
    if (renew) {
      if (record?.state !== 'active' || !record.ntfy || !record.serverInstallationId
        || !/^[A-Za-z0-9_-]{1,128}$/.test(record.serverInstallationId)
        || !this.matchesDestination(status, record.ntfy)) return;
    } else if (record && record.state !== 'provisioning') return;

    const scope = captureAuthSessionScope();
    const deadline = performance.now() + NOTIFICATION_RECOVERY_TIMEOUT_MS;
    const wall = Date.now() + NOTIFICATION_RECOVERY_TIMEOUT_MS;
    const current = () => performance.now() < deadline && Date.now() < wall
      && this.pending() && this.isAndroid() && this.visibility.active.value
      && this.statusRevision === revision && this.isCurrentSession(account, epoch)
      && isAuthSessionScopeCurrent(scope) && this.storedInstallation === record
      && !this.pendingCleanup.some(item => item.ownerAccountId === account && this.matchesScope(item))
      && !this.revokeInFlight && !this.sessionCleanupInFlight && !this.nativeStartInFlight && !this.permissionInFlight;
    const unchanged = async () => {
      if (!current()) return false;
      const [snapshot, permission] = await firstValueFrom(from(Promise.all([
        Ntfy.getStatus(), Ntfy.getNotificationPermission(),
      ])).pipe(timeout(NOTIFICATION_IO_TIMEOUT_MS)));
      const fresh = this.recoverableSubscription(snapshot);
      return permission.state === 'granted' && !!fresh && previous.origin === fresh.origin
        && previous.topic === fresh.topic && previous.cursor === fresh.cursor && previous.rejection === fresh.rejection;
    };

    const recover = async () => {
      if (renew && await androidMessageAlerts.blocked()) return false;
      for (let attempt = 0; attempt <= NTFY_CONFIG.provisionRetryDelaysMs.length; attempt++) {
        if (!await unchanged() || !current()) return false;
        if (!record) {
          await this.mutateStorage(async () => {
            if (!current()) return;
            record = await this.saveCurrent({ ...this.newRecord(account), manualReviewRequired: true });
            this.unsubmitted.add(record);
          });
        }
        if (!current() || !record) return false;
        this.unsubmitted.delete(record);
        const response = await this.postInstallation(record, new HttpContext().set(GATEWAY_NO_AUTH_REPLAY, true));
        const serverId = response.installation.id;
        if (record.serverInstallationId && serverId !== record.serverInstallationId) return false;
        if (!current()) {
          await this.rememberInstallationId(record, serverId);
          return false;
        }
        if (response.installation.state === 'provisioning') {
          if (!record.serverInstallationId) {
            await this.mutateStorage(async () => {
              if (current()) record = await this.saveCurrent({ ...record!, serverInstallationId: serverId });
            });
          }
          if (!current() || attempt === NTFY_CONFIG.provisionRetryDelaysMs.length) return false;
          await this.delay(Math.max(2_000, NTFY_CONFIG.provisionRetryDelaysMs[attempt]));
          continue;
        }
        const credentials = response.ntfy;
        if (!credentials || (previous.origin && new URL(credentials.baseUrl).origin !== previous.origin)) return false;
        if (renew) {
          if (!record.ntfy || credentials.topic !== previous.topic || credentials.username !== record.ntfy.username
            || credentials.baseUrl !== record.ntfy.baseUrl || credentials.token === record.ntfy.token) return false;
        } else if (credentials.topic === previous.topic) {
          // Android uses the saved cursor before initialSince. Never resume another account's stream.
          return false;
        }
        if (!await unchanged() || !current()) {
          await this.rememberInstallationId(record, serverId);
          return false;
        }
        const intent = record;
        await this.mutateStorage(async () => {
          if (!current()) return;
          record = await this.saveCurrent({ ...intent, serverInstallationId: serverId, state: 'active', ntfy: credentials });
        });
        if (!await unchanged().catch(() => false) || !current()) {
          // No native start took place. Retry the same operation on a later foreground visit.
          if (record !== intent) {
            await this.mutateStorage(async () => {
              if (this.storedInstallation !== record) return;
              record = await this.saveCurrent(renew ? intent : { ...intent, serverInstallationId: serverId });
            });
          }
          return false;
        }
        return this.startSubscription(credentials, account, epoch, true);
      }
      return false;
    };
    await this.trackProvision(account, epoch, recover().catch(() => false));
  }

  // An authenticated installation reply can arrive after logout. Keep only
  // the server ID for the exact existing operation, never resurrect an old one.
  private rememberInstallationId(sent: StoredInstallation, serverId: string): Promise<void> {
    return this.mutateStorage(async () => {
      const current = this.storedInstallation;
      if (current && this.sameInstallation(current, sent)) {
        if (!current.serverInstallationId) await this.saveCurrent({ ...current, serverInstallationId: serverId });
        return;
      }
      const pending = this.pendingCleanup.find(item => this.sameInstallation(item, sent));
      if (!pending || pending.serverInstallationId) return;
      this.upsertPendingCleanup({ ...pending, serverInstallationId: serverId });
      await this.writeStorage();
    });
  }

  ensureInstallation(): Promise<boolean> {
    if (!this.isAndroid() || !this.visibility.active.value || this.nativeStartInFlight || !this.dataService.auth?.accessToken) {
      return Promise.resolve(false);
    }
    if (this.logoutEpoch === this.dataService.sessionEpoch) return Promise.resolve(false);
    if (this.revokeInFlight) {
      return this.revokeInFlight.then(() => this.ensureInstallation());
    }
    if (this.sessionCleanupInFlight) {
      return this.sessionCleanupInFlight.then(() => this.ensureInstallation(), () => false);
    }
    const accountId = this.currentAccountId();
    if (!accountId) return Promise.resolve(false);
    const sessionEpoch = this.dataService.sessionEpoch;
    if (this.provisionInFlight) {
      if (
        this.provisionAccountId === accountId
        && this.provisionSessionEpoch === sessionEpoch
      ) {
        return this.provisionInFlight;
      }
      return this.provisionInFlight.then(() => this.ensureInstallation());
    }

    if (this.storedInstallation?.manualReviewRequired) return Promise.resolve(false);
    return this.trackProvision(accountId, sessionEpoch, this.provision(accountId, sessionEpoch).catch(() => false));
  }

  private trackProvision(accountId: string, sessionEpoch: number, task: Promise<boolean>): Promise<boolean> {
    const tracked = task.finally(() => {
      if (this.provisionInFlight === tracked) {
        this.provisionInFlight = null;
        this.provisionAccountId = null;
        this.provisionSessionEpoch = null;
      }
    });
    this.provisionAccountId = accountId;
    this.provisionSessionEpoch = sessionEpoch;
    this.provisionInFlight = tracked;
    return tracked;
  }

  revokeForLogout(): Promise<boolean> {
    if (!this.isAndroid()) return Promise.resolve(true);
    const epoch = this.dataService.sessionEpoch, accountId = this.currentAccountId();
    if (this.logoutInFlight && this.logoutEpoch === epoch) return this.logoutInFlight;
    this.invalidateStatus();
    this.logoutEpoch = epoch;
    // Fence provisioning immediately, but keep the serialized revocation job
    // alive so a late response cannot become a different account's record.
    const revocation = this.queueRevocation(true).catch(() => false);
    const task = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const revoked = await Promise.race([
          revocation,
          new Promise<boolean>(resolve => {
            timer = setTimeout(() => resolve(false), NtfyService.LOGOUT_REVOKE_WAIT_MS);
          }),
        ]);
        // A stalled storage read/write must not extend the logout deadline.
        // The original revocation still owns any load that hasn't completed.
        const record = this.storedInstallation;
        if (!revoked && record && (this.dataService.sessionEpoch === epoch || record.ownerAccountId === accountId)) {
          void this.preserveForCleanup(record, false).catch(() => undefined);
        }
        return revoked;
      } finally { if (timer !== undefined) clearTimeout(timer); }
    })();
    const tracked = task.finally(() => {
      if (this.logoutInFlight === tracked) this.logoutInFlight = null;
    });
    this.logoutInFlight = tracked;
    return tracked;
  }

  revoke(): Promise<boolean> {
    return this.queueRevocation(false);
  }

  private queueRevocation(logout: boolean): Promise<boolean> {
    if (!this.isAndroid()) return Promise.resolve(true);
    if (this.revokeInFlight) return this.revokeInFlight;
    this.invalidateStatus();
    clearAlarmPreviewGrant();

    // Stop local delivery immediately on logout. The server can revoke even
    // if a native call stalls, but a new login must wait for the old clear.
    const immediateStop = logout ? this.stopSubscription(true) : null;
    const pendingProvision = this.provisionInFlight;
    const task = (pendingProvision
      ? pendingProvision.then(() => undefined)
      : Promise.resolve()
    ).then(async () => {
      const stop = immediateStop ?? this.stopSubscription(true);
      try {
        const revoked = await this.revokeCurrentInstallation(logout).catch(() => false);
        if (!revoked) await this.preserveCurrentInstallationForCleanup();
        return revoked;
      } finally { await stop; }
    }).catch(() => false);
    const tracked = task.finally(() => {
      if (this.revokeInFlight === tracked) this.revokeInFlight = null;
    });
    this.revokeInFlight = tracked;
    return tracked;
  }

  private async provision(accountId: string, sessionEpoch: number): Promise<boolean> {
    if (!await this.cleanupPendingForAccount(accountId, sessionEpoch)) return false;
    if (!this.isCurrentSession(accountId, sessionEpoch)) return false;
    let record = await this.recordForAccount(accountId, sessionEpoch);
    if (!record) return false;

    // Only a fresh, authenticated response may start a stream. The normal
    // restoration path reuses an existing native subscription without POST.
    for (
      let rotation = 0;
      rotation <= NTFY_CONFIG.maxConflictRotations;
      rotation += 1
    ) {
      let rotate = false;
      for (
        let attempt = 0;
        attempt <= NTFY_CONFIG.provisionRetryDelaysMs.length;
        attempt += 1
      ) {
        if (!this.isCurrentSession(accountId, sessionEpoch)) {
          await this.preserveForCleanup(record);
          return false;
        }
        try {
          if (!this.visibility.active.value) return false;
          const response = await this.postInstallation(record);
          record.serverInstallationId = response.installation.id;
          record.state = response.installation.state;
          if (!this.isCurrentSession(accountId, sessionEpoch)) {
            await this.preserveForCleanup(record);
            return false;
          }

          if (record.state === 'active' && response.ntfy) {
            record.scope = captureAuthSessionScope();
            if (this.visibility.active.value) {
              record.ntfy = response.ntfy;
              await this.persist(record);
            }
            if (!this.isCurrentSession(accountId, sessionEpoch)) {
              await this.preserveForCleanup(record);
              return false;
            }
            // The gateway is ready, but Android has not started. Resume this same
            // installation on foreground without restarting a user-stopped stream.
            if (!this.visibility.active.value) {
              record.state = 'provisioning';
              delete record.ntfy;
              await this.persist(record);
              return false;
            }
            const started = await this.startSubscription(
              response.ntfy,
              accountId,
              sessionEpoch,
            );
            if (!this.isCurrentSession(accountId, sessionEpoch)) {
              await this.preserveForCleanup(record);
              return false;
            }
            return started;
          }

          delete record.ntfy;
          await this.persist(record);
          if (!this.isCurrentSession(accountId, sessionEpoch)) {
            await this.preserveForCleanup(record);
            return false;
          }
          await this.stopSubscription(false);
          if (attempt >= NTFY_CONFIG.provisionRetryDelaysMs.length) {
            return false;
          }
          // The gateway returns Retry-After: 2 until the installation is ready.
          await this.delay(Math.max(2_000, NTFY_CONFIG.provisionRetryDelaysMs[attempt]));
        } catch (error) {
          if (!this.isCurrentSession(accountId, sessionEpoch)) {
            await this.preserveForCleanup(record);
            return false;
          }
          const info = this.errorInfo(error);
          if (this.isConflict(info)) {
            rotate = true;
            break;
          }
          if (
            !this.isRetriable(info)
            || attempt >= NTFY_CONFIG.provisionRetryDelaysMs.length
          ) {
            return false;
          }
          await this.delay(this.retryDelay(
            info,
            NTFY_CONFIG.provisionRetryDelaysMs[attempt],
          ));
        }
      }

      if (!rotate || rotation >= NTFY_CONFIG.maxConflictRotations) return false;
      if (!this.isCurrentSession(accountId, sessionEpoch)) {
        await this.preserveForCleanup(record);
        return false;
      }
      await this.stopSubscription(true);
      record = this.newRecord(accountId);
      await this.persist(record);
      if (!this.isCurrentSession(accountId, sessionEpoch)) {
        await this.preserveForCleanup(record);
        return false;
      }
    }
    return false;
  }

  private async postInstallation(
    record: Pick<StoredInstallation, 'installationId' | 'idempotencyKey'>,
    context?: HttpContext,
  ): Promise<InstallationData> {
    const response = await firstValueFrom(this.http.post<InstallationEnvelope>(
      API.NOTIFICATION_INSTALLATIONS.COLLECTION,
      { installationId: record.installationId, platform: 'android' },
      {
        context,
        headers: { 'Idempotency-Key': record.idempotencyKey },
        observe: 'response',
      },
    ).pipe(timeout(NOTIFICATION_IO_TIMEOUT_MS)));
    this.requireNoStore(response);
    return this.installationData(response, record.installationId);
  }

  private async revokeCurrentInstallation(logout: boolean): Promise<boolean> {
    await this.loadStoredInstallation();
    let record = this.storedInstallation;
    if (!record) return true;

    if (!this.dataService.auth?.accessToken) return false;

    const accountId = this.currentAccountId();
    const sessionEpoch = this.dataService.sessionEpoch;
    if (!accountId || accountId !== record.ownerAccountId || !this.matchesScope(record)) return false;
    // A 401 during explicit logout must not start renewal or redirect to the
    // expiry screen before AuthService applies the requested region change.
    const context = () => logout
      ? new HttpContext().set(GATEWAY_NO_AUTH_REPLAY, true) : undefined;

    if (!record.serverInstallationId && record.manualReviewRequired) {
      // A recovery POST with no reply has an unknown outcome. Only a record
      // proven never dispatched in this process can be discarded locally.
      if (!this.unsubmitted.has(record)) return false;
      await this.removeInstallation(record);
      return true;
    }
    if (!record.serverInstallationId) {
      for (
        let attempt = 0;
        attempt <= NTFY_CONFIG.provisionRetryDelaysMs.length;
        attempt += 1
      ) {
        if (!this.isCurrentSession(accountId, sessionEpoch, true)) return false;
        try {
          const response = await this.postInstallation(record, context());
          record.serverInstallationId = response.installation.id;
          record.state = response.installation.state;
          delete record.ntfy;
          if (!this.isCurrentSession(accountId, sessionEpoch, true)) return false;
          await this.persist(record);
          break;
        } catch (error) {
          const info = this.errorInfo(error);
          if (
            !this.isRetriable(info)
            || attempt >= NTFY_CONFIG.provisionRetryDelaysMs.length
          ) {
            return false;
          }
          await this.delay(this.retryDelay(
            info,
            NTFY_CONFIG.provisionRetryDelaysMs[attempt],
          ));
        }
      }
      if (!record.serverInstallationId) return false;
    }

    record.state = 'revoke_pending';
    delete record.manualReviewRequired;
    delete record.ntfy;
    await this.persist(record);

    for (
      let attempt = 0;
      attempt <= NTFY_CONFIG.revokeRetryDelaysMs.length;
      attempt += 1
    ) {
      if (!this.isCurrentSession(accountId, sessionEpoch, true)) return false;
      try {
        const response = await firstValueFrom(this.http.delete<InstallationEnvelope>(
          API.NOTIFICATION_INSTALLATIONS.DETAIL(record.serverInstallationId),
          { observe: 'response', context: context() },
        ).pipe(timeout(NOTIFICATION_IO_TIMEOUT_MS)));
        const data = this.revocationData(response, record.serverInstallationId);
        if (data.installation.state === 'revoked') {
          await this.removeInstallation(record);
          return true;
        }
        if (attempt >= NTFY_CONFIG.revokeRetryDelaysMs.length) return false;
        await this.delay(NTFY_CONFIG.revokeRetryDelaysMs[attempt]);
      } catch (error) {
        const info = this.errorInfo(error);
        if (info.status === 404 || info.code === 'MESSAGE_NOT_FOUND') {
          await this.removeInstallation(record);
          return true;
        }
        if (
          !this.isRetriable(info)
          || attempt >= NTFY_CONFIG.revokeRetryDelaysMs.length
        ) {
          return false;
        }
        await this.delay(this.retryDelay(
          info,
          NTFY_CONFIG.revokeRetryDelaysMs[attempt],
        ));
      }
    }
    return false;
  }

  private async cleanupPendingForAccount(
    accountId: string,
    sessionEpoch: number,
  ): Promise<boolean> {
    await this.loadStoredInstallation();
    const records = this.pendingCleanup.filter(
      record => record.ownerAccountId === accountId && this.matchesScope(record),
    );
    for (const record of records) {
      if (!this.isCurrentSession(accountId, sessionEpoch)) return false;
      if (!await this.cleanupPendingRecord(record, accountId, sessionEpoch)) return false;
    }
    return true;
  }

  private async cleanupPendingRecord(
    initialRecord: PendingCleanup,
    accountId: string,
    sessionEpoch: number,
  ): Promise<boolean> {
    let record = initialRecord;
    if (!record.serverInstallationId && record.manualReviewRequired) return false;
    if (!record.serverInstallationId) {
      for (
        let attempt = 0;
        attempt <= NTFY_CONFIG.provisionRetryDelaysMs.length;
        attempt += 1
      ) {
        if (!this.isCurrentSession(accountId, sessionEpoch)) return false;
        try {
          const response = await this.postInstallation(record);
          record = {
            ...record,
            serverInstallationId: response.installation.id,
          };
          await this.storePendingCleanup(record);
          break;
        } catch (error) {
          if (!this.isCurrentSession(accountId, sessionEpoch)) return false;
          const info = this.errorInfo(error);
          if (
            info.status === 409
            && info.code === 'NOTIFICATION_INSTALLATION_REVOKED'
          ) {
            await this.removePendingCleanup(record);
            return true;
          }
          if (
            !this.isRetriable(info)
            || attempt >= NTFY_CONFIG.provisionRetryDelaysMs.length
          ) {
            return false;
          }
          await this.delay(this.retryDelay(
            info,
            NTFY_CONFIG.provisionRetryDelaysMs[attempt],
          ));
        }
      }
    }

    const serverInstallationId = record.serverInstallationId;
    if (!serverInstallationId) return false;
    for (
      let attempt = 0;
      attempt <= NTFY_CONFIG.revokeRetryDelaysMs.length;
      attempt += 1
    ) {
      if (!this.isCurrentSession(accountId, sessionEpoch)) return false;
      try {
        const response = await firstValueFrom(this.http.delete<InstallationEnvelope>(
          API.NOTIFICATION_INSTALLATIONS.DETAIL(serverInstallationId),
          { observe: 'response', context: new HttpContext().set(GATEWAY_NO_AUTH_REPLAY, true) },
        ).pipe(timeout(NOTIFICATION_IO_TIMEOUT_MS)));
        if (record.scope) this.requireNoStore(response);
        const data = this.revocationData(response, serverInstallationId);
        if (data.installation.installationId !== record.installationId) return false;
        if (data.installation.state === 'revoked') {
          await this.removePendingCleanup(record);
          return true;
        }
        if (!this.isCurrentSession(accountId, sessionEpoch)) return false;
        if (attempt >= NTFY_CONFIG.revokeRetryDelaysMs.length) return false;
        await this.delay(NTFY_CONFIG.revokeRetryDelaysMs[attempt]);
      } catch (error) {
        const info = this.errorInfo(error);
        if (info.status === 404 || info.code === 'MESSAGE_NOT_FOUND') {
          await this.removePendingCleanup(record);
          return true;
        }
        if (!this.isCurrentSession(accountId, sessionEpoch)) return false;
        if (
          !this.isRetriable(info)
          || attempt >= NTFY_CONFIG.revokeRetryDelaysMs.length
        ) {
          return false;
        }
        await this.delay(this.retryDelay(
          info,
          NTFY_CONFIG.revokeRetryDelaysMs[attempt],
        ));
      }
    }
    return false;
  }

  private async preserveCurrentInstallationForCleanup(): Promise<void> {
    await this.loadStoredInstallation();
    // Capture inside the queue, after an earlier set has acknowledged.
    await this.mutateStorage(async () => {
      const current = this.storedInstallation;
      if (!current) return;
      if (!this.unsubmitted.has(current)) this.upsertPendingCleanup(this.toPendingCleanup(current));
      this.storedInstallation = null;
      await this.writeStorage();
    });
  }

  private async recordForAccount(
    accountId: string,
    sessionEpoch: number,
  ): Promise<StoredInstallation | null> {
    await this.loadStoredInstallation();
    if (!this.isCurrentSession(accountId, sessionEpoch)) return null;
    if (this.storedInstallation) {
      if (!this.matchesScope(this.storedInstallation)) return null;
      if (this.storedInstallation.ownerAccountId === accountId) {
        return this.storedInstallation;
      }
      const previousRecord = this.storedInstallation;
      await this.stopSubscription(true);
      if (!this.isCurrentSession(accountId, sessionEpoch)) return null;
      await this.preserveForCleanup(previousRecord, false);
      if (!this.isCurrentSession(accountId, sessionEpoch)) return null;
    }

    const record = this.newRecord(accountId);
    await this.persist(record);
    if (!this.isCurrentSession(accountId, sessionEpoch)) {
      await this.preserveForCleanup(record);
      return null;
    }
    return record;
  }

  private newRecord(ownerAccountId: string): StoredInstallation {
    return {
      ownerAccountId,
      scope: captureAuthSessionScope(),
      installationId: this.randomValue('ntfy-installation-'),
      idempotencyKey: this.randomValue('ntfy-operation-'),
      state: 'provisioning',
    };
  }

  private async startSubscription(
    credentials: NtfyCredentials,
    accountId: string,
    sessionEpoch: number,
    skipHistory = false,
  ): Promise<boolean> {
    try {
      if (!this.visibility.active.value || !this.isCurrentSession(accountId, sessionEpoch)) return false;
      const options: NtfyStartOptions = {
        baseUrl: credentials.baseUrl,
        topics: [credentials.topic],
        username: credentials.username,
        token: credentials.token,
        initialSince: skipHistory ? '0s' : NTFY_CONFIG.initialSince,
        autoStartOnBoot: NTFY_CONFIG.autoStartOnBoot,
        showNotifications: NTFY_CONFIG.showNotifications,
        historyLimit: NTFY_CONFIG.historyLimit,
        foregroundTitle: NTFY_CONFIG.foregroundTitle,
        foregroundText: NTFY_CONFIG.foregroundText,
        serviceChannelId: NTFY_CONFIG.serviceChannelId,
        serviceChannelName: NTFY_CONFIG.serviceChannelName,
        messageChannelId: NTFY_CONFIG.messageChannelId,
        messageChannelName: NTFY_CONFIG.messageChannelName,
      };
      if (this.nativeStartInFlight) return false;
      const revision = ++this.statusRevision;
      this.opening?.previewReady.complete();
      this.clearVerifiedStream();
      this.pausedStream = null;
      this.interruptedStream = null;
      this.opening = null;
      this.pending.set(true);
      let retired = false;
      const startingRecord = this.storedInstallation;
      const review = this.pendingReview(startingRecord, credentials, sessionEpoch, revision, () => !retired);
      const work = (async () => {
        const status = await Ntfy.start(options);
        const record = this.storedInstallation;
        const owned = record?.ownerAccountId === accountId && record.state === 'active'
          && record.scope && this.matchesScope(record) && record.ntfy === credentials;
        if (!this.isCurrentSession(accountId, sessionEpoch) || (retired && !owned)) {
          await this.stopSubscription(true);
        } else if (retired) {
          // A pending start still holds the native slot. A late success for
          // this exact installation is not a logout. Recheck on foreground.
          this.pending.set(true);
        } else if (owned && revision === this.statusRevision && this.visibility.active.value
          && this.connectedTo(status, credentials)) {
          const verified = this.confirmStream(credentials, sessionEpoch, status);
          // Keep native start and ordinary messages independent of the storage write.
          // Only this stream's first cards may join the existing, bounded review.
          if (review && record === startingRecord && verified.previewsAllowed) {
            const done = review(status);
            verified.startReview = { record, revision, done };
            void done.then(confirmed => {
              delete verified.startReview;
              if (confirmed) this.prepareNativePreview(verified, record);
            });
          } else if (record === startingRecord) {
            this.prepareNativePreview(verified, record);
          }
        }
      })();
      const tracked = work.finally(() => {
        if (this.nativeStartInFlight === tracked) this.nativeStartInFlight = null;
      });
      this.nativeStartInFlight = tracked;
      let startTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const started = await Promise.race([
          tracked.then(() => true),
          new Promise<boolean>(resolve => { startTimer = setTimeout(() => {
            retired = true; resolve(false);
          }, NOTIFICATION_IO_TIMEOUT_MS); }),
        ]);
        if (!started) return false;
      } finally { if (startTimer !== undefined) clearTimeout(startTimer); }
      if (!this.isCurrentSession(accountId, sessionEpoch)) {
        await this.stopSubscription(true);
        return false;
      }
      // Native storage is shared across subscriptions. Do not import history
      // unless this exact connection is still verified after the bridge call.
      const stream = this.verifiedStream;
      if (!stream || skipHistory) return true;
      try {
        const history = await firstValueFrom(from(Ntfy.getMessages({ limit: NTFY_CONFIG.historyLimit }))
          .pipe(timeout(NOTIFICATION_IO_TIMEOUT_MS)));
        if (!this.isCurrentSession(accountId, sessionEpoch)) {
          await this.stopSubscription(true);
          return false;
        }
        if (this.verifiedStream === stream) {
          history.messages.slice().reverse().forEach((message) => this.handleMessage(message));
        }
      } catch {
        // Live delivery remains usable when optional history loading fails.
      }
      return true;
    } catch {
      return false;
    }
  }

  private async preparePermission(accountId: string, sessionEpoch: number): Promise<boolean> {
    if (!this.permissionInFlight) {
      const work = (async () => {
        const permission = await Ntfy.getNotificationPermission();
        if (!this.visibility.active.value || !this.isCurrentSession(accountId, sessionEpoch)) return;
        if (permission.state === 'prompt') await Ntfy.requestNotificationPermission();
      })().catch(() => undefined);
      const tracked = work.finally(() => {
        if (this.permissionInFlight === tracked) this.permissionInFlight = null;
      });
      this.permissionInFlight = tracked;
    }
    // A timed-out native prompt is still owned: do not open a second prompt.
    // Its late completion never starts a subscription; a fresh caller must retry.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.permissionInFlight.then(() => true),
        new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), NOTIFICATION_IO_TIMEOUT_MS); }),
      ]);
    } finally { if (timer !== undefined) clearTimeout(timer); }
  }

  private async stopSubscription(clearMessages: boolean): Promise<void> {
    this.invalidateStatus();
    this.pausedStream = null;
    this.interruptedStream = null;
    this.opening = null;
    this.clearVerifiedStream();
    try {
      await Ntfy.stop();
    } catch {
      // Stopping is best effort; remote revocation is the security boundary.
    }
    if (clearMessages) {
      try {
        await Ntfy.clearMessages();
      } catch {
        // Any incomplete plugin cleanup is retried on the next successful stop.
      }
      this.seenMessageIds.clear();
    }
  }

  private currentMessageId(message: NtfyMessage, stream: StreamBinding | null = this.verifiedStream): string | null {
    const record = this.storedInstallation;
    if (this.logoutEpoch === this.dataService.sessionEpoch || !record || record.state !== 'active' || record.ownerAccountId !== this.currentAccountId()
      || stream?.epoch !== this.dataService.sessionEpoch || stream.credentials !== record.ntfy
      || !record.scope || !this.matchesScope(record) || !record.ntfy || message?.topic !== record.ntfy.topic || message.event !== 'message') return null;
    const value = message?.raw?.['sequence_id'];
    return typeof value === 'string' ? normalizeMessageId(value) : null;
  }

  /** Capture the verified Android destination at the moment of a native tap. */
  notificationTapGuard(): () => boolean {
    const owner = this.currentAccountId();
    const epoch = this.dataService.sessionEpoch;
    const visit = this.tapVisit;
    const tap = this.lastDeliveredTap;
    const installation = this.storedInstallation;
    const original = this.verifiedStream;
    return () => {
      const record = this.storedInstallation;
      const stream = this.verifiedStream;
      return !!owner && !!original && original.epoch === epoch && stream?.epoch === epoch
        && original.credentials === stream.credentials && installation === record
        && visit === this.tapVisit && tap === this.lastDeliveredTap && this.dataService.isAuthCommitted
        && this.visibility.active.value && this.isCurrentSession(owner, epoch)
        && record?.state === 'active' && record.ownerAccountId === owner && stream.credentials === record.ntfy
        && !!record.scope && this.matchesScope(record);
    };
  }

  private hasTapRead(revision: number): boolean {
    return Array.from(this.tapReads).some(tap => tap.revision === revision || tap.paused?.returnRevision === revision);
  }

  private async consumeNotificationAction(pausedTap?: PausedTap): Promise<void> {
    const epoch = this.dataService.sessionEpoch;
    const accountId = this.currentAccountId();
    const record = this.storedInstallation;
    const installationId = record?.serverInstallationId;
    if (!this.visibility.active.value || !accountId || !installationId || record?.ownerAccountId !== accountId || !record.scope
      || !this.matchesScope(record) || !this.isCurrentSession(accountId, epoch)
      || this.verifiedStream?.epoch !== epoch || this.verifiedStream.credentials !== record.ntfy) return;
    const stream = this.verifiedStream;
    const clientId = record.installationId;
    const sameInstallation = () => this.isCurrentSession(accountId, epoch) && this.storedInstallation === record
      && record.state === 'active' && record.serverInstallationId === installationId && record.installationId === clientId
      && record.ownerAccountId === accountId && record.ntfy === stream.credentials && !!record.scope && this.matchesScope(record);
    const tap: TapRead = { revision: this.statusRevision, sequence: ++this.tapReadSequence, sameInstallation };
    this.tapReads.add(tap);
    try {
      const reply = await firstValueFrom(from(Ntfy.consumeNotificationAction())
        .pipe(timeout(NOTIFICATION_IO_TIMEOUT_MS)));
      if (!sameInstallation()) return;
      if (tap.paused) {
        // The original stream object may already have been replaced on resume.
        // Keep only its validated ID. The returning read owns navigation.
        const id = reply.message && this.currentMessageId(reply.message, stream);
        if (id && this.dataService.isAuthCommitted) {
          tap.paused.messageId = id;
          tap.paused.onReturn?.(id);
        }
        return;
      }
      if (stream !== this.verifiedStream || !this.visibility.active.value) return;
      if (!reply.message) {
        // The resumed native read owns precedence. Only an empty reply, never
        // a malformed message, a failed read or a superseded check, can yield.
        if (pausedTap && this.record(reply) && Object.keys(reply).length === 0
          && this.dataService.isAuthCommitted && pausedTap.sameInstallation()) {
          const deliver = (id: string) => {
            if (stream !== this.verifiedStream || tap.revision !== this.statusRevision || !this.visibility.active.value
              || !this.dataService.isAuthCommitted || !pausedTap.sameInstallation()
              || tap.sequence !== this.tapReadSequence || pausedTap.sequence <= this.lastDeliveredTap) return;
            this.lastDeliveredTap = pausedTap.sequence;
            this.notificationActionSubject.next(id);
          };
          if (pausedTap.messageId) deliver(pausedTap.messageId);
          else {
            // Keep the original timeout and precedence over gap recovery.
            // Never delay foreground verification or a newer tap.
            pausedTap.returnRevision = tap.revision;
            pausedTap.onReturn = deliver;
          }
        }
        return;
      }
      const messageId = this.currentMessageId(reply.message);
      // A cold-start read can finish after a newer tap has already opened its
      // detail. Empty or unrelated replies must not suppress a valid pending tap.
      if (!messageId || tap.sequence <= this.lastDeliveredTap) return;
      this.lastDeliveredTap = tap.sequence;
      this.notificationActionSubject.next(messageId);
    } catch {
      // Old native builds or evicted/retired notifications still open the app.
      // Authenticated inbox remains available; never route from arbitrary raw/click.
    } finally {
      this.tapReads.delete(tap);
      tap.afterRead?.();
    }
  }

  private prepareNativePreview(stream: VerifiedStream, record: StoredInstallation): void {
    const { ownerAccountId, installationId, serverInstallationId, ntfy } = record;
    if (!stream.previewsAllowed || record.scope?.region !== 'China' || !serverInstallationId || !ntfy
      || stream.credentials !== ntfy || !this.validCredentials(ntfy)) return;
    const revision = this.statusRevision;
    const matches = this.captureInstallation(record, ntfy);
    const current = () => this.initialized && this.isAndroid() && NTFY_CONFIG.showNotifications
      && this.verifiedStream === stream && this.statusRevision === revision && this.visibility.active.value
      && this.dataService.isAuthCommitted && this.isCurrentSession(ownerAccountId, stream.epoch)
      && !this.sessionCleanupInFlight && !this.revokeInFlight && !record.manualReviewRequired
      && !this.unsubmitted.has(record) && matches()
      && !this.pendingCleanup.some(item => item.ownerAccountId === ownerAccountId && this.matchesScope(item));
    // Grant handoff is independent of the existing JS ticket, inbox and tap flow.
    void bindAlarmPreviewGrant(this.http, {
      installationId, serverInstallationId, baseUrl: ntfy.baseUrl, topic: ntfy.topic, token: ntfy.token,
    }, current);
  }

  private async handleAlarmPreview(value: unknown, claimRequired: boolean): Promise<void> {
    const record = this.storedInstallation;
    const verified = this.verifiedStream;
    const opening = verified ? null : this.opening;
    const source = verified ?? opening;
    if (!record?.scope || !record.ntfy || !record.serverInstallationId || !source) return;
    const { ownerAccountId, installationId, serverInstallationId, ntfy } = record;
    const { baseUrl, topic } = ntfy;
    const card = previewCard(value, topic);
    const startReview = record.manualReviewRequired ? verified?.startReview : undefined;
    if (!card || this.previewTickets.has(card.ticket) || this.submittedPreviews.has(card.ticket)
      || this.previewTickets.size >= 8 || !validPreviewInstallation(installationId, serverInstallationId)
      || (record.manualReviewRequired && !opening?.reviewing && !startReview)) return;
    const matches = this.captureInstallation(record, ntfy);
    const deadline = performance.now() + ALARM_PREVIEW_BUDGET_MS;
    // A still-running background WebView may finish this read. Never infer
    // ownership from a native event, paused stream or cached history alone.
    const owned = () => this.initialized && this.isAndroid() && NTFY_CONFIG.showNotifications
      && !this.sessionCleanupInFlight && !this.revokeInFlight
      && this.dataService.isAuthCommitted && this.isCurrentSession(ownerAccountId, source.epoch)
      && source.credentials === ntfy && matches()
      && (!startReview || (startReview.record === record && startReview.revision === this.statusRevision && this.visibility.active.value))
      && (!opening || (opening.record === record && opening.revision === this.statusRevision && this.visibility.active.value));
    if (!owned()) return;
    this.previewTickets.add(card.ticket);
    try {
      // Only join an existing check. A preview cannot open a stream, register
      // a destination, or renew its budget while waiting.
      if (startReview && !await startReview.done) return;
      const stream = opening
        ? await firstValueFrom(opening.previewReady.pipe(timeout(ALARM_PREVIEW_BUDGET_MS)), { defaultValue: null })
        : verified;
      if (!stream?.previewsAllowed || stream.credentials !== ntfy || stream.epoch !== source.epoch) return;
      const current = () => this.verifiedStream === stream && !record.manualReviewRequired && owned();
      if (!current() || performance.now() >= deadline) return;
      // A missing or dismissed card still consumes its ticket. Match the native bound.
      if (this.submittedPreviews.size >= 16) {
        const oldest = this.submittedPreviews.values().next().value;
        if (oldest !== undefined) this.submittedPreviews.delete(oldest);
      }
      this.submittedPreviews.add(card.ticket);
      await previewAndroidAlarm(this.http, { baseUrl, topic, installationId, serverInstallationId },
        card, current, deadline, claimRequired);
    } finally {
      this.previewTickets.delete(card.ticket);
    }
  }

  private handleMessage(message: NtfyMessage): void {
    // Android emits just one open event. A scoped message can request a
    // fresh read after a transient bridge failure, never establish trust.
    if (!this.verifiedStream) this.nativeStateChanged(null, message);
    const opening = this.opening;
    if (!this.verifiedStream && opening && opening.revision === this.statusRevision) {
      const id = this.currentMessageId(message, opening);
      if (id && opening.ids.size < NTFY_CONFIG.historyLimit) opening.ids.add(id);
      return;
    }
    this.emitMessageId(this.currentMessageId(message));
  }

  private emitMessageId(messageId: string | null): void {
    if (!messageId || this.seenMessageIds.has(messageId)) {
      return;
    }

    this.seenMessageIds.add(messageId);
    if (this.seenMessageIds.size > 256) {
      const oldest = this.seenMessageIds.values().next().value;
      if (typeof oldest === 'string') this.seenMessageIds.delete(oldest);
    }
    this.messageIdSubject.next(messageId);
  }

  private checkGrantOwner(): void {
    if (!this.dataService.authRestoreCompleted.value) return;
    const owner = this.currentAccountId();
    const record = this.storedInstallation;
    // A token awaiting its profile, or a retryable restore, does not prove logout.
    const signedOut = !this.dataService.auth && !this.dataService.canRetryAuthRestore;
    if (signedOut || (record?.scope && !this.matchesScope(record))
      || (owner && ((record && record.ownerAccountId !== owner)
        || (this.knownGrantOwner && this.knownGrantOwner !== owner)))) {
      clearAlarmPreviewGrant();
    }
    if (owner || signedOut) this.knownGrantOwner = owner;
  }

  private handleAuthStateChanged(pausedTap?: PausedTap): void {
    this.checkGrantOwner();
    if (!this.initialized || !this.visibility.active.value || this.sessionCleanupInFlight) return;
    void this.resumeSubscription(pausedTap).catch(() => this.pending.set(true));
  }

  private handleAuthDataChanged(): void {
    if (!this.dataService.authRestoreCompleted.value) { this.invalidateStatus(); return; }
    const sessionEpoch = this.dataService.sessionEpoch;
    if (sessionEpoch !== this.observedSessionEpoch) {
      this.invalidateStatus();
      clearAlarmPreviewGrant();
      this.awaitingAuthCommit = null;
      this.observedSessionEpoch = sessionEpoch;
      this.userDataReadyEpoch = null;
      this.userDataResetEpoch = null;
      const previousCleanup = this.sessionCleanupInFlight;
      const cleanup = (previousCleanup ?? Promise.resolve())
        .then(async () => {
          await this.stopSubscription(true);
          await this.preserveCurrentInstallationForCleanup();
        })
        .finally(() => {
          if (this.sessionCleanupInFlight === cleanup) {
            this.sessionCleanupInFlight = null;
          }
        });
      this.sessionCleanupInFlight = cleanup;
      void cleanup.then(() => {
        if (this.dataService.auth?.accessToken) this.handleAuthStateChanged();
      }).catch(() => undefined);
      return;
    }
    this.handleAuthStateChanged();
  }

  private handleUserDataStateChanged(loaded: boolean): void {
    const sessionEpoch = this.dataService.sessionEpoch;
    if (!loaded) {
      this.userDataReadyEpoch = null;
      this.userDataResetEpoch = sessionEpoch;
    } else if (this.userDataResetEpoch === sessionEpoch) {
      this.userDataReadyEpoch = sessionEpoch;
    }
    this.handleAuthStateChanged();
  }

  private matchesScope(value: { scope?: AuthSessionScope }): boolean {
    try { return !value.scope || isAuthSessionScopeCurrent(value.scope); }
    catch { return false; }
  }

  private currentAccountId(): string | null {
    if (!this.dataService.authRestoreCompleted.value || !this.dataService.auth?.accessToken) return null;
    const binding = getAuthSessionBinding(this.dataService.auth);
    try {
      if (!binding?.isCurrent() || !isAuthSessionScopeCurrent(binding.scope)) return null;
    } catch { return null; }
    const authId = this.text(this.dataService.auth.uuid, 128);
    if (authId) return authId;
    if (this.userDataReadyEpoch !== this.dataService.sessionEpoch) return null;
    return this.text(this.dataService.user?.id, 128);
  }

  private isCurrentSession(accountId: string, sessionEpoch: number, allowLogout = false): boolean {
    return this.dataService.sessionEpoch === sessionEpoch
      && this.currentAccountId() === accountId
      && (allowLogout || this.logoutEpoch !== sessionEpoch);
  }

  private async preserveForCleanup(
    record: StoredInstallation,
    stopSubscription = true,
  ): Promise<void> {
    if (stopSubscription) await this.stopSubscription(true);
    await this.loadStoredInstallation();
    const pending = this.toPendingCleanup(record);
    await this.mutateStorage(async () => {
      this.upsertPendingCleanup(pending);
      if (this.sameInstallation(this.storedInstallation, record)) {
        this.storedInstallation = null;
      }
      await this.writeStorage();
    });
  }

  private installationData(
    response: HttpResponse<InstallationEnvelope>,
    expectedInstallationId: string,
  ): InstallationData {
    const body = response.body;
    const data = body?.data;
    const installation = data?.installation;
    if (
      body?.status !== response.status
      || !installation
      || installation.installationId !== expectedInstallationId
      || installation.platform !== 'android'
      || !this.text(installation.id, 128)
    ) {
      throw new Error('Notification installation response is invalid.');
    }
    if (response.status === 202 && installation.state === 'provisioning' && !data.ntfy) {
      return data;
    }
    if (
      (response.status === 200 || response.status === 201)
      && installation.state === 'active'
      && this.validCredentials(data.ntfy)
    ) {
      return data;
    }
    throw new Error('Notification installation state is invalid.');
  }

  private revocationData(
    response: HttpResponse<InstallationEnvelope>,
    expectedServerId: string,
  ): InstallationData {
    const body = response.body;
    const data = body?.data;
    const installation = data?.installation;
    const validState = response.status === 200
      ? installation?.state === 'revoked'
      : response.status === 202 && installation?.state === 'revoke_pending';
    if (
      !data
      || !installation
      || body?.status !== response.status
      || installation.id !== expectedServerId
      || installation.platform !== 'android'
      || !validState
      || data.ntfy
    ) {
      throw new Error('Notification revocation response is invalid.');
    }
    return data;
  }

  private requireNoStore(response: HttpResponse<unknown>): void {
    const values = response.headers.get('Cache-Control')?.toLowerCase().split(',') || [];
    if (!values.some((value) => value.trim() === 'no-store')) {
      throw new Error('Notification credentials response is cacheable.');
    }
  }

  private validCredentials(value: NtfyCredentials | undefined): value is NtfyCredentials {
    if (!value) return false;
    try {
      const url = new URL(value.baseUrl);
      if (
        url.protocol !== 'https:'
        || !!url.username
        || !!url.password
        || !!url.search
        || !!url.hash
        || url.pathname !== '/'
      ) {
        return false;
      }
    } catch {
      return false;
    }
    return !!(
      /^[A-Za-z0-9_-]{1,64}$/.test(value.username)
      && /^[A-Za-z0-9_-]{1,64}$/.test(value.topic)
      && typeof value.token === 'string' && value.token.length <= 2_048
      && /^[^\s\u0000-\u001f\u007f]+$/.test(value.token)
    );
  }

  private errorInfo(error: unknown): ErrorInfo {
    if (error instanceof GatewayHttpError) {
      return {
        status: error.httpStatus,
        code: error.code,
        retryAfterMs: Number.isFinite(error.retryAfterSeconds)
          ? Math.max(0, Number(error.retryAfterSeconds) * 1_000)
          : null,
      };
    }
    if (error instanceof HttpErrorResponse) {
      const body = this.record(error.error);
      const code = body?.['errorCode'] ?? body?.['code'];
      const retryHeader = error.headers?.get('Retry-After');
      const retryAfter = retryHeader?.trim() ? Number(retryHeader) : NaN;
      return {
        status: error.status,
        code: code === undefined || code === null ? `HTTP_${error.status}` : String(code),
        retryAfterMs: Number.isFinite(retryAfter) && retryAfter >= 0
          ? retryAfter * 1_000
          : null,
      };
    }
    return { status: -1, code: 'CLIENT_CONTRACT_ERROR', retryAfterMs: null };
  }

  private isConflict(info: ErrorInfo): boolean {
    return info.status === 409 && (
      info.code === 'NOTIFICATION_IDEMPOTENCY_CONFLICT'
      || info.code === 'NOTIFICATION_INSTALLATION_REVOKED'
    );
  }

  private isRetriable(info: ErrorInfo): boolean {
    return info.status === 0
      || info.status === 429
      || info.status >= 500
      || [
        'MESSAGE_INTERNAL_ERROR',
        'AILY_UNAVAILABLE',
        'AILY_TIMEOUT',
        'AILY_INVALID_RESPONSE',
        'GATEWAY_TIMEOUT',
        'NETWORK_ERROR',
      ].includes(info.code);
  }

  private retryDelay(info: ErrorInfo, fallback: number): number {
    return Math.min(
      info.retryAfterMs ?? fallback,
      NTFY_CONFIG.maxRetryDelayMs,
    );
  }

  private async loadStoredInstallation(): Promise<void> {
    if (this.storageLoaded) return;
    await this.mutateStorage(async () => {
      if (this.storageLoaded) return;
      await this.configureSecureStorage();
      const value = await SecureStorage.get(NTFY_CONFIG.secureStorageKey);
      if (this.validStoredInstallationState(value)) {
        this.storedInstallation = value.current;
        this.pendingCleanup = [];
        value.pendingCleanup.forEach(
          record => this.upsertPendingCleanup(this.copyPendingCleanup(record)),
        );
        this.storageLoaded = true;
        return;
      }

      let legacy = this.validLegacyStoredInstallation(value) ? value : null;
      let legacyKey: string = NTFY_CONFIG.secureStorageKey;
      if (!legacy) {
        if (value !== null) throw new Error('Unrecognized notification installation');
        const legacyValue = await SecureStorage.get(NTFY_CONFIG.legacySecureStorageKey);
        if (this.validLegacyStoredInstallation(legacyValue)) {
          legacy = legacyValue;
          legacyKey = NTFY_CONFIG.legacySecureStorageKey;
        } else if (legacyValue !== null) {
          throw new Error('Unrecognized legacy notification installation');
        }
      }

      this.storedInstallation = legacy ? this.fromLegacyInstallation(legacy) : null;
      this.pendingCleanup = [];
      this.storageLoaded = true;
      // A read-only check must not migrate a legacy record before identity
      // restoration. Retire its previous key only on the next real mutation.
      this.removeLegacyAfterWrite = !!legacy && legacyKey === NTFY_CONFIG.legacySecureStorageKey;
    });
  }

  private async persist(record: StoredInstallation): Promise<void> {
    await this.loadStoredInstallation();
    await this.mutateStorage(() => this.saveCurrent(record));
  }

  // Only publish an installation after the secure store has acknowledged it.
  // A rejected first write must not leave a usable in-memory identity.
  private async saveCurrent(record: StoredInstallation): Promise<StoredInstallation> {
    await this.writeStorage(record);
    this.storedInstallation = record;
    return record;
  }

  private async storePendingCleanup(record: PendingCleanup): Promise<void> {
    await this.loadStoredInstallation();
    await this.mutateStorage(async () => {
      this.upsertPendingCleanup(record);
      await this.writeStorage();
    });
  }

  private async removePendingCleanup(record: PendingCleanup): Promise<void> {
    await this.loadStoredInstallation();
    await this.mutateStorage(async () => {
      this.pendingCleanup = this.pendingCleanup.filter(
        value => !this.sameInstallation(value, record),
      );
      await this.writeStorage();
    });
  }

  private async removeInstallation(record: StoredInstallation): Promise<void> {
    await this.loadStoredInstallation();
    await this.mutateStorage(async () => {
      if (this.sameInstallation(this.storedInstallation, record)) {
        this.storedInstallation = null;
      }
      this.pendingCleanup = this.pendingCleanup.filter(
        value => !this.sameInstallation(value, record),
      );
      await this.writeStorage();
    });
  }

  private async removeStoredKey(key: string): Promise<void> {
    if (!await SecureStorage.remove(key) && await SecureStorage.get(key) !== null) {
      throw new Error('Notification storage removal unconfirmed.');
    }
  }

  private async writeStorage(current = this.storedInstallation): Promise<void> {
    await this.configureSecureStorage();
    if (!current && this.pendingCleanup.length === 0) {
      if (this.removeLegacyAfterWrite) await this.removeStoredKey(NTFY_CONFIG.legacySecureStorageKey);
      this.removeLegacyAfterWrite = false;
      await this.removeStoredKey(NTFY_CONFIG.secureStorageKey);
      return;
    }
    const value: StoredInstallationState = {
      version: 2,
      current,
      pendingCleanup: this.pendingCleanup,
    };
    await SecureStorage.set(
      NTFY_CONFIG.secureStorageKey,
      value as unknown as Record<string, unknown>,
    );
    if (this.removeLegacyAfterWrite) {
      await this.removeStoredKey(NTFY_CONFIG.legacySecureStorageKey);
      this.removeLegacyAfterWrite = false;
    }
  }

  private mutateStorage<T>(operation: () => Promise<T>): Promise<T> {
    const task = this.storageMutation.then(operation, operation);
    this.storageMutation = task.then(() => undefined, () => undefined);
    return task;
  }

  private configureSecureStorage(): Promise<void> {
    if (!this.storageReady) {
      const ready = SecureStorage.setKeyPrefix(NTFY_CONFIG.secureStoragePrefix);
      this.storageReady = ready;
      void ready.catch(() => {
        if (this.storageReady === ready) this.storageReady = null;
      });
    }
    return this.storageReady;
  }

  private validStoredInstallation(value: unknown): value is StoredInstallation {
    const stored = this.record(value);
    if (!stored) return false;
    const state = stored['state'];
    const validState = state === 'provisioning'
      || state === 'active'
      || state === 'revoke_pending'
      || state === 'revoked';
    const ntfy = stored['ntfy'];
    return !!(
      validState && this.validScope(stored['scope'])
      && (stored['manualReviewRequired'] === undefined || stored['manualReviewRequired'] === true)
      && this.text(stored['ownerAccountId'], 128)
      && this.text(stored['installationId'], 128)
      && this.text(stored['idempotencyKey'], 128)
      && (
        stored['serverInstallationId'] === undefined
        || this.text(stored['serverInstallationId'], 128)
      )
      && (state === 'active' ? this.validCredentials(ntfy as NtfyCredentials) : !ntfy)
    );
  }

  private validLegacyStoredInstallation(
    value: unknown,
  ): value is LegacyStoredInstallation {
    const stored = this.record(value);
    return stored?.['version'] === 1 && this.validStoredInstallation(value);
  }

  private validStoredInstallationState(
    value: unknown,
  ): value is StoredInstallationState {
    const stored = this.record(value);
    return !!(
      stored?.['version'] === 2
      && (stored['current'] === null || this.validStoredInstallation(stored['current']))
      && Array.isArray(stored['pendingCleanup'])
      && stored['pendingCleanup'].every(record => this.validPendingCleanup(record))
    );
  }

  private validScope(value: unknown): boolean {
    if (value === undefined) return true;
    const scope = this.record(value);
    return !!scope && !!this.text(scope['authority'], 512)
      && typeof scope['region'] === 'string' && ['China', 'Global', 'Development'].includes(scope['region']);
  }

  private validPendingCleanup(value: unknown): value is PendingCleanup {
    const stored = this.record(value);
    return !!(
      stored && this.validScope(stored['scope'])
      && (stored['manualReviewRequired'] === undefined || stored['manualReviewRequired'] === true)
      && this.text(stored['ownerAccountId'], 128)
      && this.text(stored['installationId'], 128)
      && this.text(stored['idempotencyKey'], 128)
      && (
        stored['serverInstallationId'] === undefined
        || this.text(stored['serverInstallationId'], 128)
      )
    );
  }

  private fromLegacyInstallation(record: LegacyStoredInstallation): StoredInstallation {
    const { version: _version, ...installation } = record;
    return installation;
  }

  private toPendingCleanup(record: StoredInstallation): PendingCleanup {
    return this.copyPendingCleanup(record);
  }

  private copyPendingCleanup(
    record: Pick<PendingCleanup, 'scope' | 'ownerAccountId' | 'installationId'
      | 'idempotencyKey' | 'serverInstallationId' | 'manualReviewRequired'>,
  ): PendingCleanup {
    return {
      ...(record.manualReviewRequired ? { manualReviewRequired: true as const } : {}),
      ...(record.scope ? { scope: { authority: record.scope.authority, region: record.scope.region } } : {}),
      ownerAccountId: record.ownerAccountId,
      installationId: record.installationId,
      idempotencyKey: record.idempotencyKey,
      ...(record.serverInstallationId
        ? { serverInstallationId: record.serverInstallationId }
        : {}),
    };
  }

  private upsertPendingCleanup(record: PendingCleanup): void {
    const index = this.pendingCleanup.findIndex(
      value => this.sameInstallation(value, record),
    );
    if (index === -1) {
      this.pendingCleanup.push(record);
      return;
    }
    this.pendingCleanup[index] = {
      ...this.pendingCleanup[index],
      ...record,
      serverInstallationId: record.serverInstallationId
        || this.pendingCleanup[index].serverInstallationId,
    };
  }

  private sameInstallation(
    left: Pick<StoredInstallation, 'scope' | 'ownerAccountId' | 'installationId' | 'idempotencyKey'>
      | null | undefined,
    right: Pick<StoredInstallation, 'scope' | 'ownerAccountId' | 'installationId' | 'idempotencyKey'>,
  ): boolean {
    return left?.scope?.authority === right.scope?.authority && left?.scope?.region === right.scope?.region
      && left?.ownerAccountId === right.ownerAccountId
      && left.installationId === right.installationId
      && left.idempotencyKey === right.idempotencyKey;
  }

  private randomValue(prefix: string): string {
    const cryptoApi = globalThis.crypto;
    if (typeof cryptoApi?.randomUUID === 'function') {
      return prefix + cryptoApi.randomUUID();
    }
    if (typeof cryptoApi?.getRandomValues !== 'function') {
      throw new Error('Secure randomness is unavailable.');
    }
    const bytes = cryptoApi.getRandomValues(new Uint8Array(24));
    return prefix + Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('');
  }

  private text(value: unknown, maxLength: number): string | null {
    if (typeof value !== 'string') return null;
    const normalized = value.trim();
    return normalized && normalized.length <= maxLength && !normalized.includes('\0')
      ? normalized
      : null;
  }

  private record(value: unknown): Record<string, unknown> | null {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? value as Record<string, unknown>
      : null;
  }

  private isAndroid(): boolean {
    return NTFY_CONFIG.enabled && Capacitor.getPlatform() === 'android';
  }

  private delay(milliseconds: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
  }

  private async removeListeners(): Promise<void> {
    const listeners = this.listeners.splice(0);
    await Promise.all(listeners.map(async listener => {
      try { await listener.remove(); } catch { /* Retired callbacks are inert. */ }
    }));
  }
}
