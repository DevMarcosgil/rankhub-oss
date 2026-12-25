// src/field/companycam-gps-matching.js
// CompanyCam Upgrade Wave 6: GPS Nearby-Job Auto-Match & Geofence Intake for photo-inbox.js.
// Eliminates "Unfiled / Needs Job" backlogs by matching field photo GPS coordinates to the nearest
// active job within the same workspace & project. Node 22 ESM, zero external deps.

function haversineMeters(lat1, lng1, lat2, lng2) {
  if (![lat1, lng1, lat2, lng2].every((v) => typeof v === 'number' && Number.isFinite(v))) return null;
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function matchPhotoToNearbyJobs({
  photo,
  jobs = [],
  workspaceId,
  projectId,
  autoAssignRadiusMeters = 50,
  suggestRadiusMeters = 250,
  maxSuggestions = 5,
} = {}) {
  const wid = Number(workspaceId);
  const pid = Number(projectId);
  if (!Number.isInteger(wid) || wid <= 0 || !Number.isInteger(pid) || pid <= 0) {
    return { decision: 'unfiled', reason: 'Missing valid workspaceId/projectId', autoJob: null, suggestions: [] };
  }
  const pLat = Number(photo?.lat);
  const pLng = Number(photo?.lng);
  if (!Number.isFinite(pLat) || !Number.isFinite(pLng)) {
    return { decision: 'unfiled', reason: 'Photo has no GPS coordinates', autoJob: null, suggestions: [] };
  }

  const scored = [];
  for (const job of Array.isArray(jobs) ? jobs : []) {
    if (!job || job.archived_at) continue;
    if (Number(job.workspace_id) !== wid || Number(job.project_id) !== pid) continue;
    const jLat = Number(job.lat);
    const jLng = Number(job.lng);
    const dist = haversineMeters(pLat, pLng, jLat, jLng);
    if (dist === null || dist > suggestRadiusMeters) continue;
    scored.push({
      job_id: job.id,
      job_code: String(job.job_code || ''),
      customer_name: String(job.customer_name || ''),
      distance_m: Math.round(dist * 10) / 10,
      within_auto_radius: dist <= autoAssignRadiusMeters,
    });
  }

  scored.sort((a, b) => a.distance_m - b.distance_m);
  const suggestions = scored.slice(0, maxSuggestions);
  const autoMatches = suggestions.filter((s) => s.within_auto_radius);

  if (autoMatches.length === 1) {
    return {
      decision: 'auto_assign',
      reason: `Single active job within ${autoAssignRadiusMeters}m (${autoMatches[0].distance_m}m)`,
      autoJob: autoMatches[0],
      suggestions,
    };
  }
  if (suggestions.length > 0) {
    return {
      decision: 'suggest',
      reason: autoMatches.length > 1
        ? `Multiple active jobs within ${autoAssignRadiusMeters}m — manual pick required`
        : `Nearest job is ${suggestions[0].distance_m}m away`,
      autoJob: null,
      suggestions,
    };
  }
  return {
    decision: 'unfiled',
    reason: `No active jobs within ${suggestRadiusMeters}m`,
    autoJob: null,
    suggestions: [],
  };
}
