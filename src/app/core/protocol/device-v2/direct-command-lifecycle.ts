import { CborReader, bytesToHex, decodeCommandResultBody, decodeDirectCommandFieldsBody, encodePropertyCommandBody } from './codec';
import type { DeviceV2Store } from './store';
import {
  Bbp2Frame, Bbp2FrameFlag, DeviceV2Ack, DeviceV2CommandFeedback, DeviceV2CommandResultStatus,
  DeviceV2EndpointAccess, DeviceV2EndpointKind, DeviceV2Manifest, DeviceV2ManifestField, DeviceV2ValueType,
} from './types';

interface Declaration {
  revision: number;
  fingerprint: string;
  epoch: number;
  bitmap: Uint8Array;
  enabledIds: ReadonlySet<number>;
  confirmed: boolean;
}

export interface DirectProperty {
  field: DeviceV2ManifestField;
  target: boolean;
  token: Uint8Array;
  sequence: number;
  feedback?: DeviceV2CommandFeedback;
}

// One instance per authenticated carrier. A local sequence wraps, so neither
// it nor the device id alone can identify an optional execution result.
export class DirectCommandLifecycle {
  private declaration?: Declaration;
  private highWater?: Declaration;
  private pending?: DirectProperty;
  private readonly settled = new Map<string, DirectProperty>();
  private readonly listeners = new Set<() => void>();
  private readonly detachStore: () => void;
  private generation = 0;

