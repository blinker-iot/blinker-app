import { Bbp2ErrorCode, Bbp2Frame, Bbp2FrameFlag, Bbp2MessageKind,
  DeviceV2Ack, DeviceV2CommandFeedback, DeviceV2Manifest, DeviceV2ManifestField } from './types';
import { DeviceV2Store } from './store';
import { DeviceV2CommandOutcomeUnknownError } from './command-outcome';
import { DirectTimeOptions, DirectTimeResponder } from './direct-time';
import { DIRECT_COMMAND_FRAME_BYTES, DIRECT_FEATURE_TELEMETRY, hasDirectCommandFields } from './direct-hello';
import { DirectCommandLifecycle, type DirectProperty } from './direct-command-lifecycle';
import { DeviceV2TelemetryLease, DeviceV2TelemetryManager, DeviceV2TelemetryOptions,
  validateDeviceV2TelemetryFields } from './telemetry';
import { CborReader, decodeAckBody, decodeCommandAckBody, decodeCachedManifest, decodeErrorBody, decodeEventBody, decodeManifestPageBody,
  decodePatchBody, decodeStatePageBody, decodeTelemetryDataBody, decodeTelemetryStatusBody,
  encodeAckBody, encodeCommandBody, encodeManifestAcceptBody, encodeManifestRequestBody,
  encodeStateRequestBody, encodeTelemetryControlBody, hexToBytes } from './codec';

// A self-device BBP lane, independent of BLE/LAN and of the account broker's
// Route/Delivery session. The carrier supplies authenticated bounded frames.
export interface DirectDeviceFrameChannel {
  readonly logicalDeviceId: string;
  createFrame(kind: Bbp2MessageKind, flags: number, body: Uint8Array): Bbp2Frame;
  send(frame: Bbp2Frame): Promise<void>;
  receive(): Promise<Bbp2Frame>;
  close(): Promise<void>;
}

export type DirectDeviceSessionState = 'ready' | 'closed';

// The carrier supplies the Hello hint only after authenticating the peer.
// Loading remains account-scoped at the service boundary, not in this protocol.
export interface DirectManifestCache {
  hello: Pick<DeviceV2Manifest, 'revision' | 'fingerprint'>;
  load: () => DeviceV2Manifest | undefined;
}

const DIRECT_RELIABLE_RETRY_MS = 1000;

export class DirectDeviceProtocolError extends Error {
  constructor(
    readonly code: Bbp2ErrorCode,
    readonly relatedSequence?: number,
    readonly stateRevision?: number,
  ) {
    super(`Device Direct request failed with wire error ${code}`);
    this.name = 'DirectDeviceProtocolError';
  }
}

interface PendingRequest {
  property?: DirectProperty;
  checkWindow?: () => void;
  sequence: number;
  kind: Bbp2MessageKind;
  flags: number;
  timer?: ReturnType<typeof setTimeout>;
  resolve: (frame: Bbp2Frame) => void;
  reject: (error: Error) => void;
}

function asError(reason: unknown, fallback: string): Error {
  return reason instanceof Error ? reason : new Error(fallback);
}

export interface DirectSynchronizationDeadline { readonly wall: number; readonly monotonic: number; }
interface SynchronizationWindow { check(): void; remaining(): number; }

export class DirectDeviceSession {
  readonly logicalDeviceId: string;
  readonly store: DeviceV2Store;

  private stateValue: DirectDeviceSessionState = 'ready';
  private pending?: PendingRequest;
  private lastAck?: DeviceV2Ack;
  private lastAckBody?: Uint8Array;
  private readonly commands?: DirectCommandLifecycle;
  private operations: Promise<void> = Promise.resolve();
  private closePromise?: Promise<void>;
  private terminalError?: Error;
  private readonly errors = new Set<(error: Error) => void>();
  private readonly closedListeners = new Set<() => void>();
  private readonly time?: DirectTimeResponder;
  private readonly telemetry: DeviceV2TelemetryManager;
  private readonly telemetrySupported: boolean;
  private readonly telemetryObserve: boolean;

