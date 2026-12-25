// src/field/cc-map-search-bulk.js
// CompanyCam Parity — Wave 3: "Map This Photo" GPS Pin Clustering, Smart Photo Search/Filters, & Bulk Operations

import crypto from 'node:crypto';
import { haversineMeters } from './cc-voice-gps-offline.js';

const COMPASS_LABELS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];

export function compassDirectionFromBearing(bearingDeg) {
  const b = Number(bearingDeg);
  if (!Number.isFinite(b)) return null;
  const norm = ((b % 360) + 360) % 360;
  return COMPASS_LABELS[Math.round(norm / 45) % 8];
}

export function buildPhotoMapClusters(photos = [], { clusterRadiusMeters = 35 } = {}) {
  const geotagged = [];
  for (const p of photos) {
    const lat = Number(p?.lat ?? p?.gpsLatitude);
    const lng = Number(p?.lng ?? p?.gpsLongitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    geotagged.push({
      id: String(p.id),
      jobId: p.jobId ? String(p.jobId) : null,
      lat,
      lng,
      bearingDeg: Number.isFinite(Number(p.bearingDeg)) ? Number(p.bearingDeg) : null,
      compass: compassDirectionFromBearing(p.bearingDeg),
      stage: p.stage || 'other',
      capturedAt: p.capturedAt || null,
    });
  }

  if (geotagged.length === 0) {
    return { totalPins: 0, clusters: [], bounds: null };
  }

  const clusters = [];
  for (const pin of geotagged) {
    let placed = false;
    for (const c of clusters) {
      if (haversineMeters(pin.lat, pin.lng, c.centerLat, c.centerLng) <= clusterRadiusMeters) {
        c.pins.push(pin);
        c.count = c.pins.length;
        c.centerLat = Number((c.pins.reduce((s, x) => s + x.lat, 0) / c.count).toFixed(6));
        c.centerLng = Number((c.pins.reduce((s, x) => s + x.lng, 0) / c.count).toFixed(6));
        placed = true;
        break;
      }
    }
    if (!placed) {
      clusters.push({
        clusterId: 'cls_' + (clusters.length + 1),
        centerLat: Number(pin.lat.toFixed(6)),
        centerLng: Number(pin.lng.toFixed(6)),
        count: 1,
        pins: [pin],
      });
    }
  }

  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLng = Infinity;
  let maxLng = -Infinity;
  for (const p of geotagged) {
    if (p.lat < minLat) minLat = p.lat;
    if (p.lat > maxLat) maxLat = p.lat;
    if (p.lng < minLng) minLng = p.lng;
    if (p.lng > maxLng) maxLng = p.lng;
  }

  return {
    totalPins: geotagged.length,
    clusters,
    bounds: { minLat, maxLat, minLng, maxLng },
  };
}

export function filterPhotos(photos = [], filters = {}) {
  const q = String(filters.query || '').trim().toLowerCase();
  const stages = Array.isArray(filters.stages) && filters.stages.length ? new Set(filters.stages) : null;
  const tags = Array.isArray(filters.tags) && filters.tags.length ? filters.tags.map((t) => String(t).toLowerCase()) : null;
  const authorId = filters.authorId ? String(filters.authorId) : null;
  const fromMs = filters.fromIso ? Date.parse(filters.fromIso) : null;
  const toMs = filters.toIso ? Date.parse(filters.toIso) : null;

  return photos.filter((p) => {
    if (!p || p.deletedAt) return Boolean(filters.includeTrashed && p?.deletedAt);
    if (stages && !stages.has(p.stage || 'other')) return false;
    if (authorId && String(p.authorId || '') !== authorId) return false;
    if (filters.hasAnnotations === true && !(Number(p.annotationCount) > 0)) return false;
    if (filters.hasComments === true && !(Number(p.commentCount) > 0)) return false;
    if (filters.missingCaption === true && String(p.caption || '').trim().length > 0) return false;

    if (tags) {
      const pTags = new Set((Array.isArray(p.tags) ? p.tags : []).map((t) => String(t).toLowerCase()));
      if (!tags.every((t) => pTags.has(t))) return false;
    }

    if (fromMs || toMs) {
      const ts = Date.parse(p.capturedAt || p.createdAt || '');
      if (!Number.isFinite(ts)) return false;
      if (fromMs && ts < fromMs) return false;
      if (toMs && ts > toMs) return false;
    }

    if (filters.near && Number.isFinite(Number(filters.near.lat)) && Number.isFinite(Number(filters.near.lng))) {
      const lat = Number(p.lat ?? p.gpsLatitude);
      const lng = Number(p.lng ?? p.gpsLongitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
      const maxM = Number(filters.near.radiusMeters) || 250;
      if (haversineMeters(filters.near.lat, filters.near.lng, lat, lng) > maxM) return false;
    }

    if (q) {
      const hay = [
        p.caption || '',
        p.stage || '',
        ...(Array.isArray(p.tags) ? p.tags : []),
        p.authorName || '',
      ]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }

    return true;
  });
}

export function applyBulkPhotoOperation(photos = [], { photoIds = [], action, payload = {}, actorId = null, nowIso = new Date().toISOString() }) {
  const idSet = new Set(photoIds.map(String));
  if (idSet.size === 0) {
    return { photos: photos.slice(), affectedCount: 0, auditEntry: null, undoSnapshot: [] };
  }

  const undoSnapshot = [];
  let affectedCount = 0;

  const updated = photos.map((p) => {
    if (!idSet.has(String(p.id))) return p;
    undoSnapshot.push(structuredClone(p));
    affectedCount += 1;
    const next = { ...p, updatedAt: nowIso };

    if (action === 'add_tags') {
      const toAdd = Array.isArray(payload.tags) ? payload.tags.map((t) => String(t).trim()).filter(Boolean) : [];
      next.tags = [...new Set([...(Array.isArray(p.tags) ? p.tags : []), ...toAdd])];
    } else if (action === 'remove_tags') {
      const toRemove = new Set((Array.isArray(payload.tags) ? payload.tags : []).map(String));
      next.tags = (Array.isArray(p.tags) ? p.tags : []).filter((t) => !toRemove.has(String(t)));
    } else if (action === 'set_stage') {
      next.stage = String(payload.stage || 'other');
    } else if (action === 'move_job') {
      if (!payload.targetJobId) throw new Error('targetJobId is required for move_job');
      next.jobId = String(payload.targetJobId);
    } else if (action === 'soft_delete') {
      next.deletedAt = nowIso;
    } else if (action === 'restore') {
      next.deletedAt = null;
    } else {
      throw new Error(`Unsupported bulk action: ${action}`);
    }
    return next;
  });

  const auditEntry = {
    id: 'bulk_' + crypto.randomBytes(5).toString('hex'),
    action,
    actorId: actorId ? String(actorId) : null,
    affectedCount,
    photoIds: [...idSet],
    at: nowIso,
  };

  return { photos: updated, affectedCount, auditEntry, undoSnapshot };
}
