import { Component, EventEmitter, Input, OnChanges, OnInit, Output } from '@angular/core';
import { IonModal } from '@ionic/angular/standalone';
import type { BlinkerDevice } from '../core/model/device.model';
import type { DeviceUiSnapshot } from '../core/device-v2/device-ui.port';
import { capabilityDisplayName } from '../core/device-v2/display-metadata';
import type { PageWidgetType } from '../core/device-v2/page-layout';
import { generateAutomaticPageLayout } from '../core/device-v2/automatic-page-layout';
import { homeCardStyle, type HomeCardStyle } from '../core/services/home-card-style';

type PanelChoice = 'modern' | 'legacy';
interface Sample { type: PageWidgetType; label: string }
export interface GuideChoice {
  home?: HomeCardStyle;
  panel?: PanelChoice;
  edit: boolean;
}

const sample: Sample[] = [
  { type: 'switch', label: '灯光' }, { type: 'value', label: '温度' }, { type: 'slider', label: '亮度' },
];
const types: Record<PageWidgetType, string> = {
  switch: '开关', button: '按钮', slider: '滑块', value: '读数', input: '输入框', select: '选择器', color: '调色板',
};

// Same automatic binding rules as the real editor. Copy presentation only,
// never device values, command references or a pre-existing layout.
export function guideExamples(device: BlinkerDevice, snapshot?: DeviceUiSnapshot): Sample[] {
  if (!snapshot?.manifestAccepted || snapshot.fromCache || snapshot.accessInvalidated || !snapshot.manifestFingerprint) return [];
  try {
    const hidden = device.config.hiddenEndpointKeys ?? [];
    const visible = generateAutomaticPageLayout(snapshot, 'natural', hidden).widgets;
    return visible.slice(0, 3).map(widget => {
      const field = snapshot.endpoints.find(ep => ep.key === widget.endpointKey)!;
      const label = capabilityDisplayName(device, { key: field.key, kind: field.manifestKind,
        type: field.manifestType, valueType: field.valueType });
      return { type: widget.type, label };
    });
  } catch {
    // A partially received schema must not block the device page.
    return [];
  }
}

@Component({
  selector: 'app-first-panel-guide',
  standalone: true,
  imports: [IonModal],
  templateUrl: './first-panel-guide.html',
  styleUrl: './first-panel-guide.scss',
})
export class FirstPanelGuideComponent implements OnChanges, OnInit {
  @Input({ required: true }) device!: BlinkerDevice;
  @Input() replay = false;
  @Input() snapshot?: DeviceUiSnapshot;
  @Input() originalAvailable = false;
  @Input() editorReady = false;
  @Output() readonly closed = new EventEmitter<GuideChoice | undefined>();

  open = false;
  step = 1;
  tiles: Sample[] = [];
  matched = false;
  moved = false;
  panel: PanelChoice = 'modern';
  home = homeCardStyle();
  readonly types = types;
  private result?: GuideChoice;
  pending = false;

  ngOnInit(): void {
    if (this.replay) this.start();
  }

  start(): void {
    if (this.open || this.pending) return;
    this.step = 1;
    this.panel = 'modern';
    this.home = homeCardStyle();
    this.result = undefined;
    // Preserve gesture state during live updates, but start a new walkthrough
    // in the device's original order, including previews with identical labels.
    this.tiles = [];
    this.moved = false;
    this.refreshExamples();
    this.open = true;
  }

  ngOnChanges(): void {
    if (this.open) this.refreshExamples();
  }

  private refreshExamples(): void {
    const examples = guideExamples(this.device, this.snapshot);
    const matched = examples.length > 0;
    const next = matched ? examples : sample;
    // State-only messages must not reset the user's example placement or
    // replay the entrance animation. A new capability set replaces the tiles.
    if (this.matched === matched && next.length === this.tiles.length && next.every((tile, i) => {
      const previous = this.tiles[this.moved ? next.length - i - 1 : i];
      return tile.label === previous.label && tile.type === previous.type;
    })) return;
    this.moved = false;
    this.matched = matched;
    this.tiles = next.slice();
  }

  togglePlacement(): void {
    if (this.tiles.length > 1) this.tiles = this.tiles.slice().reverse();
    this.moved = !this.moved;
  }

  get mayFinish(): boolean { return this.panel === 'modern' || this.originalAvailable; }
  get mayEdit(): boolean { return this.panel === 'legacy' ? this.originalAvailable : this.editorReady; }

  finish(edit: boolean): void {
    if (!this.open || this.step !== 3 || !this.mayFinish || (edit && !this.mayEdit)) return;
    this.result = {
      home: this.home !== homeCardStyle() ? this.home : undefined,
      panel: this.panel === 'legacy' ? this.panel : undefined,
      edit,
    };
    this.pending = true;
    this.open = false;
  }

  skip(): void {
    if (this.pending) return;
    if (this.open) { this.pending = true; this.open = false; }
    else this.closed.emit(undefined);
  }

  dismissed(): void {
    const result = this.result;
    this.result = undefined;
    this.open = false;
    this.pending = false;
    this.closed.emit(result);
  }
}
