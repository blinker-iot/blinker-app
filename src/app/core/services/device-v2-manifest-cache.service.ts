import { Injectable, OnDestroy } from '@angular/core';
import { Subject, Subscription } from 'rxjs';
import { API } from '../../configs/api.config';
import { deviceV2AccountCacheScope, deviceV2AccountStoragePrefix } from '../device-v2/account-scope';
import { decodeCachedManifest, DeviceV2Manifest } from '../protocol/device-v2';
import { DataService } from './data.service';
import type { PageLayout } from '../device-v2/page-layout';
import { projectOwnerLayout } from '../device-v2/owner-layout-preview';

interface StoredManifest {
  version: 1;
  logicalDeviceId: string;
  savedAt: number;
  manifest: DeviceV2Manifest;
  display?: PageLayout;
}

interface Entry {
  key: string;
  epoch: number;
  grant: string;
  denied: boolean;
  loaded: boolean;
  value?: DeviceV2Manifest;
  display?: PageLayout;
}

const PREFIX = 'blinker-v2-manifest:';
const MAX_ENCODED_BYTES = 256 * 1024;
const encoder = new TextEncoder();

@Injectable({ providedIn: 'root' })
export class DeviceV2ManifestCache implements OnDestroy {
  private readonly entries = new Map<string, Entry>();
  private readonly subscriptions = new Subscription();
  private readonly changes = new Subject<{ id: string; invalidated: boolean }>();
  readonly changes$ = this.changes.asObservable();

  constructor(private readonly data: DataService) {
    const reconcile = () => {
      for (const [id, entry] of [...this.entries]) {
        const current = this.identity(id);
        if (!current || !this.matches(current, entry)) this.retire(id, entry);
      }
    };
    this.subscriptions.add(data.authDataChanged.subscribe(reconcile));
    this.subscriptions.add(data.deviceDataLoader.subscribe(reconcile));
  }

  ngOnDestroy(): void {
    this.subscriptions.unsubscribe();
    this.entries.clear();
    this.changes.complete();
  }

  // Opaque identity. Removing then re-adding even the same device retires pending reads.
  scope(id: string): object | undefined {
    return this.entry(id);
  }

  canDisplay(id: string): boolean {
    return this.entry(id)?.denied === false;
  }

  private identity(id: string): Pick<Entry, 'key' | 'epoch' | 'grant'> | undefined {
    const scope = deviceV2AccountCacheScope(this.data, API.BASE_URL);
    if (!scope || typeof id !== 'string' || !id || id.length > 128 || id.includes('\0')) return;
    const device = this.data.getDevice(id);
    if (!device || device.config?.disabled || device.config?.isPreview) return;
    const shared = device.config?.isShared;
    const access = device.data;
    if (shared && (!access?.shareId || !['operator', 'viewer'].includes(access.accessRole))) return;
    try {
      const key = deviceV2AccountStoragePrefix(PREFIX, scope) + encodeURIComponent(id);
      // Console rights are refreshed separately; they never authorize a
      // cached read or write. A replaced share or role does retire the page.
      const grant = shared ? JSON.stringify([access.shareId, access.accessRole]) : 'owner';
      return { key, epoch: this.data.sessionEpoch, grant };
    } catch { return; }
  }

  private matches(a: Pick<Entry, 'key' | 'epoch' | 'grant'>, b: Entry): boolean {
    return a.key === b.key && a.epoch === b.epoch && a.grant === b.grant;
  }

  private entry(id: string): Entry | undefined {
    const current = this.identity(id);
    const previous = this.entries.get(id);
    if (previous) {
      if (current && this.matches(current, previous)) return previous;
      this.retire(id, previous);
    }
    if (!current) return;
    const entry: Entry = { ...current, denied: false, loaded: false };
    this.entries.set(id, entry);
    return entry;
  }

  private retire(id: string, entry: Entry): void {
    this.entries.delete(id);
    this.clear(id, entry);
  }

  private clear(id: string, entry: Entry): void {
    entry.value = undefined;
    entry.display = undefined;
    entry.loaded = true;
    entry.denied = true;
    try { localStorage.removeItem(entry.key); } catch { /* The memory fence still applies. */ }
    this.changes.next({ id, invalidated: true });
  }

  deny(id: string): void {
    const entry = this.entry(id);
    if (entry && !entry.denied) this.clear(id, entry);
  }

  load(id: string): DeviceV2Manifest | undefined {
    const entry = this.entry(id);
    if (!entry || entry.denied) return;
    // Share grants can be revoked while offline. Never persist or restore their capabilities.
    if (!entry.loaded && entry.grant === 'owner') {
      entry.loaded = true;
      try {
        const encoded = localStorage.getItem(entry.key);
        if (!encoded || encoded.length > MAX_ENCODED_BYTES || encoder.encode(encoded).length > MAX_ENCODED_BYTES) return;
        const stored = JSON.parse(encoded) as StoredManifest;
        if (stored.version === 1 && stored.logicalDeviceId === id) {
          entry.value = this.project(stored.manifest);
          if (entry.value && stored.display?.manifestFingerprint === entry.value.fingerprint) {
            entry.display = projectOwnerLayout(stored.display);
          }
        }
      } catch { /* Read-through fallback still works without persistent storage. */ }
    }
    return entry.value && this.clone(entry.value);
  }

