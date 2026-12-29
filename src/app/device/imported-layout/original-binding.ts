import type { DeviceUiEndpoint, DeviceUiValue } from '../../core/device-v2/device-ui.port';
import { validateDeviceUiControlValue } from '../../core/device-v2/endpoint-control';
import type { OriginalWidget } from './imported-document';

export interface ImportedCommand {
  field: DeviceUiEndpoint;
  widget: OriginalWidget;
  value: unknown;
  scope: string;
}

// unmatchedPrint embeds name=value in the debug property. Apply the same
// visibility rules to the name and labelled secrets on both display paths.
export function isPublicDebugText(value: string, hiddenKeys?: readonly string[]): boolean {
  const separator = value.indexOf('=');
  if (separator > 0 && hiddenKeys?.includes(value.slice(0, separator).trim())) return false;
  return !/(?:^|[\s,;{&?"'])(?:[_$][\w.-]*|(?:api|app|auth|device|private|public|session|access|secret)?[-_]?key|[\w.-]*(?:credentials?|password|passwd|secret|token|authorization))["']?\s*[:=]/i.test(value);
}

// Project an existing page-owned stream into the display only. Writable fields
// must keep their exact State identity for the command guard in DeviceV2Page.
export function originalReadings(
  fields: readonly DeviceUiEndpoint[], sample: (key: string) => DeviceUiValue | undefined,
): readonly DeviceUiEndpoint[] {
  return fields.map(field => {
    if (field.role !== 'property' || !field.readable || field.writable || !field.telemetryMinimumIntervalMs) return field;
    const value = sample(field.key);
    return value === undefined || Object.is(value, field.value) ? field : { ...field, value };
  });
}

// A field is optional for rendering. Never use the position, label or a
// case-insensitive match to infer a physical control.
export function originalField(widget: OriginalWidget, fields: readonly DeviceUiEndpoint[]): DeviceUiEndpoint | undefined {
  if (!widget.key) return undefined;
  const found = fields.filter(field => field.key === widget.key);
  if (found.length !== 1) return undefined;
  const field = found[0];
  const number = field.valueType === 'number' || field.valueType === 'integer';
  if (widget.type === 'btn' && Number(widget['mode'] ?? 0) === 0) {
    return field.role === 'action' && field.valueType === 'null' ? field : undefined;
  }
  if (field.role !== 'property') return undefined;
  switch (widget.type) {
    case 'btn': return Number(widget['mode']) === 1 && field.valueType === 'boolean' ? field : undefined;
    case 'num': case 'ran': return number ? field : undefined;
    case 'sli': return number && field.readable ? field : undefined;
    case 'col': return field.valueType === 'integer' && field.minimum === 0 && field.maximum === 0xffffff ? field : undefined;
    case 'inp': return (widget['inputMode'] === 'number' ? number : field.valueType === 'text') ? field : undefined;
    case 'tex': return ['text', 'number', 'integer', 'boolean'].includes(field.valueType) ? field : undefined;
    default: return undefined;
  }
}

export function canUseOriginalControl(widget: OriginalWidget, field: DeviceUiEndpoint): boolean {
  if (!field.writable || !['btn', 'ran', 'inp', 'col'].includes(widget.type)) return false;
  if (widget.type === 'btn' && field.role === 'property' && (!field.readable || typeof field.value !== 'boolean')) return false;
  return field.manifestKind !== undefined && field.manifestType !== undefined;
}

export function acceptsOriginalCommand(widget: OriginalWidget, field: DeviceUiEndpoint, value: unknown): boolean {
  if (!originalField(widget, [field]) || !canUseOriginalControl(widget, field)) return false;
  if (field.role === 'action' && value !== null) return false;
  if ((widget.type === 'inp' && widget['inputMode'] === 'number' || widget.type === 'ran')
    && (typeof value !== 'number' || !Number.isFinite(value))) return false;
  if (widget.type === 'col' && (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0xffffff)) return false;
  try {
    validateDeviceUiControlValue(field, value);
    return true;
  } catch {
    return false;
  }
}
