import * as L from 'leaflet';
import createMarkerClusterLibrary from './vendor/leaflet.markercluster';

const { MarkerClusterGroup } = createMarkerClusterLibrary(L);

/** Mature MarkerCluster 1.5.3; only the module wrapper and V2 icon differ. */
export function createDeviceMarkerCluster() {
  return new MarkerClusterGroup({
    animate: false, animateAddingMarkers: false, showCoverageOnHover: false,
    iconCreateFunction: (cluster: { getChildCount(): number }) => {
      const count = cluster.getChildCount();
      return L.divIcon({ className: 'blinker-device-cluster', iconSize: [44, 44],
        html: `<span aria-label="${count} 个设备">${count}</span>` });
    },
  });
}
