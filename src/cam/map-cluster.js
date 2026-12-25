/**
 * CompanyCam Pro — Spatial Map Clustering & Bounding-Box Photo Query Engine
 */

import { isValidCoord } from './geo.js';

export function filterPhotosInBounds(photos = [], bounds = null) {
  const valid = photos.filter((p) => isValidCoord(p.lat, p.lng));
  if (!bounds || typeof bounds !== 'object') return valid;
  const { south, north, west, east } = bounds;
  if (![south, north, west, east].every((v) => Number.isFinite(Number(v)))) return valid;
  return valid.filter(
    (p) => Number(p.lat) >= Number(south) && Number(p.lat) <= Number(north) && Number(p.lng) >= Number(west) && Number(p.lng) <= Number(east)
  );
}

export function clusterPhotosForMap(photos = [], { zoom = 12, bounds = null } = {}) {
  const z = Math.max(2, Math.min(20, Number(zoom) || 12));
  const cellSizeDeg = 180 / Math.pow(2, z + 1);
  const inView = filterPhotosInBounds(photos, bounds);

  const buckets = new Map();
  for (const p of inView) {
    const lat = Number(p.lat);
    const lng = Number(p.lng);
    const gx = Math.floor((lat + 90) / cellSizeDeg);
    const gy = Math.floor((lng + 180) / cellSizeDeg);
    const key = `${gx}:${gy}`;
    if (!buckets.has(key)) {
      buckets.set(key, { sumLat: 0, sumLng: 0, photos: [], jobIds: new Set() });
    }
    const b = buckets.get(key);
    b.sumLat += lat;
    b.sumLng += lng;
    b.photos.push(p);
    if (p.job_id != null) b.jobIds.add(Number(p.job_id));
  }

  const clusters = [];
  for (const [key, b] of buckets.entries()) {
    const count = b.photos.length;
    clusters.push({
      cluster_id: `cl_${key}`,
      lat: Math.round((b.sumLat / count) * 1e6) / 1e6,
      lng: Math.round((b.sumLng / count) * 1e6) / 1e6,
      count,
      is_cluster: count > 1,
      job_ids: Array.from(b.jobIds),
      sample_photo_id: b.photos[0].id,
      sample_caption: b.photos[0].caption || b.photos[0].filename || '',
      photo_ids: b.photos.map((p) => p.id),
    });
  }

  clusters.sort((a, b) => b.count - a.count);
  return { zoom: z, total_photos: inView.length, cluster_count: clusters.length, clusters };
}
