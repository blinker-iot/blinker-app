import { Inject, Injectable, OnDestroy } from '@angular/core';
import type { PluginListenerHandle } from '@capacitor/core';
import { BehaviorSubject } from 'rxjs';
import { APP_UPDATER, APP_UPDATE_HOST, AppBundle, AppLatest, AppUpdaterPort, AppUpdateHost } from './app-updater.port';

const STATE_WAIT_MS = 8_000;
const OPERATION_WAIT_MS = 15_000;
const DOWNLOAD_WAIT_MS = 120_000;
type NativeOperation = 'check' | 'download' | 'apply';

export type AppUpdatePhase = 'idle' | 'unsupported' | 'checking' | 'waiting' | 'current' | 'unchanged' | 'activated'
  | 'available' | 'downloading' | 'ready' | 'applying' | 'error';
export interface AppUpdateState {
  phase: AppUpdatePhase; supported: boolean; busy: boolean; automatic: boolean | null;
  nativeAutomatic: boolean | null; nativeWorking: boolean; preference: boolean | null; saving: boolean; currentVersion: string; availableVersion: string;
  progress: number | null; cached: boolean; error: 'read' | 'preference' | 'check' | 'download' | 'apply' | null;
}

@Injectable({ providedIn: 'root' })
export class UpdateService implements OnDestroy {
  readonly state$ = new BehaviorSubject<AppUpdateState>({ phase: 'idle', supported: false, busy: false,
    automatic: null, nativeAutomatic: null, nativeWorking: false, preference: null, saving: false, currentVersion: '', availableVersion: '',
    progress: null, cached: false, error: null });
  private initialized = false;
  private initialization?: Promise<void>;
  private operation?: Promise<void>;
  private operationKind?: NonNullable<AppUpdateState['error']>;
  private preferenceOperation?: Promise<boolean>;
  private latest?: AppLatest;
  private selected?: AppBundle;
  private lateDownload?: AppBundle;
  private queryRetired = false;
  private active = false;
  private foregroundVisit = 0;
  private destroyed = false;
  private nativeWorking = false;
  private nativeRevision = 0;
  private progressBundleId?: string;
  private failedDownloadVersion?: string;
  private pendingNative?: NativeOperation;
  private refreshQueued = false;
  private nativeAutomatic = true;
  private nativeCheckTimer?: ReturnType<typeof setTimeout>;
  private nextBundleTimer?: ReturnType<typeof setTimeout>;
  private automaticAttempted = false;
  private automaticQueued = false;
  private queryDispatched = false;
  private automaticGeneration = 0;
  private queryComplete = false;
  private currentId = '';
  private acceptedBundle?: AppBundle;
  // Android 8.53 can finish a same-version check without updateCheckResult.
  // appReady is retained. Only join a fresh pair inside one explicit check.
  private sameVersionCheck?: { base: AppBundle; queued: boolean; stage: 'start' | 'seen' | 'complete' };
  // Android can report a failed version check before the initial current/list read.
  // Keep only its public identity and outcome, never a bridge payload or URL.
  private startupCheck?: { id: string; version: string; current: boolean; companion?: string };
  private checkCompanion?: string;
  private startupFailureVersion?: string;
  private readonly listeners: PluginListenerHandle[] = [];

  constructor(@Inject(APP_UPDATER) private readonly native: AppUpdaterPort,
    @Inject(APP_UPDATE_HOST) private readonly host: AppUpdateHost) {}
  get state(): AppUpdateState { return this.state$.value; }
  get currentVersion(): string { return this.state.currentVersion; }
  get hasNewVersion(): boolean { return this.state.phase === 'available' || this.state.phase === 'ready'; }

