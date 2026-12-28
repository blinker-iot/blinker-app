import { exportOriginalConfig } from './original-config-export';
import type { ChartLookup } from './original-history';
import { ChangeDetectorRef, Component, ElementRef, EventEmitter, HostListener, Input, OnChanges, OnDestroy, Output, SimpleChanges, ViewChild, inject } from '@angular/core';
import { OriginalBoardComponent, cell, positions, type Cell, type SwitchTargetDisplay } from './original-board';
import { OriginalWidgetEditorComponent } from './original-widget-editor.component';
import { OriginalBackgroundPickerComponent } from './original-background-picker.component';
import { OriginalBackdropDirective } from './original-backdrop.directive';
import { originalStyles } from './original-editor-styles';
import type { DeviceUiEndpoint } from '../../core/device-v2/device-ui.port';
import type { CapabilityDisplayMetadata } from '../../core/device-v2/display-metadata';
import { canStartLegacyCanvas, hasLegacyLayout, type LegacyImportRecord } from '../../core/model/legacy-import.model';
import { legacyDeviceImage } from '../../core/model/legacy-device-image';
import { DataService } from '../../core/services/data.service';
import { HorizontalDragScrollDirective } from '../layouter2/horizontal-drag-scroll.directive';
import { configList, widgetList } from '../layouter2/widgets/config';
import { checkedOriginalSkin, isOriginalImagePath, originalBackgroundChoice, originalSkin, type OriginalSkin, readOriginalDocument, type OriginalDocument, type OriginalWidget } from './imported-document';
import { acceptsOriginalCommand, canUseOriginalControl, originalField, type ImportedCommand } from './original-binding';
import {
  entriesOf, pastedDraftEntry, originalDraftKey, OriginalDraftUnavailableError, originalLinkedBlankDraftKey, originalPendingDraftKey,
  restoreOriginalDraft, restoreOriginalSkin, storeOriginalDraft, type DraftEntry, type OriginalLayoutContext,
} from './original-draft';
import { OriginalAiStudioComponent } from './original-ai-studio.component';
import { originalAiArrangement, originalAiDraft, originalAiTiles } from './original-ai-layout';
import { hasNumericInput, originalRange, originalRangeSettings } from './original-range';
import { OriginalLayoutPasteComponent, pastedCells } from './original-layout-paste.component';
import { markOriginalEditing } from '../../sections/device/device-uic/original-layout-editing';
import { AlertController } from '@ionic/angular';
import { parseOriginalLayoutPaste, OriginalLayoutSlotError, type OriginalLayoutPaste } from './original-layout-paste';

type StudioSession = { scopeKey: string; endpoints: readonly DeviceUiEndpoint[]; replacementWarning: string };

// The original Blinker listbar uses iconfont for its first-party symbols.
const symbols: Record<string, string> = {
  tex: 'text', btn: 'button', num: 'number', ran: 'slider', col: 'color',
  tim: 'timer', deb: 'debug', cha: 'chart', map: 'map',
};
const tools = widgetList.filter(w => !['wea', 'air'].includes(w.type));
tools.splice(tools.findIndex(w => w.type === 'deb'), 0, { type: 'tim', name: '定时', icon: '' });

