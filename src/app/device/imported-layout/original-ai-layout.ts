import type { DeviceUiEndpoint } from '../../core/device-v2/device-ui.port';
import { capabilityDisplayName, type CapabilityDisplayMetadata } from '../../core/device-v2/display-metadata';
import { deviceUiRange } from '../../core/device-v2/endpoint-control';
import { DeviceV2EndpointKind as Kind, DeviceV2ValueType as Type } from '../../core/protocol/device-v2/types';
import type { InterfaceTile } from '../../sections/device/device-uic/interface-draft';
import type { DraftEntry } from './original-draft';
import type { OriginalWidget } from './imported-document';
import { originalField } from './original-binding';
import { originalRange } from './original-range';

type KindOfTile = 'button' | 'switch' | 'slider' | 'value' | 'input';
type Candidate = { endpoint: DeviceUiEndpoint; tile: InterfaceTile; slider?: OriginalWidget };

const encoder = new TextEncoder();
const names = new Map([
  ['level', '等级'], ['count', '计数'], ['refresh', '刷新'], ['statusText', '状态文本'],
  ['speed', '速度'], ['fan', '风扇'], ['mode', '模式'], ['light', '灯光'],
]);

// Match the same ticks that the original control can actually reach. A
// positive Manifest step alone does not guarantee even two usable positions.
function sliderFor(field: DeviceUiEndpoint): OriginalWidget | undefined {
  if ((field.valueType !== 'integer' && field.valueType !== 'number') || !deviceUiRange(field)) return;
  const slider = { type: 'ran', key: field.key, x: 0, y: 0, cols: 8, rows: 2, lstyle: 0 };
  const range = originalRange(slider, field);
  return range && { ...slider, ...range };
}

function supported(field: DeviceUiEndpoint, slider?: OriginalWidget): KindOfTile | undefined {
  const write = field.writable === true;
  if (field.role === 'action') {
    return write && field.valueType === 'null' && field.manifestKind === Kind.Action && field.manifestType === Type.Null
      ? 'button' : undefined;
  }
  if (field.role !== 'property') return undefined;
  const writable = write && field.manifestKind === Kind.Property;
  const display = field.readable ? 'value' : undefined;
  switch (field.valueType) {
    case 'boolean':
      return writable && field.readable && field.manifestType === Type.Boolean ? 'switch' : display;
    case 'integer':
    case 'number':
      // An unbounded number can still be shown. Never invent a slider range.
      return slider ? 'slider' : display;
    case 'text':
      // The original input widget only shows a placeholder. Prefer the actual
      // reading on devices that expose their current text as well.
      if (field.readable) return 'value';
      return writable && field.manifestType === Type.Text && !field.choices?.length ? 'input' : undefined;
    default: return undefined;
  }
}

function label(field: DeviceUiEndpoint, type: KindOfTile, ordinal: number): string {
  const name = capabilityDisplayName(undefined, { key: field.key, type: field.manifestType, valueType: field.valueType });
  if (name !== field.key) return name;
  const category = { button: '动作', switch: '开关', slider: '滑块', input: '文本输入', value: '读数' };
  return names.get(field.key) ?? category[type] + ' ' + ordinal;
}

function candidates(endpoints: readonly DeviceUiEndpoint[]): Candidate[] {
  const result: Candidate[] = [];
  for (const [position, field] of endpoints.entries()) {
    // Match the exact-key binding used on the old panel. Neither duplicate
    // keys nor ambiguous command ids can safely identify a control.
    if (!field || typeof field.key !== 'string' || !field.key.trim() || encoder.encode(field.key).length > 64
      || /[\u0000-\u001f\u007f-\u009f]/u.test(field.key) || !Number.isInteger(field.id) || field.id < 1 || field.id > 65535
      || endpoints.some((other, i) => i !== position && (other?.key === field.key || other?.id === field.id))) continue;
    const slider = sliderFor(field);
    const type = supported(field, slider);
    if (!type) continue;
    if (result.length >= 64) throw Error('ORIGINAL_AI_TOO_MANY_ENDPOINTS');
    const ordinal = result.length + 1;
    const id = 'original-' + ordinal;
    result.push({ endpoint: field, slider, tile: {
      id, key: id, type, title: label(field, type, ordinal), value: '', unit: '',
      width: type === 'slider' || type === 'input' ? 8 : 4, emphasized: false,
    } });
  }
  return result;
}

