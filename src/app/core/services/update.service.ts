import { Inject, Injectable, OnDestroy } from '@angular/core';
import type { PluginListenerHandle } from '@capacitor/core';
import { BehaviorSubject } from 'rxjs';
import { APP_UPDATER, APP_UPDATE_HOST, AppBundle, AppLatest, AppUpdaterPort, AppUpdateHost } from './app-updater.port';

export type AppUpdatePhase = 'idle' | 'unsupported' | 'checking' | 'waiting' | 'current'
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
  private queryRetired = false;
  private active = false;
  private destroyed = false;
  private nativeWorking = false;
  private nativeAutomatic = true;
  private automaticAttempted = false;
  private automaticQueued = false;
  private queryDispatched = false;
  private automaticGeneration = 0;
  private queryComplete = false;
  private currentId = '';
  private readonly listeners: PluginListenerHandle[] = [];

  constructor(@Inject(APP_UPDATER) private readonly native: AppUpdaterPort,
    @Inject(APP_UPDATE_HOST) private readonly host: AppUpdateHost) {}
  get state(): AppUpdateState { return this.state$.value; }
  get currentVersion(): string { return this.state.currentVersion; }
  get hasNewVersion(): boolean { return this.state.phase === 'available' || this.state.phase === 'ready'; }

  init(): Promise<void> {
    if (this.initialization) return this.initialization;
    if (this.initialized || this.destroyed) return Promise.resolve();
    this.initialization = this.initialize().catch(() => this.patch({ phase: 'error', error: 'read' }))
      .finally(() => { this.initialization = undefined; });
    void this.initialization.then(() => this.maybeAutomatic());
    return this.initialization;
  }
  private async initialize(): Promise<void> {
    if (!this.host.available()) { this.patch({ phase: 'unsupported' }); this.initialized = true; return; }
    this.patch({ supported: true });
    const preference = this.host.readPreference();
    this.patch({ preference });
    await this.snapshot();
    // JS cannot switch native autoUpdate. Never race its pre-JS updater.
    this.patch({ automatic: this.nativeAutomatic ? null : (preference ?? false) });
    if (!this.listeners.length) {
      const added: PluginListenerHandle[] = [];
      try {
        added.push(await this.host.onActive(active => {
          this.active = active;
          if (!active) this.cancelCheck();
          else if (this.initialized) this.maybeAutomatic();
        }));
        for (const name of ['download', 'downloadComplete', 'downloadFailed', 'updateFailed']) {
          if (this.destroyed) break;
          added.push(await this.native.addListener(name, event => this.nativeEvent(name, event)));
        }
        if (this.destroyed) await Promise.allSettled(added.map(listener => listener.remove()));
        else this.listeners.push(...added);
      } catch (error) { await Promise.allSettled(added.map(listener => listener.remove())); throw error; }
    }
    this.initialized = true;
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
    if (this.destroyed || this.nativeAutomatic || !this.active || !this.state.automatic || this.automaticAttempted || this.automaticQueued) return;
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
    return this.run(async () => {
      this.queryDispatched = false;
      if (!this.active || this.nativeWorking || this.nativeAutomatic || this.state.phase === 'applying') return;
      await this.snapshot();
      if (!this.active || this.nativeAutomatic || this.nativeWorking || this.selected) return;
      this.queryRetired = false;
      this.queryComplete = false;
      this.latest = undefined;
      this.patch({ phase: 'checking', availableVersion: '', error: null });
      this.queryDispatched = true;
      const latest = await this.native.getLatest();
      if (this.queryRetired || !this.active || this.destroyed) return;
      if (latest?.kind === 'up_to_date') { this.queryComplete = true; this.latest = undefined; this.patch({ phase: 'current', availableVersion: '' }); return; }
      if (latest?.kind === 'blocked') throw new Error('UPDATE_BLOCKED');
      if (latest?.kind !== undefined) throw new Error('UPDATE_CLASSIFICATION_FAILED');
      if (!latest || latest.error || typeof latest.version !== 'string' || !latest.version.trim()) throw new Error('INVALID_LATEST');
      this.queryComplete = true;
      if (latest.version === this.state.currentVersion) {
        this.latest = undefined; this.patch({ phase: 'current', availableVersion: '' }); return;
      }
      if (typeof latest.url !== 'string' || !/^https?:\/\//.test(latest.url)) throw new Error('INVALID_DOWNLOAD');
      this.latest = latest;
      this.patch({ phase: 'available', availableVersion: latest.version });
    }, 'check');
  }
  checkForUpdate(): Promise<boolean> { return this.checkUpdate().then(() => this.hasNewVersion); }
  cancelCheck(): void {
    if (this.state.phase !== 'checking') return;
    this.queryRetired = true; this.patch({ phase: 'waiting' });
    // getLatest has no abort contract. Never claim Worker cancellation or enqueue a replacement.
  }
  refreshStatus(): Promise<void> { return this.operation ?? this.run(() => this.snapshot(), 'read'); }
  downloadUpdate(retryFailed = false): Promise<void> {
    return this.download(retryFailed);
  }
  private download(retryFailed: boolean, automaticGeneration?: number): Promise<void> {
    if (this.operation) return this.operation;
    return this.run(async () => {
      const latest = this.latest;
      const allowed = () => this.active && !this.destroyed && !this.nativeWorking && !this.nativeAutomatic
        && (automaticGeneration === undefined || (automaticGeneration === this.automaticGeneration && this.state.automatic === true));
      if (!allowed() || !latest?.version || !latest.url) return;
      const before = await this.snapshot();
      if (!allowed() || this.selected) return;
      const copies = before.filter(bundle => bundle.version === latest.version);
      if (copies.length > 1 || copies.some(bundle => !['pending', 'success', ...(retryFailed ? ['error'] : [])].includes(bundle.status))) throw new Error('CACHE_UNRESOLVED');
      this.patch({ phase: 'downloading', progress: 0, error: null });
      const bundle = this.bundle(await this.native.download({ version: latest.version, url: latest.url,
        ...(latest.checksum ? { checksum: latest.checksum } : {}),
        ...(latest.sessionKey ? { sessionKey: latest.sessionKey } : {}),
        ...(latest.manifest ? { manifest: latest.manifest } : {}) }));
      if (bundle.version !== latest.version || !['pending', 'success'].includes(bundle.status)) throw new Error('DOWNLOAD_UNRESOLVED');
      this.nativeWorking = false;
      this.selected = bundle;
      this.patch({ phase: 'ready', nativeWorking: false, progress: 100,
        cached: copies.some(copy => copy.id === bundle.id && ['pending', 'success'].includes(copy.status)), availableVersion: bundle.version });
    }, 'download');
  }
  applyUpdate(): Promise<void> {
    if (this.operation) return this.operation;
    return this.run(async () => {
      const selected = this.selected;
      if (!selected || !this.active || this.nativeWorking || this.nativeAutomatic) return;
      const bundles = await this.snapshot();
      if (!this.active || this.nativeAutomatic || this.nativeWorking || this.destroyed) return;
      if (this.currentId === selected.id) { this.patch({ phase: 'current', availableVersion: '' }); return; }
      const matches = bundles.filter(bundle => bundle.id === selected.id && bundle.version === selected.version
        && ['pending', 'success'].includes(bundle.status));
      if (matches.length !== 1) throw new Error('CACHE_CHANGED');
      const next = await this.native.getNextBundle();
      if (!this.active || this.nativeAutomatic || this.nativeWorking || this.destroyed) return;
      if (next != null && this.bundle(next).id !== selected.id) throw new Error('OTHER_UPDATE_PENDING');
      this.patch({ phase: 'applying', error: null });
      if (next == null) await this.native.next({ id: selected.id });
      if (!this.active || this.nativeWorking || this.destroyed) { this.patch({ phase: this.nativeWorking ? 'waiting' : 'ready' }); return; }
      await this.native.reload();
      // notifyAppReady belongs to the normal app bootstrap; never ACK content from Settings.
    }, 'apply');
  }
  private run(work: () => Promise<unknown>, error: NonNullable<AppUpdateState['error']>): Promise<void> {
    const operation = (async () => {
      await this.init();
      if (!this.initialized || !this.state.supported || this.destroyed) return;
      this.patch({ busy: true });
      try { await work(); }
      catch { this.patch({ phase: 'error', error }); }
      finally {
        if (this.state.phase === 'waiting' && !this.nativeWorking) this.patch({ phase: 'idle' });
        this.patch({ busy: false });
      }
    })().finally(() => { if (this.operation === operation) { this.operation = undefined; this.operationKind = undefined; } });
    this.operation = operation; this.operationKind = error; return operation;
  }
  private async snapshot(): Promise<AppBundle[]> {
    const [current, list, auto, next] = await Promise.all([
      this.native.current(), this.native.list({ raw: true }), this.native.isAutoUpdateEnabled(), this.native.getNextBundle(),
    ]);
    const active = this.bundle(current?.bundle);
    this.currentId = active.id;
    if (!Array.isArray(list?.bundles) || typeof auto?.enabled !== 'boolean') throw new Error('INVALID_UPDATE_STATE');
    const bundles = list.bundles.map(value => this.bundle(value));
    const previousSelectedId = this.selected?.id;
    this.nativeWorking = bundles.some(bundle => bundle.status === 'downloading' || bundle.status === 'deleting');
    if (next != null) {
      const pending = this.bundle(next);
      if (!bundles.some(bundle => bundle.id === pending.id && bundle.version === pending.version
        && ['pending', 'success'].includes(bundle.status))) throw new Error('NEXT_UNRESOLVED');
      this.selected = pending;
    } else if (this.selected && !bundles.some(bundle => bundle.id === this.selected.id && bundle.version === this.selected.version
      && ['pending', 'success'].includes(bundle.status))) this.selected = undefined;
    if (this.selected?.id === active.id) this.selected = undefined;
    const phase = bundles.some(bundle => bundle.status === 'deleting') ? 'waiting'
      : this.nativeWorking ? 'downloading' : this.selected ? 'ready'
      : previousSelectedId === active.id ? 'current'
      : ['downloading', 'ready', 'applying'].includes(this.state.phase) ? 'idle' : this.state.phase;
    this.nativeAutomatic = auto.enabled;
    this.patch({ currentVersion: active.version, phase, nativeWorking: this.nativeWorking,
      nativeAutomatic: auto.enabled, automatic: auto.enabled ? null : (this.state.preference ?? false),
      ...(this.selected ? { availableVersion: this.selected.version } : {}) });
    return bundles;
  }
  private nativeEvent(name: string, event: any): void {
    if (this.destroyed) return;
    if (name === 'download') {
      this.nativeWorking = true;
      this.patch({ nativeWorking: true });
      if (typeof event?.percent === 'number' && Number.isFinite(event.percent)) this.patch({ progress: Math.max(0, Math.min(100, event.percent)) });
    } else {
      // Failure events lack a guaranteed job ID. Only a fresh snapshot or our settled download releases the guard.
      if (name === 'downloadFailed' || name === 'updateFailed') this.patch({ phase: 'error', error: name === 'updateFailed' ? 'apply' : 'download' });
    }
  }
  private bundle(value: any): AppBundle {
    if (!value || typeof value.id !== 'string' || !value.id.trim() || typeof value.version !== 'string'
      || !value.version.trim() || !['pending', 'success', 'error', 'downloading', 'deleted', 'deleting'].includes(value.status)) throw new Error('INVALID_BUNDLE');
    return { id: value.id, version: value.version, status: value.status,
      ...(typeof value.checksum === 'string' ? { checksum: value.checksum } : {}) };
  }
  private patch(value: Partial<AppUpdateState>): void { if (!this.destroyed) this.state$.next({ ...this.state, ...value }); }
  ngOnDestroy(): void { this.destroyed = true; this.queryRetired = true; for (const listener of this.listeners.splice(0)) void listener.remove(); this.state$.complete(); }
}
