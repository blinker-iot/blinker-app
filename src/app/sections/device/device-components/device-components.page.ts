import { ChangeDetectorRef, Component, ElementRef, OnDestroy, OnInit, ViewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { NgTemplateOutlet } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { GatewayHttpError } from '../../../core/model/response.model';
import { DeviceV2ManagementService } from '../../../core/services/device-v2-management.service';
import { CapabilityDisplayMetadata, DeviceDisplayMetadata, capabilityDisplayName, mergeCapabilityNames } from '../../../core/device-v2/display-metadata';
import { ActivatedRoute } from '@angular/router';
import {
  IonBackButton,
  IonButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonModal,
  IonSpinner,
  IonTitle,
  IonToggle,
  IonToolbar,
} from '@ionic/angular/standalone';
import { Subscription } from 'rxjs';

import { API } from '../../../configs/api.config';
import { assertDeviceV2AccountContext, captureDeviceV2AccountContext, DeviceV2AccountContext } from '../../../core/device-v2/account-scope';
import { DeviceUiConnection, DeviceUiEndpoint, DeviceUiPort, DeviceUiSnapshot } from '../../../core/device-v2/device-ui.port';
import { generateAutomaticPageLayout } from '../../../core/device-v2/automatic-page-layout';
import {
  generateDefaultPageLayout, isExtraReading, migratePageLayout, PageLayout, PageLayoutWidget, parsePageLayout,
} from '../../../core/device-v2/page-layout';
import { placeWidget } from '../../../core/device-v2/panel-document';
import { widgetVariant } from '../../../core/device-v2/page-widget';
import type { UiTheme } from '../../../core/device-v2/ui-theme';
import { BlinkerDevice } from '../../../core/model/device.model';
import { AuthSessionScope, captureAuthSessionScope, isAuthSessionScopeCurrent } from '../../../core/services/auth-session-scope';
import { DataService } from '../../../core/services/data.service';
import { DeviceService } from '../../../core/services/device.service';
import { cloudConsole, consoleLayout, consoleWriteConflict, DeviceConsole, DeviceConsoleService, installConsole } from '../../../core/services/device-console.service';
import { DeviceV2PageLayoutRecord, DeviceV2PageLayoutService } from '../../../core/services/device-v2-page-layout.service';
import { readDeviceTheme } from '../../../device/device-theme';
import { PageLayoutPanelComponent, PanelCard } from '../../../device/v2/panel/page-layout-panel';
import { WidgetInspectorComponent } from '../widget-inspector/widget-inspector';
import { distinguishFieldLabels, VARIANT_LABELS } from '../widget-inspector/widget-labels';

class ConsoleEditDenied extends Error {}

interface AliasSession {
  device: BlinkerDevice;
  account: DeviceV2AccountContext;
  scope: AuthSessionScope;
  manifest: string;
}

interface StyleDraft {
  widget: PageLayoutWidget;
  layout: PageLayout;
  revision: number;
  consoleRevision?: number;
  context?: DeviceV2AccountContext;
  invalid?: boolean;
  conflicted?: boolean;
  reading?: boolean;
  latest?: { source: DeviceConsole; layout: PageLayout; widget: PageLayoutWidget };
}

@Component({
  selector: 'app-device-components',
  standalone: true,
  imports: [
    FormsModule,
    NgTemplateOutlet,
    IonBackButton,
    IonButton,
    IonButtons,
    IonContent,
    IonHeader,
    IonModal,
    IonSpinner,
    IonTitle,
    IonToggle,
    IonToolbar,
    PageLayoutPanelComponent,
    WidgetInspectorComponent,
  ],
  templateUrl: './device-components.page.html',
  styleUrls: ['./device-components.page.scss'],
})
export class DeviceComponentsPage implements OnInit, OnDestroy {
  aliases?: DeviceDisplayMetadata;
  aliasBusy = false;
  aliasError = '';
  aliasSaved = false;
  aliasNeedsReload = false;
  private aliasGeneration = 0;
  private aliasEditor?: { session: AliasSession; original: DeviceDisplayMetadata };
  private pendingAliasRead?: AliasSession;
  private pageActive = true;
  private appActive = true;

  get canEditAliases(): boolean {
    return this.pageActive && !this.destroyed && !this.loading && this.writable && !!this.snapshot?.manifestFingerprint
      && !!this.device && this.data.getDevice(this.id) === this.device && this.device.config.mode === 'bbp2'
      && !this.device.config.isShared && !this.device.config.disabled && !this.device.config.isPreview;
  }

  private aliasCurrent(session: AliasSession): boolean {
    if (!this.canEditAliases || this.device !== session.device
      || this.snapshot?.manifestFingerprint !== session.manifest) return false;
    try {
      assertDeviceV2AccountContext(this.data, session.account);
      return isAuthSessionScopeCurrent(session.scope);
    } catch { return false; }
  }

  private resetAliases(): void {
    ++this.aliasGeneration;
    this.aliasNeedsReload = false;
    this.aliasBusy = false;
    this.aliasSaved = false;
    this.aliasError = '';
    this.aliases = undefined;
    this.aliasEditor = undefined;
    this.pendingAliasRead = undefined;
  }

  cancelAliases(): void {
    if (!this.aliasBusy) this.resetAliases();
  }

  private aliasFailure(error: unknown, writing: boolean): void {
    const status = error instanceof GatewayHttpError ? error.httpStatus
      : error instanceof HttpErrorResponse ? error.status : undefined;
    if (status && [401, 403, 404, 410].includes(status)) {
      this.resetAliases();
      this.aliasError = '暂时无法访问这台设备，请返回设备列表核对账号和权限。';
      this.cd.markForCheck();
      return;
    }
    // A missing receipt may mean the write succeeded. Keep the draft visible
    // for comparison, but only a fresh metadata read can enable another PUT.
    this.aliasNeedsReload = true;
    this.aliasError = status === 409 || (error instanceof Error && error.message === 'stale-display-metadata')
      ? '名称已更新，请重新读取后核对。'
      : writing ? '保存结果尚未确认，请重新读取后核对。'
        : '暂时无法获取功能名称，请检查网络后重新读取。';
  }

  // The stored list is sparse. An old field may reuse the same key as a new
  // one with a different type. Preserve it until the user explicitly renames
  // the replacement, but never project its title or boolean labels onto it.
  private installAliases(session: AliasSession, original: DeviceDisplayMetadata): void {
    if (original.logicalDeviceId !== this.id || (session.device.displayMetadata?.revision ?? -1) > original.revision) {
      throw new Error('stale-display-metadata');
    }
    this.data.updateDeviceV2DisplayMetadata(original);
    if (!this.aliasCurrent(session)) return;
    const draft = structuredClone(original);
    const rows = new Map(draft.capabilities.map(row => [row.key, row]));
    for (const { key, manifestKind: kind, manifestType: type } of this.snapshot!.endpoints) {
      if (kind === undefined || type === undefined) continue;
      const old = rows.get(key);
      if (old?.kind !== kind || old.type !== type) rows.set(key, { key, kind, type });
    }
    draft.capabilities = [...rows.values()];
    this.aliasEditor = { session, original };
    this.aliasNeedsReload = false;
    this.aliases = draft;
  }

  async loadAliases(): Promise<void> {
    if (!this.canEditAliases || this.aliasBusy) return;
    if (this.aliasEditor && !this.aliasCurrent(this.aliasEditor.session)) this.resetAliases();
    const generation = ++this.aliasGeneration;
    this.aliasBusy = true;
    this.aliasSaved = false;
    this.aliasError = '';
    try {
      const session = { device: this.device!, manifest: this.snapshot!.manifestFingerprint!,
        account: captureDeviceV2AccountContext(this.data, API.BASE_URL), scope: captureAuthSessionScope() };
      this.pendingAliasRead = session;
      const result = await this.management.getDisplayMetadataV2(this.id);
      if (generation !== this.aliasGeneration) return;
      if (!this.aliasCurrent(session)) return this.resetAliases();
      this.installAliases(session, result);
    } catch (error) {
      if (generation === this.aliasGeneration) this.aliasFailure(error, false);
    } finally {
      if (generation === this.aliasGeneration) {
        this.pendingAliasRead = undefined;
        this.aliasBusy = false;
        this.cd.markForCheck();
      }
    }
  }

  async saveAliases(): Promise<void> {
    if (this.aliasBusy || this.aliasSaved || this.aliasNeedsReload || !this.aliases || !this.aliasEditor) return;
    const { session, original } = this.aliasEditor;
    if (!this.aliasCurrent(session)) return this.resetAliases();
    const generation = ++this.aliasGeneration;
    this.aliasBusy = true;
    this.aliasError = '';
    try {
      if ((session.device.displayMetadata?.revision ?? -1) > original.revision) throw new Error('stale-display-metadata');
      let draft: DeviceDisplayMetadata;
      try { draft = mergeCapabilityNames(original, this.aliases.capabilities); }
      catch { this.aliasError = '请检查名称长度和特殊字符，然后再保存。'; return; }
      const saved = await this.management.saveDisplayMetadataV2(draft);
      if (generation !== this.aliasGeneration) return;
      if (!this.aliasCurrent(session)) return this.resetAliases();
      this.installAliases(session, saved);
      this.aliasSaved = this.aliasEditor?.original === saved;
    } catch (error) {
      if (generation !== this.aliasGeneration) return;
      if (!this.aliasCurrent(session)) return this.resetAliases();
      this.aliasFailure(error, true);
    } finally {
      if (generation === this.aliasGeneration) { this.aliasBusy = false; this.cd.markForCheck(); }
    }
  }

  readonly id: string;
  device?: BlinkerDevice;
  snapshot?: DeviceUiSnapshot;
  layout?: PageLayout;
  loading = true;
  saving = false;
  error = '';
  configReady = false;
  // Widget being restyled in the editor, with the layout it belongs to.
  editing?: StyleDraft;
  openingStyle?: { key: string; widgetId?: string };
  styleHint?: { key: string; message: string };

  @ViewChild('styleMessage')
  set styleMessage(message: ElementRef<HTMLElement> | undefined) {
    // An alias form can put the first row several screens above this field.
    message?.nativeElement.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }

  private connection?: DeviceUiConnection;
  private connectionContext?: DeviceV2AccountContext;
  private connectionAttempt?: 'pending' | 'ready' | 'failed';
  private stateSubscription?: Subscription;
  private readonly subscriptions = new Subscription();
  private destroyed = false;
  // Revocation ends this subscription. A later grant can refer to the same
  // device and account, but must not accept a reply from before revocation.
  private accessGeneration = 0;
  private accessCurrent(generation: number): boolean {
    return !this.destroyed && generation === this.accessGeneration && !this.snapshot?.accessInvalidated;
  }
  private consoleRevision?: number;
  private consoleContext?: DeviceV2AccountContext;

  constructor(
    route: ActivatedRoute,
    private readonly data: DataService,
    private readonly devices: DeviceService,
    private readonly layouts: DeviceV2PageLayoutService,
    private readonly deviceUi: DeviceUiPort,
    private readonly cd: ChangeDetectorRef,
    private readonly consoles: DeviceConsoleService,
    private readonly management: DeviceV2ManagementService = undefined!,
  ) {
    this.id = route.snapshot.paramMap.get('id') ?? '';
  }

  get writable(): boolean {
    return !!this.snapshot?.manifestAccepted && !this.snapshot.accessInvalidated && !this.snapshot.fromCache;
  }

  get connectionHint(): string {
    if (this.loading || this.saving || this.error || this.aliasError || !this.configReady || !this.connection
      || this.snapshot?.accessInvalidated || this.writable) return '';
    // A ready connection alone cannot turn cached fields into live capabilities.
    const state = this.connectionAttempt === 'pending' ? '正在连接设备'
      : this.connectionAttempt === 'failed' ? '暂未连上设备' : '设备功能尚未同步';
    if (this.editing) return state + '，暂时无法保存。';
    return state + (this.snapshot?.fromCache ? '，仅可查看缓存。' : '。');
  }

  get canReconnect(): boolean {
    return this.connectionAttempt === 'failed' && !!this.connectionHint && this.connectionAllowed();
  }

  reconnect(): void {
    if (this.canReconnect) this.openConnection();
  }

  private connectionAllowed(): boolean {
    const context = this.connectionContext;
    const device = this.device;
    if (!context || context.authority !== API.BASE_URL || !this.appActive || !this.pageActive || this.destroyed
      || this.snapshot?.accessInvalidated || !device || this.data.getDevice(this.id) !== device
      || device.config.mode !== 'bbp2' || device.config.disabled || device.config.isShared) return false;
    try { assertDeviceV2AccountContext(this.data, context); return true; }
    catch { return false; }
  }

  private openConnection(): void {
    if (!this.connectionAllowed()) return;
    if (this.connection && !this.connection.signal?.aborted && this.connectionAttempt !== 'failed') return;
    this.closeConnection();
    const connection = this.connection = this.deviceUi.openConnection(this.id);
    this.connectionAttempt = 'pending';
    const settle = (state: 'ready' | 'failed') => {
      if (this.destroyed || this.connection !== connection) return;
      this.connectionAttempt = state;
      this.cd.markForCheck();
    };
    void connection.ready.then(() => settle('ready'), () => settle('failed'));
    void connection.closed?.then(() => settle('failed'));
    this.cd.markForCheck();
  }

  private closeConnection(): void {
    const previous = this.connection;
    this.connection = undefined;
    this.connectionAttempt = undefined;
    if (previous && !previous.signal?.aborted) previous.close();
  }

  private fieldName(field: DeviceUiEndpoint, title?: string): string {
    return capabilityDisplayName(this.device, { key: field.key, kind: field.manifestKind,
      type: field.manifestType, valueType: field.valueType }, title === field.key ? undefined : title);
  }

  get rows(): { key: string; title: string; baseLabel?: string; visible: boolean; alias?: CapabilityDisplayMetadata }[] {
    const snapshot = this.snapshot;
    if (!snapshot?.manifestAccepted || !snapshot.manifestFingerprint || snapshot.accessInvalidated) return [];
    const fields = new Map(snapshot.endpoints.map(item => [item.key, item]));
    const aliases = new Map(this.aliases?.capabilities.map(item => [item.key, item]));
    const rows = generateDefaultPageLayout(snapshot).widgets.map(widget => {
      const key = widget.endpointKey;
      const field = fields.get(key)!;
      const alias = aliases.get(key);
      return {
        key,
        title: this.fieldName(field, this.layout?.widgets.find(item => item.endpointKey === key)?.title || widget.title),
        visible: !this.device?.config.hiddenEndpointKeys?.includes(key),
        alias: alias && alias.kind === field.manifestKind && alias.type === field.manifestType ? alias : undefined,
      };
    });
    return distinguishFieldLabels(rows, 'title');
  }

  // Keep metadata fields without a matching widget editable in their own
  // section. Never attach a previous capability's alias to a new type.
  otherAliases(rows: { alias?: CapabilityDisplayMetadata }[]): CapabilityDisplayMetadata[] {
    const attached = new Set(rows.map(row => row.alias));
    return this.aliases?.capabilities.filter(alias => !attached.has(alias)) ?? [];
  }

  private releaseEditorViewport?: () => void;

  watchEditorViewport(event: Event): void {
    this.releaseEditorViewport?.();
    const modal = event.target as HTMLElement;
    const fields = modal.querySelector<HTMLElement>('.editor-fields');
    if (!fields) return;
    const viewport = window.visualViewport;
    let frame = 0;
    const fit = () => {
      frame = 0;
      // A keyboard may resize just the visual viewport or the whole WebView.
      // Never subtract its height a second time, or counteract pinch zoom.
      if (viewport && viewport.scale === 1 && viewport.height > 0 && viewport.height < window.innerHeight) {
        modal.style.setProperty('--editor-height', viewport.height + 'px');
        modal.style.setProperty('--editor-top', Math.max(0, viewport.offsetTop) + 'px');
      } else {
        modal.style.removeProperty('--editor-height');
        modal.style.removeProperty('--editor-top');
      }

      // Only adjust the property scroller. scrollIntoView can pan the outer
      // Ionic content (including the preview and toolbar) behind the keyboard.
      const focus = document.activeElement;
      if (!(focus instanceof HTMLInputElement) || !fields.contains(focus)) return;
      const area = fields.getBoundingClientRect();
      const input = focus.getBoundingClientRect();
      const gap = Math.max(0, Math.min(8, (area.height - input.height) / 2));
      if (input.bottom > area.bottom - gap) fields.scrollTop += input.bottom - area.bottom + gap;
      else if (input.top < area.top + gap) fields.scrollTop += input.top - area.top - gap;
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(fit); };
    viewport?.addEventListener('resize', schedule);
    viewport?.addEventListener('scroll', schedule);
    window.addEventListener('resize', schedule);
    fields.addEventListener('focusin', schedule);
    fields.addEventListener('input', schedule);
    schedule();
    this.releaseEditorViewport = () => {
      cancelAnimationFrame(frame);
      viewport?.removeEventListener('resize', schedule);
      viewport?.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      fields.removeEventListener('focusin', schedule);
      fields.removeEventListener('input', schedule);
      modal.style.removeProperty('--editor-height');
      modal.style.removeProperty('--editor-top');
      this.releaseEditorViewport = undefined;
    };
  }

  dismissEditor(): void {
    this.releaseEditorViewport?.();
    if (this.editing?.conflicted && !this.configReady) {
      this.error = '组件配置已在其他位置更新，请重新读取后再编辑。';
    }
    this.editing = undefined;
  }

  ngOnInit(): void {
    // DeviceUiPort retires page connections on pause, even if Ionic leaves
    // this route mounted. Resume only the connection, keeping the draft.
    this.subscriptions.add(this.deviceUi.appActive?.subscribe(active => {
      if (this.appActive === active) return;
      this.appActive = active;
      if (active) this.openConnection();
      else this.closeConnection();
    }));
    this.subscriptions.add(this.data.deviceDataLoader.subscribe(loaded => {
      if (loaded && !this.device) void this.load();
      else if (this.device) {
        const current = this.data.getDevice(this.id);
        // A catalog refresh replaces the wrapper but normally shares the
        // owner's config and event stream. Rebind only that same device.
        if (current && current !== this.device && current.config === this.device.config
          && current.subject === this.device.subject) {
          this.device = current;
          if (this.aliasEditor) this.aliasEditor.session.device = current;
          if (this.pendingAliasRead) this.pendingAliasRead.device = current;
        }
        if (!loaded || !this.canEditAliases || (this.aliasEditor && !this.aliasCurrent(this.aliasEditor.session))) {
          this.resetAliases();
        }
      }
    }));
    this.subscriptions.add(this.data.authDataChanged?.subscribe(() => {
      if (this.aliasEditor && !this.aliasCurrent(this.aliasEditor.session)) {
        this.resetAliases();
        this.cd.markForCheck();
      }
    }));
  }

  async load(): Promise<void> {
    this.openingStyle = undefined;
    this.styleHint = undefined;
    const device = this.data.getDevice(this.id) as BlinkerDevice | undefined;
    if (!device || device.config.mode !== 'bbp2' || device.config.isShared) {
      this.error = '仅设备所有者可以配置组件。';
      this.loading = false;
      return;
    }

    this.device = device;
    this.loading = true;
    this.configReady = false;
    this.consoleRevision = undefined;
    this.consoleContext = undefined;
    this.error = '';
    const access = this.accessGeneration;
    try {
      const context = captureDeviceV2AccountContext(this.data, API.BASE_URL);
      if (!this.connection) {
        this.stateSubscription?.unsubscribe();
        this.stateSubscription = this.deviceUi.watchState(this.id).subscribe(snapshot => {
          const changed = this.snapshot?.manifestFingerprint !== snapshot.manifestFingerprint;
          this.snapshot = snapshot;
          if (changed || !this.writable) {
            this.openingStyle = undefined;
            this.styleHint = undefined;
            this.resetAliases();
          }
          if (snapshot.accessInvalidated) {
            this.accessGeneration++;
            this.connectionContext = undefined;
            this.closeConnection();
            this.consoleRevision = undefined;
            this.consoleContext = undefined;
            this.editing = undefined;
            this.layout = undefined;
            this.configReady = false;
            this.error = '访问权限已失效，请返回设备列表。';
          }
          this.cd.markForCheck();
        });
      }

      if (!this.accessCurrent(access)) return;
      this.connectionContext = context;
      this.openConnection();
      let config: { hiddenEndpointKeys?: string[] } | undefined;
      let record: DeviceV2PageLayoutRecord | null;
      if (cloudConsole(device)) {
        const source = await this.readCloudConsole(context);
        config = source.uiConfig;
        record = consoleLayout(source);
      } else {
        [config, record] = await Promise.all([
          this.devices.loadDeviceConfig(device),
          this.layouts.get(this.id),
        ]);
      }
      assertDeviceV2AccountContext(this.data, context);
      if (!this.accessCurrent(access)) return;
      if (!config) throw new Error('config-unavailable');

      device.config.hiddenEndpointKeys = config.hiddenEndpointKeys ?? [];
      this.layout = record?.layout;
      this.configReady = true;
    } catch (error) {
      if (this.accessCurrent(access)) {
        const denied = error instanceof ConsoleEditDenied
          || (error instanceof GatewayHttpError && error.httpStatus === 403)
          || (error instanceof HttpErrorResponse && error.status === 403);
        if (denied) {
          this.connectionContext = undefined;
          this.closeConnection();
        }
        this.error = denied ? '当前账号没有组件配置权限。' : '读取组件配置失败，请重试。';
      }
    } finally {
      this.loading = false;
      if (!this.destroyed) this.cd.markForCheck();
    }
  }

  async setVisible(key: string, event: CustomEvent<{ checked: boolean }>): Promise<void> {
    if (this.saving || this.loading || !this.configReady || !this.device || !this.writable) return;
    const device = this.device;
    const visible = event.detail.checked;
    const hidden = new Set(device.config.hiddenEndpointKeys ?? []);
    const previouslyVisible = !hidden.has(key);
    const consoleRevision = this.consoleRevision;
    if (visible === previouslyVisible) return;
    this.openingStyle = undefined;
    this.styleHint = undefined;

    this.saving = true;
    this.error = '';
    const access = this.accessGeneration;
    try {
      const context = captureDeviceV2AccountContext(this.data, API.BASE_URL);
      let restoredLayout: PageLayout | undefined;
      let restoredRevision: number | undefined;
      // A newly generated layout may omit hidden fields. Restore their default
      // widget before making them visible again, without changing other widgets.
      if (visible) {
        // Work from the displayed Console snapshot, not an automatic pre-write
        // refresh which would silently replace this operation's CAS base.
        const record = cloudConsole(device)
          ? this.layout ? { layout: this.layout, revision: this.layout.revision, manifestFingerprint: this.layout.manifestFingerprint } : null
          : await this.layouts.get(this.id);
        assertDeviceV2AccountContext(this.data, context);
        if (!this.accessCurrent(access)) return;
        // Empty layouts render automatically. Persisting just the unhidden
        // field would replace every other automatically displayed card.
        const layout = !record?.layout.widgets.length ? undefined
          : record.manifestFingerprint === this.snapshot.manifestFingerprint
            ? { ...record.layout, widgets: [...record.layout.widgets] }
            : migratePageLayout(record.layout, this.snapshot);
        if (record && layout && !layout.widgets.some(widget =>
          widget.endpointKey === key || widget.extraKeys?.includes(key))) {
          const widget = generateDefaultPageLayout(this.snapshot).widgets.find(item => item.endpointKey === key);
          if (widget) {
            let widgetId = widget.widgetId;
            while (layout.widgets.some(item => item.widgetId === widgetId)) widgetId += '-restored';
            const y = Math.max(0, ...layout.widgets.map(item => item.grid.y + item.grid.height));
            layout.widgets.push({ ...widget, widgetId, grid: { ...widget.grid, y } });
            if (cloudConsole(device)) {
              restoredLayout = layout;
              restoredRevision = record.revision;
            } else {
              const saved = await this.layouts.saveCandidate(this.id, layout, this.snapshot.endpoints, record.revision);
              if (!this.accessCurrent(access)) return;
              this.layout = saved.layout;
            }
          }
        }
        hidden.delete(key);
      } else {
        hidden.add(key);
      }

      assertDeviceV2AccountContext(this.data, context);
      if (!this.accessCurrent(access)) return;
      const hiddenEndpointKeys = [...hidden];
      if (cloudConsole(device)) {
        // Console owns both fields: restore a missing widget and its visibility
        // together, instead of partially saving through the two legacy APIs.
        const source = await this.saveCloudConsole({
          ...(restoredLayout ? { layout: restoredLayout } : {}),
          uiConfig: { hiddenEndpointKeys },
        }, context, consoleRevision, restoredRevision);
        if (!this.accessCurrent(access)) return;
        this.layout = consoleLayout(source)?.layout;
      } else if (!await this.devices.saveDeviceConfig(device, { hiddenEndpointKeys })) throw new Error('save-failed');
      assertDeviceV2AccountContext(this.data, context);
      if (!this.accessCurrent(access)) return;

      device.config.hiddenEndpointKeys = hiddenEndpointKeys;
      device.subject.next({ key: 'hiddenEndpointKeys', value: hiddenEndpointKeys, source: 'component-settings' });
    } catch (error) {
      (event.target as HTMLIonToggleElement).checked = previouslyVisible;
      if (consoleWriteConflict(error)) this.configReady = false;
      if (this.accessCurrent(access)) this.error = consoleWriteConflict(error)
        ? '界面已在其他位置更新，请重新读取后确认。开关已恢复。' : '保存失败，开关已恢复。请重试。';
    } finally {
      this.saving = false;
      if (!this.destroyed) this.cd.markForCheck();
    }
  }

  get theme(): UiTheme {
    return readDeviceTheme(this.id) ?? this.layout?.style ?? 'natural';
  }

  // Fields the edited widget may show as extra readings, named as on the device page.
  get extraCandidates() {
    return (this.snapshot?.endpoints ?? []).filter(endpoint => isExtraReading(endpoint)).map(endpoint => ({
      key: endpoint.key,
      role: endpoint.role, valueType: endpoint.valueType,
      label: this.fieldName(endpoint, this.layout?.widgets.find(widget => widget.endpointKey === endpoint.key)?.title),
    }));
  }

  // One-card preview of the widget being edited, with the device's current value.
  get previewCards(): PanelCard[] {
    const widget = this.editing?.widget;
    const field = widget && this.snapshot?.endpoints.find(endpoint => endpoint.key === widget.endpointKey);
    if (!widget || !field) return [];
    const extras = widget.extraKeys?.flatMap(key => {
      const extra = this.snapshot?.endpoints.find(endpoint => endpoint.key === key);
      return extra ? [{ field: extra, value: extra.value }] : [];
    });
    // Resolve the same presentation fallback as the device page. Keep the
    // editable widget untouched so a shared name never becomes a saved title.
    return [{ widget: { ...widget, title: this.fieldName(field, widget.title),
      grid: { ...widget.grid, x: 0, y: 0 } }, field, value: field.value, extras,
      display: String(field.value ?? '—'), draft: '', error: '', disabled: false }];
  }

  // Visibility belongs to the field. Styles belong to the individual widgets
  // bound to it, including multiple presentations of the same reading.
  styleTargets(key: string): { widgetId: string; label: string }[] {
    const widgets = this.layout?.widgets.filter(widget => widget.endpointKey === key) ?? [];
    if (widgets.length < 2) return [];
    const field = this.snapshot?.endpoints.find(endpoint => endpoint.key === key);
    return widgets.map(widget => {
      const variant = widgetVariant(widget.type, widget.variant);
      const kind = variant === 'text' && (field?.valueType === 'integer' || field?.valueType === 'number') ? '数值键盘输入'
        : variant === 'mode' && widget.options?.style === 'dropdown' ? '下拉菜单' : VARIANT_LABELS[variant];
      const title = widget.title && widget.title !== key ? widget.title : '';
      return { widgetId: widget.widgetId, label: title && title !== kind ? title + ' · ' + kind : kind };
    });
  }

  async openStyle(key: string, widgetId?: string): Promise<void> {
    const device = this.device;
    if (!device || this.editing || this.saving || this.loading || !this.configReady || !this.writable
      || !this.pageActive || this.destroyed || this.openingStyle?.key === key) return;
    // The user can select another row (even A → B → A) before this read returns.
    // Check the request itself before installing its Console or showing a draft.
    const pending = this.openingStyle = { key, widgetId };
    this.styleHint = undefined;
    this.error = '';
    const access = this.accessGeneration;
    try {
      const context = captureDeviceV2AccountContext(this.data, API.BASE_URL);
      let record: DeviceV2PageLayoutRecord | null;
      let source: DeviceConsole | undefined;
      if (cloudConsole(device)) {
        source = await this.consoles.get(this.id);
        record = consoleLayout(source);
      } else {
        record = await this.layouts.get(this.id);
      }
      if (this.openingStyle !== pending || !this.accessCurrent(access) || !this.pageActive || !this.writable
        || this.data.getDevice(this.id) !== device || this.device !== device) return;
      assertDeviceV2AccountContext(this.data, context);
      if (source) this.acceptCloudConsole(device, source, context);
      this.layout = record?.layout;
      if (device.config.hiddenEndpointKeys?.includes(key)) {
        this.styleHint = { key, message: '该字段已隐藏，重新显示后可修改样式。' };
        return;
      }
      const { layout, revision } = this.editableLayout(record);
      // A fresh read may reorder, move or remove a sibling. Never redirect
      // the user's choice to a different widget, even if there is only one left.
      const matches = layout.widgets.filter(item => item.endpointKey === key);
      const widget = widgetId !== undefined ? matches.find(item => item.widgetId === widgetId)
        : matches.length === 1 ? matches[0] : undefined;
      if (!widget && matches.length) {
        this.styleHint = { key, message: '面板组件已变化，请重新选择要调整的组件。' };
        return;
      }
      if (!widget) {
        this.styleHint = {
          key,
          message: layout.widgets.some(item => item.extraKeys?.includes(key))
            ? '该字段是附属读数，请在显示它的主组件中修改样式。'
            : '当前面板没有该字段的独立组件，请先在面板编辑中添加展示。',
        };
        return;
      }
      this.editing = { widget, layout, revision, consoleRevision: this.consoleRevision, context };
    } catch {
      if (this.openingStyle === pending && this.accessCurrent(access)) this.error = '读取组件布局失败，请重试。';
    } finally {
      if (this.openingStyle === pending) this.openingStyle = undefined;
      if (!this.destroyed) this.cd.markForCheck();
    }
  }

  private styleScopeCurrent(draft: StyleDraft): boolean {
    const device = this.device;
    if (this.destroyed || !this.pageActive || this.editing !== draft || !device || !cloudConsole(device)
      || this.data.getDevice(this.id) !== device || device.config.disabled || device.config.isShared
      || device.config.canEditConsole === false || !this.writable || !draft.context
      || draft.context.authority !== API.BASE_URL || draft.layout.manifestFingerprint !== this.snapshot?.manifestFingerprint) return false;
    try { assertDeviceV2AccountContext(this.data, draft.context); return true; }
    catch { return false; }
  }

  async reloadStyle(): Promise<void> {
    const draft = this.editing;
    if (!draft?.conflicted || draft.reading || this.saving) return;
    draft.latest = undefined;
    const changed = '账号、设备或权限已改变，当前草稿已保留。请关闭后重新进入。';
    if (!this.styleScopeCurrent(draft)) { this.error = changed; return; }
    draft.reading = true;
    this.error = '';
    try {
      // Only stage the read. Installing it now would silently advance the old draft's revision.
      const source = await this.consoles.get(this.id);
      if (this.destroyed || this.editing !== draft) return;
      if (!this.styleScopeCurrent(draft) || source.logicalDeviceId !== this.id
        || !source.capabilities.canRead || !source.capabilities.canEditConsole) {
        this.error = changed;
        return;
      }
      if (!source.layout || source.layout.manifestFingerprint !== draft.layout.manifestFingerprint
        || source.uiConfig.hiddenEndpointKeys?.includes(draft.widget.endpointKey)) {
        this.error = '组件已隐藏或布局已改变，无法匹配原组件。当前草稿已保留。';
        return;
      }
      const layout = parsePageLayout(source.layout, this.snapshot!.endpoints);
      if (!Number.isSafeInteger(source.revision) || source.revision <= (draft.consoleRevision ?? -1)
        || layout.revision < draft.revision) {
        this.error = '尚未读取到更新的版本，草稿已保留。请稍后重新读取。';
        return;
      }
      const widget = layout.widgets.find(item => item.widgetId === draft.widget.widgetId && item.endpointKey === draft.widget.endpointKey);
      if (!widget) {
        this.error = '最新布局中已找不到原组件，当前草稿已保留。';
        return;
      }
      draft.latest = { source, layout, widget };
    } catch {
      if (!this.destroyed && this.editing === draft) this.error = '读取失败，当前草稿已保留。请检查连接后重新读取。';
    } finally {
      if (!this.destroyed && this.editing === draft) {
        draft.reading = false;
        this.cd.markForCheck();
      }
    }
  }

  useLatestStyle(): void {
    const draft = this.editing;
    if (!draft?.conflicted || !draft.latest || draft.reading || this.saving) return;
    const { source, layout, widget } = draft.latest;
    try {
      if (!this.styleScopeCurrent(draft)) throw new Error('component-settings-inactive');
      this.acceptCloudConsole(this.device!, source, draft.context!);
      this.layout = layout;
      this.configReady = true;
      this.editing = { widget, layout, revision: layout.revision, consoleRevision: source.revision, context: draft.context };
      this.error = '';
    } catch {
      draft.latest = undefined;
      this.error = '读取的版本已失效，当前草稿已保留。请重新读取。';
    }
  }

  async saveStyle(): Promise<void> {
    const editing = this.editing;
    if (!editing || editing.invalid || editing.conflicted || this.saving || !this.writable || this.destroyed || !this.pageActive) return;
    this.saving = true;
    this.error = '';
    const access = this.accessGeneration;
    try {
      const context = editing.context ?? captureDeviceV2AccountContext(this.data, API.BASE_URL);
      assertDeviceV2AccountContext(this.data, context);
      if (context.authority !== API.BASE_URL || (editing.consoleRevision !== undefined && !this.styleScopeCurrent(editing))) {
        throw new Error('component-settings-inactive');
      }
      const placed = placeWidget(editing.widget, editing.layout.widgets.filter(widget => widget.widgetId !== editing.widget.widgetId));
      const widgets = editing.layout.widgets.map(widget => widget.widgetId === placed.widgetId ? placed : widget);
      const candidate = { ...editing.layout, revision: Math.max(1, editing.revision), widgets };
      const saved = cloudConsole(this.device)
        ? consoleLayout(await this.saveCloudConsole({ layout: candidate }, context, editing.consoleRevision, editing.revision))
        : await this.layouts.saveCandidate(this.id, candidate, this.snapshot.endpoints, editing.revision);
      if (!saved) throw new Error('layout-unavailable');
      assertDeviceV2AccountContext(this.data, context);
      if (!this.accessCurrent(access)) return;
      this.layout = saved.layout;
      this.editing = undefined;
      // Same signal as Interface Studio: the device page reloads its panel.
      this.device?.subject.next({ key: 'component', value: 'DeviceV2', source: 'component-settings' });
    } catch (error) {
      if (consoleWriteConflict(error)) { editing.conflicted = true; this.configReady = false; }
      if (this.accessCurrent(access)) this.error = consoleWriteConflict(error)
        ? '界面已在其他位置更新，请重新读取后确认。当前样式草稿已保留。' : '样式保存失败，请重试。';
    } finally {
      this.saving = false;
      if (!this.destroyed) this.cd.markForCheck();
    }
  }

  updateStyleWidget(widget: PageLayoutWidget): void {
    if (this.editing && !this.editing.conflicted && !this.saving && widget.widgetId === this.editing.widget.widgetId) {
      this.editing.widget = widget;
    }
  }

  setStyleInvalid(invalid: boolean): void {
    if (this.editing && !this.editing.conflicted && !this.saving) this.editing.invalid = invalid;
  }

  // The stored layout for the current Manifest, or a fresh default one.
  private editableLayout(record: DeviceV2PageLayoutRecord | null): { layout: PageLayout; revision: number } {
    const snapshot = this.snapshot!;
    if (!record?.layout.widgets.length) {
      const layout = generateAutomaticPageLayout(snapshot, record?.layout.style ?? 'natural', this.device?.config.hiddenEndpointKeys);
      return { layout: { ...layout, revision: record?.revision ?? 1 }, revision: record?.revision ?? 0 };
    }
    const layout = record.manifestFingerprint === snapshot.manifestFingerprint
      ? record.layout
      : migratePageLayout(record.layout, snapshot);
    return { layout: { ...layout, widgets: [...layout.widgets] }, revision: record.revision };
  }

  private async readCloudConsole(context: DeviceV2AccountContext): Promise<DeviceConsole> {
    const device = this.device!;
    const access = this.accessGeneration;
    const source = await this.consoles.get(this.id);
    if (!this.accessCurrent(access)) throw new Error('component-settings-inactive');
    this.acceptCloudConsole(device, source, context);
    return source;
  }

  private async saveCloudConsole(
    change: { layout?: PageLayout; uiConfig?: DeviceConsole['uiConfig'] },
    context: DeviceV2AccountContext,
    expectedConsoleRevision: number | undefined,
    expectedRevision?: number,
  ): Promise<DeviceConsole> {
    const device = this.device!;
    if (device.config.isShared || device.config.canEditConsole === false) throw new Error('console-not-editable');
    if (change.layout) {
      // Preserve the legacy saveCandidate validation and layout CAS token. The
      // Console's own top-level revision is not the layout's base revision.
      if (expectedRevision === undefined || !Number.isSafeInteger(expectedRevision)
        || expectedRevision < 0 || expectedRevision > 0x7ffffffe) {
        throw new Error('PageLayout revision is invalid');
      }
      const layout = parsePageLayout(change.layout, this.snapshot!.endpoints);
      if (layout.revision !== Math.max(1, expectedRevision)) throw new Error('PageLayout base revision does not match expectedRevision');
      change = { ...change, layout };
    }
    assertDeviceV2AccountContext(this.data, context);
    if (!this.consoleContext) throw new Error('console-not-read');
    assertDeviceV2AccountContext(this.data, this.consoleContext);
    if (this.destroyed || this.data.getDevice(this.id) !== device) throw new Error('component-settings-inactive');
    const access = this.accessGeneration;
    const source = await this.consoles.save(this.id, change, expectedConsoleRevision!);
    if (!this.accessCurrent(access)) throw new Error('component-settings-inactive');
    this.acceptCloudConsole(device, source, context);
    return source;
  }

  private acceptCloudConsole(device: BlinkerDevice, source: DeviceConsole, context: DeviceV2AccountContext): void {
    assertDeviceV2AccountContext(this.data, context);
    if (this.destroyed || this.device !== device || device.config.isShared) throw new Error('component-settings-inactive');
    if (!source.capabilities.canEditConsole) throw new ConsoleEditDenied('component-settings-inactive');
    installConsole(device, source);
    this.consoleRevision = source.revision;
    this.consoleContext = context;
  }

  ionViewWillEnter(): void {
    this.pageActive = true;
    if (this.device && !this.loading) void this.load();
    else if (this.loading) this.openConnection();
  }

  ionViewDidLeave(): void {
    this.pageActive = false;
    this.openingStyle = undefined;
    if (this.editing?.conflicted) this.editing = { ...this.editing, reading: false, latest: undefined };
    this.resetAliases();
    this.closeConnection();
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    this.resetAliases();
    this.releaseEditorViewport?.();
    this.subscriptions.unsubscribe();
    this.stateSubscription?.unsubscribe();
    this.closeConnection();
  }
}
