// These are client observations. Never include frame contents, request identities,
// device values or native exception text, or treat them as a delivery receipt.
export type CommandFailureStage = 'publish-timeout' | 'publish-rejected' | 'publish-capacity'
  | 'reply-timeout' | 'reply-invalid' | 'route-internal' | 'session-ended' | 'target-lost';

export class DeviceV2CommandOutcomeUnknownError extends Error {
  readonly code = 'DEVICE_V2_COMMAND_OUTCOME_UNKNOWN';
  constructor(readonly stage?: CommandFailureStage, readonly publishAttempts?: number) {
    super('Device command execution has not been confirmed');
    this.name = 'DeviceV2CommandOutcomeUnknownError';
  }
}
