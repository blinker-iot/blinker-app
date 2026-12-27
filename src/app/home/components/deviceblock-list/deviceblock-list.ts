import {
  AfterViewInit,
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  DestroyRef,
  effect,
  ElementRef,
  EventEmitter,
  inject,
  Input,
  OnDestroy,
  Output,
  ViewChild,
} from '@angular/core';

import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  NavigationCancel, NavigationCancellationCode, NavigationEnd, NavigationError, NavigationSkipped, NavigationStart, Router,
} from '@angular/router';
import Sortable from 'sortablejs';
import { DataService } from 'src/app/core/services/data.service';
import { homeCardStyle } from 'src/app/core/services/home-card-style';
import { DeviceRegistrationDirectoryService, type RegistrationAlternate } from 'src/app/core/services/device-registration-directory.service';
import { registrationDirectoryEnabled } from 'src/app/configs/android-lab';
import { DeviceUiPort } from 'src/app/core/device-v2/device-ui.port';
import { API } from 'src/app/configs/api.config';
import { DeviceCardEditor } from '../../device-card-editor.service';
import { Deviceblock } from '../deviceblock/deviceblock';
import { LegacyCardIndex } from './legacy-card-index';
import { getDeviceRoute } from './device-navigation';
import { DeviceCardControl } from '../../device-card-control.service';
import { HomeCardControlIntent } from '../../device-card-control.models';

@Component({
  selector: 'deviceblock-list',
  templateUrl: 'deviceblock-list.html',
  styleUrls: ['deviceblock-list.scss'],
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [DeviceRegistrationDirectoryService],
  imports: [Deviceblock],
})

export class DeviceblockListComponent implements AfterViewInit, OnDestroy {
  @Input() sourceCount = 0;
  @Input() showCount = true;
  readonly legacyCards = inject(LegacyCardIndex, { optional: true });
  @Output() swipeEnabled = new EventEmitter<boolean>();
  @Output() refresherEnabled = new EventEmitter<boolean>();
  private currentRoom?: string;
  @Input()
  set roomName(value: string | undefined) {
    if (value !== this.currentRoom) {
      this.cancelPress();
      if (this.cardEditor.isEditingView(this.currentRoom)) this.cardEditor.cancel('区域已变化，请重新编辑卡片。');
      this.currentRoom = value;
      if (this.viewInitialized) this.reconcileRoom();
    }
  }
  get roomName(): string | undefined { return this.currentRoom; }
  @ViewChild('sortbox') sortbox: ElementRef<HTMLElement>;

  private cardRead?: AbortController;
  private stateRead?: { controller: AbortController; members: Set<string>; sessionEpoch: number };
  private navigation?: { id: number; sessionEpoch: number; fromDevices: boolean; replacing?: boolean };
  private readonly directory = registrationDirectoryEnabled()
    ? inject(DeviceRegistrationDirectoryService) : undefined;
  private appActive = true;
  private viewInitialized = false;
  private sortable?: Sortable;
  private sortableGeneration = 0;
  private drag?: { generation: number; item: HTMLElement; index: number };
  private isSorting = false;
  private wasEditing = false;
  private suppressNavigationUntil = 0;
  private suppressEditorClickUntil = 0;
  private controlGesture = false;
  private press?: { id: number; x: number; y: number; timer: ReturnType<typeof setTimeout> };