@Component({
  standalone: true,
  selector: 'app-imported-layout',
  imports: [HorizontalDragScrollDirective, OriginalBoardComponent, OriginalAiStudioComponent, OriginalWidgetEditorComponent,
    OriginalBackgroundPickerComponent, OriginalBackdropDirective, OriginalLayoutPasteComponent],
  templateUrl: './imported-layout.html',
  styleUrls: ['./imported-layout.scss'],
})
export class ImportedLayoutComponent implements OnChanges, OnDestroy {
  private readonly data = inject(DataService);
  private readonly exitAlerts = inject(AlertController, { optional: true });
  private readonly changeDetector = inject(ChangeDetectorRef, { optional: true });
  // Session changes can arrive without a new record input or user interaction.
  // Re-evaluate the paste box owner before exposing any text to the next user.
  private readonly accountChanges = this.data.authDataChanged?.subscribe(() => {
    if (this.configPage && !this.canConfigure) this.closeSettings();
    if (this.settingsPicture && !this.sameOwner()) this.settingsPicture = undefined;
    this.changeDetector?.markForCheck();
  });
  // The info and editor paste boxes are mutually exclusive. Keep the input
  // in its view, never in the saved layout or the navigation state.
  @ViewChild(OriginalLayoutPasteComponent) private paste?: OriginalLayoutPasteComponent;
  private exitConfirmation?: Promise<boolean>;
  private destroyed = false;
  private get pendingPaste(): OriginalLayoutPasteComponent | undefined {
    return this.paste?.pendingInput && (this.canPasteFromInfo || this.canPasteInEditor) ? this.paste : undefined;
  }
  private get pendingConfig() {
    const page = this.configPage;
    return page?.saveFailed && this.menuOpen && this.canConfigure && page.source.trim() !== page.initial ? page : undefined;
  }
  private get hasComponentEdits(): boolean {
    return JSON.stringify(this.cells.map(c => ({ index: c.index, widget: { ...c.widget, ...positions(c.grid) } }))) !== JSON.stringify(this.saved);
  }
  get hasUnsavedChanges(): boolean {
    if (this.pendingPaste || this.pendingConfig) return true;
    return this.editing && (!!this.form || !!this.choosingSkin || !!this.relocationFor
      || this.hasComponentEdits
      || JSON.stringify(this.skin) !== JSON.stringify(this.savedSkin));
  }
  canDeactivate(): boolean | Promise<boolean> {
    if (!this.hasUnsavedChanges) return true;
    if (!this.exitConfirmation) {
      this.exitConfirmation = this.confirmExit().finally(() => { this.exitConfirmation = undefined; });
    }
    return this.exitConfirmation;
  }
  private async confirmExit(): Promise<boolean> {
    if (!this.exitAlerts) return false;
    const record = this.record, epoch = this.data.sessionEpoch, key = this.storageKey;
    const session = this.editSession, paste = this.pendingPaste, source = paste?.source;
    const config = this.pendingConfig, configSource = config?.source;
    try {
      const alert = await this.exitAlerts.create({ header: '放弃尚未保存的修改？',
        buttons: [{ text: '继续编辑', role: 'cancel' }, { text: '放弃修改', role: 'discard' }] });
      await alert.present();
      const result = await alert.onDidDismiss();
      if (result.role !== 'discard' || this.destroyed || this.record !== record || this.data.sessionEpoch !== epoch
        || this.storageKey !== key || !this.sameOwner() || this.editSession !== session
        || this.pendingPaste !== paste || paste?.source !== source
        || this.pendingConfig !== config || config?.source !== configSource) return false;
      if (config) {
        this.configPage = undefined;
        this.changeDetector?.markForCheck();
      } else if (this.infoOpen) {
        this.infoOpen = false;
        this.changeDetector?.markForCheck();
      } else this.cancel();
      return true;
    } catch { return false; }
  }
  closeInfo(): void {
    if (!this.infoOpen) return;
    if (this.pendingPaste) void this.canDeactivate();
    else this.infoOpen = false;
  }
  @Input({ required: true }) record!: OriginalLayoutContext;
  protected get menuImage(): string {
    const snapshot = this.record.snapshot;
    // Use the same bundled artwork as the migration card. Imported image
    // strings must never become a URL in this menu.
    return 'img/legacy-import/devices/' + (snapshot.displayName ? legacyDeviceImage(snapshot) : 'unknown') + '.png';
  }
  @Input() devicePage = false;
  @Input() connected = false;
  @Input() allowReconnect = false;
  @Output() reconnect = new EventEmitter<void>();
  skin = originalSkin();
  @ViewChild(OriginalBackdropDirective) private backdrop?: OriginalBackdropDirective;
  protected get imageReady(): boolean {
    return !!this.backdrop?.visibleFor(this.skin.background.img);
  }
  private savedSkin = originalSkin();
  choosingSkin?: OriginalSkin;
  protected originalPicture?: OriginalSkin;
  // An imported remote URL is only a suggestion for the current device view.
  // It must not load or become persistent until the owner opts in.
  private settingsPicture?: OriginalSkin;
  showKeys = false;
  editorEndpoints: readonly DeviceUiEndpoint[] = [];
  readonly canControl = (widget: OriginalWidget, field?: DeviceUiEndpoint) => this.enabled(widget, field);
  menuOpen = false;
  // The v2.0 settings page has one editable ZIPSON field. Keep it separate
  // from the optional preview/draft flow in device information.
  configPage?: { source: string; initial: string; error: string; message: string; saveFailed?: boolean };
  @Input() shared = false;

  get canConfigure(): boolean {
    return this.devicePage && !!this.original && !this.editing && !this.infoOpen && !this.shared
      && this.editable && !this.record.previewOnly && !this.record.snapshot.disabled && this.sameOwner();
  }

  openSettings(): void {
    this.closeSettings();
    this.menuOpen = true;
    this.layoutTop?.nativeElement.scrollIntoView?.({ block: 'start' });
  }

  closeSettings(): void {
    this.menuOpen = false;
    this.configPage = undefined;
  }

  leaveSettingsPage(): void {
    if (this.pendingConfig) void this.canDeactivate();
    else if (this.configPage) this.configPage = undefined;
    else this.closeSettings();
  }

  @HostListener('document:ionBackButton', ['$event'])
  protected onHardwareBack(event: Event): void {
    if (!(event instanceof CustomEvent) || typeof event.detail?.register !== 'function') return;
    const host = this.layoutTop?.nativeElement;
    if (!this.menuOpen || !host?.getClientRects().length || host.closest('.ion-page-hidden, [aria-hidden="true"]')) return;
    event.detail.register(10, () => {
      if (document.querySelector('#blinker-lab-screen-guard')?.getClientRects().length) return;
      this.leaveSettingsPage();
      this.changeDetector?.markForCheck();
    });
  }

  openConfig(): void {
    if (!this.menuOpen || !this.canConfigure) return;
    try {
      const source = exportOriginalConfig(this.saved, this.savedSkin);
      this.configPage = { source, initial: source, error: '', message: '' };
    } catch {
      this.configPage = { source: '', initial: '', error: '当前配置无法导出。原布局已保留，可以粘贴其他配置。', message: '' };
    }
  }

