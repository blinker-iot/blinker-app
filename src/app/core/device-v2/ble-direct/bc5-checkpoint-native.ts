import { registerPlugin } from '@capacitor/core';

export interface CheckpointKey { scope: string; intentId: string }

/** compareAndSet must return applied only after the exact value is durable.
 * Android SecureStorage's async apply() cannot supply this contract. */
export interface Bc5CheckpointPort {
  read(key: CheckpointKey): Promise<{ encoded: string | null }>;
  compareAndSet(input: CheckpointKey & { expected: string | null; encoded: string }): Promise<{ applied: boolean }>;
}

interface InstallBridge extends Bc5CheckpointPort {
  getAdmission(): Promise<unknown>;
  getRecoveryAdmission(): Promise<unknown>;
}

interface InitialNetworkBridge extends Bc5CheckpointPort {
  getInitialNetworkAdmission(): Promise<unknown>;
}

// One Capacitor registration. Each caller keeps its own profile methods,
// storage namespace and per-operation state.
const plugin = registerPlugin<InstallBridge & InitialNetworkBridge>('BlinkerBc5Checkpoint');
export const bc5CheckpointNative: InstallBridge = plugin;
export const initialNetworkCheckpointNative: InitialNetworkBridge = plugin;