  private readonly sortableOptions = {
    animation: 160,
    disabled: true,
    delay: 0,
    fallbackTolerance: 6,
    forceFallback: true,
    fallbackOnBody: true,
    fallbackClass: 'sdrag',
    ghostClass: 'sghost',
    chosenClass: 'schosen',
    dragClass: 'sdrag',
    draggable: '.deviceblock',
    filter: 'button, a, input, select, textarea',
    preventOnFilter: false,
    dataIdAttr: 'data-id',
    onChoose: (event: Sortable.SortableEvent) => {
      if (!this.interactiveEditor) return;
      const id = event.item.getAttribute('data-id');
      if (id) this.cardEditor.select(id);
      this.drag = { generation: this.cardEditor.generation(), item: event.item,
        index: Array.from(this.sortbox.nativeElement.children).indexOf(event.item) };
    },
    onStart: (event: Sortable.SortableEvent): void => {
      if (!this.interactiveEditor) return;
      if (this.drag?.item !== event.item) this.sortableOptions.onChoose(event);
      if (!this.drag || this.drag.generation !== this.cardEditor.generation()) return;
      this.isSorting = true;
      this.cardEditor.setDragging(true);
      this.suppressNavigationUntil = Number.POSITIVE_INFINITY;
      this.syncInteraction();
    },
    onEnd: (event: Sortable.SortableEvent) => {
      if (!this.drag || this.drag.item !== event.item) return;
      if (this.isSorting && this.sortable && event.oldIndex !== undefined && event.oldIndex !== event.newIndex) {
        const order = this.sortable.toArray();
        const container = this.sortbox.nativeElement;

        // Restore Angular's previous DOM order before it applies the sorted list.
        event.item.remove();
        container.insertBefore(event.item, container.children[event.oldIndex] ?? null);
        if (this.interactiveEditor && this.drag.generation === this.cardEditor.generation()) this.cardEditor.reorder(order);
      }

      this.finishSorting();
    },
    // Sortable emits unchoose before end, including when a press is cancelled.
    onUnchoose: () => {
      const drag = this.drag;
      queueMicrotask(() => { if (drag === this.drag) this.finishSorting(); });
    },
  };

  get deviceDataList(): string[] {
    const ordered = this.unprojectedList;
    if (this.editing) return ordered;
    const ids = this.directory?.project(ordered) ?? ordered;
    if (this.roomName !== undefined || ids.length < 2) return ids;
    const imports = this.legacyCards?.artwork();
    if (!imports?.size) return ids;

    // Getting a cloud key replaces the source card before a board connects.
    // Keep this a display-only partition, after grouping and saved ordering.
    const waiting = new Set<string>();
    for (const id of ids) {
      if (!imports.get(id)) continue;
      const card = this.deviceDataDict[id];
      // Check the raw inventory too: DataService normalizes omitted fields
      // to null in data. A cache restore or unknown presence is inconclusive.
      if (card?.config?.isShared === false && !card.config.isPreview && card.cloudEnabled === true
        && Number.isSafeInteger(card.credentialVersion) && card.credentialVersion > 0
        && card.cloudReachable === false && card.cloudLastSeenAt === null
        && card.manifestRevision === null && card.manifestFingerprint === null && card.manifestUpdatedAt === null
        && card.data?.cloudReachable === false && card.data.cloudLastSeenAt === null
        && !this.deviceUi.isOnline(id) && !this.directory?.alternate(id)) waiting.add(id);
    }
    return waiting.size ? [...ids.filter(id => !waiting.has(id)), ...waiting] : ids;
  }

  private get unprojectedList(): string[] {
    const list: string[] = typeof this.roomName === 'undefined'
      ? this.dataService.device?.list || []
      : this.dataService.room?.dict?.[this.roomName] || [];

    const visible = list.filter(id => Object.hasOwn(this.deviceDataDict, id) && !this.deviceDataDict[id].config?.disabled).sort((left, right) => (
      Number(this.deviceUi.isOnline(right)) - Number(this.deviceUi.isOnline(left))
    ));
    return this.cardEditor.order(this.roomName, visible);
  }

  get deviceDataDict() {
    return this.dataService.device?.dict || {};
  }

  registeredBle(id: string): RegistrationAlternate | undefined {
    const route = this.directory?.alternate(id);
    if (!route || this.editing) return;
    const visible = this.unprojectedList;
    return visible.includes(route.cloud) && visible.includes(route.ble) ? route : undefined;
  }

  openRegisteredBle(route: RegistrationAlternate, event: Event): void {
    event.stopPropagation();
    if (!this.controlsEnabled || Date.now() < this.suppressNavigationUntil || this.registeredBle(route.cloud) !== route) return;
    void this.router.navigate(getDeviceRoute(route.ble));
  }

