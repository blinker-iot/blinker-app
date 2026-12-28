import { bytesToHex, decodeCommandAckBody, decodeCommandFieldsBody, decodeCommandResultBody } from './codec';
import type { DeviceV2Store } from './store';
import {
  Bbp2Delivery, Bbp2FrameFlag, Bbp2MessageKind, Bbp2RoutePeerKind,
  DeviceV2Ack, DeviceV2CommandFeedback, DeviceV2CommandFields, DeviceV2CommandResultStatus, DeviceV2CommandScope,
  DeviceV2EndpointKind, DeviceV2ManifestField, DeviceV2TargetSnapshot, DeviceV2ValueType,
} from './types';

export interface PropertyIntent {
  id: string;
  field: DeviceV2ManifestField;
  fingerprint: string;
  revision: number;
  scope: NonNullable<ReturnType<DeviceV2CommandScope>>;
  target: boolean;
  token: Uint8Array;
}

interface Entry extends PropertyIntent {
  peer: string;
  sequence: number;
  feedback?: DeviceV2CommandFeedback;
  early?: DeviceV2CommandFeedback;
}

// One journal per Cloud session. Unacknowledged requests also count against
// the session's pending limit. Only settled display entries may be displaced.
const MAX_FEEDBACK = 64;

export class CommandLifecycle {
  private readonly entries = new Map<string, Entry>();
  private readonly checking = new Set<PropertyIntent>();
  // Only a high-water mark. A cached bitmap never authorizes a new command.
  private readonly declarations = new Map<string, Omit<DeviceV2CommandFields, 'enabledIds'>>();
  private readonly detach: () => void;

  constructor(
    private readonly store: DeviceV2Store,
    private readonly scope: DeviceV2CommandScope,
    private readonly changed: (id: string) => void,
  ) {
    this.detach = store.subscribe((id, snapshot) => {
      for (const probe of this.checking) {
        if (probe.id === id && !this.valid(probe, snapshot)) this.checking.delete(probe);
      }
      for (const [key, entry] of this.entries) {
        if (entry.id === id && !this.valid(entry, snapshot)) this.remove(key, entry);
      }
    });
  }

  intent(id: string, field: DeviceV2ManifestField, value: unknown, newToken: () => Uint8Array): PropertyIntent | undefined {
    if (field.kind !== DeviceV2EndpointKind.Property || field.type !== DeviceV2ValueType.Boolean
      || (field.access & 3) !== 3 || typeof value !== 'boolean') return;
    const { manifest, manifestAccepted } = this.store.snapshot(id);
    if (!manifestAccepted || !manifest) return;
    const scope = this.scope(id, manifest.fingerprint, field.key);
    if (!scope?.device || !scope.grant) return;
    for (const probe of this.checking) {
      if (probe.id === id && probe.field.key === field.key) throw new Error('DEVICE_UI_COMMAND_PENDING');
    }
    for (const entry of this.entries.values()) {
      if (!entry.feedback && entry.id === id && entry.field.key === field.key) throw new Error('DEVICE_UI_COMMAND_PENDING');
    }
    // Snapshot the identities, not a caller-owned wrapper which may be reused
    // and updated in place while the read-only query is in flight.
    const probe = { id, field, target: value, scope: { grant: scope.grant, device: scope.device }, token: newToken(),
      fingerprint: manifest.fingerprint, revision: manifest.revision };
    this.checking.add(probe);
    return probe;
  }

  canCheck(probe: PropertyIntent): boolean {
    return this.checking.has(probe) && this.valid(probe, this.store.snapshot(probe.id));
  }

  cancelCheck(probe: PropertyIntent): void {
    this.checking.delete(probe);
  }

  // Called in the same turn as dispatch, including for a Checked/legacy field.
  // Invalid replies and retired grants must never trigger a different command.
  resolveFields(probe: PropertyIntent, body?: Uint8Array): PropertyIntent | undefined {
    const snapshot = this.store.snapshot(probe.id);
    if (!this.checking.has(probe) || !this.valid(probe, snapshot)) {
      throw new Error('CommandFields access changed');
    }
    let enabled = false;
    if (!body) {
      this.retireEntries(probe.id);
    } else {
      const current = decodeCommandFieldsBody(body, snapshot.manifest!);
      const previous = this.declarations.get(probe.id);
      const sameGeneration = previous?.generation === current.generation;
      if (previous && (previous.generation > current.generation || (sameGeneration && previous.epoch > current.epoch))) {
        throw new Error('Stale CommandFields generation');
      }
      if (sameGeneration && previous.epoch === current.epoch) {
        if (bytesToHex(previous.bitmap) !== bytesToHex(current.bitmap)) {
          throw new Error('Conflicting CommandFields declaration');
        }
      } else {
        if (!previous && this.declarations.size >= MAX_FEEDBACK) {
          const oldest = this.declarations.keys().next().value!;
          this.declarations.delete(oldest);
          this.retire(oldest);
        }
        const { generation, epoch, bitmap } = current;
        this.declarations.set(probe.id, { generation, epoch, bitmap });
        if (previous) this.retireEntries(probe.id);
      }
      enabled = current.enabledIds.has(probe.field.id);
      if (!enabled) this.retireEntries(probe.id, probe.field.key);
    }
    // Retiring feedback notifies subscribers synchronously; an observer may
    // revoke the grant or replace a target before this call returns.
    if (!this.canCheck(probe)) throw new Error('CommandFields access changed');
    return enabled ? probe : undefined;
  }