  updateConfig(): void {
    const page = this.configPage;
    if (!page || !this.menuOpen || !this.canConfigure || !this.original || this.destroyed) return;
    page.error = page.message = '';
    if (page.initial && page.source.trim() === page.initial) {
      page.message = '配置没有变化';
      return;
    }
    let parsed: OriginalLayoutPaste;
    try {
      parsed = parseOriginalLayoutPaste(page.source);
    } catch (error) {
      page.error = error instanceof OriginalLayoutSlotError ? error.message : '配置格式有误，请粘贴完整的 ZIPSON 或 JSON。原布局已保留。';
      return;
    }
    const entries = parsed.document.dashboard.map(pastedDraftEntry);
    // A portable export blanks private picture URLs. Editing a title in
    // that export must not clear the owner's picture. The background picker
    // still supports explicitly removing it or choosing a bundled image.
    const image = parsed.document.config?.['background']?.img;
    const current = this.savedSkin.background.img;
    const keepCustom = current && !isOriginalImagePath(current);
    const skin = isOriginalImagePath(image) || (image === '' && !keepCustom)
      ? originalSkin(parsed.document) : this.savedSkin;
    const error = this.persistLayout(entries, skin);
    if (error) { page.saveFailed = true; page.error = error; return; }
    page.saveFailed = false;
    this.resetBoard(false);
    this.status = '';
    this.settingsPicture = originalBackgroundChoice(parsed.document.config);
    page.initial = page.source.trim();
    page.message = this.settingsPicture && this.settingsPicture.background.img !== skin.background.img
      ? '配置已更新到本机。要使用配置中的图片，请返回「编辑界面」→「编辑背景」选择「使用原背景」。'
      : '配置已更新到本机';
  }
  infoOpen = false;
  @Input() endpoints: readonly DeviceUiEndpoint[] = [];
  @Input() switchTargets?: ReadonlyMap<DeviceUiEndpoint, SwitchTargetDisplay>;
  @Input() capabilityNames?: readonly CapabilityDisplayMetadata[];
  @Input() generationScope = '';
  @Input() generationActive = false;
  @Input() liveManifest = false;
  @Input() allowBlank = false;
  @Input() controlScope = '';
  @Input() controlEnabled = false;
  @Input() editable = true;
  @Input() layoutConflict = false;
  @Input() pending: ReadonlySet<string> = new Set();
  @Input() errors: ReadonlyMap<string, string> = new Map();
  @Input() chartLookup?: ChartLookup;
  @Input() hiddenKeys: readonly string[] = [];
  @Output() readonly control = new EventEmitter<ImportedCommand>();
  @Output() readonly editingChange = new EventEmitter<boolean>();

  readonly palette = tools.map(w => ({
    ...w, icon: symbols[w.type] ? 'original-icons icon-' + symbols[w.type] : w.icon,
  }));

  availableStyles(w: OriginalWidget) { return originalStyles(w.type); }

  setStyle(w: OriginalWidget, index: number): void {
    const size = this.availableStyles(w)[index];
    if (!size) return;
    w.lstyle = index;
    w.cols = size.cols;
    w.rows = size.rows;
    w.x = Math.min(w.x, 8 - w.cols);
    w.y = Math.min(w.y, 200 - w.rows);
  }
  original?: OriginalDocument;
  cells: Cell[] = [];
  editing = false;
  customized = false;
  selected?: Cell;
  form?: OriginalWidget;
  relocationFor?: OriginalWidget;
  protected pasteSession = { id: 0 };
  get editSession(): number { return this.pasteSession.id; }
  private feedback = '';
  saveError = '';
  get status(): string { return this.saveError || this.feedback; }
  set status(text: string) { this.saveError = ''; this.feedback = text; }
  studio?: StudioSession;
  private generatedScope?: string;
  private clearedDraft = false;
  protected confirmingClear = false;
  private clearUndo?: { empty: Cell[]; entries: DraftEntry[] };
  private example?: { scopeKey: string; entries: DraftEntry[] };
  private storageKey?: string;
  // Only advance alongside the displayed document or our own successful write.
  // null means no saved draft. undefined means we could not read the baseline.
  private loadedRaw?: string | null;
  private replacingUnavailableDraft = false;
  private epoch = -1;
  private saved: DraftEntry[] = [];
  private press?: { x: number; y: number };
  private top?: HTMLElement;
  @ViewChild('layoutTop') private layoutTop?: ElementRef<HTMLElement>;
  private topObserver?: IntersectionObserver;

  // Keep the original photograph under the toolbar at the top. Once it
  // scrolls away, give the pinned buttons a solid, readable background.
  @ViewChild('editStart')
  set watchTop(ref: ElementRef<HTMLElement> | undefined) {
    this.topObserver?.disconnect();
    const marker = this.top = ref?.nativeElement;
    if (!marker) return;
    if (typeof IntersectionObserver === 'undefined') {
      marker.classList.add('scrolled');
      return;
    }
    this.topObserver = new IntersectionObserver(() => this.syncToolbar());
    this.topObserver.observe(marker);
  }

  private syncToolbar(): void {
    const marker = this.top;
    if (!marker?.isConnected || !marker.clientHeight) return;
    const header = marker.nextElementSibling;
    if (!header) return;
    marker.classList.toggle('scrolled', marker.getBoundingClientRect().top < header.getBoundingClientRect().top - .5);
  }

