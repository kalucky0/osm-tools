import type { Vec2 } from '../types/id';

const EARTH_RADIUS = 6378137;
const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const MAX_LAT = 85.05112877980659;

/**
 * Project [lon, lat] (degrees, WGS84) to Web Mercator [x, y] (meters, EPSG:3857).
 * Conformal projection preserves local angles and avoids latitude distortion.
 */
export function projectMercator(lonLat: Vec2): Vec2 {
  const lon = lonLat[0];
  const lat = Math.max(-MAX_LAT, Math.min(MAX_LAT, lonLat[1]));
  const x = EARTH_RADIUS * lon * DEG2RAD;
  const y = EARTH_RADIUS * Math.log(Math.tan(Math.PI / 4 + (lat * DEG2RAD) / 2));
  return [x, y];
}

/**
 * Unproject Web Mercator [x, y] (meters, EPSG:3857) back to [lon, lat] (degrees, WGS84).
 */
export function unprojectMercator(xy: Vec2): Vec2 {
  const lon = (xy[0] / EARTH_RADIUS) * RAD2DEG;
  const lat = (2 * Math.atan(Math.exp(xy[1] / EARTH_RADIUS)) - Math.PI / 2) * RAD2DEG;
  return [lon, lat];
}
