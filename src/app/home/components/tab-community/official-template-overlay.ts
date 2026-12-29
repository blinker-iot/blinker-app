import { Component, Input } from '@angular/core';
import { OfficialTemplateDetailComponent } from './official-template-detail';
import type { OfficialTemplate } from './official-templates';

export interface TemplateOverlayContent {
  detail?: { item: OfficialTemplate; opened: boolean };
  picture?: { path: string; zoomed: boolean };
  close(): void;
  enlarge(path: string): void;
}

// Ionic creates a separate application view for each controller modal.
// Neither the picture nor the detail lives under the routed tab.
@Component({
  selector: 'app-official-template-overlay',
  standalone: true,
  imports: [OfficialTemplateDetailComponent],
  template: `
    @if (content.detail; as view) {
      <app-official-template-detail [view]="view" (closeDetail)="content.close()" (enlarge)="content.enlarge($event)" />
    }
    @if (content.picture; as image) {
      <div class="expanded-picture">
        <button type="button" aria-label="关闭大图" (click)="content.close()">
          <i class="fa-light fa-xmark" aria-hidden="true"></i>
        </button>
        <button type="button" class="zoom" [attr.aria-label]="image.zoomed ? '缩小' : '放大'" (click)="image.zoomed = !image.zoomed">
          <i [class]="image.zoomed ? 'fa-light fa-minus' : 'fa-light fa-plus'" aria-hidden="true"></i>
        </button>
        <img [class.zoomed]="image.zoomed" [src]="image.path" alt="官方界面与案例" decoding="async" />
      </div>
    }
  `,
  styles: `
    .expanded-picture { display: flex; overflow: auto; height: 100%; background: #141619; }
    img { display: block; flex: none; width: 100%; height: auto; margin: auto; }
    img.zoomed { width: 220%; max-width: none; }
    button {
      position: fixed;
      top: calc(var(--ion-safe-area-top, 0px) + 8px);
      right: 10px;
      width: 48px;
      height: 48px;
      font-size: 20px;
      padding: 10px;
      border-radius: 50%;
      color: #fff;
      background: rgba(0, 0, 0, .62);
    }
    .zoom { right: 66px; }
    :host-context([dir="rtl"]) button { right: auto; left: 10px; }
    :host-context([dir="rtl"]) .zoom { right: auto; left: 66px; }
  `,
})
export class OfficialTemplateOverlayComponent {
  @Input({ required: true }) content!: TemplateOverlayContent;
}
