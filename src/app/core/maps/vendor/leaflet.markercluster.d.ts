import type * as L from 'leaflet';

export interface MarkerClusterGroup extends L.FeatureGroup {
  addLayers(layers: L.Layer[]): this;
  zoomToShowLayer(layer: L.Marker, callback?: () => void): void;
  getVisibleParent(layer: L.Layer): L.Layer | null;
  refreshClusters(): this;
}
export default function createMarkerClusterLibrary(leaflet: typeof L): {
  MarkerClusterGroup: new (options?: Record<string, unknown>) => MarkerClusterGroup;
};
