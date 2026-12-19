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
  readonly artwork = toSignal(inject(LegacyImportService).records.pipe(scan((previous, records) => {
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
        // A temporary directory error can replace a confirmed row with a layout
        // preview. Keep only the exact prior cover, never content from storage.
        // Sign-out, session changes and removals emit a new list without it.
        const prior = previous.get(id);
        index.set(id, prior?.source === source ? prior : undefined);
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