  private revealPreview(): void {
    // A pinned toolbar can open previews from far below the photograph.
    // Scroll the editor's own container and account for missed WebView
    // intersection updates after a programmatic jump.
    if (!this.top) return;
    this.top.scrollIntoView?.({ block: 'start', inline: 'nearest' });
    if (this.topObserver) this.syncToolbar();
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    this.settingsPicture = undefined;
    this.accountChanges?.unsubscribe();
    markOriginalEditing(this);
    this.topObserver?.disconnect();
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (this.shared || !this.editable || !this.devicePage) this.settingsPicture = undefined;
    if (changes['record'] || changes['allowBlank']) {
      this.settingsPicture = undefined;
      this.closeSettings();
      this.menuOpen = this.infoOpen = false;
      this.status = '';
      this.customized = false;
      this.epoch = this.data.sessionEpoch;
      this.storageKey = this.draftKey();
      this.loadedRaw = undefined;
      this.original = readOriginalDocument(this.record.snapshot.layout);
      if (this.allowBlank && this.devicePage && (this.record.logicalDeviceId
        ? 'kind' in this.record || !hasLegacyLayout(this.record as LegacyImportRecord)
        : !('kind' in this.record) && canStartLegacyCanvas(this.record))) {
        this.original = { dashboard: [], config: {} };
      }
      this.savedSkin = this.record.previewOnly && this.record.pendingCanvasPreview
        ? checkedOriginalSkin(this.original?.config) ?? originalSkin(this.original) : originalSkin(this.original);
      this.saved = this.original ? entriesOf(this.original) : [];
      if (this.storageKey && this.original) {
        try {
          let raw = localStorage.getItem(this.storageKey);
          if (raw === null && this.allowBlank && this.devicePage && this.editable && this.record.logicalDeviceId
            && !('kind' in this.record) && canStartLegacyCanvas(this.record) && this.sameOwner()) {
            raw = this.adoptPendingDraft(this.storageKey);
          }
          this.loadedRaw = raw;
          if (raw) {
            const local = restoreOriginalDraft(raw, this.original);
            if (local) {
              this.saved = local;
              this.savedSkin = restoreOriginalSkin(raw, this.original) ?? this.savedSkin;
              this.customized = true;
            }
            else this.status = '原布局有变化，已显示新同步的版本。';
          }
        } catch { this.status = '本机存储暂不可用，已显示原布局。'; }
      }
      this.resetBoard(false);
    }
    if (this.configPage && !this.canConfigure) this.closeSettings();
    if (changes['hiddenKeys'] || changes['endpoints']) this.editorEndpoints = this.visibleEndpoints();
    if (this.editing && (this.shared || !this.editable || this.record.previewOnly)) this.cancel();
    if (this.generatedScope && this.generatedScope !== this.currentScope()) {
      this.cancel();
    } else if (this.studio && (this.layoutConflict || !this.generationActive || this.studio.scopeKey !== this.currentScope())) {
      this.studio = undefined;
    } else if (this.studio && changes['endpoints']) {
      this.studio.endpoints = this.visibleEndpoints();
    }
  }

  private resetBoard(editing: boolean): void {
    this.replacingUnavailableDraft = false;
    this.clearedDraft = false;
    this.clearUndo = undefined;
    this.example = undefined;
    this.relocationFor = undefined;
    this.studio = this.generatedScope = undefined;
    this.selected = this.form = undefined;
    this.cells = this.saved.map(entry => cell({ index: entry.index, widget: { ...entry.widget } }));
    this.choosingSkin = undefined;
    this.skin = this.savedSkin;
    this.originalPicture = editing ? this.settingsPicture ?? originalBackgroundChoice(this.original?.config) : undefined;
    this.showKeys = false;
    this.editing = editing;
    markOriginalEditing(this, editing ? this.record.logicalDeviceId ?? undefined : undefined);
  }

  edit(): void {
    this.menuOpen = this.infoOpen = false;
    this.configPage = undefined;
    if (this.shared || this.record.previewOnly || !this.editable || !this.original || this.editing) return;
    this.pasteSession = { id: this.editSession + 1 };
    this.resetBoard(true);
    this.status = '';
    this.editingChange.emit(true);
  }

  cancel(): void {
    if (this.top?.getBoundingClientRect().top < 0) this.top.scrollIntoView?.({ block: 'start' });
    this.resetBoard(false);
    this.status = '';
    this.editingChange.emit(false);
  }

  get canPasteFromInfo(): boolean {
    return this.devicePage && this.infoOpen && !this.shared && !this.editing && !!this.original && this.editable
      && !this.record.previewOnly && !this.record.snapshot.disabled && this.sameOwner();
  }

  get canPasteInEditor(): boolean {
    return this.editing && this.editable && !this.record.previewOnly && !this.record.snapshot.disabled && this.sameOwner();
  }

  pasteFromInfo(paste: OriginalLayoutPaste): void {
    if (!this.canPasteFromInfo) return;
    this.layoutTop?.nativeElement.scrollIntoView?.({ block: 'start' });
    this.edit();
    this.applyPastedLayout(paste);
  }

  applyPastedLayout(paste: OriginalLayoutPaste, session = this.editSession): void {
    if (session !== this.editSession || !this.original || !this.canPasteInEditor
      || this.form || this.studio || this.choosingSkin) return;
    this.cells = pastedCells(paste);
    this.clearedDraft = !this.cells.length;
    this.originalPicture = originalBackgroundChoice(paste.document.config) ?? originalBackgroundChoice(this.original.config);
    this.generatedScope = undefined;
    this.status = '已替换组件草稿，尚未保存；取消编辑可恢复原布局。';
  }