  constructor(private readonly id: string, private readonly store: DeviceV2Store,
    private readonly checkAccess: () => void) {
    this.detachStore = store.subscribe((changed, snapshot) => {
      const current = this.declaration;
      if (changed === id && current && (!snapshot.manifestAccepted
        || snapshot.manifest?.revision !== current.revision || snapshot.manifest.fingerprint !== current.fingerprint)) {
        this.invalidate();
      }
    });
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(): void {
    for (const listener of this.listeners) {
      try { listener(); } catch { /* A render error cannot block an ACK or close. */ }
    }
  }

  private manifest(): DeviceV2Manifest {
    this.checkAccess();
    const snapshot = this.store.snapshot(this.id);
    if (!snapshot.manifestAccepted || !snapshot.manifest) throw Error('DIRECT_COMMAND_MANIFEST_REQUIRED');
    return snapshot.manifest;
  }

  async declare(frame: Bbp2Frame, acknowledge: () => Promise<void>): Promise<void> {
    if (!frame.sequence || frame.flags !== Bbp2FrameFlag.AckRequired) throw Error('DIRECT_COMMAND_FIELDS_FRAME');
    const manifest = this.manifest();
    const decoded = decodeDirectCommandFieldsBody(frame.body, manifest);
    const previous = this.highWater;
    if (previous && (decoded.epoch < previous.epoch || (previous.epoch === decoded.epoch &&
      (manifest.revision !== previous.revision || manifest.fingerprint !== previous.fingerprint
        || bytesToHex(previous.bitmap) !== bytesToHex(decoded.bitmap))))) {
      throw Error('DIRECT_COMMAND_FIELDS_STALE');
    }
    // An exact retransmission needs another ACK, never a new callback epoch.
    if (this.declaration && this.declaration.epoch === decoded.epoch) {
      await acknowledge();
      return;
    }
    if (previous && previous.epoch !== decoded.epoch) this.retire();
    const next: Declaration = { ...decoded, revision: manifest.revision,
      fingerprint: manifest.fingerprint, confirmed: false };
    this.highWater = this.declaration = next;
    await acknowledge();
    if (this.declaration !== next) return;
    const current = this.manifest();
    next.confirmed = next.revision === current.revision && next.fingerprint === current.fingerprint;
  }

  // Capture at enqueue time, before a refresh or a carrier handoff can retire
  // previously selected work. Initial discovery does not retire that work.
  capture(): () => void {
    const generation = this.generation;
    return () => {
      this.checkAccess();
      if (generation !== this.generation) throw Error('DIRECT_COMMAND_RETIRED');
    };
  }

  // A read-only refresh does not reset the SDK's confirmed declaration.
  // Only the same carrier, same callback epoch and identical reaccepted
  // Manifest may resume it. Never restore pending work or feedback.
  beforeRefresh(): () => void {
    const previous = this.declaration, generation = this.generation;
    return () => {
      if (!previous?.confirmed || this.declaration || this.highWater !== previous
        || this.generation !== generation + 1) return;
      const manifest = this.manifest();
      if (manifest.revision === previous.revision && manifest.fingerprint === previous.fingerprint) {
        this.declaration = previous;
      }
    };
  }

  prepare(field: DeviceV2ManifestField, value: unknown): { property: DirectProperty; body: Uint8Array } | undefined {
    const manifest = this.manifest();
    const current = this.declaration;
    if (field.kind !== DeviceV2EndpointKind.Property || field.type !== DeviceV2ValueType.Boolean
      || !(field.access & DeviceV2EndpointAccess.Write)) return;
    // A missing or unacknowledged declaration is never a negative declaration.
    if (!current?.confirmed || manifest.fingerprint !== current.fingerprint || manifest.revision !== current.revision) {
      throw Error('DIRECT_COMMAND_FIELDS_UNCONFIRMED');
    }
    if (!current.enabledIds.has(field.id)) return;
    if (typeof value !== 'boolean') throw Error('DIRECT_COMMAND_VALUE_INVALID');
    const token = new Uint8Array(16);
    globalThis.crypto.getRandomValues(token);
    const body = encodePropertyCommandBody(field, value, token);
    return { property: {field, target: value, token, sequence: 0}, body };
  }

  begin(property: DirectProperty, sequence: number): void {
    this.checkAccess();
    property.sequence = sequence;
    this.pending = property;
  }

  finish(property: DirectProperty): void {
    if (this.pending === property) this.pending = undefined;
  }

  accept(property: DirectProperty, ack: DeviceV2Ack): void {
    this.checkAccess();
    if (this.pending !== property || !ack.acceptedToken || ack.acknowledgedSequence !== property.sequence
      || bytesToHex(ack.acceptedToken) !== bytesToHex(property.token)) throw Error('DIRECT_PROPERTY_ACK_MISMATCH');
    this.pending = undefined;
    property.feedback ??= Object.freeze({ phase: 'accepted', target: property.target });
    // At most one entry per Manifest field. An older result cannot replace B.
    this.settled.set(property.field.key, property);
    this.changed();
  }

  result(frame: Bbp2Frame): void {
    if (!frame.sequence || (frame.flags !== 0 && frame.flags !== Bbp2FrameFlag.IdMode)
      || !this.declaration?.confirmed) return;
    this.checkAccess();
    // Direct has no cloud envelope. Read only the token prefix for routing,
    // then decode the complete canonical result against the original field.
    let result: ReturnType<typeof decodeCommandResultBody>, entry: DirectProperty | undefined;
    try {
      const reader = new CborReader(frame.body);
      if (reader.readMapSize(6) < 4 || reader.readUnsigned(5) !== 0 || reader.readUnsigned(1) !== 1
        || reader.readUnsigned(5) !== 1) return;
      const token = bytesToHex(reader.readBytes(16));
      const matches = (candidate: DirectProperty) => bytesToHex(candidate.token) === token;
      entry = this.pending && matches(this.pending) ? this.pending : [...this.settled.values()].find(matches);
      if (!entry || (entry.feedback && entry.feedback.phase !== 'accepted')) return;
      result = decodeCommandResultBody(frame.body, [entry.field], frame.flags === Bbp2FrameFlag.IdMode);
    } catch { return; } // Optional feedback cannot settle or reject a pending exchange.
    if (result.commandSequence !== entry.sequence || bytesToHex(result.token) !== bytesToHex(entry.token)) return;
    const actual = result.actual?.[entry.field.key]?.value;
    if (result.actual && typeof actual !== 'boolean') return;
    entry.feedback = Object.freeze({ target: entry.target,
      phase: result.status === DeviceV2CommandResultStatus.Failed ? 'failed' : 'succeeded',
      ...(typeof actual === 'boolean' ? { actual } : {}),
      ...(result.reason !== undefined ? { reason: result.reason } : {}),
    });
    if (entry !== this.pending) this.changed();
  }

  feedback(key: string): DeviceV2CommandFeedback | undefined {
    const entry = this.settled.get(key);
    if (!entry) return;
    try { this.checkAccess(); } catch { return; }
    return entry.feedback;
  }

  retire(): void {
    this.generation++;
    this.pending = undefined;
    if (this.settled.size) {
      this.settled.clear();
      this.changed();
    }
  }

  invalidate(): void {
    this.declaration = undefined;
    this.retire();
  }

  close(): void {
    this.detachStore();
    this.invalidate();
    this.listeners.clear();
  }
}