  init(): Promise<void> {
    if (this.initialization) return this.initialization;
    if (this.initialized || this.destroyed) return Promise.resolve();
    this.initialization = this.initialize().catch(() => this.patch({ supported: true, phase: 'error', error: 'read' }))
      .finally(() => { this.initialization = undefined; });
    void this.initialization.then(() => this.maybeAutomatic());
    return this.initialization;
  }
  private async initialize(): Promise<void> {
    if (!this.host.available()) { this.patch({ phase: 'unsupported' }); this.initialized = true; return; }
    const mode = await this.observe(this.native.isAutoUpdateEnabled(), STATE_WAIT_MS);
    if (typeof mode?.enabled !== 'boolean') throw new Error('INVALID_UPDATE_STATE');
    if (this.destroyed) return;
    this.nativeAutomatic = mode.enabled;
    if (mode.enabled) {
      // Native notifications are not retained. Subscribe before reading the
      // running bundle, raw list and next, including on a cold foreground visit.
      this.patch({ supported: true, nativeAutomatic: true });
    } else {
      await this.snapshot(mode);
      if (!this.state.supported || this.destroyed) { this.initialized = true; return; }
    }
    // JS cannot switch native autoUpdate. Never race its pre-JS updater.
    const preference = this.nativeAutomatic ? null : this.host.readPreference();
    this.patch({ preference, automatic: this.nativeAutomatic ? null : (preference ?? false) });
    if (!this.listeners.length) {
      const added: PluginListenerHandle[] = [];
      let listening = true;
      const add = async (request: Promise<PluginListenerHandle>) => {
        try { added.push(await this.observe(request, STATE_WAIT_MS)); }
        catch (error) {
          // A registration can finish after the next init. Remove just its
          // own handle and ignore callbacks from this abandoned attempt.
          void request.then(handle => handle.remove()).catch(() => undefined);
          throw error;
        }
      };
      try {
        await add(this.host.onActive(active => {
          if (!listening || this.destroyed) return;
          this.active = active;
          if (!active) { this.foregroundVisit++; this.clearStartupResult(); this.checkCompanion = undefined; this.cancelCheck(); }
          else if (this.initialized) {
            if (this.nativeAutomatic || this.lateDownload) this.requestNativeRefresh();
            else this.maybeAutomatic();
          }
        }));
        const events = ['download', 'downloadComplete', 'downloadFailed', 'updateFailed'];
        if (this.nativeAutomatic) {
          events.unshift('updateCheckResult');
          events.push('noNeedUpdate', 'appReady', 'updateAvailable', 'setNext');
        }
        for (const name of events) {
          if (this.destroyed) break;
          await add(this.native.addListener(name, event => { if (listening) this.nativeEvent(name, event); }));
        }
        if (this.destroyed) this.removeListeners(added);
        else this.listeners.push(...added);
      } catch (error) { listening = false; this.clearStartupResult(); this.removeListeners(added); throw error; }
    }
    if (this.destroyed) return;
    // A setNext arriving mid-read queues one refresh behind init(), even
    // when list and next disagree because the selection just changed.
    this.initialized = true;
    if (mode.enabled) await this.snapshot(mode);
  }
  setAutomatic(value: boolean): Promise<boolean> {
    if (this.preferenceOperation) return Promise.resolve(false);
    this.preferenceOperation = (async () => {
      await this.init();
      if (!this.state.supported || this.nativeAutomatic || this.destroyed) return false;
      this.patch({ saving: true, error: null });
      try {
        this.host.writePreference(value);
        this.patch({ preference: value });
        this.automaticGeneration += 1;
        this.patch({ automatic: value });
        if (!value) this.cancelCheck(); else this.maybeAutomatic();
        return true;
      } catch { this.patch({ error: 'preference' }); return false; }
      finally { this.patch({ saving: false }); }
    })().finally(() => { this.preferenceOperation = undefined; });
    return this.preferenceOperation;
  }
  private maybeAutomatic(): void {
    if (this.destroyed || this.pendingNative || this.nativeAutomatic || !this.active || !this.state.automatic || this.automaticAttempted || this.automaticQueued) return;
    if (this.operation && this.operationKind !== 'check') {
      void this.operation.then(() => this.maybeAutomatic()); return;
    }
    this.automaticQueued = true;
    const generation = this.automaticGeneration;
    void this.checkUpdate().then(async () => {
      if (this.queryDispatched || this.queryComplete) this.automaticAttempted = true;
      if (this.destroyed || !this.active || !this.state.automatic || generation !== this.automaticGeneration) return;
      if (this.state.phase === 'available') await this.download(false, generation);
      // Applying/restarting is an explicit user action; no synthetic ready acknowledgement.
    }).finally(() => { this.automaticQueued = false; });
  }