  constructor(
    private router: Router,
    private dataService: DataService,
    private deviceUi: DeviceUiPort,
    private cd: ChangeDetectorRef,
    destroyRef: DestroyRef,
    readonly cardEditor: DeviceCardEditor,
    readonly cardControls: DeviceCardControl,
  ) {
    effect(() => {
      const editing = this.editing;
      this.cardEditor.active();
      this.cardEditor.saving();
      this.cardEditor.generation();
      this.cardEditor.settingsId();
      if (this.wasEditing && !editing) this.suppressNavigationUntil = Date.now() + 350;
      this.wasEditing = editing;
      this.syncInteraction();
    });
    this.dataService.userDataLoader
      .pipe(takeUntilDestroyed(destroyRef))
      .subscribe(() => {
        this.cd.markForCheck();
        if (this.viewInitialized && this.roomName !== undefined) this.reconcileRoom();
      });

    this.dataService.deviceDataLoader
      .pipe(takeUntilDestroyed(destroyRef))
      .subscribe(() => {
        this.cd.markForCheck();
        this.refreshCardStates();
      });

    this.deviceUi.appActive
      .pipe(takeUntilDestroyed(destroyRef))
      .subscribe(active => {
        this.appActive = active;
        this.syncInteraction();
        this.refreshCardStates();
      });

    this.router.events
      .pipe(takeUntilDestroyed(destroyRef))
      .subscribe(event => {
        if (event instanceof NavigationStart) {
          this.navigation = {
            id: event.id, sessionEpoch: this.dataService.sessionEpoch,
            fromDevices: this.router.url.split(/[?#]/, 1)[0] === '/home/device',
          };
          this.stopCardReads();
          this.directory?.clear();
          this.cancelPress();
        } else if (event instanceof NavigationEnd) {
          if (this.navigation && this.navigation.id !== event.id) return;
          this.navigation = undefined;
          this.refreshCardStates();
        } else if (event instanceof NavigationSkipped) {
          // Re-selecting the current tab during an exit can supersede it without
          // emitting another Start/End. A normal reselect has no reads to restore.
          const pending = this.navigation;
          if (!pending?.replacing || event.id <= pending.id) return;
          this.navigation = undefined;
          if (pending.sessionEpoch === this.dataService.sessionEpoch) this.refreshCardStates();
        } else if (event instanceof NavigationCancel || event instanceof NavigationError) {
          const pending = this.navigation;
          if (!pending || pending.id !== event.id) return;
          this.navigation = undefined;
          // A rejected leave guard (e.g. "继续编辑") keeps the same view alive.
          // Read both members afresh, never restore the pre-navigation proof.
          if (!pending.fromDevices || pending.sessionEpoch !== this.dataService.sessionEpoch) return;
          if (event instanceof NavigationCancel && (event.code === NavigationCancellationCode.Redirect
            || event.code === NavigationCancellationCode.SupersededByNewNavigation)) {
            this.navigation = { ...pending, replacing: true };
            return;
          }
          this.refreshCardStates();
        }
      });
  }

  ngAfterViewInit() {
    this.viewInitialized = true;

    this.createSortable();
    this.syncInteraction();
    this.refreshCardStates();
  }

  ngOnDestroy() {
    this.viewInitialized = false;
    this.navigation = undefined;
    this.cancelPress();
    this.stopCardReads();
    this.directory?.clear();
    this.sortableGeneration++;
    this.sortable?.destroy();

    this.sortable = undefined;
    this.cardEditor.setDragging(false);
    this.controlGesture = false;
    this.setParentGesturesEnabled(true);
  }

  get classicHome(): boolean { return homeCardStyle() === 'classic'; }

  cardWidthOverride(deviceId: string): boolean | undefined {
    if (this.classicHome) return false;
    const layout = this.cardEditor.layoutOverride(deviceId);

    return layout === undefined ? undefined : layout === 'wide';
  }

  get editing(): boolean { return this.cardEditor.editing() && this.cardEditor.isEditingView(this.roomName); }

  get interactiveEditor(): boolean { return this.editing && this.appActive && this.cardEditor.active() && !this.cardEditor.saving() && !this.cardEditor.settingsId(); }

  get controlsEnabled(): boolean {
    return !this.cardEditor.editing() && this.appActive && this.cardEditor.active()
      && this.router.url.split(/[?#]/, 1)[0] === '/home/device';
  }

  // A folded BLE card still exists in the dictionary. A replacement account
  // can also own the same ID before Angular refreshes the tracked row.
  private currentCard(deviceId: string, renderedDevice: object): boolean {
    return !!renderedDevice && this.deviceDataDict[deviceId] === renderedDevice
      && !this.navigation && this.deviceDataList.includes(deviceId);
  }

  control(deviceId: string, intent: HomeCardControlIntent, renderedDevice: object): void {
    if (!this.classicHome && this.controlsEnabled && Date.now() >= this.suppressNavigationUntil
      && this.currentCard(deviceId, renderedDevice)) void this.cardControls.control(deviceId, intent);
  }

  controlInteraction(active: boolean): void {
    this.cancelPress();
    this.controlGesture = active && !this.classicHome && this.controlsEnabled;
    this.syncInteraction();
  }

  onCardClick(deviceId: string, event: Event, renderedDevice: object): void {
    if (this.editing) {
      event.stopPropagation();
      if (this.currentCard(deviceId, renderedDevice)) this.configureCard(deviceId);
      return;
    }
    // Native buttons emit their own click on Enter; the card's keyboard link
    // must not navigate first or turn a disabled control into navigation.
    if ((event.target as Element | null)?.closest('button, a, input, select, textarea')) return;
    if (!this.controlsEnabled || Date.now() < this.suppressNavigationUntil
      || !this.currentCard(deviceId, renderedDevice)) return;

    void this.router.navigate(getDeviceRoute(deviceId));
  }

  configureCard(deviceId: string, key?: string): void {
    if (this.isSorting || !this.interactiveEditor || Date.now() < this.suppressEditorClickUntil) return;
    if (this.classicHome) this.cardEditor.select(deviceId);
    else this.cardEditor.openSettings(deviceId, key);
  }

  onPress(deviceId: string, event: PointerEvent, renderedDevice: object): void {
    this.cancelPress();
    if (this.editing || !this.appActive || !this.cardEditor.active()
      || event.isPrimary === false || event.button > 0
      || (event.target as Element)?.closest('button, a, input, select, textarea')) return;
    const epoch = this.dataService.sessionEpoch, account = this.dataService.auth?.uuid, authority = API.BASE_URL;
    const timer = setTimeout(() => {
      this.press = undefined;
      if (epoch !== this.dataService.sessionEpoch || account !== this.dataService.auth?.uuid || authority !== API.BASE_URL) return;
      // Editing deliberately unfolds all cards. Verify the pressed row in the
      // current projection before exposing that unprojected edit list.
      if (!this.controlsEnabled || !this.currentCard(deviceId, renderedDevice)) return;
      if (this.cardEditor.begin(this.roomName, this.unprojectedList, deviceId)) {
        this.suppressEditorClickUntil = Date.now() + 350;
        this.suppressNavigationUntil = Number.POSITIVE_INFINITY;
        this.syncInteraction();
        this.cd.markForCheck();
      }
    }, 450);
    this.press = { id: event.pointerId, x: event.clientX, y: event.clientY, timer };
  }

  onPressMove(event: PointerEvent): void {
    if (this.press && (event.pointerId !== this.press.id
      || Math.hypot(event.clientX - this.press.x, event.clientY - this.press.y) >= 7)) this.cancelPress();
  }

  cancelPress(): void {
    if (this.press) clearTimeout(this.press.timer);
    this.press = undefined;
  }

  onContextMenu(deviceId: string, event: Event, renderedDevice: object): void {
    event.preventDefault();
    this.cancelPress();
    if ((this.controlsEnabled || this.interactiveEditor) && this.currentCard(deviceId, renderedDevice)) {
      this.cardEditor.begin(this.roomName, this.unprojectedList, deviceId);
    }
  }

  moveDevice(deviceId: string, delta: number, event: Event): void {
    if (!this.interactiveEditor || this.isSorting || event.target !== event.currentTarget) return;
    event.preventDefault(); event.stopPropagation();
    const order = this.deviceDataList;
    const index = order.indexOf(deviceId), next = index + delta;
    if (index < 0 || next < 0 || next >= order.length) return;
    [order[index], order[next]] = [order[next], order[index]];
    this.cardEditor.reorder(order);
  }

  private syncInteraction(): void {
    const locked = (this.editing || this.controlGesture) && this.appActive && this.cardEditor.active();
    if (this.drag && (!this.interactiveEditor || this.drag.generation !== this.cardEditor.generation())) {
      const { item, index } = this.drag;
      const parent = this.sortbox.nativeElement;
      this.drag = undefined;
      this.isSorting = false;
      this.suppressEditorClickUntil = Date.now() + 350;
      if (item.parentElement === parent) {
        item.remove(); parent.insertBefore(item, parent.children[index] ?? null);
      }
      // Destroy the interrupted native drag. Old callbacks cannot mutate a resumed editor.
      this.sortableGeneration++;
      this.sortable?.destroy();
      this.createSortable();
      this.cardEditor.setDragging(false);
    }
    this.sortable?.option('disabled', !this.interactiveEditor);
    this.setParentGesturesEnabled(!locked);
    if (!this.appActive || !this.cardEditor.active()) { this.controlGesture = false; this.cancelPress(); }
  }

  private finishSorting() {
    if (!this.drag && !this.isSorting) return;

    const moved = this.isSorting;
    this.isSorting = false;
    this.drag = undefined;
    this.cardEditor.setDragging(false);
    // Sortable chooses on pointer-down even for an ordinary tap. Only a real
    // drag suppresses the trailing click; a tap must still open card settings.
    if (moved) {
      this.suppressEditorClickUntil = Date.now() + 350;
      this.suppressNavigationUntil = this.editing ? Number.POSITIVE_INFINITY : Date.now() + 350;
    }
    this.syncInteraction();
    this.cd.markForCheck();
  }

  private createSortable(): void {
    const generation = ++this.sortableGeneration;
    this.sortable = new Sortable(this.sortbox.nativeElement, { ...this.sortableOptions,
      onChoose: event => { if (generation === this.sortableGeneration) this.sortableOptions.onChoose(event); },
      onStart: event => { if (generation === this.sortableGeneration) this.sortableOptions.onStart(event); },
      onEnd: event => { if (generation === this.sortableGeneration) this.sortableOptions.onEnd(event); },
      onUnchoose: () => { if (generation === this.sortableGeneration) this.sortableOptions.onUnchoose(); },
    });
  }

  private setParentGesturesEnabled(enabled: boolean) {
    this.swipeEnabled.emit(enabled);
    this.refresherEnabled.emit(enabled);
  }

  private stopCardReads(): void {
    this.cardRead?.abort();
    this.stateRead?.controller.abort();
    this.stateRead = undefined;
  }

  private reconcileRoom(): void {
    const ids = this.unprojectedList;
    this.directory?.reconcileVisible(ids);
    const previous = this.stateRead;
    if (!previous || previous.sessionEpoch !== this.dataService.sessionEpoch
      || previous.members.size === ids.length && ids.every(id => previous.members.has(id))) return;
    previous.controller.abort();
    this.watchCardStates(ids);
  }

  private watchCardStates(ids: string[]): void {
    const controller = new AbortController();
    this.stateRead = { controller, members: new Set(ids), sessionEpoch: this.dataService.sessionEpoch };
    void this.deviceUi.refreshCardStates(ids, controller.signal);
  }

  private refreshCardStates(): void {
    this.stopCardReads();

    if (!this.viewInitialized || !this.appActive || this.navigation
      || this.router.url.split(/[?#]/, 1)[0] !== '/home/device') return;

    const controller = new AbortController();

    this.cardRead = controller;

    // Read both real cards independently. A room can fold only its own visible members.
    const ids = this.unprojectedList;
    this.watchCardStates(ids);
    void this.directory?.refresh(controller.signal, ids);
  }

  // The parent tab owns cancellable BLE discovery for the whole inventory.
  // Lists only read cached Cloud state; room lists must not start extra scans.
}