  openBackground(): void {
    if (!this.editing || this.studio || this.form || this.choosingSkin) return;
    this.revealPreview();
    this.choosingSkin = this.skin;
  }

  finishBackground(next?: OriginalSkin): void {
    if (!this.choosingSkin) return;
    this.skin = next ?? this.choosingSkin;
    this.choosingSkin = undefined;
  }

  private draftKey(): string | undefined {
    // This preview already contains the pending draft. The base key can
    // belong to an older, non-empty server layout with identical widget keys.
    if (this.record.previewOnly && this.record.pendingCanvasPreview) return undefined;
    const key = originalDraftKey(this.record, this.data.auth);
    if ('kind' in this.record && this.record.kind === 'native-device') return key;
    // A missing original has no dashboard identity. Keep this board separate
    // from a previous import and from future associations of the source.
    if (!key || !this.allowBlank) return key;
    return this.record.logicalDeviceId ? originalLinkedBlankDraftKey(key, this.record.logicalDeviceId) : originalPendingDraftKey(key);
  }

  /** Carry an owner's saved local canvas through the first confirmed link only. */
  private adoptPendingDraft(target: string): string | null {
    const source = originalDraftKey(this.record, this.data.auth);
    if (!source || !this.original) return null;
    const pending = originalPendingDraftKey(source);
    const raw = localStorage.getItem(pending);
    if (!raw) return null;
    const entries = restoreOriginalDraft(raw, this.original);
    if (!entries) return null;
    const skin = restoreOriginalSkin(raw, this.original);
    const written = storeOriginalDraft(target, this.original, entries, skin, null);
    const saved = localStorage.getItem(target);
    if (written !== undefined && saved === written && localStorage.getItem(pending) === raw) localStorage.removeItem(pending);
    return saved;
  }

  private sameOwner(): boolean {
    return this.epoch === this.data.sessionEpoch && !!this.data.auth?.accessToken &&
      !!this.storageKey && this.storageKey === this.draftKey();
  }

  get canGenerate(): boolean {
    // A conflicting layout suspends replacement, without invalidating the draft already in the editor.
    return !this.layoutConflict && this.generationActive && this.hasGenerationAccess() && !this.form && !this.choosingSkin
      && this.endpoints.some(field => !this.hiddenKeys.includes(field.key));
  }

  private hasGenerationAccess(): boolean {
    return !!this.original && this.devicePage && !!this.generationScope && this.editable && this.sameOwner()
      && !!this.record.logicalDeviceId && !this.record.previewOnly && !this.record.snapshot.disabled;
  }

  private currentScope(): string {
    return this.hasGenerationAccess() ? JSON.stringify([this.record.logicalDeviceId, this.generationScope,
      this.epoch, this.visibleEndpoints().map(e => [e.id, e.key, e.role, e.valueType, e.manifestKind, e.manifestType,
        e.readable, e.writable, e.minimum, e.maximum, e.step, e.maxLength, e.unit, e.choices])]) : '';
  }

  private visibleEndpoints(): DeviceUiEndpoint[] {
    return this.endpoints.filter(field => !this.hiddenKeys.includes(field.key));
  }

  // An empty saved board is a choice. Only offer an example on a new native
  // canvas, never over a pending paste, a cleared draft or a migrated layout.
  get canUseExample(): boolean {
    if (!this.liveManifest || !this.allowBlank || this.loadedRaw !== null || this.clearedDraft
      || this.cells.length || this.studio || this.infoOpen || this.menuOpen || this.destroyed
      || !('kind' in this.record) || this.record.kind !== 'native-device'
      || !this.canGenerate || this.hasUnsavedChanges) return false;
    const scopeKey = this.currentScope();
    if (!scopeKey) return false;
    // Sample updates do not change the local arrangement or embed live values.
    if (scopeKey !== this.example?.scopeKey) {
      const fields = this.visibleEndpoints();
      try {
        const tiles = originalAiTiles(fields);
        this.example = { scopeKey, entries: tiles.length ? originalAiArrangement(fields, tiles) : [] };
      } catch { this.example = { scopeKey, entries: [] }; }
    }
    return this.example.entries.length > 0;
  }

  useExample(): void {
    if (!this.canUseExample || !this.example) return;
    const { scopeKey, entries } = this.example;
    if (!this.editing) this.edit();
    this.populateDraft(scopeKey, this.visibleEndpoints(), entries);
  }

  openStudio(): void {
    if (!this.canGenerate || this.studio) return;
    if (!this.editing && !this.cells.length) this.edit();
    if (!this.editing) return;
    this.revealPreview();
    // The suspended editor keeps its draft until the user confirms replacing it.
    const replacementWarning = this.pendingPaste
      ? '替换后会清空尚未确认的粘贴内容，并覆盖编辑中的组件。'
      : this.hasComponentEdits ? '替换后会丢失尚未保存的组件修改。' : '';
    this.studio = { scopeKey: this.currentScope(), endpoints: this.visibleEndpoints(), replacementWarning };
    this.status = '';
  }

  closeStudio(request: StudioSession): void {
    if (this.studio === request) this.studio = undefined;
  }

