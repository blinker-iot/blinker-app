import type { DeviceV2AccountContext } from '../device-v2/account-scope';
import type { DeviceLocationRecord } from '../device-v2/device-location';
import { DeviceLocationTelemetryLatest, locationTelemetryMapPoint } from '../device-v2/device-location-telemetry';
import type { DeviceUiSnapshot } from '../device-v2/device-ui.port';
import { validMapPoint } from './map-tiles';

export interface HeatmapMetric { key: string; unit: string; }
export interface OwnedHeatmapSample {
  context: DeviceV2AccountContext;
  location?: DeviceLocationRecord;
  reported?: DeviceLocationTelemetryLatest;
  snapshot: DeviceUiSnapshot;
}
export interface HeatmapDataset {
  context: DeviceV2AccountContext;
  // Supply the currently accepted owner inventory. Cached card ownership alone
  // cannot authorize a position GET. The server remains the access authority.
  ownerDeviceIds: ReadonlySet<string>;
  samples: readonly OwnedHeatmapSample[];
  positionSource: 'installation' | 'device';
}
export interface LegacyHeatmapData {
  min: number;
  max: number;
  data: { lng: number; lat: number; count: number }[];
}
export interface HeatmapOverlayPort {
  setData(data: LegacyHeatmapData): void;
  addTo(map: unknown): void;
  remove(): void;
}
export type LegacyHeatmapFactory = () => HeatmapOverlayPort;

function sameContext(a: DeviceV2AccountContext, b: DeviceV2AccountContext): boolean {
  return a.authority === b.authority && a.accountId === b.accountId && a.sessionEpoch === b.sessionEpoch;
}

/** Uses the original GIS key/value projection with current WGS84/owner fences. */
export function projectHeatmapData(
  expected: DeviceV2AccountContext,
  dataset: HeatmapDataset,
  metric: HeatmapMetric,
): LegacyHeatmapData {
  const data: LegacyHeatmapData['data'] = [];
  if (!sameContext(expected, dataset.context)) return { min: 0, max: 1, data };
  const seen = new Set<string>();
  for (const sample of dataset.samples) {
    const selected = dataset.positionSource === 'device' ? sample.reported : sample.location;
    if (!selected) continue;
    const id = selected.logicalDeviceId;
    const point = dataset.positionSource === 'device'
      ? sample.reported?.fresh ? locationTelemetryMapPoint(sample.reported) : null
      : sample.location?.location;
    if (seen.has(id) || !dataset.ownerDeviceIds.has(id) || !sameContext(expected, sample.context)
      || !validMapPoint(point) || !sample.snapshot.manifestAccepted || !sample.snapshot.stateFresh) continue;
    const fields = sample.snapshot.endpoints.filter(endpoint => endpoint.key === metric.key && (endpoint.unit ?? '') === metric.unit
      && endpoint.role === 'property' && (endpoint.valueType === 'integer' || endpoint.valueType === 'number'));
    if (fields.length !== 1 || typeof fields[0].value !== 'number' || !Number.isFinite(fields[0].value)) continue;
    seen.add(id);
    data.push({ lng: point.longitude, lat: point.latitude, count: fields[0].value });
  }
  if (!data.length) return { min: 0, max: 1, data };
  let min = data[0].count, max = data[0].count;
  for (const point of data) { min = Math.min(min, point.count); max = Math.max(max, point.count); }
  return { min, max: max > min ? max : min + 1, data };
}

/** Rendering-only embed. The parent owns normal authenticated reads and tiles. */
export function createDeviceHeatmapOverlay(
  map: unknown,
  createLayer: LegacyHeatmapFactory,
  context: DeviceV2AccountContext,
  current: () => boolean,
) {
  let layer: HeatmapOverlayPort | undefined;
  let active = true;
  let generation = 0;
  const clear = () => {
    layer?.remove();
    layer = undefined;
  };
  const render = (dataset: HeatmapDataset, metric: HeatmapMetric): number => {
    if (!active || !current()) { clear(); return 0; }
    const projected = projectHeatmapData(context, dataset, metric);
    // The old setData keeps a previous minimum when the new minimum is zero.
    // Recreate the layer so switching metrics cannot reuse that old scale.
    clear();
    if (!projected.data.length) return 0;
    const candidate = createLayer();
    try {
      candidate.addTo(map);
      candidate.setData(projected);
      layer = candidate;
      return projected.data.length;
    } catch (error) {
      candidate.remove();
      throw error;
    }
  };
  return {
    update(dataset: HeatmapDataset, metric: HeatmapMetric): number {
      generation++;
      return render(dataset, metric);
    },
    async refresh(load: () => Promise<HeatmapDataset>, metric: HeatmapMetric): Promise<number> {
      const ownGeneration = ++generation;
      clear();
      try {
        const dataset = await load();
        if (ownGeneration !== generation) return 0;
        return render(dataset, metric);
      } catch (error) {
        if (ownGeneration === generation) clear();
        throw error;
      }
    },
    clear(): void { generation++; clear(); },
    dispose(): void { active = false; generation++; clear(); },
  };
}
