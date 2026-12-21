import { ChangeDetectionStrategy, Component, HostBinding } from '@angular/core';
import { ActivatedRoute } from '@angular/router';

import {
  IonBackButton,
  IonButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonSpinner,
  IonTitle,
  IonToolbar,
  NavController,
} from '@ionic/angular/standalone';
import { LegacyPanelSizingDirective } from '../../../core/directives/legacy-panel-sizing.directive';
import type { PageLayoutWidget } from '../../../core/device-v2/page-layout';
import { PageWidgetComponent } from '../../../device/v2/panel/page-widget';
import type { PanelCard } from '../../../device/v2/widgets/widget-kit';
import { WidgetInspectorComponent } from '../widget-inspector/widget-inspector';
import { PanelWidgetEditorContext, PanelWidgetEditorContextService } from './panel-widget-editor-context.service';

@Component({
  selector: 'app-panel-widget-editor',
  standalone: true,
  imports: [
    IonBackButton,
    IonButton,
    IonButtons,
    IonContent,
    IonHeader,
    IonSpinner,
    IonTitle,
    IonToolbar,
    PageWidgetComponent,
    LegacyPanelSizingDirective,
    WidgetInspectorComponent,
  ],
  templateUrl: './panel-widget-editor.page.html',
  styleUrls: ['./panel-widget-editor.page.scss'],
  changeDetection: ChangeDetectionStrategy.Eager,
})

export class PanelWidgetEditorPage {
  readonly deviceId: string;
  readonly widgetId: string;
  readonly editorUrl: string;
  context?: PanelWidgetEditorContext;
  widget?: PageLayoutWidget;

  saving = false;
  invalid = false;
  draftVersion = 0;
  error = '';
  private confirmed?: 'save' | 'remove';

  constructor(route: ActivatedRoute, private readonly nav: NavController,
    private readonly contexts: PanelWidgetEditorContextService) {
    this.deviceId = route.snapshot.paramMap.get('id') || '';
    this.widgetId = route.snapshot.paramMap.get('widgetId') || '';
    this.editorUrl = `/device/${encodeURIComponent(this.deviceId)}/edit`;
  }

  @HostBinding('attr.data-ui-theme') get theme() { return this.context?.theme ?? 'natural'; }

  get card(): PanelCard | undefined {
    return this.context && this.widget ? this.context.preview(this.widget) : undefined;
  }

  ionViewWillEnter(): void {
    this.context = this.contexts.get(this.deviceId, this.widgetId);
    this.widget = this.context ? structuredClone(this.context.card.widget) : undefined;
    this.saving = false;
    this.confirmed = undefined;
    this.invalid = false;
    this.draftVersion++;
    this.error = '';

    if (!this.context) void this.nav.navigateBack(this.editorUrl, { replaceUrl: true });
  }

  updateWidget(widget: PageLayoutWidget): void {
    if (this.saving || this.confirmed === 'remove') return;

    this.confirmed = undefined;
    this.widget = widget;
    this.error = '';
  }

  setInvalid(invalid: boolean): void {
    if (!this.saving && this.confirmed !== 'remove') this.invalid = invalid;
  }

  async save(): Promise<void> {
    if (this.widget && !this.invalid) await this.submit('save');
  }

  async remove(): Promise<void> {
    await this.submit('remove');
  }

  async canDeactivate(nextUrl?: string): Promise<boolean> {
    if (nextUrl?.split('?')[0] === this.editorUrl) return !this.saving || !!this.confirmed;
    if (this.saving) return false;

    return this.context ? this.context.canLeave() : true;
  }

  private async submit(action: 'save' | 'remove'): Promise<void> {
    const context = this.context, version = this.draftVersion;
    if (!context || this.saving) return;
    this.saving = true;
    this.error = '';

    try {
      // A cancelled return can leave this sheet visible after a successful write.
      // Retry only the navigation unless the user changed the draft or chose removal.
      if (action === 'remove' && this.confirmed === 'save') this.confirmed = undefined;
      if (!this.confirmed) {
        const accepted = action === 'remove' ? await context.remove() : await context.save(this.widget!);
        if (version !== this.draftVersion) return;
        if (accepted !== true) {
          this.error = context.error || '保存失败，请重试。';
          return;
        }
        this.confirmed = action;
      }

      let returned = false;
      try { returned = await this.nav.navigateBack(this.editorUrl); }
      catch { /* A router failure does not undo the confirmed change. */ }
      if (!returned && version === this.draftVersion) {
        this.error = this.confirmed === 'remove' ? '部件已移除，请点击左上角返回。' : '部件已保存，请点击左上角返回。';
      }
    } catch {
      if (version === this.draftVersion) this.error = '保存失败，请重试。';
    } finally {
      if (version === this.draftVersion) this.saving = false;
    }
  }
}
