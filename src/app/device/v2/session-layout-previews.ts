import { Injectable, OnDestroy } from '@angular/core';
import { DeviceConsoleHost } from '../../core/device-v2/console-host';
import { DeviceUiSnapshot } from '../../core/device-v2/device-ui.port';
import { PageLayout, parsePageLayout } from '../../core/device-v2/page-layout';
import { BlinkerDevice } from '../../core/model/device.model';
import { DataService } from '../../core/services/data.service';
import { cloudConsole, installedConsoleRevision } from '../../core/services/device-console.service';
import { DeviceV2ManifestCache } from '../../core/services/device-v2-manifest-cache.service';

interface VerifiedLayout {
  owner: object;
  scope: object;
  session: number;
  revision: number;
  manifestRevision: number | null;
  layout: PageLayout;
}

// A read-only view of a previously validated *component* layout. No HTML,
// endpoint readings, credentials or drafts are serialized into persistent storage.
@Injectable({ providedIn: 'root' })
export class SessionLayoutPreviews implements OnDestroy {
  // Never hold a device graph (or its credentials) alive just to key the preview.
  private readonly devices = new WeakMap<BlinkerDevice, object>();
  private readonly layouts = new Map<string, VerifiedLayout>();
  private readonly changes;

  constructor(private readonly manifests: DeviceV2ManifestCache, private readonly data: DataService) {
    // Also discard previews when a denial is later lifted for the same device.
    this.changes = manifests.changes$.subscribe(({id}) => this.forget(id));
  }
  ngOnDestroy(): void {
    this.changes.unsubscribe();
    this.layouts.clear();
  }
  forget(id: string): void { this.layouts.delete(id); }

  private scope(device: BlinkerDevice, host: DeviceConsoleHost, snapshot: DeviceUiSnapshot): object | undefined {
    const id = device.deviceName;
    if (!host.authenticated || host.sessionVersion !== this.data.sessionEpoch || !id || this.data.getDevice(id) !== device
      || !cloudConsole(device) || device.config.isShared !== false || device.config.disabled || device.config.isPreview
      || device.config.panelMode === 'custom' || device.config.customPanel || snapshot.accessInvalidated
      || !snapshot.manifestAccepted || !snapshot.manifestFingerprint || snapshot.manifestRevision === null
      || !this.manifests.canDisplay(id)) return;
    // The opaque grant changes on account, API authority, inventory or role replacement.
    return this.manifests.scope(id);
  }

  remember(device: BlinkerDevice, host: DeviceConsoleHost, snapshot: DeviceUiSnapshot, revision: number, layout?: PageLayout): void {
    const scope = this.scope(device, host, snapshot);
    const id = device.deviceName;
    if (!scope || !layout?.widgets.length || layout.manifestFingerprint !== snapshot.manifestFingerprint
      || installedConsoleRevision(device) !== revision) return this.forget(id);
    const owner = {};
    this.devices.set(device, owner);
    this.layouts.set(id, { owner, scope, session: host.sessionVersion, revision,
      manifestRevision: snapshot.manifestRevision, layout: structuredClone(layout) });
  }

  read(device: BlinkerDevice, host: DeviceConsoleHost, snapshot: DeviceUiSnapshot): Pick<VerifiedLayout, 'layout' | 'revision'> | undefined {
    const id = device.deviceName;
    const saved = this.layouts.get(id);
    if (!saved) return;
    if (saved.owner !== this.devices.get(device) || saved.session !== host.sessionVersion
      || saved.scope !== this.scope(device, host, snapshot) || saved.revision !== installedConsoleRevision(device)
      || saved.manifestRevision !== snapshot.manifestRevision || saved.layout.manifestFingerprint !== snapshot.manifestFingerprint) {
      this.forget(id);
      return;
    }
    try {
      return { revision: saved.revision, layout: parsePageLayout(saved.layout, snapshot.endpoints) };
    } catch {
      this.forget(id);
      return;
    }
  }
}