/** Only the synthetic identity and display classification leave the editor. */
export function originalAiTiles(endpoints: readonly DeviceUiEndpoint[]): InterfaceTile[] {
  return candidates(endpoints).map(item => item.tile);
}

/** Keep portable previews self-contained, but let a newly adopted readout
 * inherit its unit on rebinding. Never reinterpret an existing user draft. */
export function originalAiDraft(entries: readonly DraftEntry[], endpoints: readonly DeviceUiEndpoint[]): DraftEntry[] {
  return entries.map(({ index, widget }) => {
    const draft = { ...widget };
    if (index === -1 && widget.type === 'num') {
      const field = originalField(widget, endpoints);
      if (field?.readable && draft['uni'] === (field.unit ?? '')) delete draft['uni'];
    }
    return { index, widget: draft };
  });
}

// Bind names only when rendering the local layout. Neither account aliases
// nor real endpoint keys belong in originalAiTiles() or the model request.
function localTitle({ endpoint, tile }: Candidate, proposal: InterfaceTile,
  aliases?: readonly CapabilityDisplayMetadata[]): string {
  const title = proposal.title.trim();
  if (title !== tile.title || !aliases?.length) return title;
  const alias = aliases.find(a => a.key === endpoint.key && a.kind === endpoint.manifestKind
    && a.type === endpoint.manifestType)?.displayName?.trim();
  // Account labels may be longer than a portable 2.0 caption.
  return alias && encoder.encode(alias).length <= 64 && !/[\u0000-\u001f\u007f-\u009f\ud800-\udfff]/u.test(alias) ? alias : title;
}

function makeWidget(candidate: Candidate, proposal: InterfaceTile, aliases?: readonly CapabilityDisplayMetadata[]): OriginalWidget {
  const { endpoint: field, tile, slider } = candidate;
  const title = localTitle(candidate, proposal, aliases);
  const widget: OriginalWidget = {
    type: 'tex', key: field.key, t0: title, x: 0, y: 0, cols: 4, rows: 2, lstyle: 0,
    clr: proposal.emphasized ? '#389BEE' : '#626D7E',
  };
  switch (tile.type) {
    case 'switch': return { ...widget, type: 'btn', cols: 2, mode: 1, lstyle: 1 };
    case 'button': return { ...widget, type: 'btn', cols: 2, mode: 0, ico: 'fal fa-bolt' };
    case 'input': return { ...widget, type: 'inp', cols: 8, inputMode: 'text' };
    // A 2.0 range without an explicit unit stays unitless on rebinding.
    // Only the local manifest supplies this optional caption, never the model.
    case 'slider': return { ...widget, ...slider, ...(field.unit ? { uni: field.unit } : {}) };
    default:
      if (field.valueType === 'number' || field.valueType === 'integer') {
        return { ...widget, type: 'num', lstyle: 1, ico: 'fal fa-chart-line', uni: field.unit ?? '' };
      }
      // Original two-line style 6 spans the full board. The first line
      // receives the live value while the second retains the label.
      return { ...widget, cols: 8, rows: 2, t1: title, lstyle: 6, size: 14, align: 'left' };
  }
}

/** Selection and order come from AI. Bindings, write modes and ranges never do. */
export function originalAiArrangement(
  endpoints: readonly DeviceUiEndpoint[], proposal: readonly InterfaceTile[],
  aliases?: readonly CapabilityDisplayMetadata[],
): DraftEntry[] {
  const available = new Map(candidates(endpoints).map(c => [c.tile.id, c] as const));
  const invalid = () => Error('ORIGINAL_AI_PROPOSAL_INVALID');
  if (!Array.isArray(proposal) || !proposal.length || proposal.length > available.size) throw invalid();
  const entries: DraftEntry[] = [];
  let x = 0, y = 0, height = 0;
  for (const tile of proposal) {
    const candidate = available.get(tile?.id);
    if (!candidate || typeof tile.title !== 'string' || !tile.title.trim() || encoder.encode(tile.title).length > 64
      || /[\u0000-\u001f\u007f-\u009f]/u.test(tile.title) || typeof tile.emphasized !== 'boolean'
      || (tile.width !== 4 && tile.width !== 8)) throw invalid();
    available.delete(tile.id);
    const widget = makeWidget(candidate, tile, aliases);
    if (x + widget.cols > 8) { x = 0; y += height; height = 0; }
    widget.x = x;
    widget.y = y;
    x += widget.cols;
    height = Math.max(height, widget.rows);
    entries.push({ index: -1, widget });
  }
  return entries;
}
