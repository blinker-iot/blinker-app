import { validMapPoint, Wgs84MapPoint } from '../../core/maps/map-tiles';

export function gisNavigationUrls(point: Wgs84MapPoint): { system: string; web: string } | null {
  if (!validMapPoint(point)) return null;
  const coordinates = `${point.latitude.toFixed(7)},${point.longitude.toFixed(7)}`;
  return {
    system: `geo:${coordinates}`,
    web: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(coordinates)}`,
  };
}