  applyGenerated(request: StudioSession, entries: DraftEntry[]): void {
    if (!request || this.studio !== request || this.layoutConflict) return;
    this.closeStudio(request);
    this.populateDraft(request.scopeKey, request.endpoints, entries);
  }

  private populateDraft(scopeKey: string, endpoints: readonly DeviceUiEndpoint[], entries: DraftEntry[]): void {
    if (!this.editing || !this.canGenerate || scopeKey !== this.currentScope()) return;
    const keys = new Set<string>();
    if (!entries.length || entries.some(({ index, widget }) => {
      if (index !== -1 || keys.has(widget.key) || !this.field(widget)) return true;
      keys.add(widget.key);
      return false;
    })) {
      this.status = '生成的组件与当前设备不匹配，请重新生成。';
      return;
    }
    this.revealPreview();
    this.cells = originalAiDraft(entries, endpoints).map(cell);
    this.pasteSession = { id: this.editSession + 1 }; // Retire the previous board's paste preview.
    this.generatedScope = scopeKey;
    this.status = '已应用到草稿，确认后请点保存。';
  }

  save(): void {
    if (this.destroyed || !this.original || !this.editable || !this.editing || this.layoutConflict
      || this.form || this.studio || this.choosingSkin || this.record.previewOnly) return;
    if (!this.sameOwner()) { this.saveError = '账号尚未就绪，请重新打开旧界面。'; return; }
    if (this.generatedScope && this.generatedScope !== this.currentScope()) { this.cancel(); return; }
    // Saving closes the editor. Do not silently persist the old board and
    // destroy unconfirmed input, even if the user collapsed the paste panel.
    const pending = this.pendingPaste;
    if (pending) {
      this.status = '';
      pending.reviewBeforeSave();
      return;
    }
    const entries = this.cells.map(({ widget, grid, index }) => ({ index, widget: { ...widget, ...positions(grid) } }));
    const error = this.persistLayout(entries, this.skin);
    if (error) { this.saveError = error; return; }
    this.cancel();
    this.status = '已保存到本机';
  }

  private persistLayout(entries: DraftEntry[], skin: OriginalSkin): string | undefined {
    const recovery = this.editing ? '当前草稿已保留，请核对后重新打开设备。'
      : '输入仅在当前页保留，重新打开设备前请先复制配置。';
    if (!this.original || !this.sameOwner() || this.loadedRaw === undefined) {
      return '打开时未能读取本机布局，无法安全保存。' + recovery;
    }
    try {
      const written = storeOriginalDraft(this.storageKey!, this.original, entries, skin, this.loadedRaw,
        { replaceUnavailable: this.editing && this.replacingUnavailableDraft });
      if (written === undefined) {
        return '其他页面已更改这台设备的布局，未覆盖。' + recovery;
      }
      this.loadedRaw = written;
    } catch (error) {
      if (error instanceof OriginalDraftUnavailableError) {
        const action = this.allowBlank ? '清空画布' : '恢复原版';
        return `未能载入原有本机布局，已保留原记录。若要替换，请在编辑界面选择「${action}」后再保存。`;
      }
      return '未能保存到本机，请检查存储权限和可用空间后重试。';
    }
    this.settingsPicture = undefined;
    this.savedSkin = skin;
    this.saved = entries;
    this.customized = true;
    return undefined;
  }

  protected get canManageComponents(): boolean {
    return !this.destroyed && this.devicePage && !this.allowBlank && !!this.original && !this.shared
      && !this.layoutConflict && !this.form && !this.studio && !this.choosingSkin && this.canPasteInEditor;
  }

  async clearComponents(): Promise<void> {
    if (!this.canManageComponents || !this.cells.length || this.confirmingClear || this.exitConfirmation || !this.exitAlerts) return;
    const cells = this.cells, session = this.editSession;
    // Gridster can move an item without replacing the array while the prompt is opening.
    const geometry = cells.map(item => positions(item.grid));
    const current = () => this.canManageComponents && !this.exitConfirmation && session === this.editSession
      && this.cells === cells && cells.length === geometry.length && cells.every(({ grid }, i) => {
        const p = geometry[i];
        return p && grid.x === p.x && grid.y === p.y && grid.cols === p.cols && grid.rows === p.rows;
      });
    this.confirmingClear = true;
    try {
      const alert = await this.exitAlerts.create({
        header: '清空全部组件？', message: '仅清空当前组件草稿，保留背景。点保存后生效。',
        buttons: [{ text: '取消', role: 'cancel' }, { text: '清空组件', role: 'clear' }],
      });
      if (!current()) { alert.remove(); return; }
      await alert.present();
      const result = await alert.onDidDismiss();
      if (result.role !== 'clear' || !current()) return;
      const entries = cells.map(({ index, widget }, i) => ({ index, widget: { ...widget, ...geometry[i] } }));
      this.cells = [];
      this.clearUndo = { empty: this.cells, entries };
      this.clearedDraft = true;
      this.status = '背景已保留，可点左上角撤销清空。保存后生效。';
    } catch {
      if (current()) this.status = '未能确认清空，原草稿已保留。';
    } finally {
      this.confirmingClear = false;
      if (!this.destroyed) this.changeDetector?.markForCheck();
    }
  }

  // An added component, a pasted layout (even []) or a restore owns a new
  // array. Never let an old undo overwrite that replacement.
  protected get canUndoClear(): boolean { return this.clearUndo?.empty === this.cells; }