  /** Cancellation retires observation, not the native promise or its single-flight reservation. */
  checkUpdate(force = false): Promise<void> {
    if (this.operation) return this.operation;
    if (this.queryComplete && !force) return Promise.resolve();
    const visit = this.foregroundVisit;
    return this.run(async () => {
      this.queryDispatched = false;
      if (!this.active || this.nativeWorking || this.state.phase === 'applying'
        || (this.nativeAutomatic && (!force || this.state.phase === 'checking'))) return;
      const revision = this.nativeRevision;
      await this.snapshot();
      // A native selection or worker event may arrive after list/next were
      // requested. Its own reconciliation must run before another enqueue.
      if (this.nativeAutomatic && revision !== this.nativeRevision) return;
      if (!this.state.supported || !this.active || this.destroyed || visit !== this.foregroundVisit || this.nativeWorking || this.selected) return;
      if (this.nativeAutomatic) {
        if (force) await this.requestNativeCheck();
        return;
      }
      this.queryRetired = false;
      this.queryComplete = false;
      this.latest = undefined;
      this.patch({ phase: 'checking', availableVersion: '', error: null });
      this.queryDispatched = true;
      const latest = await this.observe(this.native.getLatest(), OPERATION_WAIT_MS, 'check');
      if (this.queryRetired || !this.active || this.destroyed) return;
      if (latest?.kind === 'up_to_date') { this.queryComplete = true; this.latest = undefined; this.patch({ phase: 'current', availableVersion: '' }); return; }
      if (latest?.kind === 'blocked') throw new Error('UPDATE_BLOCKED');
      if (latest?.kind !== undefined) throw new Error('UPDATE_CLASSIFICATION_FAILED');
      if (!latest || latest.error || typeof latest.version !== 'string' || !latest.version.trim()) throw new Error('INVALID_LATEST');
      if (latest.version === this.state.currentVersion) {
        this.queryComplete = true; this.latest = undefined; this.patch({ phase: 'current', availableVersion: '' }); return;
      }
      if (typeof latest.url !== 'string' || !/^https?:\/\//.test(latest.url)) throw new Error('INVALID_DOWNLOAD');
      this.queryComplete = true;
      this.latest = latest;
      this.patch({ phase: 'available', availableVersion: latest.version });
    }, 'check');
  }
  checkForUpdate(): Promise<boolean> { return this.checkUpdate().then(() => this.hasNewVersion); }
  private async requestNativeCheck(): Promise<void> {
    this.checkCompanion = undefined;
    // Queue through the native single-flight worker. An enqueue receipt is not a version result.
    if (!this.native.triggerUpdateCheck) throw new Error('NO_NATIVE_QUEUE');
    this.patch({ phase: 'checking', availableVersion: '', progress: null, error: null });
    if (this.destroyed || !this.active || this.state.phase !== 'checking') return;
    this.sameVersionCheck = this.acceptedBundle
      ? { base: this.acceptedBundle, queued: false, stage: 'start' } : undefined;
    let reply;
    try {
      reply = await this.observe(this.native.triggerUpdateCheck(), OPERATION_WAIT_MS, 'check');
    } catch (error) {
      // Worker events and the queue acknowledgement travel independently.
      // A rejected acknowledgement cannot undo an observed worker result.
      // A timeout still owns a pending native request until it actually settles.
      if (!this.pendingNative && this.state.phase !== 'checking') return;
      throw error;
    }
    if (this.destroyed || this.state.phase !== 'checking') return;
    if (!(reply?.status === 'queued' && reply.queued === true)
      && !(reply?.status === 'already_running' && reply.queued === false)) throw new Error('CHECK_UNAVAILABLE');
    if (reply.status !== 'queued') this.sameVersionCheck = undefined;
    if (this.sameVersionCheck) {
      this.sameVersionCheck.queued = true;
      if (this.sameVersionCheck.stage === 'complete') this.requestNativeRefresh();
    }
    this.nativeCheckTimer = setTimeout(() => {
      if (this.destroyed || this.state.phase !== 'checking') return;
      this.patch({ phase: 'error', error: 'check' });
      this.requestNativeRefresh();
    }, OPERATION_WAIT_MS);
  }
  cancelCheck(): void {
    if (this.state.phase !== 'checking') return;
    if (this.nativeAutomatic) { this.patch({ phase: 'idle' }); return; }
    this.queryRetired = true; this.patch({ phase: 'waiting' });
    // getLatest has no abort contract. Never claim Worker cancellation or enqueue a replacement.
  }
  refreshStatus(): Promise<void> { return this.operation ?? this.run(() => this.snapshot(), 'read'); }
  private requestNativeRefresh(): void {
    if (this.destroyed || !this.active || this.refreshQueued) return;
    if (!this.operation) { void this.refreshStatus(); return; }
    // One fresh read after the current operation covers all missed resumes.
    this.refreshQueued = true;
    void this.operation.then(() => {
      this.refreshQueued = false;
      this.requestNativeRefresh();
    });
  }
  downloadUpdate(retryFailed = false): Promise<void> {
    return this.download(retryFailed);
  }
  private download(retryFailed: boolean, automaticGeneration?: number): Promise<void> {
    if (this.operation) return this.operation;
    const visit = this.foregroundVisit;
    return this.run(async () => {
      const latest = this.latest;
      const allowed = () => this.state.supported && this.active && visit === this.foregroundVisit && !this.destroyed && !this.nativeWorking && !this.nativeAutomatic
        && (automaticGeneration === undefined || (automaticGeneration === this.automaticGeneration && this.state.automatic === true));
      if (!allowed() || !latest?.version || !latest.url) return;
      const before = await this.snapshot();
      if (!allowed() || this.selected || this.latest !== latest) return;
      const copies = before.filter(bundle => bundle.version === latest.version);
      if (copies.length > 1 || copies.some(bundle => !['pending', 'success', ...(retryFailed ? ['error'] : [])].includes(bundle.status))) throw new Error('CACHE_UNRESOLVED');
      this.patch({ phase: 'downloading', progress: 0, error: null });
      const base = this.currentId;
      const remember = (value: AppBundle) => {
        if (this.currentId !== base || this.latest !== latest || this.nativeAutomatic || this.destroyed) return;
        const receipt = this.bundle(value);
        if (receipt.version === latest.version && receipt.id !== base && receipt.checksum
          && ['pending', 'success'].includes(receipt.status)) this.lateDownload = receipt;
      };
      const bundle = this.bundle(await this.observe(this.native.download({ version: latest.version, url: latest.url,
        ...(latest.checksum ? { checksum: latest.checksum } : {}),
        ...(latest.sessionKey ? { sessionKey: latest.sessionKey } : {}),
        ...(latest.manifest ? { manifest: latest.manifest } : {}) }), DOWNLOAD_WAIT_MS, 'download', remember));
      if (bundle.version !== latest.version || !['pending', 'success'].includes(bundle.status)) throw new Error('DOWNLOAD_UNRESOLVED');
      this.nativeWorking = false;
      this.selected = bundle;
      this.patch({ phase: 'ready', nativeWorking: false, progress: 100,
        cached: copies.some(copy => copy.id === bundle.id && ['pending', 'success'].includes(copy.status)), availableVersion: bundle.version });
    }, 'download');
  }
  applyUpdate(): Promise<void> {
    if (this.operation) return this.operation;
    const visit = this.foregroundVisit;
    const allowed = () => this.state.supported && this.active && visit === this.foregroundVisit && !this.nativeAutomatic && !this.nativeWorking && !this.destroyed;
    return this.run(async () => {
      const selected = this.selected;
      if (!selected || !allowed()) return;
      const currentId = this.currentId;
      const currentVersion = this.currentVersion;
      const bundles = await this.snapshot();
      if (!allowed()) return;
      if (this.currentId === selected.id) { this.patch({ phase: 'current', availableVersion: '' }); return; }
      if (this.currentId !== currentId || this.currentVersion !== currentVersion) throw new Error('ACTIVE_BUNDLE_CHANGED');
      const matches = bundles.filter(bundle => bundle.id === selected.id);
      if (matches.length !== 1 || !this.sameCandidate(selected, matches[0])
        || !this.selected || !this.sameCandidate(selected, this.selected)) throw new Error('CACHE_CHANGED');
      const next = await this.observe(this.native.getNextBundle(), STATE_WAIT_MS);
      if (!allowed()) return;
      if (next != null && !this.sameCandidate(selected, this.bundle(next))) throw new Error('OTHER_UPDATE_PENDING');
      this.patch({ phase: 'applying', error: null });
      if (next == null) await this.observe(this.native.next({ id: selected.id }), OPERATION_WAIT_MS, 'apply');
      if (!allowed()) { this.patch({ phase: this.nativeWorking ? 'waiting' : 'ready' }); return; }
      await this.observe(this.native.reload(), OPERATION_WAIT_MS, 'apply');
      // notifyAppReady belongs to the normal app bootstrap; never ACK content from Settings.
    }, 'apply');
  }
  // A timeout ends the UI wait only. A dispatched job keeps its reservation
  // until the actual native promise settles. Never resume the expired chain.
  private async observe<T>(reply: Promise<T>, limit: number, kind?: NativeOperation, onLate?: (value: T) => void): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        if (kind && !this.destroyed) {
          this.pendingNative = kind;
          const settled = () => {
            this.pendingNative = undefined;
            if (this.destroyed) return;
            if (kind === 'check' && this.nativeAutomatic) {
              // A bridge acknowledgement may arrive after setNext or a real
              // check result. Reconcile the native state without resubmitting.
              this.requestNativeRefresh();
              return;
            }
            this.patch({ phase: this.nativeWorking ? 'waiting' : 'idle', nativeWorking: this.nativeWorking,
              progress: null, availableVersion: '', error: null });
            if (kind !== 'check') this.requestNativeRefresh();
          };
          void reply.then(value => {
            try { onLate?.(value); } catch { /* Ignore malformed late receipts. */ }
            settled();
          }, settled);
        }
        reject(new Error('UPDATE_WAIT_EXPIRED'));
      }, limit);
    });
    try { return await Promise.race([reply, deadline]); }
    finally { if (timer !== undefined) clearTimeout(timer); }
  }
  private run(work: () => Promise<unknown>, error: NonNullable<AppUpdateState['error']>): Promise<void> {
    if (this.pendingNative && error !== 'read') return Promise.resolve();
    const operation = (async () => {
      await this.init();
      if (!this.initialized || !this.state.supported || this.destroyed) return;
      this.patch({ busy: true });
      try { await work(); }
      catch {
        if (this.hasQueueResult(this.state.phase)) this.patch({ nativeWorking: true });
        else if (this.pendingNative) this.patch({ phase: 'waiting', error: null, nativeWorking: true, progress: null });
        else this.patch({ phase: 'error', error });
      }
      finally {
        if (this.state.phase === 'waiting' && !this.nativeWorking && !this.pendingNative) this.patch({ phase: 'idle' });
        this.patch({ busy: false });
      }
    })().finally(() => { if (this.operation === operation) { this.operation = undefined; this.operationKind = undefined; } });
    this.operation = operation; this.operationKind = error; return operation;
  }
  // Queue acceptance and the actual worker result use separate bridge
  // messages. The worker may finish while the queue reply is outstanding.
  private hasQueueResult(phase: AppUpdatePhase): boolean {
    return this.pendingNative === 'check' && this.nativeAutomatic
      && ['current', 'activated', 'downloading', 'error'].includes(phase);
  }
  private sameIdentity(expected: AppBundle, actual: AppBundle): boolean {
    return actual.id === expected.id && actual.version === expected.version
      && (actual.checksum ?? '') === (expected.checksum ?? '');
  }
  private sameCandidate(expected: AppBundle, actual: AppBundle): boolean {
    return this.sameIdentity(expected, actual) && ['pending', 'success'].includes(actual.status);
  }
  private async snapshot(mode?: { enabled: boolean }): Promise<AppBundle[]> {
    const revision = this.nativeRevision;
    try {
      return await this.readSnapshot(revision, mode);
    } catch (error) {
      // A failed stale bridge read has no more authority than a stale list.
      // Preserve the worker outcome until its queued refresh can settle it.
      if (this.nativeAutomatic && revision !== this.nativeRevision) return [];
      throw error;
    }
  }
  private async readSnapshot(revision: number, mode?: { enabled: boolean }): Promise<AppBundle[]> {
    const receipt = this.lateDownload;
    // Only a read begun after both events and queue acceptance can confirm them.
    const confirming = this.sameVersionCheck?.queued && this.sameVersionCheck.stage === 'complete'
      ? this.sameVersionCheck : undefined;
    const [current, auto] = await this.observe(Promise.all([
      this.native.current(), mode ?? this.native.isAutoUpdateEnabled(),
    ]), STATE_WAIT_MS);
    const active = this.bundle(current?.bundle);
    if (typeof auto?.enabled !== 'boolean') throw new Error('INVALID_UPDATE_STATE');
    if (!auto.enabled && this.host.manualFeedVerified !== true) {
      // The stock no-feed profile still ships the plugin and can report the installed version.
      // Neither a saved preference nor plugin availability proves a usable update URL.
      this.currentId = active.id;
      this.selected = undefined; this.latest = undefined; this.lateDownload = undefined;
      this.nativeAutomatic = false; this.nativeWorking = false; this.queryComplete = false;
      this.patch({ currentVersion: active.version, supported: false, phase: 'unsupported', automatic: null,
        nativeAutomatic: false, nativeWorking: false, preference: null, availableVersion: '', progress: null, cached: false, error: null });
      return [];
    }
    // getNextBundle can reconcile a stale native selection. Do not call it for a disabled profile.
    const [list, next] = await this.observe(Promise.all([
      this.native.list({ raw: true }), this.native.getNextBundle(),
    ]), STATE_WAIT_MS);
    if (!Array.isArray(list?.bundles)) throw new Error('INVALID_UPDATE_STATE');
    const bundles = list.bundles.map(value => this.bundle(value));
    // Progress, failure and native selection can all overtake this read.
    if (auto.enabled && revision !== this.nativeRevision) return [];
    const previousSelectedId = this.selected?.id;
    const nativeActivated = auto.enabled && this.selected && this.sameCandidate(this.selected, active);
    const changed = !!this.currentId && (this.currentId !== active.id || this.state.currentVersion !== active.version);
    const offeredNowActive = this.latest?.version === active.version;
    let failedSelection = false;
    if (next != null) {
      const pending = this.bundle(next);
      const matches = bundles.filter(bundle => bundle.id === pending.id);
      // Capgo's raw list contains downloaded IDs only. A scheduled return to
      // the built-in package has no download entry and needs no JS mutation.
      const builtinRecovery = auto.enabled && active.id !== 'builtin' && pending.id === 'builtin'
        && pending.status === 'success' && !pending.checksum && matches.length === 0;
      // A failed native set() can leave the exact failed ID scheduled.
      // Allow a fresh native check, never a JS retry, reset or installation.
      failedSelection = auto.enabled && pending.id !== 'builtin' && pending.id !== active.id
        && ['error', 'deleted'].includes(pending.status) && matches.length === 1
        && matches[0].status === pending.status && this.sameIdentity(pending, matches[0]);
      if (!builtinRecovery && !failedSelection && (!['pending', 'success'].includes(pending.status)
        || matches.length !== 1 || !this.sameCandidate(pending, matches[0])))
        throw new Error('NEXT_UNRESOLVED');
      this.selected = failedSelection ? undefined : pending;
    } else if (this.selected && (auto.enabled || changed || !bundles.some(bundle => this.sameCandidate(this.selected, bundle)))) this.selected = undefined;
    const initial = !this.currentId;
    if (changed || this.selected) this.checkCompanion = undefined;
    this.currentId = active.id;
    this.acceptedBundle = active.status === 'success' ? active : undefined;
    if (this.sameVersionCheck && (!auto.enabled || !this.acceptedBundle || next != null
      || !this.sameIdentity(this.sameVersionCheck.base, active))) this.sameVersionCheck = undefined;
    if (changed) { this.latest = undefined; this.queryComplete = false; }
    this.nativeWorking = bundles.some(bundle => bundle.status === 'downloading' || bundle.status === 'deleting');
    if (receipt && this.lateDownload === receipt && !this.nativeWorking) {
      // A completed manual download is not necessarily scheduled as next.
      // Reconcile the exact returned ID, never infer ownership from version.
      this.lateDownload = undefined;
      const copies = bundles.filter(b => b.id === receipt.id || b.version === receipt.version);
      if (next == null && !changed && !auto.enabled && copies.length === 1
        && this.sameCandidate(receipt, copies[0])) this.selected = copies[0];
    }
    if (changed || auto.enabled) this.lateDownload = undefined;
    if (this.selected?.id === active.id) this.selected = undefined;
    // A confirmed native selection is visible even if raw history still
    // contains an unrelated worker. Keep the worker guard for all actions.
    // Android can emit downloadFailed before it persists ERROR. A still-busy
    // list keeps actions locked, but cannot turn that failure back into progress.
    const settlingFailure = auto.enabled && !changed && this.state.error === 'download'
      && bundles.some(b => b.status === 'downloading' && b.version === this.failedDownloadVersion);
    // A failure for an earlier version must not hide a different transfer.
    // Show a percentage only when it belongs to a still-running bundle ID.
    const keepProgress = bundles.some(b => b.status === 'downloading' && b.id === this.progressBundleId);
    const observed = auto.enabled && this.selected ? 'ready'
      : settlingFailure ? 'error'
      : bundles.some(bundle => bundle.status === 'deleting') ? 'waiting'
      : this.nativeWorking ? 'downloading' : this.selected ? 'ready'
      : failedSelection ? 'error'
      : nativeActivated ? 'activated'
      : confirming && confirming === this.sameVersionCheck && this.active && this.state.phase === 'checking' ? 'unchanged'
      : !auto.enabled && (previousSelectedId === active.id || (changed && offeredNowActive)) ? 'current'
      : changed ? 'idle'
      : this.state.error === 'read' || ['waiting', 'downloading', 'ready', 'applying'].includes(this.state.phase) ? 'idle' : this.state.phase;
    this.nativeAutomatic = auto.enabled;
    const phase = this.pendingNative && !this.hasQueueResult(observed) ? 'waiting' : observed;
    this.patch({ supported: true, currentVersion: active.version, phase, nativeWorking: this.nativeWorking || !!this.pendingNative,
      nativeAutomatic: auto.enabled, automatic: auto.enabled ? null : (this.state.preference ?? false),
      ...(auto.enabled && !keepProgress ? { progress: null } : {}),
      ...(phase !== 'error' ? { error: null } : failedSelection ? { error: 'apply' as const } : {}),
      ...(this.selected ? { availableVersion: this.selected.version }
        : previousSelectedId || changed || failedSelection ? { availableVersion: '', cached: false, progress: null } : {}) });
    if (initial && auto.enabled && this.active && !this.selected && !this.nativeWorking && !failedSelection
      && !this.destroyed && this.state.error !== 'apply') {
      const check = this.startupCheck;
      const matches = check && check.id === active.id && check.version === active.version;
      if (this.startupFailureVersion) {
        const paired = matches && check.companion === this.startupFailureVersion;
        this.patch({ phase: 'error', error: paired || this.sameRunningVersion(this.startupFailureVersion) ? 'check' : 'download' });
      } else if (matches && this.state.phase === 'idle') {
        this.checkCompanion = check.companion;
        this.patch(check.current ? { phase: 'current', error: null } : { phase: 'error', error: 'check' });
      }
    }
    this.clearStartupResult();
    return bundles;
  }

  private clearStartupResult(): void {
    this.startupCheck = undefined;
    this.startupFailureVersion = undefined;
  }

  private sameRunningVersion(version: string): boolean {
    return !!this.acceptedBundle && !!version && version === this.currentVersion && !this.nativeWorking && !this.selected;
  }

  private nativeEvent(name: string, event: any): void {
    if (this.destroyed || !this.state.supported) return;
    if (name === 'noNeedUpdate' || name === 'appReady') {
      const check = this.sameVersionCheck;
      if (!check || !this.active || this.state.phase !== 'checking' || check.stage === 'complete') return;
      // A retained appReady or noNeedUpdate alone says nothing about success.
      // Capgo also emits noNeedUpdate after failures. Never infer "latest" here.
      if (name === 'appReady' && check.stage !== 'seen') return;
      if (event?.bundle?.status !== 'success' || !this.sameIdentity(check.base, event.bundle)
        || (name === 'appReady' && event.status !== 'No need to update')) {
        this.sameVersionCheck = undefined;
        return;
      }
      if (name === 'noNeedUpdate') check.stage = 'seen';
      else {
        check.stage = 'complete';
        if (check.queued) this.requestNativeRefresh();
      }
      return;
    }
    if (name === 'setNext' || name === 'downloadComplete' || name === 'updateAvailable') {
      this.sameVersionCheck = undefined;
      if (this.nativeAutomatic) this.nativeRevision++;
    }
    if (name === 'setNext') {
      // Native can commit next well after the download notifications. Trust
      // only the fresh getNextBundle/list pair, never the event payload.
      if (this.nativeAutomatic) this.requestNativeRefresh();
      return;
    }
    if (name === 'updateCheckResult') {
      if (!this.nativeAutomatic || !this.active || this.nativeWorking || this.selected) return;
      const companion = event?.kind === 'failed' && typeof event.version === 'string' ? event.version : undefined;
      if (!this.currentId) {
        const bundle = event?.bundle;
        if (typeof bundle?.id === 'string' && typeof bundle.version === 'string') {
          this.startupCheck = { id: bundle.id, version: bundle.version, current: event.kind === 'up_to_date', companion };
        }
        return;
      }
      if (event?.bundle?.id !== this.currentId || event.bundle.version !== this.currentVersion) return;
      this.checkCompanion = companion;
      this.patch(event.kind === 'up_to_date'
        ? { phase: 'current', error: null } : { phase: 'error', error: 'check' });
      return;
    }
    if (name === 'download') {
      this.clearStartupResult();
      this.checkCompanion = undefined;
      this.nativeRevision++;
      this.progressBundleId = typeof event?.bundle?.id === 'string' ? event.bundle.id : undefined;
      this.failedDownloadVersion = undefined;
      this.nativeWorking = true;
      this.patch({ nativeWorking: true, ...(this.nativeAutomatic ? { phase: 'downloading', error: null } as const : {}) });
      if (typeof event?.percent === 'number' && Number.isFinite(event.percent)) this.patch({ progress: Math.max(0, Math.min(100, event.percent)) });
    } else {
      // Failure events lack a guaranteed job ID. Only a fresh snapshot or our settled download releases the guard.
      if ((name === 'downloadComplete' || name === 'updateAvailable') && this.nativeAutomatic) {
        // Capgo can emit both events before it records next. Recheck once and never
        // offer activation from an event or a cached version alone.
        this.requestNativeRefresh();
        clearTimeout(this.nextBundleTimer);
        this.nextBundleTimer = setTimeout(() => {
          if (!this.selected) this.requestNativeRefresh();
        }, 500);
      }
      if (name === 'downloadFailed' || name === 'updateFailed') {
        const companion = this.checkCompanion;
        this.checkCompanion = undefined;
        if (this.nativeAutomatic && name === 'downloadFailed' && !this.nativeWorking) {
          // A failed getLatest also fires downloadFailed with the running version,
          // even if no download began. Never report it as an installation failure.
          if (this.selected || this.state.error === 'apply') return;
          if (typeof event?.version === 'string' && event.version && !event.error) {
            if (!this.currentId) {
              this.startupFailureVersion = event.version;
              return;
            }
            if ((this.state.error === 'check' && companion === event.version) || this.sameRunningVersion(event.version)) {
              this.patch({ phase: 'error', error: 'check' });
              return;
            }
          }
        }
        this.clearStartupResult();
        this.failedDownloadVersion = name === 'downloadFailed' && typeof event?.version === 'string'
          ? event.version : undefined;
        const reconcile = this.nativeAutomatic && (this.nativeWorking || !!this.operation);
        if (reconcile) this.nativeRevision++;
        this.patch({ phase: 'error', error: name === 'updateFailed' ? 'apply' : 'download' });
        if (reconcile) {
          this.requestNativeRefresh();
          // finishDownload reports failure before saving its terminal status.
          // Allow one more read, never a retry or a release based on time.
          const revision = this.nativeRevision;
          clearTimeout(this.nextBundleTimer);
          this.nextBundleTimer = setTimeout(() => {
            if (revision === this.nativeRevision && this.nativeWorking) this.requestNativeRefresh();
          }, 500);
        }
      }
    }
  }
  private bundle(value: any): AppBundle {
    if (!value || typeof value.id !== 'string' || !value.id.trim() || typeof value.version !== 'string'
      || (value.checksum != null && typeof value.checksum !== 'string')
      || !value.version.trim() || !['pending', 'success', 'error', 'downloading', 'deleted', 'deleting'].includes(value.status)) throw new Error('INVALID_BUNDLE');
    return { id: value.id, version: value.version, status: value.status,
      ...(typeof value.checksum === 'string' ? { checksum: value.checksum } : {}) };
  }
  private patch(value: Partial<AppUpdateState>): void {
    if (value.phase && value.phase !== 'checking') {
      clearTimeout(this.nativeCheckTimer);
      this.sameVersionCheck = undefined;
    }
    if (!this.destroyed) this.state$.next({ ...this.state, ...value });
  }
  private removeListeners(handles: PluginListenerHandle[]): void {
    for (const handle of handles) {
      try { void handle.remove().catch(() => undefined); }
      catch { /* Already retired by the native bridge. */ }
    }
  }
  ngOnDestroy(): void {
    this.destroyed = true; this.queryRetired = true;
    clearTimeout(this.nativeCheckTimer); clearTimeout(this.nextBundleTimer);
    this.removeListeners(this.listeners.splice(0)); this.state$.complete();
  }
}
