import { inject, Injectable } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { scan } from 'rxjs';
import { legacyDeviceImage } from '../../../core/model/legacy-device-image';
import { LegacyImportService } from '../../../core/services/legacy-import.service';

export interface LinkedArtwork { name: string; image: string }
type ConfirmedArtwork = LinkedArtwork & { source: string };

// One index per device tab. Observe the account-scoped inventory already used by the
// source cards; do not start a detail request or transfer a route, state or permission.
@Injectable()
export class LegacyCardIndex {
  private readonly imports = inject(LegacyImportService);
  readonly artwork = toSignal(this.imports.records.pipe(scan((previous, records) => {
    const index = new Map<string, ConfirmedArtwork | undefined>();
    for (const record of records) {
      const id = record.logicalDeviceId;
      if (!id) continue;
      if (index.has(id)) {
        index.set(id, undefined);
        continue;
      }
      const source = record.sourceCollection + '/' + record.sourceId;
      if (record.previewOnly) {
        // During first registration a temporary outage may precede the
        // receipt. Use only its authenticated illustration or the exact
        // prior confirmed cover, never content from storage.
        const receipt = this.imports.enrollmentCover(record);
        const prior = previous.get(id);
        index.set(id, receipt ? {
          source, name: receipt.name, image: 'img/legacy-import/devices/' + receipt.icon + '.png',
        } : prior?.source === source ? prior : undefined);
        continue;
      }
      const s = record.snapshot;
      index.set(id, {
        source,
        name: s.displayName.trim() || s.deviceName || '旧设备',
        image: 'img/legacy-import/devices/' + legacyDeviceImage(s) + '.png',
      });
    }
    return index;
  }, new Map<string, ConfirmedArtwork | undefined>())), { requireSync: true });
}
