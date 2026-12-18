import { inject, Injectable } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { map } from 'rxjs';
import { legacyDeviceImage } from '../../../core/model/legacy-device-image';
import { LegacyImportService } from '../../../core/services/legacy-import.service';

export interface LinkedArtwork { name: string; image: string }

// One index per device tab. Observe the account-scoped inventory already used by the
// source cards; do not start a detail request or transfer a route, state or permission.
@Injectable()
export class LegacyCardIndex {
  readonly artwork = toSignal(inject(LegacyImportService).records.pipe(map(records => {
    const index = new Map<string, LinkedArtwork | undefined>();
    for (const record of records) {
      const id = record.logicalDeviceId;
      if (!id || record.previewOnly) continue;
      const s = record.snapshot;
      index.set(id, index.has(id) ? undefined : {
        name: s.displayName.trim() || s.deviceName || '旧设备',
        image: 'img/legacy-import/devices/' + legacyDeviceImage(s) + '.png',
      });
    }
    return index;
  })), { requireSync: true });
}
