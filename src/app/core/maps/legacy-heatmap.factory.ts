import type { Map } from 'leaflet';
import { InjectionToken } from '@angular/core';
import { HeatmapOverlayPort, LegacyHeatmapFactory } from './device-heatmap';
import HeatmapOverlay from './vendor/leaflet-heatmap';

export const LEGACY_HEATMAP_FACTORY = new InjectionToken<LegacyHeatmapFactory>('LegacyHeatmapFactory', {
  providedIn: 'root', factory: () => createLegacyHeatmapLayer,
});

/** Original Blinker GIS renderer, vendored with its license; no CDN or API key. */
export function createLegacyHeatmapLayer(): HeatmapOverlayPort {
  const layer = new HeatmapOverlay({
    radius: 0.05, maxOpacity: 0.6, scaleRadius: true, useLocalExtrema: true,
    latField: 'lat', lngField: 'lng', valueField: 'count',
  });
  return {
    addTo: map => { layer.addTo(map as Map); },
    setData: data => { layer.setData(data); },
    remove: () => { layer.remove(); },
  };
}