  constructor(
    private readonly channel: DirectDeviceFrameChannel,
    store = new DeviceV2Store(),
    private readonly requestTimeoutMs = 6000,
    capabilities?: DirectTimeOptions & { checkCommandAccess?: () => void },
    private manifestCache?: DirectManifestCache,
  ) {
    if (!Number.isInteger(requestTimeoutMs) || requestTimeoutMs < 1) {
      throw new Error('Device Direct request timeout is invalid');
    }
    this.logicalDeviceId = channel.logicalDeviceId;
    this.store = store;
    this.time = capabilities ? new DirectTimeResponder(capabilities) : undefined;
    if (capabilities?.checkCommandAccess && (capabilities.permissions & 3) === 3
      && capabilities.maxFrameSize >= DIRECT_COMMAND_FRAME_BYTES && hasDirectCommandFields(capabilities.features)) {
      this.commands = new DirectCommandLifecycle(this.logicalDeviceId, store, capabilities.checkCommandAccess);
    }
    // Capabilities gate optional operations, not authentication. Permissions
    // are the existing Method 2/carrier result; the device rechecks both.
    this.telemetrySupported = !!capabilities && (capabilities.features & DIRECT_FEATURE_TELEMETRY) !== 0;
    this.telemetryObserve = !!capabilities && (capabilities.permissions & 1) !== 0;
    this.telemetry = new DeviceV2TelemetryManager(
      async (logicalDeviceId, keys) => {
        this.assertTelemetryReady();
        if (logicalDeviceId !== this.logicalDeviceId) throw new Error('DIRECT_TELEMETRY_TARGET_INVALID');
        await this.synchronize();
        this.assertTelemetryReady();
        const manifest = this.store.snapshot(logicalDeviceId).manifest;
        if (!manifest) throw new Error('verified Manifest is missing');
        return validateDeviceV2TelemetryFields(manifest.fields, keys);
      },
      (_, control) => this.enqueue(async () => {
        this.assertTelemetryReady();
        const response = await this.exchange(
          Bbp2MessageKind.TelemetryControl, Bbp2FrameFlag.IdMode,
          encodeTelemetryControlBody(control), Bbp2MessageKind.TelemetryStatus,
          Bbp2FrameFlag.IsResponse | Bbp2FrameFlag.IdMode,
        );
        return decodeTelemetryStatusBody(response.body);
      }),
      // A lease rejection retires the lease and notifies its observers. It is
      // not a carrier failure and must not disconnect ordinary control.
      () => undefined,
    );
    void this.receiveLoop();
  }

  get state(): DirectDeviceSessionState {
    return this.stateValue;
  }

  subscribeErrors(listener: (error: Error) => void): () => void {
    this.errors.add(listener);
    return () => this.errors.delete(listener);
  }

  subscribeClosed(listener: () => void): () => void {
    if (this.stateValue === 'closed') {
      void this.closePromise?.then(listener).catch(() => undefined);
      return () => undefined;
    }
    this.closedListeners.add(listener);
    return () => this.closedListeners.delete(listener);
  }

  synchronize(): Promise<void> {
    return this.enqueue(() => this.synchronizeTarget());
  }

