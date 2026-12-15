import { Layer } from 'leaflet';
import { LegacyHeatmapData } from '../device-heatmap';

export default class HeatmapOverlay extends Layer {
  constructor(configuration: Record<string, unknown>);
  setData(data: LegacyHeatmapData): void;
}
