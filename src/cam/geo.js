/**
 * CompanyCam Pro — GPS Geofence & Nearest-Job Auto-Match Engine
 * Pure ESM, zero external dependencies.
 */

const EARTH_RADIUS_M = 6371000;
const METERS_PER_FOOT = 0.3048;

export function toRadians(deg) {
  return (Number(deg) * Math.PI) / 180;
}

export function isValidCoord(lat, lng) {
  const la = Number(lat);
  const lo = Number(lng);
  return Number.isFinite(la) && Number.isFinite(lo) && la >= -90 && la <= 90 && lo >= -180 && lo <= 180;
}

export function haversineMeters(lat1, lng1, lat2, lng2) {
  if (!isValidCoord(lat1, lng1) || !isValidCoord(lat2, lng2)) return null;
  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2)) * Math.sin(dLng / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(EARTH_RADIUS_M * c * 100) / 100;
}

export function metersToFeet(meters) {
  if (!Number.isFinite(Number(meters))) return null;
  return Math.round((Number(meters) / METERS_PER_FOOT) * 10) / 10;
}

export function exifDmsToDecimal(dms, ref) {
  if (!Array.isArray(dms) || dms.length < 3) return null;
  const deg = Number(dms[0]);
  const min = Number(dms[1]);
  const sec = Number(dms[2]);
  if (![deg, min, sec].every(Number.isFinite)) return null;
  let dec = Math.abs(deg) + min / 60 + sec / 3600;
  const r = String(ref || '').trim().toUpperCase();
  if (r === 'S' || r === 'W') dec = -dec;
  return Math.round(dec * 1e7) / 1e7;
}

export function normalizeGps(input) {
  if (!input || typeof input !== 'object') return null;
  if (isValidCoord(input.lat ?? input.latitude, input.lng ?? input.longitude)) {
    return {
      lat: Math.round(Number(input.lat ?? input.latitude) * 1e7) / 1e7,
      lng: Math.round(Number(input.lng ?? input.longitude) * 1e7) / 1e7,
      accuracy_m: Number.isFinite(Number(input.accuracy_m)) ? Number(input.accuracy_m) : null,
    };
  }
  if (input.GPSLatitude && input.GPSLongitude) {
    const lat = exifDmsToDecimal(input.GPSLatitude, input.GPSLatitudeRef);
    const lng = exifDmsToDecimal(input.GPSLongitude, input.GPSLongitudeRef);
    if (isValidCoord(lat, lng)) {
      return { lat, lng, accuracy_m: null };
    }
  }
  return null;
}

export function matchJobsByGeofence(gpsInput, jobs = [], options = {}) {
  const point = normalizeGps(gpsInput);
  if (!point) {
    return { matched: false, reason: 'invalid_gps', auto_job: null, candidates: [] };
  }
  const defaultRadiusM = Number(options.defaultRadiusM ?? 150);
  const maxSearchRadiusM = Number(options.maxSearchRadiusM ?? 1000);
  const accuracyPad = Math.min(Math.max(Number(point.accuracy_m || 0), 0), 75);

  const candidates = [];
  for (const job of jobs) {
    const jLat = job.lat ?? job.latitude;
    const jLng = job.lng ?? job.longitude;
    if (!isValidCoord(jLat, jLng)) continue;
    const distance_m = haversineMeters(point.lat, point.lng, jLat, jLng);
    if (distance_m === null || distance_m > maxSearchRadiusM) continue;
    const radius_m = Number(job.radius_m ?? defaultRadiusM);
    const inside_geofence = distance_m <= radius_m + accuracyPad;
    let confidence = 'low';
    if (distance_m <= radius_m * 0.5) confidence = 'high';
    else if (inside_geofence) confidence = 'medium';
    candidates.push({
      job_id: job.id,
      name: job.name || job.title || `Job #${job.id}`,
      address: job.address || null,
      distance_m,
      distance_ft: metersToFeet(distance_m),
      radius_m,
      inside_geofence,
      confidence,
    });
  }

  candidates.sort((a, b) => a.distance_m - b.distance_m);
  const inside = candidates.filter((c) => c.inside_geofence);
  const auto_job =
    inside.length === 1
      ? inside[0]
      : inside.length > 1 && inside[0].distance_m <= inside[1].distance_m * 0.5
        ? inside[0]
        : null;

  return {
    matched: Boolean(auto_job),
    ambiguous: inside.length > 1 && !auto_job,
    point,
    auto_job,
    candidates: candidates.slice(0, Number(options.limit ?? 10)),
  };
}
