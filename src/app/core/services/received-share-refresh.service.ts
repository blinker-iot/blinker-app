import { inject, Injectable, OnDestroy } from '@angular/core';
import { wiFiProvCloudBoundary } from '../device-v2/provisioning/wifiprov-cloud-boundary';
import { getAuthSessionBinding, isAuthSessionScopeCurrent } from './auth-session-scope';
import { DataService } from './data.service';
import { DeviceV2SharingService } from './device-v2-sharing.service';
import { normalizeMessageId } from './message-deep-link';

interface DirectorySnapshot {
  received: DataService['share']['received'];
  signature: string;
  generation: number;
}

interface RefreshQueue {
  session: string;
  seen: Set<string>;
  pending?: DirectorySnapshot;
  running: boolean;
}

/** A message or a lost Presence watch is a hint, never a revocation receipt. */
@Injectable({ providedIn: 'root' })
export class ReceivedShareRefreshService implements OnDestroy {
  private readonly data = inject(DataService);
  private readonly sharing = inject(DeviceV2SharingService);
  private queue?: RefreshQueue;
  private generation = 0;
  private readonly unsubscribe = wiFiProvCloudBoundary.subscribe(blocked => {
    if (!blocked) return; // Leaving Local is not a request to reconnect.
    ++this.generation;
    if (this.queue) {
      this.queue.pending = undefined;
      this.queue.seen.clear();
    }
  });

  ngOnDestroy(): void {
    this.unsubscribe();
    this.queue = undefined;
  }

  hint(messageId?: string): void {
    const session = this.session();
    if (!session) return;
    const id = messageId === undefined ? undefined : normalizeMessageId(messageId);
    if (id === null) return;
    if (this.queue?.session !== session) {
      this.queue = { session, seen: new Set(), running: false };
    }
    const queue = this.queue;
    if (id && queue.seen.has(id)) return;
    const next = this.snapshot();
    if (!next) return;
    if (id) {
      queue.seen.add(id);
      if (queue.seen.size > 256) queue.seen.delete(queue.seen.values().next().value!);
    }
    queue.pending = next;
    if (queue.running) return;
    queue.running = true;
    queueMicrotask(() => void this.drain(queue));
  }

  private session(): string | undefined {
    const auth = this.data.auth;
    if (!auth?.uuid || !this.data.isAuthCommitted || wiFiProvCloudBoundary.blocked) return;
    const binding = getAuthSessionBinding(auth);
    try {
      if (!binding?.isCurrent() || !isAuthSessionScopeCurrent(binding.scope)) return;
      return JSON.stringify([auth.uuid, this.data.sessionEpoch, binding.scope.authority, binding.scope.region]);
    } catch { return; } // Unavailable region storage cannot establish a session.
  }

  private snapshot(): DirectorySnapshot | undefined {
    const cards = [];
    for (const id of this.data.device.list) {
      const card = this.data.device.dict[id];
      if (card?.config?.isShared) {
        cards.push([id, card.data?.shareId, card.data?.accessRole, card.share]);
      }
    }
    if (!cards.length) return;
    const received = this.data.share.received;
    // Include in-place grant edits, but not changing MQTT readings on the card.
    return { received, signature: JSON.stringify([received, cards]), generation: this.generation };
  }

  private current(queue: RefreshQueue, read: DirectorySnapshot): boolean {
    return this.queue === queue && this.session() === queue.session && this.generation === read.generation
      && this.data.share.received === read.received && this.snapshot()?.signature === read.signature;
  }

  private async drain(queue: RefreshQueue): Promise<void> {
    while (queue.pending && this.queue === queue) {
      const read = queue.pending;
      queue.pending = undefined;
      try {
        if (!this.current(queue, read)) continue;
        // listReceived checks the full HTTP envelope and every grant. Keep the
        // slot until the Gateway request actually settles, including timeout.
        const rows = await this.sharing.listReceived();
        // A later hint deserves a post-hint read even if this older response
        // would remove the last card. Never apply the earlier absence first.
        if (!queue.pending && this.current(queue, read)) this.data.reconcileExistingShares(rows);
      } catch { /* Failed or partial reads leave the directory intact. */ }
    }
    queue.running = false;
  }
}