  synchronizeWithin(deadline: DirectSynchronizationDeadline, signal: AbortSignal): Promise<void> {
    const d = Object.freeze({...deadline});
    if (!Number.isSafeInteger(d.wall) || !Number.isFinite(d.monotonic))
      return Promise.reject(Error('DIRECT_SYNC_WINDOW_INVALID'));
    // The window starts before enqueue. Expiry closes the owned channel; close()
    // remains the authoritative settlement promise, including rejection.
    return new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined, done = false;
      const remaining = () => Math.min(d.wall - Date.now(), d.monotonic - performance.now());
      const cleanup = () => { clearTimeout(timer); signal.removeEventListener('abort', stop); };
      const stop = () => {
        if (done) return;
        done = true; cleanup();
        const error = Error(signal.aborted ? 'DIRECT_SYNC_ABORTED' : 'DIRECT_SYNC_EXPIRED');
        try { this.fail(error); } catch (failure) {
          this.closePromise = Promise.reject(failure); void this.closePromise.catch(()=>undefined);
        }
        reject(error);
      };
      const check = () => {
        if (signal.aborted || remaining() <= 0) stop();
        this.assertReady();
        if (done) throw Error('DIRECT_SYNC_EXPIRED');
      };
      const arm = () => {
        if (remaining() <= 0 || signal.aborted) { stop(); return; }
        timer = setTimeout(() => { if (remaining() <= 0) stop(); else arm(); }, Math.max(1, remaining()));
      };
      signal.addEventListener('abort', stop, {once:true}); arm();
      if (done) return;
      const window = {check, remaining};
      void this.enqueue(async () => { check(); await this.synchronizeTarget(window); check(); }).then(() => {
        if (done) return;
        try { check(); done = true; cleanup(); resolve(); } catch (error) { reject(error); }
      }, error => { if (!done) { done = true; cleanup(); reject(error); } });
    });
  }

  refresh(): Promise<void> {
    return this.enqueue(async () => {
      const resume = this.commands?.beforeRefresh();
      this.manifestCache = undefined;
      this.invalidateManifest();
      await this.synchronizeTarget();
      resume?.();
    });
  }

  subscribeCommandFeedback(listener: () => void): () => void {
    return this.commands?.subscribe(listener) ?? (() => undefined);
  }

  commandFeedback(key: string): DeviceV2CommandFeedback | undefined {
    return this.stateValue === 'ready' ? this.commands?.feedback(key) : undefined;
  }

  retireCommandFeedback(): void {
    this.commands?.retire();
  }

  command(endpointKey: string, value: unknown): Promise<DeviceV2Ack> {
    const check = this.commands?.capture();
    return this.enqueue(async () => {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        check?.();
        await this.synchronizeTarget();
        check?.();
        const field = this.field(endpointKey);
        const selected = this.commands?.prepare(field, value);
        check?.();
        if (selected) {
          // A submitted property can never fall through to the legacy retry.
          try {
            const receipt = await this.exchange(Bbp2MessageKind.PropertyCommand,
              Bbp2FrameFlag.AckRequired | Bbp2FrameFlag.IdMode, selected.body,
              Bbp2MessageKind.Ack, Bbp2FrameFlag.IsResponse, undefined, selected.property);
            return decodeCommandAckBody(receipt.body);
          } finally { this.commands!.finish(selected.property); }
        }
        try {
          const request = await this.exchange(
            Bbp2MessageKind.Command,
            Bbp2FrameFlag.AckRequired | Bbp2FrameFlag.IdMode,
            encodeCommandBody(field, value),
            Bbp2MessageKind.Ack,
            Bbp2FrameFlag.IsResponse,
          );
          return decodeAckBody(request.body);
        } catch (error) {
          if (!this.commands && attempt === 0 && error instanceof DirectDeviceProtocolError
            && (error.code === Bbp2ErrorCode.ManifestConflict
              || error.code === Bbp2ErrorCode.NegotiationRequired)) {
            this.invalidateManifest();
            continue;
          }
          throw error;
        }
      }
      throw new Error('Device Direct command retry exhausted');
    });
  }

  async openTelemetry(endpointKeys: string[], intervalMs: number,
    options?: DeviceV2TelemetryOptions): Promise<DeviceV2TelemetryLease> {
    this.assertTelemetryReady();
    return this.telemetry.open(this.logicalDeviceId, endpointKeys, intervalMs, options);
  }

  async close(): Promise<void> {
    if (!this.closePromise) {
      this.fail(new Error('Device Direct session closed'), false);
    }
    await this.closePromise;
  }

  protected enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const task = this.operations.then(() => {
      this.assertReady();
      return operation();
    });
    this.operations = task.then(() => undefined, () => undefined);
    return task;
  }

  private async synchronizeTarget(window?: SynchronizationWindow): Promise<void> {
    window?.check();
    const snapshot = this.store.snapshot(this.logicalDeviceId);
    if (snapshot.manifestAccepted && snapshot.stateFresh) return;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        if (!this.store.snapshot(this.logicalDeviceId).manifestAccepted) {
          await this.synchronizeManifest(window);
        }
        if (!this.store.snapshot(this.logicalDeviceId).stateFresh) {
          await this.synchronizeState(window);
        }
        window?.check(); return;
      } catch (error) {
        if (attempt === 0 && error instanceof DirectDeviceProtocolError
          && error.code === Bbp2ErrorCode.ManifestConflict) {
          window?.check(); this.invalidateManifest();
          continue;
        }
        throw error;
      }
    }
  }

  private async synchronizeManifest(window?: SynchronizationWindow): Promise<void> {
    window?.check();
    const cache = this.manifestCache;
    this.manifestCache = undefined; // One candidate per connection, including rejection/retry.
    const candidate = cache?.load(); // Account changes must fail, not become a cache miss.
    if (candidate && candidate.revision === cache!.hello.revision
      && candidate.fingerprint === cache!.hello.fingerprint) {
      let verified: DeviceV2Manifest | undefined;
      try {
        verified = (await this.store.applyManifestPage(
          this.logicalDeviceId, decodeCachedManifest(candidate),
        )).manifest;
      } catch {
        // Only cache validation falls back; auth, ACK and transport failures do not.
        this.invalidateManifest();
      }
      window?.check(); this.assertReady();
      if (verified) {
        await this.acceptManifest(verified, window);
        return;
      }
    }
    let cursor = 0;
    for (let pages = 0; pages <= 256; pages += 1) {
      window?.check();
      const response = await this.exchange(
        Bbp2MessageKind.ManifestRequest,
        0,
        encodeManifestRequestBody(cursor),
        Bbp2MessageKind.Manifest,
        Bbp2FrameFlag.IsResponse, window,
      );
      const applied = await this.store.applyManifestPage(
        this.logicalDeviceId,
        decodeManifestPageBody(response.body),
      );
      window?.check(); cursor = applied.nextCursor;
      if (!applied.complete) continue;
      await this.acceptManifest(applied.manifest!, window);
      return;
    }
    throw new Error('Device Direct Manifest pagination exceeded the field limit');
  }

  private async acceptManifest(manifest: DeviceV2Manifest, window?: SynchronizationWindow): Promise<void> {
    window?.check();
    await this.exchange(
      Bbp2MessageKind.ManifestAccept, Bbp2FrameFlag.AckRequired,
      encodeManifestAcceptBody(manifest.revision, hexToBytes(manifest.fingerprint)),
      Bbp2MessageKind.Ack, Bbp2FrameFlag.IsResponse, window,
    );
    window?.check(); this.assertReady();
    this.store.markManifestAccepted(this.logicalDeviceId, manifest.revision, manifest.fingerprint);
  }

  private async synchronizeState(window?: SynchronizationWindow): Promise<void> {
    window?.check();
    const fields = this.store.snapshot(this.logicalDeviceId).manifest?.fields;
    if (!fields) throw new Error('verified Manifest is missing');
    for (let restart = 0; restart < 2; restart += 1) {
      this.store.beginState(this.logicalDeviceId);
      let cursor = 0;
      let revision: number | undefined;
      try {
        for (let pages = 0; pages <= fields.length; pages += 1) {
          window?.check();
          const response = await this.exchange(
            Bbp2MessageKind.StateRequest,
            Bbp2FrameFlag.IdMode,
            encodeStateRequestBody(cursor, revision),
            Bbp2MessageKind.StatePage,
            Bbp2FrameFlag.IsResponse | Bbp2FrameFlag.IdMode, window,
          );
          const applied = this.store.applyStatePage(
            this.logicalDeviceId,
            decodeStatePageBody(response.body, fields),
          );
          window?.check(); cursor = applied.nextCursor;
          revision = applied.revision;
          if (applied.complete) return;
        }
        throw new Error('Device Direct State pagination exceeded the Manifest field count');
      } catch (error) {
        if (restart === 0 && error instanceof DirectDeviceProtocolError
          && error.code === Bbp2ErrorCode.StateConflict) { window?.check(); continue; }
        throw error;
      }
    }
  }

  protected exchange(
    kind: Bbp2MessageKind,
    flags: number,
    body: Uint8Array,
    responseKind: Bbp2MessageKind,
    responseFlags: number,
    window?: SynchronizationWindow,
    property?: DirectProperty,
  ): Promise<Bbp2Frame> {
    window?.check();
    this.assertReady();
    if (this.pending) return Promise.reject(new Error('Device Direct request is already pending'));
    const frame = this.channel.createFrame(kind, flags, body);
    if (property) this.commands!.begin(property, frame.sequence);
    return new Promise<Bbp2Frame>((resolve, reject) => {
      const pending: PendingRequest = {
        property,
        checkWindow: window?.check,
        sequence: frame.sequence,
        kind: responseKind,
        flags: responseFlags,
        resolve,
        reject,
      };
      // A lost maintenance receipt needs an authenticated query, never a replay.
      const maximumAttempts = !property && !(this.commands && kind === Bbp2MessageKind.Command)
        && kind !== Bbp2MessageKind.NetworkMaintenance
        && (flags & Bbp2FrameFlag.AckRequired) !== 0 ? 2 : 1;
      let attempts = 0;
      const send = async (): Promise<void> => {
        attempts += 1;
        const timeoutMs = attempts < maximumAttempts
          ? Math.min(DIRECT_RELIABLE_RETRY_MS, this.requestTimeoutMs)
          : this.requestTimeoutMs;
        try {
          window?.check();
          // A relay transport may need more than the application retry
          // interval to durably deliver one record. Response timeout starts
          // only after that send completes; otherwise the retry races the
          // still-active send and violates the transport's single-flight
          // contract.
          await this.channel.send(frame);
          window?.check();
        } catch (error) {
          if (this.pending !== pending) return;
          this.pending = undefined;
          const failure = asError(error, 'Device Direct request send failed');
          reject(property ? new DeviceV2CommandOutcomeUnknownError('publish-rejected', attempts) : failure);
          this.fail(failure);
          return;
        }
        if (this.pending !== pending) return;
        pending.timer = setTimeout(() => {
          if (this.pending !== pending) return;
          if (attempts < maximumAttempts) {
            void send();
            return;
          }
          const error = new Error('Device Direct request timed out');
          this.pending = undefined;
          // A command write completed on the direct carrier. Losing its reply
          // is different from timing out before sending a command.
          reject(property || kind === Bbp2MessageKind.Command
            ? new DeviceV2CommandOutcomeUnknownError('reply-timeout', attempts)
            : error);
          this.fail(error);
        }, window ? Math.max(1, Math.min(timeoutMs, window.remaining())) : timeoutMs);
      };
      this.pending = pending;
      void send();
    });
  }

  private async receiveLoop(): Promise<void> {
    try {
      while (this.stateValue === 'ready') {
        await this.receive(await this.channel.receive());
      }
    } catch (error) {
      if (this.stateValue === 'ready') {
        this.fail(asError(error, 'Device Direct inbound frame is invalid'));
      }
    }
  }

  private async receive(frame: Bbp2Frame): Promise<void> {
    this.assertReady(); // A receive resolving after close must not send a reply.
    if (this.commands && frame.kind === Bbp2MessageKind.CommandFields) {
      // Device push, not a Route response. Do not enqueue behind the State
      // request that the device can still be processing.
      await this.commands.declare(frame, () => this.channel.send(this.channel.createFrame(
        Bbp2MessageKind.Ack, Bbp2FrameFlag.IsResponse, encodeAckBody(frame.sequence))));
      return;
    }
    if (this.commands && frame.kind === Bbp2MessageKind.CommandResult) {
      this.commands.result(frame);
      return;
    }
    if (frame.kind === Bbp2MessageKind.TimeRequest) {
      const response = this.time?.reply(frame);
      if (response) await this.channel.send(response);
      return; // Independent of the App's command/Manifest pending slot.
    }
    if (frame.kind === Bbp2MessageKind.Patch || frame.kind === Bbp2MessageKind.Event) {
      await this.notification(frame);
      return;
    }
    if (frame.kind === Bbp2MessageKind.TelemetryData
      || (frame.kind === Bbp2MessageKind.TelemetryStatus && frame.flags === Bbp2FrameFlag.IdMode)) {
      this.assertTelemetryReady();
      if (frame.flags !== Bbp2FrameFlag.IdMode || !Number.isInteger(frame.sequence)
        || frame.sequence < 1 || frame.sequence > 0xffff) {
        throw new Error('Device Direct telemetry notification metadata is invalid');
      }
      if (frame.kind === Bbp2MessageKind.TelemetryData) {
        const reader = new CborReader(frame.body);
        if (reader.readMapSize(5) !== 5 || reader.readUnsigned(4) !== 0) {
          throw new Error('Device Direct telemetry identity is invalid');
        }
        const streamId = reader.readUnsigned();
        if (reader.readUnsigned(4) !== 1) throw new Error('Device Direct telemetry identity is invalid');
        const epoch = reader.readUnsigned();
        if (streamId === 0 || epoch === 0) throw new Error('Device Direct telemetry identity is invalid');
        const fields = this.telemetry.fieldsForData(this.logicalDeviceId, streamId, epoch);
        if (!fields || !this.store.snapshot(this.logicalDeviceId).manifestAccepted) {
          // Best-effort samples cannot be decoded while refresh/resync is
          // accepting a Manifest, or against a successor lease's schema.
          return;
        }
        this.telemetry.receiveData(this.logicalDeviceId,
          decodeTelemetryDataBody(frame.body, fields));
      } else {
        this.telemetry.receiveStatus(this.logicalDeviceId, decodeTelemetryStatusBody(frame.body));
      }
      return; // Independent of the pending command/Manifest/telemetry response.
    }
    const pending = this.pending;
    pending?.checkWindow?.();
    const isAck = frame.kind === Bbp2MessageKind.Ack && frame.flags === Bbp2FrameFlag.IsResponse;
    // A reliable request may be retried before its first ACK reaches App.
    // The child then sends a fresh secure record / frame sequence for the
    // same confirmation. Ignore only the last exact ACK body, never a reply
    // for the currently pending sequence or a changed revision/status.
    if (isAck && this.lastAck && pending?.sequence !== this.lastAck.acknowledgedSequence
      && this.lastAckBody?.length === frame.body.length
      && this.lastAckBody.every((byte, index) => byte === frame.body[index])) return;
    const ack = isAck ? (pending?.property ? decodeCommandAckBody(frame.body) : decodeAckBody(frame.body)) : undefined;
    if (frame.kind === Bbp2MessageKind.Error) {
      if (frame.flags !== Bbp2FrameFlag.IsResponse || !pending) {
        throw new Error('Device Direct Error does not match a request');
      }
      const body = decodeErrorBody(frame.body);
      if (body.relatedSequence !== pending.sequence) {
        throw new Error('Device Direct Error sequence does not match the request');
      }
      this.settle(pending);
      pending.reject(new DirectDeviceProtocolError(
        body.errorCode as Bbp2ErrorCode, body.relatedSequence, body.stateRevision,
      ));
      return;
    }
    if (!pending || frame.kind !== pending.kind || frame.flags !== pending.flags) {
      throw new Error('Device Direct response does not match the request');
    }
    if (ack) {
      if (ack.acknowledgedSequence !== pending.sequence) {
        throw new Error('Device Direct Ack sequence does not match the request');
      }
      if (pending.property) this.commands!.accept(pending.property, ack);
      this.lastAck = ack;
      this.lastAckBody = frame.body.slice();
    } else if (frame.sequence !== pending.sequence) {
      throw new Error('Device Direct response sequence does not match the request');
    }
    if (frame.kind === Bbp2MessageKind.TelemetryStatus) decodeTelemetryStatusBody(frame.body);
    this.settle(pending);
    pending.resolve(frame);
  }

  private async notification(frame: Bbp2Frame): Promise<void> {
    const allowed = Bbp2FrameFlag.IdMode
      | (frame.kind === Bbp2MessageKind.Patch ? Bbp2FrameFlag.AckRequired : 0);
    if (frame.sequence === 0 || (frame.flags & ~allowed) !== 0) {
      throw new Error('Device Direct notification metadata is invalid');
    }
    const snapshot = this.store.snapshot(this.logicalDeviceId);
    if (!snapshot.manifestAccepted || !snapshot.manifest) {
      if ((frame.flags & Bbp2FrameFlag.AckRequired) !== 0) {
        throw new Error('Device Direct reliable notification arrived before Manifest');
      }
      return;
    }
    const idMode = (frame.flags & Bbp2FrameFlag.IdMode) !== 0;
    if (frame.kind === Bbp2MessageKind.Patch) {
      const result = this.store.applyPatch(
        this.logicalDeviceId,
        decodePatchBody(frame.body, snapshot.manifest.fields, idMode),
      );
      if ((frame.flags & Bbp2FrameFlag.AckRequired) !== 0) {
        const revision = this.store.snapshot(this.logicalDeviceId).stateRevision ?? undefined;
        await this.channel.send(this.channel.createFrame(
          Bbp2MessageKind.Ack,
          Bbp2FrameFlag.IsResponse,
          encodeAckBody(frame.sequence, revision),
        ));
      }
      if (result === 'resync') this.scheduleResync();
      return;
    }
    this.store.applyEvent(
      this.logicalDeviceId,
      decodeEventBody(frame.body, snapshot.manifest.fields, idMode),
    );
  }

  private scheduleResync(): void {
    void this.enqueue(() => this.synchronizeTarget()).catch(error => {
      if (this.stateValue === 'ready') this.emitError(asError(error, 'Device Direct resync failed'));
    });
  }

  private field(endpointKey: string): DeviceV2ManifestField {
    const field = this.store.snapshot(this.logicalDeviceId).manifest?.fields.find(
      candidate => candidate.key === endpointKey,
    );
    if (!field) throw new Error(`unknown Device V2 endpoint ${endpointKey}`);
    return field;
  }

  private settle(pending: PendingRequest): void {
    if (this.pending !== pending) return;
    if (pending.timer) clearTimeout(pending.timer);
    this.pending = undefined;
  }

  private assertReady(): void {
    if (this.stateValue !== 'ready') {
      throw this.terminalError ?? new Error('Device Direct session is closed');
    }
  }

  private assertTelemetryReady(): void {
    this.assertReady();
    if (!this.telemetrySupported) {
      throw new Error('DIRECT_TELEMETRY_NOT_SUPPORTED');
    }
    if (!this.telemetryObserve) {
      throw new Error('DIRECT_TELEMETRY_OBSERVE_REQUIRED');
    }
  }

  private invalidateManifest(): void {
    this.commands?.invalidate();
    this.telemetry.reset(true);
    this.store.invalidate(this.logicalDeviceId);
  }

  private fail(error: Error, notify = true): void {
    if (this.stateValue === 'closed') return;
    this.terminalError = error;
    this.stateValue = 'closed';
    this.lastAck = undefined;
    this.lastAckBody = undefined;
    this.commands?.close();
    this.telemetry.reset();
    const pending = this.pending;
    if (pending) {
      this.settle(pending);
      pending.reject(pending.property ? new DeviceV2CommandOutcomeUnknownError(
        notify ? 'reply-invalid' : 'session-ended', 1) : error);
    }
    this.store.resetSession();
    this.closePromise = this.channel.close()
      .then(() => {
        for (const listener of this.closedListeners) {
          try {
            listener();
          } catch {
            // Session cleanup cannot be blocked by an observer.
          }
        }
        this.closedListeners.clear();
      });
    // Receive-loop failures can initiate cleanup without a close() caller.
    // Observe rejection, but retain it on closePromise and never signal release.
    void this.closePromise.catch(() => undefined);
    if (notify) this.emitError(error);
  }

  private emitError(error: Error): void {
    for (const listener of this.errors) listener(error);
  }
}