  begin(key: string, intent: PropertyIntent, peer: string, sequence: number): void {
    for (const entry of this.entries.values()) {
      if (!entry.feedback && entry.id === intent.id && entry.field.key === intent.field.key) {
        throw new Error('DEVICE_UI_COMMAND_PENDING');
      }
    }
    this.entries.set(key, { ...intent, peer, sequence });
  }

  has(key: string): boolean { return this.entries.has(key); }

  canPublish(key: string): boolean { return !!this.current(key); }

  private valid(entry: PropertyIntent, snapshot: DeviceV2TargetSnapshot): boolean {
    if (!snapshot.manifestAccepted || snapshot.cloudReachable === false || snapshot.cloudPresenceLost
      || snapshot.manifest?.fingerprint !== entry.fingerprint || snapshot.manifest.revision !== entry.revision) return false;
    return this.sameScope(entry);
  }

  private sameScope(entry: PropertyIntent): boolean {
    const scope = this.scope(entry.id, entry.fingerprint, entry.field.key);
    return !!scope && scope.device === entry.scope.device && scope.grant === entry.scope.grant;
  }

  private current(key: string): Entry | undefined {
    const entry = this.entries.get(key);
    if (!entry) return;
    if (this.valid(entry, this.store.snapshot(entry.id))) return entry;
    this.remove(key, entry);
    return;
  }

  // Called synchronously in Delivery dispatch. The result may be the next
  // frame in the same MQTT read, before the command Promise continuation.
  accept(key: string, delivery: Bbp2Delivery): DeviceV2Ack {
    const entry = this.current(key);
    if (!entry || entry.feedback || delivery.messageKind !== Bbp2MessageKind.Ack
      || delivery.messageFlags !== Bbp2FrameFlag.IsResponse) throw new Error('Unexpected property ACK');
    const ack = decodeCommandAckBody(delivery.messageBody);
    if (!ack.acceptedToken || ack.acknowledgedSequence !== entry.sequence
      || bytesToHex(ack.acceptedToken) !== bytesToHex(entry.token)) throw new Error('Property ACK mismatch');

    for (const [oldKey, old] of this.entries) {
      if (old.feedback && old.id === entry.id && old.field.key === entry.field.key) this.entries.delete(oldKey);
    }
    const settled = [...this.entries].filter(([, row]) => !!row.feedback);
    if (settled.length >= MAX_FEEDBACK) this.remove(...settled[0]);
    entry.feedback = entry.early ?? Object.freeze({ phase: 'accepted', target: entry.target });
    entry.early = undefined;
    this.changed(entry.id);
    return ack;
  }

  result(delivery: Bbp2Delivery): void {
    if (!delivery.requestId || delivery.peerKind !== Bbp2RoutePeerKind.LogicalDevice
      || (delivery.messageFlags !== 0 && delivery.messageFlags !== Bbp2FrameFlag.IdMode)) return;
    const entry = this.current(bytesToHex(delivery.requestId));
    if (!entry || entry.peer !== bytesToHex(delivery.peerId) || entry.early
      || (entry.feedback && entry.feedback.phase !== 'accepted')) return;
    // The firmware uses keyed actuals even when the request was ID-mode.
    // Decode against only the original field, never a same-typed neighbour.
    let result: ReturnType<typeof decodeCommandResultBody>;
    try {
      result = decodeCommandResultBody(delivery.messageBody, [entry.field], delivery.messageFlags === Bbp2FrameFlag.IdMode);
    } catch { return; } // Invalid optional feedback must not settle a pending command.
    if (result.commandSequence !== entry.sequence || bytesToHex(result.token) !== bytesToHex(entry.token)) return;
    const actual = result.actual?.[entry.field.key]?.value;
    if (result.actual && typeof actual !== 'boolean') return;
    const feedback: DeviceV2CommandFeedback = Object.freeze({
      target: entry.target,
      phase: result.status === DeviceV2CommandResultStatus.Failed ? 'failed' : 'succeeded',
      ...(typeof actual === 'boolean' ? { actual } : {}),
      ...(result.reason !== undefined ? { reason: result.reason } : {}),
    });
    if (!entry.feedback) { entry.early = feedback; return; }
    entry.feedback = feedback;
    this.changed(entry.id);
  }

  feedback(id: string, endpoint: string): DeviceV2CommandFeedback | undefined {
    for (const entry of this.entries.values()) {
      if (entry.feedback && entry.id === id && entry.field.key === endpoint) {
        // Store notifications already retire obsolete generations. Never
        // clone a device's entire reported snapshot per tile/render.
        return this.sameScope(entry) ? entry.feedback : undefined;
      }
    }
    return;
  }

  reject(key: string): void {
    if (!this.entries.get(key)?.feedback) this.entries.delete(key);
  }

  retire(id: string, endpoint?: string): void {
    for (const probe of this.checking) {
      if (probe.id === id && (endpoint === undefined || probe.field.key === endpoint)) this.checking.delete(probe);
    }
    this.retireEntries(id, endpoint);
  }

  private retireEntries(id: string, endpoint?: string): void {
    for (const [key, entry] of this.entries) {
      if (entry.id === id && (endpoint === undefined || entry.field.key === endpoint)) this.remove(key, entry);
    }
  }

  private remove(key: string, entry: Entry): void {
    this.entries.delete(key);
    if (entry.feedback) this.changed(entry.id);
  }

  close(): void {
    this.detach();
    this.checking.clear();
    this.declarations.clear();
    const ids = new Set([...this.entries.values()].filter(row => row.feedback).map(row => row.id));
    this.entries.clear();
    for (const id of ids) this.changed(id);
  }
}