  undoClear(): void {
    if (!this.canManageComponents || !this.clearUndo || !this.canUndoClear) return;
    this.cells = this.clearUndo.entries.map(cell);
    this.clearUndo = undefined;
    this.clearedDraft = false;
    this.status = '已撤销清空。';
  }

  restore(): void {
    if (!this.editable || !this.editing || !this.original || this.studio) return;
    this.generatedScope = undefined;
    this.skin = originalSkin(this.original);
    this.originalPicture = originalBackgroundChoice(this.original.config);
    this.cells = entriesOf(this.original).map(cell);
    this.clearedDraft = !this.cells.length;
    this.form = this.selected = undefined;
    this.replacingUnavailableDraft = this.loadedRaw != null && !this.customized;
    this.status = this.replacingUnavailableDraft
      ? '保存将替换未能载入的本机布局和背景。取消编辑可保留原记录。'
      : '已载入原布局，保存后生效。';
  }

  field(w: OriginalWidget): DeviceUiEndpoint | undefined {
    return this.hiddenKeys.includes(w.key) ? undefined : originalField(w, this.endpoints);
  }

  hasUnlinked(): boolean {
    return this.cells.some(({ widget }) => ['btn','ran','num','inp','col'].includes(widget.type) && !this.field(widget));
  }

  controlErrors(): string[] {
    const previous = new Set(Array.from(this.switchTargets?.keys() ?? [], field => field.key));
    return Array.from(new Set(this.cells.map(({widget}) => {
      const error = this.errors.get(widget.key);
      return error && previous.has(widget.key) ? widget.key + ' · 本次：' + error : error;
    }).filter(Boolean))) as string[];
  }

  switchNotices(): string[] {
    if (!this.devicePage || !this.controlEnabled || !this.switchTargets?.size) return [];
    // Include visible siblings without feedback when resolving duplicate titles.
    const titles = new Map<DeviceUiEndpoint, string>();
    const owners = new Map<string, string>();
    const conflicts = new Set<string>();
    for (const { widget } of this.cells) {
      if (widget.type !== 'btn' || Number(widget['mode']) !== 1) continue;
      const field = this.field(widget);
      if (!field) continue;
      const title = String(widget['t0'] || field.key).trim() || field.key;
      if (owners.has(title) && owners.get(title) !== field.key) conflicts.add(title);
      owners.set(title, field.key);
      if (!titles.has(field)) titles.set(field, title);
    }
    const notices: string[] = [];
    for (const [field, title] of titles) {
      const target = this.switchTargets.get(field);
      if (!target || this.pending.has(field.key)) continue;
      const name = conflicts.has(title) ? title + '（' + field.key + '）' : title;
      notices.push(name + ' · ' + target.label);
    }
    return notices;
  }

  enabled(w: OriginalWidget, field?: DeviceUiEndpoint): boolean {
    return !!field && this.controlEnabled && !this.editing && !this.record.previewOnly && !this.record.snapshot.disabled &&
      !!this.record.logicalDeviceId && !!this.controlScope && !this.pending.has(w.key) &&
      canUseOriginalControl(w, field);
  }

  emit(item: Cell, value: unknown): void {
    const field = this.field(item.widget);
    if (!this.cells.includes(item) || !field || !this.enabled(item.widget, field)) return;
    if (!acceptsOriginalCommand(item.widget, field, value)) {
      this.status = '输入值超出当前设备允许的范围，请检查数值或步长。';
      return;
    }
    this.status = '';
    this.control.emit({ field, widget: item.widget, value, scope: this.controlScope });
  }

  beginPress(event: PointerEvent): void {
    this.press = { x: event.clientX, y: event.clientY };
  }

  select(item: Cell, event?: MouseEvent): void {
    const start = this.press;
    this.press = undefined;
    if (!this.editing || this.form || this.studio || this.choosingSkin || (event?.detail && start &&
      Math.hypot(event.clientX - start.x, event.clientY - start.y) > 6)) return;
    this.selected = item;
    this.form = { ...item.widget, ...positions(item.grid) };
    this.status = '';
  }

  add(type: string): void {
    if (!this.editing || this.form || this.studio || this.choosingSkin || !this.palette.some(w => w.type === type)) return;
    if (this.cells.length >= 200) { this.status = '已达到旧布局的组件数量上限。'; return; }
    const defaults = type === 'tim' ? { type } : configList[type];
    const { cols, rows } = this.availableStyles(defaults)[0];
    let id = 1;
    while (this.cells.some(c => c.widget.key === type + '-' + id)) id++;
    const reserved: Record<string, string> = { deb: 'debug', vid: 'video', tim: 'timing' };
    if (reserved[type] && this.cells.some(c => c.widget.type === type)) {
      this.status = '画布上已有该组件，轻点它即可编辑。'; return;
    }
    const form = { ...defaults, ...(type === 'btn' ? { t1: '' } : {}),
      ...(type === 'tex' ? { t0: '文本1', t1: '文本2', size: 14, ico: 'fal fa-font' } : {}),
      bg: 0, cols, rows, lstyle: 0, x: 0, y: 0, key: reserved[type] ?? type + '-' + id };
    const slot = this.emptySlot(form);
    if (slot) {
      this.selected = undefined;
      this.form = { ...form, ...slot };
      this.status = '';
      return;
    }
    this.status = '可用空间不足，请先移除一些组件。';
  }