  save(id: string, manifest: DeviceV2Manifest): void {
    const entry = this.entry(id);
    // Presence/state notifications often carry the same accepted manifest.
    if (!entry || entry.denied || entry.value?.fingerprint === manifest?.fingerprint) return;
    const clean = this.project(manifest);
    if (clean) this.publish(id, entry, clean);
  }

  // Only a new, verified response for this session may lift an HTTP access denial.
  saveVerifiedResponse(id: string, manifest: DeviceV2Manifest, scope: object): void {
    const entry = this.entry(id);
    if (!entry || entry !== scope || entry.value?.fingerprint === manifest.fingerprint) return;
    const clean = this.project(manifest);
    if (!clean) return;
    entry.denied = false;
    this.publish(id, entry, clean);
  }

  // The component drawing lives and expires with its owner's validated schema.
  // Nothing in it can restore a console revision, a session or write access.
  ownerDisplay(id: string, scope: object, revision: number, fingerprint: string): PageLayout | undefined {
    const entry = this.entry(id);
    if (!entry || entry !== scope || entry.denied || entry.grant !== 'owner'
      || entry.value?.revision !== revision || entry.value.fingerprint !== fingerprint || !entry.display) return;
    return projectOwnerLayout(entry.display);
  }

  forgetOwnerDisplay(id: string): void {
    const entry = this.entry(id);
    if (!entry || entry.denied || entry.grant !== 'owner') return;
    if (!entry.loaded) this.load(id);
    if (entry.value && entry.display) {
      entry.display = undefined;
      this.store(id, entry, entry.value);
    }
  }

  setOwnerDisplay(id: string, scope: object, revision: number, layout?: PageLayout): void {
    const entry = this.entry(id);
    if (!entry || entry !== scope || entry.denied || entry.grant !== 'owner' || !entry.value
      || entry.value.revision !== revision) return;
    const clean = layout && layout.manifestFingerprint === entry.value.fingerprint ? projectOwnerLayout(layout) : undefined;
    if (JSON.stringify(entry.display) === JSON.stringify(clean)) return;
    entry.display = clean;
    this.store(id, entry, entry.value);
  }

  private publish(id: string, entry: Entry, manifest: DeviceV2Manifest): void {
    entry.value = manifest;
    entry.loaded = true;
    entry.display = undefined;
    this.store(id, entry, manifest);
    this.changes.next({ id, invalidated: false });
  }

  private store(id: string, entry: Entry, manifest: DeviceV2Manifest): void {
    if (entry.grant === 'owner') {
      try {
        const record: StoredManifest = {
          version: 1, logicalDeviceId: id, savedAt: Date.now(), manifest,
        };
        const withDisplay = entry.display && JSON.stringify({ ...record, display: entry.display });
        const encoded = withDisplay && encoder.encode(withDisplay).length <= MAX_ENCODED_BYTES
          ? withDisplay : JSON.stringify(record);
        if (encoder.encode(encoded).length <= MAX_ENCODED_BYTES) localStorage.setItem(entry.key, encoded);
        else localStorage.removeItem(entry.key);
      } catch {
        try { localStorage.removeItem(entry.key); } catch { /* Storage is optional. */ }
      }
    }
  }

  // Round-trip only documented BBP/2 fields. Do not persist gateway extras, access
  // tokens, current endpoint values or arbitrary nested properties.
  private project(manifest: DeviceV2Manifest): DeviceV2Manifest | undefined {
    if (!manifest || !Number.isSafeInteger(manifest.revision) || manifest.revision < 0
      || typeof manifest.fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(manifest.fingerprint)
      || !Array.isArray(manifest.fields) || manifest.fields.length > 256) return;
    const keys = new Set<string>();
    for (const field of manifest.fields) {
      if (!field || !field.key || typeof field.key !== 'string' || field.key.length > 64
        || keys.has(field.key) || !Number.isSafeInteger(field.kind) || !Number.isSafeInteger(field.type)
        || !Number.isSafeInteger(field.access)) return;
      keys.add(field.key);
      const constraints = field.constraints;
      if (constraints !== undefined && (!constraints || typeof constraints !== 'object' || Array.isArray(constraints)
        || (constraints.unit !== undefined && typeof constraints.unit !== 'string')
        || (constraints.enumValues !== undefined && (!Array.isArray(constraints.enumValues)
          || constraints.enumValues.length > 16 || constraints.enumValues.some(value => typeof value !== 'string' || value.length > 64))))) return;
    }
    try {
      const page = decodeCachedManifest(manifest);
      return { revision: page.revision, fingerprint: manifest.fingerprint, fields: page.fields };
    } catch { return; }
  }

  valid(manifest: DeviceV2Manifest): boolean {
    return !!this.project(manifest);
  }

  private clone(manifest: DeviceV2Manifest): DeviceV2Manifest {
    return {
      revision: manifest.revision,
      fingerprint: manifest.fingerprint,
      fields: manifest.fields.map(field => ({
        ...field,
        constraints: field.constraints ? {
          ...field.constraints,
          enumValues: field.constraints.enumValues ? [...field.constraints.enumValues] : undefined,
        } : undefined,
      })),
    };
  }
}