  closeForm(): void {
    this.relocationFor = undefined;
    this.form = this.selected = undefined;
    this.status = '';
  }

  private free(w: OriginalWidget, skip?: Cell): boolean {
    return this.cells.every(item => {
      const p = item.grid;
      return item === skip || p.layerIndex !== (w['layerIndex'] ?? 1)
        || w.x + w.cols <= p.x || p.x + p.cols <= w.x || w.y + w.rows <= p.y || p.y + p.rows <= w.y;
    });
  }

  private emptySlot(widget: OriginalWidget, skip?: Cell): { x: number; y: number } | undefined {
    const candidate = { ...widget };
    for (let y = 0; y + widget.rows <= 200; y++) {
      for (let x = 0; x + widget.cols <= 8; x++) {
        candidate.x = x;
        candidate.y = y;
        if (this.free(candidate, skip)) return { x, y };
      }
    }
    return undefined;
  }

  apply(relocate = false): void {
    if (!this.form || !this.editing) return;
    const w = this.form;
    const moveRequested = relocate && this.relocationFor === w;
    this.relocationFor = undefined;
    if (![w.x, w.y, w.cols, w.rows].every(Number.isInteger)
        || w.x < 0 || w.y < 0 || w.cols < 1 || w.rows < 1 || w.x + w.cols > 8 || w.y + w.rows > 200) {
      this.status = '请将组件放在 8 列、200 行的画布内。'; return;
    }
    const old = this.selected?.grid;
    let destination: { x: number; y: number } | undefined;
    const samePlacement = old && old.x === w.x && old.y === w.y && old.cols === w.cols && old.rows === w.rows
      && old.layerIndex === (w['layerIndex'] ?? 1);
    if (!samePlacement && !this.free(w, this.selected)) {
      // Recheck the slot on confirmation in case size or layer changed.
      // Never move another widget or alter an unchanged legacy overlap.
      destination = this.emptySlot(w, this.selected);
      if (!destination) { this.status = '本层没有足够的空位，请缩小组件或更换图层。'; return; }
      if (!moveRequested) {
        this.relocationFor = w;
        this.status = '这里已有组件，可调整位置或移到空位。';
        return;
      }
    }
    const numeric = hasNumericInput(w);
    const field = numeric || w.type === 'num' ? this.field(w) : undefined;
    const { min, max, step } = originalRangeSettings(w, field);
    if (w.type === 'num' && w.lstyle >= 2 && w.lstyle <= 5 && (!(min < max) || !Number.isFinite(max - min))) {
      this.status = '表盘最大值应大于最小值。';
      return;
    }
    if (numeric && !originalRange(w, field)) {
      this.status = min < max && step > 0 && Number.isFinite(max - min)
        ? '组件范围与设备量程不匹配，请调整最小值和最大值，至少保留两个可用刻度。'
        : '最大值应大于最小值，步长应大于零。';
      return;
    }
    // Angular emits null when a numeric field is cleared. Persist the value
    // actually previewed, but do not overwrite a rejected draft or absent field.
    // Do not turn an inherited pair into a legacy max-only (0..max) scale.
    if (w.type === 'num' && w['min'] == null && w['max'] == null &&
        (w['min'] === null || w['max'] === null)) Object.assign(w, { min, max });
    for (const [key, fallback] of Object.entries({ size: 14, min, max, step })) {
      if (w[key] === null) w[key] = fallback;
    }
    const replacement = cell({ index: this.selected?.index ?? -1, widget: { ...w, ...destination } });
    // A static caption can update in place. Interactive controls, relocation,
    // new layouts and cancelled edits still get fresh Gridster instances.
    if (samePlacement && !old.initCallback && w.type === 'tex' && this.selected?.widget.type === 'tex') {
      replacement.grid = old;
    }
    if (this.devicePage && (destination || !this.selected)) {
      // Gridster resolves overlaps into separate drawing layers. Use the
      // mounted element for this exact cell, never a possibly repeated key.
      replacement.grid.initCallback = (_, item) => {
        delete replacement.grid.initCallback;
        requestAnimationFrame(() => {
          if (!this.editing || this.form || this.studio || !this.cells.includes(replacement) ||
              !item.el.isConnected || !item.el.clientHeight) return;
          const box = item.el.getBoundingClientRect();
          const page = item.el.closest('.device-page');
          const header = page?.querySelector('.edit-header')?.getBoundingClientRect().bottom ?? 0;
          const palette = page?.querySelector('nav')?.getBoundingClientRect().top ?? innerHeight;
          if (box.top < header || box.bottom > palette) {
            item.el.scrollIntoView({ block: 'center', inline: 'nearest' });
            // On Android a programmatic jump inside ion-content can leave
            // the observer at its old state. Measure after the scroll lands.
            requestAnimationFrame(() => {
              if (this.editing && this.cells.includes(replacement)) this.syncToolbar();
            });
          }
        });
      };
    }
    this.cells = this.selected
      ? this.cells.map(entry => entry === this.selected ? replacement : entry)
      : [...this.cells, replacement];
    this.closeForm();
  }

  remove(): void {
    if (!this.editing || !this.selected) return;
    this.cells = this.cells.filter(item => item !== this.selected);
    this.clearedDraft = !this.cells.length;
    this.closeForm();
  }
}
